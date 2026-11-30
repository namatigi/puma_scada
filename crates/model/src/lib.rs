//! Typed project model for Moviclone.
//!
//! A project is a folder of small TOML files (see [`io`]). Every file deserializes
//! straight into these types, so a malformed address, an unknown data type or a
//! plain-text password is rejected when the project loads, not when the plant runs.
//! Cross-references between files (tag names, stations, screens) are checked by the
//! `moviclone-check` crate.

use serde::{Deserialize, Serialize};
use std::fmt;

pub mod io;
pub use io::{load_project, save_project, LoadError, SourceMap};

pub mod alarm;
pub use alarm::{Alarm, AlarmCondition, AlarmSeverity};

pub mod automation;
pub mod texts;
pub use texts::Texts;
pub mod animation;
pub mod expr;
pub use animation::{AccessLevel, Animation, Style};
pub use automation::{Automation, Event, EventWhen, Recipe, RecipeField, ReportLayout, Schedule, Weekday};

/// A whole project, assembled from its files. Also the shape of the JSON
/// "bundle" that the runtime serves to the HMI and studio (`GET /api/bundle`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Project {
    pub meta: ProjectMeta,
    #[serde(default)]
    pub tags: Vec<Tag>,
    #[serde(default)]
    pub drivers: Vec<Driver>,
    #[serde(default)]
    pub data: DataConfig,
    #[serde(default)]
    pub alarms: Vec<Alarm>,
    #[serde(default)]
    pub screens: Vec<Screen>,
    /// Events, recipes, report layouts and schedules (`automation.toml`).
    #[serde(default)]
    pub automation: Automation,
    /// Texts in several languages (`texts.toml`).
    #[serde(default)]
    pub texts: Texts,
}

impl Project {
    pub fn tag(&self, name: &str) -> Option<&Tag> {
        self.tags.iter().find(|t| t.name == name)
    }
    pub fn screen(&self, name: &str) -> Option<&Screen> {
        self.screens.iter().find(|s| s.name == name)
    }
    pub fn driver(&self, name: &str) -> Option<&Driver> {
        self.drivers.iter().find(|d| d.name == name)
    }
}

// ---------------------------------------------------------------- project.toml

/// `project.toml`
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectMeta {
    pub name: String,
    /// Where the project runs, e.g. the depot name; shown in the HMI's top bar.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default = "default_culture")]
    pub culture: String,
    /// Screen shown at start-up (a screen name).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_screen: Option<String>,
    #[serde(default)]
    pub sampling: Sampling,
    /// Report layouts the project refers to. Not converted yet; listed so that
    /// report commands can be checked.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reports: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<Origin>,
    /// The runtime's OPC UA server (`[opcua]`); none when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opcua: Option<OpcUaSettings>,
    /// Alarm notification by email (`[email]`); none when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<EmailSettings>,
}

/// SMTP server and who gets which alarms by email.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EmailSettings {
    pub server: String,
    #[serde(default = "default_smtp_port")]
    pub port: u16,
    /// `starttls` (port 587), `tls` (port 465) or `none` (a relay on a trusted network).
    #[serde(default, skip_serializing_if = "is_default")]
    pub security: EmailSecurity,
    /// Sender address, e.g. `SCADA Kurasini <scada@depot.example>`.
    pub from: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// `secret://name`, from `MOVICLONE_SECRET_<NAME>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<SecretRef>,
    #[serde(rename = "notify", default, skip_serializing_if = "Vec::is_empty")]
    pub rules: Vec<EmailRule>,
}

fn default_smtp_port() -> u16 {
    587
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EmailSecurity {
    #[default]
    Starttls,
    Tls,
    None,
}

/// Alarms of at least `severity` (and of `area`, when given) are mailed to `to`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EmailRule {
    pub to: Vec<String>,
    #[serde(default = "default_rule_severity")]
    pub severity: AlarmSeverity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub area: Option<String>,
    /// Also mail when the alarm clears.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cleared: bool,
}

fn default_rule_severity() -> AlarmSeverity {
    AlarmSeverity::High
}

/// OPC UA server (IEC 62541) of the runtime: the project's tags as variables
/// that clients browse, read, subscribe to and (operators) write. Users are the
/// HMI's users; viewers read, operators and above also write.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpcUaSettings {
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub enabled: bool,
    /// Address and port to listen on (`0.0.0.0:4840`: every network interface).
    #[serde(default = "default_opcua_listen")]
    pub listen: String,
    /// Host name clients use in endpoint URLs; the computer's name when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// Clients may browse and read without signing in (never write).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub anonymous: bool,
    /// Also offer an endpoint without signing and encryption (security policy
    /// None). User names and passwords are never accepted on it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_unencrypted: bool,
    /// Accept every client application certificate instead of only those in
    /// `<data>/opcua/pki/trusted` (new ones land in `pki/rejected`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub trust_all_clients: bool,
}

