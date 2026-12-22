const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');

const source = fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) {
  for (let i = 0; i < 20; i++) {
    if (check()) return;
    await tick();
  }
  assert.fail('capture did not reach expected state');
}

async function harness() {
  const elements = new Map(), requests = [], tracks = [];
  function Option(text, value) { this.text = text; this.value = value; this.disabled = false; }
  function element(id) {
    if (!elements.has(id)) {
      const el = {value: '', hidden: false, checked: false, disabled: false, options: [],
        replaceChildren(...options) { this.options = options; this.value = options[0]?.value || ''; },
        add(option) { this.options.push(option); },
        get selectedOptions() { return [this.options.find(o => o.value === this.value) || this.options[0]]; }
      };
      elements.set(id, el);
    }
    return elements.get(id);
  }
  element('mode').replaceChildren(new Option('Transcribe', 'transcribe'));
  element('relayOutput').replaceChildren(new Option('Original', 'transcript'), new Option('English', 'translation'));
  element('language').value = 'en';
  element('sensitivity').value = '0.002';
  element('captionInterval').value = '6';
  const navigator = {
    language: 'en',
    mediaDevices: {
      enumerateDevices: async () => [],
      addEventListener() {},
      getUserMedia: async () => {
        const track = {stopped: false, stop() { this.stopped = true; }};
        tracks.push(track);
        return {getTracks: () => [track]};
      }
    },
    wakeLock: {
      request: () => new Promise((resolve, reject) => requests.push({resolve, reject}))
    }
  };
  class AudioContext {
    constructor() { this.state = 'running'; this.sampleRate = 16000;
      this.audioWorklet = {addModule: async () => {}}; this.destination = {}; }
    async resume() {}
    createMediaStreamSource() { return {connect() {}, disconnect() {}}; }
    async close() { this.state = 'closed'; }
  }
  class AudioWorkletNode {
    constructor() {
      this.port = {postMessage: msg => {
        if (msg === 'stop') this.port.onmessage({data: 'stopped'});
      }};
    }
    connect() {}
    disconnect() {}
  }
  class CaptureBuffer { snapshot() { return null; } }
  const window = {
    addEventListener() {},
    captionLocalConnection: {
      connected: true, revision: 0, setBusy() {},
      fetch: async url => {
        if (url === '/health') return {ok: true, json: async () => ({
          ready: true, modes: ['transcribe'], multilingual: true, languages: ['en']
        })};
        assert.match(url, /^\/streams\//);
        return {ok: true};
      }
    }
  };
  const document = {currentScript: {src: 'http://localhost/static/app.js'}, getElementById: element};
  vm.runInNewContext(source, {window, document, navigator, AudioContext, AudioWorkletNode,
    CaptureBuffer, Option, crypto: {randomUUID}, URL, URLSearchParams, Intl, AbortSignal,
    performance, setTimeout, clearTimeout, setInterval() {}, console}, {filename: 'app.js'});
  await until(() => !element('start').disabled);
  async function begin(index) {
    const done = element('start').onclick();
    await until(() => requests.length === index + 1);
    assert.equal(element('status').textContent, 'Listening');
    return {done, request: requests[index]};
  }
  return {begin, stop: () => element('stop').onclick(), tracks, element};
}

function sentinel() {
  return {releases: 0, async release() { this.releases++; }};
}

test('late wake-lock grant after Stop is released', async () => {
  const h = await harness();
  const a = await h.begin(0);
  await h.stop();
  assert.equal(h.tracks[0].stopped, true);
  const lock = sentinel();
  a.request.resolve(lock);
  await a.done;
  assert.equal(lock.releases, 1);
});

test('old wake-lock grant cannot overwrite restarted capture', async () => {
  const h = await harness();
  const a = await h.begin(0);
  await h.stop();
  const b = await h.begin(1);
  const oldLock = sentinel(), currentLock = sentinel();
  b.request.resolve(currentLock);
  await b.done;
  a.request.resolve(oldLock);
  await a.done;
  assert.equal(oldLock.releases, 1);
  assert.equal(currentLock.releases, 0);
  await h.stop();
  assert.equal(currentLock.releases, 1);
});

test('old wake-lock rejection cannot erase restarted capture lock', async () => {
  const h = await harness();
  const a = await h.begin(0);
  await h.stop();
  const b = await h.begin(1);
  const lock = sentinel();
  b.request.resolve(lock);
  await b.done;
  a.request.reject(new Error('obsolete request failed'));
  await a.done;
  await h.stop();
  assert.equal(lock.releases, 1);
});

test('ordinary Start and Stop releases its granted lock once', async () => {
  const h = await harness();
  const a = await h.begin(0);
  const lock = sentinel();
  a.request.resolve(lock);
  await a.done;
  assert.equal(lock.releases, 0);
  await h.stop();
  assert.equal(lock.releases, 1);
});
