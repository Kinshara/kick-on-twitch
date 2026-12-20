const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync('kick-on-twitch.user.js', 'utf8');
const [, version, pin] = source.match(/hls\.js@([\d.]+)\/dist\/hls\.min\.js#sha256-(\S+)/);
const fixture = '/* fixture library */';
const fixtureHash = require('node:crypto').createHash('sha256').update(fixture).digest('base64');
const testSource = source.replaceAll(pin, fixtureHash);
const tick = () => new Promise(resolve => setImmediate(resolve));
const live = { is_live: true, playback_url: 'https://a.live-video.net/live.m3u8' };

class Element extends EventTarget {
  children = [];
  style = {};
  classList = {
    values: new Set(),
    add(...names) { names.forEach(name => this.values.add(name)); },
    remove(...names) { names.forEach(name => this.values.delete(name)); },
    toggle(name, enabled) { if (enabled) this.add(name); else this.remove(name); },
    contains(name) { return this.values.has(name); },
  };
  get isConnected() { return this.root || !!this.parentNode?.isConnected; }
  get parentElement() { return this.parentNode; }
  get firstChild() { return this.children[0]; }
  appendChild(child) {
    child.remove();
    this.children.push(child);
    child.parentNode = this;
    return child;
  }
  prepend(child) {
    child.remove();
    this.children.unshift(child);
    child.parentNode = this;
  }
  removeChild(child) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = null;
  }
  remove() { this.parentNode?.removeChild(this); }
  find(id) {
    if (this.id === id) return this;
    for (const child of this.children) {
      const found = child.find(id);
      if (found) return found;
    }
  }
  click() { this.dispatchEvent(new Event('click')); }
  pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
  async play() {
    if (this.allowPlayback && !this.allowPlayback(this.muted)) {
      throw new DOMException('Autoplay blocked', 'NotAllowedError');
    }
    this.paused = false;
    this.dispatchEvent(new Event('play'));
    this.dispatchEvent(new Event('playing'));
  }
  attributes = new Map();
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  contains(el) { return !!el && (el === this || this.contains(el.parentNode)); }
  closest(selector) {
    const tags = selector.toUpperCase().split(/,\s*/);
    return tags.includes(this.tagName) ? this : this.parentNode?.closest(selector);
  }
  focus() { this.ownerDocument.activeElement = this; }
  select() {}
  load() {}
  canPlayType() { return 'maybe'; }
}

// Node's EventTarget has no DOM tree. Dispatch to the listener's host while
// preserving the original target for document capture and delegated handlers.
function keydown(host, target, key, modifiers = {}) {
  const event = new Event('keydown', { cancelable: true });
  Object.defineProperty(event, 'target', { value: target });
  const code = key === ' ' ? 'Space' : key.length === 1 ? 'Key' + key.toUpperCase() : key;
  const { defaultPrevented, ...flags } = modifiers;
  Object.assign(event, { key, code, ...flags });
  if (defaultPrevented) event.preventDefault();
  host.dispatchEvent(event);
  return event.defaultPrevented;
}

// Run a single scheduled callback as a browser would, removing it before invocation.
function fireTimer(timers, delay) {
  const matches = [...timers].filter(([, ms]) => ms === delay);
  assert.equal(matches.length, 1, 'expected one timer for ' + delay + ' ms');
  const [[callback]] = matches;
  timers.delete(callback);
  return callback();
}

