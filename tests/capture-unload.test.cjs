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

async function harness() {
  const elements = new Map(), events = new Map(), worklets = [];
  function Option(text, value) { this.text = text; this.value = value; this.disabled = false; }
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', hidden: false, checked: false, disabled: false, options: [], children: [],
      replaceChildren(...options) { this.options = options; this.value = options[0]?.value || ''; },
      add(option) { this.options.push(option); },
      append(child) { this.children.push(child); },
      get selectedOptions() { return [this.options.find(o => o.value === this.value) || this.options[0]]; }
    });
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
      getUserMedia: async () => ({getTracks: () => [{stop() {}}]})
    }
  };
  class AudioContext {
    constructor() {
      this.state = 'running'; this.sampleRate = 16000;
      this.audioWorklet = {addModule: async () => {}}; this.destination = {};
    }
    async resume() {}
    createMediaStreamSource() { return {connect() {}, disconnect() {}}; }
    async close() { this.state = 'closed'; }
  }
  class AudioWorkletNode {
    constructor() {
      worklets.push(this);
      this.port = {postMessage: msg => { if (msg === 'stop') this.askedToStop = true; }};
    }
    connect() {}
    disconnect() {}
    send(data) { this.port.onmessage({data}); }
  }
  let deliverTranscript, submittedSeconds, submittedFinal;
  const window = {
    addEventListener(name, callback) { events.set(name, callback); },
    captionLocalConnection: {
      connected: true, revision: 0, setBusy() {},
      fetch: async (url, options) => {
        if (url === '/health') return {ok: true, json: async () => ({
          ready: true, modes: ['transcribe'], multilingual: true, languages: ['en']
        })};
        if (url.startsWith('/transcribe?')) {
          submittedSeconds = options.body.byteLength / 64000;
          submittedFinal = new URLSearchParams(url.split('?')[1]).get('final');
          return await new Promise(resolve => {
            deliverTranscript = () => resolve({ok: true, json: async () => ({
              text: 'synthetic final', transcript: 'synthetic final', language: 'en',
              audio_seconds: submittedSeconds, committed_seconds: submittedSeconds, inference_seconds: 0
            })});
          });
        }
        assert.match(url, /^\/streams\//);
        return {ok: true};
      }
    }
  };
  let downloadedText = null, downloadFails = false;
  const downloadURL = class extends URL {
    static createObjectURL(blob) { downloadedText = blob.parts.join(''); return 'blob:synthetic'; }
    static revokeObjectURL() {}
  };
  class DownloadBlob { constructor(parts) { this.parts = parts; } }
  const document = {currentScript: {src: 'http://localhost/static/app.js'}, getElementById: element,
    createElement: tag => tag === 'a' ? {click() { if (downloadFails) throw new Error('download failed'); }} : {textContent: ''}};
  const appContext = {window, document, navigator, AudioContext, AudioWorkletNode,
    CaptureBuffer, Option, crypto: {randomUUID}, URL: downloadURL, Blob: DownloadBlob, URLSearchParams, Intl, AbortSignal,
    performance, setTimeout, clearTimeout, setInterval() {}, console};
  vm.createContext(appContext);
  vm.runInContext(source, appContext, {filename: 'app.js'});
  await until(() => !element('start').disabled);
  function unload() {
    const event = {prevented: false, preventDefault() { this.prevented = true; }};
    events.get('beforeunload')(event);
    assert.equal(event.returnValue === '', event.prevented);
    return event.prevented;
  }
  return {start: () => element('start').onclick(), stop: () => element('stop').onclick(),
    download: () => element('download').onclick(), downloaded: () => downloadedText,
    failDownload: () => { downloadFails = true; },
    render: text => { appContext.syntheticText = text; vm.runInContext('renderResult({text: syntheticText, transcript: syntheticText})', appContext); },
    worklets, element, unload, submitted: () => submittedSeconds !== undefined,
    finish: () => deliverTranscript(), seconds: () => submittedSeconds, final: () => submittedFinal};
}

test('navigation warning survives the final worklet flush and pending inference', async () => {
  const h = await harness();
  assert.equal(h.unload(), false, 'idle capture must not warn');
  await h.start();
  assert.equal(h.unload(), true, 'active capture must warn');
  const current = h.worklets[0];
  current.send(new Float32Array(1600).fill(0.1)); // 0.1s: below the normal 6s inference interval.
  assert.equal(h.submitted(), false);
  const stopping = h.stop();
  await until(() => current.askedToStop);
  const beforeAck = h.unload();
  current.send(new Float32Array(160).fill(0.1));
  current.send('stopped');
  await until(h.submitted);
  const duringInference = h.unload();
  h.finish();
  await stopping;
  assert.equal(h.seconds(), 0.11); // Includes the last worklet frame.
  assert.equal(h.final(), '1');
  assert.equal(h.element('captions').children[0].textContent, 'synthetic final');
  assert.equal(h.unload(), true, 'completed capture with undownloaded captions must warn');
  h.download();
  assert.equal(h.downloaded(), 'synthetic final');
  assert.equal(h.unload(), false, 'completed capture after download initiation must not warn');
  assert.equal(duringInference, true, 'pending inference must warn');
  assert.equal(beforeAck, true, 'Stop must not clear navigation warning before final worklet flush');
});


test('download initiation covers only the included transcript; later captions remain unsaved', async () => {
  const h = await harness();
  assert.equal(h.unload(), false, 'empty transcript does not warn');
  h.render('first');
  assert.equal(h.unload(), true, 'unsaved first caption warns');
  h.download();
  assert.equal(h.downloaded(), 'first');
  assert.equal(h.unload(), false);
  h.download();
  assert.equal(h.unload(), false, 'repeating download does not dirty transcript');
  h.render('second');
  assert.equal(h.unload(), true, 'caption after download warns');
  h.download();
  assert.equal(h.downloaded(), 'first\nsecond');
  assert.equal(h.unload(), false);
  h.render('third');
  h.failDownload();
  assert.throws(() => h.download(), /download failed/);
  assert.equal(h.unload(), true, 'failed download initiation must not clear warning');
});
