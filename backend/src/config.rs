//! Runtime configuration, read once from the environment.
//!
//! Every upstream base URL is overridable so the whole service can be pointed
//! at a local fixture server in tests, and so operators can swap providers
//! without a code change.

use std::env;

#[derive(Debug, Clone)]
pub struct Config {
    pub host: String,
    pub port: u16,
    /// Optional. The waitlist stores signups in it, and the trade keeper needs it
    /// to go on managing open snipes while nobody has the app open.
    pub database_url: Option<String>,
    /// Optional. When set, the keeper's scheduled check only runs for callers that send it.
    pub cron_secret: Option<String>,
    /// Comma separated list of allowed browser origins. Empty means "development mode".
    pub frontend_origins: Vec<String>,
    /// Trust `X-Forwarded-For` / `Fly-Client-IP` (set when running behind a proxy you control).
    pub trust_proxy: bool,

    // Mail (Brevo SMTP relay by default)
    pub mail_host: String,
    pub mail_port: u16,
    pub mail_username: String,
    pub mail_password: String,
    pub mail_from: String,
    pub mail_from_name: String,
    pub public_site_url: String,

    // AI
    pub anthropic_api_key: Option<String>,
    pub anthropic_model: String,
    pub anthropic_base: String,
    pub anthropic_effort: String,

    // Upstream endpoints
    pub coingecko_base: String,
    pub coingecko_api_key: Option<String>,
    pub binance_rest_bases: Vec<String>,
    pub binance_ws_url: String,
    pub fng_url: String,
    pub dexscreener_base: String,
    pub geckoterminal_base: String,
    pub goplus_base: String,
    /// The Relay API behind the swap and bridge panel.
    pub relay_base: String,
    /// Optional Relay API key, sent from the server only.
    pub relay_api_key: Option<String>,
    /// 0x Swap API. Turns on with a free key from the 0x dashboard.
    pub zerox_base: String,
    pub zerox_api_key: Option<String>,
    /// Squid bridge routes. Turns on with an integrator id from Squid.
    pub squid_base: String,
    pub squid_integrator_id: Option<String>,
    pub blockchair_base: String,
    pub blockchair_api_key: Option<String>,
    pub yahoo_base: String,
    pub eth_rpc: String,
    pub bsc_rpc: String,
    pub base_rpc: String,
    pub arbitrum_rpc: String,
    /// True when Arbitrum is read from the free public node (no `ARBITRUM_RPC_URL`).
    pub arbitrum_rpc_public: bool,
    pub solana_rpc: String,
    /// The Solana RPC the whale tracker reads: `SOLANA_RPC_URL`, else Alchemy's
    /// Solana endpoint when `ALCHEMY_API_KEY` is set. None leaves the feed off,
    /// because the free public RPC refuses the volume it needs. Server side only.
    pub solana_whale_rpc: Option<String>,
    /// blockchain.info, which serves whole Bitcoin blocks without a key. Used
    /// for Bitcoin whales when Blockchair has no key or refuses one.
    pub blockchain_info_base: String,
    /// Jupiter's token list, used to name and price Solana tokens.
    pub jupiter_base: String,
    /// Optional Alchemy key: every token and NFT in EVM wallets. Server side only.
    pub alchemy_api_key: Option<String>,
    pub alchemy_base: String,
    /// Magic Eden's public API, for NFTs in Solana wallets.
    pub magiceden_base: String,
    /// Exchange rate sources for showing amounts in other currencies, tried in order.
    pub fx_sources: Vec<String>,
    /// TwitterAPI.io key for the Alpha page's X posts. Server side only.
    pub twitterapi_key: Option<String>,
    pub twitterapi_base: String,
    /// Official X API bearer token, used when no TwitterAPI.io key is set. Server side only.
    pub x_bearer_token: Option<String>,
    pub x_api_base: String,
    /// Gap between calls to the X data source. TwitterAPI.io's free tier allows one call every
    /// five seconds; accounts with credit can lower it.
    pub alpha_call_spacing_ms: u64,
    /// X accounts the Alpha page follows.
    pub alpha_accounts: Vec<String>,

