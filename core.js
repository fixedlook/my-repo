(function (root, factory) {
  'use strict';

  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./vendor/chess.js'));
    return;
  }

  if (!root.ChessJS || !root.ChessJS.Chess) {
    throw new Error('Chess Live Review: chess.js must be loaded before core.js');
  }
  root.CLRCore = factory(root.ChessJS);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (ChessJS) {
  'use strict';

  const Chess = ChessJS.Chess;
  const START_FEN = ChessJS.DEFAULT_POSITION ||
    'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const CP_SCALE = 0.00368208;
  const EPSILON = 1e-12;
  const GRADE_THRESHOLDS = Object.freeze({
    excellent: 0.02,
    good: 0.05,
    inaccuracy: 0.10,
    mistake: 0.20
  });

  const FIGURINES = {
    '♔': 'K', '♚': 'K',
    '♕': 'Q', '♛': 'Q',
    '♖': 'R', '♜': 'R',
    '♗': 'B', '♝': 'B',
    '♘': 'N', '♞': 'N',
    '♙': '', '♟': ''
  };

  function createGame(fen = START_FEN) {
    if (typeof fen !== 'string' || !fen.trim()) {
      throw new TypeError('A valid FEN string is required');
    }
    return new Chess(fen);
  }

  function cleanSan(value) {
    if (value === null || value === undefined) return '';

    let san = String(value);
    san = san.replace(/[♔♕♖♗♘♙♚♛♜♝♞♟]/g, ch => FIGURINES[ch]);
    san = san.replace(/^\s*\d+\s*\.(?:\.\.)?\s*/, '');
    san = san.replace(/0/g, 'O').replace(/×/g, 'x');
    san = san.replace(/[!?]/g, '');
    san = san.replace(/\s*(?:e\.p\.|ep)\s*$/i, '');
    san = san.replace(/\s+/g, '');
    san = san.replace(/\+\+$/, '#');
    return san;
  }

  function isSanLike(value) {
    const san = cleanSan(value);
    if (/^O-O(?:-O)?[+#]?$/.test(san)) return true;
    if (/^[KQRBN](?:[a-h]|[1-8]|[a-h][1-8])?x?[a-h][1-8](?:=[QRBN])?[+#]?$/.test(san)) {
      return true;
    }
    return /^[a-h](?:x[a-h])?[1-8](?:=[QRBN])?[+#]?$/.test(san);
  }

  function normalizeMove(move) {
    if (!move || !move.from || !move.to) {
      throw new Error('Chess.js did not return a valid move');
    }
    const promotion = move.promotion ? move.promotion.toLowerCase() : '';
    return {
      from: move.from,
      to: move.to,
      piece: move.piece,
      color: move.color,
      captured: move.captured || null,
      promotion: promotion || null,
      flags: move.flags || '',
      san: move.san,
      lan: move.lan || (move.from + move.to + promotion),
      uci: (move.from + move.to + promotion).toLowerCase(),
      before: move.before,
      after: move.after
    };
  }

  function playSan(fen, value) {
    const game = createGame(fen);
    const san = cleanSan(value);
    if (!isSanLike(san)) throw new Error(`Unrecognized SAN move: ${String(value)}`);

    let move = null;
    try {
      move = game.move(san);
    } catch (error) {
      throw new Error(`Illegal move ${san}: ${error.message}`);
    }
    if (!move) throw new Error(`Illegal or ambiguous move ${san} in ${fen}`);

    return { fen: game.fen(), move: normalizeMove(move) };
  }

  function playUci(fen, value) {
    const uci = String(value || '').toLowerCase();
    const match = uci.match(/^([a-h][1-8])([a-h][1-8])([qrbn])?$/);
    if (!match) throw new Error(`Invalid UCI move: ${String(value)}`);

    const game = createGame(fen);
    let move = null;
    try {
      move = game.move({ from: match[1], to: match[2], promotion: match[3] || undefined });
    } catch (error) {
      throw new Error(`Illegal move ${uci}: ${error.message}`);
    }
    if (!move) throw new Error(`Illegal move ${uci} in ${fen}`);
    return { fen: game.fen(), move: normalizeMove(move) };
  }

  function sideToMove(fen) {
    return createGame(fen).turn();
  }

  function positionKey(fen) {
    const fields = String(fen).trim().split(/\s+/);
    if (fields.length !== 6) throw new Error(`Invalid FEN: ${String(fen)}`);
    // chess.js emits an en-passant field only when it is relevant, making the
    // first four fields suitable for repetition detection.
    return fields.slice(0, 4).join(' ');
  }

  function cpToExpectedPoints(cp) {
    if (!Number.isFinite(cp)) throw new TypeError('Centipawn score must be finite');
    const clamped = Math.max(-10000, Math.min(10000, cp));
    const x = CP_SCALE * clamped;
    // This is an expected-score approximation (win + draw/2), not a literal
    // probability of winning. The branch avoids exponential overflow.
    return x >= 0
      ? 1 / (1 + Math.exp(-x))
      : Math.exp(x) / (1 + Math.exp(x));
  }

  function normalizeBestMove(value) {
    if (value === null || value === undefined) return null;
    const best = String(value).trim().toLowerCase();
    if (!best || best === '(none)' || best === '0000') return null;
    return /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(best) ? best : null;
  }

  function validWdl(wdl) {
    return Array.isArray(wdl) && wdl.length === 3 &&
      wdl.every(value => Number.isFinite(value) && value >= 0) &&
      wdl.reduce((sum, value) => sum + value, 0) > 0;
  }

  function normalizeAnalysis(result, side) {
    if (!result || (side !== 'w' && side !== 'b')) {
      throw new TypeError('An engine result and side to move are required');
    }
    if (result.scoreType !== 'cp' && result.scoreType !== 'mate') {
      throw new Error('Engine returned no usable score');
    }

    const scoreValue = Number(result.scoreValue);
    if (!Number.isFinite(scoreValue)) throw new Error('Engine returned an invalid score');

    const sign = side === 'w' ? 1 : -1;
    const rawScore = Math.trunc(scoreValue);
    const wdl = validWdl(result.wdl) ? result.wdl.map(Number) : null;
    const analysis = {
      sideToMove: side,
      scoreType: result.scoreType,
      scoreValue: rawScore,
      depth: Number.isFinite(result.depth) ? result.depth : null,
      best: normalizeBestMove(result.best),
      ponder: normalizeBestMove(result.ponder),
      pv: Array.isArray(result.pv) ? result.pv.slice() : [],
      bound: result.bound || null,
      terminal: result.terminal || null,
      wdl,
      whiteWdl: null,
      cp: 0,
      mate: null,
      winner: null,
      whiteExpectedPoints: 0.5
    };

    if (result.scoreType === 'mate') {
      if (rawScore === 0) {
        // UCI mate 0 means the side to move has been checkmated.
        analysis.winner = side === 'w' ? 'b' : 'w';
        analysis.mate = 0;
      } else {
        analysis.mate = rawScore * sign;
        analysis.winner = analysis.mate > 0 ? 'w' : 'b';
      }
      analysis.cp = analysis.winner === 'w' ? 10000 : -10000;
      analysis.whiteExpectedPoints = analysis.winner === 'w' ? 1 : 0;
      analysis.whiteWdl = analysis.winner === 'w' ? [1000, 0, 0] : [0, 0, 1000];
      return analysis;
    }

    analysis.cp = rawScore * sign;
    if (wdl) {
      // UCI scores and WDL are from the side-to-move point of view.
      analysis.whiteWdl = side === 'w' ? wdl.slice() : [wdl[2], wdl[1], wdl[0]];
      const total = analysis.whiteWdl.reduce((sum, value) => sum + value, 0);
      analysis.whiteExpectedPoints =
        (analysis.whiteWdl[0] + analysis.whiteWdl[1] / 2) / total;
    } else {
      analysis.whiteExpectedPoints = cpToExpectedPoints(analysis.cp);
    }
    return analysis;
  }

  function terminalAnalysis(fen, options = {}) {
    const game = createGame(fen);
    const side = game.turn();

    if (options.threefold) {
      return normalizeAnalysis({
        scoreType: 'cp', scoreValue: 0, wdl: [0, 1000, 0],
        best: null, depth: 0, terminal: 'draw'
      }, side);
    }
    if (!game.isGameOver()) return null;

    if (game.isCheckmate()) {
      return normalizeAnalysis({
        scoreType: 'mate', scoreValue: 0,
        best: null, depth: 0, terminal: 'checkmate'
      }, side);
    }

    return normalizeAnalysis({
      scoreType: 'cp', scoreValue: 0, wdl: [0, 1000, 0],
      best: null, depth: 0, terminal: 'draw'
    }, side);
  }

  function formatEvaluation(analysis) {
    if (!analysis) return '—';
    if (analysis.terminal === 'draw') return 'Draw';
    if (analysis.mate !== null) {
      if (analysis.mate === 0) return '#';
      return `M${analysis.mate}`;
    }
    const pawns = analysis.cp / 100;
    return `${pawns > 0 ? '+' : ''}${pawns.toFixed(2)}`;
  }

  function evaluationBarPercent(analysis) {
    if (!analysis || !Number.isFinite(analysis.whiteExpectedPoints)) return 50;
    return Math.max(0, Math.min(100, analysis.whiteExpectedPoints * 100));
  }

  function expectedPointsLoss(before, after, mover) {
    if (mover !== 'w' && mover !== 'b') throw new TypeError('Mover must be w or b');
    const beforeMover = mover === 'w'
      ? before.whiteExpectedPoints
      : 1 - before.whiteExpectedPoints;
    const afterMover = mover === 'w'
      ? after.whiteExpectedPoints
      : 1 - after.whiteExpectedPoints;
    const difference = beforeMover - afterMover;

    return {
      before: beforeMover,
      after: afterMover,
      loss: Math.max(0, difference),
      gain: Math.max(0, -difference)
    };
  }

  function classifyExpectedPoints(epLoss, isBest = false) {
    if (!Number.isFinite(epLoss)) throw new TypeError('Expected-points loss must be finite');
    if (isBest) return 'best';
    const loss = Math.max(0, epLoss);
    if (loss <= GRADE_THRESHOLDS.excellent + EPSILON) return 'excellent';
    if (loss <= GRADE_THRESHOLDS.good + EPSILON) return 'good';
    if (loss <= GRADE_THRESHOLDS.inaccuracy + EPSILON) return 'inaccuracy';
    if (loss <= GRADE_THRESHOLDS.mistake + EPSILON) return 'mistake';
    return 'blunder';
  }

  function classifyMove({ before, after, mover, playedUci }) {
    const points = expectedPointsLoss(before, after, mover);
    const bestMove = normalizeBestMove(before && before.best);
    const played = normalizeBestMove(playedUci);
    const isBest = Boolean(bestMove && played && bestMove === played);
    let grade = classifyExpectedPoints(points.loss, isBest);

    // A conservative "missed win" label: the player was clearly winning,
    // remains at least winning afterwards, but gives up a large advantage.
    // Moves that turn a win into a loss remain mistakes/blunders.
    if (!isBest && points.before >= 0.90 - EPSILON &&
        points.after >= 0.70 - EPSILON && points.loss >= 0.20 - EPSILON) {
      grade = 'miss';
    }

    return { ...points, grade, isBest, bestMove };
  }

  function moveAccuracy(epLoss) {
    if (!Number.isFinite(epLoss)) throw new TypeError('Expected-points loss must be finite');
    if (epLoss <= 0) return 100;

    // Lichess's published move-accuracy curve, with the win-percent drop
    // expressed as expected-score percentage points (0..100).
    const dropInPercentagePoints = Math.max(0, epLoss) * 100;
    const raw = 103.1668100711649 *
      Math.exp(-0.04354415386753951 * dropInPercentagePoints) -
      3.166924740191411;
    return Math.max(0, Math.min(100, raw));
  }

  function computeAccuracy(epLosses) {
    if (!Array.isArray(epLosses) || epLosses.length === 0) return null;
    const values = epLosses.map(moveAccuracy);
    // A harmonic aggregate prevents one severe blunder from being hidden by
    // many good moves. A 1% floor keeps the denominator finite.
    const denominator = values.reduce((sum, value) => sum + 1 / Math.max(1, value), 0);
    return Math.max(0, Math.min(100, values.length / denominator));
  }

  function normalizeDepth(value, fallback = 12) {
    const parsed = Number.parseInt(value, 10);
    const depth = Number.isFinite(parsed) ? parsed : fallback;
    return Math.max(1, Math.min(30, depth));
  }

  return Object.freeze({
    START_FEN,
    GRADE_THRESHOLDS,
    createGame,
    cleanSan,
    isSanLike,
    playSan,
    playUci,
    sideToMove,
    positionKey,
    cpToExpectedPoints,
    normalizeBestMove,
    normalizeAnalysis,
    terminalAnalysis,
    formatEvaluation,
    evaluationBarPercent,
    expectedPointsLoss,
    classifyExpectedPoints,
    classifyMove,
    moveAccuracy,
    computeAccuracy,
    normalizeDepth
  });
});
