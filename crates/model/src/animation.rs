//! Object animations, styles and access levels, for any screen element.
//!
//! Every animation reads an expression (see [`crate::expr`]): a tag name or a
//! formula over tags. In a screen file:
//!
//! ```toml
//! [[element]]
//! id = "Tank1"
//! kind = "shape"
//! shape = "rectangle"
//! x = 100.0
//! y = 80.0
//! w = 60.0
//! h = 200.0
//! access = "operator"
//!
//! [element.style]
//! fill = "#2b2d31"
//! font_size = 14.0
//! bold = true
//!
//! [element.animation]
//! visible = "Tank1_InService"
//! blink = "Tank1_Level > 95"
//! bar = { value = "Tank1_Level", min = 0.0, max = 100.0, color = "#3d8bfd" }
//! colors = { value = "Tank1_Level", steps = [{ at = 0.0, color = "#2e7d32" }, { at = 90.0, color = "#c62828" }] }
//! ```

use crate::expr;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// The least role that may operate an object (click its commands, type a value).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccessLevel {
    Viewer,
    Operator,
    Engineer,
    Admin,
}

/// How an element looks; anything left out keeps the element's own look.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Style {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub italic: bool,
    /// Text colour.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Background / fill colour.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill: Option<String>,
    /// Border / line colour.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stroke: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stroke_width: Option<f64>,
    /// Text alignment: `left`, `center` or `right`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub align: Option<String>,
}

impl Style {
    pub fn is_empty(&self) -> bool {
        *self == Style::default()
    }
}

/// Dynamic properties driven by expressions.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Animation {
    /// Shown only while true.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible: Option<String>,
    /// Blinks while true.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blink: Option<String>,
    /// Operable only while true (otherwise greyed out).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enable: Option<String>,
    /// Colour by thresholds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub colors: Option<ColorSteps>,
    /// Filled like a level gauge.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bar: Option<Bar>,
    /// Moved by up to `dx`, `dy` as the value goes from `min` to `max`.
    #[serde(default, rename = "move", skip_serializing_if = "Option::is_none")]
    pub move_by: Option<Move>,
    /// Scaled about its centre from `from` to `to` (1 = own size).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale: Option<Span>,
    /// Rotated about its centre from `from` to `to` degrees.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotate: Option<Span>,
    /// Opacity from `from` to `to` (0 to 1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opacity: Option<Span>,
    /// Text (labels, buttons, shapes) from a value, optionally through a table.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<TextFrom>,
}

impl Animation {
    pub fn is_empty(&self) -> bool {
        *self == Animation::default()
    }

    /// Every expression, with the name of the animation it drives.
    pub fn expressions(&self) -> Vec<(&'static str, &str)> {
        [
            ("visible", self.visible.as_ref()),
            ("blink", self.blink.as_ref()),
            ("enable", self.enable.as_ref()),
            ("colors", self.colors.as_ref().map(|c| &c.value)),
            ("bar", self.bar.as_ref().map(|b| &b.value)),
            ("move", self.move_by.as_ref().map(|m| &m.value)),
            ("scale", self.scale.as_ref().map(|s| &s.value)),
            ("rotate", self.rotate.as_ref().map(|s| &s.value)),
            ("opacity", self.opacity.as_ref().map(|s| &s.value)),
            ("text", self.text.as_ref().map(|t| &t.value)),
        ]
        .into_iter()
        .filter_map(|(n, e)| e.map(|e| (n, e.as_str())))
        .collect()
    }

    /// Tags the expressions read (those that parse).
    pub fn tags(&self) -> BTreeSet<String> {
        self.expressions().into_iter().filter_map(|(_, e)| expr::parse(e).ok()).flat_map(|e| expr::tags(&e)).collect()
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ColorTarget {
    /// Background / fill.
    #[default]
    Fill,
    /// Text.
    Text,
    /// Border / line.
    Stroke,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ColorSteps {
    pub value: String,
    #[serde(default, skip_serializing_if = "crate::is_default")]
    pub target: ColorTarget,
    /// The colour of the last step whose `at` the value reaches (sorted by `at`).
    pub steps: Vec<ColorStep>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ColorStep {
    pub at: f64,
    pub color: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    #[default]
    Up,
    Down,
    Left,
    Right,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bar {
    pub value: String,
    #[serde(default)]
    pub min: f64,
    #[serde(default = "hundred")]
    pub max: f64,
    #[serde(default, skip_serializing_if = "crate::is_default")]
    pub direction: Direction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

fn hundred() -> f64 {
    100.0
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Move {
    pub value: String,
    #[serde(default)]
    pub min: f64,
    #[serde(default = "hundred")]
    pub max: f64,
    #[serde(default)]
    pub dx: f64,
    #[serde(default)]
    pub dy: f64,
}

/// A value range mapped onto an output range.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Span {
    pub value: String,
    #[serde(default)]
    pub min: f64,
    #[serde(default = "hundred")]
    pub max: f64,
    pub from: f64,
    pub to: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TextFrom {
    pub value: String,
    /// .NET-style number format for the value, e.g. `#0.0`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    /// Text for given values, e.g. `{ "0" = "Stopped", "1" = "Running" }`
    /// (booleans as `true` / `false`). Other values show formatted.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub map: BTreeMap<String, String>,
}
