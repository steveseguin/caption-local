const {test} = require('node:test');
const assert = require('node:assert/strict');
const {LocalConnection} = require('../static/local-connection.js');

function microphoneRefreshFixture(app, selected = 'a') {
  const vm = require('node:vm');
  const options = [{value:''}, {value:'a'}, {value:'b'}];
  const microphone = {
    value: selected, options,
    replaceChildren(...next) { this.options = next; this.value = next[0]?.value || ''; },
    add(option) { this.options.push(option); }
  };
  function Option(text, value) { this.text = text; this.value = value; }
  const requests = [];
  // Run the actual device refresh function with an inert, explicitly deferred
  // enumeration API. Do not open a microphone or load the capture page.
  const begin = app.indexOf('function controls()');
  const end = app.indexOf('function configureRelay()', begin);
  assert.ok(begin >= 0 && end > begin, 'device refresh source anchor missing');
  const source = app.slice(begin, end);
  const devices = vm.runInNewContext(source + '\ndevices;', {
    $: () => microphone, Option,
    navigator: {mediaDevices: {enumerateDevices() { return new Promise(resolve => requests.push(resolve)); }}}
  });
  const audio = ids => ids.map(id => ({deviceId:id, kind:'audioinput', label:id.toUpperCase()}));
  return {microphone, devices, resolve(index, ids) {
    requests[index]([...audio(ids), {deviceId:'speaker', kind:'audiooutput', label:'Speaker'}]);
  }};
}
const deviceFixtureSource = require('node:fs').readFileSync('static/app.js', 'utf8');
test('microphone refresh preserves a selection made while enumeration is pending', async () => {
  const f = microphoneRefreshFixture(deviceFixtureSource);
  const pending = f.devices(); f.microphone.value = 'b';
  f.resolve(0, ['a','b']); await pending;
  assert.equal(f.microphone.value, 'b');
});
test('older enumeration cannot restore a stale device list or selection', async () => {
  const f = microphoneRefreshFixture(deviceFixtureSource);
  const early = f.devices(), later = f.devices();
  f.resolve(1, ['b','c']); await later;
  f.microphone.value = 'c';
  f.resolve(0, ['a','b']); await early;
  assert.equal(f.microphone.value, 'c');
  assert.deepEqual(f.microphone.options.map(o => o.value), ['','b','c']);
});
test('microphone refresh falls back to System default when selection disappears', async () => {
  const f = microphoneRefreshFixture(deviceFixtureSource);
  const pending = f.devices(); f.resolve(0, ['b']); await pending;
  assert.equal(f.microphone.value, '');
  assert.deepEqual(f.microphone.options.map(o => o.value), ['','b']);
});
test('microphone refresh keeps an existing selected input and ignores outputs', async () => {
  const f = microphoneRefreshFixture(deviceFixtureSource, 'b');
  const pending = f.devices(); f.resolve(0, ['a','b']); await pending;
  assert.equal(f.microphone.value, 'b');
  assert.deepEqual(f.microphone.options.map(o => o.value), ['','a','b']);
});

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
