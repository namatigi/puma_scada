//! The OPC UA server against the async-opcua client: encrypted sign-in with HMI
//! users, browse, read, subscribe, write, and what viewers and anonymous
//! clients may not do.

use moviclone_auth::users::{hash_password, save, User};
use moviclone_auth::{Auth, Role};
use moviclone_model::{Access, DataType, OpcUaSettings, Project, Tag};
use moviclone_tagdb::{Quality, TagStore, Value};
use opcua::client::{ClientBuilder, DataChangeCallback, IdentityToken, Session};
use opcua::crypto::SecurityPolicy;
use opcua::types::{
    AttributeId, BrowseDescription, BrowseDirection, BrowseResultMask, DataValue, MessageSecurityMode, MonitoredItemCreateRequest,
    MonitoringMode, MonitoringParameters, NodeId, NumericRange, ObjectId, ReadValueId, ReferenceTypeId, StatusCode,
    TimestampsToReturn, Variant, VariableId, WriteValue,
};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::timeout;

const PW: &str = "correct horse battery";

fn tag(name: &str, t: DataType, access: Access) -> Tag {
    Tag { name: name.into(), description: Some(format!("{name} test tag")), data_type: t, access, address: None, historian: None, legacy_id: None, unit: None, scale: None }
}

struct Fx {
    _dir: tempfile::TempDir,
    store: Arc<TagStore>,
    server: Option<moviclone_opcua::OpcUaServer>,
    pki_client: std::path::PathBuf,
    ns_uri: String,
}

async fn start(anonymous: bool) -> Fx {
    let dir = tempfile::tempdir().unwrap();
    let mut project = Project::default();
    project.meta.name = "Test plant".into();
    project.tags = vec![tag("Flow", DataType::F64, Access::Read), tag("Setpoint", DataType::F64, Access::ReadWrite), tag("Running", DataType::Bool, Access::Read)];
    let store = TagStore::new(&project);
    store.update(store.id("Flow").unwrap(), Value::Float(12.5), Quality::Good);
    store.update(store.id("Running").unwrap(), Value::Bool(true), Quality::Good);

    let users = dir.path().join("users.toml");
    let user = |name: &str, role| User { name: name.into(), role, password: hash_password(PW).unwrap() };
    save(&users, &[user("op", Role::Operator), user("view", Role::Viewer)]).unwrap();
    let auth = Auth::open(users, false).unwrap();

    let settings = OpcUaSettings { listen: "127.0.0.1:0".into(), host: Some("127.0.0.1".into()), anonymous, trust_all_clients: true, ..Default::default() };
    let server = moviclone_opcua::start(&project, &settings, store.clone(), auth, &dir.path().join("pki")).await.expect("server starts");
    Fx { pki_client: dir.path().join("pki-client"), store, server: Some(server), ns_uri: moviclone_opcua::namespace_uri(&project), _dir: dir }
}

impl Fx {
    async fn connect(&self, policy: SecurityPolicy, mode: MessageSecurityMode, who: IdentityToken) -> Result<Arc<Session>, opcua::types::Error> {
        let mut client = ClientBuilder::new()
            .application_name("moviclone test client")
            .application_uri("urn:moviclone:test-client")
            .pki_dir(&self.pki_client)
            .create_sample_keypair(true)
            .trust_server_certs(true)
            .session_retry_limit(1)
            .client()
            .unwrap();
        let url = self.server.as_ref().unwrap().endpoint().to_string();
        let (session, lp) = client.connect_to_matching_endpoint((url.as_str(), policy.to_str(), mode), who).await?;
        lp.spawn();
        timeout(Duration::from_secs(5), session.wait_for_connection()).await.map_err(|_| opcua::types::Error::new(StatusCode::BadTimeout, "no connection"))?;
        Ok(session)
    }

