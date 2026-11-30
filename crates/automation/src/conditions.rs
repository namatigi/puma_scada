//! When events and schedules fire: pure functions, so they are easy to test.

use moviclone_model::{EventWhen, Schedule};
use moviclone_tagdb::Value;

/// Whether an event fires for the change `prev` → `next` (both good-quality
/// values). Events fire on the edge into the condition, never while it lasts.
pub fn event_fires(when: EventWhen, limit: Option<f64>, prev: &Value, next: &Value) -> bool {
    let num = |v: &Value| v.as_f64();
    let bit = |v: &Value| v.as_bool();
    match when {
        EventWhen::Changes => prev != next,
        EventWhen::BecomesTrue => bit(prev) == Some(false) && bit(next) == Some(true),
        EventWhen::BecomesFalse => bit(prev) == Some(true) && bit(next) == Some(false),
        EventWhen::RisesAbove => match (num(prev), num(next), limit) {
            (Some(a), Some(b), Some(l)) => a <= l && b > l,
            _ => false,
        },
        EventWhen::FallsBelow => match (num(prev), num(next), limit) {
            (Some(a), Some(b), Some(l)) => a >= l && b < l,
            _ => false,
        },
        EventWhen::Equals => match (num(prev), num(next), limit) {
            (Some(a), Some(b), Some(l)) => !same(a, l) && same(b, l),
            _ => false,
        },
    }
}

fn same(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-9 * a.abs().max(b.abs()).max(1.0)
}

/// Whether `schedule` is due at `minute_of_day` on `weekday` (Monday = 0).
pub fn schedule_due(schedule: &Schedule, minute_of_day: u32, weekday: u32) -> bool {
    schedule.enabled
        && schedule.minute_of_day() == Some(minute_of_day)
        && (schedule.days.is_empty() || schedule.days.iter().any(|d| d.index() == weekday))
}

#[cfg(test)]
mod tests {
    use super::*;
    use moviclone_model::Weekday;

    const F: fn(f64) -> Value = Value::Float;

    #[test]
    fn edges_not_levels() {
        assert!(event_fires(EventWhen::RisesAbove, Some(10.0), &F(9.0), &F(11.0)));
        assert!(!event_fires(EventWhen::RisesAbove, Some(10.0), &F(11.0), &F(12.0)), "already above");
        assert!(event_fires(EventWhen::FallsBelow, Some(1.0), &F(1.0), &F(0.0)));
        assert!(!event_fires(EventWhen::FallsBelow, Some(1.0), &F(0.5), &F(0.0)));
        assert!(event_fires(EventWhen::Equals, Some(3.0), &F(2.0), &F(3.0)));
        assert!(!event_fires(EventWhen::Equals, Some(3.0), &F(3.0), &F(3.0)));
        assert!(event_fires(EventWhen::BecomesTrue, None, &Value::Bool(false), &Value::Bool(true)));
        assert!(!event_fires(EventWhen::BecomesTrue, None, &Value::Bool(true), &Value::Bool(true)));
        assert!(event_fires(EventWhen::BecomesFalse, None, &Value::Int(1), &Value::Int(0)));
        assert!(event_fires(EventWhen::Changes, None, &F(1.0), &F(2.0)));
        assert!(!event_fires(EventWhen::Changes, None, &F(2.0), &F(2.0)));
        assert!(!event_fires(EventWhen::RisesAbove, None, &F(0.0), &F(100.0)), "no limit, no event");
    }

    #[test]
    fn schedules_on_their_minute_and_days() {
        let s = Schedule { name: "x".into(), at: "06:30".into(), days: vec![Weekday::Mon, Weekday::Fri], enabled: true, description: None, commands: vec![] };
        assert!(schedule_due(&s, 390, 0));
        assert!(schedule_due(&s, 390, 4));
        assert!(!schedule_due(&s, 390, 2), "Wednesday");
        assert!(!schedule_due(&s, 391, 0));
        let every = Schedule { days: vec![], ..s.clone() };
        assert!(schedule_due(&every, 390, 6));
        let off = Schedule { enabled: false, ..s };
        assert!(!schedule_due(&off, 390, 0));
    }
}
