use aes::Aes128;
use axum::{
    body::Body,
    extract::{Path as AxumPath, State},
    http::StatusCode,
    response::Response,
    routing::get,
    Router,
};
use cbc::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyIvInit};
use paheflow_core::{
    client::{format_cf_cookie, is_animepahe_url, is_cloudflare_error, HttpClient},
    config::AppConfig,
    hls::{DownloadConfig, HlsDownloader},
};
use std::{
    fs,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::sync::Notify;

type Aes128CbcEnc = cbc::Encryptor<Aes128>;

fn make_encrypted_ts(key: &[u8; 16], seq: u128, packets: usize) -> Vec<u8> {
    let mut pt = vec![0u8; packets * 188];
    for p in 0..packets {
        pt[p * 188] = 0x47; // MPEG-TS sync byte
        pt[p * 188 + 1] = 0x1F;
        pt[p * 188 + 2] = 0xFF; // Null packet PID 0x1FFF
        pt[p * 188 + 3] = (0x10 | (p & 0x0F)) as u8;
    }
    let iv = seq.to_be_bytes();
    let mut buf = vec![0u8; pt.len() + 16];
    buf[..pt.len()].copy_from_slice(&pt);
    let enc = Aes128CbcEnc::new(key.into(), (&iv).into());
    enc.encrypt_padded_mut::<Pkcs7>(&mut buf, pt.len())
        .unwrap()
        .to_vec()
}

fn build_playlist(seg_count: usize, suffix: &str) -> String {
    let mut s = String::from(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n",
    );
    for i in 1..=seg_count {
        s.push_str(&format!("#EXTINF:4.0,\nseg/{}{}\n", i, suffix));
    }
    s.push_str("#EXT-X-ENDLIST\n");
    s
}

// ---------------------------------------------------------------------------
// PART 1: Cloudflare Clearance & Challenge Detection Simulation
// ---------------------------------------------------------------------------
async fn run_cf_simulations() {
    println!("==========================================================================");
    println!("PART 1: CLOUDFLARE CLEARANCE & CHALLENGE DETECTION SIMULATIONS");
    println!("==========================================================================");

    // 1A: Cookie formatting edge cases
    let cookie_cases = [
        ("raw token", "abc123_XYZ-99"),
        ("prefixed", "cf_clearance=abc123_XYZ-99"),
        (
            "multi-cookie header",
            "__cf_bm=ignore; cf_clearance=abc123_XYZ-99; path=/",
        ),
        ("quoted value", "cf_clearance=\"abc123_XYZ-99\""),
        ("empty value", "cf_clearance="),
        ("other cookie only", "session=foo"),
        ("blank", "   "),
    ];
    println!("\n[1A] format_cf_cookie() edge cases:");
    for (label, input) in cookie_cases {
        println!("  {:22} | {:?} -> {:?}", label, input, format_cf_cookie(input));
    }

    // 1B: Host scoping (preventing cf_clearance leakage)
    let url_cases = [
        "https://animepahe.si/api?m=search&q=naruto",
        "https://animepahe.ru/play/abc/def",
        "https://animepahe.org/api",
        "https://evil-animepahe.si/api",
        "https://kwik.cx/e/12345",
        "http://127.0.0.1:8080/api",
    ];
    println!("\n[1B] is_animepahe_url() cookie-scoping checks:");
    for u in url_cases {
        println!("  {:45} -> {}", u, is_animepahe_url(u));
    }

    // 1C: Local mock server simulating CF challenges, passive scripts, 429, 503
    let app = Router::new()
        .route(
            "/cf-403-turnstile",
            get(|| async {
                Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .header("content-type", "text/html")
                    .body(Body::from(
                        "<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={};</script></body></html>",
                    ))
                    .unwrap()
            }),
        )
        .route(
            "/cf-403-waf",
            get(|| async {
                Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .header("content-type", "text/html")
                    .body(Body::from(
                        "<html><head><title>Attention Required! | Cloudflare</title></head><body>Blocked</body></html>",
                    ))
                    .unwrap()
            }),
        )
        .route(
            "/cf-429-1015",
            get(|| async {
                Response::builder()
                    .status(StatusCode::TOO_MANY_REQUESTS)
                    .header("retry-after", "1")
                    .body(Body::from("<html><body>Error 1015: You are being rate limited (error code: 1015)</body></html>"))
                    .unwrap()
            }),
        )
        .route(
            "/cf-200-passive",
            get(|| async {
                Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "text/html")
                    .body(Body::from(
                        "<html><head><title>AnimePahe</title></head><body><script src=\"/cdn-cgi/challenge-platform/scripts/jsd/main.js\"></script>OK_CONTENT</body></html>",
                    ))
                    .unwrap()
            }),
        )
        .route(
            "/cf-503-origin",
            get(|| async {
                Response::builder()
                    .status(StatusCode::SERVICE_UNAVAILABLE)
                    .body(Body::from(
                        "<html><head><title>503 Service Temporarily Unavailable</title></head><body>nginx</body></html>",
                    ))
                    .unwrap()
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let cfg = AppConfig::default();
    let endpoints = [
        ("403 Turnstile JS challenge", "/cf-403-turnstile"),
        ("403 Cloudflare WAF block", "/cf-403-waf"),
        ("429 CF Error 1015 rate limit", "/cf-429-1015"),
        ("200 OK w/ passive CF script", "/cf-200-passive"),
        ("503 Origin unavailable", "/cf-503-origin"),
    ];

    println!("\n[1C] Live local HttpClient::fetch_reqwest() CF detection matrix:");
    for (label, path) in endpoints {
        let client = HttpClient::new();
        let url = format!("http://127.0.0.1:{}{}", port, path);
        let t0 = Instant::now();
        let res = client.fetch_reqwest(&url, None, &cfg).await;
        let ms = t0.elapsed().as_millis();
        match res {
            Ok(body) => {
                println!(
                    "  {:30} | OK  ({:4}ms) | len={} | cf_err=false",
                    label,
                    ms,
                    body.len()
                );
            }
            Err(err) => {
                let is_cf = is_cloudflare_error(&err);
                let short_err: String = err.chars().take(90).collect();
                println!(
                    "  {:30} | ERR ({:4}ms) | cf_err={:<5} | {}",
                    label, ms, is_cf, short_err
                );
            }
        }
    }
}

// ---------------------------------------------------------------------------
// PART 2: HLS Fragmentation / Concurrency Speed Benchmark
// ---------------------------------------------------------------------------
#[derive(Clone)]
struct BenchServerState {
    key: Vec<u8>,
    segments: Arc<Vec<Vec<u8>>>,
    rtt_ms: u64,
    per_conn_bps: Option<u64>, // None = uncapped
    in_flight: Arc<AtomicUsize>,
    peak_in_flight: Arc<AtomicUsize>,
    total_requests: Arc<AtomicUsize>,
}

async fn bench_seg_handler(
    AxumPath(id): AxumPath<usize>,
    State(st): State<BenchServerState>,
) -> Response {
    st.total_requests.fetch_add(1, Ordering::Relaxed);
    let cur = st.in_flight.fetch_add(1, Ordering::Relaxed) + 1;
    st.peak_in_flight.fetch_max(cur, Ordering::Relaxed);

    if st.rtt_ms > 0 {
        tokio::time::sleep(Duration::from_millis(st.rtt_ms)).await;
    }

    let data = st.segments[id.saturating_sub(1) % st.segments.len()].clone();
    let in_flight_drop = st.in_flight.clone();

    let data_len = data.len();
    if let Some(bps) = st.per_conn_bps {
        let chunk_size: usize = 32 * 1024;
        let delay_us = ((chunk_size as f64 / bps as f64) * 1_000_000.0) as u64;
        let stream = async_stream::stream! {
            let mut offset = 0;
            while offset < data.len() {
                let end = (offset + chunk_size).min(data.len());
                let chunk = data[offset..end].to_vec();
                offset = end;
                if delay_us > 0 {
                    tokio::time::sleep(Duration::from_micros(delay_us)).await;
                }
                yield Ok::<Vec<u8>, std::io::Error>(chunk);
            }
            in_flight_drop.fetch_sub(1, Ordering::Relaxed);
        };
        Response::builder()
            .status(StatusCode::OK)
            .header("content-length", data_len.to_string())
            .body(Body::from_stream(stream))
            .unwrap()
    } else {
        in_flight_drop.fetch_sub(1, Ordering::Relaxed);
        Response::builder()
            .status(StatusCode::OK)
            .header("content-length", data_len.to_string())
            .body(Body::from(data))
            .unwrap()
    }
}

async fn run_fragmentation_benchmark(
    profile_name: &str,
    seg_count: usize,
    packets_per_seg: usize,
    rtt_ms: u64,
    per_conn_bps: Option<u64>,
    concurrencies: &[usize],
) {
    let key = [0x42u8; 16];
    let mut segs = Vec::with_capacity(seg_count);
    let mut total_bytes: usize = 0;
    for i in 1..=seg_count {
        let ct = make_encrypted_ts(&key, i as u128, packets_per_seg);
        total_bytes += ct.len();
        segs.push(ct);
    }
    let playlist = build_playlist(seg_count, "");
    let total_mib = total_bytes as f64 / (1024.0 * 1024.0);

    let state = BenchServerState {
        key: key.to_vec(),
        segments: Arc::new(segs),
        rtt_ms,
        per_conn_bps,
        in_flight: Arc::new(AtomicUsize::new(0)),
        peak_in_flight: Arc::new(AtomicUsize::new(0)),
        total_requests: Arc::new(AtomicUsize::new(0)),
    };

    let pl_clone = playlist.clone();
    let key_clone = state.key.clone();
    let app = Router::new()
        .route("/playlist.m3u8", get(move || async move { pl_clone }))
        .route("/key.bin", get(move || async move { key_clone }))
        .route("/seg/:id", get(bench_seg_handler))
        .with_state(state.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    println!(
        "\n--- {} ({} segs, {:.1} MiB total, RTT={}ms, per-conn cap={}) ---",
        profile_name,
        seg_count,
        total_mib,
        rtt_ms,
        per_conn_bps
            .map(|b| format!("{:.1} MiB/s", b as f64 / 1_048_576.0))
            .unwrap_or_else(|| "uncapped".to_string())
    );
    println!(
        "  {:>5} | {:>9} | {:>11} | {:>8} | {:>12} | {:>6}",
        "Frags", "Elapsed", "Throughput", "Speedup", "PeakInFlight", "Status"
    );

    let mut base_secs: Option<f64> = None;

    for &conc in concurrencies {
        state.in_flight.store(0, Ordering::Relaxed);
        state.peak_in_flight.store(0, Ordering::Relaxed);
        state.total_requests.store(0, Ordering::Relaxed);

        let downloader = HlsDownloader::new(None);
        let dest = std::env::temp_dir().join(format!(
            "paheflow_bench_{}_{}.mp4",
            conc,
            fastrand::u64(..)
        ));
        let cache_key = format!("bench_{}_{}", conc, fastrand::u64(..));

        let t0 = Instant::now();
        let res = downloader
            .download_stream(DownloadConfig {
                m3u8_url: format!("http://127.0.0.1:{}/playlist.m3u8", port),
                referer: Some("https://kwik.cx/e/test".to_string()),
                dest_path: dest.clone(),
                cache_key: Some(cache_key),
                replace_existing: true,
                concurrency: conc,
                stop_signal: Arc::new(AtomicBool::new(false)),
                pause_signal: Arc::new(AtomicBool::new(false)),
                pause_notify: Arc::new(Notify::new()),
                progress_cb: |_| {},
            })
            .await;
        let elapsed = t0.elapsed().as_secs_f64();
        let _ = fs::remove_file(&dest);

        let throughput_mibs = total_mib / elapsed.max(0.001);
        let baseline = *base_secs.get_or_insert(elapsed);
        let speedup = baseline / elapsed.max(0.001);
        let peak = state.peak_in_flight.load(Ordering::Relaxed);

        println!(
            "  {:>5} | {:>8.2}s | {:>7.2} MiB/s | {:>7.2}x | {:>12} | {}",
            conc,
            elapsed,
            throughput_mibs,
            speedup,
            peak,
            if res.is_ok() { "OK" } else { "FAIL" }
        );
    }
}

// ---------------------------------------------------------------------------
// PART 3: HLS / M3U8 Stress & Failure Scenarios
// ---------------------------------------------------------------------------
#[derive(Clone)]
struct ChaosState {
    key: Vec<u8>,
    segments: Arc<Vec<Vec<u8>>>,
    mode: &'static str,
    max_in_flight: usize,
    in_flight: Arc<AtomicUsize>,
    attempts_per_seg: Arc<Vec<AtomicUsize>>,
    http_429_count: Arc<AtomicUsize>,
    http_503_count: Arc<AtomicUsize>,
    http_403_count: Arc<AtomicUsize>,
    corrupt_count: Arc<AtomicUsize>,
    total_reqs: Arc<AtomicUsize>,
}

async fn chaos_seg_handler(
    AxumPath(id): AxumPath<usize>,
    State(st): State<ChaosState>,
) -> Response {
    st.total_reqs.fetch_add(1, Ordering::Relaxed);
    let idx = id.saturating_sub(1) % st.segments.len();
    let attempt = st.attempts_per_seg[idx].fetch_add(1, Ordering::Relaxed) + 1;
    let cur = st.in_flight.fetch_add(1, Ordering::Relaxed) + 1;

    match st.mode {
        "rate_limit_429" => {
            if cur > st.max_in_flight {
                st.in_flight.fetch_sub(1, Ordering::Relaxed);
                st.http_429_count.fetch_add(1, Ordering::Relaxed);
                return Response::builder()
                    .status(StatusCode::TOO_MANY_REQUESTS)
                    .header("retry-after", "1")
                    .body(Body::from("Rate limited"))
                    .unwrap();
            }
            tokio::time::sleep(Duration::from_millis(60)).await;
            st.in_flight.fetch_sub(1, Ordering::Relaxed);
            Response::builder()
                .status(StatusCode::OK)
                .body(Body::from(st.segments[idx].clone()))
                .unwrap()
        }
        "flaky_503_and_corrupt" => {
            tokio::time::sleep(Duration::from_millis(15)).await;
            st.in_flight.fetch_sub(1, Ordering::Relaxed);
            if attempt == 1 && id % 5 == 0 {
                st.http_503_count.fetch_add(1, Ordering::Relaxed);
                return Response::builder()
                    .status(StatusCode::SERVICE_UNAVAILABLE)
                    .header("retry-after", "1")
                    .body(Body::from("503 backend overloaded"))
                    .unwrap();
            }
            if attempt == 1 && id % 10 == 3 {
                st.corrupt_count.fetch_add(1, Ordering::Relaxed);
                // Return corrupted ciphertext (valid 16-byte multiple, invalid PKCS#7 padding)
                let mut bad = st.segments[idx].clone();
                if let Some(last) = bad.last_mut() {
                    *last ^= 0xFF;
                }
                return Response::builder()
                    .status(StatusCode::OK)
                    .body(Body::from(bad))
                    .unwrap();
            }
            Response::builder()
                .status(StatusCode::OK)
                .body(Body::from(st.segments[idx].clone()))
                .unwrap()
        }
        "transient_403" => {
            st.in_flight.fetch_sub(1, Ordering::Relaxed);
            if attempt == 1 && id == 2 {
                st.http_403_count.fetch_add(1, Ordering::Relaxed);
                return Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .body(Body::from("Transient 403"))
                    .unwrap();
            }
            Response::builder()
                .status(StatusCode::OK)
                .body(Body::from(st.segments[idx].clone()))
                .unwrap()
        }
        "persistent_403" => {
            st.in_flight.fetch_sub(1, Ordering::Relaxed);
            st.http_403_count.fetch_add(1, Ordering::Relaxed);
            Response::builder()
                .status(StatusCode::FORBIDDEN)
                .body(Body::from("Persistent 403"))
                .unwrap()
        }
        "slow_drip_one_seg" => {
            if id == 1 && attempt == 1 {
                // Drip 4 KiB/s (1 KiB every 250ms) so slow-drip guard triggers
                let data = st.segments[idx].clone();
                let in_flight_drop = st.in_flight.clone();
                let stream = async_stream::stream! {
                    let mut offset = 0;
                    while offset < data.len() {
                        let end = (offset + 1024).min(data.len());
                        let chunk = data[offset..end].to_vec();
                        offset = end;
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        yield Ok::<Vec<u8>, std::io::Error>(chunk);
                    }
                    in_flight_drop.fetch_sub(1, Ordering::Relaxed);
                };
                return Response::builder()
                    .status(StatusCode::OK)
                    .header("content-length", st.segments[idx].len().to_string())
                    .body(Body::from_stream(stream))
                    .unwrap();
            }
            st.in_flight.fetch_sub(1, Ordering::Relaxed);
            Response::builder()
                .status(StatusCode::OK)
                .body(Body::from(st.segments[idx].clone()))
                .unwrap()
        }
        "silent_socket_one_seg" => {
            if id == 1 && attempt == 1 {
                let in_flight_drop = st.in_flight.clone();
                let stream = async_stream::stream! {
                    // Send HTTP 200 headers then stay completely silent for 20s
                    tokio::time::sleep(Duration::from_secs(20)).await;
                    in_flight_drop.fetch_sub(1, Ordering::Relaxed);
                    yield Ok::<Vec<u8>, std::io::Error>(Vec::new());
                };
                return Response::builder()
                    .status(StatusCode::OK)
                    .header("content-length", st.segments[idx].len().to_string())
                    .body(Body::from_stream(stream))
                    .unwrap();
            }
            st.in_flight.fetch_sub(1, Ordering::Relaxed);
            Response::builder()
                .status(StatusCode::OK)
                .body(Body::from(st.segments[idx].clone()))
                .unwrap()
        }
        _ => {
            st.in_flight.fetch_sub(1, Ordering::Relaxed);
            Response::builder()
                .status(StatusCode::OK)
                .body(Body::from(st.segments[idx].clone()))
                .unwrap()
        }
    }
}

async fn run_chaos_scenario(
    name: &str,
    mode: &'static str,
    seg_count: usize,
    packets_per_seg: usize,
    concurrency: usize,
    max_in_flight: usize,
    use_master_playlist: bool,
) {
    let key = [0x99u8; 16];
    let mut segs = Vec::with_capacity(seg_count);
    let mut attempts = Vec::with_capacity(seg_count);
    for i in 1..=seg_count {
        segs.push(make_encrypted_ts(&key, i as u128, packets_per_seg));
        attempts.push(AtomicUsize::new(0));
    }

    let state = ChaosState {
        key: key.to_vec(),
        segments: Arc::new(segs),
        mode,
        max_in_flight,
        in_flight: Arc::new(AtomicUsize::new(0)),
        attempts_per_seg: Arc::new(attempts),
        http_429_count: Arc::new(AtomicUsize::new(0)),
        http_503_count: Arc::new(AtomicUsize::new(0)),
        http_403_count: Arc::new(AtomicUsize::new(0)),
        corrupt_count: Arc::new(AtomicUsize::new(0)),
        total_reqs: Arc::new(AtomicUsize::new(0)),
    };

    let media_pl = build_playlist(seg_count, "?token=sim123");
    let master_pl = "\
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
low/playlist.m3u8?q=360
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
high/playlist.m3u8?q=1080
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
mid/playlist.m3u8?q=720
"
    .to_string();

    let picked_high = Arc::new(AtomicBool::new(false));
    let picked_high_clone = picked_high.clone();
    let media_pl_clone = media_pl.clone();
    let key_clone = state.key.clone();
    let key_clone2 = state.key.clone();

    let app = Router::new()
        .route("/master.m3u8", get(move || async move { master_pl }))
        .route(
            "/high/playlist.m3u8",
            get(move || async move {
                picked_high_clone.store(true, Ordering::Relaxed);
                media_pl_clone
            }),
        )
        .route("/high/key.bin", get(move || async move { key_clone2 }))
        .route("/high/seg/:id", get(chaos_seg_handler))
        .route("/playlist.m3u8", get(move || async move { media_pl }))
        .route("/key.bin", get(move || async move { key_clone }))
        .route("/seg/:id", get(chaos_seg_handler))
        .with_state(state.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let downloader = HlsDownloader::new(None);
    let gen_before = downloader.pool_generation();
    let dest = std::env::temp_dir().join(format!(
        "paheflow_chaos_{}_{}.mp4",
        mode,
        fastrand::u64(..)
    ));
    let m3u8_url = if use_master_playlist {
        format!("http://127.0.0.1:{}/master.m3u8", port)
    } else {
        format!("http://127.0.0.1:{}/playlist.m3u8", port)
    };

    let t0 = Instant::now();
    let res = downloader
        .download_stream(DownloadConfig {
            m3u8_url,
            referer: Some("https://kwik.cx/e/chaos".to_string()),
            dest_path: dest.clone(),
            cache_key: Some(format!("chaos_{}_{}", mode, fastrand::u64(..))),
            replace_existing: true,
            concurrency,
            stop_signal: Arc::new(AtomicBool::new(false)),
            pause_signal: Arc::new(AtomicBool::new(false)),
            pause_notify: Arc::new(Notify::new()),
            progress_cb: |_| {},
        })
        .await;
    let elapsed = t0.elapsed().as_secs_f64();
    let gen_after = downloader.pool_generation();
    let _ = fs::remove_file(&dest);

    let status = match &res {
        Ok(()) => "PASS".to_string(),
        Err(e) => format!("ERR ({})", e.chars().take(65).collect::<String>()),
    };

    println!(
        "\n[Scenario] {}\n  Result: {} | Time: {:.2}s | Reqs: {} (for {} segs) | PoolRotations: {}",
        name,
        status,
        elapsed,
        state.total_reqs.load(Ordering::Relaxed),
        seg_count,
        gen_after.saturating_sub(gen_before),
    );
    println!(
        "  Injected faults: 429={}, 503={}, 403={}, corrupt={}{}",
        state.http_429_count.load(Ordering::Relaxed),
        state.http_503_count.load(Ordering::Relaxed),
        state.http_403_count.load(Ordering::Relaxed),
        state.corrupt_count.load(Ordering::Relaxed),
        if use_master_playlist {
            format!(" | picked_1080p={}", picked_high.load(Ordering::Relaxed))
        } else {
            String::new()
        }
    );
}

#[tokio::main]
async fn main() {
    run_cf_simulations().await;

    println!("\n==========================================================================");
    println!("PART 2: HLS FRAGMENTATION / CONCURRENCY SPEED BENCHMARK");
    println!("==========================================================================");

    // 64 segments x ~256 KiB (1394 TS packets * 188B = 262,072B) = ~16.0 MiB
    run_fragmentation_benchmark(
        "Profile A: Low-Latency CDN (5ms RTT, uncapped)",
        64,
        1394,
        5,
        None,
        &[1, 2, 4, 8, 16, 32, 64],
    )
    .await;

    // 48 segments x ~256 KiB = ~12.0 MiB, 80ms RTT + 1.5 MiB/s per-socket cap
    run_fragmentation_benchmark(
        "Profile B: Realistic Throttled CDN (80ms RTT, 1.5 MiB/s per-conn cap)",
        48,
        1394,
        80,
        Some(1_572_864),
        &[1, 2, 4, 8, 16, 32, 64],
    )
    .await;

    println!("\n==========================================================================");
    println!("PART 3: HLS / M3U8 FAILURE & STRESS SCENARIOS");
    println!("==========================================================================");

    run_chaos_scenario(
        "Master M3U8 Variant Selection (360p/720p/1080p + query tokens)",
        "normal",
        16,
        256,
        8,
        64,
        true,
    )
    .await;

    run_chaos_scenario(
        "HTTP 429 Rate-Limit Storm (concurrency=24, server max_in_flight=6)",
        "rate_limit_429",
        32,
        256,
        24,
        6,
        false,
    )
    .await;

    run_chaos_scenario(
        "Intermittent 503 + Corrupt AES-128 Padding Recovery",
        "flaky_503_and_corrupt",
        30,
        256,
        8,
        64,
        false,
    )
    .await;

    run_chaos_scenario(
        "Single Transient HTTP 403 (below browser-fallback threshold)",
        "transient_403",
        12,
        128,
        4,
        64,
        false,
    )
    .await;

    run_chaos_scenario(
        "Persistent HTTP 403 (no browser fallback configured)",
        "persistent_403",
        8,
        128,
        4,
        64,
        false,
    )
    .await;

    run_chaos_scenario(
        "Slow-Drip Poisoned Socket (seg 1 drips @ 4 KiB/s on attempt 1)",
        "slow_drip_one_seg",
        16,
        1394,
        8,
        64,
        false,
    )
    .await;

    run_chaos_scenario(
        "Silent-After-Headers Socket (seg 1 hangs 20s on attempt 1)",
        "silent_socket_one_seg",
        16,
        1394,
        8,
        64,
        false,
    )
    .await;
}