async function browser(storage = {}, allowPlayback, resource = {}) {
  const document = new Element();
  document.root = true;
  let player = document.appendChild(new Element());
  const video = player.appendChild(new Element());
  Object.assign(video, { muted: true, paused: true });
  player.querySelector = () => video;
  const get = id => document.find('ks-' + id);
  Object.assign(document, {
    head: document.appendChild(new Element()),
    createElement: tag => {
      const element = new Element();
      element.tagName = tag.toUpperCase();
      element.ownerDocument = document;
      if (tag === 'video') element.allowPlayback = allowPlayback;
      return element;
    },
    createElementNS: () => new Element(),
    querySelector: () => player, contains: el => el.isConnected,
    getElementById: id => document.find(id), visibilityState: 'visible',
  });
  const requests = [], timers = new Map();
  const location = { pathname: '/one' };
  const history = { pushState() {}, replaceState() {} };
  const observers = new Map();
  class Observer {
    constructor(callback) { this.callback = callback; }
    observe(node) { observers.set(this, node); }
    disconnect() { observers.delete(this); }
  }
  async function replacePlayer() {
    const previous = player;
    previous.remove();
    player = document.appendChild(new Element());
    const replacement = player.appendChild(new Element());
    player.querySelector = () => replacement;
    for (const [observer, node] of [...observers]) {
      if (node === document) observer.callback();
    }
    await tick();
  }
  class Hls {
    static version = version;
    static DefaultConfig = { loader: class {
      stats = { loading: {} };
      destroy() {}
    } };
    static Events = {
      MANIFEST_PARSED: 'manifest', ERROR: 'error',
      LEVEL_SWITCHED: 'switched', LEVELS_UPDATED: 'updated',
    };
    static variants = [];
    levels = Hls.variants;
    currentLevel = -1;
    static isSupported() { return true; }
    constructor(config) { Hls.instance = this; Hls.Loader = config.loader; }
    on(name, fn) { this[name] = fn; }
    loadSource() {}
    attachMedia() { this.manifest('manifest', { levels: this.levels }); }
    destroy() {}
  }
  let injections = 0;
  const append = document.head.appendChild.bind(document.head);
  document.head.appendChild = node => {
    if (node.tagName === 'SCRIPT') injections++;
    return append(node);
  };
  const warnings = [];
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  vm.runInNewContext(testSource, {
    document, location, history, window: new EventTarget(), Hls, URL, performance, btoa, TextEncoder,
    crypto: globalThis.crypto,
    console: { warn: (...args) => warnings.push(args.join(' ')), error: started, info() {}, debug() {} },
    getComputedStyle: () => ({}), ResizeObserver: Observer, MutationObserver: Observer,
    GM_getResourceURL: () => resource.url || 'blob:test',
    fetch: async () => ({ ok: !resource.fallback, text: () => resource.source ?? fixture }),
    GM_xmlhttpRequest: req => {
      if (req.url === 'blob:test') return req.onload(resource.fallback);
      requests.push(req);
      started();
      return { abort() {} };
    },
    GM_getValue: (key, fallback) => storage[key] ?? fallback,
    GM_setValue: (key, value) => { storage[key] = value; },
    setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
    clearTimeout: fn => timers.delete(fn),
    setInterval(fn) { Hls.poll = fn; return fn; }, clearInterval() {},
  });
  await ready;
  await tick();
  async function reply(data, status = 200) {
    requests.shift().onload({ status, responseText: JSON.stringify(data) });
    await tick();
  }
  async function go(channel) {
    location.pathname = '/' + channel;
    history.pushState();
    await tick();
  }
  return { get, requests, reply, go, video, Hls, timers, storage, replacePlayer, warnings, injections, document };
}

test('hls.js must match the integrity pin before either transport can inject it', async () => {
  assert.ok(source.includes("const HLS_SHA256 = '" + pin + "'"));
  for (const resource of [
    { source: 'changed' },
    { url: 'https://example.invalid/resource.js' },
    { fallback: { status: 200, responseText: 'changed' } },
    { fallback: { status: 500, responseText: fixture } },
  ]) {
    const page = await browser({}, undefined, resource);
    assert.equal(page.injections, 0);
    assert.equal(page.requests.length, 0);
  }
  const page = await browser({}, undefined, { fallback: { status: 0, responseText: fixture } });
  assert.equal(page.injections, 1);
});

function level(height, frameRate = 30) {
  return { height, frameRate, attrs: { 'FRAME-RATE': String(frameRate) } };
}

function selectedQuality(get) {
  const selected = get('quality-options').children.filter(el => el.getAttribute('aria-pressed') === 'true');
  assert.equal(selected.length, 1);
  return selected[0].value;
}

