//! `automation.toml`: what the runtime does by itself or on request, beyond
//! polling and alarms.
//!
//! ```toml
//! [[event]]                      # commands when a tag condition starts
//! name = "FM01_Stopped"
//! tag = "FM_01_MassFlow"
//! when = "falls-below"
//! limit = 1.0
//! [[event.command]]
//! action = "report"
//! report = "FM01 batch"
//!
//! [[recipe]]                     # named value sets for a group of tags
//! name = "Gasoline loading"
//! [[recipe.field]]
//! name = "Density setpoint"
//! tag = "FM_04_Density_SP"
//! unit = "kg/m³"
//!
//! [[report]]                     # a printable report of tag values and history
//! name = "FM01 batch"
//! title = "HFO meter FM_01"
//! tags = ["FM_01_MassFlow", "FM_01_Mass_Total"]
//! history_hours = 24
//!
//! [[schedule]]                   # commands at a time of day
//! name = "Daily report"
//! at = "06:00"
//! days = ["mon", "tue", "wed", "thu", "fri"]
//! [[schedule.command]]
//! action = "report"
//! report = "FM01 batch"
//! ```

use crate::Command;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Automation {
    #[serde(rename = "event", default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<Event>,
    #[serde(rename = "recipe", default, skip_serializing_if = "Vec::is_empty")]
    pub recipes: Vec<Recipe>,
    #[serde(rename = "report", default, skip_serializing_if = "Vec::is_empty")]
    pub reports: Vec<ReportLayout>,
    #[serde(rename = "schedule", default, skip_serializing_if = "Vec::is_empty")]
    pub schedules: Vec<Schedule>,
}

impl Automation {
    pub fn is_empty(&self) -> bool {
        self.events.is_empty() && self.recipes.is_empty() && self.reports.is_empty() && self.schedules.is_empty()
    }

    pub fn recipe(&self, name: &str) -> Option<&Recipe> {
        self.recipes.iter().find(|r| r.name == name)
    }

    pub fn report(&self, name: &str) -> Option<&ReportLayout> {
        self.reports.iter().find(|r| r.name == name)
    }
}

/// Commands that run when a condition on a tag starts (an edge, not a level).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Event {
    pub name: String,
    pub tag: String,
    pub when: EventWhen,
    /// For `rises-above`, `falls-below` and `equals`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<f64>,
    #[serde(default = "crate::default_true", skip_serializing_if = "crate::is_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "command", default)]
    pub commands: Vec<Command>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EventWhen {
    /// Any change of the value.
    Changes,
    BecomesTrue,
    BecomesFalse,
    RisesAbove,
    FallsBelow,
    Equals,
}

impl EventWhen {
    pub fn needs_limit(self) -> bool {
        matches!(self, EventWhen::RisesAbove | EventWhen::FallsBelow | EventWhen::Equals)
    }
}

/// A group of tags whose values are stored as named sets and written together.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Recipe {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "field", default)]
    pub fields: Vec<RecipeField>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecipeField {
    pub name: String,
    pub tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
}

/// A printable report: current values of its tags and, with `history_hours`,
/// their minimum, average and maximum over that period.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReportLayout {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_hours: Option<u32>,
}

/// Commands at a time of day (local time of the runtime), on some weekdays.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Schedule {
    pub name: String,
    /// `HH:MM`, 24-hour.
    pub at: String,
    /// Empty: every day.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub days: Vec<Weekday>,
    #[serde(default = "crate::default_true", skip_serializing_if = "crate::is_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "command", default)]
    pub commands: Vec<Command>,
}

impl Schedule {
    /// Minutes after midnight, or `None` when `at` is not `HH:MM`.
    pub fn minute_of_day(&self) -> Option<u32> {
        let (h, m) = self.at.trim().split_once(':')?;
        let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
        (h < 24 && m < 60 && self.at.trim().len() == 5).then_some(h * 60 + m)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Weekday {
    Mon,
    Tue,
    Wed,
    Thu,
    Fri,
    Sat,
    Sun,
}

impl Weekday {
    /// Monday = 0 … Sunday = 6.
    pub fn index(self) -> u32 {
        self as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automation_file_round_trips() {
        let text = r#"
[[event]]
name = "Stopped"
tag = "Flow"
when = "falls-below"
limit = 1.0
[[event.command]]
action = "write-tag"
tag = "Lamp"
value = "1"

[[recipe]]
name = "Day"
[[recipe.field]]
name = "Setpoint"
tag = "SP"
unit = "m3/h"

[[report]]
name = "Shift"
tags = ["Flow"]
history_hours = 8

[[schedule]]
name = "Morning"
at = "06:30"
days = ["mon", "fri"]
[[schedule.command]]
action = "report"
report = "Shift"
"#;
        let a: Automation = toml::from_str(text).unwrap();
        assert_eq!(a.events[0].when, EventWhen::FallsBelow);
        assert!(a.events[0].enabled);
        assert_eq!(a.recipes[0].fields[0].tag, "SP");
        assert_eq!(a.schedules[0].minute_of_day(), Some(390));
        assert_eq!(a.schedules[0].days, vec![Weekday::Mon, Weekday::Fri]);
        let back: Automation = toml::from_str(&toml::to_string(&a).unwrap()).unwrap();
        assert_eq!(back, a);
    }

    #[test]
    fn schedule_times_are_checked() {
        let s = |at: &str| Schedule { name: "x".into(), at: at.into(), days: vec![], enabled: true, description: None, commands: vec![] };
        assert_eq!(s("00:00").minute_of_day(), Some(0));
        assert_eq!(s("23:59").minute_of_day(), Some(1439));
        for bad in ["24:00", "6:00", "06:60", "06-00", ""] {
            assert_eq!(s(bad).minute_of_day(), None, "{bad}");
        }
    }
}
