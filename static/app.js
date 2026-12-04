/* AnimePahe GUI — frontend logic */

(() => {
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const $$$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  /* ─────────────────────────────────────────────────────────────────
   *  small utilities
   * ───────────────────────────────────────────────────────────────── */

  const fmtTime = (ts) => {
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  };
  // Keep concurrency within the range the native engine accepts.
  const clampFragments = (value, fallback = 16) => {
    const parsed = parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(64, Math.max(1, parsed));
  };
  const clampConcurrentEpisodes = (value, fallback = 1) => {
    const parsed = parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(8, Math.max(1, parsed));
  };
  const fmtBytes = (b) => {
    if (!Number.isFinite(b)) return "—";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0, v = b;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return i === 0 ? `${v} ${units[i]}` : `${v.toFixed(1)} ${units[i]}`;
  };
  const debounce = (fn, ms = 120) => {
    let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  };

  const DQUOTE = String.fromCharCode(34);
  const AMP = String.fromCharCode(38);
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => {
    if (c === AMP) return AMP + "amp;";
    if (c === "<") return AMP + "lt;";
    if (c === ">") return AMP + "gt;";
    if (c === DQUOTE) return AMP + "quot;";
    return AMP + "#39;";
  });

  const token = () => document.querySelector('meta[name="app-token"]')?.content || "";

  // Older servers returned the cookie in the config payload. Normalise either
  // shape without keeping the secret in frontend state.
  const normalizeConfig = (config) => {
    const cf = config.cf || "";
    return {
      ua: config.ua || "",
      // The Rust API uses camelCase; older Python responses used snake_case.
      concurrent_fragments: config.concurrentFragments ?? config.concurrent_fragments ?? 16,
      concurrent_episodes: clampConcurrentEpisodes(config.concurrentEpisodes ?? config.concurrent_episodes ?? 1),
      downloadDir: config.downloadDir || config.download_dir || "",
      defaultDownloadDir:
        config.defaultDownloadDir || config.default_download_dir || config.downloadDir || config.download_dir || "",
      cfConfigured: config.cfConfigured ?? config.cf_configured ?? Boolean(cf),
      cfLength: config.cfLength ?? config.cf_length ?? cf.length,
    };
  };

  /* ─────────────────────────────────────────────────────────────────
   *  state
   * ───────────────────────────────────────────────────────────────── */

  const CATALOG_PAGE_SIZE = 10;
  const CATALOG_CHUNK_SIZE = 10;
  const RECENT_CHUNK_SIZE = 10;
  // Download logs arrive much faster than a user can read them. Keep the DOM
  // bounded so a long batch cannot turn every SSE event into a layout pass.
  const MAX_LOG_LINES = 1000;
  const MAX_QUEUED_LOGS = MAX_LOG_LINES * 2;
  const emptyOptions = () => ({ resolutions: [], audios: [], combinations: [], sourceCount: 0, episode: "", session: "", filesizes: {} });

  let state = {
    localCatalog: [],
    remoteCatalog: [],
    catalogLimit: CATALOG_PAGE_SIZE,
    recentLimit: RECENT_CHUNK_SIZE,
    catalogObserver: null,
    searchMode: "local",
    selectedSlug: "",
    selectedTitle: "",
    episodes: [],
    epLoading: false,
    epRequestSeq: 0,
    epPage: 1,
    epLastPage: 1,
    epFilter: "",
    audioFilter: "",
    epTotal: 0,
    epTotalAll: 0,
    availableAudios: [],
    episodeSizes: {},
    episodesSelected: [],
    options: emptyOptions(),
    recentItems: [],
    recentPage: 1,
    recentLastPage: 1,
    recentTotal: 0,
    recentLoading: false,
    recentMetaCache: {},
    recentMetaInFlight: {},
    pendingSelectEpisode: null,
    allKnownEpisodes: {},
    config: { ua: "", concurrent_fragments: 16, concurrent_episodes: 1, cfConfigured: false, cfLength: 0 },
    deps: [],
    job: null,
    queue: [],
    queueHold: false,
    queueRenderKey: "",
    dlGroups: [],
    dlDomCache: new Map(),
    dlExpandedLimits: {},
    epGridLimit: 120,
    epGridObserver: null,
    logsDrawerOpen: false,
    logSeq: 0,
    bootLogSeq: 0,
    lastLogSeq: 0,
    logFilter: "all",
    autoscroll: true,
    activityVisible: window.innerWidth > 900,
    lastDoneJob: "",
    epStatusKey: "",
    playlistKey: "",
    // Navigation history for back button handling
    tabHistory: ["browse"],
    activeTab: "browse",
  };

  let logQueue = [];
  let logFrame = null;

  // Episode ids are always strings so that they match the DOM and the CLI spec.
  const epId = (value) => String(value);

  /* ─────────────────────────────────────────────────────────────────
   *  API helpers
   * ───────────────────────────────────────────────────────────────── */

  const parseError = async (res) => {
    const raw = await res.text();
    try {
      const data = JSON.parse(raw);
      if (data && data.error) return String(data.error);
    } catch (e) { /* not JSON */ }
    return raw || ("HTTP " + res.status);
  };

  async function refreshAppToken() {
    try {
      const res = await fetch("/", { cache: "no-store" });
      if (!res.ok) return false;
      const html = await res.text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      const freshToken = doc.querySelector('meta[name="app-token"]')?.getAttribute("content") || "";
      if (!freshToken || freshToken === "__APP_TOKEN__") return false;
      const meta = document.querySelector('meta[name="app-token"]');
      if (meta) meta.setAttribute("content", freshToken);
      if (api.events) {
        try { api.events.close(); } catch (_) {}
        initEventSource();
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  const api = {
    get: async (path) => {
      let res = await fetch(path, { headers: { "X-App-Token": token() } });
      if (res.status === 403) {
        const msg = await parseError(res);
        if (/invalid token|session token/i.test(msg) && await refreshAppToken()) {
          res = await fetch(path, { headers: { "X-App-Token": token() } });
        } else {
          throw new Error(msg);
        }
      }
      if (!res.ok) throw new Error(await parseError(res));
      return res.json();
    },
    post: async (path, body) => {
      let res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-App-Token": token() },
        body: JSON.stringify(body),
      });
      if (res.status === 403) {
        const msg = await parseError(res);
        if (/invalid token|session token/i.test(msg) && await refreshAppToken()) {
          res = await fetch(path, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-App-Token": token() },
            body: JSON.stringify(body),
          });
        } else {
          throw new Error(msg);
        }
      }
      if (!res.ok) throw new Error(await parseError(res));
      return res.json();
    },
    events: null,
  };

  function initEventSource() {
    api.events = new EventSource(`/api/events?token=${encodeURIComponent(token())}`);
    // The server sends named `log` events; EventSource's onmessage only sees
    // unnamed events, which is why the activity panel used to stay empty.
    api.events.addEventListener("log", (e) => handleLog(JSON.parse(e.data)));
    api.events.onmessage = (e) => handleLog(JSON.parse(e.data));
    api.events.addEventListener("state", (e) => handleState(JSON.parse(e.data)));
    api.events.addEventListener("done", (e) => handleDone(JSON.parse(e.data)));
    api.events.onerror = () => { /* reconnect handled by browser */ };
  }

  function isRateLimitError(message) {
    const text = String(message || "").toLowerCase();
    return (
      text.includes("too many requests") ||
      text.includes("rate-limit") ||
      text.includes("rate limit") ||
      text.includes("error code: 1015") ||
      text.includes("error 1015") ||
      /\b429\b/.test(text)
    );
  }

  /* Detect Cloudflare / cookie problems so the UI can point at the fix. */
  function isCloudflareError(message) {
    if (isRateLimitError(message)) return false;
    const text = String(message || "").toLowerCase();
    return (
      text.includes("cf_clearance") ||
      text.includes("cloudflare") ||
      text.includes("just a moment") ||
      text.includes("cookie may be expired") ||
      text.includes("cookie blocked") ||
      text.includes("403 challenge") ||
      /\b403\b/.test(text)
    );
  }

  const KEEPALIVE_INTERVAL_MS = 3 * 60 * 1000;
  const RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
  let lastConnectionHealthyAt = 0;
  let lastKeepaliveProbeAt = 0;
  let rateLimitCooldownUntil = 0;
  let keepaliveInFlight = false;
  let keepaliveTimer = null;

  function markConnectionHealthy() {
    lastConnectionHealthyAt = Date.now();
    const banner = $("cookieBanner");
    if (banner) banner.classList.add("hidden");
    highlightSolveCfButton(state.config.cfConfigured ? "solved" : "needed");
  }

  function noteApiError(message) {
    if (isRateLimitError(message)) {
      rateLimitCooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
      return;
    }
    if (!isCloudflareError(message)) return;
    const banner = $("cookieBanner");
    if (banner) {
      $("cookieBannerText").textContent = message;
      banner.classList.remove("hidden");
    }
    highlightSolveCfButton("needed");
  }

  /* ─────────────────────────────────────────────────────────────────
   *  Android storage permission check & banner
   * ───────────────────────────────────────────────────────────────── */
  function checkAndroidStoragePermission() {
    if (window.AndroidBridge && typeof window.AndroidBridge.hasStoragePermission === "function") {
      const hasPerm = window.AndroidBridge.hasStoragePermission();
      const banner = $("storagePermissionBanner");
      if (banner) {
        if (!hasPerm && !sessionStorage.getItem("storage_banner_dismissed")) {
          banner.classList.remove("hidden");
        } else {
          banner.classList.add("hidden");
        }
      }
    }
  }

  window.onStoragePermissionChanged = function(hasPerm) {
    const banner = $("storagePermissionBanner");
    if (banner) {
      if (hasPerm) {
        banner.classList.add("hidden");
        sessionStorage.removeItem("storage_banner_dismissed");
      } else if (!sessionStorage.getItem("storage_banner_dismissed")) {
        banner.classList.remove("hidden");
      }
    }
  };

  let cfStatusPillTimer = null;

  function showConnectedStatusPill() {
    const statusPill = $("statusPill");
    const statusText = $("statusText");
    if (!statusPill || !statusText || state.job?.running) return;
    if (cfStatusPillTimer) {
      clearTimeout(cfStatusPillTimer);
      cfStatusPillTimer = null;
    }
    statusPill.dataset.state = "connected";
    statusText.textContent = "Connected";
    cfStatusPillTimer = setTimeout(() => {
      cfStatusPillTimer = null;
      if (statusPill.dataset.state === "connected" && !state.job?.running) {
        statusPill.dataset.state = "idle";
        statusText.textContent = "Idle";
      }
    }, 3000);
  }

  // Silent connection probe to animepahe.pw
  async function probeConnection() {
    try {
      const res = await api.post("/api/test-connection", {});
      return { ok: res?.ok === true, message: res?.message || "" };
    } catch (e) {
      return { ok: false, message: e?.message || "Connection test failed" };
    }
  }

  // Check connection and update UI accordingly
  async function checkConnectionAndUpdateUI() {
    if (!state.config.cfConfigured) {
      highlightSolveCfButton("needed");
      return false;
    }

    lastKeepaliveProbeAt = Date.now();
    const res = await probeConnection();
    const statusPill = $("statusPill");
    const statusText = $("statusText");

    if (res.ok) {
      markConnectionHealthy();
      showConnectedStatusPill();
      return true;
    }

    if (isRateLimitError(res.message)) {
      rateLimitCooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
      return false;
    }

    if (isCloudflareError(res.message)) {
      noteApiError(res.message);
      if (statusPill && statusText && !state.job?.running) {
        statusPill.dataset.state = "disconnected";
        statusText.textContent = "Cloudflare blocked";
      }
    }
    return false;
  }

  async function runKeepaliveProbeIfDue(forceIfBannerShown = false) {
    if (!state.config.cfConfigured) return;
    if (document.visibilityState !== "visible") return;
    if (state.job?.running || keepaliveInFlight) return;
    const now = Date.now();
    if (now < rateLimitCooldownUntil) return;

    const bannerVisible = !!($("cookieBanner") && !$("cookieBanner").classList.contains("hidden"));
    const minInterval = (forceIfBannerShown && bannerVisible) ? 60 * 1000 : KEEPALIVE_INTERVAL_MS;
    if (now - lastConnectionHealthyAt < minInterval) return;
    if (now - lastKeepaliveProbeAt < minInterval) return;

    keepaliveInFlight = true;
    lastKeepaliveProbeAt = now;
    try {
      const res = await probeConnection();
      if (res.ok) {
        markConnectionHealthy();
        showConnectedStatusPill();
      } else if (isRateLimitError(res.message)) {
        rateLimitCooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
      } else if (isCloudflareError(res.message)) {
        noteApiError(res.message);
      }
    } finally {
      keepaliveInFlight = false;
    }
  }

  function startConnectionKeepalive() {
    if (keepaliveTimer) return;
    keepaliveTimer = setInterval(() => {
      void runKeepaliveProbeIfDue(true);
    }, 60 * 1000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        void runKeepaliveProbeIfDue(true);
      }
    });
  }

  // Highlight or un-highlight the Solve Cloudflare buttons
  // State: "needed" / true = red pulsing, "solved" = green, false/undefined = normal
  function highlightSolveCfButton(btnState) {
    const solveBtn = $("topbarSolveCf");
    const bannerBtn = $("bannerSolveCookie");

    if (solveBtn) solveBtn.classList.remove("cf-needed", "cf-solved");
    if (bannerBtn) bannerBtn.classList.remove("cf-needed", "cf-solved");

    if (btnState === "needed" || btnState === true) {
      if (solveBtn) solveBtn.classList.add("cf-needed");
      if (bannerBtn) bannerBtn.classList.add("cf-needed");
    } else if (btnState === "solved") {
      if (solveBtn) solveBtn.classList.add("cf-solved");
      if (bannerBtn) bannerBtn.classList.add("cf-solved");
    }
  }

  /* ─────────────────────────────────────────────────────────────────
   *  In-App Auto Update
   * ───────────────────────────────────────────────────────────────── */
  let latestUpdateInfo = null;

  async function checkAppUpdates(silent = true) {
    const statusEl = $("updateCheckStatus");
    const checkBtn = $("btnCheckUpdates");
    if (statusEl && !silent) statusEl.textContent = "Checking GitHub…";
    if (checkBtn) setBusy(checkBtn, true);

    try {
      const res = await api.get("/api/check-update");
      if (!res.ok) {
        if (!silent) {
          toast(res.error || "Could not check updates", "warn");
          if (statusEl) statusEl.textContent = "Check failed";
        }
        return;
      }

      if (res.current_version && $("appVersionBadge")) {
        $("appVersionBadge").textContent = "v" + res.current_version;
      }

      latestUpdateInfo = res;

      if (res.update_available) {
        showUpdateBanner(res);
        if (!silent) {
          openUpdateModal(res);
          if (statusEl) statusEl.textContent = `Update available: v${res.latest_version}`;
        }
      } else {
        hideUpdateBanner();
        if (!silent) {
          toast(`✓ PaheFlow is up to date (v${res.current_version})`, "ok");
          if (statusEl) statusEl.textContent = "Up to date";
        }
      }
    } catch (e) {
      if (!silent) {
        toast("Check failed: " + e.message, "error");
        if (statusEl) statusEl.textContent = "Error checking updates";
      }
    } finally {
      if (checkBtn) setBusy(checkBtn, false);
    }
  }

  function showUpdateBanner(info) {
    const banner = $("updateBanner");
    if (!banner) return;
    if (sessionStorage.getItem("paheflow_update_dismissed_" + info.latest_version)) return;
    const title = $("updateBannerHeading");
    const text = $("updateBannerText");
    if (title) title.textContent = `Update Available (v${info.latest_version})!`;
    if (text) text.textContent = info.title || "A newer version of PaheFlow is ready to install.";
    banner.classList.remove("hidden");
  }

  function hideUpdateBanner() {
    const banner = $("updateBanner");
    if (banner) banner.classList.add("hidden");
  }

  function openUpdateModal(info) {
    if (!info) info = latestUpdateInfo;
    if (!info) return;
    const modal = $("updateModal");
    if (!modal) return;
    const ver = $("updateModalVersion");
    const notes = $("updateModalNotes");
    const progressCont = $("updateDownloadProgressContainer");
    if (ver) ver.textContent = `v${info.current_version} → v${info.latest_version}`;
    if (notes) notes.textContent = info.notes || "No release notes provided.";
    if (progressCont) progressCont.classList.add("hidden");
    const actionBtn = $("confirmUpdateBtn");
    if (actionBtn) {
      actionBtn.disabled = false;
      actionBtn.textContent = "⬇️ Download & Install";
    }
    modal.classList.remove("hidden");
  }

  function closeUpdateModal() {
    const modal = $("updateModal");
    if (modal) modal.classList.add("hidden");
  }

  async function performAppUpdate() {
    if (!latestUpdateInfo) return;
    const actionBtn = $("confirmUpdateBtn");
    const progressCont = $("updateDownloadProgressContainer");
    const progressFill = $("updateProgressFill");
    const progressPercent = $("updateProgressPercent");
    const progressLabel = $("updateProgressLabel");

    if (window.AndroidBridge && typeof window.AndroidBridge.downloadLatestUpdate === "function") {
      if (actionBtn) {
        actionBtn.disabled = true;
        actionBtn.textContent = "Downloading…";
      }
      if (progressCont) progressCont.classList.remove("hidden");
      if (progressFill) progressFill.style.width = "0%";
      if (progressPercent) progressPercent.textContent = "0%";
      if (progressLabel) progressLabel.textContent = "Starting download…";

      const apkUrl = latestUpdateInfo.apk_url || latestUpdateInfo.asset_url || latestUpdateInfo.html_url;
      const shaUrl = latestUpdateInfo.sha256_url || "";
      if (typeof window.AndroidBridge.downloadLatestUpdateWithHash === "function") {
        window.AndroidBridge.downloadLatestUpdateWithHash(apkUrl, shaUrl);
      } else {
        window.AndroidBridge.downloadLatestUpdate(apkUrl);
      }
    } else if (latestUpdateInfo.can_self_update && latestUpdateInfo.asset_url) {
      if (actionBtn) {
        actionBtn.disabled = true;
        actionBtn.textContent = "Updating…";
      }
      if (progressCont) progressCont.classList.remove("hidden");
      if (progressFill) progressFill.style.width = "55%";
      if (progressPercent) progressPercent.textContent = "Verifying";
      if (progressLabel) {
        progressLabel.textContent = `Downloading ${latestUpdateInfo.asset_name || "update"} & checking SHA-256…`;
      }

      try {
        const res = await api.post("/api/apply-update", {
          asset_url: latestUpdateInfo.asset_url,
          sha256_url: latestUpdateInfo.sha256_url || "",
          asset_kind: latestUpdateInfo.asset_kind || "",
          asset_name: latestUpdateInfo.asset_name || "",
        });
        if (!res.ok) {
          throw new Error(res.error || "Update failed");
        }
        if (progressFill) progressFill.style.width = "100%";
        if (progressPercent) progressPercent.textContent = "100%";
        if (res.restarting) {
          if (progressLabel) progressLabel.textContent = "Restarting PaheFlow…";
          toast(res.message || "Update installed, restarting…", "ok");
          const deadline = Date.now() + 20000;
          setTimeout(async function waitReload() {
            try {
              const ping = await fetch("/", { cache: "no-store" });
              if (ping.ok) {
                window.location.reload();
                return;
              }
            } catch (_) {}
            if (Date.now() < deadline) {
              setTimeout(waitReload, 600);
            } else {
              if (progressLabel) progressLabel.textContent = "Restart complete — reload this tab.";
            }
          }, 900);
        } else {
          if (progressLabel) progressLabel.textContent = res.message || "Installer launched.";
          toast(res.message || "Installer launched", "ok");
          closeUpdateModal();
        }
      } catch (e) {
        if (actionBtn) {
          actionBtn.disabled = false;
          actionBtn.textContent = "Retry Update";
        }
        if (progressLabel) progressLabel.textContent = "Failed: " + e.message;
        toast("Update failed: " + e.message, "error");
      }
    } else {
      // Fallback: open release page when no direct installer asset matches
      const targetUrl = latestUpdateInfo.html_url || "https://github.com/sumon317/paheflow/releases/latest";
      window.open(targetUrl, "_blank");
      closeUpdateModal();
      toast("Opened GitHub release in browser", "info");
    }
  }

  window.onUpdateDownloadProgress = function(percent, statusText) {
    const progressCont = $("updateDownloadProgressContainer");
    const progressFill = $("updateProgressFill");
    const progressPercent = $("updateProgressPercent");
    const progressLabel = $("updateProgressLabel");
    if (progressCont) progressCont.classList.remove("hidden");
    if (progressFill) progressFill.style.width = `${percent}%`;
    if (progressPercent) progressPercent.textContent = `${percent}%`;
    if (progressLabel && statusText) progressLabel.textContent = statusText;
  };

  window.onUpdateDownloadFailed = function(errMsg) {
    const actionBtn = $("confirmUpdateBtn");
    if (actionBtn) {
      actionBtn.disabled = false;
      actionBtn.textContent = "Retry Download";
    }
    toast("Update download failed: " + errMsg, "error");
  };

  window.onUpdateDownloadComplete = function() {
    const actionBtn = $("confirmUpdateBtn");
    if (actionBtn) {
      actionBtn.disabled = true;
      actionBtn.textContent = "Downloaded — open the popup or check Downloads/PaheFlow";
    }
    const progressLabel = $("updateProgressLabel");
    if (progressLabel) progressLabel.textContent = "Saved to Downloads/PaheFlow";
  };

  /* ─────────────────────────────────────────────────────────────────
   *  toasts
   * ───────────────────────────────────────────────────────────────── */

  function toast(msg, type = "info") {
    let cleanMsg = String(msg || "");
    let cleanType = type;
    const lower = cleanMsg.toLowerCase();
    if (lower.includes("429") || lower.includes("too many requests") || lower.includes("rate limit")) {
      cleanMsg = "AnimePahe rate limit reached. Backing off & retrying automatically...";
      cleanType = "warn";
    }
    const el = document.createElement("div");
    el.className = `toast ${cleanType === "error" ? "error" : cleanType === "warn" ? "warn" : cleanType === "ok" ? "success" : ""}`;
    el.textContent = cleanMsg;
    $("toasts").appendChild(el);
    setTimeout(() => { el.style.animation = "slideIn .22s ease reverse"; setTimeout(() => el.remove(), 220); }, 3500);
  }

  /* ─────────────────────────────────────────────────────────────────
   *  render: catalog / search
   * ───────────────────────────────────────────────────────────────── */

  function filteredCatalog() {
    if (state.searchMode !== "local") return state.remoteCatalog;
    const term = $("searchInput").value.trim().toLowerCase();
    if (!term) return state.localCatalog;
    return state.localCatalog.filter(a =>
      a.title.toLowerCase().includes(term) || a.slug.toLowerCase().includes(term));
  }


  function renderCatalog(resetLimit = true) {
    if (state.searchMode === "recent") {
      renderRecentReleases(resetLimit);
      return;
    }
    const list = filteredCatalog();
    const box = $("resultsList");
    if (!list.length) {
      if (state.catalogObserver) {
        state.catalogObserver.disconnect();
        state.catalogObserver = null;
      }
      const remote = state.searchMode === "remote";
      const hasQuery = Boolean($("searchInput").value.trim());
      box.innerHTML = `<div class="empty"><p class="empty-title">${
        remote
          ? (hasQuery ? "No results" : "Search animepahe.pw")
          : "No matches in local catalog"
      }</p><p class="empty-text">${
        remote
          ? (hasQuery ? "Try a different search term." : "Type an anime title in the search box above and press Search.")
          : "The local list holds 6,600+ cached slugs; try another search or check recent releases."
      }</p></div>`;
      updateCatalogMeta(0, 0);
      return;
    }

    if (resetLimit) {
      state.catalogLimit = CATALOG_CHUNK_SIZE;
    }

    const total = list.length;
    const shownCount = Math.min(state.catalogLimit, total);
    updateCatalogMeta(shownCount, total);

    const shown = list.slice(0, shownCount);
    const isLocal = state.searchMode === "local";

    const cardsHtml = shown.map(a => renderCatalogCardHtml(a, isLocal)).join("");
    const hasMore = shownCount < total;
    const sentinelHtml = hasMore ? `<div id="catalogSentinel" class="catalog-sentinel" style="padding: 16px; text-align: center; color: var(--text-faint); font-size: 12px; display: flex; align-items: center; justify-content: center; gap: 8px;"><span class="spinner" style="width: 14px; height: 14px;"></span> Loading more (${shownCount} of ${total})...</div>` : "";

    box.innerHTML = cardsHtml + sentinelHtml;
    setupCatalogObserver(list, isLocal);
  }

  function renderCatalogCardHtml(a, isLocal) {
    const isSelected = a.slug === state.selectedSlug;
    if (isLocal) {
      return `
        <div class="result local-result ${isSelected ? "is-selected" : ""}" data-slug="${escapeHtml(a.slug)}">
          <div class="result-main">
            <div class="result-title">${escapeHtml(a.title)}</div>
            <div class="result-meta">
              <span class="slug">${escapeHtml(a.slug)}</span>
            </div>
          </div>
          <div class="result-actions">
            <button class="btn btn-ghost btn-sm select-btn" title="Select this anime">Select</button>
          </div>
        </div>
      `;
    }

    const poster = a.poster || a.cover || "";
    const thumbUrl = poster ? `/api/thumb?url=${encodeURIComponent(poster)}&token=${encodeURIComponent(token())}` : "";

    return `
      <div class="result ${isSelected ? "is-selected" : ""}" data-slug="${escapeHtml(a.slug)}">
        ${poster ? `
          <div class="recent-thumb-wrap">
            <img class="recent-thumb" src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(a.title)}" width="88" height="52" loading="lazy" decoding="async" onerror="this.parentElement.style.display='none'" />
          </div>
        ` : ""}
        <div class="result-main">
          <div class="result-title">${escapeHtml(a.title)}</div>
          <div class="result-meta">
            <span class="slug">${escapeHtml(a.slug)}</span>
          </div>
        </div>
        <div class="result-actions">
          <button class="btn btn-ghost btn-sm select-btn" title="Select this anime">Select</button>
        </div>
      </div>
    `;
  }

  function setupCatalogObserver(list, isLocal) {
    if (state.catalogObserver) {
      state.catalogObserver.disconnect();
      state.catalogObserver = null;
    }
    const sentinel = $("catalogSentinel");
    if (!sentinel) return;

    state.catalogObserver = new IntersectionObserver((entries) => {
      if (entries[0] && entries[0].isIntersecting) {
        appendMoreCatalog(list, isLocal);
      }
    }, { rootMargin: "300px" });
    state.catalogObserver.observe(sentinel);
  }

  function appendMoreCatalog(list, isLocal) {
    const total = list.length;
    if (state.catalogLimit >= total) return;

    const start = state.catalogLimit;
    state.catalogLimit = Math.min(state.catalogLimit + CATALOG_CHUNK_SIZE, total);
    updateCatalogMeta(state.catalogLimit, total);

    const nextBatch = list.slice(start, state.catalogLimit);
    const box = $("resultsList");
    const sentinel = $("catalogSentinel");

    const fragment = document.createDocumentFragment();
    const temp = document.createElement("div");
    temp.innerHTML = nextBatch.map(a => renderCatalogCardHtml(a, isLocal)).join("");
    while (temp.firstChild) {
      fragment.appendChild(temp.firstChild);
    }

    if (sentinel) {
      box.insertBefore(fragment, sentinel);
      if (state.catalogLimit >= total) {
        sentinel.remove();
        if (state.catalogObserver) {
          state.catalogObserver.disconnect();
          state.catalogObserver = null;
        }
      } else {
        sentinel.innerHTML = `<span class="spinner" style="width: 14px; height: 14px;"></span> Loading more (${state.catalogLimit} of ${total})...`;
      }
    } else {
      box.appendChild(fragment);
    }
  }

  function updateCatalogMeta(shown, total) {
    if (state.searchMode === "recent") {
      const totalStr = state.recentTotal ? ` of ${state.recentTotal.toLocaleString()}` : "";
      $("catalogMeta").textContent = `${shown} recent release${shown !== 1 ? "s" : ""}${totalStr ? ` (${totalStr.trim()} total)` : ""} from AnimePahe`;
    } else if (state.searchMode === "remote") {
      const hasQuery = Boolean($("searchInput").value.trim());
      $("catalogMeta").textContent = total
        ? `${total} result(s) from animepahe.pw`
        : "No results from animepahe.pw";
    } else {
      $("catalogMeta").textContent = total
        ? `${total} cached slug(s) shown`
        : "No cached slugs match";
    }
  }

  function setCatalogMode(mode, forceReload = false) {
    if (state.catalogObserver) {
      state.catalogObserver.disconnect();
      state.catalogObserver = null;
    }
    const isModeChange = state.searchMode !== mode;
    state.searchMode = mode;
    state.catalogLimit = CATALOG_CHUNK_SIZE;
    state.recentLimit = RECENT_CHUNK_SIZE;
    $$("#resultModes .seg").forEach(b => b.classList.toggle("is-active", b.dataset.mode === mode));
    const pager = $("recentPager");
    if (pager) {
      pager.classList.add("hidden");
    }
    if (mode === "recent") {
      if (!state.recentItems.length || forceReload) {
        loadRecentReleases(1, false);
      } else {
        renderRecentReleases(true);
      }
    } else {
      renderCatalog(true);
    }
  }

  function timeAgo(dateStr) {
    if (!dateStr) return "";
    try {
      const d = new Date(dateStr.replace(" ", "T") + "Z");
      const diff = Math.floor((Date.now() - d.getTime()) / 1000);
      if (isNaN(diff) || diff < 0) return dateStr;
      if (diff < 60) return "Just now";
      if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
      if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
      return `${Math.floor(diff / 86400)}d ago`;
    } catch (_) {
      return dateStr;
    }
  }

  function recentItemKey(item) {
    const slug = item?.anime_session || item?.animeSession || "";
    const epSess = item?.session || "";
    const ep = item?.episode !== undefined && item?.episode !== null ? String(item.episode) : "";
    return `${slug}:${epSess || ep}`;
  }

  function recentEpisodeNorm(ep) {
    const s = String(ep ?? "").trim();
    if (!s) return "";
    const trimmed = s.replace(/^0+/, "");
    return trimmed || "0";
  }

  function mergeRecentItemsList(existing, incoming) {
    const out = [...existing];
    for (const raw of incoming) {
      const item = { ...raw };
      const cached = state.recentMetaCache[recentItemKey(item)];
      if (cached) {
        Object.assign(item, cached, { meta_resolved: true });
      }
      const slug = item.anime_session || item.animeSession || "";
      const epNorm = recentEpisodeNorm(item.episode);
      const matchIdx = out.findIndex(e =>
        (e.anime_session || e.animeSession || "") === slug &&
        recentEpisodeNorm(e.episode) === epNorm
      );
      if (matchIdx >= 0) {
        const prev = out[matchIdx];
        prev.has_sub = Boolean(prev.has_sub || item.has_sub);
        prev.has_dub = Boolean(prev.has_dub || item.has_dub);
        if (!prev.snapshot && item.snapshot) prev.snapshot = item.snapshot;
        if (!prev.duration && item.duration) prev.duration = item.duration;
        if (!prev.session && item.session) prev.session = item.session;
        if (!prev.filesize && item.filesize) prev.filesize = item.filesize;
        if (item.filesizes && Object.keys(item.filesizes).length) {
          prev.filesizes = { ...(item.filesizes || {}), ...(prev.filesizes || {}) };
        }
        if ((!prev.resolutions || !prev.resolutions.length) && item.resolutions?.length) {
          prev.resolutions = item.resolutions;
        }
        prev.meta_resolved = Boolean(prev.meta_resolved || item.meta_resolved);
      } else {
        out.push(item);
      }
    }
    return out;
  }

  function formatRecentSize(item) {
    const sizes = item?.filesizes || {};
    const pref = ($("optResolution")?.value || state.config?.default_resolution || "").trim();
    if (pref && sizes[pref]) {
      return `${sizes[pref]} (${pref}p)`;
    }
    const resolutions = Array.isArray(item?.resolutions) && item.resolutions.length
      ? item.resolutions
      : Object.keys(sizes).sort((a, b) => (parseInt(b, 10) || 0) - (parseInt(a, 10) || 0));
    for (const r of resolutions) {
      if (sizes[r]) return `${sizes[r]} (${r}p)`;
    }
    return item?.filesize || "";
  }

  function buildRecentMetaHtml(item) {
    const epNum = (item.episode !== undefined && item.episode !== null) ? String(item.episode) : "";
    const titleLower = (item.anime_title || item.animeTitle || "").toLowerCase();
    const rawAudio = (item.audio || "").toLowerCase();
    const dubHint = rawAudio === "dub" || rawAudio === "eng" || titleLower.includes("(dub)") || titleLower.includes("[dub]") || titleLower.includes(" dub");
    const hasDub = typeof item.has_dub === "boolean" ? item.has_dub : dubHint;
    const hasSub = typeof item.has_sub === "boolean" ? (item.has_sub || (!item.meta_resolved && !hasDub)) : true;
    const sizeStr = formatRecentSize(item);
    const key = recentItemKey(item);
    const isResolving = Boolean(item.session && !item.meta_resolved && state.recentMetaInFlight[key]);
    const timeStr = timeAgo(item.created_at || item.createdAt);
    const duration = item.duration || "";

    return `
      <span class="badge recent-badge-ep">EP ${escapeHtml(epNum)}</span>
      ${hasSub ? `<span class="badge recent-badge-sub">SUB</span>` : ""}
      ${hasDub ? `<span class="badge recent-badge-dub">DUB</span>` : ""}
      ${sizeStr
        ? `<span class="badge recent-badge-size" title="Download file size">📦 ${escapeHtml(sizeStr)}</span>`
        : (isResolving ? `<span class="badge recent-badge-size is-loading" title="Checking file size…">📦 …</span>` : "")}
      ${duration ? `<span>${escapeHtml(duration)}</span>` : ""}
      ${timeStr ? `<span class="recent-time">🕒 ${escapeHtml(timeStr)}</span>` : ""}
    `;
  }

  function patchRecentCardMetaDOM(item) {
    const slug = item.anime_session || item.animeSession || "";
    const epNum = (item.episode !== undefined && item.episode !== null) ? String(item.episode) : "";
    const epSess = item.session || "";
    const box = $("resultsList");
    if (!box) return;
    const cards = $$(".result.recent", box);
    for (const card of cards) {
      const matchSlug = card.dataset.session === slug;
      const matchEp = epSess
        ? (card.dataset.epSession === epSess || recentEpisodeNorm(card.dataset.ep) === recentEpisodeNorm(epNum))
        : (recentEpisodeNorm(card.dataset.ep) === recentEpisodeNorm(epNum));
      if (matchSlug && matchEp) {
        const metaEl = card.querySelector(".result-meta");
        if (metaEl) metaEl.innerHTML = buildRecentMetaHtml(item);
      }
    }
  }

  async function enrichRecentCards(items) {
    const candidates = [];
    for (const item of items || []) {
      const slug = item.anime_session || item.animeSession || "";
      const epSess = item.session || "";
      if (!slug || !epSess) continue;
      const key = recentItemKey(item);
      if (state.recentMetaCache[key]) {
        Object.assign(item, state.recentMetaCache[key], { meta_resolved: true });
        patchRecentCardMetaDOM(item);
        continue;
      }
      if (item.meta_resolved || state.recentMetaInFlight[key]) continue;
      state.recentMetaInFlight[key] = true;
      patchRecentCardMetaDOM(item);
      candidates.push(item);
    }

    const CHUNK = 6;
    for (let i = 0; i < candidates.length; i += CHUNK) {
      if (state.searchMode !== "recent" || state.activeTab !== "browse") {
        for (let j = i; j < candidates.length; j++) {
          delete state.recentMetaInFlight[recentItemKey(candidates[j])];
        }
        return;
      }
      const batch = candidates.slice(i, i + CHUNK);
      try {
        const res = await api.post("/api/latest/meta", {
          items: batch.map(it => ({
            slug: it.anime_session || it.animeSession || "",
            session: it.session || "",
            episode: it.episode !== undefined && it.episode !== null ? String(it.episode) : "",
          })),
        });
        const resolved = Array.isArray(res?.items) ? res.items : [];
        for (const meta of resolved) {
          const mKey = `${meta.slug}:${meta.session || meta.episode}`;
          const patch = {
            has_sub: Boolean(meta.has_sub),
            has_dub: Boolean(meta.has_dub),
            audios: meta.audios || [],
            resolutions: meta.resolutions || [],
            filesizes: meta.filesizes || {},
            filesize: meta.filesize || null,
            meta_resolved: true,
          };
          state.recentMetaCache[mKey] = patch;
          for (const it of state.recentItems) {
            if (recentItemKey(it) === mKey) {
              Object.assign(it, patch);
              patchRecentCardMetaDOM(it);
            }
          }
        }
      } catch (_) {
        // Leave fallback badges intact if enrichment fails
      } finally {
        for (const it of batch) {
          const k = recentItemKey(it);
          delete state.recentMetaInFlight[k];
          it.meta_resolved = true;
          patchRecentCardMetaDOM(it);
        }
      }
    }
  }

  async function loadRecentReleases(page = 1, append = false) {
    if (state.recentLoading) return;
    state.recentLoading = true;
    const box = $("resultsList");
    if (!append) {
      box.innerHTML = `<div class="ep-loading"><span class="spinner"></span> Loading recent releases from AnimePahe...</div>`;
      $("catalogMeta").textContent = "Fetching latest releases...";
    }
    updateRecentPager();
    try {
      const res = await api.get(`/api/latest?page=${page}&all=0`);
      const list = res.items || res.data || [];
      const prevCount = state.recentItems.length;
      if (append) {
        state.recentItems = mergeRecentItemsList(state.recentItems || [], list);
      } else {
        state.recentItems = mergeRecentItemsList([], list);
      }
      state.recentPage = page;
      state.recentLastPage = res.lastPage || res.last_page || 1;
      state.recentTotal = res.total ?? state.recentItems.length;
      state.recentLoading = false;
      markConnectionHealthy();
      if (state.searchMode === "recent") {
        if (!append) {
          renderRecentReleases(true);
        } else {
          const addedCount = state.recentItems.length - prevCount;
          if (addedCount > 0) {
            appendMoreRecent(state.recentItems);
          } else {
            const sentinel = $("recentSentinel");
            if (sentinel) {
              if (state.recentPage < state.recentLastPage) {
                sentinel.innerHTML = `<span class="spinner" style="width: 14px; height: 14px;"></span> Loading more releases...`;
              } else {
                sentinel.remove();
              }
            }
          }
        }
      }
    } catch (e) {
      state.recentLoading = false;
      if (state.searchMode === "recent") {
        if (!append) {
          box.innerHTML = `<div class="empty"><p class="empty-title">Failed to load recent releases</p><p class="empty-text">${escapeHtml(e.message || "Network or Cloudflare error")}</p></div>`;
          $("catalogMeta").textContent = "Failed to load latest releases";
          updateRecentPager();
        }
      }
      toast("Recent releases failed: " + e.message, "error");
      noteApiError(e.message);
    }
  }

  function renderRecentReleases(resetLimit = true) {
    const box = $("resultsList");
    const items = state.recentItems || [];
    if (!items.length) {
      if (state.catalogObserver) {
        state.catalogObserver.disconnect();
        state.catalogObserver = null;
      }
      box.innerHTML = `<div class="empty"><p class="empty-title">No recent releases found.</p><p class="empty-text">Check your internet connection or Cloudflare clearance.</p></div>`;
      $("catalogMeta").textContent = "No recent releases found.";
      updateRecentPager();
      return;
    }

    if (resetLimit) {
      state.recentLimit = RECENT_CHUNK_SIZE;
    }

    const total = items.length;
    const shownCount = Math.min(state.recentLimit || RECENT_CHUNK_SIZE, total);
    const shown = items.slice(0, shownCount);

    const cardsHtml = shown.map(item => renderRecentCardHtml(item)).join("");
    const hasMore = shownCount < total || (state.recentPage < state.recentLastPage);
    const sentinelHtml = hasMore ? `<div id="recentSentinel" class="recent-sentinel" style="padding: 16px; text-align: center; color: var(--text-faint); font-size: 12px; display: flex; align-items: center; justify-content: center; gap: 8px;"><span class="spinner" style="width: 14px; height: 14px;"></span> Loading more releases (${shownCount} of ${state.recentTotal || total})...</div>` : "";

    box.innerHTML = cardsHtml + sentinelHtml;

    const totalStr = state.recentTotal ? ` of ${state.recentTotal.toLocaleString()}` : "";
    $("catalogMeta").textContent = `${shownCount}${totalStr} latest releases from AnimePahe`;
    updateRecentPager();

    setupRecentObserver(items);
    enrichRecentCards(shown);
  }

  function renderRecentCardHtml(item) {
    const title = item.anime_title || item.animeTitle || "";
    const session = item.anime_session || item.animeSession || "";
    const epSess = item.session || "";
    const epNum = (item.episode !== undefined && item.episode !== null) ? String(item.episode) : "";
    const isSelected = session === state.selectedSlug;
    const snapshot = item.snapshot || "";
    const thumbUrl = snapshot ? `/api/thumb?url=${encodeURIComponent(snapshot)}&token=${encodeURIComponent(token())}` : "";
    const titleLower = title.toLowerCase();
    const rawAudio = (item.audio || "").toLowerCase();
    const dubHint = rawAudio === "dub" || rawAudio === "eng" || titleLower.includes("(dub)") || titleLower.includes("[dub]") || titleLower.includes(" dub");
    const hasDub = typeof item.has_dub === "boolean" ? item.has_dub : dubHint;
    const itemAudio = hasDub ? "dub" : (rawAudio === "sub" || rawAudio === "jpn" ? "sub" : "");

    return `
      <div class="result recent ${isSelected ? "is-selected" : ""}" data-session="${escapeHtml(session)}" data-ep-session="${escapeHtml(epSess)}" data-title="${escapeHtml(title)}" data-ep="${escapeHtml(epNum)}" data-audio="${escapeHtml(itemAudio)}">
        ${snapshot ? `
          <div class="recent-thumb-wrap">
            <img class="recent-thumb" src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(title)}" width="88" height="52" loading="lazy" decoding="async" onerror="this.parentElement.style.display='none'" />
          </div>
        ` : ""}
        <div class="result-main">
          <div class="result-title">${escapeHtml(title)}</div>
          <div class="result-meta">
            ${buildRecentMetaHtml(item)}
          </div>
        </div>
        <div class="result-actions">
          <button class="btn btn-ghost btn-sm select-btn" title="Open Episode ${escapeHtml(epNum)}">Open</button>
        </div>
      </div>
    `;
  }

  function setupRecentObserver(items) {
    if (state.catalogObserver) {
      state.catalogObserver.disconnect();
      state.catalogObserver = null;
    }
    const sentinel = $("recentSentinel");
    if (!sentinel) return;

    state.catalogObserver = new IntersectionObserver((entries) => {
      if (entries[0] && entries[0].isIntersecting) {
        appendMoreRecent(state.recentItems || items);
      }
    }, { rootMargin: "300px" });
    state.catalogObserver.observe(sentinel);
  }

  function appendMoreRecent(items) {
    const total = items.length;
    if (state.recentLimit >= total) {
      if (state.recentPage < state.recentLastPage && !state.recentLoading) {
        loadRecentReleases(state.recentPage + 1, true);
      }
      return;
    }

    const start = state.recentLimit;
    state.recentLimit = Math.min(state.recentLimit + RECENT_CHUNK_SIZE, total);

    const totalStr = state.recentTotal ? ` of ${state.recentTotal.toLocaleString()}` : "";
    $("catalogMeta").textContent = `${state.recentLimit}${totalStr} latest releases from AnimePahe`;

    const nextBatch = items.slice(start, state.recentLimit);
    const box = $("resultsList");
    const sentinel = $("recentSentinel");

    const fragment = document.createDocumentFragment();
    const temp = document.createElement("div");
    temp.innerHTML = nextBatch.map(item => renderRecentCardHtml(item)).join("");
    while (temp.firstChild) {
      fragment.appendChild(temp.firstChild);
    }

    if (sentinel) {
      box.insertBefore(fragment, sentinel);
      if (state.recentLimit >= total && state.recentPage >= state.recentLastPage) {
        sentinel.remove();
        if (state.catalogObserver) {
          state.catalogObserver.disconnect();
          state.catalogObserver = null;
        }
      } else {
        sentinel.innerHTML = `<span class="spinner" style="width: 14px; height: 14px;"></span> Loading more releases (${state.recentLimit} of ${state.recentTotal || total})...`;
      }
    } else {
      box.appendChild(fragment);
    }
    enrichRecentCards(nextBatch);
  }

  function updateRecentPager() {
    const pager = $("recentPager");
    if (!pager) return;
    pager.classList.add("hidden");
  }

  function selectRecentEpisode(slug, title, episodeNum, audio = null) {
    if (!slug) return;
    state.pendingSelectEpisode = String(episodeNum);
    $$(".result").forEach(el => el.classList.toggle("is-selected", el.dataset.session === slug || el.dataset.slug === slug));
    showTab("episodes");
    const titleLower = (title || "").toLowerCase();
    const isDub = audio === "dub" || audio === "eng" || titleLower.includes("(dub)") || titleLower.includes("[dub]") || titleLower.includes(" dub");
    const prefAudio = isDub ? "dub" : (audio === "sub" || audio === "jpn" ? "sub" : null);
    loadEpisodes(slug, 1, prefAudio, title || slug);
  }

  async function doSearch() {
    const q = $("searchInput").value.trim();
    if (!q) { setCatalogMode("local"); return; }
    setCatalogMode("remote");
    setBusy($("searchBtn"), true);
    try {
      const { items } = await api.get(`/api/search?q=${encodeURIComponent(q)}`);
      state.remoteCatalog = items;
      renderCatalog();
      markConnectionHealthy();
    } catch (e) {
      toast("Search failed: " + e.message, "error");
      noteApiError(e.message);
    }
    finally { setBusy($("searchBtn"), false); }
  }

  async function refreshCatalog() {
    if (state.searchMode === "recent") {
      setBusy($("refreshCatalog"), true);
      try {
        await loadRecentReleases(1, false);
        toast("Recent releases refreshed", "ok");
      } catch (e) {
        toast("Refresh failed: " + e.message, "error");
        noteApiError(e.message);
      } finally {
        setBusy($("refreshCatalog"), false);
      }
      return;
    }
    if (state.searchMode === "remote") {
      const q = $("searchInput").value.trim();
      if (q) {
        await doSearch();
      } else {
        setCatalogMode("local");
      }
      return;
    }
    setBusy($("refreshCatalog"), true);
    try {
      const { items } = await api.get("/api/catalog?refresh=1");
      state.localCatalog = items;
      setCatalogMode("local");
      toast("Catalog refreshed (" + items.length + " entries)", "ok");
    } catch (e) {
      toast("Refresh failed: " + e.message, "error");
      noteApiError(e.message);
    }
    finally { setBusy($("refreshCatalog"), false); }
  }

  function selectAnime(slug) {
    const entry = [...state.localCatalog, ...state.remoteCatalog].find(a => a.slug === slug);
    if (!entry) return;
    state.selectedTitle = entry.title;
    $$(".result").forEach(el => el.classList.toggle("is-selected", el.dataset.slug === slug));
    showTab("episodes");
    const titleLower = (entry.title || "").toLowerCase();
    const isDub = titleLower.includes("(dub)") || titleLower.includes("[dub]") || titleLower.includes(" dub");
    loadEpisodes(slug, 1, isDub ? "dub" : null);
  }

  /* ─────────────────────────────────────────────────────────────────
   *  render: episodes
   * ───────────────────────────────────────────────────────────────── */

  async function loadEpisodes(slug, page = 1, audio = null, overrideTitle = null, forceRefresh = false) {
    if (!slug) return;
    const reqSeq = ++state.epRequestSeq;
    const animeChanged = state.selectedSlug !== slug;
    state.selectedSlug = slug;
    if (overrideTitle) state.selectedTitle = overrideTitle;
    state.epPage = page;
    if (audio !== null) {
      state.audioFilter = audio;
    }
    state.episodes = [];
    state.epLoading = true;
    state.epLastPage = 1;
    if (animeChanged) {
      // Episode numbers are only meaningful inside one anime. Keeping the
      // previous selection could silently download episodes of the new show.
      state.epNotFound = false;
      state.episodesSelected = [];
      state.allKnownEpisodes = {};
      state.epFilter = "";
      state.epGridLimit = 120;
      $("epFilter").value = "";
      if (audio === null) {
        state.audioFilter = "";
      }
      state.availableAudios = [];
      state.episodeSizes = {};
      state.options = emptyOptions();
      fillOptionSelects();
    }
    syncAudioControlUI();
    renderEpGrid();
    updatePagination();
    updateCommandPreview();
    setBusy($("reloadEpisodes"), true);
    try {
      const titleParam = state.selectedTitle ? `&title=${encodeURIComponent(state.selectedTitle)}` : "";
      const audioParam = state.audioFilter ? `&audio=${encodeURIComponent(state.audioFilter)}` : "";
      const refreshParam = forceRefresh ? "&refresh=1" : "";
      const res = await api.get(`/api/episodes?slug=${encodeURIComponent(slug)}&all=1&page=${page}${titleParam}${audioParam}${refreshParam}`);
      if (reqSeq !== state.epRequestSeq) return;
      if (res.slug && res.slug !== slug) {
        const oldSlug = slug;
        state.selectedSlug = res.slug;
        slug = res.slug;
        for (const list of [state.localCatalog, state.remoteCatalog]) {
          const item = list.find(a => a.slug === oldSlug);
          if (item) item.slug = res.slug;
        }
      }
      if (state.selectedSlug !== slug || state.epPage !== page) return;
      state.epLoading = false;
      state.epNotFound = !!res.notFound;
      state.episodes = res.items || [];
      state.epLastPage = res.lastPage ?? 1;
      state.epPage = res.page ?? page;
      state.epTotal = res.total ?? state.episodes.length;
      state.epTotalAll = res.totalAll ?? state.epTotal;
      state.availableAudios = res.availableAudios || [];

      (res.items || []).forEach(e => {
        state.allKnownEpisodes[epId(e.episode)] = e;
      });

      const displayList = getDisplayEpisodes();
      let probeTarget = null;
      if (state.pendingSelectEpisode) {
        const targetEp = state.pendingSelectEpisode;
        const targetNorm = recentEpisodeNorm(targetEp);
        const matched = displayList.find(e =>
          epId(e.episode) === targetEp || recentEpisodeNorm(epId(e.episode)) === targetNorm
        );
        if (matched) {
          state.episodesSelected = [epId(matched.episode)];
          probeTarget = matched.episode;
        }
        state.pendingSelectEpisode = null;
      } else {
        // Prune any selected episodes not present in the filtered set
        const validEpIds = new Set(displayList.map(e => epId(e.episode)));
        state.episodesSelected = state.episodesSelected.filter(id => validEpIds.has(id));
      }

      syncAudioControlUI();
      renderEpGrid();
      updatePagination();
      if (!res.notFound && state.episodes.length) {
        if (probeTarget !== null && probeTarget !== undefined) {
          probeOptions(probeTarget);
        } else {
          probeFirstEpisode();
        }
      }
      if (res.stale) {
        // The site refused the live request; this list came from the disk cache or not found.
        if (res.warning && !res.notFound) {
          toast(res.warning, "warn");
          noteApiError(res.warning);
        }
      } else {
        if (res.warning && !res.notFound) {
          toast(res.warning, "warn");
        }
        markConnectionHealthy();
      }
    } catch (e) {
      if (reqSeq !== state.epRequestSeq) return;
      state.epLoading = false;
      const is404 = String(e.message || "").includes("404") || String(e.message || "").toLowerCase().includes("not found");
      if (is404) {
        state.epNotFound = true;
        state.episodes = [];
        renderEpGrid();
        updatePagination();
      } else {
        renderEpGrid();
        toast("Failed to load episodes: " + e.message, "error");
        noteApiError(e.message);
      }
    }
    finally {
      if (reqSeq === state.epRequestSeq) {
        state.epLoading = false;
        setBusy($("reloadEpisodes"), false);
      }
    }
  }

  function syncAudioControlUI() {
    const norm = (state.audioFilter || "").toLowerCase();
    const segs = $$("#epAudioSegmented .seg");
    segs.forEach(b => {
      const bAud = (b.dataset.audio || "").toLowerCase();
      const isActive = (norm === "" && bAud === "")
        || ((norm === "dub" || norm === "eng") && bAud === "dub")
        || ((norm === "sub" || norm === "jpn") && bAud === "sub");
      b.classList.toggle("is-active", isActive);
    });

    const optAudio = $("optAudio");
    if (optAudio) {
      if (norm === "dub" || norm === "eng") {
        optAudio.value = "eng";
      } else if (norm === "sub" || norm === "jpn") {
        optAudio.value = "jpn";
      } else {
        optAudio.value = "";
      }
    }

    const btnDub = $("btnAudioDub");
    if (btnDub) {
      if (state.availableAudios.length && !state.availableAudios.includes("eng")) {
        btnDub.title = "No English Dub episodes released for this anime yet";
      } else {
        btnDub.title = "Filter to English Dub episodes";
      }
    }
  }

  function updatePagination() {
    const pager = $("epPager");
    if (!pager) return;
    pager.classList.add("hidden"); // Always hide - we load all episodes at once
  }

  function getDisplayEpisodes() {
    const list = state.episodes || [];
    const norm = (state.audioFilter || "").toLowerCase();
    if (norm === "dub" || norm === "eng") {
      return list.filter(e => {
        const a = (e.audio || "").toLowerCase();
        return a === "eng" || a === "dub";
      });
    }
    return list;
  }

  function formatEpDur(dur) {
    if (!dur) return "";
    const parts = String(dur).trim().split(":");
    if (parts.length === 3) {
      const mins = parseInt(parts[1], 10);
      return mins ? `${mins}m` : "";
    }
    return "";
  }

  function renderEpCardHtml(e, norm, selectedSet) {
    const id = epId(e.episode);
    const checked = selectedSet.has(id);
    const isEng = (e.audio || "").toLowerCase() === "eng" || (e.audio || "").toLowerCase() === "dub";
    let audioTag;
    if (norm === "dub" || norm === "eng") {
      audioTag = "DUB";
    } else if (norm === "sub" || norm === "jpn") {
      audioTag = isEng ? "SUB (DUB)" : "SUB";
    } else {
      audioTag = isEng ? "DUB" : (e.audio === "jpn" ? "SUB" : (e.audio || "—").toUpperCase());
    }
    const dur = formatEpDur(e.duration);
    const sizeTag = getEpisodeSizeBadge(e);
    const isDubTag = audioTag.includes("DUB");
    return `
      <div class="ep ${checked ? "is-checked" : ""}" data-ep="${escapeHtml(id)}" data-ep-session="${escapeHtml(e.session || "")}" title="Episode ${escapeHtml(id)}${dur ? ` · ${dur}` : ""}${sizeTag ? ` · ${sizeTag}` : ""}">
        <input type="checkbox" ${checked ? "checked" : ""} style="pointer-events: none;" />
        <span class="ep-num">E${escapeHtml(id)}</span>
        <div class="ep-info">
          <div class="ep-tags">
            <span class="ep-audio-tag ${isDubTag ? "is-dub" : "is-sub"}">${escapeHtml(audioTag)}</span>
            ${sizeTag ? `<span class="ep-size-tag">${escapeHtml(sizeTag)}</span>` : ""}
          </div>
          ${dur ? `<span class="ep-dur">${dur}</span>` : ""}
        </div>
      </div>`;
  }

  function appendMoreEpGrid(filtered) {
    const box = $("epGrid");
    const sentinel = $("epGridSentinel");
    if (!box || !sentinel) return;
    const prev = state.epGridLimit;
    const next = Math.min(filtered.length, prev + 120);
    if (next <= prev) return;
    state.epGridLimit = next;
    const norm = (state.audioFilter || "").toLowerCase();
    const selectedSet = new Set(state.episodesSelected);
    const html = filtered.slice(prev, next).map(e => renderEpCardHtml(e, norm, selectedSet)).join("");
    sentinel.insertAdjacentHTML("beforebegin", html);
    if (next >= filtered.length) {
      if (state.epGridObserver) {
        state.epGridObserver.disconnect();
        state.epGridObserver = null;
      }
      sentinel.remove();
    } else {
      sentinel.textContent = `Showing ${next} of ${filtered.length} episodes — scroll or tap for more`;
    }
  }

  function renderEpGrid() {
    const box = $("epGrid");
    if (state.epGridObserver) {
      state.epGridObserver.disconnect();
      state.epGridObserver = null;
    }
    if (state.epLoading) {
      box.innerHTML = `<div class="ep-loading"><span class="spinner"></span> Loading episodes from AnimePahe...</div>`;
      updateEpSelectionUI();
      return;
    }
    const displayList = getDisplayEpisodes();
    const filterQ = state.epFilter.toLowerCase();
    const filtered = filterQ
      ? displayList.filter(e => {
          const hay = ("E" + epId(e.episode) + " " + epId(e.episode) + " " + (e.audio || "") + " " + (e.created_at || "")).toLowerCase();
          return hay.includes(filterQ);
        })
      : displayList;
    if (!filtered.length) {
      let title = "No episodes match";
      let text = "Try adjusting your search filter.";
      if (state.epNotFound) {
        title = "No episodes found";
        text = "This title appears to have no releases or was removed on AnimePahe.";
      } else if (state.audioFilter === "dub" || state.audioFilter === "eng") {
        title = "No Dub episodes available";
        text = "English Dub episodes have not been released yet for this anime. Try switching to Sub or All.";
      } else if (state.audioFilter === "sub" || state.audioFilter === "jpn") {
        title = "No Sub episodes available";
        text = "No Japanese Sub episodes are available. Try switching to All.";
      }
      box.innerHTML = `<div class="empty"><p class="empty-title">${escapeHtml(title)}</p><p class="empty-text">${escapeHtml(text)}</p></div>`;
      updateEpSelectionUI();
      return;
    }

    const norm = (state.audioFilter || "").toLowerCase();
    const selectedSet = new Set(state.episodesSelected);
    const limit = Math.max(120, state.epGridLimit || 120);
    const visible = filtered.slice(0, limit);
    const cardsHtml = visible.map(e => renderEpCardHtml(e, norm, selectedSet)).join("");
    const hasMore = filtered.length > visible.length;
    box.innerHTML = cardsHtml + (hasMore
      ? `<div id="epGridSentinel" class="catalog-more" style="grid-column: 1 / -1; cursor: pointer;">Showing ${visible.length} of ${filtered.length} episodes — scroll or tap for more</div>`
      : "");
    if (hasMore) {
      const sentinel = $("epGridSentinel");
      if (sentinel) {
        sentinel.onclick = () => appendMoreEpGrid(filtered);
        if ("IntersectionObserver" in window) {
          state.epGridObserver = new IntersectionObserver((entries) => {
            if (entries.some(e => e.isIntersecting)) appendMoreEpGrid(filtered);
          }, { root: box.scrollHeight > box.clientHeight ? box : null, rootMargin: "240px" });
          state.epGridObserver.observe(sentinel);
        }
      }
    }
    updateEpSelectionUI();
  }

  function parseDurSecs(dur) {
    if (!dur) return 0;
    const parts = String(dur).trim().split(":");
    if (parts.length === 3) {
      return (parseInt(parts[0], 10) || 0) * 3600 + (parseInt(parts[1], 10) || 0) * 60 + (parseInt(parts[2], 10) || 0);
    }
    return 0;
  }

  function parseSizeToBytes(str) {
    if (!str) return 0;
    const m = String(str).match(/([\d\.]+)\s*(MB|GB|KB)/i);
    if (!m) return 0;
    const val = parseFloat(m[1]);
    const unit = m[2].toUpperCase();
    if (unit === "GB") return Math.round(val * 1024 * 1024 * 1024);
    if (unit === "MB") return Math.round(val * 1024 * 1024);
    if (unit === "KB") return Math.round(val * 1024);
    return 0;
  }

  function formatBytes(bytes) {
    if (!bytes || isNaN(bytes)) return "";
    const mb = bytes / (1024 * 1024);
    if (mb >= 1000) {
      return `${(mb / 1024).toFixed(1)} GB`;
    }
    return `${Math.round(mb)} MB`;
  }

  const RES_WEIGHTS = {
    "1080": 1.0,
    "720": 0.58,
    "480": 0.32,
    "360": 0.20,
  };

  function estimateSizeForResolution(baseBytes, baseRes, targetRes) {
    if (!baseBytes) return 0;
    if (!baseRes || !targetRes || baseRes === targetRes) return baseBytes;
    const wFrom = RES_WEIGHTS[baseRes] || (parseInt(baseRes, 10) / 1080) || 0.58;
    const wTo = RES_WEIGHTS[targetRes] || (parseInt(targetRes, 10) / 1080) || 0.58;
    if (!wFrom || !wTo) return baseBytes;
    return Math.round(baseBytes * (wTo / wFrom));
  }

  function getActiveResolution() {
    const chosen = $("optResolution")?.value;
    if (chosen) return chosen;
    if (state.options?.filesizes) {
      for (const r of (state.options?.resolutions || [])) {
        if (state.options.filesizes[r]) return r;
      }
    }
    return state.options?.resolutions?.[0] || "720";
  }

  function getEpisodeSizeBadge(e, res) {
    if (!e) return "";
    const id = epId(e.episode);
    const targetRes = res || getActiveResolution();

    // 1. Direct probed size for this episode and resolution
    const probed = state.episodeSizes?.[id]?.[targetRes] ||
      (state.options?.episode && epId(state.options.episode) === id ? state.options?.filesizes?.[targetRes] : null);
    if (probed) return probed;

    // 2. Find any base episode that has size in targetRes
    const baseEp = state.episodes.find(ep => {
      const ep_id = epId(ep.episode);
      return state.episodeSizes?.[ep_id]?.[targetRes] ||
        (state.options?.episode && epId(state.options.episode) === ep_id && state.options?.filesizes?.[targetRes]);
    }) || (state.options?.filesizes?.[targetRes] ? state.episodes[0] : null);

    if (baseEp) {
      const baseSize = state.episodeSizes?.[epId(baseEp.episode)]?.[targetRes] || state.options?.filesizes?.[targetRes];
      const baseBytes = parseSizeToBytes(baseSize);
      if (baseBytes) {
        const baseDurSecs = parseDurSecs(baseEp.duration);
        const epDurSecs = parseDurSecs(e.duration);
        if (baseDurSecs > 0 && epDurSecs > 0) {
          const estimated = Math.round(baseBytes * (epDurSecs / baseDurSecs));
          return `~${formatBytes(estimated)}`;
        }
        return `~${baseSize}`;
      }
    }

    // 3. Cross-resolution estimation: if targetRes has no probed size, but another resolution does
    if (state.options?.filesizes) {
      for (const [r, sz] of Object.entries(state.options.filesizes)) {
        if (sz && r !== targetRes) {
          const rawBytes = parseSizeToBytes(sz);
          if (rawBytes) {
            const scaledBytes = estimateSizeForResolution(rawBytes, r, targetRes);
            const ep0 = state.episodes[0] || Object.values(state.allKnownEpisodes)[0];
            const baseDurSecs = parseDurSecs(ep0?.duration);
            const epDurSecs = parseDurSecs(e.duration);
            if (baseDurSecs > 0 && epDurSecs > 0) {
              const estimated = Math.round(scaledBytes * (epDurSecs / baseDurSecs));
              return `~${formatBytes(estimated)}`;
            }
            return `~${formatBytes(scaledBytes)}`;
          }
        }
      }
    }

    return "";
  }

  function calculateTotalSelectedSize() {
    if (!state.episodesSelected.length) return "";
    const activeRes = getActiveResolution();

    // Find base size and duration from any known episode or options.filesizes
    let baseBytes = 0;
    let baseDurSecs = 0;

    // A. Check if any known episode has probed size for activeRes
    for (const ep of Object.values(state.allKnownEpisodes)) {
      const ep_id = epId(ep.episode);
      const sz = state.episodeSizes?.[ep_id]?.[activeRes];
      if (sz) {
        baseBytes = parseSizeToBytes(sz);
        baseDurSecs = parseDurSecs(ep.duration);
        break;
      }
    }

    // B. Check options.filesizes for activeRes
    if (!baseBytes && state.options?.filesizes?.[activeRes]) {
      baseBytes = parseSizeToBytes(state.options.filesizes[activeRes]);
      const ep0 = state.episodes[0] || Object.values(state.allKnownEpisodes)[0];
      baseDurSecs = parseDurSecs(ep0?.duration);
    }

    // C. Check if any other resolution has size in options.filesizes
    if (!baseBytes && state.options?.filesizes) {
      for (const [r, sz] of Object.entries(state.options.filesizes)) {
        if (sz) {
          const raw = parseSizeToBytes(sz);
          if (raw) {
            baseBytes = estimateSizeForResolution(raw, r, activeRes);
            const ep0 = state.episodes[0] || Object.values(state.allKnownEpisodes)[0];
            baseDurSecs = parseDurSecs(ep0?.duration);
            break;
          }
        }
      }
    }

    if (!baseBytes) return "";

    let totalBytes = 0;
    for (const id of state.episodesSelected) {
      const ep = state.allKnownEpisodes[id] || state.episodes.find(e => epId(e.episode) === id);
      const probed = state.episodeSizes?.[id]?.[activeRes];
      if (probed) {
        totalBytes += parseSizeToBytes(probed) || baseBytes;
      } else if (ep && baseDurSecs > 0) {
        const d = parseDurSecs(ep.duration);
        totalBytes += d > 0 ? Math.round(baseBytes * (d / baseDurSecs)) : baseBytes;
      } else {
        totalBytes += baseBytes;
      }
    }
    return formatBytes(totalBytes);
  }

  function probeFirstEpisode() {
    const ep = state.episodes[0];
    if (!ep) return;
    probeOptions(ep.episode);
  }

  async function probeOptions(episode) {
    if (!state.selectedSlug) return;
    const slug = state.selectedSlug;
    setBusy($("probeOptions"), true);
    try {
      const titleParam = state.selectedTitle ? `&title=${encodeURIComponent(state.selectedTitle)}` : "";
      const currentAudio = state.audioFilter || $("optAudio")?.value || "";
      const audioParam = currentAudio ? `&audio=${encodeURIComponent(currentAudio)}` : "";
      const opts = await api.get(`/api/episode-options?slug=${encodeURIComponent(slug)}&episode=${encodeURIComponent(episode)}${titleParam}${audioParam}`);
      if (state.selectedSlug !== slug) return;
      state.options = opts;
      if (opts.filesizes) {
        const epKey = epId(opts.episode || episode);
        state.episodeSizes[epKey] = opts.filesizes;
      }
      fillOptionSelects();
      renderEpGrid();
      updateEpSelectionUI();
      updateCommandPreview();
    } catch (e) { /* silent */ }
    finally { setBusy($("probeOptions"), false); }
  }

  function optionPairs() {
    return Array.isArray(state.options.combinations) ? state.options.combinations : [];
  }

  function resolutionsForAudio(audio) {
    const pairs = optionPairs();
    if (!audio || !pairs.length) return state.options.resolutions;
    return state.options.resolutions.filter(resolution =>
      pairs.some(pair => pair.resolution === resolution && pair.audio === audio));
  }

  function audiosForResolution(resolution) {
    const pairs = optionPairs();
    if (!resolution || !pairs.length) return state.options.audios;
    return state.options.audios.filter(audio =>
      pairs.some(pair => pair.resolution === resolution && pair.audio === audio));
  }

  function renderResolutionOptions(audio, selected) {
    const select = $("optResolution");
    const values = resolutionsForAudio(audio);
    select.innerHTML = '<option value="">Auto — highest available</option>' +
      values.map(v => {
        const sz = state.options?.filesizes?.[v];
        const label = sz ? `${escapeHtml(v)}p (${escapeHtml(sz)})` : `${escapeHtml(v)}p`;
        return `<option value="${escapeHtml(v)}">${label}</option>`;
      }).join("");
    select.value = values.includes(selected) ? selected : "";
    return select.value;
  }

  function renderAudioOptions(resolution, selected) {
    const select = $("optAudio");
    const values = audiosForResolution(resolution);
    const tracks = Array.from(new Set(["", "jpn", "eng", ...values, ...state.availableAudios]));
    select.innerHTML = tracks.map(v => {
      if (!v) return '<option value="">Default (All)</option>';
      if (v === "jpn") return '<option value="jpn">Japanese (Sub)</option>';
      if (v === "eng") return '<option value="eng">English (Dub)</option>';
      return `<option value="${escapeHtml(v)}">${escapeHtml(v).toUpperCase()}</option>`;
    }).join("");
    select.value = tracks.includes(selected) ? selected : "";
    return select.value;
  }

  function updateOptionHints() {
    const audio = $("optAudio").value;
    const resolution = $("optResolution").value;
    const resolutions = resolutionsForAudio(audio);
    const audios = audiosForResolution(resolution);
    $("resolutionHint").textContent = resolutions.length
      ? `Available${audio ? ` with ${audio.toUpperCase()}` : ""}: ${resolutions.map(v => v + "p").join(", ")}`
      : "No resolution data — the backend will pick the highest available.";
    $("audioHint").textContent = audios.length
      ? `Available${resolution ? ` at ${resolution}p` : ""}: ${audios.map(v => v.toUpperCase()).join(", ")}`
      : "No audio track data — the source's own audio will be used.";
  }

  function fillOptionSelects() {
    const r = $("optResolution"), a = $("optAudio");
    const previousResolution = r.value;
    let preferredAudio = a.value;
    if (state.audioFilter === "dub" || state.audioFilter === "eng") preferredAudio = "eng";
    else if (state.audioFilter === "sub" || state.audioFilter === "jpn") preferredAudio = "jpn";

    // Rebuild both lists from the probe result. Preserve the chosen audio
    // first; if its resolution is gone, fall back to Auto within that audio.
    renderResolutionOptions("", "");
    renderAudioOptions("", preferredAudio);
    if (preferredAudio) {
      const keptResolution = renderResolutionOptions(preferredAudio, previousResolution);
      renderAudioOptions(keptResolution, preferredAudio);
    } else if (previousResolution && state.options.resolutions.includes(previousResolution)) {
      const keptAudio = renderAudioOptions(previousResolution, preferredAudio);
      renderResolutionOptions(keptAudio, previousResolution);
    }
    updateOptionHints();
  }

  /* ─────────────────────────────────────────────────────────────────
   *  episode selection helpers
   * ───────────────────────────────────────────────────────────────── */

  function syncEpGridCheckboxes() {
    const box = $("epGrid");
    if (!box) return;
    const selectedSet = new Set(state.episodesSelected);
    box.querySelectorAll(".ep[data-ep]").forEach(el => {
      const checked = selectedSet.has(el.dataset.ep);
      el.classList.toggle("is-checked", checked);
      const cb = el.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = checked;
    });
    updateEpSelectionUI();
  }

  function toggleEpisode(ep) {
    const id = epId(ep);
    const idx = state.episodesSelected.indexOf(id);
    const nowChecked = idx < 0;
    if (nowChecked) {
      state.episodesSelected.push(id);
    } else {
      state.episodesSelected.splice(idx, 1);
    }
    const box = $("epGrid");
    const card = box ? [...box.querySelectorAll(".ep[data-ep]")].find(el => el.dataset.ep === id) : null;
    if (card) {
      card.classList.toggle("is-checked", nowChecked);
      const cb = card.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = nowChecked;
      updateEpSelectionUI();
    } else {
      syncEpGridCheckboxes();
    }
    updateCommandPreview();
  }

  function selectAll() {
    const displayList = getDisplayEpisodes();
    state.episodesSelected = displayList.map(e => epId(e.episode));
    syncEpGridCheckboxes();
    updateCommandPreview();
  }
  function selectNone() {
    state.episodesSelected = [];
    syncEpGridCheckboxes();
    updateCommandPreview();
  }
  function invertSelection() {
    const displayList = getDisplayEpisodes();
    const selectedSet = new Set(state.episodesSelected);
    state.episodesSelected = displayList.map(e => epId(e.episode)).filter(ep => !selectedSet.has(ep));
    syncEpGridCheckboxes();
    updateCommandPreview();
  }
  function selectRange() {
    const displayList = getDisplayEpisodes();
    if (!displayList.length) return;
    const first = prompt("First episode number:", epId(displayList[0].episode));
    if (!first) return;
    const last = prompt("Last episode number:", epId(displayList[displayList.length - 1].episode));
    if (!last) return;
    const a = parseInt(first, 10), b = parseInt(last, 10);
    if (isNaN(a) || isNaN(b)) return;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const availableIds = new Set(displayList.map(e => epId(e.episode)));
    const range = [];
    for (let n = lo; n <= hi; n++) {
      const s = String(n);
      if (availableIds.has(s)) range.push(s);
    }
    state.episodesSelected = [...new Set([...state.episodesSelected, ...range])];
    syncEpGridCheckboxes();
    updateCommandPreview();
  }
  function selectLatest() {
    const displayList = getDisplayEpisodes();
    if (!displayList.length) return;
    const latest = displayList.slice(-5).map(e => epId(e.episode));
    state.episodesSelected = [...new Set([...state.episodesSelected, ...latest])];
    syncEpGridCheckboxes();
    updateCommandPreview();
  }

  function updateEpSelectionUI() {
    const count = state.episodesSelected.length;
    $("epTitle").textContent = state.selectedTitle || state.selectedSlug || "Episodes";
    const displayList = getDisplayEpisodes();
    const shownCount = displayList.length;
    let base = `${shownCount} episodes`;
    if (state.audioFilter === "dub" || state.audioFilter === "eng") {
      base = `Showing ${shownCount} Dub episode${shownCount === 1 ? "" : "s"}${state.epTotalAll ? ` (${state.epTotalAll} total)` : ""}`;
    } else if (state.audioFilter === "sub" || state.audioFilter === "jpn") {
      base = `Showing ${shownCount} Sub episode${shownCount === 1 ? "" : "s"}${state.epTotalAll ? ` (${state.epTotalAll} total)` : ""}`;
    }
    const totalSize = calculateTotalSelectedSize();
    const sizeStr = totalSize ? ` (~${totalSize})` : "";
    $("epSubtitle").textContent = `${base} • ${count} selected${sizeStr}${count ? " — " + compressEpisodes(state.episodesSelected) : ""}`;
    if ($("queueSelectionBtn")) $("queueSelectionBtn").disabled = count === 0;
    updateMainActionButton();

    const pill = $("epCapacityPill");
    if (pill) {
      if (count > 0 && totalSize) {
        pill.textContent = `📦 ~${totalSize} (${count} ep${count === 1 ? "" : "s"})`;
        pill.classList.remove("hidden");
      } else {
        pill.classList.add("hidden");
      }
    }

    updateActionSummary();
  }

  function compressEpisodes(arr) {
    if (!arr.length) return "";
    if (arr.some(n => String(n).includes(".") || isNaN(Number(n)))) {
      return arr.join(", ");
    }
    const nums = arr.map(n => parseInt(n, 10)).filter(n => !isNaN(n)).sort((a, b) => a - b);
    const parts = [];
    let start = nums[0], prev = nums[0];
    for (let i = 1; i <= nums.length; i++) {
      const cur = nums[i];
      if (i < nums.length && cur === prev + 1) { prev = cur; continue; }
      parts.push(start === prev ? String(start) : `${start}-${prev}`);
      start = prev = cur;
    }
    return parts.join(", ");
  }

  function updateCommandPreview() {
    if (!state.selectedSlug) {
      $("commandPreview").textContent = "Select an anime to preview the job";
      return;
    }
    const eps = state.episodesSelected.length ? compressEpisodes(state.episodesSelected) : "all episodes";
    const parts = [`Native engine: ${state.selectedSlug}`, `episodes ${eps}`];
    if ($("optResolution").value) parts.push(`${$("optResolution").value}p`);
    if ($("optAudio").value) parts.push($("optAudio").value.toUpperCase());
    if ($("optReplace").checked) parts.push("replace existing");
    if ($("optListOnly").checked) parts.push("playlist link only");
    if ($("optDebug").checked) parts.push("debug");
    parts.push(`${clampFragments(state.config.concurrent_fragments)} fragments`);
    const epConc = clampConcurrentEpisodes(state.config.concurrent_episodes);
    if (epConc > 1) parts.push(`${epConc} concurrent episodes`);
    $("commandPreview").textContent = parts.join(" · ");
  }

  function updateActionSummary() {
    const ep = state.job?.episodes || {};
    const isRunning = Boolean(state.job && (state.job.running || state.job.paused));
    const cur = ep.current ? "E" + ep.current : "—";
    const requestedAll = (ep.requested || []).includes("*");
    const total = requestedAll
      ? state.episodes.length
      : ep.requested?.length
        ? ep.requested.length
        : (ep.completed?.length || 0) + (ep.failed?.length || 0);

    $("actionAnime").textContent = state.selectedTitle || state.selectedSlug || "—";
    if (isRunning && total) {
      $("actionEpisodes").textContent = `${cur} / ${total}`;
    } else if (state.episodesSelected.length) {
      const totalSize = calculateTotalSelectedSize();
      const sizeStr = totalSize ? ` (~${totalSize})` : "";
      $("actionEpisodes").textContent = `${state.episodesSelected.length} selected${sizeStr}`;
    } else {
      $("actionEpisodes").textContent = "—";
    }

    const rVal = $("optResolution").value;
    const szVal = state.options?.filesizes?.[rVal];
    const res = rVal ? (szVal ? `${rVal}p (${szVal})` : `${rVal}p`) : "Auto";
    const aud = ($("optAudio").value || "default").toUpperCase();
    const replace = $("optReplace").checked ? " • replace" : "";
    $("actionQuality").textContent = `${res} • ${aud}${replace}`;
  }

  /* ─────────────────────────────────────────────────────────────────
   *  render: settings
   * ───────────────────────────────────────────────────────────────── */

  function renderSettings() {
    const c = state.config;
    $("cfgCf").value = "";
    $("cfgCf").placeholder = c.cfConfigured
      ? `Saved: ${c.cfLength} characters — leave blank to keep`
      : "Paste the cf_clearance cookie value";
    $("cfgUa").value = c.ua || "";
    $("cfgFrag").value = clampFragments(c.concurrent_fragments);
    if ($("cfgEp")) $("cfgEp").value = clampConcurrentEpisodes(c.concurrent_episodes);
    $("cfgDownloadDir").value = c.downloadDir || c.defaultDownloadDir || "";
    updateBadges();
    updateDownloadDirBadge();
    renderDeps();
    renderSetup();
    const autoSolveCb = $("cfgAutoSolveOnLaunch");
    if (autoSolveCb) {
      autoSolveCb.checked = (localStorage.getItem("paheflow_auto_solve_cf_on_launch") ?? "false") !== "false";
      autoSolveCb.onchange = () => {
        localStorage.setItem("paheflow_auto_solve_cf_on_launch", autoSolveCb.checked ? "true" : "false");
      };
    }
    updateSaveHint("");
  }

  function renderSetup() {
    const panel = $("setupPanel");
    if (!panel) return;
    const configured = Boolean(state.config.cfConfigured);
    panel.classList.toggle("hidden", configured);
    const badge = $("setupBadge");
    badge.textContent = configured ? "configured" : "cookie needed";
    badge.className = "badge " + (configured ? "ok" : "warn");

    const missing = (state.deps || [])
      .filter(d => d.required && !d.found)
      .map(d => d.name);
    const hint = $("setupHint");
    if (window.AndroidBridge) {
      hint.textContent = "All dependencies are built directly into the Android app. No extra installation required!";
      hint.className = "option-hint";
    } else if (missing.length) {
      hint.textContent = `Missing required tools: ${missing.join(", ")}. Run ./requirements.sh, then restart the GUI.`;
      hint.className = "option-hint save-hint err";
    } else {
      hint.textContent = "The cookie is stored only in config.json on this computer and is never sent back to the browser.";
      hint.className = "option-hint";
    }
  }

  function useBrowserUa() {
    const ua = navigator.userAgent || "";
    if (!ua) { toast("This browser did not report a User-Agent", "warn"); return; }
    $("cfgUa").value = ua;
    const panel = $("setupPanel");
    if (panel && !panel.classList.contains("hidden")) {
      const hint = $("setupHint");
      hint.className = "option-hint";
      hint.textContent = "Browser User-Agent filled in. Paste the cookie below, then click Save & test connection.";
    }
    toast("This browser's User-Agent filled in — save to apply", "ok");
  }

  function focusCookieField() {
    showTab("settings");
    const input = $("cfgCf");
    input.focus();
    input.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function updateDownloadDirBadge() {
    const badge = $("downloadDirBadge");
    if (!badge) return;
    const current = state.config.downloadDir || "";
    const fallback = state.config.defaultDownloadDir || "";
    const isDefault = !current || !fallback || current === fallback;
    badge.textContent = isDefault ? "project default" : "custom";
    badge.className = "badge" + (isDefault ? "" : " accent");
  }

  function updateBadges() {
    const configured = Boolean(state.config.cfConfigured);
    const ua = state.config.ua;
    const cfBadge = $("cfBadge"), uaBadge = $("uaBadge");
    cfBadge.textContent = configured ? `${state.config.cfLength} chars` : "empty";
    cfBadge.className = "badge " + (configured ? "ok" : "err");
    uaBadge.textContent = ua ? "set" : "empty";
    uaBadge.className = "badge " + (ua ? "ok" : "warn");
  }

  const UA_PRESETS = [
    ["Firefox 158 (Linux)", "Mozilla/5.0 (X11; Linux x86_64; rv:158.0) Gecko/20100101 Firefox/158.0"],
    ["Firefox 135 (Windows)", "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0"],
    ["Chrome 132 (Linux)", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36"],
    ["Chrome 132 (Windows)", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36"],
    ["Safari 17 (macOS)", "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15"],
  ];

  function fillUAPresets() {
    const sel = $("uaPreset");
    if (!sel) return;
    const blank = '<option value="">' + "select a preset" + '</option>';
    sel.innerHTML = blank + UA_PRESETS
      .map(p => `<option value="${escapeHtml(p[1])}">${escapeHtml(p[0])}</option>`)
      .join("");
  }

  function renderDeps() {
    const box = $("depList");
    box.innerHTML = state.deps.map(d => `
      <div class="dep ${d.found ? "found" : ""}">
        <span class="dep-mark"></span>
        <span class="dep-name">${escapeHtml(d.name)}</span>
        <span class="dep-purpose">${escapeHtml(d.purpose)}</span>
        ${d.required ? '<span class="dep-tag required">required</span>' : ""}
        ${d.found && d.path ? `<span class="dep-tag">${escapeHtml(d.path)}</span>` : ""}
      </div>
    `).join("");
  }

  async function testConnection() {
    const btn = $("testConnection");
    setBusy(btn, true);
    try {
      const res = await probeConnection();
      lastKeepaliveProbeAt = Date.now();
      toast(res.ok ? "Connection OK" : "Connection failed: " + res.message, res.ok ? "ok" : "error");
      if (res.ok) {
        markConnectionHealthy();
        showConnectedStatusPill();
      } else {
        noteApiError(res.message);
      }
      return res.ok;
    } catch (e) {
      toast("Test failed: " + e.message, "error");
      noteApiError(e.message);
      return false;
    }
    finally { setBusy(btn, false); }
  }

  async function saveConfig() {
    const cfValue = $("cfgCf").value.trim();
    const previousDir = state.config.downloadDir;
    const payload = {
      ua: $("cfgUa").value.trim(),
      concurrent_fragments: clampFragments($("cfgFrag").value),
      concurrent_episodes: $("cfgEp") ? clampConcurrentEpisodes($("cfgEp").value) : clampConcurrentEpisodes(state.config.concurrent_episodes),
      download_dir: $("cfgDownloadDir").value.trim(),
    };
    // Omitting the cookie means "keep the stored value"; the server never
    // sends it back, so an empty field must not wipe it out.
    if (cfValue) payload.cf = cfValue;
    try {
      const saved = await api.post("/api/config", payload);
      state.config = normalizeConfig(saved);
      renderSettings();
      updateCommandPreview();
      updateSaveHint("ok", "Saved");
      toast("Configuration saved", "ok");
      if (cfValue) {
        void checkConnectionAndUpdateUI();
      } else if (!state.config.cfConfigured) {
        highlightSolveCfButton("needed");
      }
      return true;
    } catch (e) {
      updateSaveHint("err", "Failed: " + e.message);
      toast("Save failed: " + e.message, "error");
      return false;
    }
  }

  async function autoDetectCookie() {
    const btn1 = $("autoDetectCf");
    const btn2 = $("setupAutoDetect");
    if (btn1) setBusy(btn1, true);
    if (btn2) setBusy(btn2, true);
    try {
      const res = await api.post("/api/auto-detect-cookie", {});
      if (res && res.ok) {
        state.config = normalizeConfig(res.config);
        renderSettings();
        toast("✨ Cloudflare cookie auto-detected from local browser!", "ok");
        await testConnection();
      } else {
        toast("No cookie found. Open animepahe.pw in your browser first!", "warn");
      }
    } catch (err) {
      toast(err.message || "Could not auto-detect cookie.", "err");
    } finally {
      if (btn1) setBusy(btn1, false);
      if (btn2) setBusy(btn2, false);
    }
  }

  /* ─────────────────────────────────────────────────────────────────
   *  cloudflare solver modal
   * ───────────────────────────────────────────────────────────────── */

  let cfSolverPollTimer = null;
  let cfSolverWindow = null;

  function openCfSolverModal() {
    if (window.AndroidBridge && typeof window.AndroidBridge.openCloudflareSolver === "function") {
      window.AndroidBridge.openCloudflareSolver();
      return;
    }
    const modal = $("cfSolverModal");
    if (!modal) return;
    modal.classList.remove("hidden");
    $("cfSolverStatusText").textContent = "Click 'Solve Cloudflare' to open the verification window.";
    $("cfSolverSpinner").classList.add("hidden");
    $("cfStartSolverBtn").disabled = false;
  }

  function closeCfSolverModal() {
    const modal = $("cfSolverModal");
    if (modal) modal.classList.add("hidden");
    if (cfSolverPollTimer) {
      clearInterval(cfSolverPollTimer);
      cfSolverPollTimer = null;
    }
    if (cfSolverWindow && !cfSolverWindow.closed) {
      cfSolverWindow.close();
      cfSolverWindow = null;
    }
  }

  /* ─────────────────────────────────────────────────────────────────
   *  shutdown modal & execution
   * ───────────────────────────────────────────────────────────────── */

  function openShutdownModal() {
    const modal = $("shutdownModal");
    if (!modal) return;
    modal.classList.remove("hidden");
  }

  function closeShutdownModal() {
    const modal = $("shutdownModal");
    if (!modal) return;
    modal.classList.add("hidden");
  }

  async function performShutdown() {
    const btn = $("confirmShutdownBtn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Shutting down…";
    }

    if (window.AndroidBridge && typeof window.AndroidBridge.shutdownApp === "function") {
      window.AndroidBridge.shutdownApp();
      return;
    }

    try {
      await api.post("/api/shutdown");
    } catch (_) {}

    document.body.innerHTML = `
      <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;background:#0b0813;color:#f0eef5;font-family:system-ui,-apple-system,sans-serif;text-align:center;padding:24px;">
        <div style="font-size:3rem;margin-bottom:12px;color:#ff4c6a;">⏻</div>
        <h2 style="font-size:1.4rem;font-weight:700;margin-bottom:8px;">PaheFlow has shut down</h2>
        <p style="color:#9f9baa;font-size:0.95rem;max-width:380px;">The background service has stopped. You can safely close this window.</p>
      </div>
    `;
  }

  async function finishCfSolved(toastMsg) {
    if (cfSolverPollTimer) {
      clearInterval(cfSolverPollTimer);
      cfSolverPollTimer = null;
    }

    const spinner = $("cfSolverSpinner");
    const statusText = $("cfSolverStatusText");
    if (spinner) spinner.classList.add("hidden");
    if (statusText) statusText.textContent = "✅ Cloudflare verified! Connected!";

    markConnectionHealthy();
    highlightSolveCfButton("solved");
    toast(toastMsg, "ok");

    if (cfSolverWindow && !cfSolverWindow.closed) {
      cfSolverWindow.close();
      cfSolverWindow = null;
    }

    const hasCfPausedQueue = Boolean(
      state.queueHold ||
      (state.queue || []).some(e =>
        e.status === "paused" && (
          isCloudflareError(e.error) ||
          (e.episodeItems || []).some(item => isCloudflareError(item.error))
        )
      )
    );
    if (hasCfPausedQueue) {
      try {
        const res = await api.post("/api/queue/resume", {});
        applyQueueResponse(res, "ok", "Cloudflare solved! Resuming downloads…");
      } catch (_) {}
    }

    setTimeout(() => {
      closeCfSolverModal();
      const banner = $("cookieBanner");
      if (banner) banner.classList.add("hidden");
      renderCatalog();
    }, 800);
  }

  async function startCfSolver() {
    // Clear any existing polling timer
    if (cfSolverPollTimer) {
      clearInterval(cfSolverPollTimer);
      cfSolverPollTimer = null;
    }

    if (window.AndroidBridge) {
      // On Android: close modal, open native solver
      closeCfSolverModal();
      if (typeof window.AndroidBridge.openInFirefox === "function") {
        window.AndroidBridge.openInFirefox();
      } else if (typeof window.AndroidBridge.openCloudflareSolver === "function") {
        window.AndroidBridge.openCloudflareSolver();
      }
      return;
    }

    const btn = $("cfStartSolverBtn");
    const statusText = $("cfSolverStatusText");
    const spinner = $("cfSolverSpinner");

    btn.disabled = true;
    spinner.classList.remove("hidden");
    statusText.textContent = "Checking existing Firefox session...";

    let lastTestedFingerprint = "";

    // Step 1: Check whether Firefox already has a valid cf_clearance cookie
    // before launching a new Firefox tab.
    try {
      const existing = await api.post("/api/auto-detect-cookie", {});
      if (existing && existing.ok && existing.config) {
        lastTestedFingerprint = existing.fingerprint || "";
        state.config = normalizeConfig(existing.config);
        renderSettings();
        statusText.textContent = "Existing cookie found — verifying connection...";
        const testRes = await api.post("/api/test-connection", {});
        if (testRes && testRes.ok) {
          await finishCfSolved("Cloudflare session already valid — connected!");
          return;
        }
      }
    } catch (_) {
      // No valid existing cookie yet; proceed to open Firefox.
    }

    // Step 2: Launch AnimePahe in Firefox and poll for a newly written/refreshed cookie.
    statusText.textContent = "AnimePahe opened in Firefox. Complete the 'Verify you are human' check...";
    try {
      await api.post("/api/open-cf-page", {});
    } catch (e) {
      const errMsg = String(e && e.message || "");
      if (!/invalid token|session token/i.test(errMsg)) {
        try {
          cfSolverWindow = window.open("https://animepahe.pw/", "_blank");
        } catch (_) {}
      }
    }

    if (cfSolverPollTimer) clearInterval(cfSolverPollTimer);

    let attempts = 0;
    let pollInFlight = false;
    cfSolverPollTimer = setInterval(async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      attempts++;
      try {
        const res = await api.post("/api/auto-detect-cookie", {});
        if (res && res.ok && res.config) {
          const fp = res.fingerprint || "";
          state.config = normalizeConfig(res.config);
          renderSettings();

          if (fp !== lastTestedFingerprint || attempts % 4 === 0) {
            lastTestedFingerprint = fp;
            statusText.textContent = "Cookie detected — verifying connection...";

            const testRes = await api.post("/api/test-connection", {});
            if (testRes && testRes.ok) {
              await finishCfSolved("Cloudflare verified and auto-configured from Firefox!");
              return;
            }
            statusText.textContent = "Waiting for updated Cloudflare cookie from Firefox...";
          }
        }
      } catch (e) {
        // Continue polling
      } finally {
        pollInFlight = false;
      }

      if (attempts > 60) { // 60 * 1500ms = ~90s timeout
        clearInterval(cfSolverPollTimer);
        cfSolverPollTimer = null;
        spinner.classList.add("hidden");
        btn.disabled = false;
        statusText.textContent = "Timeout waiting for verification. Click to try again.";
      }
    }, 1500);
  }

  async function setupSaveAndTest() {
    const btn = $("setupSaveTest");
    setBusy(btn, true);
    try {
      const cookie = $("cfgCf").value.trim();
      const uaChanged = $("cfgUa").value.trim() !== (state.config.ua || "");
      if (cookie || uaChanged) {
        const saved = await saveConfig();
        if (!saved) return;
      }
      await testConnection();
    } finally {
      setBusy(btn, false);
    }
  }

  async function browseDownloadDir() {
    const btn = $("browseDownloadDir");
    setBusy(btn, true);
    try {
      if (window.AndroidBridge && typeof window.AndroidBridge.openFolderPicker === "function") {
        window.AndroidBridge.openFolderPicker();
        return;
      }
      const choice = await api.post("/api/pick-folder", {
        current: $("cfgDownloadDir").value.trim(),
      });
      if (choice.cancelled || !choice.path) return;
      const saved = await api.post("/api/config", { download_dir: choice.path });
      state.config = normalizeConfig(saved);
      $("cfgDownloadDir").value = state.config.downloadDir;
      updateDownloadDirBadge();
      updateSaveHint("");
      toast("Download folder saved", "ok");
    } catch (e) {
      toast("Could not choose folder: " + e.message, "error");
    } finally {
      if (!window.AndroidBridge || typeof window.AndroidBridge.openFolderPicker !== "function") {
        setBusy(btn, false);
      }
    }
  }

  window.onFolderPicked = async function(chosenPath) {
    const btn = $("browseDownloadDir");
    if (btn) setBusy(btn, false);
    if (!chosenPath) return;
    try {
      const saved = await api.post("/api/config", { download_dir: chosenPath });
      state.config = normalizeConfig(saved);
      $("cfgDownloadDir").value = state.config.downloadDir;
      updateDownloadDirBadge();
      updateSaveHint("");
      toast("Download folder saved: " + chosenPath, "ok");
    } catch (e) {
      toast("Could not save download folder: " + e.message, "error");
    }
  };

  async function applyDownloadDirInput() {
    const input = $("cfgDownloadDir");
    if (!input) return;
    const raw = input.value.trim();
    try {
      const saved = await api.post("/api/config", { download_dir: raw });
      state.config = normalizeConfig(saved);
      input.value = state.config.downloadDir;
      updateDownloadDirBadge();
      updateSaveHint("ok", "Download folder saved");
      toast(raw ? "Download folder saved" : "Download folder reset to default", "ok");
    } catch (e) {
      updateSaveHint("err", "Folder error: " + e.message);
      toast("Could not set download folder: " + e.message, "error");
    }
  }

  async function resetDownloadDir() {
    if (!confirm("Reset download folder to default (Downloads/PaheFlow)?")) return;
    const btn = $("resetDownloadDir");
    setBusy(btn, true);
    try {
      const saved = await api.post("/api/config", { download_dir: "" });
      state.config = normalizeConfig(saved);
      $("cfgDownloadDir").value = state.config.downloadDir;
      updateDownloadDirBadge();
      updateSaveHint("");
      toast("Download folder reset to default", "ok");
    } catch (e) {
      toast("Could not reset the download folder: " + e.message, "error");
    } finally {
      setBusy(btn, false);
    }
  }

  async function clearCookie() {
    if (!confirm("Delete the stored cf_clearance cookie?")) return;
    try {
      const saved = await api.post("/api/config", { cf: "" });
      state.config = normalizeConfig(saved);
      renderSettings();
      highlightSolveCfButton("needed");
      toast("Cookie cleared", "ok");
    } catch (e) {
      toast("Could not clear cookie: " + e.message, "error");
    }
  }

  function updateSaveHint(kind, msg) {
    const el = $("saveHint");
    el.className = "save-hint " + (kind || "");
    el.textContent = msg || "";
  }

  function reloadConfig() {
    loadInitialState();
  }

  async function copyConfig() {
    const text = JSON.stringify({
      ua: state.config.ua,
      concurrent_fragments: state.config.concurrent_fragments,
      concurrent_episodes: clampConcurrentEpisodes(state.config.concurrent_episodes),
      download_dir: state.config.downloadDir,
    }, null, 2);
    await navigator.clipboard.writeText(text);
    toast("Non-secret settings copied", "ok");
  }

  function copyLogs() {
    const lines = $$(".log-line", $("logs")).map(el => el.querySelector(".log-text")?.textContent ?? "").join("\n");
    navigator.clipboard.writeText(lines);
    toast("Logs copied", "ok");
  }

  async function clearLogs() {
    try {
      await api.post("/api/clear-logs", {});
      logQueue = [];
      if (logFrame !== null) { cancelAnimationFrame(logFrame); logFrame = null; }
      state.lastLogSeq = Math.max(state.lastLogSeq, state.logSeq);
      $("logs").innerHTML = "";
      toast("Activity log cleared", "ok");
    } catch (e) {
      toast("Could not clear log: " + e.message, "error");
    }
  }

  /* ─────────────────────────────────────────────────────────────────
   *  job / activity panel
   * ───────────────────────────────────────────────────────────────── */

  function applyJob(job) {
    state.job = job;
    if (job && typeof job === "object") {
      let hasCfQueueError = false;
      if (Array.isArray(job.queue)) {
        state.queue = job.queue;
        state.dlGroups = job.queue.map(e => ({
          queueId: e.id,
          slug: e.slug,
          title: e.title,
          episodes: e.episodes,
          status: e.status,
          error: e.error,
          epItems: Array.isArray(e.episodeItems) ? e.episodeItems : [],
        }));
        hasCfQueueError = job.queue.some(e =>
          (e.status === "paused" || e.status === "failed") && (
            isCloudflareError(e.error) ||
            (Array.isArray(e.episodeItems) && e.episodeItems.some(i =>
              (i.status === "paused" || i.status === "failed") && isCloudflareError(i.error)
            ))
          )
        );
        if (hasCfQueueError) highlightSolveCfButton("needed");
      }
      if (typeof job.queueHold === "boolean") setQueueHold(job.queueHold, hasCfQueueError);
    }
    renderQueuePanel();
    updateQueueCardButtons();
    renderDlGroups();
    updateDlOverall();
    updateActionSummary();
    updateProgressUI();
    updateEpStatus();
    updatePlaylistBlock();
  }

  /* ─────────────────────────────────────────────────────────────────
   *  download queue
   * ───────────────────────────────────────────────────────────────── */

  const isQueued = (slug) => Boolean(slug) && state.queue.some(e => e.slug === slug);

  function setQueueHold(value, hasCfError = false) {
    const previous = state.queueHold;
    state.queueHold = value;
    if (value && !previous) {
      if (hasCfError) {
        toast("Cloudflare verification required — tap Solve Cloudflare to continue.", "warn");
      } else {
        toast("Downloads paused — tap Resume to continue.", "warn");
      }
    }
  }

  function audioLabelFor(audio) {
    if (audio === "eng") return "Dub";
    if (audio === "jpn") return "Sub";
    return audio || "";
  }

  function queueStatusBadge(status, error) {
    if (status === "downloading") return `<span class="badge ok queue-status">Downloading</span>`;
    if (status === "paused") return `<span class="badge warn queue-status">Paused</span>`;
    if (status === "failed") return `<span class="badge err queue-status" title="${escapeHtml(error || "Failed")}">${escapeHtml(error || "Failed")}</span>`;
    return `<span class="badge queue-status">Queued</span>`;
  }

  function queueSpecMeta(entry) {
    const parts = [];
    parts.push(`<span class="badge recent-badge-ep">${entry.episodes === "*" ? "All episodes" : "EP " + escapeHtml(entry.episodes)}</span>`);
    const bits = [];
    bits.push(entry.resolution ? escapeHtml(entry.resolution) : "Auto");
    const audio = audioLabelFor(entry.audio);
    if (audio) bits.push(audio);
    if (entry.replace) bits.push("replace");
    if (entry.listOnly) bits.push("playlist only");
    parts.push(`<span>${bits.join(" · ")}</span>`);
    return parts.join(" ");
  }

  function computeSeriesProgress(item) {
    const epItems = Array.isArray(item?.epItems)
      ? item.epItems
      : (Array.isArray(item?.episodeItems) ? item.episodeItems : []);
    const activeSlug = state.job?.anime?.slug || "";
    const curEpId = state.job?.episodes?.current || "";
    const liveJobPct = (activeSlug && item?.slug === activeSlug && typeof state.job?.progress?.percent === "number")
      ? Math.max(0, Math.min(100, state.job.progress.percent))
      : null;

    const total = epItems.length;
    if (total > 0) {
      let done = 0;
      let sumPct = 0;
      let activeEp = null;
      let activeCount = 0;
      for (const ep of epItems) {
        if (ep.status === "done" || ep.status === "skipped") {
          done += 1;
          sumPct += 100;
        } else if (ep.status === "downloading" || ep.status === "paused") {
          let epPct = typeof ep.percent === "number" ? ep.percent : 0;
          if (ep.status === "downloading") {
            activeCount += 1;
            if (!activeEp) activeEp = ep;
            if (liveJobPct !== null && (!curEpId || ep.epId === curEpId)) {
              epPct = Math.max(epPct, liveJobPct);
            }
          }
          sumPct += Math.max(0, Math.min(100, epPct));
        }
      }
      const pct = Math.max(0, Math.min(100, Math.round(sumPct / total)));
      return { total, done, pct, activeEp, activeCount };
    }

    const fallbackPct = item?.status === "downloading" && liveJobPct !== null
      ? Math.round(liveJobPct)
      : 0;
    return { total: 0, done: 0, pct: fallbackPct, activeEp: null, activeCount: 0 };
  }

  function seriesProgressText(status, prog) {
    if (prog.total > 0) {
      const base = `${prog.done}/${prog.total} ${prog.total === 1 ? "ep" : "eps"}`;
      if (status === "downloading" && prog.activeCount > 1) {
        const curLabel = prog.activeEp?.label || "";
        const spd = prog.activeEp?.speed || state.job?.progress?.speed || "";
        return spd
          ? `${base} · ${prog.activeCount} downloading · ${curLabel} ${spd}`
          : `${base} · ${prog.activeCount} downloading`;
      }
      if (status === "downloading" && prog.activeEp) {
        const curLabel = prog.activeEp.label || `EP ${prog.activeEp.epId}`;
        const spd = prog.activeEp.speed || state.job?.progress?.speed || "";
        return spd ? `${base} · ${curLabel} · ${spd}` : `${base} · ${curLabel}`;
      }
      if (status === "paused") return `${base} · Paused`;
      if (status === "failed") return `${base} · Failed`;
      if (prog.done === prog.total) return `${base} · Completed`;
      return base;
    }
    if (status === "downloading") return "Starting download…";
    if (status === "paused") return "Paused";
    if (status === "failed") return "Failed";
    return "Waiting in queue";
  }

  function seriesProgressFillClass(status, prog) {
    if (status === "paused") return "is-paused";
    if (status === "failed") return "is-failed";
    if (prog.total > 0 && prog.done === prog.total) return "is-done";
    if (status === "downloading") return "is-downloading";
    return "";
  }

  function renderQueuePanel() {
    const hold = Boolean(state.queueHold);
    const allPausedNoActive = state.queue.length > 0 && state.queue.every(e => e.status === "paused" || e.status === "failed");
    const showResumeControls = hold || allPausedNoActive;
    const activeJobKey = state.job && state.job.running
      ? `${state.job.anime?.slug || ""}:${state.job.episodes?.current || ""}:${Math.round(state.job.progress?.percent || 0)}:${state.job.progress?.speed || ""}`
      : "";
    const structureKey = state.queue.map(e => `${e.id || e.slug}:${e.slug}:${e.title || ""}:${e.status || "queued"}:${e.error || ""}:${e.episodes || "*"}:${e.resolution || ""}:${e.audio || ""}:${Boolean(e.replace)}:${Boolean(e.listOnly)}`).join("|");
    const progs = state.queue.map(entry => computeSeriesProgress(entry));
    const progSummary = state.queue.map((entry, idx) => {
      const prog = progs[idx];
      return `${entry.id || entry.slug}:${prog.total}:${prog.done}:${prog.pct}:${prog.activeEp?.epId || ""}:${prog.activeEp?.speed || ""}`;
    }).join(";");
    const key = structureKey + "|" + progSummary + "|" + hold + "|" + showResumeControls + "|" + activeJobKey;
    if (key === state.queueRenderKey) return;
    state.queueRenderKey = key;

    const banner = $("queueHoldBanner");
    if (banner) banner.classList.toggle("hidden", !showResumeControls);
    const holdBtn = $("queueHoldBtn");
    if (holdBtn) {
      holdBtn.textContent = showResumeControls ? "Resume downloads" : "Pause downloads";
      holdBtn.disabled = state.queue.length === 0 && !hold;
    }

    const count = $("queueTabCount");
    if (count) {
      const pending = state.queue.length;
      count.textContent = String(pending);
      count.classList.toggle("hidden", pending === 0);
    }

    const list = $("queueList");
    if (!list) return;
    if (!state.queue.length) {
      list.dataset.structureKey = "";
      list.innerHTML = `
        <div class="empty">
          <p class="empty-title">The queue is empty</p>
          <p class="empty-text">Use the Queue button on any anime in Browse, or queue your episode selection from the Episodes tab.</p>
        </div>`;
      return;
    }

    if (list.dataset.structureKey === structureKey) {
      const rows = list.children;
      state.queue.forEach((entry, i) => {
        const row = rows[i];
        if (!row || row.dataset.slug !== entry.slug) return;
        const status = entry.status || "queued";
        const prog = progs[i];
        const text = seriesProgressText(status, prog);
        const fillClass = seriesProgressFillClass(status, prog);
        const textEl = row.querySelector(".queue-progress-text");
        if (textEl && textEl.textContent !== text) textEl.textContent = text;
        const pctEl = row.querySelector(".queue-progress-pct");
        const pctStr = `${prog.pct}%`;
        if (pctEl && pctEl.textContent !== pctStr) pctEl.textContent = pctStr;
        const fillEl = row.querySelector(".queue-series-progress .progress-fill");
        if (fillEl) {
          fillEl.style.width = pctStr;
          fillEl.className = `progress-fill ${fillClass}`.trim();
        }
      });
      return;
    }

    list.dataset.structureKey = structureKey;
    list.innerHTML = state.queue.map((entry, i) => {
      const status = entry.status || "queued";
      const prog = progs[i];
      const progText = seriesProgressText(status, prog);
      const fillClass = seriesProgressFillClass(status, prog);
      return `
        <div class="queue-row ${status === "downloading" ? "is-downloading" : ""} ${status === "paused" ? "is-paused" : ""} ${status === "failed" ? "is-failed" : ""}" data-slug="${escapeHtml(entry.slug)}">
          <div class="queue-pos">${i + 1}</div>
          <div class="result-main">
            <div class="result-title">${escapeHtml(entry.title || entry.slug)}</div>
            <div class="result-meta">
              ${queueSpecMeta(entry)}
              ${queueStatusBadge(status, entry.status === "downloading" ? "" : entry.error)}
            </div>
            <div class="queue-series-progress">
              <div class="queue-progress-head">
                <span class="queue-progress-text">${escapeHtml(progText)}</span>
                <span class="queue-progress-pct">${prog.pct}%</span>
              </div>
              <div class="progress-track">
                <div class="progress-fill ${fillClass}" style="width: ${prog.pct}%;"></div>
              </div>
            </div>
          </div>
          <div class="result-actions">
            ${status === "downloading"
              ? `<button class="btn btn-ghost btn-sm" disabled title="Stop the download first">Downloading</button>`
              : `<button class="btn btn-ghost btn-sm" data-unqueue="${escapeHtml(entry.slug)}" title="Remove from queue">Cancel</button>`}
          </div>
        </div>`;
    }).join("");
  }

  function queueBtnHtml(slug, title) {
    return "";
  }

  function updateQueueCardButtons() {
    // No-op: card queue/unqueue buttons removed
  }

  function applyQueueResponse(res, fallbackOk, fallbackErr) {
    if (res && res.job && typeof res.job === "object") {
      applyJob(res.job);
    } else {
      if (res && Array.isArray(res.queue)) {
        state.queue = res.queue;
        state.dlGroups = res.queue.map(e => ({
          queueId: e.id,
          slug: e.slug,
          title: e.title,
          episodes: e.episodes,
          status: e.status,
          error: e.error,
          epItems: Array.isArray(e.episodeItems) ? e.episodeItems : [],
        }));
      }
      if (res && typeof res.queueHold === "boolean") {
        const hasCfQueueError = (state.queue || []).some(e =>
          isCloudflareError(e.error) ||
          (Array.isArray(e.episodeItems) && e.episodeItems.some(i => isCloudflareError(i.error)))
        );
        setQueueHold(res.queueHold, hasCfQueueError);
      }
      renderQueuePanel();
      updateQueueCardButtons();
      renderDlGroups();
      updateDlOverall();
      updateMainActionButton();
    }
    if (res && res.message) toast(res.message, fallbackOk || "ok");
    else if (fallbackErr) toast(fallbackErr, fallbackOk || "ok");
  }

  function queueAnime(slug, title, audio = "") {
    if (!slug) return;
    const titleLower = (title || "").toLowerCase();
    const isDubTitle = titleLower.includes("(dub)") || titleLower.includes("[dub]") || titleLower.includes(" dub");
    const effAudio = audio || (isDubTitle ? "eng" : "");
    const payload = { slug, title: title || slug };
    if (effAudio) payload.audio = effAudio;
    api.post("/api/queue", payload).then(res => {
      applyQueueResponse(res);
    }).catch(e => toast("Queue failed: " + e.message, "error"));
  }

  function unqueueAnime(slug) {
    if (!slug) return;
    api.post("/api/queue/remove", { slug }).then(res => {
      applyQueueResponse(res);
    }).catch(e => toast("Unqueue failed: " + e.message, "error"));
  }

  function handleQueueCardToggle(btn) {
    const slug = btn.dataset.queueSlug;
    const title = btn.dataset.queueTitle;
    const audio = btn.dataset.queueAudio || "";
    if (isQueued(slug)) unqueueAnime(slug);
    else queueAnime(slug, title, audio);
  }

  function queueCurrentSelection() {
    if (!state.selectedSlug) { toast("Select an anime first", "warn"); return; }
    const titleLower = (state.selectedTitle || "").toLowerCase();
    const isDubTitle = titleLower.includes("(dub)") || titleLower.includes("[dub]") || titleLower.includes(" dub");
    const audioVal = $("optAudio")?.value?.trim() || "";
    const effectiveAudio = audioVal || (state.audioFilter === "dub" || isDubTitle ? "eng" : state.audioFilter === "sub" ? "jpn" : "");
    const payload = {
      slug: state.selectedSlug,
      title: state.selectedTitle,
      episodes: state.episodesSelected.length ? compressEpisodes(state.episodesSelected) : "*",
      resolution: $("optResolution").value.trim(),
      audio: effectiveAudio,
      replace: $("optReplace").checked,
      listOnly: $("optListOnly").checked,
    };
    api.post("/api/queue", payload).then(res => {
      applyQueueResponse(res);
    }).catch(e => toast("Queue failed: " + e.message, "error"));
  }

  /* ─────────────────────────────────────────────────────────────────
   *  downloads activity & episode management
   * ───────────────────────────────────────────────────────────────── */

  function buildDlDomCache(container) {
    const cache = new Map();
    const groupNodes = container.querySelectorAll(".dl-group[data-queue-id]");
    groupNodes.forEach(groupEl => {
      const queueId = String(groupEl.dataset.queueId || "");
      const epMap = new Map();
      groupEl.querySelectorAll(".dl-ep[data-ep-id]").forEach(epEl => {
        epMap.set(String(epEl.dataset.epId || ""), {
          epEl,
          fill: epEl.querySelector(".progress-fill"),
          detailsEl: epEl.querySelector(".dl-ep-details"),
          metaEl: epEl.querySelector(".dl-ep-meta"),
          ctrlEl: epEl.querySelector(".dl-ep-ctrl"),
          sig: "",
        });
      });
      cache.set(queueId, {
        groupEl,
        collapseBtn: groupEl.querySelector("[data-group-collapse]"),
        statusWrap: groupEl.querySelector(".dl-group-status"),
        progTextEl: groupEl.querySelector(".dl-group-progress-text"),
        progPctEl: groupEl.querySelector(".dl-group-progress-pct"),
        barFill: groupEl.querySelector(".dl-group-bar-fill"),
        toggleBtn: groupEl.querySelector("[data-group-toggle]"),
        groupSig: "",
        eps: epMap,
      });
    });
    state.dlDomCache = cache;
  }

  const DL_DEFAULT_WINDOW = 60;

  function selectVisibleDlItems(epItems, limit) {
    if (epItems.length <= limit) return epItems;
    const picked = new Set();
    for (let i = 0; i < epItems.length && picked.size < limit; i++) {
      const s = epItems[i].status;
      if (s === "downloading" || s === "paused" || s === "failed") picked.add(i);
    }
    for (let i = 0; i < epItems.length && picked.size < limit; i++) {
      if (epItems[i].status === "queued") picked.add(i);
    }
    for (let i = epItems.length - 1; i >= 0 && picked.size < limit; i--) {
      picked.add(i);
    }
    return epItems.filter((_, idx) => picked.has(idx));
  }

  function renderDlGroups() {
    const container = $("dlGroups");
    const empty = $("dlEmpty");
    if (!container) return;

    const groups = state.dlGroups || [];
    if (!groups.length) {
      container.innerHTML = "";
      container.dataset.renderedStructure = "";
      if (state.dlDomCache) state.dlDomCache.clear();
      if (empty) empty.classList.remove("hidden");
      return;
    }
    if (empty) empty.classList.add("hidden");

    state.dlExpandedLimits = state.dlExpandedLimits || {};
    const groupVis = groups.map(g => {
      const epItems = g.epItems || [];
      const limit = state.dlExpandedLimits[g.queueId] || DL_DEFAULT_WINDOW;
      return selectVisibleDlItems(epItems, limit);
    });

    const structureKey = groups.map((g, gi) => `${g.queueId}:${(g.epItems || []).length}:${groupVis[gi].map(e => e.epId).join(",")}`).join("|");
    if (container.dataset.renderedStructure === structureKey && state.dlDomCache && state.dlDomCache.size === groups.length) {
      groups.forEach((group, gi) => {
        const cached = state.dlDomCache.get(String(group.queueId));
        if (!cached) return;
        const { groupEl, collapseBtn, statusWrap, progTextEl, progPctEl, barFill, toggleBtn, eps } = cached;
        const isDownloading = group.status === "downloading";
        const isPaused = group.status === "paused";
        const isFailed = group.status === "failed";
        const isCollapsed = Boolean(state.collapsedGroups?.[group.queueId]);
        const epItems = group.epItems || [];
        const visibleItems = groupVis[gi];
        const prog = computeSeriesProgress(group);
        const progText = seriesProgressText(group.status || "queued", prog);
        const fillClass = seriesProgressFillClass(group.status || "queued", prog);

        let hasPendingOrPaused = false;
        let allPendingPausedOrFailed = true;
        for (const ep of epItems) {
          if (ep.status === "queued" || ep.status === "paused" || ep.status === "downloading" || ep.status === "failed") {
            hasPendingOrPaused = true;
            if (ep.status === "queued" || ep.status === "downloading") {
              allPendingPausedOrFailed = false;
            }
          }
        }
        const itemsPaused = hasPendingOrPaused ? allPendingPausedOrFailed : isPaused;
        const allPaused = itemsPaused || (Boolean(state.queueHold) && !isDownloading);
        const groupSig = `${group.status}|${group.error || ""}|${isCollapsed}|${Boolean(state.queueHold)}|${progText}|${prog.pct}|${fillClass}|${allPaused}`;

        if (cached.groupSig !== groupSig) {
          cached.groupSig = groupSig;
          groupEl.classList.toggle("is-downloading", isDownloading);
          groupEl.classList.toggle("is-paused", isPaused);
          groupEl.classList.toggle("is-failed", isFailed);
          groupEl.classList.toggle("is-collapsed", isCollapsed);
          if (collapseBtn) {
            collapseBtn.setAttribute("aria-expanded", String(!isCollapsed));
            collapseBtn.title = isCollapsed ? "Expand episodes" : "Collapse episodes";
          }
          if (statusWrap) {
            const badgeHtml = queueStatusBadge(group.status, group.error);
            if (statusWrap.dataset.badge !== badgeHtml) {
              statusWrap.dataset.badge = badgeHtml;
              statusWrap.innerHTML = badgeHtml;
            }
          }
          if (progTextEl && progTextEl.textContent !== progText) progTextEl.textContent = progText;
          const pctStr = `${prog.pct}%`;
          if (progPctEl && progPctEl.textContent !== pctStr) progPctEl.textContent = pctStr;
          if (barFill) {
            barFill.style.width = pctStr;
            barFill.className = `dl-group-bar-fill ${fillClass}`.trim();
          }
          if (toggleBtn) {
            const expected = allPaused ? "▶ Resume all" : "⏸ Pause all";
            if (toggleBtn.textContent.trim() !== expected) toggleBtn.textContent = expected;
            toggleBtn.title = allPaused ? "Resume all episodes" : "Pause all episodes";
          }
        }

        visibleItems.forEach(ep => {
          const epNode = eps.get(String(ep.epId));
          if (!epNode) return;
          const isEpActive = ep.status === "downloading";
          const isEpDone = ep.status === "done";
          const isEpPaused = ep.status === "paused";
          const isEpFailed = ep.status === "failed";
          const heldQueued = Boolean(state.queueHold) && ep.status === "queued";
          const epPct = Math.max(0, Math.min(100, Math.round(ep.percent || 0)));
          const epSig = `${ep.status}|${epPct}|${ep.speed || ""}|${ep.eta || ""}|${ep.size || ""}|${heldQueued}|${ep.error || ""}`;
          if (epNode.sig === epSig) return;
          epNode.sig = epSig;

          const { epEl, fill, detailsEl, metaEl, ctrlEl } = epNode;
          epEl.classList.toggle("is-active", isEpActive);
          epEl.classList.toggle("is-done", isEpDone);
          epEl.classList.toggle("is-failed", isEpFailed);

          if (fill) {
            fill.style.width = isEpDone ? "100%" : `${epPct}%`;
            fill.classList.toggle("is-paused", isEpPaused || heldQueued);
          }

          if (detailsEl) {
            let details = "";
            if (isEpDone) {
              details = `<span>100%</span>` + (ep.size ? `<span>${escapeHtml(ep.size)}</span>` : "");
            } else if (isEpActive) {
              const spdEta = [ep.speed ? `⚡ ${escapeHtml(ep.speed)}` : "", ep.eta ? `⏱ ${escapeHtml(ep.eta)}` : ""].filter(Boolean).join(" · ");
              details = `<span>${epPct}%</span>` + (spdEta ? `<span>${spdEta}</span>` : "");
            } else if ((isEpPaused || heldQueued) && (epPct > 0 || ep.size)) {
              details = (epPct > 0 ? `<span>${epPct}%</span>` : "") + (ep.size ? `<span>${escapeHtml(ep.size)}</span>` : "");
            }
            if (detailsEl.innerHTML !== details) detailsEl.innerHTML = details;
          }

          if (metaEl) {
            let statusPill = "";
            if (isEpDone) statusPill = `<span class="badge ok">✓ Done</span>`;
            else if (isEpActive) statusPill = `<span class="badge ok" style="animation: queuePulse 1.8s infinite;">Downloading</span>`;
            else if (isEpPaused || heldQueued) statusPill = `<span class="badge" style="background: rgba(245, 158, 11, 0.15); color: #f59e0b; border-color: rgba(245, 158, 11, 0.3);">Paused</span>`;
            else if (isEpFailed) statusPill = `<span class="badge err" title="${escapeHtml(ep.error || "Failed")}">✗ Failed</span>`;
            else statusPill = `<span class="badge">Queued</span>`;
            if (metaEl.innerHTML !== statusPill) metaEl.innerHTML = statusPill;
          }

          if (ctrlEl) {
            const key = `${ep.status}:${isEpActive}:${heldQueued}`;
            if (ctrlEl.dataset.key !== key) {
              ctrlEl.dataset.key = key;
              let ctrlHtml = "";
              if (isEpActive) {
                ctrlHtml = `<button class="btn btn-ghost btn-sm btn-icon" data-ep-pause="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Pause episode">⏸</button>`;
              } else if (isEpPaused || isEpFailed || heldQueued) {
                ctrlHtml = `<button class="btn btn-ghost btn-sm btn-icon" data-ep-resume="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Start / resume episode">▶</button>`;
                if (heldQueued) {
                  ctrlHtml += `<button class="btn btn-ghost btn-sm btn-icon" data-ep-move-up="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Move up in priority">↑</button>`;
                }
              } else if (ep.status === "queued") {
                ctrlHtml = `
                  <button class="btn btn-ghost btn-sm btn-icon" data-ep-pause="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Pause episode">⏸</button>
                  <button class="btn btn-ghost btn-sm btn-icon" data-ep-move-up="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Move up in priority">↑</button>
                `;
              }
              ctrlHtml += `<button class="btn btn-ghost btn-sm btn-icon" data-ep-remove="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Remove episode">✕</button>`;
              ctrlEl.innerHTML = ctrlHtml;
            }
          }
        });
      });
      return;
    }

    const prevScroll = container.scrollTop;
    container.dataset.renderedStructure = structureKey;
    state.collapsedGroups = state.collapsedGroups || {};
    container.innerHTML = groups.map((group, gi) => {
      const isDownloading = group.status === "downloading";
      const isPaused = group.status === "paused";
      const isFailed = group.status === "failed";
      const isCollapsed = Boolean(state.collapsedGroups[group.queueId]);
      const epItems = group.epItems || [];
      const visibleItems = groupVis[gi];
      const prog = computeSeriesProgress(group);
      const progText = seriesProgressText(group.status || "queued", prog);
      const fillClass = seriesProgressFillClass(group.status || "queued", prog);
      const pendingOrPaused = epItems.filter(e => ["queued", "paused", "downloading", "failed"].includes(e.status));
      const itemsPaused = pendingOrPaused.length > 0
        ? pendingOrPaused.every(e => e.status === "paused" || e.status === "failed")
        : group.status === "paused";
      const allPaused = itemsPaused || (Boolean(state.queueHold) && group.status !== "downloading");

      let epsHtml = visibleItems.map(ep => {
        const isEpActive = ep.status === "downloading";
        const isEpDone = ep.status === "done";
        const isEpPaused = ep.status === "paused";
        const isEpFailed = ep.status === "failed";
        const heldQueued = Boolean(state.queueHold) && ep.status === "queued";
        const isEpQueued = ep.status === "queued" && !heldQueued;
        const epPct = Math.max(0, Math.min(100, Math.round(ep.percent || 0)));

        let statusPill = "";
        let details = "";
        if (isEpDone) {
          statusPill = `<span class="badge ok">✓ Done</span>`;
          details = `<span>100%</span>` + (ep.size ? `<span>${escapeHtml(ep.size)}</span>` : "");
        } else if (isEpActive) {
          statusPill = `<span class="badge ok" style="animation: queuePulse 1.8s infinite;">Downloading</span>`;
          const spdEta = [ep.speed ? `⚡ ${escapeHtml(ep.speed)}` : "", ep.eta ? `⏱ ${escapeHtml(ep.eta)}` : ""].filter(Boolean).join(" · ");
          details = `<span>${epPct}%</span>` + (spdEta ? `<span>${spdEta}</span>` : "");
        } else if (isEpPaused || heldQueued) {
          statusPill = `<span class="badge" style="background: rgba(245, 158, 11, 0.15); color: #f59e0b; border-color: rgba(245, 158, 11, 0.3);">Paused</span>`;
          if (epPct > 0 || ep.size) {
            details = (epPct > 0 ? `<span>${epPct}%</span>` : "") + (ep.size ? `<span>${escapeHtml(ep.size)}</span>` : "");
          }
        } else if (isEpFailed) {
          statusPill = `<span class="badge err" title="${escapeHtml(ep.error || "Failed")}">✗ Failed</span>`;
        } else {
          statusPill = `<span class="badge">Queued</span>`;
        }

        let ctrlHtml = "";
        const ctrlKey = `${ep.status}:${isEpActive}:${heldQueued}`;
        if (isEpActive) {
          ctrlHtml = `<button class="btn btn-ghost btn-sm btn-icon" data-ep-pause="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Pause episode">⏸</button>`;
        } else if (isEpPaused || isEpFailed || heldQueued) {
          ctrlHtml = `<button class="btn btn-ghost btn-sm btn-icon" data-ep-resume="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Start / resume episode">▶</button>`;
          if (heldQueued) {
            ctrlHtml += `<button class="btn btn-ghost btn-sm btn-icon" data-ep-move-up="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Move up in priority">↑</button>`;
          }
        } else if (isEpQueued) {
          ctrlHtml = `
            <button class="btn btn-ghost btn-sm btn-icon" data-ep-pause="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Pause episode">⏸</button>
            <button class="btn btn-ghost btn-sm btn-icon" data-ep-move-up="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Move up in priority">↑</button>
          `;
        }
        ctrlHtml += `<button class="btn btn-ghost btn-sm btn-icon" data-ep-remove="${escapeHtml(ep.epId)}" data-queue-id="${group.queueId}" title="Remove episode">✕</button>`;

        return `
          <div class="dl-ep ${isEpActive ? "is-active" : ""} ${isEpDone ? "is-done" : ""} ${isEpFailed ? "is-failed" : ""}" data-ep-id="${escapeHtml(ep.epId)}">
            <div class="dl-ep-label">${escapeHtml(ep.label || ("EP " + ep.epId))}</div>
            <div class="dl-ep-bar">
              <div class="progress-track">
                <div class="progress-fill ${isEpPaused || heldQueued ? "is-paused" : ""}" style="width: ${isEpDone ? 100 : epPct}%;"></div>
              </div>
              <div class="dl-ep-details">${details}</div>
            </div>
            <div class="dl-ep-meta">
              ${statusPill}
            </div>
            <div class="dl-ep-ctrl" data-key="${escapeHtml(ctrlKey)}">
              ${ctrlHtml}
            </div>
          </div>
        `;
      }).join("");

      if (epItems.length > visibleItems.length) {
        const remainingCount = epItems.length - visibleItems.length;
        epsHtml += `<button class="btn btn-ghost btn-sm" data-group-more="${group.queueId}" style="width: 100%; margin-top: 2px;">Show ${Math.min(100, remainingCount)} more (${visibleItems.length}/${epItems.length} episodes shown)</button>`;
      }

      return `
        <div class="dl-group ${isDownloading ? "is-downloading" : ""} ${isPaused ? "is-paused" : ""} ${isFailed ? "is-failed" : ""} ${isCollapsed ? "is-collapsed" : ""}" data-queue-id="${group.queueId}">
          <div class="dl-group-head">
            <div class="dl-group-title-row">
              <div class="dl-group-title" title="${escapeHtml(group.title || group.slug)}">${escapeHtml(group.title || group.slug)}</div>
              <button class="btn btn-ghost btn-sm dl-group-collapse-btn" data-group-collapse="${group.queueId}" title="${isCollapsed ? "Expand episodes" : "Collapse episodes"}" aria-expanded="${!isCollapsed}" aria-label="${isCollapsed ? "Expand episodes" : "Collapse episodes"}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>
              </button>
            </div>
            <div class="dl-group-controls">
              <div class="dl-group-status">
                ${queueStatusBadge(group.status, group.error)}
              </div>
              <div class="dl-group-actions">
                <button class="btn btn-ghost btn-sm" data-group-toggle="${group.queueId}" title="${allPaused ? "Resume all episodes" : "Pause all episodes"}">
                  ${allPaused ? "▶ Resume all" : "⏸ Pause all"}
                </button>
                <button class="btn btn-ghost btn-sm" data-group-cancel="${group.queueId}" title="Cancel and remove anime from queue">
                  ✕ Cancel
                </button>
              </div>
            </div>
          </div>
          <div class="dl-group-progress">
            <div class="dl-group-progress-head">
              <span class="dl-group-progress-text">${escapeHtml(progText)}</span>
              <span class="dl-group-progress-pct">${prog.pct}%</span>
            </div>
            <div class="dl-group-bar">
              <div class="dl-group-bar-fill ${fillClass}" style="width: ${prog.pct}%;"></div>
            </div>
          </div>
          <div class="dl-eps">
            ${epsHtml || `<div style="padding: 10px; font-size: 11.5px; color: var(--text-faint); text-align: center;">Episodes will appear once catalog resolves...</div>`}
          </div>
        </div>
      `;
    }).join("");
    container.scrollTop = prevScroll;
    buildDlDomCache(container);
  }

  function updateDlOverall() {
    const groups = state.dlGroups || [];
    let total = 0;
    let done = 0;
    let active = null;
    let activeCount = 0;
    let activeGroup = null;
    let queuedEpsCount = 0;
    let hasQueuedGroup = false;
    let hasPaused = false;
    let hasCfErr = false;
    let overallSum = 0;

    for (const g of groups) {
      if (g.status === "downloading") activeGroup = g;
      else if (g.status === "queued") hasQueuedGroup = true;
      else if (g.status === "paused") hasPaused = true;
      if ((g.status === "paused" || g.status === "failed") && isCloudflareError(g.error)) hasCfErr = true;

      const items = g.epItems || [];
      for (const ep of items) {
        total += 1;
        if (ep.status === "done") {
          done += 1;
          overallSum += 100;
        } else if (ep.status === "skipped") {
          overallSum += 100;
        } else if (ep.status === "downloading") {
          if (!active) active = ep;
          activeCount += 1;
          queuedEpsCount += 1;
          overallSum += Math.max(0, Math.min(100, typeof ep.percent === "number" ? ep.percent : 0));
        } else if (ep.status === "paused") {
          hasPaused = true;
          overallSum += Math.max(0, Math.min(100, typeof ep.percent === "number" ? ep.percent : 0));
          if (!hasCfErr && isCloudflareError(ep.error)) hasCfErr = true;
        } else if (ep.status === "queued") {
          queuedEpsCount += 1;
        } else if (ep.status === "failed") {
          if (!hasCfErr && isCloudflareError(ep.error)) hasCfErr = true;
        }
      }
    }

    const hasDownloading = Boolean(active || activeGroup);
    const hasQueued = queuedEpsCount > 0 || hasQueuedGroup;
    const allPausedState = !hasDownloading && !hasQueued && (Boolean(state.job?.paused) || Boolean(state.queueHold) || hasPaused);

    const label = $("dlOverallLabel");
    const pct = $("dlOverallPercent");
    const fill = $("dlOverallFill");
    const eps = $("dlOverallEps");
    const spd = $("dlOverallSpeed");

    if (!groups.length) {
      if (label) label.textContent = "No active downloads";
      if (pct) pct.textContent = "";
      if (fill) fill.style.width = "0%";
      if (eps) eps.textContent = "";
      if (spd) spd.textContent = "";
      return;
    }

    const overallPct = total > 0 ? Math.max(0, Math.min(100, Math.round(overallSum / total))) : 0;
    if (fill) {
      fill.style.width = `${overallPct}%`;
      fill.classList.toggle("is-paused", allPausedState);
    }
    if (pct) pct.textContent = `${overallPct}%`;

    if (active) {
      const epDesc = activeCount > 1
        ? `${activeCount} episodes simultaneously`
        : (active.label || ("EP " + active.epId));
      if (label) label.textContent = `Downloading ${activeGroup?.title || "anime"} · ${epDesc}`;
      const speedStr = active.speed ? `⚡ ${active.speed}` : (state.job?.progress?.speed ? `⚡ ${state.job.progress.speed}` : "");
      const etaStr = active.eta ? `⏱ ETA ${active.eta}` : (state.job?.progress?.eta ? `⏱ ETA ${state.job.progress.eta}` : "");
      if (spd) spd.textContent = [speedStr, etaStr].filter(Boolean).join(" · ");
    } else if (activeGroup) {
      if (label) label.textContent = `Preparing ${activeGroup.title || "anime"}...`;
      if (spd) spd.textContent = "Starting";
    } else if (allPausedState) {
      if (label) {
        label.textContent = hasCfErr
          ? "Cloudflare verification required"
          : (state.queueHold ? "Queue paused" : "Downloads paused");
      }
      if (spd) spd.textContent = hasCfErr ? "⚠ Solve Cloudflare" : "⏸ Paused";
    } else if (done === total && total > 0) {
      if (label) label.textContent = "All downloads completed";
      if (spd) spd.textContent = "✓ Completed";
    } else {
      const queuedGroupsCount = groups.filter(g => g.status === "queued").length;
      if (label) label.textContent = queuedEpsCount > 0
        ? `${queuedEpsCount} episode(s) queued`
        : `${queuedGroupsCount || groups.length} anime in queue`;
      if (spd) spd.textContent = "Queued";
    }

    if (eps) eps.textContent = total > 0 ? `📦 ${done}/${total} episodes completed` : `${groups.length} anime in queue`;
  }

  function hasPausedDownloads() {
    if (state.job && state.job.paused) return true;
    if (state.queueHold) return true;
    return (state.queue || []).some(e =>
      e.status === "paused" ||
      (Array.isArray(e.episodeItems) && e.episodeItems.some(i => i.status === "paused"))
    );
  }

  function updateProgressUI() {
    updateActionBarVisibility();
    if (!state.job || !state.job.running) {
      if (state.job?.paused || hasPausedDownloads()) {
        updatePill("paused");
      } else if (state.job?.exitCode === 0) {
        updatePill("done");
      } else if (state.job?.exitCode !== null && state.job?.exitCode !== undefined && !state.job?.stopped) {
        updatePill("error");
      } else {
        updatePill("idle");
      }
      return;
    }
    updatePill(state.job.paused ? "paused" : "running");
  }

  function updateEpStatus() {
    const el = $("epStatus");
    if (!el) return;
    if (!state.job) {
      if (state.epStatusKey !== "") {
        state.epStatusKey = "";
        el.innerHTML = "";
      }
      return;
    }
    const ep = state.job.episodes || {};
    const completed = ep.completed || [];
    const failed = ep.failed || [];
    const key = [completed.length, completed[completed.length - 1] || "", failed.length, failed[failed.length - 1] || "", ep.current || ""].join("|");
    if (key === state.epStatusKey) return;
    state.epStatusKey = key;
    const MAX_CHIPS = 60;
    const chips = [];
    const omitted = Math.max(0, completed.length - MAX_CHIPS);
    if (omitted > 0) chips.push(`<span class="ep-chip">+${omitted} earlier ✓</span>`);
    completed.slice(-MAX_CHIPS).forEach(e => chips.push(`<span class="ep-chip">E${escapeHtml(e)} ✓</span>`));
    failed.slice(-MAX_CHIPS).forEach(e => chips.push(`<span class="ep-chip failed">E${escapeHtml(e)} ✗</span>`));
    if (ep.current && !completed.includes(ep.current)) chips.push(`<span class="ep-chip">E${escapeHtml(ep.current)} ↻</span>`);
    el.innerHTML = chips.join("");
  }

  function updatePlaylistBlock() {
    const playlists = state.job?.playlists || [];
    if (!state.job || !playlists.length) {
      if (state.playlistKey !== "") {
        state.playlistKey = "";
        $("playlistBlock").classList.add("hidden");
      }
      return;
    }
    const key = playlists.join("\n");
    if (key === state.playlistKey) return;
    state.playlistKey = key;
    $("playlistBlock").classList.remove("hidden");
    $("playlistList").innerHTML = playlists.map((u) => `
      <div class="playlist-item">
        <code>${escapeHtml(u)}</code>
        <button class="btn btn-ghost btn-sm" data-copy="${escapeHtml(u)}" title="Copy">Copy</button>
      </div>
    `).join("");
    $$(".playlist-item button", $("playlistList")).forEach(btn => btn.onclick = () => copyToClip(btn.dataset.copy, "Playlist copied"));
  }

  function copyToClip(text, msg) {
    navigator.clipboard.writeText(text);
    toast(msg, "ok");
  }

  function updatePill(st) {
    const el = $("statusPill"), txt = $("statusText");
    el.dataset.state = st;
    switch (st) {
      case "running": txt.textContent = "Running"; break;
      case "paused": txt.textContent = "Paused"; break;
      case "done": txt.textContent = "Done"; break;
      case "error": txt.textContent = "Error"; break;
      default: txt.textContent = "Idle";
    }
  }

  function findPausedGroupForSelected() {
    if (!state.selectedSlug) return null;
    return (state.queue || []).find(g =>
      g.slug === state.selectedSlug &&
      (
        g.status === "paused" ||
        (state.queueHold && g.status === "queued") ||
        (g.status !== "downloading" &&
          Array.isArray(g.episodeItems) &&
          g.episodeItems.some(i => i.status === "paused"))
      )
    ) || null;
  }

  function selectionMatchesPausedGroup(pausedGroup) {
    const selected = state.episodesSelected || [];
    if (!selected.length) return true;
    const epItems = pausedGroup?.epItems || pausedGroup?.episodeItems || [];
    if (!epItems.length) return true;
    const queuedIds = new Set(epItems.map(i => String(i.epId)));
    return selected.every(id => queuedIds.has(String(id)));
  }

  function updateMainActionButton() {
    const selectedGroup = state.selectedSlug
      ? (state.queue || []).find(g => g.slug === state.selectedSlug) || null
      : null;
    const isActiveJobSlug = Boolean(
      state.job &&
      (state.job.running || state.job.paused) &&
      state.job.anime?.slug &&
      state.job.anime.slug === state.selectedSlug
    );
    const isActivelyDownloading = Boolean(
      state.job &&
      state.job.running &&
      state.job.anime?.slug === state.selectedSlug &&
      !state.job.paused &&
      (!selectedGroup || selectedGroup.status === "downloading")
    );
    const pausedGroup = findPausedGroupForSelected();
    const isJobPaused = Boolean(
      isActiveJobSlug && (state.job.paused || selectedGroup?.status === "paused" || state.queueHold)
    );
    const hasRunningJob = Boolean(state.job && state.job.running);
    const count = state.episodesSelected ? state.episodesSelected.length : 0;

    const stopBtn = $("stopBtn");
    const startBtn = $("startBtn");
    if (!startBtn) return;

    if (isActivelyDownloading) {
      if (stopBtn) stopBtn.disabled = false;
      startBtn.disabled = false;
      startBtn.textContent = "Pause";
    } else if ((isJobPaused || pausedGroup) && selectionMatchesPausedGroup(pausedGroup)) {
      if (stopBtn) stopBtn.disabled = !hasRunningJob;
      startBtn.disabled = false;
      startBtn.textContent = "Resume";
    } else {
      if (stopBtn) stopBtn.disabled = !hasRunningJob;
      startBtn.disabled = count === 0;
      if (count === 0) {
        startBtn.textContent = "Download";
      } else {
        startBtn.textContent = `Download (${count})`;
      }
    }
  }

  function handleState(msg) {
    applyJob(msg);
    if (typeof msg.logSeq === "number") state.logSeq = msg.logSeq;
    updateProgressUI();
    updateMainActionButton();
  }

  function handleDone(msg) {
    handleState(msg);
    if (msg.paused) return;
    const key = `${msg.startedAt || ""}:${msg.exitCode}:${msg.finishedAt || ""}`;
    if (state.lastDoneJob === key) return;
    state.lastDoneJob = key;
    if (msg.stopped) {
      toast("Download stopped", "warn");
    } else {
      const ok = msg.exitCode === 0;
      toast(ok ? "Download finished" : "Download failed (exit " + msg.exitCode + ")", ok ? "ok" : "error");
    }
  }

  function logMatchesFilter(level) {
    return state.logFilter === "all" || level === state.logFilter;
  }

  function applyLogFilter() {
    $$(".log-line", $("logs")).forEach(line => {
      line.style.display = logMatchesFilter(line.dataset.level) ? "" : "none";
    });
  }

  function handleLog(entry) {
    if (!entry || typeof entry.text !== "string") return;
    const seq = Number(entry.seq);
    if (Number.isFinite(seq)) {
      // EventSource is ordered; compare against the newest sequence instead of
      // scanning the DOM for a duplicate on every high-frequency log line.
      if (seq <= state.lastLogSeq) return;
      state.lastLogSeq = seq;
      state.logSeq = Math.max(state.logSeq, seq);
      if (seq > (state.bootLogSeq || 0) && (entry.level === "error" || entry.level === "warn")) {
        noteApiError(entry.text);
      }
    }
    logQueue.push(entry);
    if (logQueue.length > MAX_QUEUED_LOGS) {
      logQueue.splice(0, logQueue.length - MAX_QUEUED_LOGS);
    }
    if (logFrame === null) logFrame = requestAnimationFrame(flushLogQueue);
  }

  function flushLogQueue() {
    logFrame = null;
    if (!logQueue.length) return;
    const batch = logQueue.length > MAX_LOG_LINES
      ? logQueue.slice(-MAX_LOG_LINES)
      : logQueue;
    logQueue = [];
    const logs = $("logs");
    const fragment = document.createDocumentFragment();
    for (const entry of batch) {
      const level = entry.level || "plain";
      const div = document.createElement("div");
      div.className = `log-line ${level}`;
      div.dataset.seq = entry.seq ?? "";
      div.dataset.level = level;
      const time = document.createElement("span");
      time.className = "log-time";
      time.textContent = fmtTime((entry.ts ?? entry.time ?? Date.now() / 1000) * 1000);
      const text = document.createElement("span");
      text.className = "log-text";
      text.textContent = entry.text;
      div.append(time, text);
      div.style.display = logMatchesFilter(level) ? "" : "none";
      fragment.appendChild(div);
    }
    logs.appendChild(fragment);
    // Older lines are intentionally discarded. Keeping every progress line
    // makes a long batch progressively slower and eventually freezes the tab.
    while (logs.childElementCount > MAX_LOG_LINES) {
      logs.firstElementChild.remove();
    }
    if (state.autoscroll) logs.scrollTop = logs.scrollHeight;
  }

  function startJob() {
    if (!state.selectedSlug) { toast("Select an anime first", "warn"); return; }
    if (window.AndroidBridge && typeof window.AndroidBridge.hasStoragePermission === "function") {
      if (!window.AndroidBridge.hasStoragePermission()) {
        const banner = $("storagePermissionBanner");
        if (banner) banner.classList.remove("hidden");
      }
    }
    const episodes = state.episodesSelected.length ? compressEpisodes(state.episodesSelected) : "*";
    const titleLower = (state.selectedTitle || "").toLowerCase();
    const isDubTitle = titleLower.includes("(dub)") || titleLower.includes("[dub]") || titleLower.includes(" dub");
    const audioVal = $("optAudio")?.value?.trim() || "";
    const effectiveAudio = audioVal || (state.audioFilter === "dub" || isDubTitle ? "eng" : state.audioFilter === "sub" ? "jpn" : "");
    const payload = {
      slug: state.selectedSlug,
      title: state.selectedTitle,
      episodes,
      resolution: $("optResolution").value.trim(),
      audio: effectiveAudio,
      concurrent_fragments: clampFragments(state.config.concurrent_fragments),
      concurrent_episodes: clampConcurrentEpisodes(state.config.concurrent_episodes),
      replace: $("optReplace").checked,
      listOnly: $("optListOnly").checked,
      debug: $("optDebug").checked,
    };
    api.post("/api/run", payload).then(res => {
      applyJob(res.job);
      state.lastDoneJob = "";
      if (res.queued) {
        toast(res.message || `'${state.selectedTitle || state.selectedSlug}' added to downloads — will start after current finishes`, "ok");
      } else {
        toast(`Download started for '${state.selectedTitle || state.selectedSlug}'`, "ok");
      }
      // Remove the previous job's lines, but keep any new lines that the SSE
      // stream already delivered while this request was in flight.
      const clearThrough = Number(res.job?.logSeq || 0);
      logQueue = logQueue.filter(entry => Number(entry.seq || 0) > clearThrough);
      state.lastLogSeq = Math.max(state.lastLogSeq, clearThrough);
      $$(".log-line", $("logs")).forEach(line => {
        if (Number(line.dataset.seq || 0) <= clearThrough) line.remove();
      });
      updateMainActionButton();
      toggleActivityPanel(true);
    }).catch(e => toast("Start failed: " + e.message, "error"));
  }

  function pauseJob() {
    const btn = $("startBtn");
    if (btn && btn.dataset.busy === "1") return;
    if (btn) setBusy(btn, true);
    api.post("/api/pause", {}).then(res => {
      if (res && res.job) applyJob(res.job);
      updateProgressUI();
      updateMainActionButton();
      const hasMoreQueued = (state.queue || []).some(e => e.status === "queued");
      toast(hasMoreQueued ? "Current download paused — starting next queued anime" : "Download paused", "warn");
    }).catch(e => toast("Pause failed: " + e.message, "error"))
      .finally(() => { if (btn) setBusy(btn, false); });
  }

  function resumeJob() {
    const btn = $("startBtn");
    if (btn && btn.dataset.busy === "1") return;
    if (btn) setBusy(btn, true);
    api.post("/api/resume", {}).then(res => {
      if (res && res.job) applyJob(res.job);
      updateProgressUI();
      updateMainActionButton();
      if (res && res.resumed === false) {
        toast("Nothing paused to resume", "warn");
      } else {
        toast("Download resumed", "ok");
      }
    }).catch(e => toast("Resume failed: " + e.message, "error"))
      .finally(() => { if (btn) setBusy(btn, false); });
  }

  function handleMainAction() {
    const selectedGroup = state.selectedSlug
      ? (state.queue || []).find(g => g.slug === state.selectedSlug) || null
      : null;
    const isActiveJobSlug = Boolean(
      state.job &&
      (state.job.running || state.job.paused) &&
      state.job.anime?.slug &&
      state.job.anime.slug === state.selectedSlug
    );
    const isActivelyDownloading = Boolean(
      state.job &&
      state.job.running &&
      state.job.anime?.slug === state.selectedSlug &&
      !state.job.paused &&
      (!selectedGroup || selectedGroup.status === "downloading")
    );

    if (isActivelyDownloading) {
      pauseJob();
      return;
    }

    const pausedGroup = findPausedGroupForSelected();
    const isJobPaused = Boolean(
      isActiveJobSlug && (state.job.paused || selectedGroup?.status === "paused" || state.queueHold)
    );

    if ((isJobPaused || pausedGroup) && selectionMatchesPausedGroup(pausedGroup)) {
      if (pausedGroup && pausedGroup.status !== "paused" && state.queueHold) {
        api.post("/api/queue/resume", {}).then(res => {
          applyQueueResponse(res, "ok", "Download resumed");
        }).catch(e => toast("Resume failed: " + e.message, "error"));
      } else if (pausedGroup) {
        api.post("/api/queue/group/resume", { queueId: pausedGroup.id }).then(res => {
          applyQueueResponse(res, "ok", "Download resumed");
        }).catch(e => toast("Resume failed: " + e.message, "error"));
      } else {
        resumeJob();
      }
      return;
    }

    startJob();
  }

  function stopJob() {
    api.post("/api/stop", {}).then(res => {
      if (res && res.job) applyJob(res.job);
      updateProgressUI();
      updateMainActionButton();
    }).catch(e => toast("Stop failed: " + e.message, "error"));
  }

  /* ─────────────────────────────────────────────────────────────────
   *  tab navigation
   * ───────────────────────────────────────────────────────────────── */

  function updateActionBarVisibility() {
    const isJobActive = Boolean(state.job && (state.job.running || state.job.paused));
    const show = isJobActive || (state.activeTab || "browse") === "episodes";
    const bar = document.querySelector(".actionbar");
    if (bar) {
      bar.classList.toggle("hidden", !show);
    }
  }

  function showTab(name) {
    if (name === "downloads" || name === "queue") {
      name = "downloads";
      if (window.innerWidth <= 900) {
        toggleActivityPanel(true);
      }
    }
    if (name !== "browse" && state.catalogObserver) {
      state.catalogObserver.disconnect();
      state.catalogObserver = null;
    } else if (name === "browse" && !state.catalogObserver) {
      if (state.searchMode === "recent" && $("recentSentinel")) {
        setupRecentObserver(state.recentItems || []);
      } else if ($("catalogSentinel")) {
        setupCatalogObserver(filteredCatalog(), state.searchMode === "local");
      }
    }
    // Track tab history for back button navigation
    if (state.activeTab !== name) {
      state.tabHistory.push(state.activeTab);
      // Limit history size
      if (state.tabHistory.length > 20) state.tabHistory.shift();
      state.activeTab = name;
    }
    $$(".panel").forEach(p => p.classList.toggle("is-active", p.id === "panel-" + name || (name === "downloads" && (p.id === "panel-downloads" || p.id === "panel-queue"))));
    $$(".tab").forEach(t => t.classList.toggle("is-active", t.dataset.tab === name || (name === "downloads" && (t.dataset.tab === "downloads" || t.dataset.tab === "queue"))));
    updateActionBarVisibility();
    updateMainActionButton();
  }

  /* ─────────────────────────────────────────────────────────────────
   *  boot / initial load
   * ───────────────────────────────────────────────────────────────── */

  async function loadInitialState() {
    try {
      const init = await api.get("/api/state");
      state.config = normalizeConfig(init.config);
      state.deps = init.dependencies;
      state.localCatalog = init.catalog?.items ?? [];
      state.catalogLimit = CATALOG_PAGE_SIZE;
      renderSettings();
      renderCatalog();

      applyJob(init.job);
      if (init.job?.logSeq !== undefined) {
        state.logSeq = init.job.logSeq;
        state.bootLogSeq = Number(init.job.logSeq || 0);
      }
      updateProgressUI();
      updateMainActionButton();

      // At first start (no cf_clearance yet), keep Solve Cloudflare red so the
      // user solves Cloudflare first; otherwise keep it green unless a CF error arises.
      const autoSolveOnLaunch = (localStorage.getItem("paheflow_auto_solve_cf_on_launch") ?? "false") !== "false";
      if (!state.config.cfConfigured) {
        highlightSolveCfButton("needed");
        if (autoSolveOnLaunch) {
          openCfSolverModal();
        }
      } else {
        highlightSolveCfButton("solved");
        void checkConnectionAndUpdateUI().then((connected) => {
          if (!connected && autoSolveOnLaunch) {
            openCfSolverModal();
          }
        });
      }
      startConnectionKeepalive();
      void checkAppUpdates(true);
    } catch (e) {
      toast("Failed to load initial state: " + e.message, "error");
    }
  }

  function toggleActivityPanel(forceState = null) {
    const isMobile = window.innerWidth <= 900;
    if (forceState !== null) {
      state.activityVisible = forceState;
    } else {
      state.activityVisible = !state.activityVisible;
    }

    if (isMobile) {
      document.body.classList.toggle("show-mobile-activity", state.activityVisible);
      document.body.classList.remove("activity-hidden");
      const layout = $("layout");
      if (layout) layout.classList.remove("activity-hidden");
    } else {
      document.body.classList.remove("show-mobile-activity");
      document.body.classList.toggle("activity-hidden", !state.activityVisible);
      const layout = $("layout");
      if (layout) layout.classList.toggle("activity-hidden", !state.activityVisible);
    }

    const btn = $("toggleActivity");
    if (btn) {
      btn.classList.toggle("is-active", state.activityVisible);
      btn.title = state.activityVisible ? "Hide activity panel" : "Show activity panel";
      btn.setAttribute("aria-expanded", String(state.activityVisible));
    }
  }
  window.toggleActivityPanel = toggleActivityPanel;

  function toggleLogsDrawer(forceState = null) {
    const drawer = $("logsDrawer");
    if (!drawer) return;
    if (forceState !== null) {
      state.logsDrawerOpen = Boolean(forceState);
    } else {
      state.logsDrawerOpen = !state.logsDrawerOpen;
    }
    drawer.classList.toggle("is-open", state.logsDrawerOpen);
    drawer.setAttribute("aria-hidden", String(!state.logsDrawerOpen));
  }
  window.toggleLogsDrawer = toggleLogsDrawer;

  // Handle back button/gesture - returns action taken:
  // "handled" - back was handled (closed panel, went back in tab history, or web history)
  // "exit" - no more history, app should show exit confirmation
  function handleBackPress() {
    // 0. Close logs drawer if open
    if (state.logsDrawerOpen) {
      toggleLogsDrawer(false);
      return "handled";
    }

    // 1. Close mobile activity panel if open
    const isMobile = window.innerWidth <= 900;
    if (isMobile && document.body.classList.contains("show-mobile-activity")) {
      toggleActivityPanel(false);
      return "handled";
    }

    // 2. Close any open modals
    const modals = document.querySelectorAll(".modal-overlay:not(.hidden), .dialog-overlay:not(.hidden)");
    if (modals.length > 0) {
      modals.forEach(m => m.classList.add("hidden"));
      return "handled";
    }

    // 3. Go back in tab history if available
    if (state.tabHistory.length > 1) {
      const previousTab = state.tabHistory[state.tabHistory.length - 2];
      state.tabHistory.pop();
      state.activeTab = previousTab;
      showTab(previousTab);
      return "handled";
    }

    // 4. Check if WebView can go back (handled by Android side via webView.canGoBack())
    // We'll return "webview" to let Android handle web navigation
    return "webview";
  }

  window.handleBackPress = handleBackPress;

  /* ─────────────────────────────────────────────────────────────────
   *  bindings
   * ───────────────────────────────────────────────────────────────── */

  function bind() {
    // tabs
    $$(".tab").forEach(btn => btn.onclick = () => showTab(btn.dataset.tab));

    // delegated clicks for results list
    const resultsList = $("resultsList");
    if (resultsList) {
      resultsList.addEventListener("click", (e) => {
        const queueBtn = e.target.closest(".queue-btn");
        if (queueBtn) {
          handleQueueCardToggle(queueBtn);
          return;
        }
        const card = e.target.closest(".result");
        if (!card) return;
        if (card.classList.contains("recent")) {
          selectRecentEpisode(card.dataset.session, card.dataset.title, card.dataset.ep, card.dataset.audio);
        } else if (card.dataset.slug) {
          selectAnime(card.dataset.slug);
        }
      });
    }

    // delegated clicks for the queue list
    const queueList = $("queueList");
    if (queueList) {
      queueList.addEventListener("click", (e) => {
        const removeBtn = e.target.closest("[data-unqueue]");
        if (removeBtn) unqueueAnime(removeBtn.dataset.unqueue);
      });
    }

    // delegated clicks for dlGroups (Seal/YTDLnis-style downloads manager)
    const dlGroups = $("dlGroups");
    if (dlGroups) {
      dlGroups.addEventListener("click", async (e) => {
        const pauseBtn = e.target.closest("[data-ep-pause]");
        if (pauseBtn) {
          if (pauseBtn.disabled || pauseBtn.dataset.busy === "1") return;
          const queueId = Number(pauseBtn.dataset.queueId);
          const epId = pauseBtn.dataset.epPause;
          setBusy(pauseBtn, true);
          try {
            const res = await api.post("/api/queue/ep/pause", { queueId, epId });
            applyQueueResponse(res);
          } catch (err) {
            toast("Failed to pause episode: " + err.message, "error");
          } finally {
            setBusy(pauseBtn, false);
          }
          return;
        }

        const resumeBtn = e.target.closest("[data-ep-resume]");
        if (resumeBtn) {
          if (resumeBtn.disabled || resumeBtn.dataset.busy === "1") return;
          const queueId = Number(resumeBtn.dataset.queueId);
          const epId = resumeBtn.dataset.epResume;
          setBusy(resumeBtn, true);
          try {
            const res = await api.post("/api/queue/ep/resume", { queueId, epId });
            applyQueueResponse(res);
          } catch (err) {
            toast("Failed to resume episode: " + err.message, "error");
          } finally {
            setBusy(resumeBtn, false);
          }
          return;
        }

        const removeBtn = e.target.closest("[data-ep-remove]");
        if (removeBtn) {
          if (removeBtn.disabled || removeBtn.dataset.busy === "1") return;
          const queueId = Number(removeBtn.dataset.queueId);
          const epId = removeBtn.dataset.epRemove;
          setBusy(removeBtn, true);
          try {
            const res = await api.post("/api/queue/ep/remove", { queueId, epId });
            applyQueueResponse(res);
          } catch (err) {
            toast("Failed to remove episode: " + err.message, "error");
          } finally {
            setBusy(removeBtn, false);
          }
          return;
        }

        const moveUpBtn = e.target.closest("[data-ep-move-up]");
        if (moveUpBtn) {
          if (moveUpBtn.disabled || moveUpBtn.dataset.busy === "1") return;
          const queueId = Number(moveUpBtn.dataset.queueId);
          const epId = moveUpBtn.dataset.epMoveUp;
          setBusy(moveUpBtn, true);
          try {
            const res = await api.post("/api/queue/ep/move-up", { queueId, epId });
            applyQueueResponse(res);
          } catch (err) {
            toast("Failed to move episode: " + err.message, "error");
          } finally {
            setBusy(moveUpBtn, false);
          }
          return;
        }

        const moreGroupBtn = e.target.closest("[data-group-more]");
        if (moreGroupBtn) {
          const queueId = Number(moreGroupBtn.dataset.groupMore);
          state.dlExpandedLimits = state.dlExpandedLimits || {};
          state.dlExpandedLimits[queueId] = (state.dlExpandedLimits[queueId] || DL_DEFAULT_WINDOW) + 100;
          renderDlGroups();
          return;
        }

        const collapseGroupBtn = e.target.closest("[data-group-collapse]");
        if (collapseGroupBtn) {
          const queueId = Number(collapseGroupBtn.dataset.groupCollapse);
          state.collapsedGroups = state.collapsedGroups || {};
          const next = !state.collapsedGroups[queueId];
          state.collapsedGroups[queueId] = next;
          const groupEl = collapseGroupBtn.closest(".dl-group");
          if (groupEl) groupEl.classList.toggle("is-collapsed", next);
          const label = next ? "Expand episodes" : "Collapse episodes";
          collapseGroupBtn.title = label;
          collapseGroupBtn.setAttribute("aria-label", label);
          collapseGroupBtn.setAttribute("aria-expanded", String(!next));
          return;
        }

        const toggleGroupBtn = e.target.closest("[data-group-toggle]");
        if (toggleGroupBtn) {
          if (toggleGroupBtn.disabled || toggleGroupBtn.dataset.busy === "1") return;
          const queueId = Number(toggleGroupBtn.dataset.groupToggle);
          const group = (state.dlGroups || []).find(g => g.queueId === queueId);
          const epItems = group?.epItems || [];
          const pendingOrPaused = epItems.filter(i => ["queued", "paused", "downloading", "failed"].includes(i.status));
          const itemsPaused = pendingOrPaused.length > 0
            ? pendingOrPaused.every(i => i.status === "paused" || i.status === "failed")
            : group?.status === "paused";
          const allPaused = itemsPaused || (Boolean(state.queueHold) && group?.status !== "downloading");
          const endpoint = allPaused ? "/api/queue/group/resume" : "/api/queue/group/pause";
          setBusy(toggleGroupBtn, true);
          try {
            const res = await api.post(endpoint, { queueId });
            applyQueueResponse(res);
          } catch (err) {
            toast("Failed to update anime: " + err.message, "error");
          } finally {
            setBusy(toggleGroupBtn, false);
          }
          return;
        }

        const cancelGroupBtn = e.target.closest("[data-group-cancel]");
        if (cancelGroupBtn) {
          if (cancelGroupBtn.disabled || cancelGroupBtn.dataset.busy === "1") return;
          const queueId = Number(cancelGroupBtn.dataset.groupCancel);
          setBusy(cancelGroupBtn, true);
          try {
            const res = await api.post("/api/queue/remove", { queueId });
            applyQueueResponse(res);
          } catch (err) {
            toast("Failed to cancel anime: " + err.message, "error");
          } finally {
            setBusy(cancelGroupBtn, false);
          }
          return;
        }
      });
    }

    // delegated clicks for episode grid
    const epGrid = $("epGrid");
    if (epGrid) {
      epGrid.addEventListener("click", (e) => {
        const el = e.target.closest(".ep");
        if (!el) return;
        const ep = el.dataset.ep;
        if (ep) toggleEpisode(ep);
      });
    }

    // search
    $("searchBtn").onclick = doSearch;
    $("searchInput").addEventListener("keydown", e => { if (e.key === "Enter") doSearch(); });
    $("searchInput").addEventListener("input", debounce(() => {
      if (state.searchMode === "local") renderCatalog();
    }, 150));
    $("clearSearch").onclick = () => { $("searchInput").value = ""; setCatalogMode("local"); };
    $$("#resultModes .seg").forEach(btn => btn.onclick = () => setCatalogMode(btn.dataset.mode));
    $("refreshCatalog").onclick = refreshCatalog;

    // episodes
    $("reloadEpisodes").onclick = () => loadEpisodes(state.selectedSlug, 1, state.audioFilter, null, true);
    $("epFilter").addEventListener("input", debounce(() => { state.epFilter = $("epFilter").value; state.epGridLimit = 120; renderEpGrid(); }));
    $$("#epAudioSegmented .seg").forEach(btn => {
      btn.onclick = () => {
        const audio = btn.dataset.audio || "";
        if (state.audioFilter === audio) return;
        state.audioFilter = audio;
        const displayList = getDisplayEpisodes();
        const validIds = new Set(displayList.map(e => epId(e.episode)));
        state.episodesSelected = state.episodesSelected.filter(id => validIds.has(id));
        syncAudioControlUI();
        renderEpGrid();
        loadEpisodes(state.selectedSlug, 1, audio);
      };
    });
    $$(".toolbar-buttons [data-ep]").forEach(btn => {
      btn.onclick = () => {
        switch (btn.dataset.ep) {
          case "all": selectAll(); break;
          case "none": selectNone(); break;
          case "invert": invertSelection(); break;
          case "range": selectRange(); break;
          case "latest": selectLatest(); break;
        }
      };
    });

    // options
    $("optResolution").onchange = () => {
      // Keep both selects on real source pairs: choosing a resolution narrows
      // the audio list, and an unavailable audio resets to Default.
      const audio = renderAudioOptions($("optResolution").value, $("optAudio").value);
      renderResolutionOptions(audio, $("optResolution").value);
      renderEpGrid();
      updateEpSelectionUI();
      updateOptionHints();
      updateActionSummary();
      updateCommandPreview();
    };
    $("optAudio").onchange = () => {
      const chosen = $("optAudio").value;
      let newFilter = "";
      if (chosen === "eng") newFilter = "dub";
      else if (chosen === "jpn") newFilter = "sub";

      if (state.audioFilter !== newFilter) {
        state.audioFilter = newFilter;
        const displayList = getDisplayEpisodes();
        const validIds = new Set(displayList.map(e => epId(e.episode)));
        state.episodesSelected = state.episodesSelected.filter(id => validIds.has(id));
        syncAudioControlUI();
        renderEpGrid();
        loadEpisodes(state.selectedSlug, 1, newFilter);
      }
      // Choosing audio narrows resolutions; an unavailable resolution resets
      // to Auto so the selected audio track is preserved.
      const resolution = renderResolutionOptions($("optAudio").value, $("optResolution").value);
      renderAudioOptions(resolution, $("optAudio").value);
      updateOptionHints();
      updateActionSummary();
      updateCommandPreview();
    };
    try {
      const savedReplace = localStorage.getItem("animepahe_replace");
      if (savedReplace !== null) {
        $("optReplace").checked = savedReplace === "true";
      }
    } catch (_) {}
    $("optReplace").onchange = () => {
      try {
        localStorage.setItem("animepahe_replace", String($("optReplace").checked));
      } catch (_) {}
      updateActionSummary();
      updateCommandPreview();
    };
    $("optListOnly").onchange = updateCommandPreview;
    $("optDebug").onchange = updateCommandPreview;
    $("probeOptions").onclick = () => probeOptions(state.options?.episode || state.episodes[0]?.episode || 1);

    // command
    $("copyCommand").onclick = () => copyToClip($("commandPreview").textContent, "Command copied");

    // settings
    $("saveConfig").onclick = saveConfig;
    $("reloadConfig").onclick = reloadConfig;
    $("testConnection").onclick = testConnection;
    $("copyConfig").onclick = copyConfig;
    if ($("clearLogs")) $("clearLogs").onclick = clearLogs;
    $("cfgFragMinus").onclick = () => { $("cfgFrag").value = Math.max(1, clampFragments($("cfgFrag").value) - 1); };
    $("cfgFragPlus").onclick = () => { $("cfgFrag").value = Math.min(64, clampFragments($("cfgFrag").value) + 1); };
    $("cfgFrag").onchange = () => { $("cfgFrag").value = clampFragments($("cfgFrag").value); };
    if ($("cfgEpMinus")) $("cfgEpMinus").onclick = () => { $("cfgEp").value = Math.max(1, clampConcurrentEpisodes($("cfgEp").value) - 1); };
    if ($("cfgEpPlus")) $("cfgEpPlus").onclick = () => { $("cfgEp").value = Math.min(8, clampConcurrentEpisodes($("cfgEp").value) + 1); };
    if ($("cfgEp")) $("cfgEp").onchange = () => { $("cfgEp").value = clampConcurrentEpisodes($("cfgEp").value); };
    $("toggleCf").onclick = () => { const i = $("cfgCf"); i.type = i.type === "password" ? "text" : "password"; $("toggleCf").textContent = i.type === "password" ? "Show" : "Hide"; };
    $("pasteCf").onclick = async () => {
      try {
        const text = await navigator.clipboard.readText();
        if (!text.trim()) { toast("Clipboard is empty", "warn"); return; }
        $("cfgCf").value = text.trim();
        toast("Cookie pasted — click Save configuration", "ok");
      } catch (e) {
        toast("Clipboard access denied — paste with Ctrl+V instead", "warn");
        $("cfgCf").focus();
      }
    };
    $("clearCf").onclick = clearCookie;
    if ($("autoDetectCf")) $("autoDetectCf").onclick = autoDetectCookie;
    if ($("setupAutoDetect")) $("setupAutoDetect").onclick = autoDetectCookie;
    if ($("topbarSolveCf")) $("topbarSolveCf").onclick = openCfSolverModal;
    if ($("bannerSolveCookie")) $("bannerSolveCookie").onclick = openCfSolverModal;
    if ($("cfStartSolverBtn")) $("cfStartSolverBtn").onclick = startCfSolver;
    if ($("cfCancelSolverBtn")) $("cfCancelSolverBtn").onclick = closeCfSolverModal;
    if ($("shutdownBtnTop")) $("shutdownBtnTop").onclick = openShutdownModal;
    if ($("shutdownBtnSettings")) $("shutdownBtnSettings").onclick = openShutdownModal;
    if ($("confirmShutdownBtn")) $("confirmShutdownBtn").onclick = performShutdown;
    if ($("cancelShutdownBtn")) $("cancelShutdownBtn").onclick = closeShutdownModal;
    const shutdownModal = $("shutdownModal");
    if (shutdownModal) {
      shutdownModal.onclick = (e) => {
        if (e.target === shutdownModal) closeShutdownModal();
      };
    }
    $("browseDownloadDir").onclick = browseDownloadDir;
    $("resetDownloadDir").onclick = resetDownloadDir;
    $("cfgDownloadDir").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void applyDownloadDirInput();
      }
    });
    $("uaPreset").onchange = (e) => { if (e.target.value) $("cfgUa").value = e.target.value; };
    $("useBrowserUa").onclick = useBrowserUa;
    $("setupUseBrowserUa").onclick = useBrowserUa;
    $("setupFocusCookie").onclick = focusCookieField;
    $("setupSaveTest").onclick = setupSaveAndTest;

    // activity
    const toggleBtn = $("toggleActivity");
    if (toggleBtn) {
      toggleBtn.onclick = () => toggleActivityPanel();
      toggleBtn.classList.toggle("is-active", state.activityVisible);
      toggleBtn.setAttribute("aria-expanded", String(state.activityVisible));
    }
    const statusPill = $("statusPill");
    if (statusPill) {
      statusPill.onclick = () => toggleActivityPanel();
      statusPill.style.cursor = "pointer";
    }
    const closeBtn = $("closeActivity");
    if (closeBtn) {
      closeBtn.onclick = () => toggleActivityPanel(false);
    }
    if ($("logsDrawerBtn")) $("logsDrawerBtn").onclick = () => toggleLogsDrawer(true);
    if ($("closeLogsDrawer")) $("closeLogsDrawer").onclick = () => toggleLogsDrawer(false);
    if ($("logsDrawerBackdrop")) $("logsDrawerBackdrop").onclick = () => toggleLogsDrawer(false);
    if ($("openLogsSettings")) $("openLogsSettings").onclick = () => toggleLogsDrawer(true);
    $$(".log-filters .chip").forEach(btn => btn.onclick = () => {
      state.logFilter = btn.dataset.level;
      $$(".log-filters .chip").forEach(b => b.classList.toggle("is-active", b === btn));
      applyLogFilter();
    });
    $("autoscroll").onchange = e => { state.autoscroll = e.target.checked; };
    $("clearLogsTop").onclick = clearLogs;
    $("copyLogs").onclick = copyLogs;
    $("copyPlaylists").onclick = () => copyToClip(state.job?.playlists?.join("\n") || "", "All playlist links copied");

    // actions
    $("startBtn").onclick = handleMainAction;
    $("stopBtn").onclick = stopJob;
    if ($("queueSelectionBtn")) $("queueSelectionBtn").onclick = queueCurrentSelection;
    $("queueHoldBtn").onclick = () => {
      const btn = $("queueHoldBtn");
      if (btn && btn.dataset.busy === "1") return;
      if (btn) setBusy(btn, true);
      const allPausedNoActive = (state.queue || []).length > 0 &&
        state.queue.every(e => e.status === "paused" || e.status === "failed");
      const url = (state.queueHold || allPausedNoActive) ? "/api/queue/resume" : "/api/queue/pause";
      api.post(url, {})
        .then(res => applyQueueResponse(res))
        .catch(e => toast("Queue update failed: " + e.message, "error"))
        .finally(() => { if (btn) setBusy(btn, false); });
    };
    $("queueResumeBtn").onclick = () => {
      const btn = $("queueResumeBtn");
      if (btn && btn.dataset.busy === "1") return;
      if (btn) setBusy(btn, true);
      api.post("/api/queue/resume", {}).then(res => {
        applyQueueResponse(res);
        toast("Queue resumed", "ok");
      }).catch(e => toast("Queue resume failed: " + e.message, "error"))
        .finally(() => { if (btn) setBusy(btn, false); });
    };
    $("queueClearBtn").onclick = () => {
      api.post("/api/queue/clear", {}).then(res => applyQueueResponse(res, "info")).catch(e => toast("Clear failed: " + e.message, "error"));
    };

    // copy slug
    $("copySlug").onclick = () => { if (state.selectedSlug) copyToClip(state.selectedSlug, "Slug copied"); };

    // cookie banner
    $("bannerSettings").onclick = () => showTab("settings");
    $("bannerClose").onclick = () => $("cookieBanner").classList.add("hidden");

    // storage permission banner
    if ($("grantStoragePermBtn")) {
      $("grantStoragePermBtn").onclick = () => {
        if (window.AndroidBridge && typeof window.AndroidBridge.requestStoragePermission === "function") {
          window.AndroidBridge.requestStoragePermission();
        }
      };
    }
    if ($("storagePermClose")) {
      $("storagePermClose").onclick = () => {
        sessionStorage.setItem("storage_banner_dismissed", "1");
        const banner = $("storagePermissionBanner");
        if (banner) banner.classList.add("hidden");
      };
    }
    checkAndroidStoragePermission();

    // auto update banner & modal
    if ($("btnUpdateNow")) {
      $("btnUpdateNow").onclick = () => openUpdateModal(latestUpdateInfo);
    }
    if ($("updateBannerClose")) {
      $("updateBannerClose").onclick = () => {
        if (latestUpdateInfo) {
          sessionStorage.setItem("paheflow_update_dismissed_" + latestUpdateInfo.latest_version, "1");
        }
        hideUpdateBanner();
      };
    }
    if ($("closeUpdateModalBtn")) {
      $("closeUpdateModalBtn").onclick = closeUpdateModal;
    }
    if ($("dismissUpdateModalBtn")) {
      $("dismissUpdateModalBtn").onclick = closeUpdateModal;
    }
    if ($("confirmUpdateBtn")) {
      $("confirmUpdateBtn").onclick = performAppUpdate;
    }
    if ($("btnCheckUpdates")) {
      $("btnCheckUpdates").onclick = () => checkAppUpdates(false);
    }

    // keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      const tag = document.activeElement?.tagName || "";
      if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(tag)) {
        e.preventDefault();
        $("searchInput").focus();
        $("searchInput").select();
      } else if (e.key === "Escape") {
        if (state.logsDrawerOpen) {
          e.preventDefault();
          toggleLogsDrawer(false);
          return;
        }
        if (document.activeElement === $("searchInput")) {
          $("searchInput").value = "";
          setCatalogMode("local");
        }
      }
    });
  }

  /* ─────────────────────────────────────────────────────────────────
   *  helpers
   * ───────────────────────────────────────────────────────────────── */

  function setBusy(btn, busy) {
    if (!btn) return;
    btn.disabled = busy;
    btn.dataset.busy = busy ? "1" : "";
  }

  /* ─────────────────────────────────────────────────────────────────
   *  theme picker — presentation only
   *
   *  Sets data-theme on <html> and remembers the choice. Reads and writes
   *  nothing else: no app state, no API calls, no event interference.
   * ───────────────────────────────────────────────────────────────── */

  function initThemePicker() {
    const select = $("themeSelect");
    if (!select) return;
    const KEY = "apgui-theme";
    let saved = null;
    try { saved = localStorage.getItem(KEY); } catch (e) { /* storage unavailable */ }
    if (saved && [...select.options].some(o => o.value === saved)) select.value = saved;
    const apply = () => { document.documentElement.dataset.theme = select.value || "midnight"; };
    select.addEventListener("change", () => {
      apply();
      try { localStorage.setItem(KEY, select.value); } catch (e) { /* storage unavailable */ }
    });
    apply();
  }

  /* ─────────────────────────────────────────────────────────────────
   *  go
   * ───────────────────────────────────────────────────────────────── */

  // Track if cookie-synced handler is already running to prevent duplicate execution
  let cookieSyncedHandling = false;

  window.addEventListener("animepahe-cookie-synced", async () => {
    if (cookieSyncedHandling) return;
    cookieSyncedHandling = true;
    try {
      const init = await api.get("/api/state");
      state.config = normalizeConfig(init.config);
      renderSettings();
    } catch (_) {}
    markConnectionHealthy();
    closeCfSolverModal();
    showConnectedStatusPill();
    toast("Cloudflare credentials updated!", "ok");

    // Auto-resume queue if paused due to Cloudflare verification
    const hasPausedCf = (state.queue || []).some(e =>
      isCloudflareError(e.error) ||
      (Array.isArray(e.episodeItems) && e.episodeItems.some(i => isCloudflareError(i.error)))
    );
    if (hasPausedCf || (state.queueHold && (state.queue || []).length > 0)) {
      try {
        const res = await api.post("/api/queue/resume", {});
        applyQueueResponse(res);
        toast("Cloudflare solved! Resuming downloads…", "ok");
      } catch (_) {}
    }

    if (state.selectedSlug) {
      loadEpisodes(state.selectedSlug, state.epPage, state.audioFilter);
    } else if (state.searchMode === "recent") {
      loadRecentReleases(1, false);
    } else if (state.searchMode === "remote" && $("searchInput").value.trim()) {
      doSearch();
    }
    cookieSyncedHandling = false;
  });

  bind();
  fillUAPresets();
  initEventSource();
  initThemePicker();
  loadInitialState();
})();