async function stream(variants, storage = {}) {
  const page = await browser(storage);
  page.Hls.variants = variants;
  await page.reply(live);
  const trigger = page.get('quality');
  const options = page.get('quality-options');
  const choose = value => {
    trigger.click();
    const option = options.children.find(el => el.value === value);
    assert.ok(option, 'missing option ' + value);
    option.click();
  };
  return { ...page, trigger, options, choose, hls: page.Hls.instance };
}

test('Best Available picks the highest resolution and frame rate, ignoring audio-only levels', async () => {
  const variants = [
    level(0, 0), level(1080, 60), level(1440, 30),
    { ...level(1440, 59.94), bitrate: 8_000_000 },
    { ...level(1440, 60), bitrate: 6_000_000 },
  ];
  for (const storage of [{}, { ksQuality: 'invalid' }]) {
    const { get, options, hls } = await stream(variants, storage);
    assert.equal(selectedQuality(get), 'best');
    assert.equal(hls.nextLevel, 3);
    assert.deepEqual(options.children.map(o => o.value), ['best', 'auto', '1440p60', '1440p30', '1080p60']);
  }
});

test('Auto tracks the playing resolution, survives reload, and can return to Best', async () => {
  const variants = [level(480), level(720, 60)];
  const { choose, hls, storage, get } = await stream(variants);
  const video = get('overlay-video');
  choose('auto');
  assert.equal(hls.nextLevel, -1);
  for (const index of [0, 1]) {
    hls.currentLevel = index;
    hls.switched('switched', { level: index });
    assert.match(get('quality-label').textContent, new RegExp('Auto.*' + variants[index].height + 'p'));
    assert.equal(selectedQuality(get), 'auto');
  }
  assert.equal(get('overlay-video'), video);
  const reload = await stream(variants, storage);
  assert.equal(selectedQuality(reload.get), 'auto');
  assert.equal(reload.hls.nextLevel, -1);
  reload.choose('best');
  assert.equal(reload.hls.nextLevel, 1);
  assert.equal(storage.ksQuality, 'best');
});

test('manual quality follows resolution and FPS across channels without saving a fallback', async () => {
  const { choose, hls, storage, get, go, Hls, reply } =
    await stream([level(720), level(720, 60), level(1080, 60)]);
  choose('720p60');
  assert.equal(hls.nextLevel, 1);
  await go('two');
  assert.ok(!get('quality'));
  Hls.variants = [level(360), level(480), level(1080)];
  await reply(live);
  assert.equal(selectedQuality(get), '480p30');
  choose('auto'); // Detached controls must not overwrite the active preference.
  assert.equal(storage.ksQuality, '720p60');
  const next = Hls.instance;
  next.levels = [level(480), level(720), level(1080)];
  next.updated('updated', { levels: next.levels });
  assert.equal(selectedQuality(get), '720p30');
  next.levels = [level(480), level(720), level(720, 60), level(1080)];
  next.updated('updated', { levels: next.levels });
  assert.equal(next.nextLevel, 2);
  assert.equal(selectedQuality(get), '720p60');
});

test('a single video quality offers no selector', async () => {
  const { trigger, get } = await stream([level(0, 0), level(720)]);
  assert.ok(!trigger || trigger.hidden);
  assert.equal(get('badge-label').textContent, 'KICK');
});

test('quality menu arrows move focus, Escape cancels, selection closes and saves', async () => {
  const { get, trigger, options, choose, document, storage } = await stream([level(360), level(720)]);
  const menu = get('quality-menu');
  assert.equal(menu.hidden, true);
  trigger.click();
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(menu.hidden, false);
  const [best, auto] = options.children;
  assert.equal(document.activeElement, best);
  keydown(best, best, 'ArrowDown');
  assert.equal(document.activeElement, auto);
  keydown(auto, auto, 'Escape');
  assert.equal(menu.hidden, true);
  assert.equal(document.activeElement, trigger);
  assert.equal(storage.ksQuality, undefined);
  choose('360p30');
  assert.equal(storage.ksQuality, '360p30');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(menu.hidden, true);
});

