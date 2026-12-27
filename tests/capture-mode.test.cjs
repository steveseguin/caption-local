const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function fixture(mode, output, modes, error = '') {
  const app = fs.readFileSync('static/app.js', 'utf8');
  const extract = (from, to) => {
    const start = app.indexOf(from), end = app.indexOf(to, start);
    assert.ok(start >= 0 && end > start, 'capture source anchor missing');
    return app.slice(start, end);
  };
  const select = (values, value) => ({
    value, options: values.map(value => ({value, disabled:false})),
    get selectedOptions() { return this.options.filter(option => option.value === this.value); }
  });
  const els = {mode:select(['transcribe','translate','both'], mode),
    relayOutput:select(['transcript','translation'], output), share:{checked:true},
    language:{value:'en'}, error:{textContent:error}};
  const context = {
    $: id => els[id] ||= {}, window:{}, navigator:{mediaDevices:{}},
    AbortSignal:{timeout:() => null}, serviceFetch: async path => {
      assert.equal(path, '/health');
      return {ok:true, json:async () => ({ready:true, multilingual:modes.length > 1,
        modes, languages:['en'], model:'inert fixture'})};
    }
  };
  const source = `let ready=false, supportedModes=[], multilingual=false, availableLanguages='en';
    let running=false, starting=false, stopping=false, processing=false, failed=false;
    let healthSerial=0, healthPending=false;
    function fail(message) { $('error').textContent = message; }`
    + extract('function controls()', 'async function devices()')
    + extract('function updateOutputChoice()', 'if (navigator.mediaDevices) {')
    + '\n({health, updateOutputChoice});';
  const api = vm.runInNewContext(source, context);
  return {els, health:api.health, importMode(value) { els.mode.value=value; api.updateOutputChoice(); }};
}
for (const mode of ['both','translate']) {
  test(`English-only capability blocks stale ${mode} without changing sharing or output`, async () => {
    const f = fixture(mode, 'translation', ['transcribe']);
    await f.health();
    assert.equal(f.els.mode.value, mode);
    assert.equal(f.els.relayOutput.value, 'translation');
    assert.equal(f.els.share.checked, true);
    assert.equal(f.els.start.disabled, true);
    assert.match(f.els.error.textContent, /output mode supported/);
    f.els.mode.value = 'transcribe'; f.els.mode.onchange();
    assert.equal(f.els.start.disabled, false);
    assert.equal(f.els.relayOutput.value, 'transcript');
    assert.equal(f.els.share.checked, true);
    assert.equal(f.els.error.textContent, '');
  });
}
test('supported modes stay selected; explicit import refreshes Start', async () => {
  for (const [mode, output, modes] of [['both','translation',['transcribe','translate','both']],
      ['transcribe','transcript',['transcribe']]]) {
    const f = fixture(mode, output, modes);
    await f.health();
    assert.equal(f.els.mode.value, mode);
    assert.equal(f.els.relayOutput.value, output);
    assert.equal(f.els.start.disabled, false);
  }
  const f = fixture('both', 'translation', ['transcribe']);
  await f.health();
  f.importMode('transcribe');
  assert.equal(f.els.start.disabled, false);
});
test('existing capture error survives unsupported mode and recovery', async () => {
  const f = fixture('translate','translation',['transcribe'], 'Existing capture error');
  await f.health();
  assert.equal(f.els.start.disabled, true);
  assert.equal(f.els.error.textContent, 'Existing capture error');
  f.els.mode.value = 'transcribe'; f.els.mode.onchange();
  assert.equal(f.els.error.textContent, 'Existing capture error');
});
