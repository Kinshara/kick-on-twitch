// ==UserScript==
// @name         Kick on Twitch
// @namespace    https://github.com/Kinshara/kick-on-twitch
// @version      3.11.0
// @description  Swap Twitch’s video feed for Kick while keeping Twitch chat, emotes and channel points. Enjoy fewer ad interruptions where available, choose your video quality and switch between platforms seamlessly.
// @author       Kinshara
// @license      MIT
// @homepageURL  https://github.com/Kinshara/kick-on-twitch
// @supportURL   https://github.com/Kinshara/kick-on-twitch/issues
// @updateURL    https://github.com/Kinshara/kick-on-twitch/releases/latest/download/kick-on-twitch.user.js
// @downloadURL  https://github.com/Kinshara/kick-on-twitch/releases/latest/download/kick-on-twitch.user.js
// @match        https://www.twitch.tv/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMjgiIGhlaWdodD0iMTI4IiB2aWV3Qm94PSIwIDAgNjQgNjQiPjx0aXRsZT5LaWNrIG9uIFR3aXRjaCDigJQgU3RhY2s8L3RpdGxlPjxwYXRoIGZpbGw9IiM5MzI2RkYiIGQ9Ik01NCAxNGgyYTYgNiAwIDAgMSA2IDZ2MjRhNiA2IDAgMCAxLTYgNmgtMWwtMTAgOXYtOUgxNmE2IDYgMCAwIDEtNi02di0xaDM1YTkgOSAwIDAgMCA5LTlaIi8+PHJlY3QgeD0iMiIgeT0iNCIgd2lkdGg9IjQ5IiBoZWlnaHQ9IjM2IiByeD0iNiIgZmlsbD0iIzk0RkExOSIvPjxwYXRoIGZpbGw9IiMxMDBDMTgiIGQ9Ik0yMSAxMy41cTAtMi4zIDItMS4xbDEzIDguMnEyLjIgMS40IDAgMi44bC0xMyA4LjJxLTIgMS4yLTItMS4xWiIvPjwvc3ZnPg==
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_getResourceURL
// @connect      kick.com
// @connect      cdn.kick.com
// @connect      live-video.net
// @connect      *.live-video.net
// @resource     hlsjs  https://cdn.jsdelivr.net/npm/hls.js@1.7.5/dist/hls.min.js#sha256-maQwL8IULTbCIas0qIoIBO/h9GcLRCDajipxL0932Fo=
// @run-at       document-idle
// ==/UserScript==

