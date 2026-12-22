//! The snipe journal: each snipe with what it was bought on and how it ended,
//! kept per browser so the sniper's win rate can be measured from finished
//! trades and the automatic filter tuned toward what wins.
//!
//! The web app keeps the journal first and copies new and changed entries
//! here. Entries are tied to a hash of the browser's keeper key, the same way
//! open snipes are, so a leaked table cannot be tied back to a browser.
//! Every field is checked and bounded before it is stored.

use std::sync::Arc;

use axum::{extract::State, http::HeaderMap, Json};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    error::{AppError, Result},
    keeper::{bearer, owner_id},
    origin_ok, AppState,
};

/// Entries accepted in one request.
const MAX_ENTRIES_PER_REQUEST: usize = 100;
/// Entries kept per browser. Older ones are cleared out.
const MAX_ENTRIES_PER_OWNER: i64 = 2_000;
const LANES: [&str; 5] = ["launch", "curve", "smart", "filters", "manual"];
const NUMBER_FIELDS: [&str; 17] = [
    "ageMin",
    "liquidityUsd",
    "marketCapUsd",
    "turnover",
    "change5m",
    "change1h",
    "buySharePct",
    "trades",
    "buyers",
    "holders",
    "top10Pct",
    "devHoldingPct",
    "riskScore",
    "lpLockedPct",
    "curvePct",
    "points",
    "sizeUsd",
];

#[derive(Deserialize)]
pub struct SaveRequest {
    #[serde(default)]
    entries: Vec<Value>,
}

#[derive(Serialize)]
pub struct SaveResponse {
    saved: Vec<String>,
}

/// One entry, checked and rebuilt from what the app sent.
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub id: String,
    pub key: String,
    pub lane: &'static str,
    pub opened_at: i64,
    pub closed_at: Option<i64>,
    pub pnl_usd: Option<f64>,
    pub body: Value,
}

fn text(v: Option<&Value>, max: usize) -> Option<String> {
    let s = v?.as_str()?.trim();
    (!s.is_empty()).then(|| s.chars().filter(|c| !c.is_control()).take(max).collect())
}

fn number(v: Option<&Value>) -> Option<f64> {
    v?.as_f64().filter(|n| n.is_finite() && n.abs() < 1e15)
}

fn millis(v: Option<&Value>) -> Option<i64> {
    // Between 2020 and 2100.
    v?.as_i64()
        .filter(|t| (1_577_836_800_000..4_102_444_800_000).contains(t))
}

/// Checks one entry. Anything malformed is refused, unknown fields are dropped.
pub fn clean_entry(raw: &Value) -> Option<Entry> {
    let id = text(raw.get("id"), 64)?;
    if !(8..=64).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let key = text(raw.get("key"), 120)?;
    let (chain, address) = key.split_once(':')?;
    if chain.is_empty()
        || address.is_empty()
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b':' || b == b'_' || b == b'-')
    {
        return None;
    }
    let lane_raw = text(raw.get("lane"), 12)?;
    let lane = *LANES.iter().find(|l| **l == lane_raw)?;
    let opened_at = millis(raw.get("openedAt"))?;
    let entry_price = number(raw.get("entryPrice")).filter(|p| *p > 0.0)?;

    let mut features = Map::new();
    if let Some(f) = raw.get("features").and_then(|f| f.as_object()) {
        for k in NUMBER_FIELDS {
            if let Some(n) = number(f.get(k)) {
                features.insert(k.into(), n.into());
            }
        }
        for k in ["chain", "dex", "devVerdict"] {
            if let Some(s) = text(f.get(k), 40) {
                features.insert(k.into(), s.into());
            }
        }
        for k in ["onCurve", "trending"] {
            if let Some(b) = f.get(k).and_then(|b| b.as_bool()) {
                features.insert(k.into(), b.into());
            }
        }
    }

    let closed_at = millis(raw.get("closedAt")).filter(|t| *t >= opened_at);
    let pnl_usd = closed_at.and(number(raw.get("pnlUsd")));
    let mut body = Map::new();
    body.insert(
        "symbol".into(),
        text(raw.get("symbol"), 24).unwrap_or_default().into(),
    );
    body.insert(
        "mode".into(),
        if raw.get("mode").and_then(|m| m.as_str()) == Some("sniper") {
            "sniper"
        } else {
            "paper"
        }
        .into(),
    );
    body.insert("entryPrice".into(), entry_price.into());
    if let Some(size) = number(raw.get("sizeUsd")).filter(|s| *s >= 0.0) {
        body.insert("sizeUsd".into(), size.into());
    }
    body.insert(
        "rules".into(),
        text(raw.get("rules"), 24).unwrap_or_default().into(),
    );
    body.insert("features".into(), Value::Object(features));
    if closed_at.is_some() {
        body.insert(
            "exitRule".into(),
            text(raw.get("exitRule"), 40)
                .unwrap_or_else(|| "sold".into())
                .into(),
        );
        if let Some(p) = number(raw.get("pnlPct")) {
            body.insert("pnlPct".into(), p.into());
        }
    }
    Some(Entry {
        id,
        key,
        lane,
        opened_at,
        closed_at,
        pnl_usd,
        body: Value::Object(body),
    })
}

