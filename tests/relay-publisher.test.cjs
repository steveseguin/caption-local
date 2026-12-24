const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
function setup(privateRelay) {
  const sockets = [];
  class Socket {
    static OPEN = 1; static CLOSED = 3;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(value) { this.sent.push(JSON.parse(value)); }
    close() { this.readyState = 3; }
    open() { this.readyState = 1; this.onopen(); }
  }
  const states = [];
  const window = {CaptionRelay: {custom: () => privateRelay, url: () => 'ws://localhost:8787/',
    join: room => ({join: room, role: 'write', token: 'synthetic'})}};
  vm.runInNewContext(fs.readFileSync('static/ws-publisher.js', 'utf8'),
    {window, WebSocket: Socket, setTimeout, clearTimeout, setInterval, clearInterval, Date});
  const publisher = window.createWSPublisher({room: 'source', maxQueue: 2, onStateChange: state => states.push(state)});
  return {sockets, publisher, states};
}
test('private publisher waits for authorization, bounds its queue and preserves order', () => {
  const {sockets, publisher, states} = setup(true);
  try {
    publisher.connect(); const socket = sockets[0]; socket.open();
    publisher.publish({id: 1}); publisher.publish({id: 2}); publisher.publish({id: 3});
    assert.equal(socket.sent.length, 1); assert.equal(socket.sent[0].join, 'source');
    assert.equal(publisher.getSnapshot().droppedCount, 1); assert.equal(publisher.isOpen(), false);
    socket.onmessage({data: JSON.stringify({joined: 'other', role: 'write'})});
    assert.equal(socket.sent.length, 1);
    socket.onmessage({data: JSON.stringify({joined: 'source', role: 'write'})});
    assert.deepEqual(socket.sent.slice(1).map(x => x.id), [2, 3]);
    assert.equal(publisher.isOpen(), true); assert.equal(states.at(-1), 'connected');
  } finally { publisher.disconnect(); }
});
test('private denial stops retries with queued captions retained', () => {
  const {sockets, publisher, states} = setup(true);
  try {
    publisher.connect(); sockets[0].open(); publisher.publish({id: 1});
    sockets[0].readyState = 3; sockets[0].onclose({code: 1008});
    assert.equal(states.at(-1), 'denied'); assert.equal(publisher.getSnapshot().reconnectAt, 0);
    assert.equal(publisher.getSnapshot().queueLength, 1); assert.equal(sockets.length, 1);
  } finally { publisher.disconnect(); }
});
test('public publisher still sends legacy join and captions without requiring an acknowledgement', () => {
  const {sockets, publisher} = setup(false);
  try {
    publisher.connect(); sockets[0].open(); publisher.publish({msg: true, final: 'hello', id: 1});
    assert.deepEqual(sockets[0].sent, [{join: 'source'}, {msg: true, final: 'hello', id: 1}]);
    assert.equal(publisher.isOpen(), true);
  } finally { publisher.disconnect(); }
});
test('private publisher bounds writes to a congested socket and resumes in order', () => {
  const {sockets, publisher} = setup(true);
  try {
    publisher.connect(); const socket = sockets[0]; socket.open();
    socket.onmessage({data: JSON.stringify({joined: 'source', role: 'write'})});
    socket.bufferedAmount = 65536;
    publisher.publish({id: 1}); publisher.publish({id: 2}); publisher.flush();
    assert.equal(socket.sent.length, 1); assert.equal(publisher.getSnapshot().queueLength, 2);
    socket.bufferedAmount = 0; publisher.flush();
    assert.deepEqual(socket.sent.slice(1).map(item => item.id), [1, 2]);
  } finally { publisher.disconnect(); }
});

