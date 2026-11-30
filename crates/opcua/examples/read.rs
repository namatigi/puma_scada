//! Reads tags from a Moviclone OPC UA server, as any OPC UA client would.
//!
//! ```text
//! set MOVICLONE_OPCUA_USER=operator1
//! set MOVICLONE_OPCUA_PASSWORD=…
//! cargo run -p moviclone-opcua --example read -- opc.tcp://localhost:4840/ FM_01_MassFlow FM_01_Density
//! ```
//! Without a user the client connects anonymously (when the server allows it).

use opcua::client::{ClientBuilder, IdentityToken};
use opcua::crypto::SecurityPolicy;
use opcua::types::{AttributeId, MessageSecurityMode, NodeId, ReadValueId, TimestampsToReturn, Variant, VariableId};
use std::time::Duration;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let url = args.next().unwrap_or_else(|| "opc.tcp://localhost:4840/".into());
    let tags: Vec<String> = args.collect();
    let who = match (std::env::var("MOVICLONE_OPCUA_USER"), std::env::var("MOVICLONE_OPCUA_PASSWORD")) {
        (Ok(u), Ok(p)) => IdentityToken::UserName(u, p.into()),
        _ => IdentityToken::Anonymous,
    };
    let pki = std::env::temp_dir().join("moviclone-opcua-example-pki");
    let mut client = ClientBuilder::new()
        .application_name("Moviclone OPC UA example client")
        .application_uri("urn:moviclone:example-client")
        .pki_dir(pki)
        .create_sample_keypair(true)
        .trust_server_certs(true)
        .session_retry_limit(1)
        .client()
        .map_err(|e| anyhow::anyhow!("{e:?}"))?;
    let (session, lp) = client
        .connect_to_matching_endpoint((url.as_str(), SecurityPolicy::Basic256Sha256.to_str(), MessageSecurityMode::SignAndEncrypt), who)
        .await?;
    lp.spawn();
    tokio::time::timeout(Duration::from_secs(10), session.wait_for_connection()).await?;

    let ns_array = session
        .read(&[ReadValueId { node_id: VariableId::Server_NamespaceArray.into(), attribute_id: AttributeId::Value as u32, ..Default::default() }], TimestampsToReturn::Neither, 0.0)
        .await?;
    let Some(Variant::Array(a)) = &ns_array[0].value else { anyhow::bail!("no namespace array") };
    let ns = a
        .values
        .iter()
        .position(|v| matches!(v, Variant::String(s) if s.as_ref().starts_with("urn:moviclone:project:")))
        .ok_or_else(|| anyhow::anyhow!("not a Moviclone server"))? as u16;
    println!("connected to {url} (project namespace {ns})");
    let ids: Vec<_> = tags.iter().map(|t| ReadValueId { node_id: NodeId::new(ns, t.as_str()), attribute_id: AttributeId::Value as u32, ..Default::default() }).collect();
    for (t, v) in tags.iter().zip(session.read(&ids, TimestampsToReturn::Source, 0.0).await?) {
        println!("{t:<28} {:?}  {:?}  {}", v.value.unwrap_or(Variant::Empty), v.status.unwrap_or_default(), v.source_timestamp.map(|t| t.to_rfc3339()).unwrap_or_default());
    }
    let _ = session.disconnect().await;
    Ok(())
}
