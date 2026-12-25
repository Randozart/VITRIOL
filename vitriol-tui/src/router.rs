//! Parser for the VITRIOL front-door router status (`GET /router/status`).
//!
//! This is distinct from `caduceus.rs` (the cloud fallback router). The parser
//! is pure so fixtures can cover partial/older status payloads without a live
//! router.

use std::collections::BTreeMap;

use serde_json::Value;

/// One upstream row exposed by `/router/status`.
#[derive(Debug, Clone, Default)]
pub struct RouterUpstream {
    pub name: String,
    pub url: String,
    pub priority: u8,
    pub up: bool,
    pub last_ok_age_s: Option<f64>,
    /// Unexpired sessions reserved on this upstream (`session_ttl_s`).
    pub reserved: u64,
}

/// Most recent routing decision (a compact view of `recent[]`).
#[derive(Debug, Clone, Default)]
pub struct RouterDecision {
    pub session: String,
    pub upstream: String,
    pub slot: u64,
    pub reason: String,
    pub est_tokens: u64,
}

/// Snapshot of the front-door router.
#[derive(Debug, Clone, Default)]
pub struct RouterSnapshot {
    pub base_url: String,
    pub upstreams: Vec<RouterUpstream>,
    pub sessions_count: usize,
    #[allow(dead_code)] // retained router status contract field
    pub routed: BTreeMap<(String, u64), u64>,
    #[allow(dead_code)] // retained router status contract field
    pub affinity_hits: u64,
    pub spills: u64,
    pub failovers: u64,
    pub last_decision: Option<RouterDecision>,
}

impl RouterSnapshot {
    /// Look up an upstream by name.
    pub fn upstream(&self, name: &str) -> Option<&RouterUpstream> {
        self.upstreams.iter().find(|u| u.name == name)
    }
}

/// Parse one upstream entry; missing name/url drops the row.
fn parse_upstream(value: &Value) -> Option<RouterUpstream> {
    let name = value.get("name")?.as_str()?.to_string();
    let url = value
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim_end_matches('/')
        .to_string();
    Some(RouterUpstream {
        name,
        url,
        priority: value
            .get("priority")
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            .min(u8::MAX as u64) as u8,
        up: value.get("up").and_then(|v| v.as_bool()).unwrap_or(false),
        last_ok_age_s: value
            .get("last_ok_age_s")
            .and_then(|v| v.as_f64())
            .filter(|v| v.is_finite() && *v >= 0.0),
        reserved: value.get("reserved").and_then(|v| v.as_u64()).unwrap_or(0),
    })
}

/// Parse `counters.routed` keys (`"upstream:slot"`).
fn parse_routed(counters: Option<&Value>) -> BTreeMap<(String, u64), u64> {
    let mut routed = BTreeMap::new();
    let Some(obj) = counters
        .and_then(|c| c.get("routed"))
        .and_then(|v| v.as_object())
    else {
        return routed;
    };
    for (key, value) in obj {
        let Some((upstream, slot)) = key.rsplit_once(':') else {
            continue;
        };
        let Ok(slot) = slot.parse::<u64>() else {
            continue;
        };
        routed.insert((upstream.to_string(), slot), value.as_u64().unwrap_or(0));
    }
    routed
}

/// Parse `/router/status` JSON. Returns `None` when the payload is not a
/// router status object (e.g. a direct llama-server 404 page or old payload).
pub fn parse_status(base_url: &str, body: &Value) -> Option<RouterSnapshot> {
    let ups = body
        .get("upstreams")?
        .as_array()?
        .iter()
        .filter_map(parse_upstream)
        .collect::<Vec<_>>();
    if ups.is_empty() {
        return None;
    }
    let counters = body.get("counters");
    let counter = |name: &str| {
        counters
            .and_then(|c| c.get(name))
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
    };
    let last_decision = body
        .get("recent")
        .and_then(|v| v.as_array())
        .and_then(|a| a.last())
        .and_then(parse_decision);
    Some(RouterSnapshot {
        base_url: base_url.trim_end_matches('/').to_string(),
        upstreams: ups,
        sessions_count: body
            .pointer("/sessions/count")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as usize,
        routed: parse_routed(counters),
        affinity_hits: counter("affinity_hits"),
        spills: counter("spills"),
        failovers: counter("failovers"),
        last_decision,
    })
}

fn parse_decision(value: &Value) -> Option<RouterDecision> {
    Some(RouterDecision {
        session: value
            .get("session")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        upstream: value.get("upstream").and_then(|v| v.as_str())?.to_string(),
        slot: value.get("slot").and_then(|v| v.as_u64()).unwrap_or(0),
        reason: value
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        est_tokens: value
            .get("est_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_two_upstream_status_with_reserved_and_recent() {
        let body = json!({
            "upstreams": [
                {"name": "gpu1", "url": "http://127.0.0.1:8281/", "priority": 0,
                 "up": true, "last_ok_age_s": 0.2, "reserved": 2, "slots": []},
                {"name": "gpu0", "url": "http://127.0.0.1:8280", "priority": 1,
                 "up": false, "last_ok_age_s": null, "reserved": 0, "slots": []}
            ],
            "sessions": {"count": 3},
            "counters": {
                "routed": {"gpu1:0": 4, "gpu0:1": 2},
                "affinity_hits": 5, "spills": 1, "failovers": 0
            },
            "recent": [
                {"session": "pck:abc", "upstream": "gpu0", "slot": 1,
                 "reason": "spill", "est_tokens": 9000}
            ]
        });
        let r = parse_status("http://127.0.0.1:8279/", &body).expect("router status");
        assert_eq!(r.base_url, "http://127.0.0.1:8279");
        assert_eq!(r.upstreams.len(), 2);
        assert_eq!(r.upstream("gpu1").unwrap().url, "http://127.0.0.1:8281");
        assert!(r.upstream("gpu1").unwrap().up);
        assert_eq!(r.upstream("gpu0").unwrap().last_ok_age_s, None);
        assert_eq!(r.upstream("gpu1").unwrap().reserved, 2);
        assert_eq!(r.sessions_count, 3);
        assert_eq!(r.routed.get(&("gpu0".into(), 1)), Some(&2));
        assert_eq!((r.affinity_hits, r.spills, r.failovers), (5, 1, 0));
        let last = r.last_decision.expect("decision");
        assert_eq!((last.upstream.as_str(), last.slot), ("gpu0", 1));
        assert_eq!(last.reason, "spill");
    }

    #[test]
    fn partial_older_status_is_tolerated() {
        let body = json!({
            "upstreams": [{"name": "split", "url": "http://127.0.0.1:8281", "priority": 0, "up": true}],
            "sessions": {"count": 0},
            "counters": {"routed": {}},
            "recent": []
        });
        let r = parse_status("http://127.0.0.1:8279", &body).expect("partial status");
        assert_eq!(r.upstreams[0].reserved, 0);
        assert_eq!(r.upstreams[0].last_ok_age_s, None);
        assert!(r.last_decision.is_none());
    }

    #[test]
    fn non_router_payload_is_rejected() {
        assert!(parse_status("http://127.0.0.1:8279", &json!({"status":"ok"})).is_none());
        assert!(parse_status("http://127.0.0.1:8279", &json!({"upstreams": []})).is_none());
    }
}
