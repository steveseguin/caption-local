const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
function load(search = '', hash = '') {
  const location = {search, hash, href: 'http://localhost:8080/editor.html' + search + hash, pathname: '/editor.html'};
  const history = {replaceState(_, __, value) { history.value = value; }};
  const window = {location, history, addEventListener() {}, prompt() { throw new Error('Unexpected prompt'); }};
  const context = {window, URL, URLSearchParams};
  vm.runInNewContext(fs.readFileSync('static/relay-config.js', 'utf8'), context);
  return {relay: window.CaptionRelay, history};
}
test('public join protocol is unchanged; private relay never falls back on invalid configuration', () => {
  assert.equal(JSON.stringify(load().relay.join('source', 'write')), '{"join":"source"}');
  for (const search of ['?relay=', '?relay=invalid', '?relay=ws://remote.example', '?relay=wss://user:secret@example.com']) {
    const {relay} = load(search); assert.equal(relay.custom(), true); assert.equal(relay.url(), '');
  }
});
test('fragment credentials are removed and never propagated into viewer links', () => {
  const token = 'x'.repeat(43), {relay, history} = load('?relay=ws://localhost:8787', '#relayReadToken=' + token);
  assert.ok(!history.value.includes(token));
  assert.equal(relay.join('source', 'read').token, token);
  const link = new URL(relay.link('http://localhost:8080/overlay.html?room=output#relayWriteToken=secret'));
  assert.equal(link.searchParams.get('relay'), 'ws://localhost:8787/'); assert.equal(link.hash, '');
  assert.throws(() => relay.join('source', 'write', ''), /token is required/);
});


// Execute the real capture-page script without a microphone or network.
function captureRelayHarness() {
  const elements = new Map(), publishers = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      value: '', checked: false, hidden: false, disabled: false, options: [],
      replaceChildren(...options) { this.options = options; this.value = options[0]?.value || ''; },
      add(option) { this.options.push(option); },
      get selectedOptions() { return [this.options.find(o => o.value === this.value) || this.options[0]]; }
    });
    return elements.get(id);
  };
  function Option(text, value) { this.text = text; this.value = value; this.disabled = false; }
  element('mode').replaceChildren(new Option('Transcribe', 'transcribe'));
  element('relayOutput').replaceChildren(new Option('Original', 'transcript'), new Option('English', 'translation'));
  element('relayTarget').value = 'overlay';
  element('captionSite').value = 'https://caption.ninja/';
  element('room').value = 'test-room';
  const location = {href: 'http://localhost/static/index.html', search: '', hash: ''};
  const window = {
    addEventListener() {},
    CaptionRelay: {
      url: () => 'ws://localhost:8787/', configure() {}, custom: () => true,
      link: url => url.href,
      createPublisher(options) {
        const p = {
          disconnects: 0,
          connect() {
            options.onStats({state: 'connecting', queueLength: 0, droppedCount: 0});
            if (h.failConnect) throw new Error('WebSocket unavailable');
          },
          disconnect() {
            this.disconnects++;
            options.onStats({state: 'closed', queueLength: 0, droppedCount: 0});
          }
        };
        publishers.push(p);
        return p;
      }
    },
    captionLocalConnection: {
      connected: false, setBusy() {}
    }
  };
  const h = {element, publishers, failConnect: false, share() {
    element('share').checked = true; element('share').onchange();
  }};
  const document = {currentScript: {src: 'http://localhost/static/app.js'}, getElementById: element};
  vm.runInNewContext(fs.readFileSync('static/app.js', 'utf8'), {
    window, document, location, navigator: {mediaDevices: {
      enumerateDevices: async () => [], addEventListener() {}
    }},
    CaptureBuffer: class {}, Option, crypto: {randomUUID: () => 'test-id'},
    URL, URLSearchParams, setInterval() {}, console
  });
  return h;
}

function assertSharingOff(h) {
  assert.equal(h.element('share').checked, false);
  assert.equal(h.element('editorLink').hidden, true);
  assert.equal(h.element('relay').textContent, 'Sharing off');
  for (const id of ['relayAddress', 'captionSite', 'relayToken', 'reviewRoom']) {
    assert.equal(h.element(id).disabled, false, id + ' should be editable after a failed setup');
  }
}

test('invalid room disconnects previous relay and restores an editable sharing-off state', () => {
  const h = captureRelayHarness();
  h.share();
  assert.equal(h.element('editorLink').hidden, false);
  assert.equal(h.element('relayAddress').disabled, true);
  h.element('room').value = 'bad room';
  h.element('room').onchange();
  assert.equal(h.publishers[0].disconnects, 1);
  assert.equal(h.publishers.length, 1);
  assertSharingOff(h);
  assert.match(h.element('error').textContent, /Enter the editor source room/);
  h.element('room').value = 'corrected';
  h.share();
  assert.equal(h.publishers.length, 2);
  assert.equal(h.element('error').textContent, '');
  assert.equal(h.element('editorLink').hidden, false);
});

test('synchronous publisher connection failure cannot leave sharing checked or a stale publisher', () => {
  const h = captureRelayHarness();
  h.failConnect = true;
  assert.doesNotThrow(() => h.share());
  assertSharingOff(h);
  assert.equal(h.publishers[0].disconnects, 1);
  assert.match(h.element('error').textContent, /WebSocket unavailable/);
  h.failConnect = false;
  h.share();
  assert.equal(h.publishers.length, 2);
  assert.equal(h.publishers[0].disconnects, 1);
  assert.equal(h.element('error').textContent, '');
  assert.equal(h.element('editorLink').hidden, false);
  assert.equal(h.element('share').checked, true);
});