pub fn default_opcua_listen() -> String {
    "0.0.0.0:4840".into()
}

impl Default for OpcUaSettings {
    fn default() -> Self {
        Self { enabled: true, listen: default_opcua_listen(), host: None, anonymous: false, allow_unencrypted: false, trust_all_clients: false }
    }
}

impl Default for ProjectMeta {
    fn default() -> Self {
        Self {
            name: "untitled".into(),
            site: None,
            description: None,
            culture: default_culture(),
            main_screen: None,
            sampling: Sampling::default(),
            reports: Vec::new(),
            origin: None,
            opcua: None,
            email: None,
        }
    }
}

fn default_culture() -> String {
    "en-us".into()
}

/// Subscription timing for clients.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sampling {
    pub fast_ms: u32,
    pub slow_ms: u32,
    pub publish_ms: u32,
}

impl Default for Sampling {
    fn default() -> Self {
        Self { fast_ms: 500, slow_ms: 5000, publish_ms: 250 }
    }
}

/// Where the project was imported from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Origin {
    pub tool: String,
    pub version: String,
    pub project_id: String,
}

// ---------------------------------------------------------------- tags.toml

/// One process value.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Tag {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "type")]
    pub data_type: DataType,
    #[serde(default, skip_serializing_if = "is_default")]
    pub access: Access,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<Address>,
    /// Historian that records this tag.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub historian: Option<String>,
    /// Identifier in the system the tag was imported from (Movicon NodeId GUID).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_id: Option<String>,
    /// Engineering unit, e.g. `mTon/hr`; displays without their own unit show it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    /// Linear scaling of a device tag: the device's raw range maps onto the
    /// engineering range (reads raw → engineering, writes back).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale: Option<Scale>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scale {
    pub raw_min: f64,
    pub raw_max: f64,
    pub eng_min: f64,
    pub eng_max: f64,
    /// Keep engineering values inside eng_min..eng_max.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clamp: bool,
}

impl Scale {
    pub fn is_valid(&self) -> bool {
        self.raw_max != self.raw_min && [self.raw_min, self.raw_max, self.eng_min, self.eng_max].iter().all(|v| v.is_finite())
    }
    /// Raw device value to engineering value.
    pub fn to_eng(&self, raw: f64) -> f64 {
        let v = self.eng_min + (raw - self.raw_min) * (self.eng_max - self.eng_min) / (self.raw_max - self.raw_min);
        if self.clamp {
            v.clamp(self.eng_min.min(self.eng_max), self.eng_min.max(self.eng_max))
        } else {
            v
        }
    }
    /// Engineering value to raw device value.
    pub fn to_raw(&self, eng: f64) -> f64 {
        if self.eng_max == self.eng_min {
            return self.raw_min;
        }
        self.raw_min + (eng - self.eng_min) * (self.raw_max - self.raw_min) / (self.eng_max - self.eng_min)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DataType {
    Bool,
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    I64,
    U64,
    F32,
    F64,
    String,
}

impl DataType {
    /// 16-bit registers the value occupies; `None` for single bits.
    /// Strings use 32 bytes, the Movicon Modbus default.
    pub fn registers(self) -> Option<u16> {
        match self {
            DataType::Bool => None,
            DataType::I8 | DataType::U8 | DataType::I16 | DataType::U16 => Some(1),
            DataType::I32 | DataType::U32 | DataType::F32 => Some(2),
            DataType::I64 | DataType::U64 | DataType::F64 => Some(4),
            DataType::String => Some(16),
        }
    }
}

/// Direction of the link to the field device.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Access {
    /// Polled from the device; writes are refused.
    #[default]
    Read,
    /// Polled, and written back when changed.
    ReadWrite,
    /// Written only, never polled.
    Write,
}

impl Access {
    pub fn reads(self) -> bool {
        matches!(self, Access::Read | Access::ReadWrite)
    }
    pub fn writes(self) -> bool {
        matches!(self, Access::ReadWrite | Access::Write)
    }
}

/// Where a tag lives on a device.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Address {
    Modbus(ModbusAddress),
}