function publicReplayFixture(maxQueue = 5) {
  const sockets = [], received = [], timers = new Map();
  let timerId = 0;
  class ReplaySocket {
    static OPEN = 1; static CLOSED = 3;
    constructor() {
      this.readyState = 0; this.bufferedAmount = 0; sockets.push(this);
    }
    open() { this.readyState = 1; this.onopen(); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3; this.onclose?.({code: 1006});
    }
    send(raw) {
      const payload = JSON.parse(raw);
      if (this.readyState !== 1) return; // WebSocket silently discards writes in CLOSING/CLOSED.
      const id = payload.join ? 'join' : payload.id;
      if (this.throwOn === id) {
        this.throwOn = undefined;
        throw new Error('synthetic send failure before acceptance');
      }
      if (!payload.join) received.push(payload.id);
      if (this.closingOn === id) this.readyState = 2;
    }
  }
  const window = {};
  vm.runInNewContext(fs.readFileSync('static/ws-publisher.js', 'utf8'), {
    window, WebSocket: ReplaySocket, Date,
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    setInterval() { throw new Error('unexpected public relay interval'); }, clearInterval() {}
  });
  const publisher = window.createWSPublisher({room:'source', maxQueue});
  publisher.connect();
  return {sockets, received, publisher, tick() {
    const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn());
  }};
}
const syntheticCaption = id => ({id, msg:true, final:'Synthetic caption '+id});
test('public replay retains unsent tail when socket closes after first accepted caption', () => {
  const f = publicReplayFixture();
  try {
    [1,2,3].forEach(id => f.publisher.publish(syntheticCaption(id)));
    f.sockets[0].closingOn = 1; f.sockets[0].open();
    assert.deepEqual(f.received,[1]);
    assert.equal(f.publisher.getSnapshot().queueLength,2);
    f.publisher.publish(syntheticCaption(4));
    f.sockets[0].close(); f.tick(); f.sockets[1].open();
    assert.deepEqual(f.received,[1,2,3,4]);
    assert.equal(f.publisher.getSnapshot().queueLength,0);
    assert.equal(f.publisher.getSnapshot().droppedCount,0);
  } finally { f.publisher.disconnect(); }
});
test('public replay retains unsent queue when join changes socket state', () => {
  const f = publicReplayFixture();
  try {
    [1,2,3].forEach(id => f.publisher.publish(syntheticCaption(id)));
    f.sockets[0].closingOn = 'join'; f.sockets[0].open();
    assert.deepEqual(f.received,[]);
    assert.equal(f.publisher.getSnapshot().queueLength,3);
    f.publisher.publish(syntheticCaption(4));
    f.sockets[0].close(); f.tick(); f.sockets[1].open();
    assert.deepEqual(f.received,[1,2,3,4]);
    assert.equal(f.publisher.getSnapshot().queueLength,0);
  } finally { f.publisher.disconnect(); }
});
test('public replay closes and reconnects on failed queued write without newer caption overtaking', () => {
  const f = publicReplayFixture();
  try {
    [1,2,3].forEach(id => f.publisher.publish(syntheticCaption(id)));
    f.sockets[0].throwOn = 1; f.sockets[0].open();
    assert.deepEqual(f.received,[]);
    assert.equal(f.publisher.getSnapshot().queueLength,3);
    assert.equal(f.publisher.getSnapshot().state,'reconnecting');
    f.publisher.publish(syntheticCaption(4));
    f.tick(); f.sockets[1].open();
    assert.deepEqual(f.received,[1,2,3,4]);
    assert.equal(f.publisher.getSnapshot().droppedCount,0);
  } finally { f.publisher.disconnect(); }
});
test('public join send failure reconnects without retiring queued captions', () => {
  const f = publicReplayFixture();
  try {
    [1,2,3].forEach(id => f.publisher.publish(syntheticCaption(id)));
    f.sockets[0].throwOn = 'join';
    assert.doesNotThrow(() => f.sockets[0].open());
    assert.equal(f.publisher.getSnapshot().state,'reconnecting');
    assert.equal(f.publisher.getSnapshot().queueLength,3);
    f.tick(); f.sockets[1].open();
    assert.deepEqual(f.received,[1,2,3]);
    assert.equal(f.publisher.getSnapshot().queueLength,0);
  } finally { f.publisher.disconnect(); }
});
test('public replay preserves oldest-drop queue overflow semantics across connection interruption', () => {
  const f = publicReplayFixture(2);
  try {
    [1,2,3].forEach(id => f.publisher.publish(syntheticCaption(id)));
    assert.equal(f.publisher.getSnapshot().droppedCount,1);
    f.sockets[0].closingOn = 2; f.sockets[0].open();
    assert.deepEqual(f.received,[2]);
    assert.equal(f.publisher.getSnapshot().queueLength,1);
    f.publisher.publish(syntheticCaption(4));
    f.sockets[0].close(); f.tick(); f.sockets[1].open();
    assert.deepEqual(f.received,[2,3,4]);
    assert.equal(f.publisher.getSnapshot().queueLength,0);
    assert.equal(f.publisher.getSnapshot().droppedCount,1);
  } finally { f.publisher.disconnect(); }
});