    async fn signed_in(&self, name: &str) -> Arc<Session> {
        self.connect(SecurityPolicy::Basic256Sha256, MessageSecurityMode::SignAndEncrypt, IdentityToken::UserName(name.into(), PW.into()))
            .await
            .expect("signed in")
    }
}

async fn ns(session: &Session, uri: &str) -> u16 {
    let r = session.read(&[read_id(VariableId::Server_NamespaceArray)], TimestampsToReturn::Neither, 0.0).await.unwrap();
    let Some(Variant::Array(a)) = &r[0].value else { panic!("namespace array: {:?}", r[0]) };
    a.values.iter().position(|v| matches!(v, Variant::String(s) if s.as_ref() == uri)).expect("project namespace") as u16
}

fn read_id(id: impl Into<NodeId>) -> ReadValueId {
    ReadValueId { node_id: id.into(), attribute_id: AttributeId::Value as u32, ..Default::default() }
}

fn write(node: &NodeId, v: Variant) -> WriteValue {
    WriteValue {
        node_id: node.clone(),
        attribute_id: AttributeId::Value as u32,
        index_range: NumericRange::None,
        value: DataValue { value: Some(v), ..Default::default() },
    }
}

async fn browse_names(session: &Session, node: NodeId) -> Vec<String> {
    let r = session
        .browse(
            &[BrowseDescription {
                node_id: node,
                browse_direction: BrowseDirection::Forward,
                reference_type_id: ReferenceTypeId::HierarchicalReferences.into(),
                include_subtypes: true,
                node_class_mask: 0,
                result_mask: BrowseResultMask::All as u32,
            }],
            1000,
            None,
        )
        .await
        .unwrap();
    r[0].references.clone().unwrap_or_default().into_iter().map(|x| x.browse_name.name.as_ref().to_string()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn operators_browse_read_subscribe_and_write() {
    let fx = start(false).await;
    let s = fx.signed_in("op").await;
    let ns = ns(&s, &fx.ns_uri).await;

    // Objects > Test plant > Tags > Flow, Setpoint, Running
    assert!(browse_names(&s, ObjectId::ObjectsFolder.into()).await.contains(&"Test plant".to_string()));
    assert_eq!(browse_names(&s, NodeId::new(ns, "Project")).await, ["Tags"]);
    let mut tags = browse_names(&s, NodeId::new(ns, "Tags")).await;
    tags.sort();
    assert_eq!(tags, ["Flow", "Running", "Setpoint"]);

    let flow = NodeId::new(ns, "Flow");
    let setpoint = NodeId::new(ns, "Setpoint");
    let r = s.read(&[read_id(flow.clone()), read_id(NodeId::new(ns, "Running")), read_id(setpoint.clone())], TimestampsToReturn::Both, 0.0).await.unwrap();
    assert_eq!(r[0].value, Some(Variant::Double(12.5)));
    assert_eq!(r[0].status, Some(StatusCode::Good));
    assert_eq!(r[1].value, Some(Variant::Boolean(true)));
    assert_eq!(r[2].value, Some(Variant::Double(0.0)), "memory tags start at zero");

    // Subscription: a change in the tag store reaches the client.
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let sub = s
        .create_subscription(Duration::from_millis(100), 100, 20, 1000, 0, true, DataChangeCallback::new(move |dv, _| { let _ = tx.send(dv); }))
        .await
        .unwrap();
    let items = s
        .create_monitored_items(
            sub,
            TimestampsToReturn::Both,
            vec![MonitoredItemCreateRequest {
                item_to_monitor: read_id(flow.clone()),
                monitoring_mode: MonitoringMode::Reporting,
                requested_parameters: MonitoringParameters { sampling_interval: 0.0, queue_size: 10, discard_oldest: true, ..Default::default() },
            }],
        )
        .await
        .unwrap();
    assert_eq!(items[0].result.status_code, StatusCode::Good);
    let first = timeout(Duration::from_secs(3), rx.recv()).await.unwrap().unwrap();
    assert_eq!(first.value, Some(Variant::Double(12.5)));
    fx.store.update(fx.store.id("Flow").unwrap(), Value::Float(99.0), Quality::Good);
    let next = timeout(Duration::from_secs(3), rx.recv()).await.unwrap().unwrap();
    assert_eq!(next.value, Some(Variant::Double(99.0)));
    fx.store.set_quality(fx.store.id("Flow").unwrap(), Quality::Bad);
    let bad = timeout(Duration::from_secs(3), rx.recv()).await.unwrap().unwrap();
    assert_eq!((bad.status, bad.value), (Some(StatusCode::BadNoCommunication), Some(Variant::Empty)));

    // Writes: a writable tag changes in the tag store; a read-only one is refused.
    let r = s.write(&[write(&setpoint, Variant::Double(42.5)), write(&flow, Variant::Double(1.0)), write(&setpoint, Variant::String("x".into()))]).await.unwrap();
    assert_eq!(r[0], StatusCode::Good);
    assert!(matches!(r[1], StatusCode::BadNotWritable | StatusCode::BadUserAccessDenied), "read-only tag: {}", r[1]);
    assert_eq!(r[2], StatusCode::BadTypeMismatch);
    assert_eq!(fx.store.get_by_name("Setpoint").unwrap().value, Value::Float(42.5));
    let r = s.read(&[read_id(setpoint.clone())], TimestampsToReturn::Both, 0.0).await.unwrap();
    assert_eq!(r[0].value, Some(Variant::Double(42.5)));

    let _ = s.disconnect().await;
    fx.server.unwrap().stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn viewers_only_read_and_strangers_are_refused() {
    let fx = start(false).await;
    let s = fx.signed_in("view").await;
    let ns = ns(&s, &fx.ns_uri).await;
    let setpoint = NodeId::new(ns, "Setpoint");
    let r = s.write(&[write(&setpoint, Variant::Double(1.0))]).await.unwrap();
    assert_eq!(r[0], StatusCode::BadUserAccessDenied);
    assert_eq!(fx.store.get_by_name("Setpoint").unwrap().value, Value::Float(0.0), "unchanged");
    let _ = s.disconnect().await;

    let wrong = fx
        .connect(SecurityPolicy::Basic256Sha256, MessageSecurityMode::SignAndEncrypt, IdentityToken::UserName("op".into(), "nope".into()))
        .await;
    assert!(wrong.is_err(), "wrong password");
    let anon = fx.connect(SecurityPolicy::Basic256Sha256, MessageSecurityMode::SignAndEncrypt, IdentityToken::Anonymous).await;
    assert!(anon.is_err(), "anonymous is off");
    let plain = fx.connect(SecurityPolicy::None, MessageSecurityMode::None, IdentityToken::Anonymous).await;
    assert!(plain.is_err(), "no unencrypted endpoint");
    fx.server.unwrap().stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn anonymous_clients_read_but_never_write() {
    let fx = start(true).await;
    let s = fx.connect(SecurityPolicy::Aes256Sha256RsaPss, MessageSecurityMode::SignAndEncrypt, IdentityToken::Anonymous).await.expect("anonymous");
    let ns = ns(&s, &fx.ns_uri).await;
    let r = s.read(&[read_id(NodeId::new(ns, "Flow"))], TimestampsToReturn::Both, 0.0).await.unwrap();
    assert_eq!(r[0].value, Some(Variant::Double(12.5)));
    let r = s.write(&[write(&NodeId::new(ns, "Setpoint"), Variant::Double(1.0))]).await.unwrap();
    assert_eq!(r[0], StatusCode::BadUserAccessDenied);
    let _ = s.disconnect().await;
    // The port is free again after stop.
    let addr = fx.server.as_ref().unwrap().local_addr();
    fx.server.unwrap().stop().await;
    tokio::net::TcpListener::bind(addr).await.expect("port released");
}
