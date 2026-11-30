//! The address space: `Objects/<project>/Tags/<tag>`, one variable per tag
//! (`ns=<n>;s=<tag name>`), and writes that go through the tag store (to the
//! device for driver tags), answering the device's result.

use crate::convert;
use async_trait::async_trait;
use moviclone_model::Project;
use moviclone_tagdb::{TagId, TagStore};
use opcua::server::address_space::{add_namespaces, validate_node_write, AccessLevel, AddressSpace, ObjectBuilder, VariableBuilder};
use opcua::server::diagnostics::NamespaceMetadata;
use opcua::server::node_manager::memory::{InMemoryNodeManager, InMemoryNodeManagerBuilder, InMemoryNodeManagerImpl};
use opcua::server::node_manager::{NodeManagerBuilder, RequestContext, ServerContext, WriteNode};
use opcua::sync::RwLock;
use opcua::types::{AttributeId, LocalizedText, NodeId, ObjectId, ObjectTypeId, StatusCode, VariableTypeId};
use std::collections::HashMap;
use std::sync::Arc;

pub type TagsNodeManager = InMemoryNodeManager<Tags>;

pub struct Tags {
    namespace: NamespaceMetadata,
    store: Arc<TagStore>,
    /// Variable node of each tag, by tag id.
    pub nodes: Vec<NodeId>,
    ids: HashMap<NodeId, TagId>,
}

/// Namespace of the project's nodes.
pub fn namespace_uri(project: &Project) -> String {
    format!("urn:moviclone:project:{}", project.meta.name.replace(char::is_whitespace, "_"))
}

pub fn builder(project: &Project, store: Arc<TagStore>) -> impl NodeManagerBuilder {
    let uri = namespace_uri(project);
    let title = project.meta.name.clone();
    let site = project.meta.site.clone();
    InMemoryNodeManagerBuilder::new(move |context: ServerContext, space: &mut AddressSpace| {
        let ns = add_namespaces(&context, space, &[uri.as_str()])[0];
        let root = NodeId::new(ns, "Project");
        let folder = NodeId::new(ns, "Tags");
        let desc = match &site {
            Some(s) => format!("{title} ({s})"),
            None => title.clone(),
        };
        ObjectBuilder::new(&root, title.as_str(), title.as_str())
            .description(LocalizedText::from(desc.as_str()))
            .organized_by(ObjectId::ObjectsFolder)
            .has_type_definition(ObjectTypeId::FolderType)
            .insert(space);
        ObjectBuilder::new(&folder, "Tags", "Tags")
            .organized_by(root.clone())
            .has_type_definition(ObjectTypeId::FolderType)
            .insert(space);

        let mut nodes = Vec::with_capacity(store.len());
        let mut ids = HashMap::with_capacity(store.len());
        for id in store.ids() {
            let def = store.def(id);
            let node = NodeId::new(ns, def.name.as_str());
            let mut level = AccessLevel::CURRENT_READ;
            if def.access.writes() {
                level |= AccessLevel::CURRENT_WRITE;
            }
            let ty = convert::eng_type(&store, id);
            let mut b = VariableBuilder::new(&node, def.name.as_str(), def.name.as_str())
                .data_type(convert::data_type(ty))
                .value_rank(-1)
                .access_level(level)
                .user_access_level(level)
                .historizing(false)
                .organized_by(folder.clone())
                .has_type_definition(VariableTypeId::BaseDataVariableType);
            if let Some(d) = &def.description {
                b = b.description(LocalizedText::from(d.as_str()));
            }
            b.insert(space);
            if let Some(opcua::server::address_space::NodeType::Variable(v)) = space.find_mut(&node) {
                v.set_data_value(convert::data_value(&store.get(id), ty));
            }
            ids.insert(node.clone(), id);
            nodes.push(node);
        }
        Tags {
            namespace: NamespaceMetadata { namespace_uri: uri.clone(), namespace_index: ns, is_namespace_subset: Some(false), ..Default::default() },
            store: store.clone(),
            nodes,
            ids,
        }
    })
}

#[async_trait]
impl InMemoryNodeManagerImpl for Tags {
    async fn init(&self, _space: &mut AddressSpace, _context: ServerContext) {}

    fn name(&self) -> &str {
        "moviclone-tags"
    }

    fn namespaces(&self) -> Vec<NamespaceMetadata> {
        vec![self.namespace.clone()]
    }

    async fn write(
        &self,
        context: &RequestContext,
        space: &RwLock<AddressSpace>,
        nodes_to_write: &mut [&mut WriteNode],
    ) -> Result<(), StatusCode> {
        // Validate under the lock, write to the tag store (and device) without it.
        let mut jobs = Vec::new();
        {
            let space = space.read();
            let types = context.type_tree.read();
            for (i, w) in nodes_to_write.iter_mut().enumerate() {
                let value = w.value();
                let Some(node) = space.find(&value.node_id) else {
                    w.set_status(StatusCode::BadNodeIdUnknown);
                    continue;
                };
                if let Err(e) = validate_node_write(node, context, value, &*types) {
                    w.set_status(e);
                    continue;
                }
                let Some(&id) = self.ids.get(&value.node_id).filter(|&&id| value.attribute_id == AttributeId::Value && self.store.def(id).access.writes()) else {
                    w.set_status(StatusCode::BadNotWritable);
                    continue;
                };
                if value.index_range.has_range() {
                    w.set_status(StatusCode::BadWriteNotSupported);
                    continue;
                }
                match value.value.value.as_ref().map(|v| convert::value_of(v, convert::eng_type(&self.store, id))) {
                    Some(Ok(v)) => jobs.push((i, id, v)),
                    Some(Err(e)) => w.set_status(e),
                    None => w.set_status(StatusCode::BadTypeMismatch),
                }
            }
        }
        for (i, id, value) in jobs {
            let shown = value.to_string();
            let status = match self.store.write(id, value).await {
                Ok(()) => StatusCode::Good,
                Err(e) => {
                    tracing::warn!(user = %context.token.0, tag = %self.store.name(id), "OPC UA write refused: {e}");
                    convert::write_status(&e)
                }
            };
            if status.is_good() {
                tracing::info!(user = %context.token.0, tag = %self.store.name(id), value = %shown, "OPC UA write");
            }
            let user = (!context.token.is_anonymous()).then(|| context.token.0.as_str());
            moviclone_auth::audit::record(user, "write", self.store.name(id), Some(if status.is_good() { shown } else { format!("{shown}: {status}") }), "opcua", status.is_good());
            nodes_to_write[i].set_status(status);
        }
        Ok(())
    }
}
