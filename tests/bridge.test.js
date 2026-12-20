'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EngineBridge = require('../engine/bridge.js');

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

class FakeWorker {
  constructor() {
    this.sent = [];
    this.terminated = false;
    this.onGo = null;
    this.onmessage = null;
    this.onerror = null;
  }

  postMessage(message) {
    this.sent.push(message);
    if (message === 'uci') queueMicrotask(() => this.emit('uciok'));
    if (message === 'isready') queueMicrotask(() => this.emit('readyok'));
    if (message.startsWith('go ') && this.onGo) this.onGo(message, this);
  }

  emit(line) {
    if (this.onmessage) this.onmessage({ data: line });
  }

  terminate() {
    this.terminated = true;
  }
}

async function readyBridge(worker, options = {}) {
  const bridge = new EngineBridge({ workerFactory: () => worker, ...options });
  await bridge.init(options.depth || 12);
  return bridge;
}

test('init shares one handshake and enables WDL before isready', async () => {
  const worker = new FakeWorker();
  const bridge = new EngineBridge({ workerFactory: () => worker });
  const first = bridge.init(14);
  const second = bridge.init(14);
  assert.strictEqual(first, second);
  await Promise.all([first, second]);

  assert.equal(worker.sent.filter(message => message === 'uci').length, 1);
  const wdlIndex = worker.sent.indexOf('setoption name UCI_ShowWDL value true');
  const readyIndex = worker.sent.indexOf('isready');
  assert.ok(wdlIndex !== -1 && wdlIndex < readyIndex);
  assert.equal(bridge.depth, 14);
  assert.equal(bridge.ready, true);
});

test('evaluate honors depth and uses only the latest main-PV info line', async () => {
  const worker = new FakeWorker();
  worker.onGo = (message, current) => {
    queueMicrotask(() => {
      current.emit('info depth 17 score cp 999 wdl 900 100 0 pv e2e4');
      current.emit('info depth 18 multipv 2 score cp -900 wdl 0 0 1000 pv a2a3');
      current.emit('info depth 18 seldepth 24 multipv 1 score cp 34 wdl 74 920 6 nodes 100 time 5 pv d2d4 e7e5');
      current.emit('bestmove d2d4 ponder e7e5');
    });
  };
  const bridge = await readyBridge(worker, { depth: 12 });
  const result = await bridge.evaluate(START_FEN, { depth: 18 });

  assert.equal(result.depth, 18);
  assert.equal(result.scoreValue, 34);
  assert.equal(result.scoreType, 'cp');
  assert.deepEqual(result.wdl, [74, 920, 6]);
  assert.deepEqual(result.pv, ['d2d4', 'e7e5']);
  assert.equal(result.nodes, 100);
  assert.equal(result.best, 'd2d4');
  assert.equal(result.ponder, 'e7e5');
  assert.ok(worker.sent.includes('go depth 18'));
  assert.ok(!worker.sent.includes('go depth 12'));
});

test('queued evaluations run one at a time and preserve request order', async () => {
  const worker = new FakeWorker();
  let active = 0;
  let maxActive = 0;
  let search = 0;
  const bestMoves = ['d2d4', 'e2e4', 'c2c4'];

  worker.onGo = (message, current) => {
    const index = search++;
    active++;
    maxActive = Math.max(maxActive, active);
    setTimeout(() => {
      current.emit(`info depth ${8 + index} score cp ${index} wdl 300 500 200 pv ${bestMoves[index]}`);
      active--;
      current.emit(`bestmove ${bestMoves[index]}`);
    }, 5);
  };

  const bridge = await readyBridge(worker);
  const results = await Promise.all([
    bridge.evaluate(START_FEN, { depth: 8 }),
    bridge.evaluate(START_FEN, { depth: 9 }),
    bridge.evaluate(START_FEN, { depth: 10 })
  ]);

  assert.deepEqual(results.map(result => result.best), bestMoves);
  assert.deepEqual(results.map(result => result.depth), [8, 9, 10]);
  assert.equal(maxActive, 1);
  assert.deepEqual(worker.sent.filter(message => message.startsWith('go depth')), [
    'go depth 8', 'go depth 9', 'go depth 10'
  ]);
});

test('cancel rejects old work, stops the search, and cannot contaminate the next job', async () => {
  const worker = new FakeWorker();
  let searches = 0;
  worker.onGo = () => { searches++; };
  const bridge = await readyBridge(worker);

  const first = bridge.evaluate(START_FEN, { depth: 11 });
  const second = bridge.evaluate(START_FEN, { depth: 12 });
  const firstRejection = assert.rejects(first, { name: 'AbortError' });
  const secondRejection = assert.rejects(second, { name: 'AbortError' });
  bridge.cancel();
  await Promise.all([firstRejection, secondRejection]);
  assert.ok(worker.sent.includes('stop'));

  const third = bridge.evaluate(START_FEN, { depth: 7 });
  worker.emit('bestmove d2d4');
  assert.equal(searches, 2);
  assert.ok(worker.sent.includes('go depth 7'));

  worker.emit('info depth 7 score cp 21 wdl 400 500 100 pv e2e4');
  worker.emit('bestmove e2e4');
  const result = await third;
  assert.equal(result.best, 'e2e4');
  assert.equal(result.depth, 7);
  assert.equal(result.scoreValue, 21);
});

test('worker failure rejects active and queued promises and allows reinitialization', async () => {
  const firstWorker = new FakeWorker();
  const secondWorker = new FakeWorker();
  secondWorker.onGo = (message, worker) => {
    queueMicrotask(() => {
      worker.emit('info depth 9 score cp 15 wdl 350 500 150 pv e2e4');
      worker.emit('bestmove e2e4');
    });
  };
  const workers = [firstWorker, secondWorker];
  const bridge = new EngineBridge({ workerFactory: () => workers.shift() });
  await bridge.init();

  const active = bridge.evaluate(START_FEN);
  const queued = bridge.evaluate(START_FEN);
  const activeRejection = assert.rejects(active, /boom/);
  const queuedRejection = assert.rejects(queued, /boom/);
  firstWorker.onerror({ message: 'boom', preventDefault() {} });
  await Promise.all([activeRejection, queuedRejection]);

  assert.equal(firstWorker.terminated, true);
  assert.equal(bridge.ready, false);
  await bridge.init(9);
  const result = await bridge.evaluate(START_FEN);
  assert.equal(result.best, 'e2e4');
  assert.equal(result.depth, 9);
  assert.equal(secondWorker.terminated, false);
});

test('search timeout terminates the broken worker instead of hanging forever', async () => {
  const worker = new FakeWorker();
  const bridge = await readyBridge(worker, { searchTimeout: 20 });
  await assert.rejects(bridge.evaluate(START_FEN), /timed out at depth 12/);
  assert.equal(worker.terminated, true);
  assert.equal(bridge.ready, false);
});

test('evaluate rejects invalid input and calls made before initialization', async () => {
  const bridge = new EngineBridge({ workerFactory: () => new FakeWorker() });
  await assert.rejects(bridge.evaluate(START_FEN), /not ready/);
  await assert.rejects(bridge.evaluate('bad\nfen'), /single-line FEN/);
  await assert.rejects(bridge.evaluate(''), /single-line FEN/);
});
