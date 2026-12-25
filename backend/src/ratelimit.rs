//! Fixed window per client rate limiting with a few named buckets.

use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    extract::{ConnectInfo, Request, State},
    http::{HeaderMap, Method},
    middleware::Next,
    response::{IntoResponse, Response},
};

use crate::{error::AppError, AppState};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Bucket {
    General,
    Ai,
    Waitlist,
    Portfolio,
    /// The trade keeper. An open app syncs about five times a minute.
    Keeper,
    /// The swap and bridge panel: quotes refresh while the user types.
    Swap,
}

impl Bucket {
    fn limit(self) -> (u32, Duration) {
        match self {
            Bucket::General => (600, Duration::from_secs(60)),
            Bucket::Ai => (12, Duration::from_secs(60)),
            Bucket::Waitlist => (6, Duration::from_secs(600)),
            Bucket::Portfolio => (30, Duration::from_secs(60)),
            Bucket::Keeper => (120, Duration::from_secs(60)),
            Bucket::Swap => (240, Duration::from_secs(60)),
        }
    }
}

struct Window {
    started: Instant,
    count: u32,
}

#[derive(Clone, Default)]
pub struct RateLimiter {
    inner: Arc<Mutex<HashMap<(IpAddr, Bucket), Window>>>,
}

impl RateLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns true when the request is allowed.
    pub fn check(&self, ip: IpAddr, bucket: Bucket) -> bool {
        let (max, period) = bucket.limit();
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let w = map.entry((ip, bucket)).or_insert(Window {
            started: now,
            count: 0,
        });
        if now.duration_since(w.started) >= period {
            w.started = now;
            w.count = 0;
        }
        if w.count >= max {
            return false;
        }
        w.count += 1;
        true
    }

    pub fn sweep(&self) {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        map.retain(|(_, bucket), w| now.duration_since(w.started) < bucket.limit().1 * 2);
    }
}

pub fn client_ip(headers: &HeaderMap, peer: SocketAddr, trust_proxy: bool) -> IpAddr {
    if trust_proxy {
        let forwarded = headers
            .get("x-real-ip")
            .or_else(|| headers.get("fly-client-ip"))
            .or_else(|| headers.get("x-forwarded-for"))
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(',').next())
            .and_then(|v| v.trim().parse::<IpAddr>().ok());
        if let Some(ip) = forwarded {
            return ip;
        }
    }
    peer.ip()
}

fn bucket_for(method: &Method, path: &str) -> Bucket {
    if path.starts_with("/api/ai") && method == Method::POST {
        Bucket::Ai
    } else if path.starts_with("/api/waitlist") && method == Method::POST {
        Bucket::Waitlist
    } else if path.starts_with("/api/portfolio") {
        Bucket::Portfolio
    } else if path.starts_with("/api/sniper/keeper") || path.starts_with("/api/sniper/journal") {
        // Both write to the database for one browser, so they share the tighter limit.
        Bucket::Keeper
    } else if ["/api/relay/", "/api/zerox/", "/api/squid/"]
        .iter()
        .any(|p| path.starts_with(p))
    {
        Bucket::Swap
    } else {
        Bucket::General
    }
}

pub async fn middleware(
    State(state): State<Arc<AppState>>,
    peer: Option<ConnectInfo<SocketAddr>>,
    req: Request,
    next: Next,
) -> Response {
    // A serverless entry point has no socket of its own, only the forwarded address.
    let peer = peer
        .map(|ConnectInfo(addr)| addr)
        .unwrap_or_else(|| SocketAddr::from(([0, 0, 0, 0], 0)));
    let ip = client_ip(req.headers(), peer, state.config.trust_proxy);
    let bucket = bucket_for(req.method(), req.uri().path());
    if !state.limiter.check(ip, bucket) {
        return AppError::TooManyRequests.into_response();
    }
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_after_limit_and_isolates_clients() {
        let rl = RateLimiter::new();
        let a: IpAddr = "10.0.0.1".parse().unwrap();
        let b: IpAddr = "10.0.0.2".parse().unwrap();
        for _ in 0..12 {
            assert!(rl.check(a, Bucket::Ai));
        }
        assert!(!rl.check(a, Bucket::Ai));
        assert!(rl.check(b, Bucket::Ai), "other clients are unaffected");
        assert!(rl.check(a, Bucket::General), "buckets are independent");
    }

    #[test]
    fn proxy_header_only_trusted_when_enabled() {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", "203.0.113.9, 10.0.0.1".parse().unwrap());
        let peer: SocketAddr = "192.0.2.1:5000".parse().unwrap();
        assert_eq!(
            client_ip(&h, peer, false),
            "192.0.2.1".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            client_ip(&h, peer, true),
            "203.0.113.9".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn routes_map_to_buckets() {
        assert_eq!(bucket_for(&Method::POST, "/api/ai/chat"), Bucket::Ai);
        assert_eq!(bucket_for(&Method::GET, "/api/ai/status"), Bucket::General);
        assert_eq!(bucket_for(&Method::POST, "/api/waitlist"), Bucket::Waitlist);
        assert_eq!(
            bucket_for(&Method::GET, "/api/portfolio/0xabc"),
            Bucket::Portfolio
        );
        assert_eq!(
            bucket_for(&Method::POST, "/api/sniper/keeper/sync"),
            Bucket::Keeper
        );
        assert_eq!(
            bucket_for(&Method::GET, "/api/sniper/feed"),
            Bucket::General
        );
    }

    #[test]
    fn database_writes_share_the_tighter_limit() {
        assert_eq!(
            bucket_for(&Method::POST, "/api/sniper/journal"),
            Bucket::Keeper
        );
        assert_eq!(
            bucket_for(&Method::POST, "/api/sniper/keeper/sync"),
            Bucket::Keeper
        );
        assert_eq!(bucket_for(&Method::GET, "/api/news"), Bucket::General);
    }
}
