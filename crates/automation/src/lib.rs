//! Events, schedules, recipes and reports (`automation.toml`): what the
//! runtime does by itself, and what operators trigger from the HMI.
//!
//! - **Events** run commands when a tag condition starts (rises above,
//!   falls below, becomes true…), never again while it lasts.
//! - **Schedules** run commands at a time of day, on chosen weekdays.
//! - **Recipes** store named value sets for a group of tags in the data folder
//!   and write a set to the devices on request.
//! - **Reports** are printable HTML documents with current values and history
//!   statistics, kept in `<data>/reports/`.
//!
//! Routes: see [`routes`] and docs/PROTOCOL.md.

mod conditions;
mod engine;
mod recipes;
mod report;
mod routes;

pub use conditions::{event_fires, schedule_due};
pub use engine::{Engine, FieldResult, ReportFile};
pub use recipes::{RecipeStore, ValueSet};
pub use routes::routes;
