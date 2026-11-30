use super::*;
use moviclone_model::*;

fn tag(name: &str, ty: DataType, station: &str, area: ModbusArea, register: u16) -> Tag {
    Tag {
        name: name.into(),
        description: None,
        data_type: ty,
        access: Access::Read,
        address: Some(Address::Modbus(ModbusAddress {
            driver: "meters".into(),
            station: station.into(),
            area,
            register,
            write: ModbusWrite::Multiple,
        })),
        historian: None,
        legacy_id: None,
        unit: None,
        scale: None,
    }
}

fn base() -> Project {
    Project {
        meta: ProjectMeta { main_screen: Some("Main".into()), ..Default::default() },
        tags: vec![
            tag("Flow", DataType::F32, "M1", ModbusArea::HoldingRegister, 247),
            tag("Density", DataType::F32, "M1", ModbusArea::HoldingRegister, 249),
            tag("Total", DataType::F32, "M1", ModbusArea::HoldingRegister, 259),
        ],
        drivers: vec![Driver {
            name: "meters".into(),
            config: DriverConfig::ModbusTcp(ModbusTcp {
                description: None,
                host: "10.0.0.5".into(),
                port: 502,
                poll_ms: 500,
                timeout_ms: 5000,
                keep_open: true,
                stations: vec![ModbusStation {
                    name: "M1".into(),
                    unit_id: 1,
                    addressing: Addressing::OneBased,
                    max_retries: 3,
                }],
            }),
        }],
        data: DataConfig::default(),
        alarms: vec![],
        screens: vec![Screen {
            name: "Main".into(),
            width: 800.0,
            height: 600.0,
            background: None,
            legacy_id: None,
            elements: vec![Element {
                id: "d1".into(),
                kind: ElementKind::Display { tag: Some("Flow".into()), unit: None, format: None, editable: false },
                x: 10.0,
                y: 10.0,
                w: 100.0,
                h: 30.0,
                rotation: 0.0,
                on_click: vec![],
                access: None,
                style: Default::default(),
                animation: Default::default(),
            }],
        }],
        ..Project::default()
    }
}

fn codes(p: &Project) -> Vec<&'static str> {
    check(p, &SourceMap::default()).into_iter().map(|d| d.code).collect()
}

#[test]
fn clean_project_has_no_errors_or_warnings() {
    let d = check(&base(), &SourceMap::default());
    assert!(d.iter().all(|d| d.severity == Severity::Note), "{d:#?}");
}

#[test]
fn missing_station_is_an_error() {
    let mut p = base();
    if let Some(Address::Modbus(a)) = &mut p.tags[0].address {
        a.station = "Flow_Meters".into();
    }
    assert!(codes(&p).contains(&"E011"));
}

#[test]
fn dangling_references_are_errors() {
    let mut p = base();
    p.screens[0].elements[0].on_click = vec![
        Command::OpenScreen { screen: "Nowhere".into() },
        Command::Report { report: "Report1".into(), tags: vec!["FM_01_Press".into()], output_dir: None },
    ];
    p.meta.main_screen = Some("Gone".into());
    let c = codes(&p);
    for code in ["E030", "E040", "E043", "E044"] {
        assert!(c.contains(&code), "missing {code} in {c:?}");
    }
}

#[test]
fn bool_in_register_area_is_rejected() {
    let mut p = base();
    p.tags.push(tag("Reset", DataType::Bool, "M1", ModbusArea::HoldingRegister, 3));
    assert!(codes(&p).contains(&"E012"));
}

#[test]
fn overlapping_floats_warn() {
    let mut p = base();
    p.tags.push(tag("Oops", DataType::F32, "M1", ModbusArea::HoldingRegister, 248));
    assert!(codes(&p).contains(&"W015"));
}

#[test]
fn planner_merges_adjacent_and_splits_far_registers() {
    let jobs = plan_polls(&base(), 0);
    assert_eq!(jobs.len(), 2, "{jobs:#?}");
    assert_eq!((jobs[0].start, jobs[0].count), (247, 4));
    assert_eq!(jobs[0].tags, ["Flow", "Density"]);
    assert_eq!((jobs[1].start, jobs[1].count), (259, 2));

    let jobs = plan_polls(&base(), 8);
    assert_eq!(jobs.len(), 1);
    assert_eq!((jobs[0].start, jobs[0].count), (247, 14));
}

