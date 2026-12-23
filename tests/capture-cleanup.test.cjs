const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');
const CaptureBuffer = require('../static/audio-buffer.js');

const source = fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) {
  for (let i = 0; i < 30; i++) {
    if (check()) return;
    await tick();
  }
  assert.fail('capture did not reach expected state');
}
const response = status => ({status, ok: status >= 200 && status < 300});
const healthy = () => ({...response(200), json: async () => ({
  ready: true, modes: ['transcribe'], multilingual: false, languages: ['en'],
  model: 'synthetic', device: 'cpu', compute_type: 'int8', version: 'test'
})});

async function harness({hosted = true, statuses = [200]} = {}) {
  const elements = new Map(), deletes = [], requests = [], delays = [], tracks = [];
  let occupied = true;
  function Option(text, value) { this.text = text; this.value = value; this.disabled = false; }
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', hidden: false, checked: false, disabled: false, textContent: '', options: [],
      replaceChildren(...options) { this.options = options; this.value = options[0]?.value || ''; },
      add(option) { this.options.push(option); },
      get selectedOptions() { return [this.options.find(o => o.value === this.value) || this.options[0]]; }
    });
    return elements.get(id);
  }
  element('mode').replaceChildren(new Option('Transcribe', 'transcribe'));
  element('relayOutput').replaceChildren(new Option('Original', 'transcript'), new Option('English', 'translation'));
  element('language').value = 'en';
  element('sensitivity').value = '0.002';
  element('captionInterval').value = '6';
  async function fakeFetch(url, options) {
    if (url === '/health') return healthy();
    if (url.startsWith('/transcribe?')) {
      requests.push({url, options});
      return {...response(200), json: async () => ({
        transcript: '', translation: '', committed_seconds: 1, audio_seconds: 1,
        inference_seconds: 0, queue_seconds: 0
      })};
    }
    assert.match(url, /^\/streams\//);
    assert.equal(options.method, 'DELETE');
    assert.equal(options.headers instanceof Headers ? options.headers.get('X-Caption-Local') : options.headers['X-Caption-Local'], '1');
    deletes.push({url, options});
    const outcome = await (statuses.shift() ?? 200);
    if (outcome instanceof Error) throw outcome;
    if (outcome === 200) occupied = false;
    return response(outcome);
  }
  const connection = hosted ? {connected: true, revision: 1, busy: false,
    setBusy(value) { this.busy = value; }, fetch: fakeFetch} : undefined;
  const window = {addEventListener() {}, captionLocalConnection: connection};
  const navigator = {
    language: 'en',
    mediaDevices: {
      enumerateDevices: async () => [], addEventListener() {},
      getUserMedia: async () => {
        const track = {stopped: false, stop() { this.stopped = true; }};
        tracks.push(track);
        return {getTracks: () => [track]};
      }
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
    constructor() { this.port = {postMessage: msg => {
      if (msg === 'stop') this.port.onmessage({data: 'stopped'});
    }}; }
    connect() {}
    disconnect() {}
  }
  const document = {currentScript: {src: 'http://localhost/static/app.js'}, getElementById: element};
  const timers = new Map();
  let nextTimer = 1;
  const context = vm.createContext({window, document, navigator, Option, CaptureBuffer, AudioContext, AudioWorkletNode,
    crypto: {randomUUID}, URL, URLSearchParams, Intl, AbortSignal, Headers, fetch: fakeFetch, performance,
    setTimeout(callback, ms) {
      const id = nextTimer++;
      timers.set(id, callback);
      if (ms < 2000) delays.push({id, ms});
      return id;
    },
    clearTimeout(id) { timers.delete(id); }, setInterval() {}, console});
  vm.runInContext(source, context, {filename: 'app.js'});
  await until(() => !element('start').disabled);
  return {
    element, deletes, requests, delays, tracks, connection, window, context,
    get occupied() { return occupied; },
    id: () => vm.runInContext('streamId', context),
    retained() {
      vm.runInContext("buffer.append(new Float32Array(16000).fill(0.2)); pending = buffer.snapshot(true); pending.id = crypto.randomUUID(); failed = true; fail('Prior capture failure'); controls();", context);
      assert.equal(element('discard').hidden, false);
      return vm.runInContext('pending.id', context);
    },
    cleared() {
      assert.equal(vm.runInContext('buffer.length', context), 0);
      assert.equal(vm.runInContext('pending', context), null);
      assert.equal(vm.runInContext('failed', context), false);
    },
    releaseDelay(index) { const id = delays[index].id, callback = timers.get(id); timers.delete(id); callback(); },
    discard: () => element('discard').onclick(),
    retry: () => element('retry').onclick(),
    start: () => element('start').onclick(),
    stop: () => element('stop').onclick(),
    drain: () => vm.runInContext('drain()', context),
    submit(token) { element('accessToken').value = token; element('auth').onsubmit({preventDefault() {}}); }
  };
}

test('discard retries a busy retiring session and releases the slot after it becomes idle', async () => {
  const h = await harness({statuses: [409, 200, 200]});
  h.retained();
  const retired = h.id();
  const done = h.discard();
  await until(() => h.delays.length === 1);
  assert.equal(h.occupied, true);
  h.cleared();
  assert.equal(h.element('start').disabled, true);
  assert.equal(h.connection.busy, true);
  await h.start(); // even a programmatic Start cannot race the cleanup
  assert.equal(h.tracks.length, 0);
  h.releaseDelay(0);
  await done;
  assert.equal(h.occupied, false);
  assert.deepEqual(h.deletes.map(x => x.url), ["/streams/" + retired, "/streams/" + retired]);
  assert.deepEqual(h.delays.map(x => x.ms), [500]);
  assert.equal(h.element('error').textContent, '');
  assert.match(h.element('status').textContent, /discarded/);
  assert.equal(h.element('start').disabled, false);
  await h.start();
  const next = h.id();
  assert.notEqual(next, retired);
  await h.stop();
  assert.equal(h.deletes.at(-1).url, "/streams/" + next);
});

test('persistent busy response is bounded and local discard remains complete', async () => {
  const h = await harness({statuses: [409, 409, 409]});
  h.retained();
  const done = h.discard();
  await until(() => h.delays.length === 1);
  h.releaseDelay(0);
  await until(() => h.delays.length === 2);
  h.releaseDelay(1);
  await done;
  assert.equal(h.deletes.length, 3);
  assert.deepEqual(h.delays.map(x => x.ms), [500, 1000]);
  assert.ok(h.deletes.every(x => x.url === "/streams/" + h.id()));
  assert.equal(h.occupied, true);
  h.cleared();
  assert.equal(h.connection.busy, false);
  assert.equal(h.element('start').disabled, false);
  assert.match(h.element('error').textContent, /Could not confirm service session cleanup.*120 seconds idle/);
  assert.match(h.element('status').textContent, /discarded/);
});

test('ordinary successful discard closes once without a warning', async () => {
  const h = await harness();
  h.retained();
  await h.discard();
  h.cleared();
  assert.equal(h.occupied, false);
  assert.equal(h.deletes.length, 1);
  assert.deepEqual(h.delays, []);
  assert.equal(h.element('error').textContent, '');
  assert.equal(h.element('start').disabled, false);
});

test('auth denial, undocumented 404 and network failure do not retry or erase earlier capture error', async () => {
  for (const outcome of [401, 403, 404, new Error('synthetic network error')]) {
    const h = await harness({statuses: [outcome]});
    h.element('error').textContent = 'Microphone disconnected.';
    await h.drain();
    assert.equal(h.deletes.length, 1);
    assert.deepEqual(h.delays, []);
    assert.match(h.element('error').textContent, /^Microphone disconnected\. .*Could not confirm service session cleanup/);
    assert.equal(h.element('start').disabled, false);
  }
});

test('hosted connection revision or identity replacement stops obsolete cleanup retries', async () => {
  for (const kind of ['revision', 'identity', 'disconnected']) {
    const h = await harness({statuses: [409, 200]});
    h.retained();
    const done = h.discard();
    await until(() => h.delays.length === 1);
    if (kind === 'revision') h.connection.revision++;
    if (kind === 'identity') h.window.captionLocalConnection = {...h.connection};
    if (kind === 'disconnected') h.connection.connected = false;
    h.releaseDelay(0);
    await done;
    assert.equal(h.deletes.length, 1);
    h.cleared();
    assert.equal(h.element('error').textContent, '');
  }
});

test('obsolete response cannot schedule a retry against a newly selected connection', async () => {
  let finish;
  const held = new Promise(resolve => { finish = resolve; });
  const h = await harness({statuses: [held, 200]});
  h.retained();
  const done = h.discard();
  await until(() => h.deletes.length === 1);
  assert.equal(h.element('start').disabled, true);
  h.connection.revision++;
  finish(409);
  await done;
  assert.deepEqual(h.delays, []);
  assert.equal(h.deletes.length, 1);
  h.cleared();
  assert.equal(h.element('error').textContent, '');
});

test('direct token A-B-A replacement also invalidates the retiring retry', async () => {
  const h = await harness({hosted: false, statuses: [409, 200]});
  h.submit('synthetic-a');
  await tick();
  h.retained();
  const done = h.discard();
  await until(() => h.delays.length === 1);
  assert.equal(h.deletes[0].options.headers.get('Authorization'), 'Bearer synthetic-a');
  h.submit('synthetic-b');
  h.submit('synthetic-a');
  await tick();
  h.releaseDelay(0);
  await done;
  assert.equal(h.deletes.length, 1);
  h.cleared();
  assert.equal(h.element('error').textContent, '');
});

test('retrying retained audio keeps the original stream and request IDs until cleanup', async () => {
  const h = await harness();
  const requestId = h.retained(), streamId = h.id();
  await h.retry();
  assert.equal(h.requests.length, 1);
  const headers = h.requests[0].options.headers;
  assert.equal(headers['X-Request-ID'], requestId);
  assert.equal(headers['X-Stream-ID'], streamId);
  assert.equal(h.requests[0].options.body.byteLength, 16000 * 4);
  assert.equal(h.deletes.length, 1);
  assert.equal(h.deletes[0].url, "/streams/" + streamId);
  h.cleared();
});