// The manager caches hls.js. Verify the exact source before running it in
// the page, even if the manager ignores the @resource integrity fragment.
// Keep the @resource version and hash in sync with the constants below.
// Each release must include kick-on-twitch.user.js for @updateURL to work.
(function () {
  'use strict';

  const HLS_SHA256 = 'maQwL8IULTbCIas0qIoIBO/h9GcLRCDajipxL0932Fo=';

  async function readResource(url) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.text();
    } catch { /* Some managers require the GM transport for local resources. */ }

    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, timeout: 8000,
        onload(response) {
          // Local blob URLs can return status 0.
          if (response.status === 0 || response.status === 200) resolve(response.responseText);
          else reject();
        },
        onerror: reject, ontimeout: reject, onabort: reject,
      });
    });
  }

  async function loadHls() {
    const url = GM_getResourceURL('hlsjs');
    if (!url || !['blob:', 'data:', 'moz-extension:', 'chrome-extension:'].includes(new URL(url).protocol)) {
      throw new Error('Unexpected resource URL');
    }
    const source = await readResource(url);
    if (typeof source !== 'string' || !source) throw new Error('Missing hls.js');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
    if (btoa(String.fromCharCode(...new Uint8Array(digest))) !== HLS_SHA256) {
      throw new Error('Unexpected hls.js digest');
    }

    // A blob script src can be blocked by Twitch's CSP. Injection still depends
    // on page policy. Never use an existing global if this script fails to load.
    const previous = window.Hls;
    const script = document.createElement('script');
    script.textContent = source;
    document.head.appendChild(script);
    script.remove();
    if (typeof Hls !== 'function' || Hls === previous || Hls.version !== '1.7.5') {
      throw new Error('hls.js did not initialise');
    }
    return Hls;
  }

  // Only transport errors can trigger the GM fallback. Never run main twice.
  loadHls().then(main).catch(() => {
    console.error('[KickSwap] Startup failed. Check the hls.js resource, integrity hash and browser policy.');
  });

  function main(Hls) {

  // ─── Constants ────────────────────────────────────────────────────────────
  // KICK_API_VERSION: bump here if Kick ships a v2 endpoint.
  // Check https://kick.com/api/v2/channels/:name for the new shape.
  const KICK_API_VERSION = 'v1';
  const KICK_API_BASE    = `https://kick.com/api/${KICK_API_VERSION}/channels/`;
  const CACHE_TTL_MS     = 5 * 60 * 1000;
  const SESSION_CACHE_MAX = 20;   // max channels to keep in memory cache
  const MAPPINGS_MAX      = 200;  // max entries persisted to GM storage (evicts oldest on overflow)
  const RETRY_DELAY_MS   = 2500;  // pause before re-init after a fatal HLS error
  const RETRY_RESET_MS   = 30000; // brief playback must not rearm repeated retries
  const LIVE_CHECK_INTERVAL_MS      = 5 * 60 * 1000;  // 5 minutes
  // Minimum gap between visibility-triggered rechecks (prevents API hammering on rapid tab-switching)
  const VISIBILITY_RECHECK_COOLDOWN = 30 * 1000;       // 30 seconds
  // Minimum gap between mini player expand checks (expand is never faster than this)
  const MINI_PLAYER_COOLDOWN        =  2 * 1000;       // 2 seconds

  const HLS_CONFIG = {
    maxBufferLength:         30,
    maxMaxBufferLength:      60,
    enableWorker:            true,
    lowLatencyMode:          false, // must be off — conflicts with manual level locking
    startLevel:              -1,    // Auto uses hls.js bandwidth estimates
    abrEwmaDefaultEstimate:  8000000, // bias initial ABR toward high quality (8 mbps)
  };

  // Covers all AWS IVS hostnames Kick uses.
  // AWS IVS serves traffic from an open-ended set of *.live-video.net sub-zones
  // (e.g. playback.*, playlist.*, *.hls.*, CloudFront-backed variants, etc.).
  // Enumerating them individually causes breakage whenever AWS adds a new zone,
  // so we allowlist the apex domain live-video.net and permit any subdomain of
  // it — matching the scope already granted by @connect *.live-video.net.
  // cdn.kick.com and kick.com cover the API and any Kick-hosted segments.
  // If Kick adds a new CDN provider, add its apex domain here and to @connect.
  //
  // SECURITY NOTE (finding F4): The apex-domain match permits all subdomains of
  // live-video.net at any depth. This is intentional and necessary because AWS IVS
  // uses dynamically-generated deep subdomains. The risk of a rogue subdomain is
  // mitigated by: (1) AWS controlling the live-video.net zone, and (2) GmLoader
  // re-validating redirect destinations (response.finalUrl) before reporting
  // success, so a 302 redirect to an off-allowlist host is rejected.
  const KICK_CDN_HOSTS = [
    'live-video.net',
    'cdn.kick.com',
    'kick.com',
  ];

  // Accepted Content-Type values for HLS manifest responses (finding F6).
  // Some CDNs serve .m3u8 files as text/plain; all variants are accepted.
  // Segments (.ts/.mp4/.m4s) are not checked — binary types vary widely.
  const HLS_MANIFEST_CONTENT_TYPES = new Set([
    'application/vnd.apple.mpegurl',
    'application/x-mpegurl',
    'audio/mpegurl',
    'text/plain',
  ]);

  const USERNAME_RE = /^[a-zA-Z0-9_-]{1,30}$/;

  // ─── State ────────────────────────────────────────────────────────────────
  let hlsInstance       = null;
  let overlayVideo      = null;
  let overlayContainer  = null;
  let playerObserver    = null;
  let resizeObserver    = null;
  let watchdogObserver  = null;   // declared here so destroyKickPlayer can reference it safely
  let theatreObserver   = null;   // watches Twitch's player wrapper class for theatre/fullscreen mode changes
  let cleanupListeners  = [];
  let currentChannel    = null;  // Twitch username currently on screen
  let currentKickUser   = null;  // resolved Kick username for currentChannel
  let knownTwitchVideo  = null;  // reference to the Twitch <video> element we hid, used to detect ad swaps
  const sessionCache = Object.create(null);
  const sessionCacheOrder = []; // FIFO eviction
  let uiPanel           = null;
  let cleanupPanel = null;
  let stopPanelHover = null;
  let removePanelNotice = null;
  let panelObserver     = null;
  let isKickActive        = false;
  let disabledForSession  = false; // true when user has clicked "Use Twitch" toggle; clears on channel nav
  let generation = 0;
  let retryTimer = null;
  let retryBadgeTimer = null;
  let twitchState = null;
  let liveCheckTimer      = null;  // setInterval handle for periodic live-status polling
  let lastVisibilityRecheck = 0;   // Date.now() of last visibility-triggered API recheck
  let initInProgress      = false; // true while initKickSwap is awaiting; blocks concurrent calls
  // syncVolUI: assigned from the return value of buildControlBar (via mountOverlay)
  // so startHlsPlayback can call it without duck-punching a property onto the
  // video element. The dependency is explicit at the call site in mountOverlay.
  let syncVolUI           = null;
  // hlsRetryCount is module-level (not closure-local) so it survives the
  // destroyKickPlayer → safeReInit cycle. A local hasRetried flag was reset to
  // false on every new Hls instantiation, creating an infinite retry loop on
  // Chrome/Tampermonkey where manifestLoadError recurs every attempt.
  let retryResetTimer = null;
  let hlsRetryCount       = 0;

  // ── [P2] Cached player container reference ────────────────────────────────
  // Eliminates the repeated triple-querySelector chain in getTwitchPlayerContainer().
  // Cache is populated lazily on first call, validated with document.contains() on
  // subsequent calls, and explicitly cleared in destroyKickPlayer() and onNavigate()
  // where the element identity may change.
  let _playerContainerCache = null;

  // ── [P6] Cancellable autoShowControls timer ───────────────────────────────
  // Stored at module level so concurrent doPlay() calls (e.g. during retry)
  // cancel the previous pending hide and destroyKickPlayer() can clean it up.
  let _autoShowTimer = null;

  // ── [P10] Cached theatre observer watch target ────────────────────────────
  // The ancestor walk in startTheatreObserver() always resolves to the same
  // element for a given Twitch layout version. Caching it avoids re-walking
  // up to 6 ancestors on every safeReInit() cycle.
  let _theatreWatchTarget = null;

  // ─── Volume persistence ──────────────────────────────────────────────────
  async function loadVolume() {
    try {
      const raw = await GM_getValue('ksVolume', '{"volume":1,"muted":false}');
      // GM_getValue can return undefined on a cold start in some Tampermonkey
      // builds on Chrome even when a default is supplied. Guard before parsing.
      if (raw === undefined || raw === null) return { volume: 1, muted: false };
      const p   = JSON.parse(String(raw));
      // Guard: p must be a plain object before we access its properties.
      // A corrupt or wrongly-shaped value falls through to the catch defaults.
      if (p === null || typeof p !== 'object' || Array.isArray(p)) {
        throw new Error('ksVolume: unexpected storage shape');
      }
      // Pre-populate slider immediately from persisted state to avoid the
      // brief flash where it shows full volume before the async resolve.
      return {
        volume: typeof p.volume === 'number' ? Math.min(1, Math.max(0, p.volume)) : 1,
        muted:  typeof p.muted  === 'boolean' ? p.muted : false,
      };
    } catch { console.debug('[KickSwap] Invalid volume settings, using defaults'); return { volume: 1, muted: false }; }
  }

  // Rapid channel changes can share an in-flight settings read.
  let volumeCache        = null;  // resolved value, set once GM read completes
  let volumeCachePromise = null;  // the single shared promise
  function loadVolumeCached() {
    if (volumeCache)        return Promise.resolve(volumeCache);
    if (volumeCachePromise) return volumeCachePromise;
    volumeCachePromise = loadVolume().then(v => { volumeCache = v; return v; });
    return volumeCachePromise;
  }

  function saveVolume(volume, muted) {
    clearTimeout(_saveVolumeTimer);
    volumeCache = { volume, muted };
    try {
      GM_setValue('ksVolume', JSON.stringify(volumeCache));
    } catch {
      console.warn('[KickSwap] Could not persist volume settings.');
    }
  }

  // saveVolumeDebounced is used by the slider's input handler to avoid firing
  // a GM write on every animation frame while the user is dragging. Discrete
  // interactions (mute button, keyboard) call saveVolume directly.
  let _saveVolumeTimer = null;
  function saveVolumeDebounced(volume, muted) {
    volumeCache = { volume, muted };
    clearTimeout(_saveVolumeTimer);
    _saveVolumeTimer = setTimeout(() => saveVolume(volume, muted), 200);
  }

  // ─── Icons ────────────────────────────────────────────────────────────────
  // SVG paths are static, trusted, internal constants — never derived from
  // external data. We still avoid innerHTML and build elements programmatically
  // so that future maintainers cannot accidentally introduce dynamic content
  // into this pattern without noticing the API change.
  const iconPaths = {
    play: 'M6 3v18l15-9Z',
    pause: 'M5 4h5v16H5zM14 4h5v16h-5z',
    volumeMute: 'M3 9h4l5-5v16l-5-5H3ZM16 9l6 6M22 9l-6 6',
    volumeHigh: 'M3 9h4l5-5v16l-5-5H3ZM16 8q4 4 0 8M19 5q7 7 0 14',
    fullscreen: 'M3 9V4h6M15 4h6v5M3 15v5h6M15 20h6v-5',
    exitFullscreen: 'M9 4v5H3M21 9h-6V4M3 15h6v5M15 20v-5h6',
    syncLive: 'M20 7v5h-5M20 12a8 8 0 1 0-3 6',
    gear: 'M9 4l1-2h4l1 2 2 1 2-.2 2 3.5-1.4 1.8v3.8l1.4 1.8-2 3.5-2-.2-2 1-1 2h-4l-1-2-2-1-2 .2-2-3.5 1.4-1.8v-3.8L3 8.3l2-3.5L7 5ZM15.4 12a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 1 1 6.8 0',
    tick: 'M4 12l5 5L20 6',
    swap: 'M4 8h16l-4-4M20 16H4l4 4',
    edit: 'M4 16 16.7 3.3a2 2 0 0 1 2.8 0l1.2 1.2a2 2 0 0 1 0 2.8L8 20l-5 1 1-5ZM14 6l4 4M4 16l4 4',
    close: 'M6 6l12 12M18 6 6 18',
    volumeLow: 'M3 9h4l5-5v16l-5-5H3ZM16 8q4 4 0 8',
  };

  /**
   * Build a standalone SVG icon element from the iconPaths table.
   * Returns an <svg> DOM node — never uses innerHTML.
   */
  function makeIcon(name) {
    const NS  = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    if (name === 'play' || name === 'pause') {
      svg.setAttribute('fill', 'currentColor');
    } else {
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.9');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
    }
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', iconPaths[name] ?? '');
    svg.appendChild(path);
    return svg;
  }

  /**
   * Replace all child nodes of `el` with a freshly built icon.
   * Drop-in replacement for `el.innerHTML = icons.foo`.
   */
  function setIcon(el, name) {
    while (el.firstChild) el.removeChild(el.firstChild);
    el.appendChild(makeIcon(name));
  }

  // ─── Utilities ────────────────────────────────────────────────────────────
  function sanitiseUsername(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim().toLowerCase();
    return USERNAME_RE.test(trimmed) ? trimmed : null;
  }

  function allowedCdnUrl(url) {
    if (typeof url !== 'string') return null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password) return null;
      return KICK_CDN_HOSTS.some(h => parsed.hostname === h || parsed.hostname.endsWith('.' + h))
        ? parsed : null;
    } catch { return null; }
  }

  function validateHlsUrl(url) {
    return allowedCdnUrl(url)?.pathname.endsWith('.m3u8') ? url : null;
  }

  function parseKickApiResponse(data) {
    try {
      if (!data || typeof data !== 'object') return null;
      const isLive      = data.is_live ?? data.livestream?.is_live;
      if (isLive !== true && isLive !== 1) return null;
      const playbackUrl = data.playback_url ?? data.livestream?.playback_url;
      if (typeof playbackUrl !== 'string') return null;
      const safeUrl = validateHlsUrl(playbackUrl);
      return safeUrl ? { hlsUrl: safeUrl } : null;
    } catch { return null; }
  }

  // A mini-player can remain mounted on non-channel pages.
  const NON_CHANNEL_ROUTES = new Set([
    'directory', 'settings', 'subscriptions', 'inventory', 'downloads',
    'search', 'videos', 'wallet', 'login', 'signup', 'turbo', 'drops',
  ]);

  function getTwitchChannel() {
    const channel = location.pathname.match(/^\/([a-zA-Z0-9_]{1,25})\/?$/)?.[1].toLowerCase();
    return channel && !NON_CHANNEL_ROUTES.has(channel) ? channel : null;
  }

  // ── [P2] Cached player container lookup ───────────────────────────────────
  // getTwitchPlayerContainer() used to chain three unconditional querySelector
  // calls on every invocation. On Twitch's live DOM (5,000–15,000+ elements)
  // each attribute-selector scan takes 0.1–0.5 ms; the function is called from
  // at least 8 hot paths including timers and observer callbacks.
  //
  // The cache is validated with document.contains() (O(depth), ~0.01 ms) on
  // every call and explicitly cleared in destroyKickPlayer() and onNavigate()
  // where element identity can change. This keeps the query count at 1 on first
  // call and near-zero on all subsequent calls for the same player session.
  function getTwitchPlayerContainer() {
    if (_playerContainerCache && document.contains(_playerContainerCache)) {
      return _playerContainerCache;
    }
    _playerContainerCache =
      document.querySelector('[data-a-target="video-player"]') ||
      document.querySelector('.video-player') ||
      document.querySelector('.video-player__container');
    return _playerContainerCache;
  }

  // getTwitchVideo re-derives the container each time — fine for callers that
  // don't have it handy. When the container is already known, use
  // getTwitchVideoIn(container) to skip the redundant querySelector chain.
  function getTwitchVideoIn(container) {
    return container?.querySelector('video:not(#ks-overlay-video)') ?? null;
  }

  function getTwitchVideo() {
    return getTwitchVideoIn(getTwitchPlayerContainer());
  }

  // ─── Session cache (LRU, max SESSION_CACHE_MAX entries) ──────────────────
  function cacheGet(key) {
    const entry = sessionCache[key];
    if (!entry) return null;
    if ((Date.now() - entry.fetchedAt) >= CACHE_TTL_MS) {
      cacheDelete(key);
      return null;
    }
    return entry;
  }

  function cacheSet(key, value) {
    if (!sessionCache[key]) {
      sessionCacheOrder.push(key);
      // Evict oldest if over limit
      if (sessionCacheOrder.length > SESSION_CACHE_MAX) {
        const evicted = sessionCacheOrder.shift();
        delete sessionCache[evicted];
      }
    }
    sessionCache[key] = value;
  }

  function cacheDelete(key) {
    delete sessionCache[key];
    const idx = sessionCacheOrder.indexOf(key);
    if (idx !== -1) sessionCacheOrder.splice(idx, 1);
  }

  // ─── Persistent Mapping Store ─────────────────────────────────────────────
  // Read before editing so an older tab does not overwrite another tab's changes.
  async function loadMappings(forEdit = false) {
    try {
      const raw = await GM_getValue('channelMappings', '{}');
      if (raw == null) throw new Error('Mapping storage unavailable');
      const parsed = JSON.parse(String(raw));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SyntaxError('channelMappings: unexpected storage shape');
      }
      const clean = Object.create(null);
      for (const [k, v] of Object.entries(parsed)) {
        const sk = sanitiseUsername(k);
        const sv = sanitiseUsername(v);
        if (sk && sv) clean[sk] = sv;
      }
      return clean;
    } catch (error) {
      if (forEdit) throw error;
      console.warn('[KickSwap] Unable to read channel mappings. Using auto-match.');
      return Object.create(null);
    }
  }

  async function saveMapping(twitchUser, kickUser) {
    const sk = sanitiseUsername(twitchUser);
    const sv = sanitiseUsername(kickUser);
    if (!sk || !sv) return;
    const mappings = await loadMappings(true);
    mappings[sk] = sv;
    // Evict oldest entries if the store has grown beyond the cap. Object.keys
    // preserves insertion order in V8 (and per spec for string keys), so the
    // first key is the oldest. We only evict when genuinely over the limit to
    // avoid thrashing on every save.
    const keys = Object.keys(mappings);
    if (keys.length > MAPPINGS_MAX) {
      const toRemove = keys.slice(0, keys.length - MAPPINGS_MAX);
      for (const k of toRemove) delete mappings[k];
    }
    await GM_setValue('channelMappings', JSON.stringify(mappings));
  }

  async function removeMapping(twitchUser) {
    const sk = sanitiseUsername(twitchUser);
    if (!sk) return;
    const mappings = await loadMappings(true);
    delete mappings[sk];
    await GM_setValue('channelMappings', JSON.stringify(mappings));
  }

  // ─── Kick API ─────────────────────────────────────────────────────────────
  // A URL means live, null means confirmed offline, undefined means unknown.
  function fetchKickHlsUrl(kickUsername, refresh = false) {
    const requestGeneration = generation;
    const safe = sanitiseUsername(kickUsername);
    if (!safe) return Promise.resolve(null);

    const cached = !refresh && cacheGet(safe);
    if (cached) return Promise.resolve(cached.hlsUrl);

    const url = KICK_API_BASE + encodeURIComponent(safe);
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method:  'GET',
        url,
        headers: { 'Accept': 'application/json' },
        timeout: 8000,
        onload(response) {
          if (generation !== requestGeneration) return resolve();
          // Managers may follow redirects before onload. Only trust the requested
          // channel, including when the response claims it went offline.
          if (response.finalUrl != null && response.finalUrl !== url) {
            console.warn('[KickSwap] Ignored redirected channel response.');
            return resolve();
          }
          if (response.status !== 200) {
            console.warn('[KickSwap] Kick status unavailable, HTTP', response.status);
            return resolve();
          }
          try {
            const data = JSON.parse(response.responseText);
            const live = data?.is_live ?? data?.livestream?.is_live;
            if (live === false || live === 0 ||
                (data?.is_live == null && data?.livestream === null)) {
              cacheDelete(safe);
              return resolve(null);
            }
            const result = parseKickApiResponse(data);
            if (result) {
              cacheSet(safe, { hlsUrl: result.hlsUrl, fetchedAt: Date.now() });
              return resolve(result.hlsUrl);
            }
          } catch { /* Invalid JSON gives no reliable live status. */ }
          console.warn('[KickSwap] Unexpected Kick API response.');
          resolve();
        },
        onerror: () => resolve(),
        ontimeout: () => resolve(),
        onabort: () => resolve(),
      });
    });
  }

  // ─── Video quality ────────────────────────────────────────────────────────
  // HLS indices vary between manifests. Store resolution and frame rate instead.
  function qualityVariant(level, index) {
    if (!level || !Number.isInteger(level.height) || level.height <= 0) return null;
    const height = level.height;
    const rate = Number(level.frameRate || level.attrs?.['FRAME-RATE']);
    const fps = Number.isFinite(rate) && rate > 0 ? Math.round(rate) : 0;
    const key = `${height}p${fps}`;
    return { key, index, height, fps, bitrate: level.bitrate || 0, label: `${height}p${fps || ''}` };
  }

  function qualityVariants(levels) {
    const variants = new Map();
    levels.forEach((level, index) => {
      const variant = qualityVariant(level, index);
      if (!variant) return;
      const previous = variants.get(variant.key);
      if (!previous || variant.bitrate > previous.bitrate) variants.set(variant.key, variant);
    });
    return [...variants.values()].sort((a, b) => b.height - a.height || b.fps - a.fps);
  }

  function preferredVariant(variants, preference) {
    const match = /^(\d{1,5})p(\d{1,3})$/.exec(preference);
    if (!match) return variants[0];
    const height = Number(match[1]);
    const fps = Number(match[2]);
    // Prefer the same resolution, then step down. A stream may only offer
    // higher resolutions, in which case use its lowest available quality.
    return variants.find(v => v.height === height && (!fps || v.fps <= fps))
      || variants.find(v => v.height < height)
      || variants[variants.length - 1];
  }

  function createQualityControl() {
    const quality = document.createElement('div');
    quality.id = 'ks-quality-wrap';
    const trigger = document.createElement('button');
    trigger.id = 'ks-quality';
    trigger.type = 'button';
    trigger.className = 'ks-ctrl-btn';
    trigger.setAttribute('aria-label', 'Video quality');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.hidden = quality.hidden = true;
    quality.appendChild(trigger);
    return quality;
  }

  function bindQualitySelector(hls, quality) {
    let preference = 'best';
    try {
      const stored = GM_getValue('ksQuality', 'best');
      if (stored === 'auto' || (typeof stored === 'string' && /^[1-9]\d{0,4}p\d{1,3}$/.test(stored))) {
        preference = stored;
      }
    } catch { console.warn('[KickSwap] Could not read quality preference.'); }

    const trigger = quality.firstChild;
    const label = document.createElement('span');
    label.id = 'ks-quality-label';
    trigger.appendChild(makeIcon('gear'));
    trigger.appendChild(label);
    const menu = document.createElement('div');
    menu.id = 'ks-quality-menu';
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', 'Video quality');
    trigger.setAttribute('aria-controls', menu.id);
    menu.hidden = true;

    const header = document.createElement('div');
    header.textContent = 'Video quality';
    const close = document.createElement('button');
    close.type = 'button';
    close.id = 'ks-quality-close';
    close.setAttribute('aria-label', 'Close quality menu');
    close.appendChild(makeIcon('close'));
    header.appendChild(close);
    menu.appendChild(header);
    const list = document.createElement('div');
    list.id = 'ks-quality-options';
    menu.appendChild(list);
    quality.appendChild(menu);

    let variants, selected;
    const options = new Map();
    function closeMenu(restoreFocus = false) {
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) trigger.focus();
    }
    trigger.addEventListener('click', () => {
      if (!menu.hidden) return closeMenu();
      if (quality.hidden || hls !== hlsInstance) return;
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      selected.focus();
    });
    close.addEventListener('click', () => closeMenu(true));
    const dismiss = event => {
      if (!menu.hidden && !quality.contains(event.target)) closeMenu();
    };
    addTrackedListener(document, 'pointerdown', dismiss, true);
    addTrackedListener(document, 'focusin', dismiss, true);

    function navigate(event) {
      if (menu.hidden || event.altKey || event.metaKey || event.ctrlKey) return;
      const buttons = [...options.values()];
      const index = buttons.indexOf(event.target);
      switch (event.key) {
        case 'Escape': closeMenu(true); break;
        case 'Home': buttons[0].focus(); break;
        case 'End': buttons.at(-1).focus(); break;
        case 'ArrowUp': buttons.at(index > 0 ? index - 1 : -1).focus(); break;
        case 'ArrowDown': buttons[(index + 1) % buttons.length].focus(); break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
    }
    close.addEventListener('keydown', navigate);
    trigger.addEventListener('keydown', navigate);

    function showPlaying(index) {
      if (hls !== hlsInstance || !variants.length) return;
      const playing = qualityVariant(hls.levels[index], index)?.label;
      const actual = playing || preferredVariant(variants, preference).label;
      label.textContent = preference === 'auto' ? 'Auto · ' + actual : actual;
      trigger.setAttribute('aria-label', 'Video quality: ' + label.textContent);
    }

    function applyPreference() {
      const target = preferredVariant(variants, preference);
      selected = options.get(preference) || options.get(target.key);
      for (const button of options.values()) {
        button.setAttribute('aria-pressed', String(button === selected));
      }
      trigger.title = options.has(preference)
        ? 'Video quality'
        : `Video quality · ${preference} unavailable, using ${target.label}`;
      // Keep the playing fragment intact. -1 restores adaptive bitrate.
      hls.nextLevel = preference === 'auto' ? -1 : target.index;
      showPlaying(hls.currentLevel);
    }

    function addOption(key, text, detail) {
      const button = document.createElement('button');
      button.type = 'button';
      button.value = key;
      button.setAttribute('data-level', key);
      button.textContent = text;
      if (detail) {
        const hint = document.createElement('small');
        hint.textContent = detail;
        button.appendChild(hint);
      }
      button.appendChild(makeIcon('tick'));
      button.addEventListener('keydown', navigate);
      button.addEventListener('click', () => {
        if (hls !== hlsInstance || options.get(key) !== button) return;
        preference = key;
        applyPreference();
        closeMenu(true);
        try { GM_setValue('ksQuality', preference); }
        catch { console.warn('[KickSwap] Could not persist quality preference.'); }
      });
      options.set(key, button);
      list.appendChild(button);
    }

    function refresh() {
      if (hls !== hlsInstance) return;
      variants = qualityVariants(hls.levels || []);
      quality.hidden = trigger.hidden = variants.length < 2;
      if (quality.hidden) closeMenu();
      options.clear();
      while (list.firstChild) list.removeChild(list.firstChild);
      if (!variants.length) return;
      addOption('best', 'Best Available', variants[0].label);
      addOption('auto', 'Auto', 'Adaptive');
      for (const variant of variants) addOption(variant.key, variant.label);
      applyPreference();
      if (!menu.hidden) selected.focus();
    }
    hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) => showPlaying(data.level));
    hls.on(Hls.Events.LEVELS_UPDATED, refresh);
    refresh();
  }

  // ─── hls.js Custom Loader (CORS bypass) ───────────────────────────────────
  // GmLoader is built once here rather than inside startHlsPlayback so the
  // class definition is not recreated on every stream start. The class closes
  // only over the module-level KICK_CDN_HOSTS constant, so a single instance
  // of the class is safe to reuse across multiple Hls instantiations.
  //
  // SECURITY NOTE (finding F3 / Trade-off B):
  //   All HLS requests (manifests and segments) carry spoofed Origin and Referer
  //   headers so Kick's CDN accepts them. This is intentional and required — see
  //   the trust model comment block at the top of the file. The spoofing is confined to
  //   GmLoader, which is only used for HLS traffic. The Kick API call in
  //   fetchKickHlsUrl uses plain GM_xmlhttpRequest without these headers.
  //
  // SECURITY NOTE (finding F4 / redirect validation):
  //   After a successful response, response.finalUrl is validated against
  //   KICK_CDN_HOSTS before success is reported to hls.js. This prevents a
  //   302 redirect from a trusted host to an off-allowlist host from being
  //   silently accepted.
  const GmLoader = (() => {
    const defaultLoader = Hls.DefaultConfig.loader;

    class GmLoader extends defaultLoader {
      constructor(config) {
        super(config);
        this._gmRequest = null; // holds the active GM request handle for abort()
      }

      load(context, config, callbacks) {
        const { url } = context;

        this.context = context;
        const stats = this.stats;
        stats.loading.start = performance.now();
        const destination = allowedCdnUrl(url);
        if (!destination) {
          callbacks.onError({ code: 0, text: 'Blocked CDN URL' }, context, null, stats);
          return;
        }
        const isSegment = context.responseType === 'arraybuffer';

        // SECURITY NOTE (finding F3): Origin + Referer spoofing is required for
        // Kick's CDN to accept HLS requests. This is scoped to GmLoader (HLS
        // traffic only) and is documented as an intentional trade-off. See the
        // trust model comment block at the top of the file.
        this._gmRequest = GM_xmlhttpRequest({
          method:       'GET',
          url,
          responseType: isSegment ? 'arraybuffer' : 'text',
          headers:      { 'Origin': 'https://kick.com', 'Referer': 'https://kick.com/' },
          timeout:      15000,

          onload: (response) => {
            if (stats.aborted) return;
            this._gmRequest = null;

            // ── Redirect destination validation (finding F4) ──────────────
            // If the CDN redirected the request, validate the final URL against
            // the allowlist. A 302 from a trusted host to an off-allowlist host
            // would otherwise be silently accepted because the request itself
            // was initiated against an allowlisted URL.
            const finalUrl = response.finalUrl ?? url;
            if (!allowedCdnUrl(finalUrl)) {
              callbacks.onError({ code: 0, text: 'Blocked CDN redirect' }, context, null, stats);
              return;
            }

            if (!Number.isInteger(response.status) || response.status < 200 || response.status >= 300) {
              console.warn(`[KickSwap] GmLoader: HTTP ${response.status} for ${destination.origin}`);
              callbacks.onError({ code: response.status, text: response.statusText }, context, null, stats);
              return;
            }

            // ── Manifest Content-Type validation (finding F6) ─────────────
            // For manifest requests, verify the Content-Type header is a known
            // HLS type before handing the response to hls.js. This catches
            // cases where a compromised or misconfigured CDN serves unexpected
            // content at a .m3u8 URL.
            // Segments are not checked — binary MIME types vary too widely and
            // a wrong Content-Type on a segment is harmless to the parser.
            if (!isSegment) {
              const rawCt = response.responseHeaders
                ? (response.responseHeaders.match(/^content-type:[ \t]*([^\r\n;]+)/im) || [])[1]
                : null;
              const ct = rawCt ? rawCt.trim().toLowerCase() : null;
              if (ct && !HLS_MANIFEST_CONTENT_TYPES.has(ct)) {
                callbacks.onError({ code: 0, text: 'Unexpected manifest Content-Type' }, context, null, stats);
                return;
              }
              // If ct is null (header absent or unparseable), we allow the response
              // through — some CDNs omit Content-Type on HLS responses. hls.js will
              // error naturally if the content is not a valid playlist.
            }

            // Tampermonkey on Chrome sometimes ignores responseType:'arraybuffer'
            // and returns a string in response.response instead of an ArrayBuffer.
            // We must convert using charCodeAt (lossless for binary) rather than
            // TextEncoder (which encodes as UTF-8 and corrupts bytes > 0x7F in
            // binary .ts/.mp4 segments, producing corrupted video frames).
            let segmentData = response.response;
            if (isSegment && typeof segmentData === 'string') {
              const bytes = new Uint8Array(segmentData.length);
              for (let i = 0; i < bytes.length; i++) bytes[i] = segmentData.charCodeAt(i);
              segmentData = bytes.buffer;
            }
            if (isSegment ? typeof segmentData?.byteLength !== 'number' : typeof response.responseText !== 'string') {
              callbacks.onError({ code: 0, text: 'Missing HLS data' }, context, null, stats);
              return;
            }
            stats.loaded = stats.total = isSegment ? segmentData.byteLength : response.responseText.length;
            stats.loading.first = stats.loading.end = performance.now();
            callbacks.onSuccess(
              { url: finalUrl, data: isSegment ? segmentData : response.responseText },
              stats, context, null
            );
          },
          onerror: () => {
            if (stats.aborted) return;
            this._gmRequest = null;
            console.warn('[KickSwap] GM request error for', destination.origin);
            callbacks.onError({ code: 0, text: 'GM request error' }, context, null, stats);
          },
          ontimeout: () => {
            if (stats.aborted) return;
            this._gmRequest = null;
            console.warn('[KickSwap] GmLoader: GM request timeout for', destination.origin);
            callbacks.onTimeout(stats, context, null);
          },
        });
      }

      destroy() {
        this.abort();
        super.destroy();
      }

      abort() {
        if (this._gmRequest) {
          this.stats.aborted = true;
          try { this._gmRequest.abort(); } catch {}
          this._gmRequest = null;
        }
      }
    }

    return GmLoader;
  })();

  // ─── Player ───────────────────────────────────────────────────────────────
  function destroyKickPlayer(nextBadge) {
    generation++;
    initInProgress = false;
    clearTimeout(retryResetTimer);
    retryResetTimer = null;
    clearTimeout(retryBadgeTimer);
    retryBadgeTimer = null;
    clearTimeout(retryTimer);
    retryTimer = null;
    removePanelNotice?.();
    for (const { target, type, fn, capture } of cleanupListeners) {
      try { target.removeEventListener(type, fn, !!capture); } catch {}
    }
    cleanupListeners = [];

    // ── [P6] Cancel any pending autoShowControls timer ────────────────────
    clearTimeout(_autoShowTimer);
    _autoShowTimer = null;

    if (liveCheckTimer)   { clearInterval(liveCheckTimer); liveCheckTimer = null; }
    const previousHls = hlsInstance;
    hlsInstance = null;
    try { previousHls?.destroy(); } catch {}
    if (resizeObserver)   { try { resizeObserver.disconnect(); }   catch {} resizeObserver   = null; }
    if (watchdogObserver) { try { watchdogObserver.disconnect(); } catch {} watchdogObserver = null; }
    if (theatreObserver)  { try { theatreObserver.disconnect(); }  catch {} theatreObserver  = null; }

    if (overlayContainer && overlayContainer.parentNode) {
      if (uiPanel?.parentNode === overlayContainer) {
        overlayContainer.parentNode.appendChild(uiPanel);
        uiPanel.classList.remove('ks-visible');
      }
      overlayContainer.parentNode.removeChild(overlayContainer);
    }
    if (overlayVideo) {
      overlayVideo.pause();
      overlayVideo.removeAttribute('src');
      overlayVideo.load();
    }
    overlayContainer = null;
    overlayVideo     = null;
    syncVolUI        = null;
    isKickActive     = false;

    // ── [P2] Invalidate player container cache on destroy ─────────────────
    // The Twitch player element may be remounted after destroyKickPlayer returns,
    // so the cached reference must not be reused by the next getTwitchPlayerContainer() call.
    _playerContainerCache = null;

    restoreTwitchVideo();
    updateUiBadge(nextBadge);
  }

  function addTrackedListener(target, type, fn, capture) {
    target.addEventListener(type, fn, !!capture);
    cleanupListeners.push({ target, type, fn, capture: !!capture });
  }

  function hideTwitchVideo(video) {
    knownTwitchVideo = video;
    twitchState = { muted: video.muted, paused: video.paused, visibility: video.style.visibility };
    video.style.visibility = 'hidden';
    video.muted = true;
    video.pause();
  }

  function restoreTwitchVideo() {
    const video = knownTwitchVideo;
    if (!video) return;
    knownTwitchVideo = null;
    video.style.visibility = twitchState.visibility;
    video.muted = twitchState.muted;
    if (!twitchState.paused && video.isConnected) video.play().catch(() => {});
    twitchState = null;
  }

  function playbackFailed(message = 'Kick playback failed. Back on Twitch.') {
    destroyKickPlayer();
    showPanelNotice('failure', message);
  }

  function startHlsPlayback(hlsUrl, quality) {
    if (!overlayVideo) return;
    const video = overlayVideo;
    function showPlayPrompt() {
      if (video !== overlayVideo || retryTimer !== null || document.getElementById('ks-click-prompt')) return;
      const prompt = document.createElement('button');
      prompt.id = 'ks-click-prompt';
      prompt.type = 'button';
      prompt.textContent = 'Play Kick';
      prompt.setAttribute('aria-label', 'Play Kick');
      prompt.appendChild(makeIcon('play'));
      prompt.addEventListener('click', () => {
        prompt.remove();
        video.muted = volumeCache.muted;
        doPlay();
      }, { once: true });
      overlayContainer.appendChild(prompt);
      updateUiBadge('blocked');
      autoShowControls();
    }

    // A site visit may allow muted playback only. Keep that restriction local
    // to this video so the next channel still uses the viewer's preference.
    video.volume = volumeCache.volume;
    video.muted = volumeCache.muted;
    addTrackedListener(video, 'playing', () => {
      if (video !== overlayVideo || isKickActive || retryTimer !== null) return;
      isKickActive = true;
      if (hlsRetryCount > 0) {
        retryResetTimer = setTimeout(() => {
          if (overlayVideo === video) hlsRetryCount = 0;
        }, RETRY_RESET_MS);
      }
      syncVolUI?.(video.volume, video.muted);
      updateUiBadge();
      autoShowControls();
      document.getElementById('ks-click-prompt')?.remove();
    });

    const doPlay = async () => {
      if (video !== overlayVideo) return;
      try {
        await video.play();
      } catch (error) {
        if (video !== overlayVideo || retryTimer !== null || error.name === 'AbortError') return;
        if (error.name !== 'NotAllowedError') {
          console.warn('[KickSwap] Playback could not start.', error.name);
          playbackFailed();
          return;
        }
        if (!video.muted) {
          video.muted = true;
          return doPlay();
        }
        showPlayPrompt();
      }
    };

    if (!Hls.isSupported()) {
      if (!validateHlsUrl(hlsUrl) || !video.canPlayType('application/vnd.apple.mpegurl')) {
        playbackFailed();
        return;
      }
      addTrackedListener(video, 'error', () => playbackFailed());
      video.src = hlsUrl;
      doPlay();
      return;
    }

    hlsInstance = new Hls({ ...HLS_CONFIG, loader: GmLoader });
    hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
      if (video !== overlayVideo) return;
      bindQualitySelector(hlsInstance, quality);
      doPlay();
    });

    hlsInstance.on(Hls.Events.ERROR, (_, data) => {
      if (!hlsInstance || !data.fatal || video !== overlayVideo || retryTimer !== null) return;

      clearTimeout(retryResetTimer);
      if (hlsRetryCount < 1) {
        // First fatal error: token may have expired — invalidate the Kick cache
        // entry (using the resolved kick username, not the twitch channel name)
        // and retry after a short delay to avoid thrashing.
        hlsRetryCount++;
        console.info(
          '[KickSwap] Fatal HLS error — invalidating cache and retrying once.',
          data.details,
          data.response ? `HTTP ${data.response.code}` : ''
        );
        if (currentKickUser) cacheDelete(currentKickUser);
        document.getElementById('ks-click-prompt')?.remove();
        // Keep the first second quiet. The source badge is the only retry indicator.
        retryBadgeTimer = setTimeout(() => {
          if (video === overlayVideo && retryTimer !== null) updateUiBadge('recovery');
        }, 1000);
        retryTimer = setTimeout(function retryKickPlayback() {
          if (video === overlayVideo) return safeReInit('retry');
        }, RETRY_DELAY_MS);
      } else {
        // Second fatal error: restore Twitch without claiming the stream ended.
        console.warn(
          '[KickSwap] Fatal HLS error on retry — falling back to Twitch.',
          data.details,
          data.response ? `HTTP ${data.response.code}` : ''
        );
        if (currentKickUser) cacheDelete(currentKickUser);
        playbackFailed("Couldn't reconnect. Back on Twitch.");
      }
    });
    const instance = hlsInstance;
    instance.loadSource(hlsUrl);
    if (instance === hlsInstance) instance.attachMedia(video);
  }

  // ─── Control Bar ──────────────────────────────────────────────────────────

  // The introductory timer and pointer hover are independent: expiring the
  // timer must not hide controls while the pointer is still inside the player.
  function autoShowControls() {
    const bar   = document.getElementById('ks-controls');
    const panel = document.getElementById('ks-ui-panel');
    if (!bar && !panel) return;
    if (bar)   bar.classList.add('ks-visible');
    if (panel) panel.classList.add('ks-visible');

    clearTimeout(_autoShowTimer);
    _autoShowTimer = setTimeout(() => {
      _autoShowTimer = null;
      if (bar)   bar.classList.remove('ks-visible');
      if (panel) panel.classList.remove('ks-visible');
    }, 2500);
  }

  /**
   * Build the control bar.
   * Layout:  LEFT: [Play/Pause] [Mute] [Vol slider] [Go Live] [LIVE badge]
   *          RIGHT: [Quality] [Fullscreen]
   */
  function buildControlBar() {
    const bar = document.createElement('div');
    bar.id = 'ks-controls';

    // ── Left group ────────────────────────────────────────────────────────
    const left = document.createElement('div');
    left.className = 'ks-ctrl-group';

    // Play/Pause
    const playBtn = document.createElement('button');
    playBtn.id        = 'ks-play-btn';
    playBtn.className = 'ks-ctrl-btn';
    playBtn.type = 'button';
    function togglePlay() {
      const prompt = document.getElementById('ks-click-prompt');
      if (prompt) return prompt.click();
      if (!overlayVideo) return;
      if (overlayVideo.paused) overlayVideo.play().catch(() => {});
      else overlayVideo.pause();
    }
    function updatePlayButton() {
      if (!overlayVideo) return;
      const action = overlayVideo.paused ? 'Play' : 'Pause';
      playBtn.title = action + ' (Space)';
      playBtn.setAttribute('aria-label', action);
      setIcon(playBtn, overlayVideo.paused ? 'play' : 'pause');
    }
    playBtn.addEventListener('click', togglePlay);
    addTrackedListener(overlayVideo, 'pause', updatePlayButton);
    addTrackedListener(overlayVideo, 'play', updatePlayButton);
    updatePlayButton();

    // Mute
    const muteBtn = document.createElement('button');
    muteBtn.id        = 'ks-mute-btn';
    muteBtn.className = 'ks-ctrl-btn';
    muteBtn.type = 'button';

    // Volume slider
    const volSlider = document.createElement('input');
    volSlider.id    = 'ks-vol-slider';
    volSlider.type  = 'range';
    volSlider.setAttribute('aria-label', 'Volume');
    volSlider.min   = '0';
    volSlider.max   = '1';
    volSlider.step  = '0.02';
    volSlider.value = overlayVideo ? String(overlayVideo.volume) : '1';

    const updateVolUI = () => {
      if (!overlayVideo) return;
      _syncVolUI(overlayVideo.volume, overlayVideo.muted);
    };

    addTrackedListener(overlayVideo, 'volumechange', updateVolUI);

    function toggleMute() {
      if (!overlayVideo) return;
      // Older installs may have saved zero as the volume itself.
      if (overlayVideo.volume === 0) {
        overlayVideo.volume = 0.5;
        overlayVideo.muted = false;
      } else {
        overlayVideo.muted = !overlayVideo.muted;
      }
      saveVolume(overlayVideo.volume, overlayVideo.muted);
      updateVolUI();
    }
    muteBtn.addEventListener('click', toggleMute);

    volSlider.addEventListener('input', () => {
      if (!overlayVideo) return;
      const val = parseFloat(volSlider.value);
      // Treat zero as mute so an explicit unmute restores the previous level.
      if (val > 0) overlayVideo.volume = val;
      overlayVideo.muted  = val === 0;
      // Debounced: the slider fires continuously while dragging; we don't need
      // a GM write on every frame. Discrete mute actions use saveVolume directly.
      saveVolumeDebounced(overlayVideo.volume, overlayVideo.muted);
      updateVolUI();
    });

    // Go-Live / sync-to-live-edge button
    const syncBtn = document.createElement('button');
    syncBtn.type = 'button';
    syncBtn.id        = 'ks-sync-btn';
    syncBtn.className = 'ks-ctrl-btn';
    syncBtn.title      = 'Jump to live edge (L)';
    syncBtn.setAttribute('aria-label', 'Jump to live edge');
    setIcon(syncBtn, 'syncLive');
    syncBtn.addEventListener('click', () => syncToLive());

    // LIVE badge
    const liveBadge = document.createElement('button');
    liveBadge.type = 'button';
    liveBadge.title = syncBtn.title;
    liveBadge.setAttribute('aria-label', 'Jump to live edge');
    liveBadge.addEventListener('click', syncToLive);
    liveBadge.id          = 'ks-live-badge';
    liveBadge.textContent = 'LIVE';

    left.appendChild(playBtn);
    left.appendChild(muteBtn);
    left.appendChild(volSlider);
    left.appendChild(syncBtn);
    left.appendChild(liveBadge);

    // ── Spacer ────────────────────────────────────────────────────────────
    const spacer = document.createElement('div');
    spacer.style.flex = '1';

    // ── Right group ───────────────────────────────────────────────────────
    const right = document.createElement('div');
    right.className = 'ks-ctrl-group';

    const quality = createQualityControl();
    right.appendChild(quality);

    // Fullscreen
    const fsBtn = document.createElement('button');
    fsBtn.type = 'button';
    fsBtn.id        = 'ks-fs-btn';
    fsBtn.className = 'ks-ctrl-btn';
    fsBtn.title      = 'Fullscreen (F)';
    fsBtn.setAttribute('aria-label', 'Toggle fullscreen');
    setIcon(fsBtn, 'fullscreen');

    fsBtn.addEventListener('click', () => toggleFullscreen());

    const onFsChange = () => {
      setIcon(fsBtn, document.fullscreenElement ? 'exitFullscreen' : 'fullscreen');
    };
    addTrackedListener(document, 'fullscreenchange', onFsChange);

    right.appendChild(fsBtn);

    // ── Keyboard shortcuts ────────────────────────────────────────────────
    const HANDLED_KEYS = new Set(['Space', 'KeyM', 'KeyF', 'KeyL']);
    const onKeyDown = (e) => {
      if (!overlayVideo || !HANDLED_KEYS.has(e.code) || e.defaultPrevented ||
          e.repeat || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const target = e.target;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable ||
          target.closest?.('button, a, [role="button"], [role="link"], [role="textbox"], [role="menuitem"], [role="slider"]')) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.code === 'Space') togglePlay();
      if (e.code === 'KeyM') toggleMute();
      if (e.code === 'KeyF') toggleFullscreen();
      if (e.code === 'KeyL') syncToLive();
    };
    // Capture phase: runs before Twitch's bubble-phase listeners, giving us
    // first pick so stopImmediatePropagation actually suppresses them.
    document.addEventListener('keydown', onKeyDown, true);
    cleanupListeners.push({ target: document, type: 'keydown', fn: onKeyDown, capture: true });

    bar.appendChild(left);
    bar.appendChild(spacer);
    bar.appendChild(right);

    _syncVolUI(volumeCache.volume, volumeCache.muted);

    return { bar, quality, syncVolUI: _syncVolUI };

    function _syncVolUI(v, m) {
      const action = m || v === 0 ? 'Unmute' : 'Mute';
      muteBtn.title = action + ' (M)';
      muteBtn.setAttribute('aria-label', action);
      setIcon(muteBtn, (m || v === 0) ? 'volumeMute' : v < 0.5 ? 'volumeLow' : 'volumeHigh');
      volSlider.value   = m ? '0' : String(v);
      const pct = (m ? 0 : v) * 100;
      volSlider.style.background = `linear-gradient(to right, #fff ${pct}%, rgba(255,255,255,0.3) ${pct}%) center / 100% 4px no-repeat`;
    }
  }

  function toggleFullscreen() {
    const target = overlayContainer || overlayVideo;
    if (!target) return;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document).catch(() => {});
    } else {
      (target.requestFullscreen || target.webkitRequestFullscreen).call(target).catch(() => {});
    }
  }

  /**
   * Seek to the live edge. hls.js exposes liveSyncPosition for this purpose.
   * Falls back to seeking to the end of the seekable range if not available.
   */
  function syncToLive() {
    if (!overlayVideo) return;
    const target = hlsInstance?.liveSyncPosition;
    if (Number.isFinite(target)) {
      overlayVideo.currentTime = target;
    } else if (overlayVideo.seekable.length > 0) {
      const end = overlayVideo.seekable.end(overlayVideo.seekable.length - 1);
      if (!isNaN(end)) overlayVideo.currentTime = end;
    }
    overlayVideo.play().catch(() => {});
  }

  // ─── Overlay ──────────────────────────────────────────────────────────────
  function mountOverlay(playerContainer, twitchVideo) {

    hideTwitchVideo(twitchVideo);

    overlayContainer = document.createElement('div');
    overlayContainer.id = 'ks-overlay-container';
    Object.assign(overlayContainer.style, {
      position:   'absolute',
      top:        '0',
      left:       '0',
      width:      '100%',
      height:     '100%',
      zIndex:     '100',
      background: '#000',
    });

    // overlayVideo must be created before buildControlBar() so its event
    // listeners inside that function reference the real element.
    overlayVideo = document.createElement('video');
    overlayVideo.id          = 'ks-overlay-video';
    overlayVideo.playsInline = true;
    Object.assign(overlayVideo.style, {
      position:  'absolute',
      top:       '0',
      left:      '0',
      width:     '100%',
      height:    '100%',
      display:   'block',
      objectFit: 'contain',
    });

    const { bar: controlBar, quality, syncVolUI: builtSyncVolUI } = buildControlBar();
    syncVolUI = builtSyncVolUI;

    overlayContainer.appendChild(overlayVideo);
    overlayContainer.appendChild(controlBar);

    const existingPos = getComputedStyle(playerContainer).position;
    if (existingPos === 'static') playerContainer.style.position = 'relative';

    playerContainer.appendChild(overlayContainer);

    if (uiPanel && uiPanel.parentNode === playerContainer) {
      overlayContainer.appendChild(uiPanel);
    }

    // Hover and keyboard focus must outlive the introductory fade timer.
    addTrackedListener(overlayContainer, 'mouseenter', () => controlBar.classList.add('ks-hover'));
    addTrackedListener(overlayContainer, 'mouseleave', () => {
      controlBar.classList.remove('ks-visible', 'ks-hover');
    });

    // ── [P7] ResizeObserver with equality guard ────────────────────────────
    // The original callback wrote overlayContainer.style.width/height = '100%'
    // unconditionally on every resize event, triggering unnecessary style
    // recalculations even when the values hadn't changed. Since the overlay's
    // inline styles are initialised to '100%' and nothing else changes them,
    // the write is almost always a no-op in practice. The equality guard makes
    // that explicit and avoids the style invalidation entirely during normal
    // resize events where values have not drifted.
    resizeObserver = new ResizeObserver(() => {
      if (!overlayContainer) return;
      if (overlayContainer.style.width  !== '100%') overlayContainer.style.width  = '100%';
      if (overlayContainer.style.height !== '100%') overlayContainer.style.height = '100%';
    });
    resizeObserver.observe(playerContainer);

    startTheatreObserver(playerContainer);
    return quality;
  }

  // ─── Theatre mode observer ────────────────────────────────────────────────
  /**
   * Watches for Twitch theatre-mode / fullscreen class changes on the player
   * wrapper. When a change is detected the overlay dimensions are re-anchored
   * after one animation frame.
   *
   * [P10] The ancestor walk (up to 6 elements) is now cached in _theatreWatchTarget
   * so it only happens once per channel session rather than on every safeReInit()
   * cycle. The cache is cleared in onNavigate() alongside _playerContainerCache.
   */
  function startTheatreObserver(playerContainer) {
    if (theatreObserver) { theatreObserver.disconnect(); theatreObserver = null; }

    // Use cached target if still in the document; otherwise re-walk.
    if (!(_theatreWatchTarget && document.contains(_theatreWatchTarget))) {
      _theatreWatchTarget = playerContainer;
      let el = playerContainer.parentElement;
      for (let i = 0; i < 6 && el && el !== document.body; i++, el = el.parentElement) {
        const cls = el.className || '';
        if (/theatre|theater|fullscreen/i.test(cls)) { _theatreWatchTarget = el; break; }
      }
    }

    theatreObserver = new MutationObserver(() => {
      if (!overlayContainer) return;
      requestAnimationFrame(() => {
        if (!overlayContainer) return;
        overlayContainer.style.width  = '100%';
        overlayContainer.style.height = '100%';
      });
    });

    theatreObserver.observe(_theatreWatchTarget, { attributes: true, attributeFilter: ['class', 'style'] });
  }

  // ─── Ad-swap guard ────────────────────────────────────────────────────────
  function handlePossibleAdSwap(playerContainer) {
    const currentVideo = getTwitchVideoIn(playerContainer);
    if (!currentVideo) return;

    if (currentVideo !== knownTwitchVideo) {
      console.info('[KickSwap] Twitch video element replaced (ad/remount) — re-hiding.');
      restoreTwitchVideo();
      hideTwitchVideo(currentVideo);
    }
  }

  // ─── UI Panel (badge + channel override) ─────────────────────────────────
  function mountUiPanel(playerContainer) {
    if (uiPanel) return;

    if (!document.getElementById('ks-styles')) {
      const style = document.createElement('style');
      style.id = 'ks-styles';
      style.textContent = `
        #ks-ui-panel, .ks-notice {
          --ks-inset: clamp(8px, 3%, 14px);
          position: absolute;
          z-index: 201;
          left: var(--ks-inset);
          font: 500 12px/1.35 Inter, "Segoe UI", sans-serif;
          color: #fafafd;
          text-align: left;
        }
        #ks-ui-panel, #ks-ui-panel *, .ks-notice, .ks-notice * { box-sizing: border-box; }
        #ks-ui-panel {
          container-type: size;
          top: var(--ks-inset);
          bottom: 6px;
          right: var(--ks-inset);
          display: flex;
          flex-direction: column;
          align-items: flex-start;
          gap: 8px;
          opacity: 0;
          transition: opacity .2s;
          pointer-events: none;
        }
        #ks-ui-panel:is(.ks-visible, .ks-hover, :focus-within, :has(#ks-edit-btn[aria-expanded=true])),
        :hover > #ks-ui-panel { opacity: 1; }
        #ks-ui-panel:is(.ks-visible, .ks-hover, :focus-within, :has(#ks-edit-btn[aria-expanded=true])) > *,
        :hover > #ks-ui-panel > * { pointer-events: auto; }
        #ks-source-tools, #ks-badge, #ks-ui-panel button, .ks-notice button {
          display: flex;
          align-items: center;
          gap: 6px;
        }
        #ks-source-tools { flex-wrap: wrap; flex: none; max-width: 100%; }
        #ks-ui-panel button, .ks-notice button {
          justify-content: center;
          color: inherit;
          font: inherit;
          font-weight: 600;
          cursor: pointer;
          border: 0;
          border-radius: 6px;
          background: transparent;
          padding: 0;
        }
        #ks-badge, #ks-source-tools button {
          height: 30px;
          padding: 0 10px;
          background: #111116f5;
          border: 1px solid #ffffff38;
          border-radius: 8px;
          box-shadow: 0 1px 4px #0003;
          white-space: nowrap;
          user-select: none;
        }
        #ks-ui-panel svg, .ks-notice svg { width: 16px; height: 16px; flex: none; }
        #ks-source-tools #ks-edit-btn { width: 30px; padding: 0; }
        #ks-badge { color: #c5a0ff; border-color: #c5a0ff80; letter-spacing: .55px; font-weight: 750; }
        #ks-badge-dot {
          width: 7px; height: 7px;
          border-radius: 50%;
          background: currentColor;
          box-shadow: 0 0 7px currentColor;
        }
        #ks-badge.kick-active, #ks-badge.ks-blocked { color: #80fa4c; border-color: #80fa4c80; }
        #ks-badge.ks-checking { color: #ddd; border-color: #ffffff40; }
        #ks-ui-panel:has(.ks-recovery) { opacity: 1; }
        #ks-ui-panel:has(.ks-recovery):not(:hover, :focus-within, .ks-hover, .ks-visible) #ks-source-tools button { visibility: hidden; }
        #ks-badge.ks-recovery { color: #ffce77; border-color: #ffce7780; }
        @media (prefers-reduced-motion: no-preference) {
          #ks-badge:is(.ks-checking,.ks-recovery) #ks-badge-dot { animation: ks-pulse 1s ease-in-out infinite; }
        }
        @keyframes ks-pulse { 50% { opacity: .35; } }
        #ks-ui-panel :focus-visible, .ks-notice :focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
        #ks-edit-form {
          width: min(280px, 100%);
          min-height: 0;
          overflow-y: auto;
          overscroll-behavior: contain;
          background: #17171e;
          border: 1px solid #ffffff2b;
          border-radius: 12px;
          box-shadow: 0 8px 32px #0006;
          padding: 10px 14px 14px;
          color: #c5c4ce;
        }
        #ks-edit-form[hidden], #ks-edit-error[hidden] { display: none; }
        #ks-edit-heading, #ks-channel-row, #ks-edit-actions {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
        }
        #ks-edit-heading { color: #f7f7fa; font-weight: 700; font-size: 14px; margin-bottom: 8px; }
        #ks-ui-panel #ks-edit-close, .ks-notice button { width: 28px; height: 28px; flex: none; }
        #ks-channel-row { padding-bottom: 10px; border-bottom: 1px solid #36363f; margin-bottom: 10px; }
        #ks-channel-name { color: #c5a0ff; font-size: 13px; overflow-wrap: anywhere; }
        #ks-username-input {
          display: block;
          width: 100%;
          margin-top: 5px;
          padding: 7px 10px;
          border: 1px solid #63636f;
          border-radius: 6px;
          background: #0e0e13;
          color: #fff;
          font: 400 14px/1.4 Inter, "Segoe UI", sans-serif;
        }
        #ks-username-input[aria-invalid=true] { border-color: #ff7888; }
        #ks-edit-error { margin-top: 6px; color: #ff98a6; }
        #ks-edit-actions { margin-top: 14px; flex-wrap: wrap; color: #fff; }
        #ks-edit-actions button { padding: 0 12px; min-height: 32px; background: #303037; }
        #ks-ui-panel button:is(:hover,:focus-visible,[aria-expanded=true]), .ks-notice button:hover { background: #414149; }
        #ks-edit-actions #ks-save-btn { min-width: 72px; color: #0a1e0b; background: #80fa4c; }
        #ks-edit-actions #ks-save-btn:hover { background: #a0ff79; }
        #ks-edit-actions button:disabled { opacity: .6; cursor: wait; }
        .ks-notice {
          top: calc(var(--ks-inset) + 39px);
          z-index: 200;
          display: flex;
          align-items: center;
          gap: 8px;
          max-width: calc(100% - 2 * var(--ks-inset));
          padding: 5px 6px 5px 12px;
          border: 1px solid #ffffff35;
          border-radius: 8px;
          background: #18181f;
          box-shadow: 0 4px 18px #0003;
          overflow-wrap: anywhere;
          cursor: pointer;
        }
        #ks-edit-actions button[data-confirmed] { opacity: 1; cursor: default; }
        @media (pointer: coarse) {
          #ks-badge, #ks-ui-panel button, .ks-notice button { min-height: 44px; }
          #ks-source-tools { pointer-events: auto; }
          #ks-ui-panel { opacity: 1; }
          #ks-username-input { font-size: 16px; }
          .ks-notice { top: calc(var(--ks-inset) + 52px); }
        }

        /* A short player cannot fit the editor below the source toolbar. */
        @container (max-height: 248px) {
          #ks-ui-panel:has(#ks-edit-form:not([hidden])) #ks-source-tools { display: none; }
          #ks-edit-form { padding: 5px 10px 9px; width: min(312px, 100%); }
          #ks-edit-heading { margin: 0; font-size: 13px; }
          #ks-channel-row { padding: 0; margin: 0 0 5px; border: 0; }
          #ks-username-input { margin-top: 2px; padding: 4px 8px; }
          #ks-edit-actions { margin-top: 7px; }
          #ks-edit-error { margin: 3px 0 0; font-size: 11px; }
        }
        #ks-overlay-container { container-type: size; }
        @container (max-height: 310px) {
          #ks-overlay-container:has(#ks-edit-form:not([hidden])) #ks-controls,
          #ks-overlay-container:has(#ks-quality[aria-expanded=true]) #ks-ui-panel {
            visibility: hidden;
          }
        }
        #ks-controls {
          position: absolute;
          inset: auto 0 0;
          height: 48px;
          padding: 0 12px 6px;
          display: flex;
          align-items: center;
          box-sizing: border-box;
          font: 600 12px/1.35 Inter, "Segoe UI", sans-serif;
          color: #fafafd;
          container-type: inline-size;
          z-index: 102;
          opacity: 0;
          pointer-events: none;
          transition: opacity .18s ease;
        }
        #ks-controls::before {
          content: "";
          position: absolute;
          z-index: -1;
          inset: -48px 0 0;
          background: linear-gradient(transparent, #06061355 40%, #04040bf2);
          pointer-events: none;
        }
        #ks-controls.ks-visible,
        #ks-controls.ks-hover,
        #ks-overlay-container:hover > #ks-controls,
        #ks-controls:has(:focus-visible, #ks-quality[aria-expanded="true"]) {
          opacity: 1;
          pointer-events: auto;
        }
        #ks-controls .ks-ctrl-group { display: flex; align-items: center; gap: 3px; }
        #ks-controls .ks-ctrl-btn, #ks-live-badge {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex: none;
          height: 34px;
          width: 34px;
          padding: 0;
          color: inherit;
          background: transparent;
          border: 0;
          border-radius: 7px;
          cursor: pointer;
        }
        #ks-controls .ks-ctrl-btn:is(:hover,:focus-visible), #ks-live-badge:hover { background: #ffffff26; }
        #ks-controls .ks-ctrl-btn svg { width: 20px; height: 20px; flex: none; }
        #ks-overlay-container :is(button,input):focus-visible,
        #ks-ui-panel :is(button,input):focus-visible {
          outline: 2px solid #fff;
          outline-offset: 2px;
        }
        #ks-vol-slider {
          appearance: none;
          width: 76px;
          height: 24px;
          border: none;
          padding: 0;
          cursor: pointer;
          margin: 0 8px 0 3px;
        }
        #ks-vol-slider::-webkit-slider-thumb {
          appearance: none;
          width: 13px;
          height: 13px;
          border-radius: 50%;
          background: #fff;
        }
        #ks-vol-slider::-moz-range-thumb {
          width: 13px;
          height: 13px;
          border: 0;
          border-radius: 50%;
          background: #fff;
        }
        #ks-live-badge {
          width: auto;
          padding: 0 7px;
          gap: 7px;
          font: 750 11px/1.3 Inter, "Segoe UI", sans-serif;
          letter-spacing: .06em;
        }
        #ks-live-badge::before {
          content: "";
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: #ff515e;
          box-shadow: 0 0 8px #ff515e99;
        }
        @container (max-width: 420px) {
          #ks-controls .ks-ctrl-group { gap: 1px; }
          #ks-controls .ks-ctrl-btn { width: 30px; }
          #ks-live-badge { padding: 0 4px; }
          #ks-vol-slider { width: 40px; margin: 0 3px; }
        }
        @container (max-width: 330px) {
          #ks-live-badge { display: none; }
        }
        @container (max-width: 289px) {
          #ks-vol-slider { display: none; }
        }
        @container (max-width: 236px) {
          #ks-controls #ks-sync-btn { display: none; }
        }
        #ks-click-prompt {
          position: absolute;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 10px;
          padding: 12px 18px;
          color: #fff;
          font: 650 15px/1.35 Inter, "Segoe UI", sans-serif;
          white-space: nowrap;
          background: #121217;
          border-radius: 12px;
          border: 1px solid #ffffff3b;
          box-shadow: 0 5px 26px #0004;
          z-index: 101;
        }
        #ks-overlay-container:has(#ks-click-prompt) #ks-overlay-video { filter: brightness(.55); }
        #ks-click-prompt { cursor: pointer; }
        #ks-click-prompt:hover { background: #28282f; }
        #ks-click-prompt svg { order: -1; width: 21px; height: 21px; color: #80fa4c; }
        #ks-quality-wrap[hidden], #ks-quality-menu[hidden], #ks-quality[hidden] { display: none; }
        #ks-quality-wrap { position: static; }
        #ks-controls #ks-quality {
          width: auto;
          gap: 7px;
          padding: 0 9px;
          font: 600 12px/1.35 'Inter', sans-serif;
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
        }
        #ks-controls #ks-quality svg, #ks-quality-menu svg { width: 17px; height: 17px; flex: none; }
        #ks-quality-menu {
          position: absolute;
          right: 14px;
          bottom: calc(100% + 5px);
          width: min(223px, 100% - 28px);
          max-height: min(100vh - 76px, 100cqh - 72px);
          box-sizing: border-box;
          padding: 6px;
          overflow-y: auto;
          overscroll-behavior: contain;
          scrollbar-width: thin;
          color-scheme: dark;
          color: #f7f7fa;
          background: #17171e;
          border: 1px solid #ffffff2b;
          border-radius: 12px;
          box-shadow: 0 8px 32px #0006;
          font: 700 14px/1.35 'Inter', sans-serif;
          font-variant-numeric: tabular-nums;
          text-align: left;
        }
        #ks-quality-menu > div:first-child {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 0 2px 5px 9px;
          margin-bottom: 5px;
          border-bottom: 1px solid #36363f;
        }
        #ks-quality-menu button {
          display: flex;
          align-items: center;
          gap: 8px;
          border: none;
          border-radius: 6px;
          background: transparent;
          color: inherit;
          cursor: pointer;
          font: 500 13px/1.35 'Inter', sans-serif;
          padding: 0 10px;
          min-height: 32px;
          width: 100%;
        }
        #ks-quality-menu #ks-quality-close { width: 28px; min-height: 28px; padding: 0; justify-content: center; color: #cccbd5; }
        #ks-quality-menu button:hover { background: #38383f; }
        #ks-quality-menu button:focus-visible { outline: 2px solid #fff; outline-offset: -2px; }
        #ks-quality-options button[aria-pressed=true] { color: #80fa4c; background: #223025; font-weight: 650; }
        #ks-quality-options button[aria-pressed=true]:hover { background: #30402f; }
        #ks-quality-options button svg { margin-left: auto; }
        #ks-quality-options button[aria-pressed=false] svg { visibility: hidden; }
        #ks-quality-options button small { font-size: 11px; color: #b6b5c3; font-weight: 500; }
        #ks-quality-options button:nth-child(2) { margin-bottom: 11px; position: relative; }
        #ks-quality-options button:nth-child(2)::after {
          content: ''; position: absolute; left: 4px; right: 4px; bottom: -6px;
          border-bottom: 1px solid #36363f;
        }
        @container (max-width: 455px) {
          #ks-controls #ks-quality { padding: 0 6px; gap: 5px; }
          #ks-quality-menu { right: 10px; }
        }
        @media (pointer: coarse) {
          #ks-quality-menu button, #ks-quality-menu #ks-quality-close { min-height: 44px; }
          #ks-quality-menu #ks-quality-close { width: 44px; }
        }
        #ks-controls:has(#ks-quality[aria-expanded=true]) { z-index: 220; }
        #ks-controls #ks-quality[aria-expanded=true] { background: #ffffff21; }
        @media (pointer: coarse) {
          #ks-controls { opacity: 1; pointer-events: auto; padding-bottom: 0; }
          #ks-controls .ks-ctrl-btn { min-height: 44px; }
        }
      `;
      document.head.appendChild(style);
    }

    const panel = document.createElement('div');
    uiPanel = panel;
    panel.id = 'ks-ui-panel';

    function add(parent, tag, id, text) {
      const el = document.createElement(tag);
      if (id) el.id = id;
      if (text) el.textContent = text;
      if (tag === 'button') el.type = 'button';
      parent.appendChild(el);
      return el;
    }

    function iconButton(parent, id, icon, title) {
      const button = add(parent, 'button', id);
      button.title = title;
      button.setAttribute('aria-label', title);
      button.appendChild(makeIcon(icon));
      return button;
    }

    const tools = add(panel, 'div', 'ks-source-tools');
    const badge = add(tools, 'div', 'ks-badge');
    badge.setAttribute('role', 'status');
    add(badge, 'span', 'ks-badge-dot');
    add(badge, 'span', 'ks-badge-label');
    const switchBtn = add(tools, 'button', 'ks-twitch-btn');
    const editBtn = iconButton(tools, 'ks-edit-btn', 'edit', 'Edit Kick channel');
    editBtn.setAttribute('aria-expanded', 'false');
    editBtn.setAttribute('aria-controls', 'ks-edit-form');

    const form = add(panel, 'div', 'ks-edit-form');
    form.hidden = true;
    form.setAttribute('role', 'group');
    form.setAttribute('aria-label', 'Channel match');
    const heading = add(form, 'div', 'ks-edit-heading', 'Channel match');
    const closeBtn = iconButton(heading, 'ks-edit-close', 'close', 'Close editor');
    const channel = add(form, 'div', 'ks-channel-row', 'Twitch channel');
    add(channel, 'strong', 'ks-channel-name', currentChannel);
    const label = add(form, 'label', null, 'Kick username');
    const input = add(form, 'input', 'ks-username-input');
    label.htmlFor = input.id;
    input.type = 'text';
    input.maxLength = 30;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = currentChannel;
    const error = add(form, 'div', 'ks-edit-error');
    error.setAttribute('role', 'alert');
    input.setAttribute('aria-describedby', error.id);
    const actions = add(form, 'div', 'ks-edit-actions');
    const resetBtn = add(actions, 'button', 'ks-clear-btn', 'Reset to Auto');
    const saveBtn = add(actions, 'button', 'ks-save-btn', 'Save');
    (overlayContainer || playerContainer).appendChild(panel);
    updateUiBadge();

    function showError(message = '', invalid = false) {
      error.hidden = !message;
      error.textContent = message;
      input.setAttribute('aria-invalid', String(invalid));
    }
    showError();

    function dismissOutside(event) {
      if (!panel.contains(event.target)) closeEditor(false);
    }

    let confirmationTimer = null;
    let editSession = 0;
    actions.setAttribute('aria-live', 'polite');

    function closeEditor(restoreFocus = true) {
      editSession++;
      form.hidden = true;
      if (confirmationTimer !== null) {
        clearTimeout(confirmationTimer);
        confirmationTimer = null;
        saveBtn.textContent = 'Save';
        resetBtn.textContent = 'Reset to Auto';
        saveBtn.removeAttribute('data-confirmed');
        resetBtn.removeAttribute('data-confirmed');
        saveBtn.disabled = resetBtn.disabled = input.readOnly = false;
      }
      editBtn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside, true);
      if (restoreFocus) editBtn.focus();
      pendingPanelNotice?.();
    }

    cleanupPanel = () => {
      removePanelNotice?.();
      closeEditor(false);
    };

    switchBtn.addEventListener('click', () => {
      removePanelNotice?.();
      closeEditor(false);
      disabledForSession = !disabledForSession;
      if (disabledForSession) {
        destroyKickPlayer();
      } else {
        hlsRetryCount = 0;
        safeReInit('manual');
      }
    });

    editBtn.addEventListener('click', async () => {
      if (!form.hidden) return closeEditor();
      removePanelNotice?.();
      showError();
      form.hidden = false;
      editBtn.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', dismissOutside, true);
      document.addEventListener('focusin', dismissOutside, true);
      input.value = '';
      input.focus();
      const mappings = await loadMappings();
      if (panel !== uiPanel || form.hidden || input.value) return;
      input.value = mappings[currentChannel] || currentChannel;
      input.select();
    });
    closeBtn.addEventListener('click', () => closeEditor());
    input.addEventListener('input', () => showError());

    async function changeMapping(reset) {
      if (panel !== uiPanel || !currentChannel || saveBtn.disabled) return;
      const username = reset ? null : sanitiseUsername(input.value);
      if (!reset && !username) {
        showError('Use 1–30 letters, numbers, dashes or underscores.', true);
        input.focus();
        return;
      }
      showError();
      const session = editSession;
      saveBtn.disabled = resetBtn.disabled = input.readOnly = true;
      try {
        if (reset) await removeMapping(currentChannel);
        else await saveMapping(currentChannel, username);
      } catch {
        if (session === editSession) showError('Could not save this change. Check userscript storage and try again.');
        return;
      } finally {
        saveBtn.disabled = resetBtn.disabled = input.readOnly = false;
      }
      if (panel !== uiPanel) return;
      if (!form.hidden && session === editSession) {
        const button = reset ? resetBtn : saveBtn;
        button.textContent = reset ? '✓ Reset' : '✓ Saved';
        button.setAttribute('data-confirmed', 'true');
        saveBtn.disabled = resetBtn.disabled = input.readOnly = true;
        confirmationTimer = setTimeout(() => {
          if (panel === uiPanel) closeEditor(form.contains(document.activeElement));
        }, 800);
      }
      if (username) cacheDelete(username);
      hlsRetryCount = 0;
      if (reset) safeReInit();
      else safeReInit('manual');
    }
    saveBtn.addEventListener('click', () => changeMapping(false));
    resetBtn.addEventListener('click', () => changeMapping(true));
    form.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeEditor();
      }
    });
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      if (!event.repeat) changeMapping(false);
    });
  }

  let pendingPanelNotice = null;

  function showPanelNotice(type, text) {
    removePanelNotice?.();
    const form = document.getElementById('ks-edit-form');
    if (!form) return;
    if (!form.hidden) {
      // A fast response may arrive before the inline confirmation closes.
      pendingPanelNotice = () => showPanelNotice(type, text);
      removePanelNotice = () => {
        pendingPanelNotice = null;
        removePanelNotice = null;
      };
      return;
    }
    const host = overlayContainer || getTwitchPlayerContainer();
    if (!host) return;
    const notice = document.createElement('div');
    notice.id = type === 'offline' ? 'ks-offline-badge' : type === 'ended' ? 'ks-ended-toast' : 'ks-playback-error';
    notice.className = 'ks-notice';
    const message = document.createElement('span');
    message.setAttribute('role', 'status');
    message.textContent = text;
    notice.appendChild(message);
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.setAttribute('aria-label', 'Dismiss notification');
    dismissBtn.appendChild(makeIcon('close'));
    notice.appendChild(dismissBtn);
    host.appendChild(notice);
    function dismiss() {
      clearTimeout(timer);
      notice.remove();
      if (removePanelNotice === dismiss) removePanelNotice = null;
    }
    const timer = setTimeout(dismiss, type === 'failure' ? 4000 : 3000);
    removePanelNotice = dismiss;
    notice.addEventListener('click', dismiss);
  }

  function updateUiBadge(state) {
    const badge = document.getElementById('ks-badge');
    const label = document.getElementById('ks-badge-label');
    const button = document.getElementById('ks-twitch-btn');
    if (!badge || !label || !button) return;

    const checking = state === 'checking';
    const blocked = state === 'blocked';
    const recovery = state === 'recovery';
    badge.classList.toggle('kick-active', isKickActive && !state);
    badge.classList.toggle('ks-checking', checking);
    badge.classList.toggle('ks-blocked', blocked);
    badge.classList.toggle('ks-recovery', recovery);
    label.textContent = checking ? 'CHECKING KICK…' : blocked ? 'PLAY KICK' :
      recovery ? 'RECONNECTING…' : isKickActive ? 'KICK' : 'TWITCH';
    badge.title = checking ? 'Checking Kick availability' : blocked ? 'Press Play Kick to watch' :
      recovery ? 'Retrying the Kick stream' : isKickActive ? 'Video source: Kick' : 'Video source: Twitch';

    button.textContent = disabledForSession ? 'Use Kick' : (isKickActive || state) ? 'Use Twitch' : 'Stay on Twitch';
    button.title = disabledForSession ? 'Check Kick and switch if live' :
      'Keep using Twitch until you change channels or choose Use Kick';
    button.prepend(makeIcon('swap'));
  }

  // Twitch can replace an entire player ancestor after hydration. Watch direct
  // children along this path only, so chat and other subtrees stay out of scope.
  function watchPanel(playerContainer, reason) {
    // The Twitch container outlives the Kick overlay, including source switches.
    stopPanelHover?.();
    const panel = uiPanel;
    const enter = () => panel.classList.add('ks-hover');
    const leave = () => panel.classList.remove('ks-visible', 'ks-hover');
    playerContainer.addEventListener('mouseenter', enter);
    playerContainer.addEventListener('mouseleave', leave);
    stopPanelHover = () => {
      playerContainer.removeEventListener('mouseenter', enter);
      playerContainer.removeEventListener('mouseleave', leave);
      if (!playerContainer.contains(panel)) leave();
    };
    panelObserver?.disconnect();
    panelObserver = new MutationObserver(() => {
      if (!uiPanel || uiPanel.isConnected) return;
      panelObserver.disconnect();
      const resume = initInProgress ? reason : 'auto';
      destroyKickPlayer();
      waitForPlayer(resume);
    });
    for (let node = playerContainer; node; node = node.parentElement) {
      panelObserver.observe(node, { childList: true });
    }
  }

  function destroyUiPanel() {
    cleanupPanel?.();
    cleanupPanel = null;
    stopPanelHover?.();
    stopPanelHover = null;
    panelObserver?.disconnect();
    panelObserver = null;
    if (uiPanel && uiPanel.parentNode) uiPanel.parentNode.removeChild(uiPanel);
    uiPanel = null;
  }

  // ─── Periodic live-status check ───────────────────────────────────────────
  function startLiveCheck(kickUsername) {
    const owner = generation;
    if (liveCheckTimer) { clearInterval(liveCheckTimer); liveCheckTimer = null; }
    let pending = false;
    const check = async () => {
      if (pending || !isKickActive || !kickUsername || owner !== generation) return;
      pending = true;
      let url;
      try {
        url = await fetchKickHlsUrl(kickUsername, true);
      } catch {
        console.warn('[KickSwap] Live status check failed.');
        return;
      } finally {
        pending = false;
      }
      if (owner === generation && url === null && isKickActive) {
        console.info('[KickSwap] Kick stream is no longer live — falling back to Twitch.');
        destroyKickPlayer();
        showPanelNotice('ended', 'Kick stream ended. Back on Twitch.');
      }
    };
    liveCheckTimer = setInterval(check, LIVE_CHECK_INTERVAL_MS);
    addTrackedListener(overlayVideo, 'ended', check);
  }

  // ─── Core Init ────────────────────────────────────────────────────────────
  async function initKickSwap(reason = 'auto') {
    if (initInProgress || overlayContainer) return;
    const owner = generation;
    initInProgress = true;
    try {
      await _initKickSwap(owner, reason);
    } catch (error) {
      if (owner === generation) {
        if (overlayContainer || reason !== 'auto') playbackFailed("Couldn't load Kick. Using Twitch.");
        else destroyKickPlayer();
      }
      console.warn('[KickSwap] Could not start playback.', error?.name);
    } finally {
      if (owner === generation) initInProgress = false;
    }
  }

  async function _initKickSwap(owner, reason) {
    const channel = getTwitchChannel();
    if (!channel) return;
    currentChannel = channel;

    const playerContainer = getTwitchPlayerContainer();
    const twitchVideo     = getTwitchVideo();
    if (!playerContainer || !twitchVideo) return;

    if (!uiPanel) mountUiPanel(playerContainer);
    else if (uiPanel.parentNode !== playerContainer) playerContainer.appendChild(uiPanel);
    watchPanel(playerContainer, reason);
    if (disabledForSession) return;
    removePanelNotice?.();

    const mappings = await loadMappings();
    if (owner !== generation || getTwitchChannel() !== channel) return;

    const kickUsername = mappings[channel] || channel;
    currentKickUser = kickUsername;

    updateUiBadge(reason === 'retry' ? 'recovery' : 'checking');

    const [hlsUrl] = await Promise.all([fetchKickHlsUrl(kickUsername), loadVolumeCached()]);
    if (owner !== generation || getTwitchChannel() !== channel) return;
    if (!playerContainer.isConnected || twitchVideo !== getTwitchVideo()) {
      destroyKickPlayer();
      waitForPlayer(reason);
      return;
    }

    if (!hlsUrl) {
      updateUiBadge();
      // A routine miss is normal. Explain only explicit requests and interruptions.
      if (reason === 'retry') {
        if (hlsUrl === null) showPanelNotice('ended', 'Kick stream ended. Back on Twitch.');
        else showPanelNotice('failure', "Couldn't reconnect. Back on Twitch.");
      } else if (reason === 'manual') {
        if (hlsUrl === null) showPanelNotice('offline', 'Kick is currently offline.');
        else showPanelNotice('failure', "Couldn't check Kick. Using Twitch.");
      }
      return;
    }

    const quality = mountOverlay(playerContainer, twitchVideo);
    startWatchdog(playerContainer);
    startLiveCheck(kickUsername);
    startHlsPlayback(hlsUrl, quality);
  }

  // ─── Navigation & Lifecycle ───────────────────────────────────────────────

  function safeReInit(reason = 'auto') {
    destroyKickPlayer(reason === 'retry' ? 'recovery' : undefined);
    return initKickSwap(reason);
  }

  // ─── Watchdog ─────────────────────────────────────────────────────────────
  function startWatchdog(playerContainer) {
    if (watchdogObserver) { watchdogObserver.disconnect(); watchdogObserver = null; }

    watchdogObserver = new MutationObserver(() => {
      if (overlayContainer && !overlayContainer.isConnected) {
        console.info('[KickSwap] Overlay removed (likely ad or player remount) — re-initialising.');
        watchdogObserver.disconnect();
        watchdogObserver = null;
        safeReInit();
        return;
      }

      // Ignore control and badge updates while the original video is still mounted.
      if (overlayContainer && !playerContainer.contains(knownTwitchVideo)) {
        handlePossibleAdSwap(playerContainer);
      }
    });

    watchdogObserver.observe(playerContainer, { childList: true, subtree: true });
  }

  function onNavigate() {
    const newChannel = getTwitchChannel();
    if (newChannel === currentChannel) return;
    playerObserver?.disconnect();
    playerObserver = null;
    destroyKickPlayer();
    destroyUiPanel();
    currentKickUser    = null;
    hlsRetryCount      = 0;
    disabledForSession = false;

    // ── [P2, P10] Invalidate caches on channel navigation ─────────────────
    // destroyKickPlayer() clears _playerContainerCache already, but we also
    // clear it here explicitly in case destroyKickPlayer is skipped (e.g. when
    // Kick was never active on the previous channel).
    _playerContainerCache = null;
    // Theatre watch target is layout-dependent and may differ between channels
    // if Twitch renders different wrapper structures (e.g. /popout/ vs normal).
    _theatreWatchTarget   = null;

    currentChannel = newChannel;
    if (newChannel) waitForPlayer();
  }

  // Poll briefly, then observe the narrowest available container on slow loads.
  function waitForPlayer(reason = 'auto') {
    const owner = generation;
    const schedule = window.requestIdleCallback
      ? fn => window.requestIdleCallback(fn, { timeout: 200 })
      : fn => setTimeout(fn, 200);
    if (playerObserver) { playerObserver.disconnect(); playerObserver = null; }
    if (getTwitchVideo()) { initKickSwap(reason); return; }

    let attempts = 0;
    const MAX_ATTEMPTS = 25; // ~5 s at 200 ms timeout per attempt

    const poll = () => {
      if (owner !== generation) return;
      if (getTwitchVideo()) {
        initKickSwap(reason);
        return;
      }
      if (++attempts < MAX_ATTEMPTS) {
        schedule(poll);
      } else {
        // Idle polling exhausted — fall back to a narrowed MutationObserver.
        // `main` is Twitch's primary content container and a reliable ancestor
        // of the player. Fall through to progressively wider roots only if
        // `main` is absent (e.g. unusual Twitch page variants).
        const narrowRoot =
          document.querySelector('main') ||
          document.querySelector('[data-a-target="page-main-content"]') ||
          document.getElementById('root') ||
          document.body;

        playerObserver = new MutationObserver((_, obs) => {
          if (getTwitchVideo()) {
            obs.disconnect();
            playerObserver = null;
            initKickSwap(reason);
          }
        });
        playerObserver.observe(narrowRoot, { childList: true, subtree: true });
      }
    };

    schedule(poll);
  }

  // Module-level sentinels for the history wrapping guards.
  // We cannot tag the native history.pushState / replaceState function objects
  // with a custom property on Tampermonkey/Chrome because the script runs in an
  // isolated sandbox: writes to native cross-realm function objects are silently
  // discarded, so __ksWrapped never sticks and onNavigate fires twice on every
  // SPA navigation. A plain module-level boolean is immune to this.
  let _pushStateWrapped    = false;
  let _replaceStateWrapped = false;

  function hookNavigation() {
    if (!_pushStateWrapped) {
      const _origPushState = history.pushState.bind(history);
      history.pushState = function (...args) {
        _origPushState(...args);
        onNavigate();
      };
      _pushStateWrapped = true;
    }

    if (!_replaceStateWrapped) {
      const _origReplaceState = history.replaceState.bind(history);
      history.replaceState = function (...args) {
        _origReplaceState(...args);
        onNavigate();
      };
      _replaceStateWrapped = true;
    }

    window.addEventListener('popstate', onNavigate);

    // ── Mini player expand detection (P3 — unchanged, with rationale) ─────
    // This capture-phase click listener performs cheap boolean guard checks
    // (isKickActive, disabledForSession, initInProgress,
    // hlsRetryCount) followed by a Date.now() comparison on every click.
    // The cost is sub-microsecond in the common case (isKickActive = true
    // returns immediately). The setTimeout(0) is only scheduled when all
    // guards pass, which requires the Kick overlay to be absent and the
    // stream page to be active — a rare condition.
    //
    // A narrower listener (e.g. scoped to Twitch's mini-player expand button)
    // would reduce callback frequency but requires identifying a stable Twitch
    // selector, which is fragile across Twitch UI updates. The current
    // page-wide approach is the safe choice; the guards ensure the body of
    // the handler only executes when genuinely needed.
    let lastMiniPlayerCheck = 0;
    document.addEventListener('click', () => {
      if (overlayContainer) return;
      if (disabledForSession) return;
      if (initInProgress) return;
      if (hlsRetryCount > 0) return;
      if (Date.now() - lastMiniPlayerCheck < MINI_PLAYER_COOLDOWN) return;
      setTimeout(() => {
        const channel = getTwitchChannel();
        if (!channel) return;
        if (document.getElementById('ks-overlay-container')) return;
        lastMiniPlayerCheck = Date.now();
        if (channel !== currentChannel || !document.getElementById('ks-ui-panel')) {
          console.info('[KickSwap] Mini player expand detected — re-initialising.');
          waitForPlayer();
        }
      }, 0);
    }, true);

    // ── [P4] visibilitychange — TTL-based recheck (cacheDelete removed) ───
    // The original handler called cacheDelete(currentKickUser) unconditionally
    // before every tab-focus recheck. This bypassed the 5-minute session cache
    // TTL and triggered a fresh Kick API call on every tab-focus after the
    // 30-second VISIBILITY_RECHECK_COOLDOWN — up to 240 calls/hour for a user
    // switching tabs frequently while the Kick stream is offline.
    //
    // Fix: the cacheDelete call is removed. fetchKickHlsUrl honours the TTL
    // natively — a stale "offline" entry expires after 5 minutes and the next
    // call automatically makes a fresh request. The feature intent (detect a
    // stream coming online while away) is fully preserved: after the TTL
    // expires, the next tab-focus triggers a fresh API call as before.
    // API call rate is reduced from ≤1/30 s to ≤1/5 min for offline channels.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (!currentChannel) return;

      const overlayPresent = !!document.getElementById('ks-overlay-container');

      if (overlayContainer && !overlayPresent) {
        console.info('[KickSwap] Tab became visible — overlay missing, re-initialising.');
        safeReInit();
        return;
      }

      // Stream was offline when page loaded — recheck on tab focus.
      if (!isKickActive && !disabledForSession && getTwitchChannel() === currentChannel) {
        const now = Date.now();
        if (now - lastVisibilityRecheck < VISIBILITY_RECHECK_COOLDOWN) return;
        lastVisibilityRecheck = now;
        // [P4] cacheDelete removed — TTL in fetchKickHlsUrl handles freshness.
        initKickSwap();
      }
    });
  }

  // ── [P9] bootstrap — stream-page guard ────────────────────────────────────
  // hookNavigation() runs unconditionally so SPA navigations from non-stream
  // pages (browse → channel) are detected. waitForPlayer() is skipped for
  // non-stream URLs (VODs, clips, directory) to avoid creating a MutationObserver
  // and making a spurious Kick API call on pages where the script has nothing
  // to do.
  function bootstrap() {
    hookNavigation();
    if (getTwitchChannel()) waitForPlayer();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }

  } // end main

})();
