//! OPC UA server (IEC 62541, the OPC Foundation's open standard) for the
//! runtime, built on the pure-Rust `async-opcua` stack.
//!
//! The project's tags are variables under `Objects/<project>/Tags`
//! (`ns=<urn:moviclone:project:<name>>;s=<tag>`), with their OPC UA data type,
//! value, quality (status code) and source time. Clients browse, read and
//! subscribe; operators (and above) write, and a write to a device tag answers
//! once the device confirms it. Users are the HMI's (`moviclone-auth`).
//!
//! Security: endpoints with Basic256Sha256, Aes128-Sha256-RsaOaep and
//! Aes256-Sha256-RsaPss (sign and encrypt) always; an unencrypted endpoint only
//! with `allow_unencrypted` (anonymous only, never passwords). The server's
//! certificate is created on first start in `<pki>/own`; client certificates
//! must be in `<pki>/trusted` (rejected ones land in `<pki>/rejected`, move
//! them over to trust them) unless `trust_all_clients`.
//!
//! ```ignore
//! let server = moviclone_opcua::start(&project, &settings, store, auth, &data.join("opcua")).await?;
//! println!("{}", server.endpoint());
//! server.stop().await;
//! ```

mod convert;
mod nodes;
mod users;

use anyhow::Context as _;
use moviclone_auth::Auth;
use moviclone_model::{OpcUaSettings, Project};
use moviclone_tagdb::TagStore;
use nodes::TagsNodeManager;
use opcua::core::config::Config as _;
use opcua::crypto::SecurityPolicy;
use opcua::server::{ServerBuilder, ServerHandle, ANONYMOUS_USER_TOKEN_ID};
use opcua::types::MessageSecurityMode;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast::error::RecvError;
use tokio::task::JoinHandle;

pub use nodes::namespace_uri;

/// Application URI of the server (also in its certificate, so it does not
/// change with the project name).
pub const APPLICATION_URI: &str = "urn:moviclone:opcua-server";
const STOP_GRACE: Duration = Duration::from_secs(5);

pub struct OpcUaServer {
    handle: ServerHandle,
    endpoint: String,
    addr: SocketAddr,
    tasks: Vec<JoinHandle<()>>,
}

/// The computer's name, for endpoint URLs.
fn host_name() -> String {
    opcua::crypto::X509Data::computer_hostnames().into_iter().next().unwrap_or_else(|| "localhost".into())
}

