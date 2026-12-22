const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');

const source = fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) {
  for (let i = 0; i < 30; i++) {
    if (check()) return;
    await tick();
  }
  assert.fail('capture did not reach expected state');
}

async function harness() {
  const elements = new Map(), tracks = [], nodes = [], contexts = [], buffers = [];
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
    }
  };
  class AudioContext {
    constructor() {
      contexts.push(this);
      this.state = 'running'; this.sampleRate = 16000;
      this.audioWorklet = {addModule: async () => {}}; this.destination = {};
    }
    async resume() {}
    createMediaStreamSource() { return {connect() {}, disconnect() {}}; }
    async close() {
      if (this.deferClose) await new Promise(resolve => { this.finishClose = resolve; });
      this.state = 'closed';
    }
  }
  class AudioWorkletNode {
    constructor() {
      nodes.push(this);
      this.autoAck = true;
      this.port = {postMessage: msg => {
        if (msg === 'stop') {
          this.askedToStop = true;
          if (this.autoAck) this.port.onmessage({data: 'stopped'});
        }
      }};
    }
    connect() {}
    disconnect() {}
    send(data) { this.port.onmessage?.({data}); }
  }
  class CaptureBuffer {
    constructor() { buffers.push(this); this.frames = []; this.length = 0; }
    append(frame) { this.frames.push(frame); return 0; }
    snapshot() { return null; }
  }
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
  return {start: () => element('start').onclick(), stop: () => element('stop').onclick(),
    tracks, nodes, contexts, buffers, element};
}

test('queued audio from stopped worklet cannot enter a restarted capture', async () => {
  const h = await harness();
  await h.start();
  const oldMessage = h.nodes[0].port.onmessage;
  await h.stop();
  await h.start();
  const newBuffer = h.buffers.at(-1);
  oldMessage({data: 'old frame'});
  h.nodes[1].send('new frame');
  try {
    assert.deepEqual(newBuffer.frames, ['new frame']);
    assert.equal(h.nodes[0].port.onmessage, null);
    assert.equal(h.element('status').textContent, 'Listening');
  } finally {
    await h.stop();
  }
});

test('late stop acknowledgement cannot finish another worklet stop', async () => {
  const h = await harness();
  await h.start();
  const oldMessage = h.nodes[0].port.onmessage;
  await h.stop();
  await h.start();
  const current = h.nodes[1];
  current.autoAck = false;
  const pending = h.stop();
  await until(() => current.askedToStop);
  try {
    oldMessage({data: 'stopped'});
    await tick();
    assert.equal(h.tracks[1].stopped, false);
    current.send('last frame');
    assert.deepEqual(h.buffers.at(-1).frames, ['last frame']);
  } finally {
    current.send('stopped');
    await pending;
  }
  assert.equal(h.tracks[1].stopped, true);
});

test('old track and context callbacks cannot stop the restarted capture', async () => {
  const h = await harness();
  await h.start();
  const oldEnded = h.tracks[0].onended;
  const oldState = h.contexts[0].onstatechange;
  await h.stop();
  await h.start();
  try {
    h.contexts[1].state = 'suspended';
    oldState();
    h.contexts[1].state = 'running';
    oldEnded();
    await tick();
    assert.equal(h.tracks[1].stopped, false);
    assert.equal(h.element('error').textContent, '');
    // The active track's own disconnect still stops it.
    h.tracks[1].onended();
    await until(() => h.tracks[1].stopped);
    await until(() => !h.element('start').disabled);
  } finally {
    if (!h.tracks[1].stopped) await h.stop();
  }
});

test('a new Start cannot enter while the prior worklet is stopping', async () => {
  const h = await harness();
  await h.start();
  const current = h.nodes[0];
  current.autoAck = false;
  const pending = h.stop();
  await until(() => current.askedToStop);
  try {
    await h.start();
    assert.equal(h.nodes.length, 1);
    assert.equal(h.tracks.length, 1);
  } finally {
    current.send('stopped');
    await pending;
  }
  await h.start();
  assert.equal(h.nodes.length, 2);
  await h.stop();
});

test('callbacks arriving after final acknowledgement are ignored during context close', async () => {
  const h = await harness();
  await h.start();
  const oldMessage = h.nodes[0].port.onmessage;
  const oldBuffer = h.buffers.at(-1);
  const context = h.contexts[0];
  context.deferClose = true;
  const pending = h.stop();
  await until(() => context.finishClose);
  try {
    oldMessage({data: 'too late'});
    assert.deepEqual(oldBuffer.frames, []);
    assert.equal(h.nodes[0].port.onmessage, null);
  } finally {
    context.finishClose();
    await pending;
  }
});