test('player shortcuts respect interactive controls, modifiers, repeat and prior handling', async () => {
  const { get, document } = await stream([level(360), level(720)]);
  const video = get('overlay-video');
  for (const target of [get('mute-btn'), get('quality'), get('username-input'), get('vol-slider')]) {
    assert.equal(keydown(document, target, ' '), false);
  }
  assert.equal(video.paused, false);
  for (const modifiers of [{ ctrlKey: true }, { altKey: true }, { repeat: true }, { defaultPrevented: true }]) {
    keydown(document, video, 'm', modifiers);
    assert.equal(video.muted, false);
  }
  assert.equal(keydown(document, video, 'm'), true);
  assert.equal(video.muted, true);
  assert.equal(get('mute-btn').getAttribute('aria-label'), 'Unmute');
  assert.equal(keydown(document, video, ' '), true);
  assert.equal(video.paused, true);
  assert.equal(get('play-btn').getAttribute('aria-label'), 'Play');
});

test('starts with saved audio when permitted, without a second click', async () => {
  const attempts = [];
  const { get, reply } = await browser({}, muted => attempts.push(muted));
  await reply(live);
  assert.deepEqual(attempts, [false]);
  assert.equal(get('overlay-video').paused, false);
  assert.ok(!get('click-prompt'));
});

test('audio restrictions trigger muted autoplay without changing saved settings', async () => {
  const storage = {};
  const { get, reply } = await browser(storage, muted => muted);
  await reply(live);
  assert.equal(get('overlay-video').muted, true);
  assert.equal(get('badge-label').textContent, 'KICK');
  assert.ok(!get('click-prompt'));
  assert.equal(storage.ksVolume, undefined);
});

test('when all autoplay is blocked, a click retries with the saved sound preference', async () => {
  let allowed = false;
  const { get, reply } = await browser({}, () => allowed);
  await reply(live);
  assert.equal(get('click-prompt').tagName, 'BUTTON');
  assert.equal(get('click-prompt').getAttribute('aria-label'), 'Play Kick');
  assert.equal(get('badge-label').textContent, 'PLAY KICK');
  allowed = true;
  get('click-prompt').click();
  await tick();
  assert.ok(!get('click-prompt'));
  assert.equal(get('overlay-video').muted, false);
  assert.equal(get('badge-label').textContent, 'KICK');
});

test('player replacement restores controls and preserves the session override', async () => {
  const { get, reply, replacePlayer, requests } = await browser();
  await reply({ is_live: false });
  await replacePlayer();
  assert.ok(get('edit-btn'));
  await reply(live);
  get('twitch-btn').click();
  await replacePlayer();
  assert.equal(get('twitch-btn').textContent, 'Use Kick');
  assert.equal(requests.length, 0);
});

test('source badge and action distinguish checking, offline, and manual switching', async () => {
  const { get, reply } = await browser();
  const check = (label, action) => {
    assert.equal(get('badge-label').textContent, label);
    assert.equal(get('badge').classList.contains('kick-active'), label === 'KICK');
    assert.equal(get('badge').classList.contains('ks-checking'), label === 'CHECKING KICK…');
    assert.equal(get('twitch-btn').textContent, action);
  };
  check('CHECKING KICK…', 'Use Twitch');
  await reply({ is_live: false });
  check('TWITCH', 'Stay on Twitch');
  get('twitch-btn').click();
  check('TWITCH', 'Use Kick');
  get('twitch-btn').click();
  await tick();
  await reply(live);
  check('KICK', 'Use Twitch');
  get('twitch-btn').click();
  check('TWITCH', 'Use Kick');
});

