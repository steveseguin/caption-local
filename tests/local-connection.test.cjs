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

function settingsImportFixture() {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../static/local-page.js'), 'utf8');
  const start = source.indexOf('const settingIds =');
  const save = source.indexOf("$('saveSettings').onclick", start);
  const load = source.indexOf("$('loadSettings').onchange", save);
  assert.ok(start >= 0 && save > start && load > save, 'settings import source anchors');
  // Execute the actual import handler without starting the page, service or capture.
  const fields = {};
  const values = {language: ['en', 'es'], mode: ['transcribe', 'both'], captionInterval: ['3', '6', '9'],
    sensitivity: ['0.002', '0.006'], relayOutput: ['transcript']};
  for (const [id, options] of Object.entries(values)) {
    fields[id] = {value: options[0], options: options.map(value => ({value, disabled: false}))};
  }
  fields.endpoint = {value: 'http://fixture.invalid'};
  fields.loadSettings = {files: [], value: ''};
  const connection = {busy: false, checking: false, connected: true, endpoint: fields.endpoint.value};
  const messages = [];
  let applied = 0;
  const context = {
    $: id => fields[id], connection, ready: true, fail: message => messages.push(message),
    updateOutputChoice: () => { applied++; }
  };
  vm.runInNewContext(source.slice(start, save) + source.slice(load), context);
  const select = (name, size = 100) => {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    fields.loadSettings.files = [{size, text: () => promise}];
    fields.loadSettings.value = name;
    const pending = fields.loadSettings.onchange();
    return {pending, resolve, reject};
  };
  const settings = (language, interval, overrides = {}) => JSON.stringify({
    schema: 1, endpoint: fields.endpoint.value, language, mode: 'transcribe',
    captionInterval: interval, sensitivity: '0.002', relayOutput: 'transcript', ...overrides
  });
  return {fields, connection, context, messages, select, settings, applied: () => applied};
}

test('newer settings import wins when the earlier read finishes last', async () => {
  const f = settingsImportFixture();
  const earlier = f.select('first.json'), later = f.select('second.json');
  later.resolve(f.settings('es', '9')); await later.pending;
  earlier.resolve(f.settings('en', '6')); await earlier.pending;
  assert.equal(f.fields.language.value, 'es');
  assert.equal(f.fields.captionInterval.value, '9');
  assert.equal(f.applied(), 1);
  assert.deepEqual(f.messages, ['']);
  assert.equal(f.fields.loadSettings.value, '');
});
test('stale success does not clear the newer selected file while it is pending', async () => {
  const f = settingsImportFixture();
  const earlier = f.select('first.json'), later = f.select('second.json');
  earlier.resolve(f.settings('es', '9')); await earlier.pending;
  assert.equal(f.fields.loadSettings.value, 'second.json');
  assert.equal(f.applied(), 0);
  later.resolve(f.settings('en', '6')); await later.pending;
  assert.equal(f.fields.captionInterval.value, '6');
  assert.equal(f.fields.loadSettings.value, '');
});
test('late read error cannot replace the successful newer import status', async () => {
  const f = settingsImportFixture();
  const earlier = f.select('first.json'), later = f.select('second.json');
  later.resolve(f.settings('es', '9')); await later.pending;
  earlier.reject(new Error('obsolete read error')); await earlier.pending;
  assert.deepEqual(f.messages, ['']);
  assert.equal(f.fields.language.value, 'es');
});
test('an invalid latest import reports its error and suppresses older success', async () => {
  const f = settingsImportFixture();
  const earlier = f.select('first.json'), later = f.select('second.json');
  later.resolve(f.settings('es', '9', {schema: 2})); await later.pending;
  earlier.resolve(f.settings('es', '6')); await earlier.pending;
  assert.deepEqual(f.messages, ['Unsupported settings format.']);
  assert.equal(f.fields.language.value, 'en');
  assert.equal(f.applied(), 0);
});
test('ordinary settings import and latest read failure retain existing behavior', async () => {
  const f = settingsImportFixture();
  const one = f.select('first.json');
  one.resolve(f.settings('es', '9')); await one.pending;
  assert.equal(f.fields.language.value, 'es');
  assert.equal(f.fields.captionInterval.value, '9');
  assert.equal(f.applied(), 1);
  assert.equal(f.fields.loadSettings.value, '');
  const two = f.select('second.json');
  two.reject(new Error('read failed')); await two.pending;
  assert.deepEqual(f.messages, ['', 'read failed']);
  assert.equal(f.fields.language.value, 'es');
  assert.equal(f.fields.loadSettings.value, '');
});
test('settings import does not change fields if capture becomes busy during the read', async () => {
  for (const state of ['busy', 'checking']) {
    const f = settingsImportFixture();
    const one = f.select('first.json');
    f.connection[state] = true;
    one.resolve(f.settings('es', '9')); await one.pending;
    assert.equal(f.fields.language.value, 'en');
    assert.equal(f.applied(), 0);
    assert.equal(f.fields.loadSettings.value, '');
  }
});
test('an empty or oversized selection retains existing validation', async () => {
  const f = settingsImportFixture();
  await f.fields.loadSettings.onchange();
  assert.equal(f.applied(), 0);
  const one = f.select('too-large.json', 4097);
  await one.pending;
  assert.deepEqual(f.messages, ['Settings file is too large.']);
  assert.equal(f.fields.loadSettings.value, '');
});
test('latest settings import still validates saved choices before applying any', async () => {
  const f = settingsImportFixture();
  f.fields.mode.options[1].disabled = true;
  const one = f.select('invalid.json');
  one.resolve(f.settings('es', '9', {mode: 'both'})); await one.pending;
  assert.deepEqual(f.messages, ['Connect first to load settings compatible with this model.']);
  assert.equal(f.fields.language.value, 'en');
  assert.equal(f.applied(), 0);
});

test('settings import requires a successful connection to the saved service', async () => {
  for (const state of ['not connected', 'not ready', 'typed endpoint instead of actual connection']) {
    const f = settingsImportFixture();
    if (state === 'not connected') { f.connection.connected = false; f.context.ready = false; }
    if (state === 'not ready') f.context.ready = false;
    if (state === 'typed endpoint instead of actual connection') f.fields.endpoint.value = 'http://different.invalid';
    const one = f.select('settings.json');
    one.resolve(f.settings('es', '9')); await one.pending;
    assert.deepEqual(f.messages, ['Connect to the saved service address before loading these settings.']);
    assert.equal(f.fields.language.value, 'en');
    assert.equal(f.applied(), 0);
  }
});
test('settings import uses the connected endpoint, not an unsubmitted address edit', async () => {
  const f = settingsImportFixture();
  f.fields.endpoint.value = 'http://different.invalid';
  const one = f.select('settings.json');
  one.resolve(f.settings('es', '9', {endpoint: f.connection.endpoint})); await one.pending;
  assert.deepEqual(f.messages, ['']);
  assert.equal(f.fields.language.value, 'es');
  assert.equal(f.applied(), 1);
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
