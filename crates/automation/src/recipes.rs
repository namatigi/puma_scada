//! Recipe value sets: `<data>/recipes/<recipe>.json`, one file per recipe.
//!
//! The recipe (its fields and tags) is part of the project; the value sets are
//! operator data, so they live in the data folder and survive project saves.

use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// One stored set: field name → value.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ValueSet {
    pub values: BTreeMap<String, Json>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_by: Option<String>,
    #[serde(default)]
    pub saved_at: i64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct RecipeFile {
    #[serde(default)]
    sets: BTreeMap<String, ValueSet>,
}

pub struct RecipeStore {
    dir: PathBuf,
    lock: Mutex<()>,
}

/// A set name: 1–64 characters, no control characters or slashes.
pub fn check_set_name(name: &str) -> Result<(), String> {
    let n = name.trim();
    if n.is_empty() || n.chars().count() > 64 {
        return Err("a value set name has 1 to 64 characters".into());
    }
    if n.chars().any(|c| c.is_control() || c == '/' || c == '\\') {
        return Err(format!("value set name {n:?} may not contain slashes or control characters"));
    }
    Ok(())
}

fn file_stem(name: &str) -> String {
    name.chars().map(|c| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '_' }).collect()
}

impl RecipeStore {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir, lock: Mutex::new(()) }
    }

    fn path(&self, recipe: &str) -> PathBuf {
        self.dir.join(format!("{}.json", file_stem(recipe)))
    }

    fn read(path: &Path) -> Result<RecipeFile, String> {
        match std::fs::read_to_string(path) {
            Ok(t) => serde_json::from_str(&t).map_err(|e| format!("{} is not a recipe file: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(RecipeFile::default()),
            Err(e) => Err(format!("cannot read {}: {e}", path.display())),
        }
    }

    fn write(path: &Path, file: &RecipeFile) -> Result<(), String> {
        let dir = path.parent().ok_or("no folder")?;
        std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
        let tmp = path.with_extension("json.tmp");
        let text = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, text).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, path).map_err(|e| format!("cannot replace {}: {e}", path.display()))
    }

    pub fn sets(&self, recipe: &str) -> Result<BTreeMap<String, ValueSet>, String> {
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        Ok(Self::read(&self.path(recipe))?.sets)
    }

    pub fn get(&self, recipe: &str, set: &str) -> Result<Option<ValueSet>, String> {
        Ok(self.sets(recipe)?.remove(set))
    }

    pub fn save(&self, recipe: &str, set: &str, value: ValueSet) -> Result<(), String> {
        check_set_name(set)?;
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let path = self.path(recipe);
        let mut file = Self::read(&path)?;
        file.sets.insert(set.trim().to_string(), value);
        Self::write(&path, &file)
    }

    /// `true` when the set existed.
    pub fn delete(&self, recipe: &str, set: &str) -> Result<bool, String> {
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let path = self.path(recipe);
        let mut file = Self::read(&path)?;
        let existed = file.sets.remove(set).is_some();
        if existed {
            Self::write(&path, &file)?;
        }
        Ok(existed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sets_are_saved_listed_and_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let store = RecipeStore::new(dir.path().join("recipes"));
        assert!(store.sets("Day shift").unwrap().is_empty());
        let mut v = ValueSet::default();
        v.values.insert("Setpoint".into(), serde_json::json!(12.5));
        store.save("Day shift", "Summer", v.clone()).unwrap();
        assert_eq!(store.get("Day shift", "Summer").unwrap(), Some(v));
        assert!(dir.path().join("recipes/Day_shift.json").exists());
        assert!(store.delete("Day shift", "Summer").unwrap());
        assert!(!store.delete("Day shift", "Summer").unwrap());
        assert!(store.save("Day shift", " ", ValueSet::default()).is_err());
        assert!(store.save("Day shift", "a/b", ValueSet::default()).is_err());
    }
}
