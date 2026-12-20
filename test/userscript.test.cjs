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
  pause() { this.paused = true; }
  async play() {
    if (this.allowPlayback && !this.allowPlayback(this.muted)) {
      throw new DOMException('Autoplay blocked', 'NotAllowedError');
    }
    this.paused = false;
    this.dispatchEvent(new Event('playing'));
  }
  setAttribute() {}
  removeAttribute() {}
  load() {}
  canPlayType() { return 'maybe'; }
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
      element.tagName = tag;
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
    if (node.tagName === 'script') injections++;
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
  return { get, requests, reply, go, video, Hls, timers, storage, replacePlayer, warnings, injections };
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

async function stream(variants, storage = {}) {
  const page = await browser(storage);
  page.Hls.variants = variants;
  await page.reply(live);
  const menu = page.get('quality');
  const choose = value => {
    assert.ok(menu.children.some(option => option.value === value), 'missing option ' + value);
    menu.value = value;
    menu.dispatchEvent(new Event('change'));
  };
  return { ...page, menu, choose, hls: page.Hls.instance };
}

test('Best Available picks the highest resolution and frame rate, ignoring audio-only levels', async () => {
  const variants = [
    level(0, 0), level(1080, 60), level(1440, 30),
    { ...level(1440, 59.94), bitrate: 8_000_000 },
    { ...level(1440, 60), bitrate: 6_000_000 },
  ];
  for (const storage of [{}, { ksQuality: 'invalid' }]) {
    const { menu, hls } = await stream(variants, storage);
    assert.equal(menu.value, 'best');
    assert.equal(hls.nextLevel, 3);
    assert.deepEqual(menu.children.map(o => o.value), ['best', 'auto', '1440p60', '1440p30', '1080p60']);
  }
});

test('Auto tracks the playing resolution, survives reload, and can return to Best', async () => {
  const variants = [level(480), level(720, 60)];
  const { menu, choose, hls, storage, get } = await stream(variants);
  const video = get('overlay-video');
  choose('auto');
  assert.equal(hls.nextLevel, -1);
  for (const index of [0, 1]) {
    hls.currentLevel = index;
    hls.switched('switched', { level: index });
    const auto = menu.children.find(option => option.value === 'auto');
    assert.match(auto.textContent, new RegExp(variants[index].height + 'p'));
    assert.equal(menu.value, 'auto');
  }
  assert.equal(get('overlay-video'), video);
  const reload = await stream(variants, storage);
  assert.equal(reload.menu.value, 'auto');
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
  assert.equal(get('quality').value, '480p30');
  choose('auto'); // Detached controls must not overwrite the active preference.
  assert.equal(storage.ksQuality, '720p60');
  const next = Hls.instance;
  next.levels = [level(480), level(720), level(1080)];
  next.updated('updated', { levels: next.levels });
  assert.equal(get('quality').value, '720p30');
  next.levels = [level(480), level(720), level(720, 60), level(1080)];
  next.updated('updated', { levels: next.levels });
  assert.equal(next.nextLevel, 2);
  assert.equal(get('quality').value, '720p60');
});

test('a single video quality offers no selector', async () => {
  const { menu, get } = await stream([level(0, 0), level(720)]);
  assert.ok(!menu || menu.hidden);
  assert.equal(get('badge-label').textContent, 'KICK');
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
  assert.ok(get('offline-badge'));
  assert.ok(get('edit-btn'));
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

test('media end immediately checks status without overlapping a live poll', async () => {
  const { get, requests, Hls, reply } = await browser();
  await reply(live);
  get('overlay-video').dispatchEvent(new Event('ended'));
  assert.equal(requests.length, 1);
  await Hls.poll();
  assert.equal(requests.length, 1);
  await reply({ is_live: false });
  assert.ok(!get('overlay-video'));
  assert.ok(get('ended-toast'));
});

test('a brief restart cannot cause unlimited retries, but later failures get a new retry', async () => {
  for (const stable of [false, true]) {
    const { Hls, reply, timers, get } = await browser();
    const timer = delay => [...timers].find(([fn, ms]) =>
      ms === delay && (delay !== 2500 || fn.name === 'safeReInit'))?.[0];
    await reply(live);
    Hls.instance.error(null, { fatal: true });
    const retry = timer(2500)();
    await tick();
    await reply(live);
    await retry;
    assert.ok(get('overlay-video'));
    if (stable) timer(30000)();
    Hls.instance.error(null, { fatal: true });
    assert.equal(!!timer(2500), stable);
    assert.equal(!!get('overlay-video'), stable);
    if (!stable) assert.ok(!timer(30000));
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
  const { get, reply, requests, storage } = await browser();
  await reply({ is_live: false });
  get('username-input').value = ' Alternate ';
  get('save-btn').click();
  await tick();
  assert.deepEqual(JSON.parse(storage.channelMappings), { one: 'alternate' });
  assert.match(requests[0].url, /channels\/alternate$/);
  await reply(live);
  get('clear-btn').click();
  await tick();
  assert.equal(storage.channelMappings, '{}');
  assert.match(requests[0].url, /channels\/one$/);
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
    page.get('username-input').value = name;
    page.get('save-btn').click();
    await tick();
  }
  assert.deepEqual(JSON.parse(storage.channelMappings), { one: 'alpha', two: 'beta' });
  storage.channelMappings = 'bad JSON';
  first.get('clear-btn').click();
  await tick();
  assert.equal(storage.channelMappings, 'bad JSON');
  assert.equal(first.get('clear-btn').textContent, 'Failed');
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