#[test]
fn planner_respects_protocol_limit() {
    let mut p = base();
    p.tags = (0..100)
        .map(|i| tag(&format!("T{i}"), DataType::F32, "M1", ModbusArea::HoldingRegister, 1 + i * 2))
        .collect();
    let jobs = plan_polls(&p, 0);
    assert!(jobs.iter().all(|j| j.count <= 125));
    assert_eq!(jobs.iter().map(|j| j.tags.len()).sum::<usize>(), 100);
}

#[test]
fn plaintext_password_does_not_parse() {
    let ok: Result<Database, _> = toml::from_str(
        "name='m'\nprovider='mssql'\nserver='s'\ndatabase='d'\npassword='secret://main-sql'",
    );
    assert!(ok.is_ok());
    let bad: Result<Database, _> =
        toml::from_str("name='m'\nprovider='mssql'\nserver='s'\ndatabase='d'\npassword='plain-text-example'");
    assert!(bad.unwrap_err().to_string().contains("secret reference"));
}

#[test]
fn project_round_trips_through_files() {
    let dir = std::env::temp_dir().join(format!("moviclone-rt-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let mut p = base();
    p.screens[0].elements.push(Element {
        id: "pipe".into(),
        kind: ElementKind::Pipeline {
            points: vec![[3.0, 0.0], [3.0, 120.5]],
            thickness: 26.4,
            fill: Some("#EFEFF0".into()),
            stroke: None,
            tag: None,
            flow_color: Some("#FF4D4D".into()),
            flow_min: Some(1.0),
            flow_reverse: true,
        },
        x: 1017.0,
        y: 160.0,
        w: 30.0,
        h: 121.0,
        rotation: 90.0,
        on_click: vec![Command::WriteTag { tag: "Flow".into(), value: "1".into(), mode: WriteMode::Pulse }],
        access: None,
        style: Default::default(),
        animation: Default::default(),
    });
    save_project(&dir, &p).unwrap();
    let (back, _) = load_project(&dir).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    assert_eq!(back, p);
}

fn alarm(name: &str, tag: &str, condition: AlarmCondition) -> Alarm {
    Alarm {
        name: name.into(),
        tag: tag.into(),
        condition,
        severity: AlarmSeverity::High,
        message: "x".into(),
        area: None,
        deadband: 0.0,
        delay_s: 0.0,
        ack_required: true,
        enabled: true,
    }
}

#[test]
fn alarm_on_missing_tag_or_wrong_type_is_an_error() {
    let mut p = base();
    p.alarms = vec![
        alarm("A1", "Nope", AlarmCondition::Above { limit: 1.0 }),
        alarm("A2", "Flow", AlarmCondition::IsTrue),
    ];
    let c = codes(&p);
    assert!(c.contains(&"E061") && c.contains(&"E062"), "{c:?}");
}

#[test]
fn bundle_json_round_trips() {
    let mut p = base();
    p.alarms = vec![alarm("A1", "Flow", AlarmCondition::Above { limit: 1.0 })];
    let json = serde_json::to_string(&p).unwrap();
    let back: Project = serde_json::from_str(&json).unwrap();
    assert_eq!(back, p);
}

#[test]
fn alarms_round_trip_through_files() {
    let dir = std::env::temp_dir().join(format!("moviclone-alarms-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let mut p = base();
    p.alarms = vec![alarm("A1", "Flow", AlarmCondition::Above { limit: 120.0 })];
    save_project(&dir, &p).unwrap();
    let (back, _) = load_project(&dir).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    assert_eq!(back, p);
}

fn pipe(tag: Option<&str>, flow_color: Option<&str>, flow_min: Option<f64>) -> Element {
    Element {
        id: "p1".into(),
        kind: ElementKind::Pipeline {
            points: vec![[0.0, 0.0], [100.0, 0.0]],
            thickness: 26.0,
            fill: None,
            stroke: None,
            tag: tag.map(Into::into),
            flow_color: flow_color.map(Into::into),
            flow_min,
            flow_reverse: false,
        },
        x: 10.0,
        y: 100.0,
        w: 100.0,
        h: 26.0,
        rotation: 0.0,
        on_click: vec![],
        access: None,
        style: Default::default(),
        animation: Default::default(),
    }
}

#[test]
fn pipeline_flow_settings_are_checked() {
    let with = |e: Element| {
        let mut p = base();
        p.screens[0].elements.push(e);
        codes(&p)
    };
    assert!(!with(pipe(Some("Flow"), Some("#FF4D4D"), Some(1.0))).iter().any(|c| c.starts_with("W038") || c.starts_with("E038")));
    assert!(with(pipe(None, Some("#FF4D4D"), None)).contains(&"W038"), "colour without a tag never animates");
    assert!(with(pipe(Some("Missing"), None, None)).contains(&"E034"));
    assert!(with(pipe(Some("Flow"), None, Some(f64::NAN))).contains(&"E038"));
}

#[test]
fn automation_is_checked() {
    use moviclone_model::{Event, EventWhen, Recipe, RecipeField, ReportLayout, Schedule};
    let mut p = base();
    p.automation.events.push(Event {
        name: "E".into(), tag: "Nope".into(), when: EventWhen::RisesAbove, limit: None, enabled: true, description: None,
        commands: vec![Command::OpenScreen { screen: "Main".into() }],
    });
    p.automation.events.push(Event {
        name: "E".into(), tag: "Flow".into(), when: EventWhen::BecomesTrue, limit: None, enabled: true, description: None, commands: vec![],
    });
    p.automation.recipes.push(Recipe { name: "R".into(), description: None, fields: vec![RecipeField { name: "x".into(), tag: "Gone".into(), unit: None }] });
    p.automation.reports.push(ReportLayout { name: "Shift".into(), title: None, description: None, tags: vec!["Missing".into()], history_hours: None });
    p.automation.schedules.push(Schedule { name: "S".into(), at: "25:00".into(), days: vec![], enabled: true, description: None,
        commands: vec![Command::Report { report: "Shift".into(), tags: vec![], output_dir: None }] });
    let c = codes(&p);
    for code in ["E070", "E071", "E072", "E073", "W074", "E076", "E078", "E079", "W080"] {
        assert!(c.contains(&code), "missing {code} in {c:?}");
    }
    assert!(!c.contains(&"E043"), "a report in automation.toml is a known report");
}

#[test]
fn opcua_settings_are_checked() {
    use moviclone_model::OpcUaSettings;
    let mut p = base();
    p.meta.opcua = Some(OpcUaSettings::default());
    assert!(!codes(&p).iter().any(|c| c.starts_with("E09") || c.starts_with("W09")), "the defaults are fine");
    p.meta.opcua = Some(OpcUaSettings { listen: "4840".into(), anonymous: true, allow_unencrypted: true, trust_all_clients: true, ..Default::default() });
    let c = codes(&p);
    for code in ["E090", "W091", "W092"] {
        assert!(c.contains(&code), "{code} in {c:?}");
    }
}

#[test]
fn animations_are_checked() {
    use moviclone_model::animation::{Bar, ColorStep, ColorSteps, Span};
    let mut p = base();
    let e = &mut p.screens[0].elements[0];
    e.animation.visible = Some("Flow > 1 and Density < 900".into());
    e.animation.blink = Some("Flow >".into());
    e.animation.enable = Some("Ghost".into());
    e.animation.colors = Some(ColorSteps { value: "Flow".into(), target: Default::default(), steps: vec![ColorStep { at: 5.0, color: "red".into() }, ColorStep { at: 1.0, color: "blue".into() }] });
    e.animation.bar = Some(Bar { value: "Flow".into(), min: 10.0, max: 10.0, direction: Default::default(), color: None });
    e.animation.opacity = Some(Span { value: "Flow".into(), min: 0.0, max: 1.0, from: 0.0, to: 2.0 });
    e.style.font_size = Some(0.0);
    let c = codes(&p);
    for code in ["E100", "E101", "E102", "E103", "E105"] {
        assert!(c.contains(&code), "{code} in {c:?}");
    }
    assert_eq!(c.iter().filter(|x| **x == "E103").count(), 2, "{c:?}");
    // Round trip through TOML.
    let text = toml::to_string(&p.screens[0]).unwrap();
    assert!(text.contains("[element.animation]") && text.contains("[element.style]"), "{text}");
    let back: moviclone_model::Screen = toml::from_str(&text).unwrap();
    assert_eq!(back, p.screens[0]);
}

#[test]
fn new_objects_are_checked_and_round_trip() {
    use moviclone_model::{animation::ColorStep, ComboOption, ImageFit, ShapeKind};
    let mut p = base();
    let el = |id: &str, kind: ElementKind| Element {
        id: id.into(), kind, x: 0.0, y: 0.0, w: 100.0, h: 100.0, rotation: 0.0, on_click: vec![],
        access: None, style: Default::default(), animation: Default::default(),
    };
    let s = &mut p.screens[0].elements;
    s.push(el("g", ElementKind::Gauge { tag: Some("Flow".into()), min: 0.0, max: 120.0, unit: Some("t/h".into()), format: None,
        bands: vec![ColorStep { at: 0.0, color: "green".into() }, ColorStep { at: 100.0, color: "red".into() }] }));
    s.push(el("b", ElementKind::BarGraph { tag: Some("Ghost".into()), min: 5.0, max: 5.0, unit: None, format: None, direction: Default::default(), bands: vec![] }));
    s.push(el("sl", ElementKind::Slider { tag: Some("Flow".into()), min: 0.0, max: 10.0, step: Some(0.0), vertical: false }));
    s.push(el("sw", ElementKind::Switch { tag: None, on_text: Some("On".into()), off_text: None }));
    s.push(el("c", ElementKind::ComboBox { tag: Some("Flow".into()), options: vec![ComboOption { value: "1".into(), text: Some("One".into()) }] }));
    s.push(el("ch", ElementKind::Chart { tags: vec!["Flow".into(), "Nope".into()], min: 0.0, max: 100.0, unit: None }));
    s.push(el("e", ElementKind::EmbeddedScreen { screen: "Main".into() }));
    s.push(el("i", ElementKind::Image { src: " ".into(), fit: ImageFit::Cover }));
    s.push(el("l", ElementKind::Shape { shape: ShapeKind::Line, points: vec![[0.0, 0.0]], radius: 0.0, text: None }));
    s.push(el("r", ElementKind::Shape { shape: ShapeKind::Rectangle, points: vec![], radius: 4.0, text: Some("Tank".into()) }));
    s.push(el("k", ElementKind::Clock { format: Some("HH:mm".into()), analog: true }));
    s.push(el("ab", ElementKind::AlarmBanner { area: None }));
    let d = check(&p, &SourceMap::default());
    let has = |code: &str, id: &str| d.iter().any(|x| x.code == code && x.item.contains(&format!("\"{id}\"")));
    assert!(has("E034", "b") && has("E107", "b"), "{d:#?}");
    assert!(has("E107", "sl") && has("W106", "sl"), "step 0 and read-only tag");
    assert!(has("W106", "sw"), "no tag");
    assert!(has("E034", "ch") && has("E108", "e") && has("E109", "i") && has("E109", "l"), "{d:#?}");
    assert!(!d.iter().any(|x| x.item.contains("\"g\"") || x.item.contains("\"r\"") || x.item.contains("\"k\"") || x.item.contains("\"ab\"")), "{d:#?}");
    let text = toml::to_string(&p.screens[0]).unwrap();
    assert!(text.contains("kind = \"bar-graph\"") && text.contains("[[element.option]]") && text.contains("kind = \"embedded-screen\""), "{text}");
    let back: moviclone_model::Screen = toml::from_str(&text).unwrap();
    assert_eq!(back, p.screens[0]);
}

#[test]
fn texts_are_checked() {
    let mut p = base();
    p.texts = toml::from_str("languages = [\"en\", \"sw\"]\ndefault = \"fr\"\n[text.Start]\nen = \"Start\"\nde = \"Start\"\n").unwrap();
    p.screens[0].elements[0].kind = ElementKind::Label { text: "@Missing".into() };
    let c = codes(&p);
    for code in ["E122", "W121", "W120"] {
        assert!(c.contains(&code), "{code} in {c:?}");
    }
}

#[test]
fn driver_host_and_port_are_checked() {
    for (host, ok) in [
        ("192.168.3.40", true),
        ("plc-1.plant.local", true),
        ("fe80::1", true),
        ("", false),
        ("http://192.168.3.40", false),
        ("192.168.3.40:502", false),
        ("plc 1", false),
    ] {
        assert_eq!(valid_host(host), ok, "{host:?}");
        let mut p = base();
        let DriverConfig::ModbusTcp(m) = &mut p.drivers[0].config;
        m.host = host.into();
        assert_eq!(codes(&p).contains(&"E025"), !ok, "{host:?}");
    }
    let mut p = base();
    let DriverConfig::ModbusTcp(m) = &mut p.drivers[0].config;
    m.port = 0;
    assert!(codes(&p).contains(&"E026"));
}
