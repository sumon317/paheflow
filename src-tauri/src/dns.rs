use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const DNS_CACHE_TTL: Duration = Duration::from_secs(180);
type DnsCache = Arc<Mutex<HashMap<String, (Vec<IpAddr>, Instant)>>>;

#[derive(Clone)]
pub struct SmartDnsResolver {
    doh_client: reqwest::Client,
    cache: DnsCache,
    rotation: Arc<AtomicUsize>,
}

impl Default for SmartDnsResolver {
    fn default() -> Self {
        Self::new()
    }
}

impl SmartDnsResolver {
    pub fn new() -> Self {
        let doh_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .connect_timeout(Duration::from_secs(3))
            .build()
            .unwrap_or_default();
        Self {
            doh_client,
            cache: Arc::new(Mutex::new(HashMap::new())),
            rotation: Arc::new(AtomicUsize::new(0)),
        }
    }

    /// Clears all cached DNS entries so subsequent connections re-resolve fresh
    /// CDN edge IPs (e.g. after detecting per-edge throttling or rotating pools).
    pub fn clear_cache(&self) {
        if let Ok(mut guard) = self.cache.lock() {
            guard.clear();
        }
    }

    fn order_addrs(&self, ips: &[IpAddr]) -> Vec<SocketAddr> {
        let mut rotated = ips.to_vec();
        if let Some(first) = rotated.first() {
            // Rotate within the leading address family (preserving OS RFC 6724
            // preference: native IPv6 on IPv6-first networks like Jio 5G, or
            // IPv4 on IPv4-first networks) while keeping the secondary family
            // intact as automatic connect fallback.
            let first_is_v6 = first.is_ipv6();
            let lead_count = rotated
                .iter()
                .take_while(|ip| ip.is_ipv6() == first_is_v6)
                .count();
            if lead_count > 1 {
                let shift = self.rotation.fetch_add(1, Ordering::Relaxed) % lead_count;
                rotated[..lead_count].rotate_left(shift);
            }
        }
        rotated
            .into_iter()
            .map(|ip| SocketAddr::new(ip, 0))
            .collect()
    }

    fn get_cached(&self, lower: &str) -> Option<Vec<SocketAddr>> {
        let mut guard = self.cache.lock().ok()?;
        if let Some((ips, at)) = guard.get(lower) {
            if at.elapsed() < DNS_CACHE_TTL {
                return Some(self.order_addrs(ips));
            }
        }
        guard.remove(lower);
        None
    }

    fn put_cached(&self, lower: String, ips: Vec<IpAddr>) {
        if ips.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.cache.lock() {
            if guard.len() > 256 {
                guard.retain(|_, (_, at)| at.elapsed() < DNS_CACHE_TTL);
            }
            guard.insert(lower, (ips, Instant::now()));
        }
    }
}

fn filter_ips(ips: impl IntoIterator<Item = IpAddr>, is_localhost: bool) -> Vec<IpAddr> {
    // Preserve the OS / RFC 6724 address order so IPv6-native networks (e.g. Jio 5G)
    // connect over native IPv6 instead of being forced through congested NAT64/464XLAT
    // IPv4 gateways, while still keeping secondary-family addresses as fallback.
    let mut seen = std::collections::HashSet::new();
    ips.into_iter()
        .filter(|ip| is_localhost || (!ip.is_loopback() && !ip.is_unspecified()))
        .filter(|ip| seen.insert(*ip))
        .collect()
}

fn anycast_fallback(lower: &str) -> Option<Vec<SocketAddr>> {
    if lower.ends_with(".owocdn.top") || lower.ends_with(".owocdn.com") || lower == "owocdn.top" {
        return Some(vec![
            SocketAddr::from(([172, 67, 145, 23], 0)),
            SocketAddr::from(([104, 21, 79, 107], 0)),
        ]);
    }
    if lower.ends_with(".kwik.cx") || lower == "kwik.cx" {
        return Some(vec![
            SocketAddr::from(([104, 21, 54, 81], 0)),
            SocketAddr::from(([172, 67, 136, 199], 0)),
        ]);
    }
    if lower.ends_with(".kwik.si") || lower == "kwik.si" {
        return Some(vec![SocketAddr::from(([104, 247, 81, 99], 0))]);
    }
    if lower.ends_with(".animepahe.pw") || lower == "animepahe.pw" {
        return Some(vec![
            SocketAddr::from(([172, 67, 214, 176], 0)),
            SocketAddr::from(([104, 21, 37, 233], 0)),
        ]);
    }
    if lower.ends_with(".animepahe.com")
        || lower == "animepahe.com"
        || lower.ends_with(".animepahe.org")
        || lower == "animepahe.org"
        || lower.ends_with(".animepahe.ru")
        || lower == "animepahe.ru"
    {
        return Some(vec![
            SocketAddr::from(([104, 21, 75, 223], 0)),
            SocketAddr::from(([172, 67, 182, 108], 0)),
        ]);
    }
    if lower.ends_with(".animepahe.si") || lower == "animepahe.si" {
        return Some(vec![SocketAddr::from(([162, 4, 84, 239], 0))]);
    }
    None
}

