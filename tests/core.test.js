'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../core.js');

function replay(sans, fen = Core.START_FEN) {
  const moves = [];
  let current = fen;
  for (const san of sans) {
    const played = Core.playSan(current, san);
    moves.push(played.move);
    current = played.fen;
  }
  return { fen: current, moves, game: Core.createGame(current) };
}

function cpAnalysis(cp, side = 'w', extra = {}) {
  return Core.normalizeAnalysis({
    scoreType: 'cp', scoreValue: cp, best: null, ...extra
  }, side);
}

test('SAN cleanup handles move numbers, figurines, annotations, and castling zeros', () => {
  assert.equal(Core.cleanSan('1... ♞f6?!'), 'Nf6');
  assert.equal(Core.cleanSan('0-0-0+'), 'O-O-O+');
  assert.equal(Core.cleanSan('exd6 e.p.'), 'exd6');
  assert.equal(Core.cleanSan('Qh4++'), 'Qh4#');
  assert.equal(Core.isSanLike('Nbd2'), true);
  assert.equal(Core.isSanLike('1. e4'), true);
  assert.equal(Core.isSanLike('not a move'), false);
});

test('legal replay preserves turn, halfmove clock, and fullmove number', () => {
  const e4 = Core.playSan(Core.START_FEN, 'e4');
  assert.equal(e4.fen.split(' ')[1], 'b');
  assert.equal(e4.fen.split(' ')[4], '0');
  assert.equal(e4.fen.split(' ')[5], '1');

  const e5 = Core.playSan(e4.fen, 'e5');
  assert.equal(e5.fen.split(' ')[1], 'w');
  assert.equal(e5.fen.split(' ')[5], '2');

  const nf3 = Core.playSan(e5.fen, 'Nf3');
  assert.equal(nf3.fen.split(' ')[4], '1');
  assert.equal(nf3.fen.split(' ')[5], '2');
  assert.equal(nf3.move.uci, 'g1f3');
});

