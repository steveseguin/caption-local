const {test} = require('node:test');
const assert = require('node:assert/strict');
const {LocalConnection} = require('../static/local-connection.js');
test('reject unsafe endpoints and prevent connection changes with retained audio', () => {
  const c = new LocalConnection();
  for (const endpoint of ['http://example.com', 'https://example.com/path', 'https://user:pass@example.com', 'https://example.com?key=x']) {
    assert.throws(() => c.configure(endpoint, 'test', 'https://caption.ninja'));
  }
  assert.throws(() => c.configure('http://localhost:8765', '', 'https://caption.ninja'));
  c.configure('http://localhost:8765', 'test', 'https://caption.ninja');
  c.busy = true;
  assert.throws(() => c.configure('http://localhost:8772', 'other', 'https://caption.ninja'));
  assert.equal(c.endpoint, 'http://localhost:8765');
});
test('token is confined to selected service; diagnostics bounded and exclude content', async () => {
  const c = new LocalConnection();
  c.configure('http://localhost:8765', 'private-test-token', 'https://caption.ninja');
  const original = global.fetch;
  global.fetch = async (url, options) => {
    assert.equal(url, 'http://localhost:8765/transcribe?language=en');
    assert.equal(options.headers.get('Authorization'), 'Bearer private-test-token');
    assert.equal(options.redirect, 'error'); assert.equal(options.credentials, 'omit');
    return new Response('{}');
  };
  try {
    await assert.rejects(c.fetch('//evil.test/health'));
    await assert.rejects(c.fetch('https://evil.test/health'));
    for (let i=0; i<110; i++) await c.fetch('/transcribe?language=en', {body:'private-audio', method:'POST'});
    assert.equal(c.metrics.length, 100);
    assert.ok(!JSON.stringify(c.metrics).includes('private'));
    assert.ok(!JSON.stringify(c.metrics).includes('language'));
  } finally { global.fetch = original; }
});

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');
const captureSource = fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function healthHarness(hosted = false) {
  const elements = new Map(), requests = [], intervals = [];
  function Option(text, value) { this.text = text; this.value = value; this.disabled = false; }
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', hidden: id === 'auth', checked: false, disabled: false, textContent: '', options: [],
      replaceChildren(...options) { this.options = options; this.value = options[0]?.value || ''; },
      add(option) { this.options.push(option); },
      get selectedOptions() { return [this.options.find(o => o.value === this.value) || this.options[0]]; }
    });
    return elements.get(id);
  }
  element('mode').replaceChildren(new Option('Transcribe', 'transcribe'), new Option('Translate', 'translate'));
  element('relayOutput').replaceChildren(new Option('Original', 'transcript'), new Option('English', 'translation'));
  element('language').value = 'en';
  const navigator = {language: 'en', mediaDevices: {enumerateDevices: async () => [], addEventListener() {}}};
  function enqueue(url, options) {
    assert.equal(url, '/health');
    return new Promise((resolve, reject) => requests.push({options, resolve, reject}));
  }
  const connection = hosted ? {connected: true, revision: 1, checking: false, setBusy() {}, fetch: enqueue} : undefined;
  const window = {addEventListener() {}, captionLocalConnection: connection};
  const document = {currentScript: {src: 'http://localhost/static/app.js'}, getElementById: element};
  const context = vm.createContext({window, document, navigator, Option, CaptureBuffer: class {},
    crypto: {randomUUID}, URL, URLSearchParams, Intl, AbortSignal, Headers, fetch: enqueue, performance,
    setTimeout, clearTimeout, setInterval(callback, ms) { intervals.push({callback, ms}); }, console});
  vm.runInContext(captureSource, context, {filename: 'app.js'});
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 10000);
  return {element, requests, connection, context,
    submit(token) { element('accessToken').value = token; element('auth').onsubmit({preventDefault() {}}); },
    poll() { intervals[0].callback(); },
    health() { return vm.runInContext('health()', context); }
  };
}
const deniedHealth = {status: 401, ok: false};
function healthy(model = 'Synthetic model', ready = true) {
  return {status: 200, ok: true, json: async () => ({ready, modes: ['transcribe'], multilingual: false,
    languages: ['en'], model, device: 'cpu', compute_type: 'int8', version: 'test'})};
}
function assertReady(h, model) {
  assert.equal(h.element('start').disabled, false);
  assert.equal(h.element('auth').hidden, true);
  assert.match(h.element('capabilities').textContent, new RegExp(model));
}
function assertDenied(h) {
  assert.equal(h.element('start').disabled, true);
  assert.equal(h.element('auth').hidden, false);
  assert.match(h.element('capabilities').textContent, /service access token/);
}

test('direct auth: old 401 cannot undo successful token replacement', async () => {
  const h = healthHarness();
  h.submit('synthetic-valid');
  assert.equal(h.requests[0].options.headers.has('Authorization'), false);
  assert.equal(h.requests[1].options.headers.get('Authorization'), 'Bearer synthetic-valid');
  h.requests[1].resolve(healthy('new'));
  await tick();
  assertReady(h, 'new');
  h.requests[0].resolve(deniedHealth);
  await tick();
  assertReady(h, 'new');
});

