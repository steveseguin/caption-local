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

/* The publisher may still own unsent finals after Stop. Destination changes
 * are deliberate, but must surface loss of the old queue without rerouting it. */
function queuedRelayHarness(privateRelay = false) {
  const elements = new Map(), publishers = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      value: '', checked: false, hidden: false, disabled: false, options: [], children: [], textContent: '',
      replaceChildren(...options) { this.options = options; this.value = options[0]?.value || ''; },
      add(option) { this.options.push(option); },
      append(child) { this.children.push(child); },
      get selectedOptions() { return [this.options.find(o => o.value === this.value) || this.options[0]]; }
    });
    return elements.get(id);
  };
  function Option(text, value) { this.text = text; this.value = value; this.disabled = false; }
  element('mode').replaceChildren(new Option('Transcribe', 'transcribe'));
  element('relayOutput').replaceChildren(new Option('Original', 'transcript'), new Option('English', 'translation'));
  element('relayTarget').value = 'overlay';
  element('captionSite').value = 'https://caption.ninja/';
  element('room').value = 'old-room';
  element('reviewRoom').value = 'review-room';
  const location = {href: 'http://localhost/static/index.html', search: '', hash: ''};
  function makePublisher(options) {
    const p = {
      room: options.room, queue: [], disconnected: false,
      getSnapshot() { return {queueLength: this.queue.length}; },
      stats(state = 'connecting') { options.onStats({state, queueLength: this.queue.length, droppedCount: 0}); },
      connect() { this.stats(); },
      disconnect() { this.disconnected = true; this.stats('closed'); },
      publish(payload) { this.queue.push(payload); this.stats(); }
    };
    publishers.push(p);
    return p;
  }
  const window = {
    addEventListener() {},
    CaptionRelay: {url: () => 'ws://localhost:8787/', configure() {},
      custom: () => privateRelay, link: url => url.href, createPublisher: makePublisher},
    captionLocalConnection: {connected: false, setBusy() {}}
  };
  const document = {currentScript: {src: 'http://localhost/static/app.js'}, getElementById: element,
    createElement: () => ({textContent: ''})};
  const context = vm.createContext({
    window, document, location, navigator: {mediaDevices: {
      enumerateDevices: async () => [], addEventListener() {}
    }},
    CaptureBuffer: class {}, Option, crypto: {randomUUID: () => 'test-id'},
    createWSPublisher: makePublisher, URL, URLSearchParams, setInterval() {}, console
  });
  vm.runInContext(fs.readFileSync('static/app.js', 'utf8'), context);
  element('share').checked = true;
  element('share').onchange();
  return {element, publishers, caption(text) {
    context.syntheticText = text;
    vm.runInContext('renderResult({transcript: syntheticText, text: syntheticText, language: "en"})', context);
  }, localText() { return vm.runInContext('transcript.join("\\n")', context); }};
}

for (const privateRelay of [false, true]) {
  test(`report discarded old relay backlog on room change (${privateRelay ? 'private' : 'public'})`, () => {
    const h = queuedRelayHarness(privateRelay);
    h.caption('first'); h.caption('second');
    const old = h.publishers[0];
    assert.equal(old.queue.length, 2);
    h.element('room').value = 'new-room';
    h.element('room').onchange();
    const next = h.publishers[1];
    assert.equal(old.disconnected, true);
    assert.equal(next.room, 'new-room');
    assert.equal(next.queue.length, 0);
    assert.match(h.element('relayDiscardNotice').textContent, /Discarded 2 queued captions.*will not be retried/);
    // Reconnect/status updates for the new publisher must not erase the notice.
    next.stats('connected');
    assert.match(h.element('relayDiscardNotice').textContent, /2 queued captions/);
    h.caption('third');
    assert.equal(next.queue.length, 1);
    assert.equal(next.queue[0].final, 'third');
    assert.equal(h.localText(), 'first\nsecond\nthird');
  });
}

test('turn sharing off immediately with pending finals, retain transcript, no empty-queue warning', () => {
  const h = queuedRelayHarness();
  h.element('relayTarget').value = 'editor';
  h.element('relayTarget').onchange();
  assert.equal(h.element('relayDiscardNotice').textContent, '');
  h.caption('only caption');
  const active = h.publishers[1];
  h.element('share').checked = false;
  h.element('share').onchange();
  assert.equal(active.disconnected, true);
  assert.equal(h.publishers.length, 2);
  assert.equal(h.element('relay').textContent, 'Sharing off');
  assert.match(h.element('relayDiscardNotice').textContent, /Discarded 1 queued caption from the previous relay/);
  assert.equal(h.localText(), 'only caption');
});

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