test('hover keeps controls available after the fade timer and source switches', async () => {
  const { get, reply, timers, video } = await browser();
  await reply(live);
  const player = video.parentNode;
  const panel = get('ui-panel');
  const overlay = get('overlay-container');
  player.dispatchEvent(new Event('mouseenter'));
  overlay.dispatchEvent(new Event('mouseenter'));
  const fade = [...timers].find(([, ms]) => ms === 2500)[0];
  fade();
  assert.ok(!panel.classList.contains('ks-visible'));
  assert.ok(panel.classList.contains('ks-hover'));
  assert.ok(get('controls').classList.contains('ks-hover'));
  get('twitch-btn').click();
  assert.equal(panel.parentNode, player);
  assert.ok(panel.classList.contains('ks-hover'));
  player.dispatchEvent(new Event('mouseleave'));
  assert.ok(!panel.classList.contains('ks-hover'));
  player.dispatchEvent(new Event('mouseenter'));
  assert.ok(panel.classList.contains('ks-hover'));
});

test('switching to Twitch preserves the panel, paused state and mute', async () => {
  const { reply, get, video } = await browser();
  await reply(live);
  assert.equal(get('badge-label').textContent, 'KICK');
  get('twitch-btn').click();
  assert.equal(get('twitch-btn').textContent, 'Use Kick');
  assert.ok(video.muted && video.paused);
  assert.equal(video.style.visibility, undefined);
  get('twitch-btn').click();
  await tick();
  assert.ok(get('overlay-video'));
});

test('navigation starts a new lookup immediately and ignores late results', async () => {
  const { go, requests, reply, get } = await browser();
  await go('constructor');
  assert.match(requests[1].url, /channels\/constructor$/);
  await reply(live);
  assert.ok(!get('overlay-video'));
  await reply({ livestream: null });
  assert.ok(!get('offline-badge'));
  assert.equal(get('badge-label').textContent, 'TWITCH');
  assert.ok(get('edit-btn'));
});

test('automatic checks are quiet, manual checks distinguish offline from unavailable', async () => {
  const { get, reply, timers, go } = await browser();
  await reply({ is_live: false });
  assert.ok(!get('offline-badge'));
  assert.ok(!get('playback-error'));
  async function tryKick() {
    get('twitch-btn').click(); // Stay on Twitch
    get('twitch-btn').click(); // Use Kick
    await tick();
  }
  await tryKick();
  await reply({ is_live: false });
  assert.ok(get('offline-badge'));
  fireTimer(timers, 3000);
  assert.ok(!get('offline-badge'));
  await tryKick();
  await reply({}, 500);
  assert.ok(!get('offline-badge'));
  assert.ok(get('playback-error'));
  assert.ok([...timers.values()].includes(4000));
  await go('two');
  assert.ok(!get('playback-error'));
  assert.ok(![...timers.values()].includes(4000));
  await reply({}, 500);
  assert.ok(!get('playback-error'));
});

test('non-channel routes with a mini-player never trigger Kick lookups', async () => {
  const { go, requests, reply, get } = await browser();
  await reply(live);
  for (const route of ['directory', 'settings/', 'subscriptions', 'videos/123', 'search']) {
    await go(route);
    assert.equal(requests.length, 0);
    assert.ok(!get('overlay-video'));
  }
  await go('directory_streamer');
  assert.match(requests[0].url, /channels\/directory_streamer$/);
});

test('a redirected channel lookup cannot start or stop playback', async () => {
  const { requests, get, go, reply, Hls } = await browser();
  const finalUrl = 'https://kick.com/api/v1/channels/other';
  requests.shift().onload({ status: 200, finalUrl, responseText: JSON.stringify(live) });
  await tick();
  assert.ok(!get('overlay-video'));
  await go('two');
  await reply(live);
  const poll = Hls.poll();
  requests.shift().onload({ status: 200, finalUrl, responseText: '{"is_live":false}' });
  await poll;
  assert.ok(get('overlay-video'));
});

test('switching off during startup cancels mounting', async () => {
  const { get, reply } = await browser();
  get('twitch-btn').click();
  await reply(live);
  assert.ok(!get('overlay-video'));
});