    // Tuning
    pub tracked_symbols: Vec<String>,
    pub whale_min_usd: f64,
    pub news_feeds: Vec<(String, String)>,
    pub stock_watchlist: Vec<String>,
    /// Pause between calls to the pool data provider, in milliseconds.
    pub provider_call_spacing_ms: u64,
    /// How long a live token price is reused before the provider is asked again, in milliseconds.
    pub price_cache_ms: u64,
    /// Set to false in tests to avoid starting pollers.
    pub enable_pollers: bool,
    /// On demand mode: no background pollers and no live streams. Every request
    /// refreshes what it needs (with short lived caches) before answering. This is
    /// how the service runs as a serverless function, for example on Vercel.
    pub on_demand: bool,
}

fn var(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Alchemy's JSON-RPC address for one network. The key goes in the path, so
/// anything but letters, digits, `-` and `_` is refused rather than allowed to
/// change where the request goes.
pub(crate) fn alchemy_rpc_url(network: &str, key: Option<&str>) -> Option<String> {
    let key = key?;
    let safe = !key.is_empty()
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    safe.then(|| format!("https://{network}.g.alchemy.com/v2/{key}"))
}

fn var_or(key: &str, default: &str) -> String {
    var(key).unwrap_or_else(|| default.to_string())
}

fn list(key: &str, default: &[&str]) -> Vec<String> {
    match var(key) {
        Some(v) => v
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        None => default.iter().map(|s| s.to_string()).collect(),
    }
}

fn truthy(key: &str) -> bool {
    matches!(
        var(key).as_deref().map(str::to_ascii_lowercase).as_deref(),
        Some("1" | "true" | "yes")
    )
}

const DEFAULT_FEEDS: &[(&str, &str)] = &[
    (
        "CoinDesk",
        "https://www.coindesk.com/arc/outboundfeeds/rss/",
    ),
    ("Cointelegraph", "https://cointelegraph.com/rss"),
    ("Decrypt", "https://decrypt.co/feed"),
    ("The Block", "https://www.theblock.co/rss.xml"),
    ("CryptoSlate", "https://cryptoslate.com/feed/"),
    ("Bitcoin Magazine", "https://bitcoinmagazine.com/.rss/full/"),
    ("BeInCrypto", "https://beincrypto.com/feed/"),
    ("U.Today", "https://u.today/rss"),
];

impl Config {
    pub fn from_env() -> Self {
        let news_feeds = match var("NEWS_FEEDS") {
            // Format: "Name|https://url,Other|https://url"
            Some(raw) => raw
                .split(',')
                .filter_map(|item| {
                    let (name, url) = item.split_once('|')?;
                    Some((name.trim().to_string(), url.trim().to_string()))
                })
                .collect(),
            None => DEFAULT_FEEDS
                .iter()
                .map(|(n, u)| (n.to_string(), u.to_string()))
                .collect(),
        };

        // Vercel sets VERCEL=1 for builds and functions.
        let on_demand = truthy("ARCTOS_ON_DEMAND") || truthy("VERCEL");

        Self {
            host: var_or("HOST", "0.0.0.0"),
            port: var("PORT").and_then(|v| v.parse().ok()).unwrap_or(4000),
            // Vercel's Postgres integrations name the variable either way.
            database_url: var("DATABASE_URL").or_else(|| var("POSTGRES_URL")),
            cron_secret: var("CRON_SECRET"),
            frontend_origins: list("FRONTEND_ORIGINS", &[]),
            // Vercel overwrites the forwarding headers itself, so they can be trusted there.
            trust_proxy: truthy("TRUST_PROXY") || truthy("VERCEL"),

            mail_host: var_or("MAIL_HOST", "smtp-relay.brevo.com"),
            mail_port: var("MAIL_PORT").and_then(|v| v.parse().ok()).unwrap_or(587),
            mail_username: var_or("MAIL_USERNAME", ""),
            mail_password: var_or("MAIL_PASSWORD", ""),
            mail_from: var_or("MAIL_FROM", "noreply@arctos.io"),
            mail_from_name: var_or("MAIL_FROM_NAME", "Arctos"),
            public_site_url: var_or("PUBLIC_SITE_URL", "https://arctos-fi.vercel.app"),

            anthropic_api_key: var("ANTHROPIC_API_KEY"),
            anthropic_model: var_or("ANTHROPIC_MODEL", "claude-opus-5-5"),
            anthropic_base: var_or("ANTHROPIC_BASE", "https://api.anthropic.com"),
            anthropic_effort: var_or("ANTHROPIC_EFFORT", "medium"),

            coingecko_base: var_or("COINGECKO_BASE", "https://api.coingecko.com/api/v3"),
            coingecko_api_key: var("COINGECKO_API_KEY"),
            binance_rest_bases: list(
                "BINANCE_REST_BASES",
                &["https://data-api.binance.vision", "https://api.binance.com"],
            ),
            binance_ws_url: var_or(
                "BINANCE_WS_URL",
                "wss://stream.binance.com:9443/ws/!miniTicker@arr",
            ),
            fng_url: var_or("FNG_URL", "https://api.alternative.me/fng/"),
            dexscreener_base: var_or("DEXSCREENER_BASE", "https://api.dexscreener.com"),
            geckoterminal_base: var_or(
                "GECKOTERMINAL_BASE",
                "https://api.geckoterminal.com/api/v2",
            ),
            goplus_base: var_or("GOPLUS_BASE", "https://api.gopluslabs.io/api/v1"),
            relay_base: var_or("RELAY_BASE", "https://api.relay.link"),
            relay_api_key: var("RELAY_API_KEY"),
            zerox_base: var_or("ZEROX_BASE", "https://api.0x.org"),
            zerox_api_key: var("ZEROX_API_KEY"),
            squid_base: var_or("SQUID_BASE", "https://v2.api.squidrouter.com"),
            squid_integrator_id: var("SQUID_INTEGRATOR_ID"),
            blockchair_base: var_or("BLOCKCHAIR_BASE", "https://api.blockchair.com"),
            blockchair_api_key: var("BLOCKCHAIR_API_KEY"),
            yahoo_base: var_or("YAHOO_BASE", "https://query1.finance.yahoo.com"),
            eth_rpc: var_or("ETH_RPC_URL", "https://ethereum-rpc.publicnode.com"),
            bsc_rpc: var_or("BSC_RPC_URL", "https://bsc-rpc.publicnode.com"),
            base_rpc: var_or("BASE_RPC_URL", "https://base-rpc.publicnode.com"),
            arbitrum_rpc: var_or(
                "ARBITRUM_RPC_URL",
                "https://arbitrum-one-rpc.publicnode.com",
            ),
            arbitrum_rpc_public: var("ARBITRUM_RPC_URL").is_none(),
            solana_rpc: var_or("SOLANA_RPC_URL", "https://api.mainnet-beta.solana.com"),
            solana_whale_rpc: var("SOLANA_RPC_URL").or_else(|| {
                alchemy_rpc_url("solana-mainnet", var("ALCHEMY_API_KEY").as_deref())
            }),
            blockchain_info_base: var_or("BLOCKCHAIN_INFO_BASE", "https://blockchain.info"),
            jupiter_base: var_or("JUPITER_BASE", "https://lite-api.jup.ag"),
            alchemy_api_key: var("ALCHEMY_API_KEY"),
            alchemy_base: var_or("ALCHEMY_BASE", "https://api.g.alchemy.com/data/v1"),
            magiceden_base: var_or("MAGICEDEN_BASE", "https://api-mainnet.magiceden.dev/v2"),
            twitterapi_key: var("TWITTERAPI_IO_KEY"),
            twitterapi_base: var_or("TWITTERAPI_BASE", "https://api.twitterapi.io"),
            x_bearer_token: var("X_BEARER_TOKEN"),
            x_api_base: var_or("X_API_BASE", "https://api.x.com"),
            alpha_call_spacing_ms: var("ALPHA_CALL_SPACING_MS")
                .and_then(|v| v.parse().ok())
                .unwrap_or(5200),
            alpha_accounts: {
                let accounts: Vec<String> = list("ALPHA_ACCOUNTS", crate::alpha::DEFAULT_ACCOUNTS)
                    .into_iter()
                    .map(|a| a.trim_start_matches('@').to_string())
                    .filter(|a| crate::alpha::valid_handle(a))
                    .take(60)
                    .collect();
                if accounts.is_empty() {
                    crate::alpha::DEFAULT_ACCOUNTS.iter().map(|s| s.to_string()).collect()
                } else {
                    accounts
                }
            },
            fx_sources: list(
                "FX_SOURCES",
                &[
                    "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json",
                    "https://latest.currency-api.pages.dev/v1/currencies/usd.min.json",
                    "https://open.er-api.com/v6/latest/USD",
                ],
            ),

            tracked_symbols: list(
                "TRACKED_SYMBOLS",
                &[
                    "BTC", "ETH", "BNB", "SOL", "XRP", "DOGE", "ADA", "AVAX", "LINK", "ARB", "TON",
                    "TRX", "DOT", "LTC", "NEAR", "SUI",
                ],
            )
            .into_iter()
            .map(|s| s.to_ascii_uppercase())
            .collect(),
            whale_min_usd: var("WHALE_MIN_USD")
                .and_then(|v| v.parse().ok())
                .unwrap_or(100_000.0),
            news_feeds,
            stock_watchlist: list(
                "STOCK_WATCHLIST",
                &[
                    "COIN", "MSTR", "HOOD", "CRCL", "MARA", "RIOT", "GLXY", "NVDA", "TSLA", "AAPL",
                    "MSFT", "META",
                ],
            )
            .into_iter()
            .map(|s| s.to_ascii_uppercase())
            .collect(),
            provider_call_spacing_ms: var("PROVIDER_CALL_SPACING_MS")
                .and_then(|v| v.parse().ok())
                // The public tier rejects calls that arrive less than about three seconds apart.
                .unwrap_or(3200),
            price_cache_ms: var("PRICE_CACHE_MS")
                .and_then(|v| v.parse().ok())
                .unwrap_or(8000),
            enable_pollers: !on_demand && !truthy("DISABLE_POLLERS"),
            on_demand,
        }
    }

    /// Switches to on demand mode (used by the serverless entry point).
    pub fn into_on_demand(mut self) -> Self {
        self.on_demand = true;
        self.enable_pollers = false;
        self.trust_proxy = true;
        self
    }

    /// True when browsers on any origin may call the API (local development only).
    /// Every configured secret value: keys, tokens, passwords, and URLs that can carry a key.
    /// Used to scrub them from anything the service shows in public, such as `/api/status`.
    pub fn secret_values(&self) -> Vec<String> {
        let mut out: Vec<String> = [
            &self.database_url,
            &self.cron_secret,
            &self.anthropic_api_key,
            &self.coingecko_api_key,
            &self.relay_api_key,
            &self.zerox_api_key,
            &self.squid_integrator_id,
            &self.blockchair_api_key,
            &self.solana_whale_rpc,
            &self.alchemy_api_key,
            &self.twitterapi_key,
            &self.x_bearer_token,
        ]
        .into_iter()
        .flatten()
        .cloned()
        .collect();
        out.push(self.mail_password.clone());
        out.push(self.solana_rpc.clone());
        // A key inside an RPC address (its path or query) is a secret on its own too.
        for url in [
            Some(&self.solana_rpc),
            self.solana_whale_rpc.as_ref(),
            self.database_url.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            out.extend(url_secrets(url));
        }
        out.retain(|s| s.len() >= 8);
        out
    }

    pub fn open_to_any_origin(&self) -> bool {
        self.frontend_origins.is_empty() && !self.on_demand
    }

    /// Origin check used by the AI, waitlist and live stream endpoints.
    ///
    /// An origin is accepted when it is on the configured allow list, or when it
    /// is the very site the request was sent to (the web app and the API share
    /// one host). With no allow list outside on demand mode (local development)
    /// every origin is accepted.
    pub fn origin_allowed(&self, origin: Option<&str>, host: Option<&str>) -> bool {
        if self.open_to_any_origin() {
            return true;
        }
        match origin {
            Some(o) => {
                self.frontend_origins.iter().any(|allowed| allowed == o) || same_host(o, host)
            }
            None => false,
        }
    }
}

/// The parts of a URL that can hold a key: a password, query values and long path segments.
fn url_secrets(url: &str) -> Vec<String> {
    let mut out = Vec::new();
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let (authority, tail) = rest.split_once('/').unwrap_or((rest, ""));
    if let Some((userinfo, _)) = authority.rsplit_once('@') {
        if let Some((_, password)) = userinfo.split_once(':') {
            out.push(password.to_string());
        }
    }
    let (path, query) = tail.split_once('?').unwrap_or((tail, ""));
    out.extend(
        path.split('/')
            .filter(|p| p.len() >= 16)
            .map(str::to_string),
    );
    out.extend(
        query
            .split('&')
            .filter_map(|kv| kv.split_once('=').map(|(_, v)| v))
            .filter(|v| v.len() >= 16)
            .map(str::to_string),
    );
    out
}

/// True when `origin` (scheme://host[:port]) points at `host` (a Host header value).
fn same_host(origin: &str, host: Option<&str>) -> bool {
    let Some(host) = host.map(str::trim).filter(|h| !h.is_empty()) else {
        return false;
    };
    let authority = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"));
    match authority {
        Some(a) => !a.is_empty() && !a.contains('/') && a.eq_ignore_ascii_case(host),
        None => false,
    }
}

#[cfg(test)]
mod secret_tests {
    use super::*;

    #[test]
    fn keys_inside_urls_count_as_secrets() {
        let s = url_secrets("https://mainnet.helius-rpc.com/?api-key=abcdef0123456789abcd");
        assert_eq!(s, vec!["abcdef0123456789abcd".to_string()]);
        let s = url_secrets("https://eth-mainnet.g.alchemy.com/v2/AbCdEf0123456789xyz");
        assert!(s.contains(&"AbCdEf0123456789xyz".to_string()));
        let s = url_secrets(
            "postgres://postgres.ref:pa55w0rd-very-secret@pooler.supabase.com:6543/postgres",
        );
        assert!(s.contains(&"pa55w0rd-very-secret".to_string()));
        assert!(url_secrets("https://api.mainnet-beta.solana.com").is_empty());
    }
}

#[cfg(test)]
impl Config {
    pub fn for_tests() -> Self {
        let mut c = Self::from_env();
        c.enable_pollers = false;
        c.on_demand = false;
        c.frontend_origins = Vec::new();
        c.database_url = None;
        c.cron_secret = None;
        c
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alchemy_urls_only_take_plain_keys() {
        assert_eq!(
            alchemy_rpc_url("solana-mainnet", Some("abc_DEF-123")).as_deref(),
            Some("https://solana-mainnet.g.alchemy.com/v2/abc_DEF-123")
        );
        assert_eq!(alchemy_rpc_url("solana-mainnet", None), None);
        assert_eq!(alchemy_rpc_url("solana-mainnet", Some("")), None);
        assert_eq!(alchemy_rpc_url("solana-mainnet", Some("a/../b")), None);
        assert_eq!(alchemy_rpc_url("solana-mainnet", Some("k?x=1")), None);
        assert_eq!(
            alchemy_rpc_url("solana-mainnet", Some("k@evil.example")),
            None
        );
    }

    #[test]
    fn origin_rules() {
        let mut c = Config::for_tests();
        assert!(c.origin_allowed(None, None), "dev mode accepts anything");
        c.frontend_origins = vec!["https://app.example".into()];
        assert!(c.origin_allowed(Some("https://app.example"), None));
        assert!(!c.origin_allowed(Some("https://evil.example"), None));
        assert!(
            !c.origin_allowed(None, None),
            "a configured allow list rejects missing Origin"
        );
    }

    #[test]
    fn same_site_requests_are_allowed_without_an_allow_list() {
        let c = Config::for_tests().into_on_demand();
        assert!(!c.open_to_any_origin());
        assert!(c.origin_allowed(Some("https://arctos.example"), Some("arctos.example")));
        assert!(c.origin_allowed(Some("https://Arctos.Example"), Some("arctos.example")));
        assert!(c.origin_allowed(Some("http://localhost:3000"), Some("localhost:3000")));
        assert!(!c.origin_allowed(Some("https://evil.example"), Some("arctos.example")));
        assert!(!c.origin_allowed(
            Some("https://arctos.example.evil.io"),
            Some("arctos.example")
        ));
        assert!(!c.origin_allowed(Some("https://arctos.example/x"), Some("arctos.example")));
        assert!(!c.origin_allowed(Some("null"), Some("arctos.example")));
        assert!(
            !c.origin_allowed(None, Some("arctos.example")),
            "a missing Origin is rejected"
        );
        assert!(!c.origin_allowed(Some("https://arctos.example"), None));
    }
}