impl Address {
    pub fn driver(&self) -> &str {
        match self {
            Address::Modbus(m) => &m.driver,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModbusAddress {
    /// Driver file name in `drivers/`, without extension.
    pub driver: String,
    pub station: String,
    pub area: ModbusArea,
    /// Register or bit number as configured, interpreted with the station's
    /// `addressing` (one-based or zero-based).
    pub register: u16,
    /// How writes are sent. Only meaningful for coils and holding registers.
    #[serde(default, skip_serializing_if = "is_default")]
    pub write: ModbusWrite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModbusArea {
    Coil,
    DiscreteInput,
    InputRegister,
    HoldingRegister,
}

impl ModbusArea {
    pub fn is_bit(self) -> bool {
        matches!(self, ModbusArea::Coil | ModbusArea::DiscreteInput)
    }
    pub fn is_writable(self) -> bool {
        matches!(self, ModbusArea::Coil | ModbusArea::HoldingRegister)
    }
    /// Largest single read the protocol allows, in bits or registers.
    pub fn max_read(self) -> u16 {
        if self.is_bit() {
            2000
        } else {
            125
        }
    }
}

impl fmt::Display for ModbusArea {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            ModbusArea::Coil => "coil",
            ModbusArea::DiscreteInput => "discrete-input",
            ModbusArea::InputRegister => "input-register",
            ModbusArea::HoldingRegister => "holding-register",
        })
    }
}

/// Write function: single (FC5/FC6), multiple (FC15/FC16) or masked (FC22).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModbusWrite {
    #[default]
    Multiple,
    Single,
    Mask,
}

// ---------------------------------------------------------------- drivers/*.toml

/// One driver instance, stored as `drivers/<name>.toml`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Driver {
    /// File stem; tags refer to the driver by this name.
    pub name: String,
    #[serde(flatten)]
    pub config: DriverConfig,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum DriverConfig {
    ModbusTcp(ModbusTcp),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModbusTcp {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub host: String,
    #[serde(default = "default_modbus_port")]
    pub port: u16,
    #[serde(default = "default_poll_ms")]
    pub poll_ms: u32,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u32,
    #[serde(default = "default_true")]
    pub keep_open: bool,
    #[serde(rename = "station", default)]
    pub stations: Vec<ModbusStation>,
}

/// Whether `host` can be a device's address: an IPv4 or IPv6 address or a
/// host name (letters, digits, `-`, `.`, `_`), without a scheme, port or spaces.
pub fn valid_host(host: &str) -> bool {
    if host.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    !host.is_empty()
        && host.len() <= 253
        && !host.starts_with(['.', '-'])
        && !host.ends_with(['.', '-'])
        && !host.contains("..")
        && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModbusStation {
    pub name: String,
    pub unit_id: u8,
    #[serde(default, skip_serializing_if = "is_default")]
    pub addressing: Addressing,
    #[serde(default = "default_retries")]
    pub max_retries: u32,
}

/// How configured register numbers map to protocol addresses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Addressing {
    /// Register 1 is protocol address 0.
    #[default]
    OneBased,
    /// Register 0 is protocol address 0.
    ZeroBased,
}

fn default_modbus_port() -> u16 {
    502
}
fn default_poll_ms() -> u32 {
    500
}
fn default_timeout_ms() -> u32 {
    5000
}
fn default_retries() -> u32 {
    3
}
pub(crate) fn default_true() -> bool {
    true
}
pub(crate) fn is_true(v: &bool) -> bool {
    *v
}

// ---------------------------------------------------------------- data.toml

/// `data.toml`: databases, historians and data loggers.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DataConfig {
    #[serde(rename = "database", default, skip_serializing_if = "Vec::is_empty")]
    pub databases: Vec<Database>,
    #[serde(rename = "historian", default, skip_serializing_if = "Vec::is_empty")]
    pub historians: Vec<Historian>,
    #[serde(rename = "logger", default, skip_serializing_if = "Vec::is_empty")]
    pub loggers: Vec<DataLogger>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Database {
    pub name: String,
    pub provider: DbProvider,
    pub server: String,
    pub database: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    /// Always a reference into the secret store, never the password itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<SecretRef>,
    #[serde(default, skip_serializing_if = "is_default")]
    pub integrated_auth: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DbProvider {
    Mssql,
    Postgres,
    Sqlite,
}

/// A `secret://name` reference, resolved from the OS keychain or environment at
/// start-up. Anything else fails to deserialize, so a password typed into a
/// project file is rejected.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct SecretRef(String);

impl SecretRef {
    pub const PREFIX: &'static str = "secret://";

    pub fn new(name: &str) -> Result<Self, String> {
        Self::try_from(format!("{}{}", Self::PREFIX, name))
    }
    /// The name after `secret://`.
    pub fn name(&self) -> &str {
        &self.0[Self::PREFIX.len()..]
    }
}

impl TryFrom<String> for SecretRef {
    type Error = String;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        let name = s.strip_prefix(Self::PREFIX).ok_or_else(|| {
            "expected a secret reference like \"secret://main-sql\"; passwords must not be stored in project files".to_string()
        })?;
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) {
            return Err(format!("invalid secret name {name:?}: use letters, digits, '-', '_' or '.'"));
        }
        Ok(Self(s))
    }
}

