'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Core = require('../core.js');
const EngineBridge = require('../engine/bridge.js');

class UCIProcess {
  constructor(child) {
    this.child = child;
    this.lines = [];
    this.waiters = new Set();
    this.buffer = '';
    this.stderr = '';
    this.exited = false;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => this._onData(chunk));
    child.stderr.on('data', chunk => { this.stderr += chunk; });
    child.on('error', error => this._onExit(error));
    child.on('exit', code => this._onExit(new Error(`Stockfish exited with code ${code}: ${this.stderr}`)));
  }

  static start() {
    const root = path.resolve(__dirname, '..');
    const child = spawn(process.execPath, [path.join(root, 'engine', 'stockfish.js')], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    return new UCIProcess(child);
  }

  _onData(chunk) {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      this.lines.push(line);
      this._settleWaiters();
    }
  }

  _onExit(error) {
    if (this.exited) return;
    this.exited = true;
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters.clear();
  }

  _settleWaiters() {
    for (const waiter of [...this.waiters]) {
      const line = this.lines.slice(waiter.start).find(waiter.predicate);
      if (!line) continue;
      clearTimeout(waiter.timer);
      this.waiters.delete(waiter);
      waiter.resolve(line);
    }
  }

  waitFor(predicate, start = 0, timeout = 20000) {
    const existing = this.lines.slice(start).find(predicate);
    if (existing) return Promise.resolve(existing);
    if (this.exited) return Promise.reject(new Error(`Stockfish exited: ${this.stderr}`));

    return new Promise((resolve, reject) => {
      const waiter = { predicate, start, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error(`Timed out waiting for Stockfish. stderr: ${this.stderr}`));
      }, timeout);
      this.waiters.add(waiter);
    });
  }

  write(command) {
    this.child.stdin.write(`${command}\n`);
  }

  async initialize() {
    let start = this.lines.length;
    this.write('uci');
    await this.waitFor(line => line === 'uciok', start);

    start = this.lines.length;
    this.write('setoption name UCI_ShowWDL value true');
    this.write('setoption name Hash value 16');
    this.write('isready');
    await this.waitFor(line => line === 'readyok', start);
  }

  async search(fen, depth) {
    const start = this.lines.length;
    this.write(`position fen ${fen}`);
    this.write(`go depth ${depth}`);
    const bestLine = await this.waitFor(line => line.startsWith('bestmove'), start, 25000);
    const infoLines = this.lines.slice(start).filter(line => {
      return line.startsWith('info ') && /\bscore\s+(cp|mate)\s+-?\d+/.test(line) &&
        !/\bmultipv\s+[2-9]/.test(line);
    });
    assert.ok(infoLines.length, `No score in Stockfish output: ${this.lines.slice(start).join('\n')}`);
    const info = EngineBridge.prototype._parseInfo(infoLines.at(-1));
    const match = bestLine.match(/^bestmove\s+(\S+)/);
    return {
      ...info,
      best: !match || match[1] === '(none)' || match[1] === '0000' ? null : match[1]
    };
  }

  async stop() {
    if (this.exited) return;
    const exited = new Promise(resolve => this.child.once('exit', resolve));
    let forceKillTimer = null;
    this.write('quit');
    await Promise.race([
      exited,
      new Promise(resolve => {
        forceKillTimer = setTimeout(() => {
          this.child.kill('SIGKILL');
          resolve();
        }, 2000);
      })
    ]);
    if (forceKillTimer) clearTimeout(forceKillTimer);
  }
}

function legalUciMoves(fen) {
  return Core.createGame(fen).moves({ verbose: true }).map(move =>
    `${move.from}${move.to}${move.promotion || ''}`.toLowerCase()
  );
}

test('real Stockfish WASM returns legal moves, WDL, and terminal mate scores', {
  timeout: 45000
}, async t => {
  const engine = UCIProcess.start();
  t.after(() => engine.stop());
  await engine.initialize();

  const initial = await engine.search(Core.START_FEN, 2);
  assert.ok(legalUciMoves(Core.START_FEN).includes(initial.best));
  assert.equal(initial.scoreType, 'cp');
  assert.ok(Number.isFinite(initial.scoreValue));
  assert.ok(Array.isArray(initial.wdl));
  assert.equal(initial.wdl.reduce((sum, value) => sum + value, 0), 1000);
  const initialAnalysis = Core.normalizeAnalysis(initial, 'w');
  assert.ok(initialAnalysis.whiteExpectedPoints >= 0 && initialAnalysis.whiteExpectedPoints <= 1);

  const e4 = Core.playSan(Core.START_FEN, 'e4');
  const blackToMove = await engine.search(e4.fen, 2);
  assert.ok(legalUciMoves(e4.fen).includes(blackToMove.best));
  const blackAnalysis = Core.normalizeAnalysis(blackToMove, 'b');
  assert.equal(blackAnalysis.sideToMove, 'b');
  if (blackToMove.scoreType === 'cp') {
    assert.equal(blackAnalysis.cp, -blackToMove.scoreValue);
  }

  let mateFen = Core.START_FEN;
  for (const san of ['f3', 'e5', 'g4', 'Qh4#']) mateFen = Core.playSan(mateFen, san).fen;
  const mate = await engine.search(mateFen, 1);
  assert.equal(mate.best, null);
  assert.equal(mate.scoreType, 'mate');
  assert.equal(mate.scoreValue, 0);
  assert.equal(Core.normalizeAnalysis(mate, 'w').winner, 'b');
});
