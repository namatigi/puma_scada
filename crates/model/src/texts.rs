//! Texts in several languages (`texts.toml`). A screen text, button caption
//! or alarm message written as `@Id` is looked up here in the language the
//! operator chose (falling back to the default language, then to the id).
//!
//! ```toml
//! languages = ["en", "sw", "fr"]
//! default = "en"
//!
//! [text.Start]
//! en = "Start"
//! sw = "Anza"
//! fr = "Démarrer"
//! ```

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Texts {
    /// Language codes, e.g. `en`, `sw`, `fr`, in the order the HMI lists them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub languages: Vec<String>,
    /// Shown until the operator picks another; the first language when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    /// Text id → language → text.
    #[serde(rename = "text", default, skip_serializing_if = "BTreeMap::is_empty")]
    pub entries: BTreeMap<String, BTreeMap<String, String>>,
}

impl Texts {
    pub fn is_empty(&self) -> bool {
        self.languages.is_empty() && self.entries.is_empty() && self.default.is_none()
    }

    pub fn default_language(&self) -> Option<&str> {
        self.default.as_deref().or(self.languages.first().map(String::as_str))
    }

    /// `text` in `lang`: `@Id` is looked up, anything else is returned as it is.
    pub fn resolve<'a>(&'a self, text: &'a str, lang: &str) -> &'a str {
        let Some(id) = text.strip_prefix('@') else { return text };
        let Some(e) = self.entries.get(id) else { return text };
        e.get(lang).or_else(|| self.default_language().and_then(|d| e.get(d))).map(String::as_str).unwrap_or(text)
    }
}

/// The text id a string refers to (`@Start` → `Start`).
pub fn text_ref(s: &str) -> Option<&str> {
    s.strip_prefix('@').filter(|id| !id.is_empty() && id.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '.' || c == '-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn texts_resolve_with_fallbacks() {
        let t: Texts = toml::from_str("languages = [\"en\", \"sw\"]\n[text.Start]\nen = \"Start\"\nsw = \"Anza\"\n[text.Stop]\nen = \"Stop\"\n").unwrap();
        assert_eq!(t.resolve("@Start", "sw"), "Anza");
        assert_eq!(t.resolve("@Stop", "sw"), "Stop", "falls back to the default language");
        assert_eq!(t.resolve("@Nope", "sw"), "@Nope");
        assert_eq!(t.resolve("Plain", "sw"), "Plain");
        assert_eq!(text_ref("@Start"), Some("Start"));
        assert_eq!(text_ref("@ x"), None);
        assert_eq!(toml::from_str::<Texts>(&toml::to_string(&t).unwrap()).unwrap(), t);
    }
}