test('polls bypass cache, tolerate unknown status and restore playing Twitch on offline', async () => {
  const { Hls, requests, get, reply, video } = await browser();
  video.muted = video.paused = false;
  await reply(live);
  for (const status of [429, 500, 200]) {
    const pending = Hls.poll();
    await reply({}, status);
    await pending;
    assert.ok(get('overlay-video'));
  }
  const pending = Hls.poll();
  requests.shift().ontimeout();
  await pending;
  assert.ok(get('overlay-video'));
  const end = Hls.poll();
  await reply({ is_live: false });
  await end;
  assert.ok(!get('overlay-video'));
  assert.ok(!video.paused && !video.muted);
});

test('old channel poll cannot end a new stream', async () => {
  const { Hls, requests, reply, go, get } = await browser();
  await reply(live);
  const pending = Hls.poll();
  const old = requests.shift();
  await go('two');
  await reply(live);
  old.onload({ status: 200, responseText: '{"is_live":false}' });
  await pending;
  assert.ok(get('overlay-video'));
});

test('media end checks once and shows a temporary notice only after confirmation', async () => {
  const { get, requests, Hls, reply, timers } = await browser();
  await reply(live);
  get('overlay-video').dispatchEvent(new Event('ended'));
  assert.equal(requests.length, 1);
  await Hls.poll();
  assert.equal(requests.length, 1);
  assert.ok(!get('ended-toast'));
  await reply({ is_live: false });
  assert.ok(!get('overlay-video'));
  assert.ok(get('ended-toast'));
  assert.ok(!get('offline-badge'));
  fireTimer(timers, 3000);
  assert.ok(!get('ended-toast'));
});

function retryTimer(timers) {
  // The initial control fade shares the retry delay.
  return [...timers].find(([fn, delay]) => delay === 2500 && fn.name === 'retryKickPlayback')?.[0];
}

test('retry distinguishes a confirmed end from a status failure and never stacks notices', async () => {
  for (const [status, expected, delay] of [[200, 'ended-toast', 3000], [500, 'playback-error', 4000]]) {
    const { Hls, reply, timers, get } = await browser();
    await reply(live);
    Hls.instance.error(null, { fatal: true });
    Hls.instance.error(null, { fatal: true });
    fireTimer(timers, 1000);
    const retry = retryTimer(timers)();
    await tick();
    await reply({ is_live: false }, status);
    await retry;
    assert.equal(get('badge-label').textContent, 'TWITCH');
    const notices = ['offline-badge', 'ended-toast', 'playback-error', 'panel-notice'];
    assert.deepEqual(notices.filter(get), [expected]);
    fireTimer(timers, delay);
    assert.ok(!get(expected));
  }
});

test('navigation cancels delayed recovery and ignores late retry results', async () => {
  for (const retryStarted of [false, true]) {
    const { Hls, reply, timers, get, go } = await browser();
    await reply(live);
    Hls.instance.error(null, { fatal: true });
    if (retryStarted) {
      fireTimer(timers, 1000);
      retryTimer(timers)();
      await tick();
    }
    await go('two');
    assert.ok(![...timers.values()].includes(1000));
    assert.ok(!retryTimer(timers));
    if (retryStarted) await reply({ is_live: false });
    await reply(live);
    assert.equal(get('badge-label').textContent, 'KICK');
    assert.ok(!get('ended-toast') && !get('playback-error') && !get('offline-badge'));
  }
});

test('a brief restart cannot cause unlimited retries, but later failures get a new retry', async () => {
  for (const stable of [false, true]) {
    const { Hls, reply, timers, get } = await browser();
    await reply(live);
    Hls.instance.error(null, { fatal: true });
    assert.equal(get('badge-label').textContent, 'KICK');
    assert.ok(!get('reconnecting'));
    fireTimer(timers, 1000);
    assert.equal(get('badge-label').textContent, 'RECONNECTING…');
    assert.ok(!get('reconnecting'));
    const retry = retryTimer(timers)();
    await tick();
    assert.equal(get('badge-label').textContent, 'RECONNECTING…');
    await reply(live);
    await retry;
    assert.ok(get('overlay-video'));
    assert.equal(get('badge-label').textContent, 'KICK');
    assert.ok(!get('playback-error'));
    assert.ok(!get('reconnecting'));
    if (stable) fireTimer(timers, 30000);
    Hls.instance.error(null, { fatal: true });
    assert.equal(!!retryTimer(timers), stable);
    assert.equal(!!get('overlay-video'), stable);
    if (!stable) {
      assert.ok(![...timers.values()].includes(30000));
      assert.ok(get('playback-error'));
      fireTimer(timers, 4000);
      assert.ok(!get('playback-error'));
    }
  }
});