test('direct auth: old success cannot authorize a newer invalid token', async () => {
  const h = healthHarness();
  h.requests[0].resolve(deniedHealth);
  await tick();
  h.submit('synthetic-valid');
  h.submit('synthetic-invalid');
  h.requests[2].resolve(deniedHealth);
  await tick();
  assertDenied(h);
  h.requests[1].resolve(healthy('obsolete'));
  await tick();
  assertDenied(h);
});

test('current network failure is not overwritten by an older success', async () => {
  const h = healthHarness();
  h.requests[0].resolve(deniedHealth);
  await tick();
  h.submit('old');
  h.submit('new');
  h.requests[2].reject(new Error('synthetic offline'));
  await tick();
  h.requests[1].resolve(healthy('obsolete'));
  await tick();
  assert.equal(h.element('start').disabled, true);
  assert.equal(h.element('auth').hidden, false);
  assert.match(h.element('capabilities').textContent, /Service unavailable/);
});

test('old network failure after current success is ignored', async () => {
  const h = healthHarness();
  h.submit('new');
  h.requests[1].resolve(healthy('new'));
  await tick();
  h.requests[0].reject(new Error('synthetic offline'));
  await tick();
  assertReady(h, 'new');
});

test('slow success body cannot hide auth before validation or overwrite newer 401', async () => {
  const h = healthHarness();
  h.requests[0].resolve(deniedHealth);
  await tick();
  h.submit('old');
  let finish;
  const body = new Promise(resolve => { finish = resolve; });
  h.requests[1].resolve({status: 200, ok: true, json: () => body});
  await tick();
  assertDenied(h);
  h.submit('new');
  h.requests[2].resolve(deniedHealth);
  await tick();
  finish(await healthy('obsolete').json());
  await tick();
  assertDenied(h);
});

test('current malformed health response leaves auth available for correction', async () => {
  const h = healthHarness();
  h.requests[0].resolve(deniedHealth);
  await tick();
  h.submit('new');
  h.requests[1].resolve({status: 200, ok: true, json: async () => { throw new Error('invalid JSON'); }});
  await tick();
  assert.equal(h.element('start').disabled, true);
  assert.equal(h.element('auth').hidden, false);
  assert.match(h.element('capabilities').textContent, /Service unavailable/);
});

test('submitting another token immediately invalidates previous readiness', async () => {
  const h = healthHarness();
  h.requests[0].resolve(healthy());
  await tick();
  assertReady(h, 'Synthetic model');
  h.submit('new');
  assert.equal(h.element('start').disabled, true);
  h.requests[1].resolve(healthy('new'));
  await tick();
  assertReady(h, 'new');
});

test('healthy periodic poll keeps readiness and avoids overlapping pending check', async () => {
  const h = healthHarness();
  h.requests[0].resolve(healthy('first'));
  await tick();
  h.poll();
  assertReady(h, 'first');
  h.poll();
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve(healthy('second'));
  await tick();
  assertReady(h, 'second');
  h.poll();
  h.requests[2].resolve(healthy('third'));
  await tick();
  assertReady(h, 'third');
});

test('periodic poll cannot supersede explicit hosted connection health check', async () => {
  const h = healthHarness(true);
  h.requests[0].resolve(healthy('first'));
  await tick();
  h.connection.checking = true;
  const check = h.health();
  h.poll();
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve(healthy('explicit'));
  await check;
  assertReady(h, 'explicit');
});

test('hosted revision still guards slow response bodies', async () => {
  const h = healthHarness(true);
  let finish;
  h.requests[0].resolve({status: 200, ok: true, json: () => new Promise(resolve => { finish = resolve; })});
  await tick();
  h.connection.revision++;
  const check = h.health();
  h.requests[1].resolve(healthy('current'));
  await check;
  finish(await healthy('obsolete').json());
  await tick();
  assertReady(h, 'current');
});

test('disconnected hosted connection invalidates pending health even with unchanged revision', async () => {
  const h = healthHarness(true);
  h.connection.connected = false;
  await h.health();
  h.requests[0].resolve(healthy('obsolete'));
  await tick();
  assert.equal(h.element('start').disabled, true);
  assert.doesNotMatch(h.element('capabilities').textContent, /obsolete/);
});

test('health updates preserve running capture controls', async () => {
  const h = healthHarness();
  h.requests[0].resolve(healthy());
  await tick();
  vm.runInContext('running = true; controls()', h.context);
  h.poll();
  h.requests[1].resolve(healthy('new', false));
  await tick();
  assert.equal(h.element('stop').disabled, false);
  assert.equal(h.element('start').disabled, true);
  assert.equal(h.element('language').disabled, true);
  assert.equal(vm.runInContext('running', h.context), true);
});