async fn query_doh_ips(
    doh: &reqwest::Client,
    url: &str,
    accept_dns_json: bool,
    is_localhost: bool,
) -> Vec<IpAddr> {
    let mut req = doh.get(url);
    if accept_dns_json {
        req = req.header("accept", "application/dns-json");
    }
    let Ok(resp) = req.send().await else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(json) = resp.json::<serde_json::Value>().await else {
        return Vec::new();
    };
    let Some(answers) = json.get("Answer").and_then(|a| a.as_array()) else {
        return Vec::new();
    };
    let parsed = answers
        .iter()
        .filter_map(|ans| ans.get("data").and_then(|d| d.as_str()))
        .filter_map(|ip_str| ip_str.parse::<IpAddr>().ok());
    filter_ips(parsed, is_localhost)
}

impl Resolve for SmartDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        let resolver = self.clone();

        Box::pin(async move {
            let is_localhost = host.eq_ignore_ascii_case("localhost");
            let lower = host.to_ascii_lowercase();

            // 1. Check in-memory DNS cache first so parallel connections never
            // block on repeated getaddrinfo syscalls or slow ISP DNS timeouts.
            if !is_localhost {
                if let Some(cached) = resolver.get_cached(&lower) {
                    let iter: Addrs = Box::new(cached.into_iter());
                    return Ok(iter);
                }
            }

            // 2. Try standard system DNS with a bounded 2s timeout (ignoring poisoned loopback/unspecified answers)
            let target = format!("{}:0", host);
            if let Ok(Ok(lookup)) =
                tokio::time::timeout(Duration::from_secs(2), tokio::net::lookup_host(&target)).await
            {
                let ips = filter_ips(lookup.map(|addr| addr.ip()), is_localhost);
                if !ips.is_empty() {
                    if !is_localhost {
                        resolver.put_cached(lower, ips.clone());
                    }
                    let addrs = resolver.order_addrs(&ips);
                    let iter: Addrs = Box::new(addrs.into_iter());
                    return Ok(iter);
                }
            }

            // 3. Query Cloudflare DoH (1.1.1.1) for both A and AAAA records concurrently
            let cf_a_url = format!("https://1.1.1.1/dns-query?name={}&type=A", lower);
            let cf_aaaa_url = format!("https://1.1.1.1/dns-query?name={}&type=AAAA", lower);
            let (cf_a, cf_aaaa) = tokio::join!(
                query_doh_ips(&resolver.doh_client, &cf_a_url, true, is_localhost),
                query_doh_ips(&resolver.doh_client, &cf_aaaa_url, true, is_localhost),
            );
            let cf_ips = filter_ips(cf_a.into_iter().chain(cf_aaaa), is_localhost);
            if !cf_ips.is_empty() {
                resolver.put_cached(lower, cf_ips.clone());
                let addrs = resolver.order_addrs(&cf_ips);
                let iter: Addrs = Box::new(addrs.into_iter());
                return Ok(iter);
            }

            // 4. Query Google DoH (8.8.8.8) for both A and AAAA records concurrently
            let gg_a_url = format!("https://8.8.8.8/resolve?name={}&type=A", lower);
            let gg_aaaa_url = format!("https://8.8.8.8/resolve?name={}&type=AAAA", lower);
            let (gg_a, gg_aaaa) = tokio::join!(
                query_doh_ips(&resolver.doh_client, &gg_a_url, false, is_localhost),
                query_doh_ips(&resolver.doh_client, &gg_aaaa_url, false, is_localhost),
            );
            let gg_ips = filter_ips(gg_a.into_iter().chain(gg_aaaa), is_localhost);
            if !gg_ips.is_empty() {
                resolver.put_cached(lower, gg_ips.clone());
                let addrs = resolver.order_addrs(&gg_ips);
                let iter: Addrs = Box::new(addrs.into_iter());
                return Ok(iter);
            }

            // 5. Last-resort Anycast fallback when both system DNS and DoH fail/are blocked
            if let Some(addrs) = anycast_fallback(&lower) {
                let iter: Addrs = Box::new(addrs.into_iter());
                return Ok(iter);
            }

            Err(Box::new(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!(
                    "Failed to resolve hostname '{}' via system DNS and DoH fallbacks",
                    host
                ),
            )) as Box<dyn std::error::Error + Send + Sync>)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filter_ips_blocks_loopback_and_unspecified_for_remote_hosts() {
        let raw: Vec<IpAddr> = vec![
            "127.0.0.1".parse().unwrap(),
            "0.0.0.0".parse().unwrap(),
            "::1".parse().unwrap(),
            "104.21.37.233".parse().unwrap(),
        ];
        assert_eq!(
            filter_ips(raw.clone(), false),
            vec!["104.21.37.233".parse::<IpAddr>().unwrap()]
        );
        assert_eq!(filter_ips(raw, true).len(), 4);
    }

    #[test]
    fn order_addrs_rotates_ipv4_ahead_of_ipv6_and_clear_cache_empties_entries() {
        let resolver = SmartDnsResolver::new();
        let ips: Vec<IpAddr> = vec![
            "172.67.145.23".parse().unwrap(),
            "104.21.79.107".parse().unwrap(),
            "2606:4700:3030::6815:4f6b".parse().unwrap(),
        ];
        resolver.put_cached("vault.owocdn.top".to_string(), ips);

        let first = resolver.get_cached("vault.owocdn.top").unwrap();
        let second = resolver.get_cached("vault.owocdn.top").unwrap();
        assert_eq!(first[0].ip().to_string(), "172.67.145.23");
        assert_eq!(second[0].ip().to_string(), "104.21.79.107");
        // IPv6 must always remain after IPv4 even after rotation
        assert!(first[2].ip().is_ipv6());
        assert!(second[2].ip().is_ipv6());

        resolver.clear_cache();
        assert!(resolver.get_cached("vault.owocdn.top").is_none());
    }

    #[test]
    fn order_addrs_preserves_ipv6_first_when_os_prefers_ipv6() {
        let resolver = SmartDnsResolver::new();
        let raw: Vec<IpAddr> = vec![
            "2606:4700:3030::6815:4f6b".parse().unwrap(),
            "2606:4700:3030::ac43:9117".parse().unwrap(),
            "172.67.145.23".parse().unwrap(),
        ];
        let filtered = filter_ips(raw, false);
        assert!(filtered[0].is_ipv6());
        assert!(filtered[1].is_ipv6());
        assert!(filtered[2].is_ipv4());

        resolver.put_cached("vault.owocdn.top".to_string(), filtered);
        let first = resolver.get_cached("vault.owocdn.top").unwrap();
        let second = resolver.get_cached("vault.owocdn.top").unwrap();
        assert_eq!(first[0].ip().to_string(), "2606:4700:3030::6815:4f6b");
        assert_eq!(second[0].ip().to_string(), "2606:4700:3030::ac43:9117");
        // IPv4 remains as fallback after IPv6
        assert!(first[2].ip().is_ipv4());
        assert!(second[2].ip().is_ipv4());
    }

    #[test]
    fn anycast_fallback_matches_known_domains_only() {
        assert!(anycast_fallback("vault-13.owocdn.top").is_some());
        assert!(anycast_fallback("animepahe.pw").is_some());
        assert!(anycast_fallback("kwik.cx").is_some());
        assert!(anycast_fallback("example.com").is_none());
    }

    #[tokio::test]
    async fn test_smart_dns_resolves_owocdn() {
        let resolver = SmartDnsResolver::new();
        let name = "vault-13.owocdn.top".parse::<Name>().unwrap();
        let res = resolver.resolve(name).await;
        assert!(
            res.is_ok(),
            "Resolver must succeed for owocdn: {:?}",
            res.err()
        );
        let addrs: Vec<SocketAddr> = res.unwrap().collect();
        assert!(!addrs.is_empty());
    }

    #[tokio::test]
    async fn test_smart_dns_resolves_animepahe() {
        let resolver = SmartDnsResolver::new();
        let name = "animepahe.pw".parse::<Name>().unwrap();
        let res = resolver.resolve(name).await;
        assert!(
            res.is_ok(),
            "Resolver must succeed for animepahe: {:?}",
            res.err()
        );
        let addrs: Vec<SocketAddr> = res.unwrap().collect();
        assert!(!addrs.is_empty());
    }
}