test('unmuting after dragging to zero restores and saves the last audible volume', async () => {
  const { get, reply, storage } = await browser();
  await reply(live);
  const slider = get('vol-slider');
  for (const value of ['0.3', '0']) {
    slider.value = value;
    slider.dispatchEvent(new Event('input'));
  }
  assert.equal(get('overlay-video').muted, true);
  get('mute-btn').click();
  assert.equal(get('overlay-video').volume, 0.3);
  assert.equal(get('overlay-video').muted, false);
  assert.deepEqual(JSON.parse(storage.ksVolume), { volume: 0.3, muted: false });
});

test('mute supersedes pending slider write and teardown cancels retry', async () => {
  const { Hls, get, reply, timers, storage } = await browser();
  await reply(live);
  const slider = get('vol-slider');
  slider.value = '0.3';
  slider.dispatchEvent(new Event('input'));
  get('mute-btn').click();
  assert.deepEqual(JSON.parse(storage.ksVolume), { volume: 0.3, muted: true });
  assert.ok(![...timers.values()].includes(200));
  Hls.instance.error(null, { fatal: true });
  assert.ok([...timers.values()].includes(2500));
  get('twitch-btn').click();
  assert.ok(![...timers.values()].includes(2500));
  assert.ok(![...timers.values()].includes(1000));
  assert.equal(get('badge-label').textContent, 'TWITCH');
  assert.ok(!get('playback-error'));
});

test('loader uses requested binary type, rejects HTTP redirects and ignores aborted loads', async () => {
  const { Hls, requests, reply } = await browser();
  await reply(live);
  const context = { url: 'https://cdn.kick.com/key', responseType: 'arraybuffer' };
  let failures = 0;
  const callbacks = { onError() { failures++; }, onSuccess: assert.fail };
  const loader = new Hls.Loader();
  loader.load(context, {}, callbacks);
  const req = requests.shift();
  assert.equal(req.responseType, 'arraybuffer');
  req.onload({ status: 200, finalUrl: 'http://cdn.kick.com/key', response: 'abc' });
  assert.equal(failures, 1);
  const next = new Hls.Loader();
  next.load(context, {}, callbacks);
  next.destroy();
  requests.shift().onerror();
  assert.equal(failures, 1);
});

test('saving an offline mapping loads the new user and Auto restores the channel', async () => {
  const { get, reply, requests, storage, timers } = await browser();
  await reply({ is_live: false });
  get('edit-btn').click();
  await tick();
  get('username-input').value = ' Alternate ';
  get('save-btn').click();
  await tick();
  assert.deepEqual(JSON.parse(storage.channelMappings), { one: 'alternate' });
  assert.match(requests[0].url, /channels\/alternate$/);
  await reply(live);
  fireTimer(timers, 800);
  get('edit-btn').click();
  await tick();
  get('clear-btn').click();
  await tick();
  assert.equal(storage.channelMappings, '{}');
  assert.match(requests[0].url, /channels\/one$/);
  assert.equal(get('clear-btn').textContent, '✓ Reset');
  assert.ok(!get('panel-notice'));
  await reply({ is_live: false });
  fireTimer(timers, 800);
  assert.equal(get('edit-form').hidden, true);
  assert.equal(get('clear-btn').textContent, 'Reset to Auto');
  assert.ok(!get('offline-badge'));
});

