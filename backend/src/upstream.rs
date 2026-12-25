//! Shared outbound HTTP client with per source health tracking, plus a small
//! single flight cache used by on demand endpoints.

use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, Mutex, RwLock},
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};
use serde::{de::DeserializeOwned, Serialize};

use crate::error::AppError;

const MAX_BODY_BYTES: u64 = 8 * 1024 * 1024;
/// The cap for the few sources that are known to send large documents, such as a whole
/// Bitcoin block from blockchain.info, which is often well over 8 MB as JSON.
pub const LARGE_BODY_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, thiserror::Error)]
pub enum UpstreamError {
    #[error("network error: {0}")]
    Network(String),
    #[error("http {status}: {snippet}")]
    Http { status: u16, snippet: String },
    #[error("could not parse response: {0}")]
    Parse(String),
    #[error("response too large")]
    TooLarge,
}

impl From<UpstreamError> for AppError {
    fn from(e: UpstreamError) -> Self {
        AppError::Upstream(e.to_string())
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHealth {
    pub name: String,
    pub ok: bool,
    pub last_success: Option<DateTime<Utc>>,
    pub last_attempt: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
    pub latency_ms: Option<u64>,
    pub failures: u32,
}

#[derive(Clone)]
pub struct Upstream {
    client: reqwest::Client,
    /// The same client but it never follows a redirect, for calls that carry
    /// a key which must only ever reach the host it is meant for.
    keyed: reqwest::Client,
    health: Arc<RwLock<HashMap<String, SourceHealth>>>,
    /// Configured secrets, scrubbed from the errors kept for `/api/status`.
    secrets: Arc<Vec<String>>,
}

impl Upstream {
    pub fn new() -> Self {
        Self {
            client: Self::builder()
                .build()
                .expect("failed to build HTTP client"),
            keyed: Self::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("failed to build HTTP client"),
            health: Arc::new(RwLock::new(HashMap::new())),
            secrets: Arc::new(Vec::new()),
        }
    }

    /// Secrets that must never appear in what `/api/status` shows: every configured key, token
    /// and password. A provider's error text is scrubbed of them before it is kept.
    pub fn redacting(mut self, secrets: Vec<String>) -> Self {
        let mut list: Vec<String> = secrets.into_iter().filter(|s| s.len() >= 8).collect();
        // Longest first, so a secret that contains another is removed whole.
        list.sort_by_key(|s| std::cmp::Reverse(s.len()));
        list.dedup();
        self.secrets = Arc::new(list);
        self
    }

    /// The text with every configured secret replaced.
    pub fn redact(&self, text: &str) -> String {
        let mut out = text.to_string();
        for s in self.secrets.iter() {
            if out.contains(s.as_str()) {
                out = out.replace(s.as_str(), "[redacted]");
            }
        }
        out
    }

    fn builder() -> reqwest::ClientBuilder {
        let mut builder = reqwest::Client::builder();
        // Behind a TLS inspecting proxy (some company networks and test
        // sandboxes) the operator can name an extra CA bundle to trust.
        if let Ok(path) = std::env::var("ARCTOS_EXTRA_CA_FILE") {
            match std::fs::read(&path).map(|pem| reqwest::Certificate::from_pem_bundle(&pem)) {
                Ok(Ok(certs)) => {
                    for cert in certs {
                        builder = builder.add_root_certificate(cert);
                    }
                }
                _ => tracing::warn!("ARCTOS_EXTRA_CA_FILE could not be read as a PEM bundle"),
            }
        }
        builder
            .timeout(Duration::from_secs(12))
            .connect_timeout(Duration::from_secs(6))
            .user_agent("Mozilla/5.0 (compatible; ArctosDataService/0.3)")
            .gzip(true)
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }

    /// A client that never follows redirects.
    pub fn keyed_client(&self) -> &reqwest::Client {
        &self.keyed
    }

    fn record(&self, source: &str, latency: Duration, outcome: Result<(), &UpstreamError>) {
        let mut map = self.health.write().unwrap_or_else(|e| e.into_inner());
        let entry = map
            .entry(source.to_string())
            .or_insert_with(|| SourceHealth {
                name: source.to_string(),
                ok: false,
                last_success: None,
                last_attempt: None,
                last_error: None,
                latency_ms: None,
                failures: 0,
            });
        entry.last_attempt = Some(Utc::now());
        entry.latency_ms = Some(latency.as_millis() as u64);
        match outcome {
            Ok(()) => {
                entry.ok = true;
                entry.last_success = Some(Utc::now());
                entry.last_error = None;
                entry.failures = 0;
            }
            Err(e) => {
                entry.ok = false;
                entry.failures = entry.failures.saturating_add(1);
                let mut msg = self.redact(&e.to_string());
                // Cut on a character boundary, so a long message never panics.
                if let Some((cut, _)) = msg.char_indices().nth(240) {
                    msg.truncate(cut);
                }
                entry.last_error = Some(msg);
            }
        }
    }

    /// Mark a source as failed/succeeded from code paths that do not go through `get_json`
    /// (for example the websocket ticker stream).
    pub fn note(&self, source: &str, outcome: Result<(), String>) {
        match outcome {
            Ok(()) => self.record(source, Duration::from_millis(0), Ok(())),
            Err(m) => self.record(
                source,
                Duration::from_millis(0),
                Err(&UpstreamError::Network(m)),
            ),
        }
    }

    pub fn snapshot(&self) -> Vec<SourceHealth> {
        let map = self.health.read().unwrap_or_else(|e| e.into_inner());
        let mut v: Vec<SourceHealth> = map.values().cloned().collect();
        v.sort_by(|a, b| a.name.cmp(&b.name));
        v
    }

    async fn send(
        &self,
        source: &str,
        req: reqwest::RequestBuilder,
    ) -> Result<bytes_like::Body, UpstreamError> {
        self.send_capped(source, req, MAX_BODY_BYTES).await
    }

    async fn send_capped(
        &self,
        source: &str,
        req: reqwest::RequestBuilder,
        max_bytes: u64,
    ) -> Result<bytes_like::Body, UpstreamError> {
        let started = Instant::now();
        let result = async {
            let resp = req
                .send()
                .await
                .map_err(|e| UpstreamError::Network(strip_url(&e)))?;
            let status = resp.status();
            if let Some(len) = resp.content_length() {
                if len > max_bytes {
                    return Err(UpstreamError::TooLarge);
                }
            }
            let bytes = resp
                .bytes()
                .await
                .map_err(|e| UpstreamError::Network(strip_url(&e)))?;
            if bytes.len() as u64 > max_bytes {
                return Err(UpstreamError::TooLarge);
            }
            if !status.is_success() {
                let snippet: String = String::from_utf8_lossy(&bytes).chars().take(160).collect();
                return Err(UpstreamError::Http {
                    status: status.as_u16(),
                    snippet,
                });
            }
            Ok(bytes_like::Body(bytes.to_vec()))
        }
        .await;
        match &result {
            Ok(_) => self.record(source, started.elapsed(), Ok(())),
            Err(e) => self.record(source, started.elapsed(), Err(e)),
        }
        result
    }

    pub async fn get_json<T: DeserializeOwned>(
        &self,
        source: &str,
        url: &str,
    ) -> Result<T, UpstreamError> {
        self.get_json_with(source, url, &[], &[]).await
    }

    pub async fn get_json_with<T: DeserializeOwned>(
        &self,
        source: &str,
        url: &str,
        query: &[(&str, String)],
        headers: &[(&str, &str)],
    ) -> Result<T, UpstreamError> {
        let mut req = self.client.get(url);
        if !query.is_empty() {
            req = req.query(query);
        }
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let body = self.send(source, req).await?;
        serde_json::from_slice(&body.0).map_err(|e| UpstreamError::Parse(e.to_string()))
    }

    /// Like `get_json_with`, for a source that can take longer than the usual twelve seconds.
    pub async fn get_json_slow<T: DeserializeOwned>(
        &self,
        source: &str,
        url: &str,
        query: &[(&str, String)],
        headers: &[(&str, &str)],
        timeout: Duration,
    ) -> Result<T, UpstreamError> {
        let mut req = self.client.get(url).timeout(timeout);
        if !query.is_empty() {
            req = req.query(query);
        }
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let body = self.send(source, req).await?;
        serde_json::from_slice(&body.0).map_err(|e| UpstreamError::Parse(e.to_string()))
    }

    /// Like `get_json`, for a source known to send a large document. The body may be up to
    /// `max_bytes` and the request may take up to `timeout`.
    pub async fn get_json_large<T: DeserializeOwned>(
        &self,
        source: &str,
        url: &str,
        max_bytes: u64,
        timeout: Duration,
    ) -> Result<T, UpstreamError> {
        let req = self.client.get(url).timeout(timeout);
        let body = self.send_capped(source, req, max_bytes).await?;
        serde_json::from_slice(&body.0).map_err(|e| UpstreamError::Parse(e.to_string()))
    }

    pub async fn get_text(&self, source: &str, url: &str) -> Result<String, UpstreamError> {
        let body = self.send(source, self.client.get(url)).await?;
        Ok(String::from_utf8_lossy(&body.0).into_owned())
    }

    pub async fn post_json<T: DeserializeOwned>(
        &self,
        source: &str,
        url: &str,
        body: &serde_json::Value,
        headers: &[(&str, &str)],
        timeout: Option<Duration>,
    ) -> Result<T, UpstreamError> {
        let mut req = self.client.post(url).json(body);
        if let Some(t) = timeout {
            req = req.timeout(t);
        }
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let out = self.send(source, req).await?;
        serde_json::from_slice(&out.0).map_err(|e| UpstreamError::Parse(e.to_string()))
    }
}

impl Default for Upstream {
    fn default() -> Self {
        Self::new()
    }
}

/// reqwest errors embed the full URL, which can contain API keys in query strings.
fn strip_url(e: &reqwest::Error) -> String {
    let mut msg = e.to_string();
    if let Some(url) = e.url() {
        msg = msg.replace(url.as_str(), "<url>");
    }
    msg.truncate(200);
    msg
}

mod bytes_like {
    pub struct Body(pub Vec<u8>);
}

// ── Single flight keyed cache ────────────────────────────────────────────────

type Slot<V> = Arc<tokio::sync::Mutex<Option<(Instant, V)>>>;

/// Per key TTL cache. Concurrent callers for the same key share one upstream
/// request, and a stale value is served if the refresh fails.
pub struct KeyedCache<V: Clone> {
    ttl: Duration,
    stale_for: Duration,
    slots: Mutex<HashMap<String, Slot<V>>>,
}

impl<V: Clone> KeyedCache<V> {
    pub fn new(ttl: Duration, stale_for: Duration) -> Self {
        Self {
            ttl,
            stale_for,
            slots: Mutex::new(HashMap::new()),
        }
    }

    /// The cached value for `key`, if one is still usable (fresh or within the
    /// stale window). Never fetches. Returns `None` while a fetch holds the slot.
    pub fn peek(&self, key: &str) -> Option<V> {
        let slot = {
            let map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
            map.get(key)?.clone()
        };
        let guard = slot.try_lock().ok()?;
        match guard.as_ref() {
            Some((stamp, value)) if stamp.elapsed() < self.stale_for.max(self.ttl) => {
                Some(value.clone())
            }
            _ => None,
        }
    }

    /// True when `key` holds a value that is still inside its fresh window.
    pub fn is_fresh(&self, key: &str) -> bool {
        let slot = {
            let map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
            match map.get(key) {
                Some(slot) => slot.clone(),
                None => return false,
            }
        };
        slot.try_lock().ok().is_some_and(|guard| {
            guard
                .as_ref()
                .is_some_and(|(stamp, _)| stamp.elapsed() < self.ttl)
        })
    }

    /// Drops the value for `key`, so the next read fetches it again.
    pub fn invalidate(&self, key: &str) {
        self.slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(key);
    }

    /// Stores a value fetched elsewhere (for example read from the database),
    /// as if it had been fetched `age` ago.
    pub async fn put(&self, key: &str, value: V, age: Duration) {
        let slot = {
            let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
            if map.len() > 4000 {
                map.clear();
            }
            map.entry(key.to_string()).or_default().clone()
        };
        let stamp = Instant::now().checked_sub(age).unwrap_or_else(Instant::now);
        *slot.lock().await = Some((stamp, value));
    }

    pub async fn get_or_fetch<F, Fut, E>(&self, key: &str, fetch: F) -> Result<V, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, E>>,
    {
        let slot = {
            let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
            if map.len() > 4000 {
                map.clear();
            }
            map.entry(key.to_string()).or_default().clone()
        };
        let mut guard = slot.lock().await;
        if let Some((stamp, value)) = guard.as_ref() {
            if stamp.elapsed() < self.ttl {
                return Ok(value.clone());
            }
        }
        match fetch().await {
            Ok(value) => {
                *guard = Some((Instant::now(), value.clone()));
                Ok(value)
            }
            Err(err) => match guard.as_ref() {
                Some((stamp, value)) if stamp.elapsed() < self.stale_for => Ok(value.clone()),
                _ => Err(err),
            },
        }
    }
}

// ── On demand refresh gate ───────────────────────────────────────────────────

/// Decides when shared state is due for a refresh when no background poller
/// runs (for example inside a serverless function). At most one refresh runs
/// at a time, and callers that arrive during one wait for it instead of
/// starting their own.
pub struct Gate {
    ttl: Duration,
    retry: Duration,
    next_due: tokio::sync::Mutex<Option<Instant>>,
}

impl Gate {
    /// `ttl` is how long a successful refresh stays fresh. `retry` is how long
    /// to wait after a failed one, so a struggling provider is not hammered.
    pub fn new(ttl: Duration, retry: Duration) -> Self {
        Self {
            ttl,
            retry,
            next_due: tokio::sync::Mutex::new(None),
        }
    }

    /// Runs `refresh` when the data is due. `refresh` returns true on success.
    pub async fn ensure<F, Fut>(&self, refresh: F)
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = bool>,
    {
        let mut due = self.next_due.lock().await;
        if due.is_some_and(|t| Instant::now() < t) {
            return;
        }
        let ok = refresh().await;
        *due = Some(Instant::now() + if ok { self.ttl } else { self.retry });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kept_errors_never_show_a_configured_secret() {
        let up = Upstream::new().redacting(vec![
            "sk-live-abcdefghijklmnop".into(),
            "short".into(),
            "sk-live-abcdefghijklmnop-and-more".into(),
        ]);
        up.note(
            "provider",
            Err("http 401: key sk-live-abcdefghijklmnop-and-more and sk-live-abcdefghijklmnop refused, short ok".into()),
        );
        let e = up.snapshot()[0].last_error.clone().unwrap();
        assert!(!e.contains("sk-live"), "{e}");
        assert!(
            e.contains("[redacted] and [redacted] refused, short ok"),
            "{e}"
        );
        // A long message with multi byte text is cut on a character boundary, never in the middle.
        up.note("other", Err("€".repeat(400)));
        let e = up
            .snapshot()
            .into_iter()
            .find(|s| s.name == "other")
            .unwrap()
            .last_error
            .unwrap();
        assert!(e.chars().count() <= 260);
    }
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn cache_shares_one_fetch_and_serves_stale_on_error() {
        let cache: KeyedCache<u32> =
            KeyedCache::new(Duration::from_millis(30), Duration::from_secs(5));
        let calls = Arc::new(AtomicUsize::new(0));

        let c = calls.clone();
        let v = cache
            .get_or_fetch::<_, _, String>("k", || async move {
                c.fetch_add(1, Ordering::SeqCst);
                Ok(7)
            })
            .await
            .unwrap();
        assert_eq!(v, 7);

        // Fresh: no second fetch.
        let c = calls.clone();
        let v = cache
            .get_or_fetch::<_, _, String>("k", || async move {
                c.fetch_add(1, Ordering::SeqCst);
                Ok(8)
            })
            .await
            .unwrap();
        assert_eq!(v, 7);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Expired and the refresh fails: stale value wins.
        tokio::time::sleep(Duration::from_millis(40)).await;
        let v = cache
            .get_or_fetch::<_, _, String>("k", || async { Err("boom".to_string()) })
            .await
            .unwrap();
        assert_eq!(v, 7);

        // A key that never succeeded surfaces the error.
        let err = cache
            .get_or_fetch::<_, _, String>("other", || async { Err("boom".to_string()) })
            .await;
        assert!(err.is_err());
    }

    #[tokio::test]
    async fn gate_refreshes_only_when_due() {
        let gate = Gate::new(Duration::from_millis(40), Duration::from_millis(10));
        let calls = Arc::new(AtomicUsize::new(0));
        for _ in 0..3 {
            let c = calls.clone();
            gate.ensure(|| async move {
                c.fetch_add(1, Ordering::SeqCst);
                true
            })
            .await;
        }
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "fresh data is not refetched"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
        let c = calls.clone();
        gate.ensure(|| async move {
            c.fetch_add(1, Ordering::SeqCst);
            false
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 2, "stale data is refetched");
        // A failed refresh is retried after the shorter retry delay.
        tokio::time::sleep(Duration::from_millis(15)).await;
        let c = calls.clone();
        gate.ensure(|| async move {
            c.fetch_add(1, Ordering::SeqCst);
            true
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn health_tracks_failures() {
        let up = Upstream::new();
        up.note("x", Err("down".into()));
        up.note("x", Err("down".into()));
        let s = up.snapshot();
        assert_eq!(s[0].failures, 2);
        assert!(!s[0].ok);
        up.note("x", Ok(()));
        let s = up.snapshot();
        assert!(s[0].ok);
        assert_eq!(s[0].failures, 0);
    }
}