/// Saves the app's new and changed journal entries for this browser.
pub async fn save(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<SaveRequest>,
) -> Result<Json<SaveResponse>> {
    if !origin_ok(&state.config, &headers) {
        return Err(AppError::Forbidden("Origin is not allowed.".into()));
    }
    let owner = bearer(&headers)
        .and_then(owner_id)
        .ok_or_else(|| AppError::Forbidden("A browser key is needed.".into()))?;
    let entries: Vec<Entry> = req
        .entries
        .iter()
        .take(MAX_ENTRIES_PER_REQUEST)
        .filter_map(clean_entry)
        .collect();
    let db = state.db.as_ref().ok_or_else(|| {
        AppError::Unavailable(
            "The journal is kept in your browser: this deployment has no database.".into(),
        )
    })?;
    let pool = db
        .pool()
        .await
        .map_err(|_| AppError::Unavailable("The journal could not reach the database.".into()))?;

    let mut saved = Vec::with_capacity(entries.len());
    for e in &entries {
        let done = sqlx::query(
            "INSERT INTO arctos.snipe_journal (owner, id, key, lane, opened_at, closed_at, pnl_usd, body, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
             ON CONFLICT (owner, id) DO UPDATE SET
                 closed_at = EXCLUDED.closed_at,
                 pnl_usd = EXCLUDED.pnl_usd,
                 body = EXCLUDED.body,
                 updated_at = now()
             WHERE arctos.snipe_journal.key = EXCLUDED.key",
        )
        .bind(&owner)
        .bind(&e.id)
        .bind(&e.key)
        .bind(e.lane)
        .bind(e.opened_at)
        .bind(e.closed_at)
        .bind(e.pnl_usd)
        .bind(&e.body)
        .persistent(false)
        .execute(pool)
        .await;
        match done {
            Ok(_) => saved.push(e.id.clone()),
            Err(err) => tracing::warn!("journal entry not saved: {err}"),
        }
    }
    if !saved.is_empty() {
        // Keep each browser's journal to a fixed size, newest first.
        let trimmed = sqlx::query(
            "DELETE FROM arctos.snipe_journal WHERE owner = $1 AND id IN (
                 SELECT id FROM arctos.snipe_journal WHERE owner = $1
                 ORDER BY opened_at DESC OFFSET $2)",
        )
        .bind(&owner)
        .bind(MAX_ENTRIES_PER_OWNER)
        .persistent(false)
        .execute(pool)
        .await;
        if let Err(err) = trimmed {
            tracing::warn!("journal not trimmed: {err}");
        }
    }
    Ok(Json(SaveResponse { saved }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn raw() -> Value {
        json!({
            "id": "0a1b2c3d4e5f6a7b8c9d0e1f",
            "key": "solana:BEQpYhrErmd7DkJ6mpQM3bqiqFk6bAinVDQvwZqVYBqR",
            "symbol": "ODALL",
            "lane": "launch",
            "mode": "paper",
            "openedAt": 1_797_911_868_270_i64,
            "entryPrice": 0.000686,
            "sizeUsd": 5.0,
            "rules": "lanes-v1",
            "features": { "chain": "solana", "ageMin": 30, "top10Pct": 18.5, "onCurve": false, "secret": "dropped", "holders": "many" }
        })
    }

    #[test]
    fn a_good_entry_is_kept_with_only_known_fields() {
        let e = clean_entry(&raw()).expect("valid");
        assert_eq!((e.lane, e.closed_at, e.pnl_usd), ("launch", None, None));
        let f = &e.body["features"];
        assert_eq!(f["top10Pct"], 18.5);
        assert!(f.get("secret").is_none() && f.get("holders").is_none());
    }

    #[test]
    fn a_finished_entry_keeps_its_result() {
        let mut r = raw();
        r["closedAt"] = json!(1_797_915_468_270_i64);
        r["pnlUsd"] = json!(1.25);
        r["pnlPct"] = json!(25.0);
        r["exitRule"] = json!("Take profit 1 hit");
        let e = clean_entry(&r).unwrap();
        assert_eq!((e.closed_at.is_some(), e.pnl_usd), (true, Some(1.25)));
        assert_eq!(e.body["exitRule"], "Take profit 1 hit");
    }

    #[test]
    fn malformed_entries_are_refused() {
        for (field, bad) in [
            ("id", json!("not hex!")),
            ("key", json!("no-colon")),
            ("key", json!("solana:abc; drop table")),
            ("lane", json!("admin")),
            ("openedAt", json!(5)),
            ("entryPrice", json!(-1.0)),
        ] {
            let mut r = raw();
            r[field] = bad;
            assert!(clean_entry(&r).is_none(), "{field} should be refused");
        }
    }

    #[test]
    fn a_close_before_the_open_is_ignored() {
        let mut r = raw();
        r["closedAt"] = json!(1_700_000_000_000_i64);
        r["pnlUsd"] = json!(5.0);
        let e = clean_entry(&r).unwrap();
        assert_eq!((e.closed_at, e.pnl_usd), (None, None));
    }
}