test('editor validates input, Escape cancels and Enter saves', async () => {
  const { get, document, reply, storage, timers } = await browser();
  await reply({ is_live: false });
  const edit = get('edit-btn'), input = get('username-input'), form = get('edit-form');
  edit.click();
  await tick();
  assert.equal(form.hidden, false);
  assert.equal(document.activeElement, input);
  input.value = 'invalid name';
  get('save-btn').click();
  await tick();
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.equal(get('edit-error').hidden, false);
  keydown(form, input, 'Escape');
  assert.equal(form.hidden, true);
  assert.equal(document.activeElement, edit);
  assert.equal(storage.channelMappings, undefined);
  edit.click();
  await tick();
  input.value = 'other';
  keydown(input, input, 'Enter');
  await tick();
  assert.deepEqual(JSON.parse(storage.channelMappings), { one: 'other' });
  assert.equal(form.hidden, false);
  assert.equal(get('save-btn').textContent, '✓ Saved');
  assert.ok(!get('panel-notice'));
  await reply({ is_live: false });
  assert.ok(!get('offline-badge'));
  fireTimer(timers, 800);
  assert.equal(form.hidden, true);
  assert.equal(get('save-btn').textContent, 'Save');
  assert.ok(get('offline-badge'));
  assert.ok(!get('panel-notice'));
  fireTimer(timers, 3000);
  assert.ok(!get('offline-badge'));
});

test('edits from a second tab preserve other mappings and refuse unreadable storage', async () => {
  const storage = {};
  const first = await browser(storage);
  const second = await browser(storage);
  await first.reply({ is_live: false });
  await second.reply({ is_live: false });
  await second.go('two');
  await second.reply({ is_live: false });
  for (const [page, name] of [[first, 'alpha'], [second, 'beta']]) {
    page.get('edit-btn').click();
    await tick();
    page.get('username-input').value = name;
    page.get('save-btn').click();
    await tick();
    fireTimer(page.timers, 800);
  }
  assert.deepEqual(JSON.parse(storage.channelMappings), { one: 'alpha', two: 'beta' });
  storage.channelMappings = 'bad JSON';
  first.get('edit-btn').click();
  await tick();
  first.get('clear-btn').click();
  await tick();
  assert.equal(storage.channelMappings, 'bad JSON');
  assert.equal(first.get('edit-error').hidden, false);
  assert.match(first.get('edit-error').textContent, /could not|failed/i);
});

test('CDN error logs omit path and query tokens, and reject nonstandard ports', async () => {
  const { Hls, requests, reply, warnings } = await browser();
  await reply(live);
  let errors = 0;
  const callbacks = { onError() { errors++; }, onSuccess: assert.fail };
  const url = 'https://cdn.kick.com/private-token/index.m3u8?sig=sensitive';
  new Hls.Loader().load({ url }, {}, callbacks);
  requests.shift().onload({ status: 403 });
  assert.match(warnings.join(' '), /HTTP 403/);
  assert.doesNotMatch(warnings.join(' '), /private-token|sensitive/);
  new Hls.Loader().load({ url: 'https://cdn.kick.com:8443/playlist.m3u8' }, {}, callbacks);
  assert.equal(requests.length, 0);
  assert.equal(errors, 2);
});

test('native playback uses saved settings and restores Twitch on media error', async () => {
  const { get, Hls, reply, video } = await browser({ ksVolume: '{"volume":0.4,"muted":true}' });
  Hls.isSupported = () => false;
  await reply(live);
  const native = get('overlay-video');
  assert.ok(!get('quality') || get('quality').hidden);
  assert.equal(native.volume, 0.4);
  assert.ok(native.muted);
  assert.equal(native.src, live.playback_url);
  native.dispatchEvent(new Event('error'));
  assert.ok(!get('overlay-video'));
  assert.ok(video.muted && video.paused);
});

test('rejects credential-bearing URLs and lookalike hosts', async () => {
  for (const host of ['user@cdn.kick.com', 'kick.com.invalid']) {
    const { get, reply } = await browser();
    await reply({ is_live: true, playback_url: 'https://' + host + '/stream.m3u8' });
    assert.ok(!get('overlay-video'));
  }
});