test('castling moves both king and rook and updates castling rights', () => {
  const result = replay(['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'O-O']);
  assert.equal(result.moves.at(-1).uci, 'e1g1');
  assert.equal(result.game.get('g1').type, 'k');
  assert.equal(result.game.get('g1').color, 'w');
  assert.equal(result.game.get('f1').type, 'r');
  assert.equal(result.game.get('e1'), undefined);
  assert.equal(result.game.get('h1'), undefined);
  assert.equal(result.fen.split(' ')[2], 'kq');
});

test('en passant removes the captured pawn from the correct square', () => {
  const result = replay(['e4', 'a6', 'e5', 'd5', 'exd6']);
  const move = result.moves.at(-1);
  assert.equal(move.uci, 'e5d6');
  assert.equal(move.captured, 'p');
  assert.equal(result.game.get('d6').color, 'w');
  assert.equal(result.game.get('d6').type, 'p');
  assert.equal(result.game.get('d5'), undefined);
  assert.equal(result.fen.split(' ')[4], '0');
});

test('promotion records the promoted piece and canonical SAN', () => {
  const fen = '8/P7/8/8/8/8/k6K/8 w - - 0 1';
  const result = Core.playSan(fen, 'a8=Q+');
  assert.equal(result.move.from, 'a7');
  assert.equal(result.move.to, 'a8');
  assert.equal(result.move.promotion, 'q');
  assert.equal(result.move.uci, 'a7a8q');
  assert.equal(result.move.san, 'a8=Q+');
  assert.equal(Core.createGame(result.fen).get('a8').type, 'q');
});

test('SAN disambiguation selects the intended legal piece', () => {
  const fen = '4k3/8/8/8/8/8/8/1N2KN2 w - - 0 1';
  const result = Core.playSan(fen, 'Nbd2');
  assert.equal(result.move.from, 'b1');
  assert.equal(result.move.to, 'd2');
  assert.equal(Core.createGame(result.fen).get('f1').type, 'n');
  assert.throws(() => Core.playSan(fen, 'Nd2'), /Illegal|ambiguous/i);
});

test('illegal moves are rejected instead of corrupting the FEN', () => {
  assert.throws(() => Core.playSan(Core.START_FEN, 'e5'), /Illegal/i);
  assert.throws(() => Core.playSan(Core.START_FEN, 'e2e4'), /Unrecognized/i);
  assert.throws(() => Core.playUci(Core.START_FEN, 'e2e5'), /Illegal/i);
  assert.throws(() => Core.playUci(Core.START_FEN, 'e2e4\nquit'), /Invalid UCI/i);
});

test('checkmate and stalemate terminal scores have the correct winner', () => {
  const mate = replay(['f3', 'e5', 'g4', 'Qh4#']);
  const mateAnalysis = Core.terminalAnalysis(mate.fen);
  assert.equal(mateAnalysis.terminal, 'checkmate');
  assert.equal(mateAnalysis.winner, 'b');
  assert.equal(mateAnalysis.whiteExpectedPoints, 0);
  assert.equal(Core.formatEvaluation(mateAnalysis), '#');
  assert.equal(Core.evaluationBarPercent(mateAnalysis), 0);

  const stalemateFen = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1';
  const draw = Core.terminalAnalysis(stalemateFen);
  assert.equal(draw.terminal, 'draw');
  assert.equal(draw.whiteExpectedPoints, 0.5);
  assert.equal(Core.formatEvaluation(draw), 'Draw');
  assert.equal(Core.evaluationBarPercent(draw), 50);
});

test('centipawn scores convert from side-to-move to White perspective', () => {
  const white = cpAnalysis(100, 'w');
  const black = cpAnalysis(100, 'b');
  assert.equal(white.cp, 100);
  assert.equal(black.cp, -100);
  assert.ok(Math.abs(white.whiteExpectedPoints + black.whiteExpectedPoints - 1) < 1e-12);
  assert.equal(Core.cpToExpectedPoints(0), 0.5);
  assert.ok(Core.cpToExpectedPoints(300) > Core.cpToExpectedPoints(100));
  assert.ok(Core.cpToExpectedPoints(-300) < Core.cpToExpectedPoints(-100));
});

test('WDL expected score includes draws and reverses correctly for Black', () => {
  const result = { scoreType: 'cp', scoreValue: 100, wdl: [600, 300, 100] };
  const white = Core.normalizeAnalysis(result, 'w');
  const black = Core.normalizeAnalysis(result, 'b');
  assert.equal(white.whiteExpectedPoints, 0.75);
  assert.equal(black.whiteExpectedPoints, 0.25);
  assert.deepEqual(white.whiteWdl, [600, 300, 100]);
  assert.deepEqual(black.whiteWdl, [100, 300, 600]);

  const fallback = Core.normalizeAnalysis({ scoreType: 'cp', scoreValue: 0, wdl: [0, 0, 0] }, 'w');
  assert.equal(fallback.whiteExpectedPoints, 0.5);
});

test('mate scores, including mate zero, preserve sign and winner', () => {
  const cases = [
    [3, 'w', 3, 'w', 1],
    [3, 'b', -3, 'b', 0],
    [-2, 'b', 2, 'w', 1],
    [0, 'w', 0, 'b', 0],
    [0, 'b', 0, 'w', 1]
  ];
  for (const [score, side, mate, winner, expected] of cases) {
    const analysis = Core.normalizeAnalysis({ scoreType: 'mate', scoreValue: score }, side);
    assert.equal(analysis.mate, mate);
    assert.equal(analysis.winner, winner);
    assert.equal(analysis.whiteExpectedPoints, expected);
  }
});

test('expected-points loss is calculated from the mover perspective', () => {
  const before = { whiteExpectedPoints: 0.4 };
  const after = { whiteExpectedPoints: 0.7 };
  const black = Core.expectedPointsLoss(before, after, 'b');
  assert.ok(Math.abs(black.before - 0.6) < 1e-12);
  assert.ok(Math.abs(black.after - 0.3) < 1e-12);
  assert.ok(Math.abs(black.loss - 0.3) < 1e-12);

  const white = Core.expectedPointsLoss(before, after, 'w');
  assert.equal(white.loss, 0);
  assert.ok(Math.abs(white.gain - 0.3) < 1e-12);
});

test('grade thresholds do not label every zero-loss move as best', () => {
  assert.equal(Core.classifyExpectedPoints(0, true), 'best');
  assert.equal(Core.classifyExpectedPoints(0, false), 'excellent');
  assert.equal(Core.classifyExpectedPoints(0.02), 'excellent');
  assert.equal(Core.classifyExpectedPoints(0.0201), 'good');
  assert.equal(Core.classifyExpectedPoints(0.05), 'good');
  assert.equal(Core.classifyExpectedPoints(0.0501), 'inaccuracy');
  assert.equal(Core.classifyExpectedPoints(0.10), 'inaccuracy');
  assert.equal(Core.classifyExpectedPoints(0.1001), 'mistake');
  assert.equal(Core.classifyExpectedPoints(0.20), 'mistake');
  assert.equal(Core.classifyExpectedPoints(0.2001), 'blunder');
});

test('bestmove comparison uses the before-position analysis', () => {
  const before = { whiteExpectedPoints: 0.5, best: 'e2e4' };
  const after = { whiteExpectedPoints: 0.5, best: 'e7e5' };
  const best = Core.classifyMove({ before, after, mover: 'w', playedUci: 'e2e4' });
  assert.equal(best.grade, 'best');
  assert.equal(best.isBest, true);

  const notBest = Core.classifyMove({ before, after, mover: 'w', playedUci: 'd2d4' });
  assert.equal(notBest.grade, 'excellent');
  assert.equal(notBest.isBest, false);
});

test('missed-win classification is conservative and never hides a lost win', () => {
  const before = { whiteExpectedPoints: 0.95, best: 'e2e4' };
  const stillWinning = { whiteExpectedPoints: 0.75, best: null };
  const lost = { whiteExpectedPoints: 0.40, best: null };
  assert.equal(Core.classifyMove({ before, after: stillWinning, mover: 'w', playedUci: 'd2d4' }).grade, 'miss');
  assert.equal(Core.classifyMove({ before, after: lost, mover: 'w', playedUci: 'd2d4' }).grade, 'blunder');
});

test('accuracy uses per-move curve and harmonic aggregation', () => {
  assert.equal(Core.computeAccuracy([]), null);
  assert.equal(Core.computeAccuracy([0, -0.1]), 100);
  assert.ok(Core.moveAccuracy(0.1) > 63 && Core.moveAccuracy(0.1) < 65);
  assert.equal(Core.moveAccuracy(0), 100);
  assert.equal(Core.moveAccuracy(1), 0);

  const values = [0, 0.2];
  const moveValues = values.map(Core.moveAccuracy);
  const expected = 2 / moveValues.reduce((sum, value) => sum + 1 / Math.max(1, value), 0);
  const actual = Core.computeAccuracy(values);
  assert.ok(Math.abs(actual - expected) < 1e-12);
  assert.ok(actual <= moveValues.reduce((sum, value) => sum + value, 0) / 2);
});

test('evaluation formatting and bar use mate and expected score correctly', () => {
  const equal = cpAnalysis(0);
  assert.equal(Core.formatEvaluation(equal), '0.00');
  assert.equal(Core.evaluationBarPercent(equal), 50);

  const advantage = cpAnalysis(100);
  assert.equal(Core.formatEvaluation(advantage), '+1.00');
  assert.ok(Core.evaluationBarPercent(advantage) > 59);
  assert.ok(Core.evaluationBarPercent(advantage) < 60);

  const mate = Core.normalizeAnalysis({ scoreType: 'mate', scoreValue: 3 }, 'w');
  assert.equal(Core.formatEvaluation(mate), 'M3');
  assert.equal(Core.evaluationBarPercent(mate), 100);
});

test('position repetition keys ignore clocks but preserve game state', () => {
  const a = '8/8/8/8/8/8/4K3/4k3 w - - 0 1';
  const b = '8/8/8/8/8/8/4K3/4k3 w - - 37 92';
  const c = '8/8/8/8/8/8/4K3/4k3 b - - 0 1';
  assert.equal(Core.positionKey(a), Core.positionKey(b));
  assert.notEqual(Core.positionKey(a), Core.positionKey(c));
});

test('depth normalization has safe bounds and a consistent fallback', () => {
  assert.equal(Core.normalizeDepth(undefined), 12);
  assert.equal(Core.normalizeDepth('18'), 18);
  assert.equal(Core.normalizeDepth(0), 1);
  assert.equal(Core.normalizeDepth(100), 30);
});
