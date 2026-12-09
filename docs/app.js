(() => {
  'use strict';

  const REPO_API = 'https://api.github.com/repos/sumon317/paheflow/releases/latest';
  const RELEASES_FALLBACK = 'https://github.com/sumon317/paheflow/releases/latest';

  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const canAnimate = () => typeof window.anime === 'function' && !prefersReducedMotion;

  const SCREENSHOTS = [
    {
      src: 'screenshots/screenshot-01.jpg',
      category: 'browse',
      categoryLabel: 'Browse',
      title: 'Catalog & Discovery',
      desc: '6,623 indexed titles available offline with instant A–Z filtering and direct site search.',
    },
    {
      src: 'screenshots/screenshot-04.jpg',
      category: 'browse',
      categoryLabel: 'Browse',
      title: 'Recent Releases',
      desc: 'Browse the latest airing episodes with thumbnails, Sub/Dub tags, and one-tap series queueing.',
    },
    {
      src: 'screenshots/screenshot-05.jpg',
      category: 'browse',
      categoryLabel: 'Browse',
      title: 'Live Site Search',
      desc: 'Query AnimePahe directly with cover art, episode counts, release years, and MAL scores.',
    },
    {
      src: 'screenshots/screenshot-06.jpg',
      category: 'browse',
      categoryLabel: 'Browse',
      title: 'Episode Selection',
      desc: 'Filter episodes by Sub or Dub and select ranges, latest releases, or inverted batches in one tap.',
    },
    {
      src: 'screenshots/screenshot-02.jpg',
      category: 'cloudflare',
      categoryLabel: 'Cloudflare',
      title: 'Cloudflare Setup',
      desc: 'Launch in-app verification, auto-detect cookies, or paste cf_clearance manually with instant testing.',
    },
    {
      src: 'screenshots/screenshot-03.jpg',
      category: 'cloudflare',
      categoryLabel: 'Cloudflare',
      title: 'In-App WebView Solver',
      desc: 'Verifies the AnimePahe API session inside the solver before saving cf_clearance automatically.',
    },
    {
      src: 'screenshots/screenshot-07.jpg',
      category: 'downloads',
      categoryLabel: 'Downloads',
      title: 'Download Queue & Controls',
      desc: 'Track active progress, promote or pause individual episodes, and manage crash-safe queues.',
    },
    {
      src: 'screenshots/screenshot-08.jpg',
      category: 'downloads',
      categoryLabel: 'Downloads',
      title: 'Download Statistics',
      desc: 'Inspect all-time, daily, monthly, and yearly download totals alongside peak and average speeds.',
    },
    {
      src: 'screenshots/screenshot-09.jpg',
      category: 'settings',
      categoryLabel: 'Settings',
      title: 'Midnight Theme',
      desc: 'Cinema obsidian dark theme paired with saved Cloudflare clearance status and quick actions.',
    },
    {
      src: 'screenshots/screenshot-10.jpg',
      category: 'settings',
      categoryLabel: 'Settings',
      title: 'Daylight Theme',
      desc: 'High-contrast editorial light theme built for comfortable daytime browsing.',
    },
    {
      src: 'screenshots/screenshot-11.jpg',
      category: 'settings',
      categoryLabel: 'Settings',
      title: 'Sepia Theme',
      desc: 'Warm archival paper palette for reduced glare during long browsing sessions.',
    },
    {
      src: 'screenshots/screenshot-12.jpg',
      category: 'settings',
      categoryLabel: 'Settings',
      title: 'Storage & Concurrency',
      desc: 'Tune concurrent HLS fragments (1–64), simultaneous episodes (1–5), and custom download folders.',
    },
    {
      src: 'screenshots/screenshot-13.jpg',
      category: 'settings',
      categoryLabel: 'Settings',
      title: 'Native Runtime Status',
      desc: 'Pure-Rust downloader, stream assembler, WebView solver, and built-in update checker.',
    },
  ];

  const THEME_META = {
    midnight: {
      title: 'Midnight',
      note: 'Default cinema obsidian dark theme captured on Android',
      img: 'screenshots/screenshot-09.jpg',
      alt: 'PaheFlow Settings showing Midnight theme active',
    },
    daylight: {
      title: 'Daylight',
      note: 'Crisp editorial light theme captured on Android',
      img: 'screenshots/screenshot-10.jpg',
      alt: 'PaheFlow Settings showing Daylight theme active',
    },
    sepia: {
      title: 'Sepia',
      note: 'Warm archival paper theme captured on Android',
      img: 'screenshots/screenshot-11.jpg',
      alt: 'PaheFlow Settings showing Sepia theme active',
    },
    ink: {
      title: 'Ink OLED',
      note: 'True black OLED palette applied live to this page',
      img: 'screenshots/screenshot-09.jpg',
      alt: 'PaheFlow Settings dark interface preview with Ink OLED active',
    },
    nord: {
      title: 'Nord',
      note: 'Arctic cool slate palette applied live to this page',
      img: 'screenshots/screenshot-09.jpg',
      alt: 'PaheFlow Settings dark interface preview with Nord active',
    },
    rose: {
      title: 'Rose',
      note: 'Dusk crimson dark palette applied live to this page',
      img: 'screenshots/screenshot-09.jpg',
      alt: 'PaheFlow Settings dark interface preview with Rose active',
    },
  };

  /* ------------------------------------------------------------------------
     1. Hero Entrance & Stream SVG Choreography (anime.js)
     ------------------------------------------------------------------------ */
  function initHeroAnimations() {
    if (!canAnimate()) return;
    const anime = window.anime;

    const streamPaths = document.querySelectorAll('.hero-stream-svg .stream-line');
    if (streamPaths.length) {
      anime({
        targets: streamPaths,
        strokeDashoffset: [anime.setDashoffset, 0],
        easing: 'easeInOutSine',
        duration: 1500,
        delay: anime.stagger(220),
      });
    }

    const tl = anime.timeline({
      easing: 'easeOutExpo',
    });

    tl.add({
      targets: '.hero-stagger',
      translateY: [22, 0],
      opacity: [0, 1],
      duration: 720,
      delay: anime.stagger(90),
    }).add(
      {
        targets: '#heroPhoneDeck .phone-card',
        opacity: [0, 1],
        duration: 760,
        delay: anime.stagger(110),
      },
      '-=460',
    );
  }

  /* ------------------------------------------------------------------------
     2. Interactive 3-Phone Hero Deck (click any card to focus it)
     ------------------------------------------------------------------------ */
  function initHeroPhoneDeck() {
    const deck = document.getElementById('heroPhoneDeck');
    const caption = document.getElementById('heroStageCaption');
    if (!deck) return;

    const cards = Array.from(deck.querySelectorAll('.phone-card'));
    const captions = [
      'Download Statistics — 23.51 MB/s peak speed and persistent throughput history.',
      'Catalog & Discovery — 6,623 titles searchable offline. Click any screen to bring it forward.',
      'Episode Selection — Filter Sub/Dub and queue ranges in a single tap.',
    ];

    // Order stores [leftIndex, centerIndex, rightIndex]
    let order = [0, 1, 2];

    function getPositions() {
      const compact = window.innerWidth <= 720;
      const spread = compact ? 86 : 128;
      return {
        left: { x: -spread, y: 20, scale: compact ? 0.86 : 0.88, rotate: -5, z: 2 },
        center: { x: 0, y: 0, scale: 1.04, rotate: 0, z: 3 },
        right: { x: spread, y: 20, scale: compact ? 0.86 : 0.88, rotate: 5, z: 2 },
      };
    }

    function applyDeckLayout(animateNow) {
      const pos = getPositions();
      const slotMap = [
        { card: cards[order[0]], target: pos.left, focused: false },
        { card: cards[order[1]], target: pos.center, focused: true },
        { card: cards[order[2]], target: pos.right, focused: false },
      ];

      slotMap.forEach(({ card, target, focused }) => {
        card.style.zIndex = String(target.z);
        card.classList.toggle('is-focused', focused);
        card.style.filter = focused ? 'brightness(1)' : 'brightness(0.76)';

        if (animateNow && canAnimate()) {
          window.anime.remove(card);
          window.anime({
            targets: card,
            translateX: target.x,
            translateY: target.y,
            scale: target.scale,
            rotate: target.rotate,
            duration: 520,
            easing: 'easeOutQuint',
          });
        } else {
          card.style.transform = `translate3d(${target.x}px, ${target.y}px, 0) scale(${target.scale}) rotate(${target.rotate}deg)`;
        }
      });

      if (caption) {
        caption.textContent = captions[order[1]];
      }
    }

    cards.forEach((card, idx) => {
      card.addEventListener('click', () => {
        if (order[1] === idx) return;
        if (order[0] === idx) {
          order = [order[2], order[0], order[1]];
        } else {
          order = [order[1], order[2], order[0]];
        }
        applyDeckLayout(true);
      });
    });

    applyDeckLayout(false);
    window.addEventListener('resize', () => applyDeckLayout(false));
  }

  /* ------------------------------------------------------------------------
     3. KPI Tabular Counter Roll-Up (anime.js)
     ------------------------------------------------------------------------ */
  function initKpiCounters() {
    const strip = document.getElementById('kpiStrip');
    if (!strip || !canAnimate()) return;

    const items = Array.from(strip.querySelectorAll('[data-count-to]'));
    let fired = false;

    const run = () => {
      if (fired) return;
      fired = true;
      items.forEach((el, index) => {
        const target = Number(el.dataset.countTo || 0);
        const suffix = el.dataset.suffix || '';
        const format = el.dataset.format || 'int';
        const state = { val: 0 };

        window.anime({
          targets: state,
          val: target,
          duration: 1100,
          delay: index * 100,
          easing: 'easeOutExpo',
          update: () => {
            if (format === 'dec1') {
              el.textContent = `${state.val.toFixed(1)}${suffix}`;
            } else {
              el.textContent = `${Math.round(state.val).toLocaleString('en-US')}${suffix}`;
            }
          },
        });
      });
    };

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          run();
          observer.disconnect();
        }
      },
      { threshold: 0.25 },
    );

    observer.observe(strip);
  }

  /* ------------------------------------------------------------------------
     4. Interactive HLS Parallel Fragment Visualizer (anime.js)
     ------------------------------------------------------------------------ */
  function initHlsPipeline() {
    const grid = document.getElementById('hlsLaneGrid');
    const throughputLabel = document.getElementById('pipelineThroughput');
    const laneButtons = Array.from(document.querySelectorAll('[data-lanes]'));
    if (!grid) return;

    let activeAnimations = [];

    function renderLanes(count) {
      activeAnimations.forEach((anim) => anim.pause());
      activeAnimations = [];
      grid.innerHTML = '';

      for (let i = 1; i <= count; i++) {
        const lane = document.createElement('div');
        lane.className = 'hls-lane';

        const fill = document.createElement('div');
        fill.className = 'hls-lane-fill';

        const label = document.createElement('span');
        label.className = 'hls-lane-label';
        label.textContent = `seg_${String(i).padStart(2, '0')}.ts`;

        lane.appendChild(fill);
        lane.appendChild(label);
        grid.appendChild(lane);
      }

      if (throughputLabel) {
        throughputLabel.textContent = `${count} concurrent streams · MP4 mux ready`;
      }

      const fills = grid.querySelectorAll('.hls-lane-fill');
      if (canAnimate()) {
        const anim = window.anime({
          targets: fills,
          scaleX: [0, 1],
          opacity: [0.22, 0.55],
          duration: () => window.anime.random(950, 1750),
          delay: window.anime.stagger(75, { from: 'first' }),
          easing: 'easeInOutQuad',
          loop: true,
        });
        activeAnimations.push(anim);
      } else {
        fills.forEach((el) => {
          el.style.transform = 'scaleX(0.75)';
        });
      }
    }

    laneButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const lanes = Number(btn.dataset.lanes || 8);
        laneButtons.forEach((b) => b.classList.toggle('is-active', b === btn));
        renderLanes(lanes);
      });
    });

    renderLanes(8);
  }

  /* ------------------------------------------------------------------------
     5. Filterable Screenshot Gallery & Interactive Lightbox (anime.js)
     ------------------------------------------------------------------------ */
  function initGalleryAndLightbox() {
    const grid = document.getElementById('galleryGrid');
    const filterButtons = Array.from(document.querySelectorAll('[data-filter]'));
    const lightbox = document.getElementById('lightbox');
    const lightboxPanel = document.getElementById('lightboxPanel');
    const lightboxImg = document.getElementById('lightboxImg');
    const lightboxTitle = document.getElementById('lightboxTitle');
    const lightboxCounter = document.getElementById('lightboxCounter');
    const lightboxCaption = document.getElementById('lightboxCaption');
    const prevBtn = document.getElementById('lightboxPrev');
    const nextBtn = document.getElementById('lightboxNext');

    if (!grid) return;

    let currentList = SCREENSHOTS;
    let currentIndex = 0;
    let lastFocusedEl = null;

    function renderGallery(filter, animateEntries) {
      currentList =
        filter === 'all' ? SCREENSHOTS : SCREENSHOTS.filter((item) => item.category === filter);
      grid.innerHTML = '';

      currentList.forEach((shot, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'shot-card';
        btn.setAttribute('aria-label', `Inspect ${shot.title} screenshot`);

        btn.innerHTML = `
          <span class="shot-frame">
            <img src="${shot.src}" alt="${shot.title} — ${shot.desc}" referrerpolicy="no-referrer" loading="lazy" />
          </span>
          <span class="shot-meta">
            <span class="shot-kicker">${shot.categoryLabel}</span>
            <span class="shot-title">${shot.title}</span>
            <span class="shot-desc">${shot.desc}</span>
          </span>
        `;

        btn.addEventListener('click', () => openLightbox(idx, btn));
        grid.appendChild(btn);
      });

      if (animateEntries && canAnimate()) {
        window.anime({
          targets: grid.querySelectorAll('.shot-card'),
          translateY: [18, 0],
          opacity: [0, 1],
          duration: 420,
          delay: window.anime.stagger(35),
          easing: 'easeOutCubic',
        });
      }
    }

    function updateLightboxContent(direction) {
      const item = currentList[currentIndex];
      if (!item || !lightboxImg) return;

      lightboxImg.src = item.src;
      lightboxImg.alt = `${item.title} — ${item.desc}`;
      if (lightboxTitle) lightboxTitle.textContent = item.title;
      if (lightboxCounter) {
        lightboxCounter.textContent = `${currentIndex + 1} / ${currentList.length}`;
      }
      if (lightboxCaption) lightboxCaption.textContent = item.desc;

      if (direction && canAnimate()) {
        window.anime.remove(lightboxImg);
        window.anime({
          targets: lightboxImg,
          translateX: [direction * 24, 0],
          opacity: [0.45, 1],
          duration: 240,
          easing: 'easeOutQuad',
        });
      }
    }

    function openLightbox(index, triggerEl) {
      if (!lightbox) return;
      currentIndex = index;
      lastFocusedEl = triggerEl || document.activeElement;
      updateLightboxContent(0);
      lightbox.hidden = false;
      document.body.style.overflow = 'hidden';

      if (canAnimate() && lightboxPanel) {
        window.anime.remove(lightboxPanel);
        window.anime({
          targets: lightboxPanel,
          scale: [0.95, 1],
          opacity: [0, 1],
          duration: 240,
          easing: 'easeOutQuint',
        });
      }

      if (nextBtn) nextBtn.focus();
    }

    function closeLightbox() {
      if (!lightbox || lightbox.hidden) return;
      lightbox.hidden = true;
      document.body.style.overflow = '';
      if (lastFocusedEl && typeof lastFocusedEl.focus === 'function') {
        lastFocusedEl.focus();
      }
    }

    function stepLightbox(delta) {
      if (!currentList.length) return;
      currentIndex = (currentIndex + delta + currentList.length) % currentList.length;
      updateLightboxContent(delta);
    }

    filterButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const filter = btn.dataset.filter || 'all';
        filterButtons.forEach((b) => {
          const active = b === btn;
          b.classList.toggle('is-active', active);
          b.setAttribute('aria-selected', String(active));
        });
        renderGallery(filter, true);
      });
    });

    if (prevBtn) prevBtn.addEventListener('click', () => stepLightbox(-1));
    if (nextBtn) nextBtn.addEventListener('click', () => stepLightbox(1));

    document.querySelectorAll('[data-lightbox-close]').forEach((el) => {
      el.addEventListener('click', closeLightbox);
    });

    document.addEventListener('keydown', (event) => {
      if (!lightbox || lightbox.hidden) return;
      if (event.key === 'Escape') closeLightbox();
      else if (event.key === 'ArrowLeft') stepLightbox(-1);
      else if (event.key === 'ArrowRight') stepLightbox(1);
    });

    renderGallery('all', false);
  }

  /* ------------------------------------------------------------------------
     6. Live 6-Theme Switcher (applies real PaheFlow palette to the page)
     ------------------------------------------------------------------------ */
  function initThemeSwitcher() {
    const buttons = Array.from(document.querySelectorAll('[data-theme-pick]'));
    const frame = document.getElementById('themePreviewFrame');
    const img = document.getElementById('themePreviewImg');
    const titleEl = document.getElementById('themeCaptionTitle');
    const noteEl = document.getElementById('themeCaptionNote');
    if (!buttons.length) return;

    function selectTheme(themeKey) {
      const meta = THEME_META[themeKey];
      if (!meta) return;

      document.documentElement.setAttribute('data-theme', themeKey);

      buttons.forEach((btn) => {
        const active = btn.dataset.themePick === themeKey;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-checked', String(active));
      });

      if (img) {
        img.src = meta.img;
        img.alt = meta.alt;
      }
      if (titleEl) titleEl.textContent = meta.title;
      if (noteEl) noteEl.textContent = meta.note;

      if (canAnimate() && frame) {
        window.anime.remove(frame);
        window.anime({
          targets: frame,
          scale: [0.96, 1],
          opacity: [0.6, 1],
          duration: 320,
          easing: 'easeOutQuint',
        });
      }
    }

    buttons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.themePick || 'midnight';
        selectTheme(key);
      });
    });
  }

  /* ------------------------------------------------------------------------
     7. Platform Tabs, Copy Commands & Live GitHub Releases Hydration
     ------------------------------------------------------------------------ */
  function initDownloads() {
    const platformBtns = Array.from(document.querySelectorAll('[data-platform]'));
    const panels = Array.from(document.querySelectorAll('[data-panel]'));
    const heroCta = document.getElementById('heroPrimaryCta');
    const copyBtn = document.getElementById('copyCmdBtn');
    const sourceCommands = document.getElementById('sourceCommands');

    function activatePlatform(platform, animatePanel) {
      platformBtns.forEach((btn) => {
        const active = btn.dataset.platform === platform;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', String(active));
      });

      panels.forEach((panel) => {
        const active = panel.dataset.panel === platform;
        panel.hidden = !active;
        panel.classList.toggle('is-active', active);
        if (active && animatePanel && canAnimate()) {
          window.anime.remove(panel);
          window.anime({
            targets: panel,
            translateY: [10, 0],
            opacity: [0, 1],
            duration: 260,
            easing: 'easeOutCubic',
          });
        }
      });
    }

    platformBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        activatePlatform(btn.dataset.platform || 'android', true);
      });
    });

    // Auto-select visitor platform
    const ua = navigator.userAgent || '';
    if (/Android/i.test(ua)) {
      activatePlatform('android', false);
      if (heroCta) heroCta.textContent = 'Download for Android';
    } else if (/Windows/i.test(ua)) {
      activatePlatform('windows', false);
      if (heroCta) heroCta.textContent = 'Download for Windows';
    } else if (/Linux/i.test(ua)) {
      activatePlatform('linux', false);
    }

    // Copy build commands
    if (copyBtn && sourceCommands) {
      copyBtn.addEventListener('click', async () => {
        const text = sourceCommands.textContent || '';
        try {
          await navigator.clipboard.writeText(text);
          copyBtn.textContent = 'Copied';
          window.setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 1800);
        } catch {
          copyBtn.textContent = 'Select & Copy';
        }
      });
    }

    // Hydrate direct asset download links & sizes from latest GitHub Release
    hydrateLatestRelease();
  }

  function formatMegabytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function hydrateLatestRelease() {
    try {
      const res = await fetch(REPO_API, {
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) return;
      const release = await res.json();
      const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
      const releaseUrl = release.html_url || RELEASES_FALLBACK;
      const assets = Array.isArray(release.assets) ? release.assets : [];

      const heroVer = document.getElementById('heroVersionText');
      const releaseTag = document.getElementById('releaseTagLabel');
      const releaseDate = document.getElementById('releaseDateLabel');
      if (tag) {
        if (heroVer) heroVer.textContent = tag;
        if (releaseTag) releaseTag.textContent = `Release ${tag}`;
      }
      if (release.published_at && releaseDate) {
        const d = new Date(release.published_at);
        if (!Number.isNaN(d.getTime())) {
          releaseDate.textContent = d.toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
          });
        }
      }

      const apk = assets.find((a) => typeof a.name === 'string' && a.name.endsWith('.apk'));
      const winExe = assets.find((a) => typeof a.name === 'string' && a.name.endsWith('.exe'));
      const winMsi = assets.find((a) => typeof a.name === 'string' && a.name.endsWith('.msi'));

      const apkBtn = document.getElementById('androidApkBtn');
      const apkSize = document.getElementById('apkSizeLabel');
      if (apkBtn) {
        apkBtn.href = apk?.browser_download_url || releaseUrl;
        if (apk?.size && apkSize) {
          apkSize.textContent = formatMegabytes(apk.size);
        }
      }

      const exeBtn = document.getElementById('winExeBtn');
      const exeSize = document.getElementById('winExeSizeLabel');
      if (exeBtn) {
        exeBtn.href = winExe?.browser_download_url || releaseUrl;
        if (winExe?.size && exeSize) {
          exeSize.textContent = formatMegabytes(winExe.size);
        }
      }

      const msiBtn = document.getElementById('winMsiBtn');
      if (msiBtn) {
        msiBtn.href = winMsi?.browser_download_url || releaseUrl;
      }
    } catch {
      // Static fallback links remain active
    }
  }

  /* ------------------------------------------------------------------------
     8. Subtle Scroll Reveal (zero-latency above the fold, anime.js below)
     ------------------------------------------------------------------------ */
  function initScrollReveals() {
    if (!canAnimate() || typeof IntersectionObserver === 'undefined') return;

    const blocks = Array.from(document.querySelectorAll('.reveal-block'));
    const viewportH = window.innerHeight || 900;
    const pending = [];

    blocks.forEach((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.top > viewportH * 0.92) {
        el.style.opacity = '0';
        el.style.transform = 'translateY(18px)';
        pending.push(el);
      }
    });

    if (!pending.length) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entering = entries
          .filter((entry) => entry.isIntersecting)
          .map((entry) => entry.target);

        if (!entering.length) return;

        entering.forEach((el) => observer.unobserve(el));

        window.anime({
          targets: entering,
          translateY: [18, 0],
          opacity: [0, 1],
          duration: 540,
          delay: window.anime.stagger(70),
          easing: 'easeOutCubic',
          complete: () => {
            entering.forEach((el) => {
              el.style.transform = '';
              el.style.opacity = '';
            });
          },
        });
      },
      { threshold: 0.12 },
    );

    pending.forEach((el) => observer.observe(el));
  }

  document.addEventListener('DOMContentLoaded', () => {
    initHeroAnimations();
    initHeroPhoneDeck();
    initKpiCounters();
    initHlsPipeline();
    initGalleryAndLightbox();
    initThemeSwitcher();
    initDownloads();
    initScrollReveals();
  });
})();
