const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const CaptureBuffer = require('../static/audio-buffer.js');
const voice = n => new Float32Array(n).fill(.1);

test('caption intervals change collection without losing retained audio', () => {
  for (const seconds of [3,6,9]) {
    const b=new CaptureBuffer(.002,seconds);
    b.append(voice(seconds*16000-160)); assert.equal(b.snapshot(),null);
    b.append(voice(160)); const first=b.snapshot();
    assert.equal(first.audio.length,seconds*16000); assert.equal(first.final,false);
    b.append(voice(16000)); b.commit(first,seconds-1);
    assert.equal(b.length,40000); assert.equal(b.context,8000);
    const final=b.snapshot(true); b.commit(final,2.5); assert.equal(b.length,0);
  }
  assert.throws(()=>new CaptureBuffer(.002,1));
});
test('idle silence retains only half a second regardless of duration', () => {
  const b = new CaptureBuffer();
  for(let i=0;i<100000;i++) b.append(new Float32Array(160));
  assert.equal(b.length, 8000); assert.equal(b.snapshot(true), null);
});
test('overlap commits preserve future audio and precisely retain context', () => {
  const b = new CaptureBuffer(); b.append(voice(96000));
  const first=b.snapshot(); assert.equal(first.final,false);
  b.append(voice(16000)); // Audio captured during inference is not discarded.
  b.commit(first,4.5);
  assert.equal(b.length,48000); assert.equal(b.context,8000);
  const last=b.snapshot(true); assert.equal(last.audio.length,48000);
  b.commit(last,3); assert.equal(b.length,0);
});
test('failed snapshot remains byte-identical while new audio arrives', () => {
  const b = new CaptureBuffer(); b.append(voice(96000)); const s=b.snapshot();
  b.append(voice(1000)); assert.equal(s.audio.length,96000);
  assert.equal(b.length,97000); assert.throws(()=>b.commit(s,NaN));
  assert.equal(b.length,97000);
});
test('long buffers are processed with the API size cap before final flush', () => {
  const b = new CaptureBuffer(); b.append(voice(25*16000));
  const s=b.snapshot(true); assert.equal(s.audio.length,12*16000); assert.equal(s.final,false);
});
test('worklet stop flushes the partial frame exactly once and stops processing', () => {
  let Processor;
  const sent=[];
  const sandbox={Float32Array, AudioWorkletProcessor: class { constructor(){this.port={postMessage:x=>sent.push(x)};} },
    registerProcessor:(_,type)=>{Processor=type;}};
  vm.runInNewContext(fs.readFileSync('static/pcm-worklet.js','utf8'),sandbox);
  const p=new Processor(); p.process([[voice(128)]]); p.port.onmessage({data:'stop'});
  assert.equal(sent[0].length,128); assert.equal(sent[1],'stopped'); assert.equal(p.process([[voice(128)]]),false);
});

function captureWakeLockFixture(app, requests) {
  function section(start, end) {
    const i = app.indexOf(start), j = app.indexOf(end, i);
    assert.ok(i >= 0 && j > i, 'capture handler anchor missing');
    return app.slice(i, j);
  }
  // Run the actual Start/Stop handlers with inert devices and an immediate worklet stop ack.
  // No microphone, audio frames, inference, relay, or network are involved.
  const setup = `
let stream, context, node, source, wakeLock, stopPromise = null, stopAck = null, buffer, pending;
let running = false, starting = false, processing = false, failed = false, stopping = false;
let supportedModes = ['transcribe'], multilingual = true, activeLanguage, activeMode, activeRelayOutput;
const controls = () => {}, fail = () => {}, drain = async () => {};
const fields = {start:{}, language:{value:'en'}, mode:{value:'transcribe'}, relayOutput:{value:'transcript'},
  sensitivity:{value:'1'}, captionInterval:{value:'1'}, microphone:{value:''}, meter:{}, status:{}};
const $ = k => fields[k], CaptureBuffer = class {}, captureAssetBase = 'https://fixture.invalid/';
class URL { constructor() {} }
const devices = async () => {}, navigator = {
  mediaDevices:{getUserMedia:async () => ({getTracks:() => [{stop(){}}]})},
  wakeLock:{request:() => request()}
};
class AudioContext {
  constructor() { this.sampleRate = 16000; this.state = 'running'; this.audioWorklet = {addModule:async () => {}}; }
  async resume() {}
  async close() { this.state = 'closed'; }
  createMediaStreamSource() { return {connect(){}, disconnect(){}}; }
}
class AudioWorkletNode {
  constructor() { this.port = {postMessage:() => stopAck?.()}; }
  connect() {}
  disconnect() {}
}
const setTimeout = () => 1, clearTimeout = () => {};
`;
  const fixture = vm.runInNewContext(setup + section('async function stop()', "$('stop').onclick") +
    section("$('start').onclick", "$('download').onclick") +
    '\n({start:fields.start.onclick, stop, held:() => wakeLock, running:() => running});',
    {request:() => {
      const next = requests.shift();
      assert.ok(next, 'unexpected wake-lock request');
      next.requested = true;
      return next.promise;
    }});
  return fixture;
}

function fakeWakeLock() {
  let resolve, reject;
  const lock = {releases:0, async release() { this.releases++; }};
  const item = {lock, promise:new Promise((ok, bad) => { resolve = ok; reject = bad; }),
    resolve:() => resolve(lock), reject:() => reject(new Error('Wake lock unavailable'))};
  return item;
}

async function waitForWakeRequest(item) {
  for (let i = 0; i < 100 && !item.requested; i++) await Promise.resolve();
  assert.ok(item.requested, 'Start did not request the wake lock');
}

const appSource = fs.readFileSync('static/app.js', 'utf8');
test('capture releases the acquired wake lock on normal Stop', async () => {
  const request = fakeWakeLock(), f = captureWakeLockFixture(appSource, [request]);
  const start = f.start(); await waitForWakeRequest(request); request.resolve(); await start;
  assert.equal(f.held(), request.lock); await f.stop();
  assert.equal(request.lock.releases, 1); assert.equal(f.running(), false); assert.equal(f.held(), null);
});
test('capture releases a wake lock arriving after Stop', async () => {
  const request = fakeWakeLock(), f = captureWakeLockFixture(appSource, [request]);
  const start = f.start(); await waitForWakeRequest(request); await f.stop();
  request.resolve(); await start;
  assert.equal(f.running(), false); assert.equal(request.lock.releases, 1); assert.equal(f.held(), null);
});
test('a previous capture cannot replace the new capture wake lock', async () => {
  const old = fakeWakeLock(), current = fakeWakeLock(), f = captureWakeLockFixture(appSource, [old, current]);
  const first = f.start(); await waitForWakeRequest(old); await f.stop();
  const second = f.start(); await waitForWakeRequest(current); current.resolve(); await second;
  old.resolve(); await first;
  assert.equal(old.lock.releases, 1); assert.equal(f.running(), true);
  assert.equal(f.held(), current.lock); assert.equal(current.lock.releases, 0);
  await f.stop(); assert.equal(current.lock.releases, 1); assert.equal(f.held(), null);
});
test('denied wake lock does not prevent normal capture and Stop', async () => {
  const request = fakeWakeLock(), f = captureWakeLockFixture(appSource, [request]);
  const start = f.start(); await waitForWakeRequest(request); request.reject(); await start;
  assert.equal(f.running(), true); assert.equal(f.held(), null);
  await f.stop(); assert.equal(f.running(), false);
});
