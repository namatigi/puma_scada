//! Report documents: a self-contained, printable HTML page with the current
//! values of the report's tags and, over its history period, their minimum,
//! average and maximum. Saved in `<data>/reports/`; the browser prints it or
//! saves it as PDF.

use serde::Serialize;

pub struct Row {
    pub tag: String,
    pub description: String,
    pub value: String,
    pub unit: String,
    pub quality: String,
    pub stats: Option<Stats>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Stats {
    pub min: f64,
    pub avg: f64,
    pub max: f64,
    pub samples: usize,
}

impl Stats {
    /// Over the (min/max-preserving, downsampled) history points.
    pub fn of(values: impl Iterator<Item = f64>) -> Option<Stats> {
        let (mut min, mut max, mut sum, mut n) = (f64::INFINITY, f64::NEG_INFINITY, 0.0, 0usize);
        for v in values.filter(|v| v.is_finite()) {
            min = min.min(v);
            max = max.max(v);
            sum += v;
            n += 1;
        }
        (n > 0).then(|| Stats { min, avg: sum / n as f64, max, samples: n })
    }
}

pub struct Document<'a> {
    pub title: &'a str,
    pub report: &'a str,
    pub description: Option<&'a str>,
    pub site: Option<&'a str>,
    pub project: &'a str,
    pub generated: &'a str,
    pub by: Option<&'a str>,
    pub reason: &'a str,
    pub period: Option<String>,
    pub rows: Vec<Row>,
}

pub fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

pub fn number(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 1e15 {
        format!("{v:.0}")
    } else {
        format!("{v:.3}")
    }
}

pub fn render(d: &Document) -> String {
    let stats = d.period.is_some();
    let mut rows = String::new();
    for r in &d.rows {
        let q = if r.quality == "good" { String::new() } else { format!(" <span class=\"q\">{}</span>", esc(&r.quality)) };
        rows.push_str(&format!(
            "<tr><td class=\"tag\">{}</td><td>{}</td><td class=\"n\">{}{}</td><td>{}</td>",
            esc(&r.tag), esc(&r.description), esc(&r.value), q, esc(&r.unit)
        ));
        if stats {
            match &r.stats {
                Some(s) => rows.push_str(&format!(
                    "<td class=\"n\">{}</td><td class=\"n\">{}</td><td class=\"n\">{}</td>",
                    number(s.min), number(s.avg), number(s.max)
                )),
                None => rows.push_str("<td class=\"n\" colspan=\"3\">no history</td>"),
            }
        }
        rows.push_str("</tr>\n");
    }
    let head_stats = if stats { "<th class=\"n\">Minimum</th><th class=\"n\">Average</th><th class=\"n\">Maximum</th>" } else { "" };
    let meta = [
        d.site.map(|s| format!("<div><span>Site</span>{}</div>", esc(s))),
        Some(format!("<div><span>Project</span>{}</div>", esc(d.project))),
        Some(format!("<div><span>Generated</span>{}</div>", esc(d.generated))),
        d.by.map(|b| format!("<div><span>By</span>{}</div>", esc(b))),
        Some(format!("<div><span>Reason</span>{}</div>", esc(d.reason))),
        d.period.as_ref().map(|p| format!("<div><span>Statistics over</span>{}</div>", esc(p))),
    ]
    .into_iter()
    .flatten()
    .collect::<String>();
    format!(
        r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>{title}</title>
<style>
body {{ font: 13px/1.45 'Segoe UI', system-ui, Arial, sans-serif; color: #111; margin: 28px; }}
h1 {{ font-size: 20px; margin: 0 0 2px; }} .report {{ color: #666; margin-bottom: 14px; }}
.meta {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px 18px; margin: 12px 0 18px; padding: 10px 12px; background: #f4f5f7; border-radius: 4px; }}
.meta span {{ display: block; font-size: 11px; color: #666; text-transform: uppercase; letter-spacing: .04em; }}
table {{ width: 100%; border-collapse: collapse; }} th, td {{ padding: 6px 8px; border-bottom: 1px solid #ddd; text-align: left; }}
th {{ background: #eceef1; font-weight: 600; }} .n {{ text-align: right; font-variant-numeric: tabular-nums; }} .tag {{ font-family: Consolas, monospace; }}
.q {{ color: #b00; font-size: 11px; }} .desc {{ margin: 0 0 8px; }} .foot {{ margin-top: 18px; color: #888; font-size: 11px; }}
.print {{ float: right; padding: 6px 14px; border: 1px solid #888; background: #fff; border-radius: 4px; cursor: pointer; }}
@media print {{ .print {{ display: none; }} body {{ margin: 12mm; }} }}
</style></head><body>
<button class="print" onclick="window.print()">Print / Save as PDF</button>
<h1>{title}</h1><div class="report">Report {report}</div>
{desc}<div class="meta">{meta}</div>
<table><thead><tr><th>Tag</th><th>Description</th><th class="n">Value</th><th>Unit</th>{head_stats}</tr></thead>
<tbody>
{rows}</tbody></table>
<div class="foot">Moviclone report. Statistics come from the historian's recorded points.</div>
</body></html>
"#,
        title = esc(d.title),
        report = esc(d.report),
        desc = d.description.map(|x| format!("<p class=\"desc\">{}</p>", esc(x))).unwrap_or_default(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_escapes_and_shows_stats() {
        let html = render(&Document {
            title: "Shift <1>",
            report: "Shift",
            description: None,
            site: Some("Kurasini"),
            project: "P",
            generated: "2026-11-30 06:00",
            by: Some("kim"),
            reason: "button",
            period: Some("last 8 h".into()),
            rows: vec![Row {
                tag: "Flow".into(),
                description: "Mass flow".into(),
                value: "12.5".into(),
                unit: "t/h".into(),
                quality: "good".into(),
                stats: Stats::of([1.0, 2.0, 3.0].into_iter()),
            }],
        });
        assert!(html.contains("Shift &lt;1&gt;"));
        assert!(html.contains("Kurasini") && html.contains(">kim<"));
        assert!(html.contains(">1</td><td class=\"n\">2</td><td class=\"n\">3</td>"));
        assert_eq!(Stats::of([f64::NAN].into_iter()), None);
    }
}