impl From<SecretRef> for String {
    fn from(s: SecretRef) -> String {
        s.0
    }
}

impl fmt::Display for SecretRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Records tag values over time (trends).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Historian {
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub database: String,
    /// Records older than this are deleted.
    pub max_age_s: u64,
}

/// Writes rows of selected tags into a table.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DataLogger {
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub database: String,
    pub table: String,
    pub record: Recording,
    pub max_age_s: u64,
    #[serde(rename = "column", default)]
    pub columns: Vec<LoggerColumn>,
}

/// `record = "on-change"` or `record = { every-s = 60 }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Recording {
    /// A row whenever any column's tag changes.
    OnChange,
    /// A row every N seconds.
    EveryS(u32),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LoggerColumn {
    pub name: String,
    pub tag: String,
}

// ---------------------------------------------------------------- screens/*.toml

/// One operator screen, stored as `screens/<name>.toml`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Screen {
    pub name: String,
    pub width: f64,
    pub height: f64,
    /// CSS colour or gradient.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_id: Option<String>,
    #[serde(rename = "element", default)]
    pub elements: Vec<Element>,
}

/// A positioned object on a screen. Coordinates are in screen units, origin top-left.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Element {
    pub id: String,
    #[serde(flatten)]
    pub kind: ElementKind,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// Clockwise, in degrees, about the element's centre.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub rotation: f64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub on_click: Vec<Command>,
    /// The least role that may operate the object (default: operator).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<AccessLevel>,
    #[serde(default, skip_serializing_if = "Style::is_empty")]
    pub style: Style,
    #[serde(default, skip_serializing_if = "Animation::is_empty")]
    pub animation: Animation,
}

impl Element {
    /// Kinds that draw a text an animation can replace (labels and buttons
    /// always do).
    pub fn kind_has_text(&self) -> bool {
        matches!(self.kind, ElementKind::Label { .. } | ElementKind::Button { .. } | ElementKind::Shape { .. })
    }

