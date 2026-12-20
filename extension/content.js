(() => {
  'use strict';

  const EXTENSION_ID = 'quietsquare-review';
  if (document.getElementById(EXTENSION_ID)) return;

  const path = location.pathname.toLowerCase();
  const isReview = /\/analysis(?:\/|$)|\/game-review(?:\/|$)|\/review(?:\/|$)/.test(path);
  const isBotPractice = /^\/play\/computer(?:\/|$)/.test(path);
  const isLiveGame = /^\/game\/(?:live|daily)(?:\/|$)/.test(path);
  if ((!isReview && !isBotPractice) || isLiveGame) return;

  const PIECE_VALUE = { p: 1, n: 3, b: 3.25, r: 5, q: 9, k: 0 };
  const positionCache = new Map();
  const moveAccuracy = new Map();
  let engine = null;
  let engineReady = false;
  let activeBoard = null;
  let activeBoardRoot = null;
  let previous = null;
  let turnOverride = null;
  let turn = readTurnHint() || 'w';
  let currentEvaluation = null;
  let currentGrade = null;
  let lastMove = null;
  let observationTimer = null;
  let boardObserver = null;
  let observedBoardRoot = null;
  let requestVersion = 0;
  let engineQueue = Promise.resolve();

  const panel = document.createElement('aside');
  panel.id = EXTENSION_ID;
  panel.innerHTML = `
    <header class="qs-header">
      <div><span class="qs-mark">Q</span><span class="qs-brand">quietsquare</span><span class="qs-tag">${isBotPractice ? 'bot practice' : 'review'}</span></div>
      <button class="qs-minimize" type="button" aria-label="Minimize analysis">−</button>
    </header>
    <div class="qs-body">
      <div class="qs-status"><span class="qs-dot"></span><span class="qs-status-text">finding the review board…</span></div>
      <div class="qs-current">
        <span class="qs-current-label">last move</span>
        <span class="qs-grade qs-grade-empty">—</span>
      </div>
      <div class="qs-metrics">
        <div class="qs-metric"><span>evaluation</span><strong class="qs-eval">—</strong></div>
        <div class="qs-metric"><span>accuracy</span><strong class="qs-accuracy">—</strong></div>
      </div>
      <div class="qs-best-row"><span>engine top move</span><strong class="qs-best">—</strong></div>
      <div class="qs-turn-row"><span>turn to move</span><button class="qs-turn" type="button">white</button></div>
      <p class="qs-footnote">local Stockfish analysis · grades are estimates</p>
    </div>`;
  document.documentElement.appendChild(panel);

  const statusNode = panel.querySelector('.qs-status-text');
  const dotNode = panel.querySelector('.qs-dot');
  const gradeNode = panel.querySelector('.qs-grade');
  const evalNode = panel.querySelector('.qs-eval');
  const accuracyNode = panel.querySelector('.qs-accuracy');
  const bestNode = panel.querySelector('.qs-best');
  const turnNode = panel.querySelector('.qs-turn');

  panel.querySelector('.qs-minimize').addEventListener('click', () => {
    panel.classList.toggle('qs-collapsed');
    panel.querySelector('.qs-minimize').textContent = panel.classList.contains('qs-collapsed') ? '+' : '−';
  });
  turnNode.addEventListener('click', () => {
    turnOverride = turnOverride || turn;
    turnOverride = turnOverride === 'w' ? 'b' : 'w';
    turn = turnOverride;
    turnNode.textContent = turn === 'w' ? 'white' : 'black';
    currentGrade = null;
    lastMove = null;
    gradeNode.className = 'qs-grade qs-grade-empty';
    gradeNode.textContent = '—';
    accuracyNode.textContent = '—';
    activeBoardRoot?.querySelectorAll('.qs-piece-badge').forEach(node => node.remove());
    previous = null;
    positionCache.clear();
    observeBoard();
  });

  function setStatus(text, state = 'ready') {
    statusNode.textContent = text;
    dotNode.dataset.state = state;
  }

  function readTurnHint() {
    const board = document.querySelector('wc-chess-board, chess-board');
    const roots = [board, board && board.shadowRoot, document].filter(Boolean);
    for (const root of roots) {
      const candidates = [root, ...Array.from(root.querySelectorAll ? root.querySelectorAll('[data-turn], [data-whose-turn], [turn]') : [])];
      for (const el of candidates) {
        const value = [el.getAttribute?.('data-turn'), el.getAttribute?.('data-whose-turn'), el.getAttribute?.('turn'), el.getAttribute?.('aria-label')]
          .filter(Boolean).join(' ').toLowerCase();
        if (/\bblack\b|\b b \b/.test(value)) return 'b';
        if (/\bwhite\b|\b w \b/.test(value)) return 'w';
      }
    }
    return null;
  }

  function findBoard() {
    const candidates = Array.from(document.querySelectorAll('wc-chess-board, chess-board, .board'));
    for (const candidate of candidates) {
      const root = candidate.shadowRoot || candidate;
      if (root.querySelector?.('.piece, [class*="square-"]')) return { host: candidate, root };
    }
    return null;
  }

  function normalizePiece(className) {
    const match = String(className).match(/(?:^|\s)(w|b)([kqrbnp])(?:\s|$)/i);
    if (!match) return null;
    return match[1].toLowerCase() + match[2].toLowerCase();
  }

  function readPosition() {
    const found = findBoard();
    if (!found) return null;
    const { host, root } = found;
    const pieces = {};
    const pieceElements = Array.from(root.querySelectorAll('.piece, [class*="square-"]'))
      .filter(el => normalizePiece(el.className?.baseVal || el.className));
    if (pieceElements.length < 2) return null;

    const blackOrientation = `${host.className?.baseVal || host.className || ''} ${host.getAttribute('orientation') || ''}`.toLowerCase().includes('black');
    for (const el of pieceElements) {
      const classes = typeof el.className === 'string' ? el.className : el.className?.baseVal || '';
      const square = classes.match(/square-(\d)(\d)/);
      const piece = normalizePiece(classes);
      if (!square || !piece) continue;
      let file = Number(square[1]);
      let rank = Number(square[2]);
      if (blackOrientation) { file = 9 - file; rank = 9 - rank; }
      if (file < 1 || file > 8 || rank < 1 || rank > 8) continue;
      pieces[String.fromCharCode(96 + file) + rank] = piece;
    }
    if (Object.keys(pieces).length < 2) return null;

    const hint = readTurnHint();
    if (!previous && hint && !turnOverride) turn = hint;
    const fen = boardToFen(pieces, turn);
    return { host, root, pieces, fen };
  }

  function boardToFen(pieces, side) {
    const rows = [];
    for (let rank = 8; rank >= 1; rank--) {
      let row = '';
      let empty = 0;
      for (let file = 1; file <= 8; file++) {
        const square = String.fromCharCode(96 + file) + rank;
        const piece = pieces[square];
        if (!piece) empty++;
        else {
          if (empty) { row += empty; empty = 0; }
          const letter = piece[1];
          row += piece[0] === 'w' ? letter.toUpperCase() : letter;
        }
      }
      if (empty) row += empty;
      rows.push(row);
    }
    return `${rows.join('/')} ${side} - - 0 1`;
  }

  function inferMove(before, after) {
    const oldBoard = before.pieces;
    const newBoard = after.pieces;
    const sources = Object.keys(oldBoard).filter(sq => oldBoard[sq] && oldBoard[sq][0] === before.fen.split(' ')[1] && oldBoard[sq] !== newBoard[sq]);
    const targets = Object.keys(newBoard).filter(sq => newBoard[sq] && newBoard[sq][0] === before.fen.split(' ')[1] && oldBoard[sq] !== newBoard[sq]);
    if (!sources.length || !targets.length) return null;

    // Castling changes both king and rook; pair the king first, then use the king's standard two-file move.
    const kingSource = sources.find(sq => oldBoard[sq][1] === 'k');
    if (kingSource) {
      const kingTarget = targets.find(sq => newBoard[sq][1] === 'k');
      if (kingTarget && Math.abs(kingTarget.charCodeAt(0) - kingSource.charCodeAt(0)) === 2) {
        return { from: kingSource, to: kingTarget, piece: 'k', captured: null, promotion: null };
      }
    }
    let from = sources.find(sq => targets.some(to => oldBoard[sq][0] === newBoard[to][0] && (oldBoard[sq][1] === newBoard[to][1] || oldBoard[sq][1] === 'p')));
    if (!from) from = sources[0];
    const piece = oldBoard[from];
    let to = targets.find(sq => newBoard[sq][0] === piece[0] && (newBoard[sq][1] === piece[1] || piece[1] === 'p'));
    if (!to) to = targets[0];
    const newPiece = newBoard[to];
    return {
      from, to, piece: piece[1],
      captured: oldBoard[to] && oldBoard[to][0] !== piece[0] ? oldBoard[to][1] : null,
      promotion: newPiece && newPiece[1] !== piece[1] ? newPiece[1] : null
    };
  }

  function formatMove(move) {
    if (!move) return '—';
    return `${move.from} → ${move.to}${move.promotion ? `=${move.promotion.toUpperCase()}` : ''}`;
  }

  function formatUci(uci) {
    if (!uci || uci === '(none)') return '—';
    return `${uci.slice(0, 2)} → ${uci.slice(2, 4)}${uci.length > 4 ? `=${uci[4].toUpperCase()}` : ''}`;
  }

  function ensureEngine() {
    if (engine) return Promise.resolve();
    setStatus('starting local engine…', 'working');
    engine = new Worker(chrome.runtime.getURL('vendor/stockfish.js'));
    engine.addEventListener('error', () => {
      setStatus('engine failed to start', 'error');
      engine?.terminate();
      engine = null;
      engineReady = false;
    });
    engine.addEventListener('message', event => {
      const line = String(event.data || '');
      if (line === 'uciok') engine.postMessage('isready');
      if (line === 'readyok') engineReady = true;
    });
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = () => {
        if (engineReady) {
          engine.postMessage('setoption name Threads value 1');
          engine.postMessage('setoption name Hash value 48');
          resolve();
        } else if (Date.now() - started > 25000) reject(new Error('Stockfish startup timed out'));
        else setTimeout(poll, 100);
      };
      engine.postMessage('uci');
      poll();
    });
  }

  function analyzeFen(fen) {
    if (positionCache.has(fen)) return Promise.resolve(positionCache.get(fen));
    engineQueue = engineQueue.catch(() => undefined).then(async () => {
      await ensureEngine();
      return new Promise((resolve, reject) => {
        let lines = [];
        let timeout;
        const handler = event => {
          const line = String(event.data || '');
          if (line.startsWith('info ')) lines.push(line);
          if (line.startsWith('bestmove ')) {
            clearTimeout(timeout);
            engine.removeEventListener('message', handler);
            const result = parseEngineResult(lines, line);
            positionCache.set(fen, result);
            resolve(result);
          }
        };
        engine.addEventListener('message', handler);
        timeout = setTimeout(() => {
          engine.removeEventListener('message', handler);
          reject(new Error('Analysis timed out'));
        }, 30000);
        engine.postMessage(`position fen ${fen}`);
        engine.postMessage('go depth 10');
      });
    });
    return engineQueue;
  }

  function parseEngineResult(lines, bestMoveLine) {
    let bestInfo = null;
    for (const line of lines) {
      if (!line.includes(' score ')) continue;
      const depth = Number((line.match(/\bdepth (\d+)/) || [])[1] || 0);
      if (!bestInfo || depth >= bestInfo.depth) bestInfo = { line, depth };
    }
    let cp = 0;
    let mate = null;
    if (bestInfo) {
      const score = bestInfo.line.match(/\bscore (cp|mate) (-?\d+)/);
      if (score) {
        if (score[1] === 'mate') mate = Number(score[2]);
        else cp = Number(score[2]);
      }
    }
    const uci = bestMoveLine.split(/\s+/)[1] || null;
    return { cp, mate, uci, depth: bestInfo?.depth || 0 };
  }

  function asCentipawns(result) {
    if (!result) return 0;
    if (result.mate !== null) return Math.sign(result.mate || 1) * (10000 - Math.min(999, Math.abs(result.mate)));
    return result.cp;
  }

  function moveLoss(before, after, mover) {
    const bestForMover = asCentipawns(before);
    const resultingForMover = -asCentipawns(after);
    return Math.max(0, bestForMover - resultingForMover);
  }

  function gradeMove(loss, move, bestMove, materialDrop, moverEval, opponentCanTake) {
    const uciMove = move ? `${move.from}${move.to}${move.promotion || ''}` : '';
    const best = bestMove && uciMove === bestMove.slice(0, 5);
    const offeredSoundSacrifice = move && PIECE_VALUE[move.piece] >= 3 && opponentCanTake && moverEval >= 100;
    if (best && (materialDrop >= 2.5 || offeredSoundSacrifice) && moverEval >= 100) return { label: 'brilliant', icon: '✦', tone: 'brilliant' };
    if (loss <= 10) return { label: 'best', icon: '★', tone: 'best' };
    if (loss <= 30) return { label: 'excellent', icon: '✓', tone: 'excellent' };
    if (loss <= 70) return { label: 'good', icon: '✓', tone: 'good' };
    if (loss <= 140) return { label: 'inaccuracy', icon: '?!', tone: 'inaccuracy' };
    if (loss <= 300) return { label: 'mistake', icon: '?', tone: 'mistake' };
    return { label: 'blunder', icon: '??', tone: 'blunder' };
  }

  function materialBalance(pieces, side) {
    return Object.values(pieces).reduce((sum, piece) => sum + (piece[0] === side ? PIECE_VALUE[piece[1]] : 0), 0);
  }

  function addAccuracy(move, mover, loss, positionFen) {
    const key = `${mover}:${positionFen}`;
    moveAccuracy.set(key, Math.round(100 * Math.exp(-Math.max(0, loss) / 230)));
    const scores = Array.from(moveAccuracy.entries()).filter(([id]) => id.startsWith(`${mover}:`)).map(([, value]) => value);
    return scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  }

  function scoreText(result, side) {
    if (result.mate !== null) {
      const whiteMate = side === 'w' ? result.mate : -result.mate;
      return whiteMate > 0 ? `M${whiteMate}` : `−M${Math.abs(whiteMate)}`;
    }
    const whiteCp = side === 'w' ? result.cp : -result.cp;
    return `${whiteCp >= 0 ? '+' : '−'}${(Math.abs(whiteCp) / 100).toFixed(1)}`;
  }

  function renderEvaluation(result, side) {
    currentEvaluation = result;
    evalNode.textContent = scoreText(result, side);
    if (!activeBoard) return;
    const root = activeBoardRoot || activeBoard;
    let bar = root.querySelector('.qs-evalbar');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'qs-evalbar';
      bar.innerHTML = '<div class="qs-evalbar-black"></div><div class="qs-evalbar-white"></div><span class="qs-evalbar-label"></span>';
      bar.style.cssText = 'position:absolute;z-index:2147483000;top:0;bottom:0;left:-19px;width:13px;overflow:hidden;border:1px solid rgba(30,33,30,.7);border-radius:3px;background:#30332f;pointer-events:none';
      const black = bar.querySelector('.qs-evalbar-black');
      black.style.cssText = 'position:absolute;inset:0 0 auto;height:50%;background:#343833';
      const white = bar.querySelector('.qs-evalbar-white');
      white.style.cssText = 'position:absolute;bottom:0;left:0;width:100%;height:50%;background:#f1f0e7;transition:height .35s ease';
      const label = bar.querySelector('.qs-evalbar-label');
      label.style.cssText = 'position:absolute;top:50%;left:50%;color:#141714;font:700 7px/1 ui-sans-serif,system-ui,sans-serif;transform:translate(-50%,-50%) rotate(-90deg);text-shadow:0 0 2px white';
      root.appendChild(bar);
    }
    const whiteCp = result.mate !== null ? Math.sign(side === 'w' ? result.mate : -result.mate) * 1200 : (side === 'w' ? result.cp : -result.cp);
    const whiteShare = 1 / (1 + Math.exp(-whiteCp / 350));
    bar.querySelector('.qs-evalbar-white').style.height = `${Math.max(3, Math.min(97, whiteShare * 100))}%`;
    bar.querySelector('.qs-evalbar-label').textContent = scoreText(result, side);
  }

  function placeMoveBadge(move, grade) {
    if (!activeBoard || !move) return;
    const root = activeBoardRoot || activeBoard;
    const piece = Array.from(root.querySelectorAll('.piece, [class*="square-"]'))
      .find(el => normalizePiece(el.className?.baseVal || el.className) && (el.className?.baseVal || el.className || '').includes(`square-${squareIndex(move.to, activeBoard)}`));
    if (!piece) return;
    if (piece.querySelector('.qs-piece-badge')) return;
    root.querySelectorAll('.qs-piece-badge').forEach(node => node.remove());
    const badge = document.createElement('span');
    badge.className = `qs-piece-badge qs-tone-${grade.tone}`;
    badge.textContent = grade.icon;
    badge.title = grade.label;
    const colors = {
      brilliant: ['#123142', '#9be1ff'], best: ['#15351b', '#a2e6ad'],
      excellent: ['#173719', '#b9eaa8'], good: ['#263719', '#d3e7a3'],
      inaccuracy: ['#493e16', '#f3dc88'], mistake: ['#4e2a12', '#f0b17a'],
      blunder: ['#541e1c', '#ee9993']
    }[grade.tone] || ['#172018', '#ddd'];
    badge.style.cssText = `position:absolute;z-index:2147483001;top:-7px;right:-7px;min-width:17px;height:17px;padding:0 3px;display:grid;place-items:center;border:1px solid rgba(255,255,255,.8);border-radius:50%;box-shadow:0 1px 4px rgba(0,0,0,.45);font:800 10px/1 ui-sans-serif,system-ui,sans-serif;text-align:center;pointer-events:none;color:${colors[0]};background:${colors[1]}`;
    piece.appendChild(badge);
  }

  function squareIndex(square, board) {
    let file = square.charCodeAt(0) - 96;
    let rank = Number(square[1]);
    const black = `${board.className?.baseVal || board.className || ''} ${board.getAttribute('orientation') || ''}`.toLowerCase().includes('black');
    if (black) { file = 9 - file; rank = 9 - rank; }
    return `${file}${rank}`;
  }

  function renderGrade(grade, move, accuracy, loss) {
    currentGrade = grade;
    lastMove = move;
    gradeNode.className = `qs-grade qs-tone-${grade.tone}`;
    gradeNode.textContent = `${grade.icon} ${grade.label}`;
    bestNode.textContent = formatMove(move);
    accuracyNode.textContent = accuracy === null ? '—' : `${accuracy}%`;
    if (move) placeMoveBadge(move, grade);
    setStatus(`move loss ${Math.round(loss)} cp · depth 10`, 'ready');
  }

  async function processPosition(snapshot) {
    const token = ++requestVersion;
    activeBoard = snapshot.host;
    activeBoardRoot = snapshot.root;
    const before = previous;
    const move = before ? inferMove(before, snapshot) : null;
    if (before && move) {
      const mover = before.pieces[move.from]?.[0] || before.fen.split(' ')[1];
      const nextTurn = mover === 'w' ? 'b' : 'w';
      turn = nextTurn;
      turnNode.textContent = turn === 'w' ? 'white' : 'black';
      snapshot.fen = boardToFen(snapshot.pieces, turn);
      previous = { ...snapshot };
    } else {
      previous = { ...snapshot };
    }

    setStatus('analyzing position…', 'working');
    try {
      if (before && move) {
        const beforeFen = boardToFen(before.pieces, moverToFenSide(before, move));
        const afterFen = boardToFen(snapshot.pieces, turn);
        const [beforeEval, afterEval] = await Promise.all([analyzeFen(beforeFen), analyzeFen(afterFen)]);
        if (token !== requestVersion) return;
        const mover = before.pieces[move.from][0];
        const loss = moveLoss(beforeEval, afterEval, mover);
        const materialDrop = materialBalance(before.pieces, mover) - materialBalance(snapshot.pieces, mover);
        const moverEval = -asCentipawns(afterEval);
        const opponentCanTake = afterEval.uci && afterEval.uci.slice(2, 4) === move.to;
        const grade = gradeMove(loss, move, beforeEval.uci, materialDrop, moverEval, opponentCanTake);
        const accuracy = addAccuracy(move, mover, loss, before.fen);
        renderGrade(grade, move, accuracy, loss);
        bestNode.textContent = formatUci(afterEval.uci);
        renderEvaluation(afterEval, turn);
      } else {
        const evaluation = await analyzeFen(snapshot.fen);
        if (token !== requestVersion) return;
        renderEvaluation(evaluation, turn);
        setStatus('review position analyzed', 'ready');
      }
    } catch (error) {
      if (token === requestVersion) setStatus(`analysis error: ${error.message}`, 'error');
    }
  }

  function moverToFenSide(before, move) {
    return before.pieces[move.from]?.[0] || before.fen.split(' ')[1];
  }

  function queueObserve() {
    clearTimeout(observationTimer);
    observationTimer = setTimeout(observeBoard, 180);
  }

  function observeBoard() {
    const snapshot = readPosition();
    if (!snapshot) {
      setStatus('finding the review board…', 'working');
      return;
    }
    if (snapshot.root !== snapshot.host && snapshot.root !== observedBoardRoot) {
      boardObserver?.disconnect();
      observedBoardRoot = snapshot.root;
      boardObserver = new MutationObserver(queueObserve);
      boardObserver.observe(observedBoardRoot, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }
    if (previous && snapshot.fen.split(' ')[0] === previous.fen.split(' ')[0]) {
      const boardChanged = activeBoard !== snapshot.host || activeBoardRoot !== snapshot.root;
      activeBoard = snapshot.host;
      activeBoardRoot = snapshot.root;
      if (currentEvaluation && (boardChanged || !activeBoardRoot.querySelector('.qs-evalbar'))) renderEvaluation(currentEvaluation, turn);
      if (currentGrade && lastMove) placeMoveBadge(lastMove, currentGrade);
      return;
    }
    processPosition(snapshot);
  }

  const observer = new MutationObserver(queueObserve);
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-turn', 'data-whose-turn'] });
  observeBoard();
})();