/// Starts the server for `project`'s tags on `store`. `pki` holds the server's
/// certificate and the trusted and rejected client certificates.
pub async fn start(project: &Project, settings: &OpcUaSettings, store: Arc<TagStore>, auth: Arc<Auth>, pki: &Path) -> anyhow::Result<OpcUaServer> {
    let listen: SocketAddr = settings
        .listen
        .parse()
        .with_context(|| format!("[opcua] listen = {:?} is not an address:port such as 0.0.0.0:4840", settings.listen))?;
    let listener = tokio::net::TcpListener::bind(listen).await.with_context(|| format!("OPC UA server: cannot listen on {listen}"))?;
    let addr = listener.local_addr()?;
    let host = settings.host.clone().unwrap_or_else(host_name);
    let endpoint = format!("opc.tcp://{host}:{}/", addr.port());
    std::fs::create_dir_all(pki).with_context(|| format!("cannot create {}", pki.display()))?;

    // The server's key pair is made on first start; that takes a while, so not
    // on an async worker. (The builder is not Send: it is made afterwards.)
    let name = format!("Moviclone OPC UA server ({})", project.meta.name);
    let identity = |b: ServerBuilder| b.application_name(name.clone()).application_uri(APPLICATION_URI).product_uri("urn:moviclone");
    let (cert, key) = (pki.join("own").join("cert.der"), pki.join("private").join("private.pem"));
    if !cert.exists() || !key.exists() {
        let desc = identity(ServerBuilder::new()).config().application_description();
        tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
            std::fs::create_dir_all(cert.parent().unwrap_or(&cert))?;
            std::fs::create_dir_all(key.parent().unwrap_or(&key))?;
            opcua::crypto::CertificateStore::create_certificate_and_key(&desc.into(), true, &cert, &key).map_err(anyhow::Error::msg)?;
            tracing::info!(cert = %cert.display(), "OPC UA server certificate created");
            Ok(())
        })
        .await??;
    }

    let anonymous: &[&str] = if settings.anonymous { &[ANONYMOUS_USER_TOKEN_ID] } else { &[] };
    let mut b = identity(ServerBuilder::new())
        .create_sample_keypair(true)
        .pki_dir(pki)
        .host(host.clone())
        .port(addr.port())
        .trust_client_certs(settings.trust_all_clients)
        .discovery_urls(vec![endpoint.clone()])
        .with_authenticator(Arc::new(users::Users { auth, anonymous: settings.anonymous }))
        .with_node_manager(nodes::builder(project, store.clone()));
    for (id, policy) in [
        ("basic256sha256", SecurityPolicy::Basic256Sha256),
        ("aes128sha256rsaoaep", SecurityPolicy::Aes128Sha256RsaOaep),
        ("aes256sha256rsapss", SecurityPolicy::Aes256Sha256RsaPss),
    ] {
        b = b.add_endpoint(id, ("/", policy, MessageSecurityMode::SignAndEncrypt, anonymous));
    }
    if settings.allow_unencrypted {
        b = b.add_endpoint("none", ("/", SecurityPolicy::None, MessageSecurityMode::None, anonymous));
    }
    let (server, handle) = b.build().map_err(|e| anyhow::anyhow!("OPC UA server configuration: {e}"))?;

    let mut tasks = Vec::new();
    tasks.push(tokio::spawn(async move {
        if let Err(e) = server.run_with(listener).await {
            tracing::error!("OPC UA server stopped: {e}");
        }
    }));
    let nm = handle
        .node_managers()
        .get_of_type::<TagsNodeManager>()
        .ok_or_else(|| anyhow::anyhow!("OPC UA tag node manager missing"))?;
    tasks.push(tokio::spawn(pump(nm, handle.clone(), store)));
    tracing::info!(%endpoint, listen = %addr, anonymous = settings.anonymous, unencrypted = settings.allow_unencrypted, "OPC UA server ready");
    Ok(OpcUaServer { handle, endpoint, addr, tasks })
}

/// Copies tag changes into the address space (which notifies subscriptions).
async fn pump(nm: Arc<TagsNodeManager>, handle: ServerHandle, store: Arc<TagStore>) {
    let mut rx = store.subscribe();
    let subs = handle.subscriptions().clone();
    let all = |nm: &TagsNodeManager| {
        let values: Vec<_> = store.ids().map(|id| (id, convert::data_value(&store.get(id), convert::eng_type(&store, id)))).collect();
        let _ = nm.set_values(&subs, values.iter().map(|(id, v)| (&nm.inner().nodes[*id as usize], None, v.clone())));
    };
    all(&nm);
    loop {
        tokio::select! {
            _ = handle.token().cancelled() => return,
            r = rx.recv() => match r {
                Ok(first) => {
                    let mut batch = vec![first];
                    while let Ok(c) = rx.try_recv() {
                        batch.push(c);
                    }
                    let values: Vec<_> = batch
                        .iter()
                        .filter_map(|c| nm.inner().nodes.get(c.id as usize).map(|n| (n, convert::data_value(&c.sample, convert::eng_type(&store, c.id)))))
                        .collect();
                    let _ = nm.set_values(&subs, values.into_iter().map(|(n, v)| (n, None, v)));
                }
                Err(RecvError::Lagged(_)) => all(&nm),
                Err(RecvError::Closed) => return,
            },
        }
    }
}

impl OpcUaServer {
    /// `opc.tcp://<host>:<port>/`
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    /// Closes every session and the listener.
    pub async fn stop(self) {
        self.handle.cancel();
        for t in self.tasks {
            if tokio::time::timeout(STOP_GRACE, t).await.is_err() {
                tracing::warn!("OPC UA server did not stop in time");
            }
        }
        tracing::debug!("OPC UA server stopped");
    }
}
