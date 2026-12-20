'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const Core = require('../core.js');

const contentSource = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const BEST_MOVES = new Map();
let bestFen = Core.START_FEN;
for (const san of ['e4', 'e5', 'Nf3']) {
  const played = Core.playSan(bestFen, san);
  BEST_MOVES.set(Core.positionKey(bestFen), played.move.uci);
  bestFen = played.fen;
}

function moveMarkup(sans) {
  return sans.map(san =>
    `<div class="node"><span class="san" data-san="${san}">${san}</span></div>`
  ).join('');
}

async function createHarness({ moves = ['e4', 'e5'], depth = 16, delay = 0 } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div class="vertical-move-list">${moveMarkup(moves)}</div>
    <div class="cg-wrap"></div>
  </body></html>`, {
    url: 'https://www.chess.com/play/live?game=1',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const { window } = dom;
  if (window.document.readyState !== 'complete') {
    await new Promise(resolve => window.addEventListener('load', resolve, { once: true }));
  }

  class FakeEngine {
    constructor() {
      this.depth = 12;
      this.ready = false;
      this.calls = [];
      this.pending = new Set();
      this.cancelCount = 0;
      FakeEngine.instance = this;
    }

    setDepth(depth) { this.depth = depth; }

    init(depth) {
      this.depth = depth;
      this.ready = true;
      return Promise.resolve();
    }

    evaluate(fen, options = {}) {
      const searchDepth = options.depth || this.depth;
      this.calls.push({ fen, depth: searchDepth });
      return new Promise((resolve, reject) => {
        let settled = false;
        const job = {
          cancel: () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            this.pending.delete(job);
            const error = new Error('Analysis cancelled');
            error.name = 'AbortError';
            reject(error);
          }
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          this.pending.delete(job);
          const game = Core.createGame(fen);
          const legal = game.moves({ verbose: true });
          const moves = legal.map(move => ({
            move,
            uci: `${move.from}${move.to}${move.promotion || ''}`.toLowerCase()
          }));
          const preferred = BEST_MOVES.get(Core.positionKey(fen));
          const best = moves.find(candidate => candidate.uci === preferred) || moves[0];
          resolve({
            depth: searchDepth,
            scoreType: 'cp',
            scoreValue: 0,
            wdl: [0, 1000, 0],
            best: best ? best.uci : null,
            pv: best ? [best.uci] : []
          });
        }, delay);
        this.pending.add(job);
      });
    }

    cancel() {
      this.cancelCount++;
      for (const job of [...this.pending]) job.cancel();
    }

    terminate() { this.cancel(); }
  }

  window.ChessJS = require('../vendor/chess.js');
  window.CLRCore = Core;
  window.EngineBridge = FakeEngine;
  window.chrome = {
    runtime: { lastError: null },
    storage: {
      local: {
        get(defaults, callback) { callback({ ...defaults, depth }); },
        set(values, callback) { if (callback) callback(); }
      }
    }
  };
  window.eval(contentSource);

  return { dom, window, engine: FakeEngine.instance };
}

function rows(window) {
  return [...window.document.querySelectorAll('.clr-move-row')];
}

function addMove(window, san) {
  const list = window.document.querySelector('.vertical-move-list');
  const node = window.document.createElement('div');
  node.className = 'node';
  const sanElement = window.document.createElement('span');
  sanElement.className = 'san';
  sanElement.dataset.san = san;
  sanElement.textContent = san;
  node.appendChild(sanElement);
  list.appendChild(node);
}

function addTextMoveWithIcon(window, san, iconAlt) {
  const list = window.document.querySelector('.vertical-move-list');
  const node = window.document.createElement('div');
  node.className = 'node';
  const sanElement = window.document.createElement('span');
  sanElement.className = 'san';
  sanElement.textContent = san;
  const icon = window.document.createElement('img');
  icon.alt = iconAlt;
  sanElement.appendChild(icon);
  node.appendChild(sanElement);
  list.appendChild(node);
}

async function waitFor(predicate, window, description, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const status = window.document.getElementById('clr-status');
  throw new Error(`Timed out waiting for ${description}. Status: ${status && status.textContent}`);
}

test('content script analyses appends and rebuilds cleanly after takebacks and new games', {
  timeout: 15000
}, async t => {
  const { window, engine } = await createHarness({ moves: ['e4', 'e5'], depth: 16 });
  t.after(() => window.close());

  await waitFor(() => rows(window).length === 2 &&
    window.document.getElementById('clr-status').textContent.includes('e5'), window, 'initial two moves');
  assert.deepEqual(rows(window).map(row => row.querySelector('.clr-move-san').textContent), [
    '1. e4', '1… e5'
  ]);
  assert.deepEqual(rows(window).map(row => row.querySelector('.clr-grade').textContent), [
    'BEST', 'BEST'
  ]);
  assert.equal(window.document.getElementById('clr-accuracy-white').textContent, 'White 100.0%');
  assert.equal(window.document.getElementById('clr-accuracy-black').textContent, 'Black 100.0%');
  assert.equal(window.document.getElementById('clr-eval-text').textContent, '0.00');
  assert.equal(engine.calls.length, 3, 'before/after cache should avoid duplicate searches');
  assert.equal(new Set(engine.calls.map(call => call.fen)).size, 3);
  assert.ok(engine.calls.every(call => call.depth === 16));

  addMove(window, 'Nf3');
  await waitFor(() => rows(window).length === 3, window, 'appended move');
  assert.equal(rows(window)[2].querySelector('.clr-move-san').textContent, '2. Nf3');
  assert.equal(engine.calls.length, 4);

  const moveList = window.document.querySelector('.vertical-move-list');
  moveList.lastElementChild.remove();
  await waitFor(() => rows(window).length === 2 && engine.cancelCount >= 1 &&
    window.document.getElementById('clr-status').textContent.includes('e5'), window, 'takeback replay');
  assert.deepEqual(rows(window).map(row => row.querySelector('.clr-move-san').textContent), [
    '1. e4', '1… e5'
  ]);

  moveList.replaceChildren();
  addMove(window, 'd4');
  await waitFor(() => rows(window).length === 1 &&
    rows(window)[0].querySelector('.clr-move-san').textContent.includes('d4'), window, 'new game');
  assert.equal(rows(window)[0].querySelector('.clr-grade').textContent, 'EXCELLENT');
  assert.equal(window.document.getElementById('clr-accuracy-white').textContent, 'White 100.0%');
  assert.equal(window.document.getElementById('clr-accuracy-black').textContent, 'Black —');
});

test('a delayed result from an old game cannot commit after a reset', {
  timeout: 15000
}, async t => {
  const { window, engine } = await createHarness({ moves: ['e4'], delay: 150 });
  t.after(() => window.close());

  await waitFor(() => engine.calls.length >= 2, window, 'old game after-position search');
  const moveList = window.document.querySelector('.vertical-move-list');
  moveList.replaceChildren();
  addMove(window, 'd4');
  window.document.dispatchEvent(new window.Event('visibilitychange'));

  await waitFor(() => rows(window).length === 1 &&
    rows(window)[0].querySelector('.clr-move-san').textContent.includes('d4'), window, 'replacement game');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(rows(window).length, 1);
  assert.doesNotMatch(rows(window)[0].textContent, /e4/);
  assert.match(rows(window)[0].textContent, /d4/);
  assert.ok(engine.cancelCount >= 1);
});

test('text-only knight figurines are resolved through legal SAN replay', {
  timeout: 10000
}, async t => {
  const { window } = await createHarness({ moves: ['e4', 'e5'] });
  t.after(() => window.close());
  await waitFor(() => rows(window).length === 2, window, 'initial position');

  addTextMoveWithIcon(window, 'f3', 'White knight');
  await waitFor(() => rows(window).length === 3, window, 'knight figurine move');
  assert.equal(rows(window)[2].querySelector('.clr-move-san').textContent, '2. Nf3');
  assert.equal(rows(window)[2].querySelector('.clr-grade').textContent, 'BEST');
});

test('a promotion icon cannot corrupt text-only promotion SAN', {
  timeout: 15000
}, async t => {
  const opening = ['a4', 'h6', 'a5', 'h5', 'a6', 'h4', 'axb7', 'h3'];
  const { window } = await createHarness({ moves: opening });
  t.after(() => window.close());
  await waitFor(() => rows(window).length === opening.length, window, 'pre-promotion moves');

  addTextMoveWithIcon(window, 'bxa8=Q', 'White queen');
  await waitFor(() => rows(window).length === opening.length + 1, window, 'promotion');
  assert.equal(
    rows(window).at(-1).querySelector('.clr-move-san').textContent,
    '5. bxa8=Q'
  );
  assert.doesNotMatch(window.document.getElementById('clr-status').textContent, /Review stopped/);
});
