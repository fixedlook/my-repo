(function () {
  'use strict';

  const Core = window.CLRCore;
  if (!Core || !window.EngineBridge) {
    console.error('[CLR] core.js and engine/bridge.js must load before content.js');
    return;
  }

  const CFG = { depth: 12, showBar: true, showGrades: true };
  const ENGINE = new window.EngineBridge();
  const SITE = location.hostname.includes('chess.com') ? 'chesscom' :
    location.hostname.includes('lichess.org') ? 'lichess' : null;

  const state = {
    pageKey: location.href,
    entries: [],
    moveKeys: [],
    currentFen: Core.START_FEN,
    positionCounts: new Map([[Core.positionKey(Core.START_FEN), 1]]),
    processedCount: 0,
    moves: [],
    accuracies: { white: [], black: [] },
    analysisCache: new Map(),
    lastAnalysis: null,
    generation: 0,
    busy: false,
    failed: false,
    engineReady: false,
    engineStarting: false,
    badges: [],
    badgeFrame: null
  };

  // ---------- DOM helpers ----------

  function collectRoots(root = document, out = []) {
    if (!root) return out;
    out.push(root);
    const elements = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const element of elements) {
      if (element.shadowRoot) collectRoots(element.shadowRoot, out);
    }
    return out;
  }

  function deepQueryAll(selector) {
    const seen = new Set();
    const result = [];
    for (const root of collectRoots(document)) {
      const elements = root.querySelectorAll ? root.querySelectorAll(selector) : [];
      for (const element of elements) {
        if (!seen.has(element)) {
          seen.add(element);
          result.push(element);
        }
      }
    }
    return result;
  }

  function pieceLetterFromNode(element) {
    if (!element) return '';
    const nodes = [element];
    if (element.querySelectorAll) {
      nodes.push(...element.querySelectorAll(
        'img, svg, wc-piece, use, [data-piece], [data-figurine], [class*="piece"], [class*="figurine"]'
      ));
    }

    const names = { pawn: 'P', knight: 'N', bishop: 'B', rook: 'R', queen: 'Q', king: 'K' };
    for (const node of nodes) {
      const className = typeof node.className === 'string' ? node.className :
        (node.getAttribute && node.getAttribute('class')) || '';
      const values = [
        node.getAttribute && node.getAttribute('alt'),
        node.getAttribute && node.getAttribute('aria-label'),
        node.getAttribute && node.getAttribute('data-piece'),
        node.getAttribute && node.getAttribute('data-figurine'),
        className,
        node.src,
        node.href,
        node.style && node.style.backgroundImage
      ].filter(Boolean);

      for (const value of values) {
        const text = String(value);
        const lower = text.toLowerCase();
        for (const [name, letter] of Object.entries(names)) {
          if (new RegExp(`\\b${name}\\b`, 'i').test(lower)) return letter;
        }
        const code = lower.match(/(?:^|[^a-z])([wb])([pnbrqk])(?:[^a-z]|$)/);
        if (code) return code[2].toUpperCase();
        const pieceClass = lower.match(/(?:piece|figurine)[-_]([pnbrqk])(?:[^a-z]|$)/);
        if (pieceClass) return pieceClass[1].toUpperCase();
      }
    }
    return '';
  }

  function extractSanFromNode(element) {
    const target = element.querySelector &&
      element.querySelector('.san[data-san], .san, [data-san]') || element;
    const dataSan = target.getAttribute && (
      target.getAttribute('data-san') || target.getAttribute('data-move')
    );
    let raw = String(dataSan || target.textContent || '').replace(/\s+/g, ' ').trim();
    if (!raw) return { plain: '', candidates: [] };

    raw = raw.replace(/^\s*\d+\s*\.(?:\.\.)?\s*/, '');
    const plain = Core.cleanSan(raw);
    // An explicit data-san attribute is authoritative. For text-only figurine
    // markup, try both the icon-assisted and plain interpretations; legal move
    // replay below decides which one is valid (notably for promotions).
    if (dataSan) return { plain, candidates: [plain] };

    const letter = pieceLetterFromNode(target);
    const hasFigurine = /[♔♕♖♗♘♙♚♛♜♝♞♟]/.test(raw);
    const canPrefix = letter && 'NBRQK'.includes(letter) &&
      !/^[KQRBN]/.test(raw) && !/^O-O|^0-0/.test(raw) &&
      !/=[QRBN]/i.test(raw) && !hasFigurine;
    const prefixed = canPrefix ? Core.cleanSan(letter + raw) : '';
    const candidates = [...new Set((prefixed ? [prefixed, plain] : [plain]).filter(Boolean))];
    return { plain, candidates };
  }

  function getMoveElements() {
    const groups = SITE === 'chesscom' ? [
      'vertical-move-list [data-san], vertical-move-list .san, ' +
        '.move-list [data-san], .move-list .san, .node [data-san], .node .san, .node.san',
      'vertical-move-list .move:not(.move-number), .move-list .move:not(.move-number), ' +
        '.node:not(.move-number), .move:not(.move-number)'
    ] : SITE === 'lichess' ? [
      '.moves [data-san], .moves .san, .move__san, kwdb [data-san], kwdb .san',
      'kwdb'
    ] : [];

    for (const selector of groups) {
      const seen = new Set();
      const entries = [];
      for (const element of deepQueryAll(selector)) {
        const target = element.querySelector &&
          element.querySelector('.san[data-san], .san, [data-san]') || element;
        if (seen.has(target)) continue;
        if (target.closest('.clr-root, .variation, .variations, [data-clr-ignore]')) continue;

        const extracted = extractSanFromNode(target);
        const candidates = extracted.candidates.filter(candidate => Core.isSanLike(candidate));
        if (!candidates.length) continue;
        seen.add(target);
        entries.push({
          el: target,
          raw: candidates[0],
          alternatives: candidates.slice(1),
          key: extracted.plain
        });
      }
      if (entries.length) return entries;
    }
    return [];
  }

  function getBoardElement() {
    let best = null;
    let bestArea = 0;
    for (const board of deepQueryAll('wc-chess-board, chess-board, .cg-wrap, .board')) {
      const rect = board.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (rect.width >= 100 && rect.height >= 100 && area > bestArea) {
        best = board;
        bestArea = area;
      }
    }
    return best;
  }

  function boardIsFlipped(board) {
    let element = board;
    for (let depth = 0; element && depth < 3; depth++, element = element.parentElement) {
      const classes = typeof element.className === 'string' ? element.className : '';
      if (/\b(flipped|orientation-black)\b/.test(classes)) return true;
      if (element.getAttribute) {
        if (element.getAttribute('data-flipped') === 'true') return true;
        if (element.getAttribute('data-orientation') === 'black') return true;
        if (element.getAttribute('flip') === 'true') return true;
      }
    }
    return false;
  }

  // ---------- Rendering ----------

  const GRADE_COLORS = {
    best: '#81b64c', excellent: '#96bc4b', good: '#95b776',
    inaccuracy: '#f7c631', mistake: '#e58f2a', blunder: '#ca3431',
    miss: '#ff7769'
  };

  const GRADE_BADGES = {
    best: { symbol: '★', background: '#81b64c' },
    excellent: { symbol: '✓', background: '#96bc4b' },
    good: { symbol: '✓', background: '#95b776' },
    inaccuracy: { symbol: '?!', background: '#f7c631' },
    mistake: { symbol: '?', background: '#e58f2a' },
    blunder: { symbol: '??', background: '#ca3431' },
    miss: { symbol: '✕', background: '#ff7769' }
  };

  function setStatus(message, isError = false) {
    const status = document.getElementById('clr-status');
    if (!status) return;
    status.textContent = message;
    status.dataset.error = isError ? 'true' : 'false';
  }

  function renderEvalBar(analysis) {
    const wrap = document.getElementById('clr-eval-bar-wrap');
    const fill = document.getElementById('clr-eval-fill');
    const text = document.getElementById('clr-eval-text');
    const bar = document.getElementById('clr-eval-bar');
    if (!wrap || !fill || !text || !bar) return;

    wrap.hidden = !CFG.showBar;
    const percent = Core.evaluationBarPercent(analysis);
    fill.style.width = `${percent}%`;
    text.textContent = Core.formatEvaluation(analysis);
    const expected = analysis ? (analysis.whiteExpectedPoints * 100).toFixed(1) : '—';
    const depth = analysis && analysis.depth !== null ? ` · depth ${analysis.depth}` : '';
    bar.title = `White expected score: ${expected}%${depth}`;
    bar.setAttribute('aria-label', bar.title);
  }

  function renderMoveList() {
    const list = document.getElementById('clr-move-list');
    if (!list) return;
    const fragment = document.createDocumentFragment();

    for (const move of state.moves) {
      const row = document.createElement('div');
      row.className = 'clr-move-row';

      const san = document.createElement('span');
      san.className = 'clr-move-san';
      san.textContent = `${move.number}${move.color === 'w' ? '.' : '…'} ${move.san}`;
      san.title = move.bestMove ? `Engine best: ${move.bestMove}` : 'No engine best move';

      const grade = document.createElement('span');
      grade.className = `clr-grade clr-grade-${move.grade}`;
      grade.textContent = move.grade.toUpperCase();
      grade.style.color = GRADE_COLORS[move.grade] || '#aaa';
      grade.hidden = !CFG.showGrades;
      grade.title = `${(move.epLoss * 100).toFixed(1)} expected-score percentage points lost`;

      row.append(san, grade);
      fragment.appendChild(row);
    }

    list.replaceChildren(fragment);
    list.scrollTop = list.scrollHeight;
  }

  function renderAccuracy() {
    const white = document.getElementById('clr-accuracy-white');
    const black = document.getElementById('clr-accuracy-black');
    if (!white || !black) return;
    const whiteAccuracy = Core.computeAccuracy(state.accuracies.white);
    const blackAccuracy = Core.computeAccuracy(state.accuracies.black);
    white.textContent = `White ${whiteAccuracy === null ? '—' : `${whiteAccuracy.toFixed(1)}%`}`;
    black.textContent = `Black ${blackAccuracy === null ? '—' : `${blackAccuracy.toFixed(1)}%`}`;
  }

  function renderAll() {
    renderEvalBar(state.lastAnalysis);
    renderMoveList();
    renderAccuracy();
  }

  function clearBadges() {
    for (const badge of state.badges) badge.remove();
    state.badges = [];
    if (state.badgeFrame !== null) cancelAnimationFrame(state.badgeFrame);
    state.badgeFrame = null;
  }

  function positionBadge(badge) {
    const board = getBoardElement();
    if (!board) {
      badge.hidden = true;
      return;
    }
    const rect = board.getBoundingClientRect();
    const square = badge.dataset.sq;
    if (!square || rect.width < 100 || rect.height < 100) {
      badge.hidden = true;
      return;
    }

    let file = square.charCodeAt(0) - 97;
    let rank = 8 - Number(square[1]);
    if (boardIsFlipped(board)) {
      file = 7 - file;
      rank = 7 - rank;
    }

    const squareWidth = rect.width / 8;
    const squareHeight = rect.height / 8;
    const size = Math.max(18, Math.min(squareWidth, squareHeight) * 0.34);
    badge.hidden = false;
    badge.style.left = `${rect.left + file * squareWidth + squareWidth * 0.04}px`;
    badge.style.top = `${rect.top + rank * squareHeight + squareHeight * 0.04}px`;
    badge.style.width = `${size}px`;
    badge.style.height = `${size}px`;
    badge.style.fontSize = `${Math.max(10, size * 0.55)}px`;
    badge.style.lineHeight = `${size}px`;
    badge.style.borderRadius = `${size / 2}px`;
  }

  function scheduleBadgePosition() {
    if (state.badgeFrame !== null || !state.badges.length) return;
    state.badgeFrame = requestAnimationFrame(() => {
      state.badgeFrame = null;
      for (const badge of state.badges) positionBadge(badge);
    });
  }

  function placeGradeBadge(square, grade) {
    clearBadges();
    if (!CFG.showGrades || !square) return;
    const info = GRADE_BADGES[grade];
    const board = getBoardElement();
    if (!info || !board) return;

    const badge = document.createElement('div');
    badge.className = 'clr-badge';
    badge.dataset.sq = square;
    badge.textContent = info.symbol;
    badge.title = grade;
    Object.assign(badge.style, {
      position: 'fixed',
      boxSizing: 'border-box',
      padding: '0',
      background: info.background,
      color: '#fff',
      fontWeight: '900',
      textAlign: 'center',
      pointerEvents: 'none',
      zIndex: '99998',
      boxShadow: '0 2px 6px rgba(0,0,0,0.6)',
      border: '2px solid rgba(255,255,255,0.85)'
    });
    document.body.appendChild(badge);
    state.badges.push(badge);
    positionBadge(badge);
  }

  function mountOverlay() {
    if (document.getElementById('clr-root')) return;
    const root = document.createElement('div');
    root.id = 'clr-root';
    root.innerHTML = `
      <div id="clr-panel">
        <div id="clr-eval-bar-wrap">
          <div id="clr-eval-bar" role="img" aria-label="Position evaluation">
            <div id="clr-eval-fill"></div>
          </div>
          <span id="clr-eval-text">—</span>
        </div>
        <div id="clr-accuracy">
          <span id="clr-accuracy-white">White —</span>
          <span id="clr-accuracy-black">Black —</span>
        </div>
        <div id="clr-move-list" aria-label="Analysed moves"></div>
        <div id="clr-status" role="status" aria-live="polite">waiting for moves…</div>
        <button id="clr-retry" type="button" hidden>Retry review</button>
      </div>`;
    document.body.appendChild(root);
    document.getElementById('clr-retry').addEventListener('click', () => {
      state.failed = false;
      state.analysisCache.clear();
      startEngine();
    });
  }

  // ---------- Analysis session ----------

  function analyzePosition(fen, threefold = false) {
    const terminal = Core.terminalAnalysis(fen, { threefold });
    if (terminal) return Promise.resolve(terminal);

    const depth = CFG.depth;
    const key = `${depth}|${fen}`;
    if (state.analysisCache.has(key)) return state.analysisCache.get(key);

    const promise = ENGINE.evaluate(fen, { depth }).then(result =>
      Core.normalizeAnalysis(result, fen.split(' ')[1])
    );
    state.analysisCache.set(key, promise);
    promise.catch(() => {
      if (state.analysisCache.get(key) === promise) state.analysisCache.delete(key);
    });

    if (state.analysisCache.size > 160) {
      const oldest = state.analysisCache.keys().next().value;
      if (oldest !== key) state.analysisCache.delete(oldest);
    }
    return promise;
  }

  function isCurrentRun(generation, index, fen) {
    return generation === state.generation && !state.failed &&
      state.processedCount === index && state.currentFen === fen;
  }

  function playEntry(fen, entry) {
    let lastError = null;
    for (const san of [entry.raw, ...(entry.alternatives || [])]) {
      try {
        return Core.playSan(fen, san);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error(`Unrecognized move: ${entry.raw}`);
  }

  async function gradeMove(entry, index, generation) {
    const fenBefore = state.currentFen;
    const mover = fenBefore.split(' ')[1];
    const played = playEntry(fenBefore, entry);
    const beforeKey = Core.positionKey(fenBefore);
    const beforeThreefold = (state.positionCounts.get(beforeKey) || 0) >= 3;

    const before = await analyzePosition(fenBefore, beforeThreefold);
    if (!isCurrentRun(generation, index, fenBefore)) return false;

    const afterKey = Core.positionKey(played.fen);
    const afterThreefold = (state.positionCounts.get(afterKey) || 0) + 1 >= 3;
    const after = await analyzePosition(played.fen, afterThreefold);
    if (!isCurrentRun(generation, index, fenBefore)) return false;

    const review = Core.classifyMove({
      before,
      after,
      mover,
      playedUci: played.move.uci
    });
    const fields = fenBefore.split(' ');
    const number = Number(fields[5]) || Math.floor(index / 2) + 1;
    const color = mover === 'w' ? 'white' : 'black';

    state.moves.push({
      number,
      color: mover,
      san: played.move.san,
      grade: review.grade,
      epLoss: review.loss,
      bestMove: review.bestMove,
      cp: after.cp,
      depth: after.depth,
      fen: played.fen
    });
    state.accuracies[color].push(review.loss);
    state.positionCounts.set(afterKey, (state.positionCounts.get(afterKey) || 0) + 1);
    state.currentFen = played.fen;
    state.processedCount = index + 1;
    state.lastAnalysis = after;

    renderAll();
    placeGradeBadge(played.move.to, review.grade);
    setStatus(`${played.move.san} → ${review.grade} · ${(review.loss * 100).toFixed(1)} pp lost`);
    return true;
  }

  function entryKey(entry) {
    // Check/mate suffixes and annotation glyphs can arrive after the move itself.
    return Core.cleanSan(entry.key || entry.raw).replace(/[+#]$/, '');
  }

  function sameKeys(a, b) {
    return a.length === b.length && a.every((value, index) => value === b[index]);
  }

  function resetSession(pageKey, entries, keys) {
    state.generation++;
    ENGINE.cancel();
    clearBadges();

    state.pageKey = pageKey;
    state.entries = entries;
    state.moveKeys = keys;
    state.currentFen = Core.START_FEN;
    state.positionCounts = new Map([[Core.positionKey(Core.START_FEN), 1]]);
    state.processedCount = 0;
    state.moves = [];
    state.accuracies = { white: [], black: [] };
    state.analysisCache.clear();
    state.lastAnalysis = null;
    state.busy = false;
    state.failed = false;

    renderAll();
    setStatus(entries.length ? 'waiting for analysis…' : 'waiting for moves…');
  }

  function syncMoveList() {
    const entries = getMoveElements();
    const keys = entries.map(entryKey);
    const pageKey = location.href;
    const unchanged = pageKey === state.pageKey && sameKeys(keys, state.moveKeys);
    const appended = pageKey === state.pageKey && keys.length >= state.moveKeys.length &&
      state.moveKeys.every((value, index) => value === keys[index]);

    state.entries = entries;
    if (unchanged) return;
    if (appended) {
      state.moveKeys = keys;
      return;
    }
    resetSession(pageKey, entries, keys);
  }

  async function runQueue(entries, generation) {
    try {
      while (state.processedCount < entries.length) {
        if (generation !== state.generation) return;
        const index = state.processedCount;
        setStatus(`Analyzing ${index + 1}/${entries.length} · depth ${CFG.depth}…`);
        const committed = await gradeMove(entries[index], index, generation);
        if (!committed) return;
      }
    } catch (error) {
      if (generation !== state.generation || error.name === 'AbortError') return;
      state.failed = true;
      console.warn('[CLR] review stopped', error);
      setStatus(`Review stopped: ${error.message}`, true);
      document.getElementById('clr-retry').hidden = false;
    } finally {
      if (generation === state.generation) state.busy = false;
    }
  }

  function tick() {
    if (!SITE || !state.engineReady) return;
    syncMoveList();
    if (state.busy || state.failed || state.processedCount >= state.entries.length) return;

    const entries = state.entries.slice();
    const generation = state.generation;
    state.busy = true;
    runQueue(entries, generation);
  }

  // ---------- Startup ----------

  function loadSettings() {
    return new Promise((resolve, reject) => {
      chrome.storage.local.get({ depth: 12, showBar: true, showGrades: true }, config => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(config);
      });
    });
  }

  function applySettings(config) {
    CFG.depth = Math.max(8, Math.min(22, Core.normalizeDepth(config.depth, 12)));
    CFG.showBar = config.showBar !== false;
    CFG.showGrades = config.showGrades !== false;
    ENGINE.setDepth(CFG.depth);
    if (!CFG.showGrades) clearBadges();
    renderAll();
  }

  async function startEngine() {
    if (state.engineStarting) return;
    if (state.engineReady) {
      state.failed = false;
      tick();
      return;
    }
    state.engineStarting = true;
    const retry = document.getElementById('clr-retry');
    if (retry) retry.hidden = true;
    setStatus('Loading local Stockfish…');

    try {
      applySettings(await loadSettings());
      await ENGINE.init(CFG.depth);
      const threefold = (state.positionCounts.get(Core.positionKey(state.currentFen)) || 0) >= 3;
      const analysis = await analyzePosition(state.currentFen, threefold);
      state.lastAnalysis = analysis;
      state.engineReady = true;
      renderEvalBar(analysis);
      setStatus(state.entries.length ? 'Engine ready · analyzing…' : 'Engine ready · waiting for moves…');
      tick();
    } catch (error) {
      state.engineReady = false;
      console.warn('[CLR] engine initialization failed', error);
      setStatus(`Engine error: ${error.message}`, true);
      if (retry) retry.hidden = false;
    } finally {
      state.engineStarting = false;
    }
  }

  function boot() {
    if (!SITE) return;
    mountOverlay();
    renderAll();
    window.addEventListener('scroll', scheduleBadgePosition, true);
    window.addEventListener('resize', scheduleBadgePosition);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) tick();
    });
    window.addEventListener('pagehide', event => {
      if (!event.persisted) {
        state.generation++;
        ENGINE.terminate();
      }
    });

    setInterval(tick, 500);
    startEngine();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