    /// The tag an element reads or writes directly (not through animations).
    pub fn tag(&self) -> Option<&str> {
        match &self.kind {
            ElementKind::Display { tag, .. }
            | ElementKind::Pipeline { tag, .. }
            | ElementKind::Symbol { tag, .. }
            | ElementKind::Gauge { tag, .. }
            | ElementKind::BarGraph { tag, .. }
            | ElementKind::Slider { tag, .. }
            | ElementKind::Switch { tag, .. }
            | ElementKind::ComboBox { tag, .. } => tag.as_deref(),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ElementKind {
    /// Static text.
    Label { text: String },
    /// Shows a tag value; operators can type a new value when `editable`.
    Display {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unit: Option<String>,
        /// .NET-style numeric format, e.g. `#0.000`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        format: Option<String>,
        #[serde(default, skip_serializing_if = "is_default")]
        editable: bool,
    },
    Button { text: String },
    /// A pipe drawn through `points`, relative to the element's x/y.
    Pipeline {
        points: Vec<[f64; 2]>,
        thickness: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fill: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stroke: Option<String>,
        /// Tag that animates the pipe: while it is flowing (see `flow_min`)
        /// dashes move along the pipe.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
        /// Colour of the moving dashes, usually the product's colour
        /// (Gasoline `#FF4D4D`, Jet A-1 `#F4F4F4`, ...). Default: the theme's flow colour.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        flow_color: Option<String>,
        /// The pipe counts as flowing when the tag is above this value (for
        /// example 1 mTon/hr, so meter noise at standstill does not animate).
        /// Default: any non-zero / true value.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        flow_min: Option<f64>,
        /// Product moves against the order of `points` (positive tag values).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        flow_reverse: bool,
    },
    /// Graphic from a symbol library. `symbol` names a library entry; imported
    /// Movicon symbols keep their original name as `movicon:<SymbolName>` until
    /// they are mapped to a Moviclone symbol.
    Symbol {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        symbol: Option<String>,
        /// Tag that drives the symbol's state (open/closed, running, colour).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
    },
    /// Live and historical trend of one or more tags.
    Trend {
        #[serde(default)]
        tags: Vec<String>,
        /// Historian to read past values from.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        historian: Option<String>,
        /// Visible time window in seconds.
        #[serde(default = "default_trend_span")]
        span_s: u32,
    },
    /// Table of recorded rows from a historian or data logger.
    HistoryTable {
        source: String,
    },
    /// Active and recent alarms, optionally limited to one area.
    AlarmList {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        area: Option<String>,
    },
    /// Rectangle, ellipse, line or polygon, with an optional text (colours in `style`).
    Shape {
        shape: ShapeKind,
        /// Line and polygon points, relative to the element.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        points: Vec<[f64; 2]>,
        /// Corner radius of a rectangle.
        #[serde(default, skip_serializing_if = "is_zero")]
        radius: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    /// A picture: an http(s) URL, a path under the web folder, or a data: URL.
    Image {
        src: String,
        #[serde(default, skip_serializing_if = "is_default")]
        fit: ImageFit,
    },
    /// Round dial with a needle.
    Gauge {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
        #[serde(default)]
        min: f64,
        #[serde(default = "hundred")]
        max: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unit: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        format: Option<String>,
        /// Coloured ranges on the scale: each from its `at` to the next one.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        bands: Vec<animation::ColorStep>,
    },
    /// Bar with a scale.
    BarGraph {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
        #[serde(default)]
        min: f64,
        #[serde(default = "hundred")]
        max: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unit: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        format: Option<String>,
        #[serde(default, skip_serializing_if = "is_default")]
        direction: animation::Direction,
        /// The bar takes the colour of the last band its value reaches.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        bands: Vec<animation::ColorStep>,
    },
    /// Operators drag to set a numeric tag.
    Slider {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
        #[serde(default)]
        min: f64,
        #[serde(default = "hundred")]
        max: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        step: Option<f64>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        vertical: bool,
    },
    /// On/off switch for a boolean tag.
    Switch {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        on_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        off_text: Option<String>,
    },
    /// Drop-down list; choosing an entry writes its value to the tag.
    ComboBox {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
        #[serde(rename = "option", default)]
        options: Vec<ComboOption>,
    },
    /// Time of the operator's computer, as text or an analog clock face.
    Clock {
        /// e.g. `HH:mm:ss`, `dd/MM/yyyy HH:mm`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        format: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        analog: bool,
    },
    /// One line with the newest active alarm (and how many there are).
    AlarmBanner {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        area: Option<String>,
    },
    /// Another screen drawn inside this one, scaled to the element.
    EmbeddedScreen { screen: String },
    /// Current values of several tags as bars.
    Chart {
        #[serde(default)]
        tags: Vec<String>,
        #[serde(default)]
        min: f64,
        #[serde(default = "hundred")]
        max: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unit: Option<String>,
    },
}

fn hundred() -> f64 {
    100.0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ShapeKind {
    Rectangle,
    Ellipse,
    Line,
    Polygon,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ImageFit {
    #[default]
    Contain,
    Cover,
    Stretch,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ComboOption {
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

fn default_trend_span() -> u32 {
    3600
}

/// What happens when an element is clicked.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Command {
    OpenScreen {
        screen: String,
    },
    WriteTag {
        tag: String,
        value: String,
        #[serde(default, skip_serializing_if = "is_default")]
        mode: WriteMode,
    },
    /// Fill a report layout with tag values and export it.
    Report {
        report: String,
        #[serde(default)]
        tags: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_dir: Option<String>,
    },
    /// Show a recipe, write one of its value sets to the devices, or store the
    /// current values as a set.
    Recipe {
        recipe: String,
        #[serde(default, skip_serializing_if = "is_default")]
        op: RecipeOp,
        /// The value set (`apply`, `save-current`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        set: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecipeOp {
    #[default]
    Show,
    Apply,
    SaveCurrent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WriteMode {
    #[default]
    Set,
    Increase,
    Decrease,
    Toggle,
    /// Write the value, then restore the previous value.
    Pulse,
}

pub(crate) fn is_default<T: Default + PartialEq>(v: &T) -> bool {
    *v == T::default()
}

fn is_zero(v: &f64) -> bool {
    *v == 0.0
}
