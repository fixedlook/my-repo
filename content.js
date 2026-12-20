(function () {
  'use strict';

  const CFG = { depth: 10, showBar: true, showGrades: true };
  const ENGINE = new window.EngineBridge();
  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  const state = {
    moves: [],
    accuracies: { white: [], black: [] },
    lastFen: START_FEN,
    lastWhiteAdv: 0,
    lastOpponentEpLoss: 0,
    processedCount: 0,
    busy: false,
    engineReady: false,
    badges: []
  };

  const SITE = location.hostname.includes('chess.com') ? 'chesscom'
             : location.hostname.includes('lichess.org') ? 'lichess'
             : null;

  // ---------- Deep DOM helpers ----------

  function collectRoots(root = document, out = []) {
    if (!root) return out;
    out.push(root);
    const walker = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of walker) {
      if (el.shadowRoot) collectRoots(el.shadowRoot, out);
    }
    return out;
  }

  function deepQueryAll(selector) {
    const roots = collectRoots(document);
    const seen = new Set();
    const res = [];
    for (const root of roots) {
      const list = root.querySelectorAll ? root.querySelectorAll(selector) : [];
      for (const el of list) {
        if (!seen.has(el)) {
          seen.add(el);
          res.push(el);
        }
      }
    }
    return res;
  }

  function getBoardElement() {
    return deepQueryAll('wc-chess-board, chess-board, .board, .cg-wrap')[0] || null;
  }

  function pieceLetterFromNode(el) {
    if (!el) return '';
    const combined = [
      el.getAttribute && (el.getAttribute('alt') || el.getAttribute('aria-label') || el.getAttribute('data-piece') || ''),
      el.src || '',
      el.className && typeof el.className === 'string' ? el.className : ''
    ].join(' ').toLowerCase();

    if (/\bknight\b|\bn\b|wn|bn/.test(combined)) return 'N';
    if (/\bbishop\b|\bb\b|wb|bb/.test(combined)) return 'B';
    if (/\brook\b|\br\b|wr|br/.test(combined)) return 'R';
    if (/\bqueen\b|\bq\b|wq|bq/.test(combined)) return 'Q';
    if (/\bking\b|\bk\b|wk|bk/.test(combined)) return 'K';
    return '';
  }

  function extractSanFromNode(el) {
    let raw = (el.textContent || '').trim();
    if (!raw) return '';
    if (raw === 'O-O' || raw === 'O-O-O' || raw.includes('O-O')) return raw;

    if (!/^[KQRBN]/.test(raw)) {
      const icon = el.querySelector && el.querySelector('img, svg, wc-piece, [class*="piece"], use');
      if (icon) {
        const letter = pieceLetterFromNode(icon);
        if (letter) raw = letter + raw.replace(/^[a-h]?x?/, m => m);
      }
      if (el.querySelector && !el.querySelector('img, svg, wc-piece')) {
        const cls = (el.className && typeof el.className === 'string') ? el.className : '';
        const letter = pieceLetterFromNode(el);
        if (letter && !raw.startsWith(letter)) raw = letter + raw;
      }
    }
    return raw;
  }

  function getMoveElements() {
    if (SITE === 'chesscom') {
      let sanEls = deepQueryAll('.node .san, .node.san');
      let out = [];
      for (const el of sanEls) {
        const raw = extractSanFromNode(el);
        if (!raw || /^\d+\.?$/.test(raw) || raw === '...') continue;
        out.push({ el, raw });
      }
      if (out.length) return out;

      const nodes = deepQueryAll('.node, .move');
      for (const node of nodes) {
        if (node.classList && node.classList.contains('move-number')) continue;
        const innerSan = node.querySelector ? node.querySelectorAll('.san') : [];
        const targets = innerSan.length ? Array.from(innerSan) : [node];
        for (const t of targets) {
          const raw = extractSanFromNode(t);
          if (!raw || /^\d+\.?$/.test(raw) || raw === '...') continue;
          out.push({ el: t, raw });
        }
      }
      return out;
    }

    if (SITE === 'lichess') {
      return deepQueryAll('.moves .san, .move__san, kwdb')
        .map(el => ({ el, raw: extractSanFromNode(el) }))
        .filter(x => x.raw && !/^\d+\.?$/.test(x.raw));
    }
    return [];
  }

  // ---------- Board DOM diff ----------

  function pieceCodeFromEl(el) {
    if (!el) return null;
    const classes = [
      el.dataset && (el.dataset.piece || el.dataset.figurine),
      typeof el.className === 'string' ? el.className : ''
    ].filter(Boolean).join(' ').toLowerCase();

    for (const m of classes.matchAll(/\b([wb])([pnbrqk])\b/g)) {
      return m[1] + m[2];
    }
    const src = (el.src || '').toLowerCase();
    const sm = src.match(/\/([wb])([pnbrqk])\./);
    if (sm) return sm[1] + sm[2];

    const nameMap = { pawn: 'p', knight: 'n', bishop: 'b', rook: 'r', queen: 'q', king: 'k' };
    const isBlack = /\bblack\b/.test(classes);
    for (const [name, ch] of Object.entries(nameMap)) {
      if (classes.includes(name)) return (isBlack ? 'b' : 'w') + ch;
    }
    return null;
  }

  function getBoardMapFromDom() {
    const board = getBoardElement();
    if (!board) return null;
    const rect = board.getBoundingClientRect();
    if (rect.width < 100 || rect.height < 100) return null;

    const roots = [board];
    if (board.shadowRoot) {
      const walker = board.shadowRoot.querySelectorAll('*');
      for (const el of walker) if (el.shadowRoot) roots.push(el.shadowRoot);
    }

    const map = {};
    let count = 0;
    const seen = new Set();
    const sqW = rect.width / 8;
    const sqH = rect.height / 8;

    for (const root of roots) {
      const els = root.querySelectorAll('[class*="piece"], [data-piece], wc-piece, .piece');
      for (const el of els) {
        if (seen.has(el)) continue;
        seen.add(el);
        const code = pieceCodeFromEl(el);
        if (!code) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 10 || r.height < 10) continue;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (cx < rect.left - 8 || cx > rect.right + 8 || cy < rect.top - 8 || cy > rect.bottom + 8) continue;

        let file = Math.floor((cx - rect.left) / sqW);
        let rank = Math.floor((cy - rect.top) / sqH);
        file = Math.max(0, Math.min(7, file));
        rank = Math.max(0, Math.min(7, rank));

        const flipped = board.classList.contains('flipped');
        if (flipped) { file = 7 - file; rank = 7 - rank; }

        const sq = String.fromCharCode(97 + file) + (8 - rank);
        const color = code[0];
        const type = code[1];
        const ch = color === 'w' ? type.toUpperCase() : type;
        if (!map[sq]) { map[sq] = ch; count++; }
      }
    }
    if (count < 16) return null;
    return map;
  }

  // ---------- FEN utilities ----------

  function fenBoardToMap(fen) {
    const [boardPart] = fen.split(' ');
    const rows = boardPart.split('/');
    const map = {};
    for (let r = 0; r < 8; r++) {
      let file = 0;
      for (const ch of rows[r]) {
        if (/\d/.test(ch)) { file += parseInt(ch, 10); continue; }
        const sq = String.fromCharCode(97 + file) + (8 - r);
        map[sq] = ch;
        file++;
      }
    }
    return map;
  }

  function mapToFenBoard(map) {
    let out = '';
    for (let r = 8; r >= 1; r--) {
      let empty = 0;
      for (let f = 0; f < 8; f++) {
        const sq = String.fromCharCode(97 + f) + r;
        const p = map[sq];
        if (!p) { empty++; continue; }
        if (empty) { out += empty; empty = 0; }
        out += p;
      }
      if (empty) out += empty;
      if (r > 1) out += '/';
    }
    return out;
  }

  function pieceCanReach(type, sf, sr, df, dr, map) {
    const dx = df - sf, dy = dr - sr;
    const adx = Math.abs(dx), ady = Math.abs(dy);
    const sign = Math.sign;
    const pathClear = () => {
      const steps = Math.max(adx, ady);
      const sx = sign(dx), sy = sign(dy);
      for (let i = 1; i < steps; i++) {
        const sq = String.fromCharCode(97 + sf + sx * i) + (sr + sy * i);
        if (map[sq]) return false;
      }
      return true;
    };
    if (type === 'R') return (dx === 0 || dy === 0) && pathClear();
    if (type === 'B') return adx === ady && pathClear();
    if (type === 'Q') return (dx === 0 || dy === 0 || adx === ady) && pathClear();
    if (type === 'N') return (adx === 2 && ady === 1) || (adx === 1 && ady === 2);
    if (type === 'K') return adx <= 1 && ady <= 1;
    return false;
  }

  function canPieceReach(pieceChar, fromSq, toSq, map) {
    if (fromSq === toSq) return false;
    const ff = fromSq.charCodeAt(0) - 97, fr = parseInt(fromSq[1], 10);
    const tf = toSq.charCodeAt(0) - 97, tr = parseInt(toSq[1], 10);
    const dx = tf - ff, dy = tr - fr;
    const adx = Math.abs(dx), ady = Math.abs(dy);
    const type = pieceChar.toLowerCase();

    if (type === 'p') {
      const dir = pieceChar === 'P' ? 1 : -1;
      return dy === dir && adx === 1;
    }
    if (type === 'n') return (adx === 2 && ady === 1) || (adx === 1 && ady === 2);
    if (type === 'k') return adx <= 1 && ady <= 1;
    if (type === 'r' && !(dx === 0 || dy === 0)) return false;
    if (type === 'b' && adx !== ady) return false;
    if (type === 'q' && !(dx === 0 || dy === 0 || adx === ady)) return false;

    const steps = Math.max(adx, ady);
    const sx = Math.sign(dx), sy = Math.sign(dy);
    for (let i = 1; i < steps; i++) {
      const sq = String.fromCharCode(97 + ff + sx * i) + (fr + sy * i);
      if (map[sq]) return false;
    }
    return true;
  }

  function getPieceTypeFromMoveEl(el) {
    if (!el) return null;
    const html = (el.innerHTML || '').toLowerCase();
    const cls = (el.className && el.className.toString) ? el.className.toString().toLowerCase() : '';
    const combined = html + ' ' + cls;

    if (combined.includes('knight') || /\bpiece-n\b/.test(combined) || /\bn\.png\b/.test(combined)) return 'N';
    if (combined.includes('bishop') || /\bpiece-b\b/.test(combined) || /\bb\.png\b/.test(combined)) return 'B';
    if (combined.includes('rook') || /\bpiece-r\b/.test(combined) || /\br\.png\b/.test(combined)) return 'R';
    if (combined.includes('queen') || /\bpiece-q\b/.test(combined) || /\bq\.png\b/.test(combined)) return 'Q';
    if (combined.includes('king') || /\bpiece-k\b/.test(combined) || /\bk\.png\b/.test(combined)) return 'K';

    const txt = el.textContent || '';
    const fig = { '♘': 'N', '♞': 'N', '♗': 'B', '♝': 'B', '♖': 'R', '♜': 'R', '♕': 'Q', '♛': 'Q', '♔': 'K', '♚': 'K' };
    for (const ch of txt) if (fig[ch]) return fig[ch];
    return null;
  }

  function applyMoveToFen(fen, fromSq, toSq, promo) {
    const [board, turn, castle] = fen.split(' ');
    const map = fenBoardToMap(fen);
    const piece = map[fromSq];
    if (!piece) return null;
    const isWhite = piece === piece.toUpperCase() && piece.toLowerCase() !== piece.toUpperCase();
    let newCastle = castle;
    let newEp = '-';

    if ((piece === 'K' || piece === 'k') && Math.abs(toSq.charCodeAt(0) - fromSq.charCodeAt(0)) === 2) {
      const rank = fromSq[1];
      if (toSq[0] === 'g') {
        map['f' + rank] = map['h' + rank];
        delete map['h' + rank];
      } else if (toSq[0] === 'c') {
        map['d' + rank] = map['a' + rank];
        delete map['a' + rank];
      }
      map[toSq] = piece;
      delete map[fromSq];
      newCastle = newCastle.replace(isWhite ? /[KQ]/g : /[kq]/g, '') || '-';
      return `${mapToFenBoard(map)} ${isWhite ? 'b' : 'w'} ${newCastle} - 0 1`;
    }

    if ((piece === 'P' || piece === 'p') && fromSq[0] !== toSq[0] && !map[toSq]) {
      const capSq = toSq[0] + fromSq[1];
      delete map[capSq];
    }
    if (piece === 'K') newCastle = newCastle.replace(/[KQ]/g, '') || '-';
    if (piece === 'k') newCastle = newCastle.replace(/[kq]/g, '') || '-';
    if (piece === 'R' && fromSq === 'a1') newCastle = newCastle.replace('Q', '') || '-';
    if (piece === 'R' && fromSq === 'h1') newCastle = newCastle.replace('K', '') || '-';
    if (piece === 'r' && fromSq === 'a8') newCastle = newCastle.replace('q', '') || '-';
    if (piece === 'r' && fromSq === 'h8') newCastle = newCastle.replace('k', '') || '-';
    if (toSq === 'a1') newCastle = newCastle.replace('Q', '') || '-';
    if (toSq === 'h1') newCastle = newCastle.replace('K', '') || '-';
    if (toSq === 'a8') newCastle = newCastle.replace('q', '') || '-';
    if (toSq === 'h8') newCastle = newCastle.replace('k', '') || '-';

    if ((piece === 'P' || piece === 'p') && Math.abs(parseInt(toSq[1], 10) - parseInt(fromSq[1], 10)) === 2) {
      const midRank = (parseInt(fromSq[1], 10) + parseInt(toSq[1], 10)) / 2;
      newEp = fromSq[0] + midRank;
    }

    delete map[fromSq];
    map[toSq] = promo ? (isWhite ? promo.toUpperCase() : promo.toLowerCase()) : piece;

    return `${mapToFenBoard(map)} ${isWhite ? 'b' : 'w'} ${newCastle} ${newEp} 0 1`;
  }

  function findMoveFromDiff(prevMap, newMap) {
    const changed = [];
    const all = new Set([...Object.keys(prevMap), ...Object.keys(newMap)]);
    for (const sq of all) {
      const p = prevMap[sq] || null;
      const n = newMap[sq] || null;
      if (p !== n) changed.push({ sq, prev: p, next: n });
    }
    if (!changed.length) return null;

    const kingTo = changed.find(c => c.next === 'K' || c.next === 'k');
    if (kingTo && changed.length === 4) {
      const kingFrom = changed.find(c => (c.prev === 'K' || c.prev === 'k') && !c.next);
      if (kingFrom) {
        return { fromSq: kingFrom.sq, toSq: kingTo.sq, piece: kingTo.next, promo: null };
      }
    }

    const toObj = changed.find(c => c.next && (c.prev === null || c.prev !== c.next));
    if (!toObj) return null;
    let moverPiece = toObj.next;
    let promo = null;
    let fromSq = null;

    if ((toObj.sq[1] === '8' || toObj.sq[1] === '1') && 'QRBNqrbn'.includes(moverPiece)) {
      const pawnFrom = changed.find(c => !c.next && (c.prev === 'P' || c.prev === 'p'));
      if (pawnFrom) {
        fromSq = pawnFrom.sq;
        promo = moverPiece.toUpperCase();
        moverPiece = moverPiece === moverPiece.toUpperCase() ? 'P' : 'p';
      }
    }

    if (!fromSq) {
      const fromCands = changed.filter(c => !c.next && c.prev && c.prev.toLowerCase() === moverPiece.toLowerCase());
      if (fromCands.length === 1) {
        fromSq = fromCands[0].sq;
      } else if (fromCands.length > 1) {
        const isPawn = moverPiece === 'P' || moverPiece === 'p';
        const valid = fromCands.find(c => {
          const sf = c.sq.charCodeAt(0), df = toObj.sq.charCodeAt(0);
          const sr = parseInt(c.sq[1], 10), dr = parseInt(toObj.sq[1], 10);
          if (isPawn) {
            const dir = moverPiece === 'P' ? 1 : -1;
            if (sf === df && (dr - sr === dir || dr - sr === 2 * dir)) return true;
            if (Math.abs(sf - df) === 1 && dr - sr === dir) return true;
          }
          return false;
        });
        fromSq = valid ? valid.sq : fromCands[0].sq;
      }
    }
    if (!fromSq) return null;
    return { fromSq, toSq: toObj.sq, piece: moverPiece, promo };
  }

  function resolveFallback(fenBefore, raw, el) {
    const [, turn] = fenBefore.split(' ');
    const mover = turn;
    const map = fenBoardToMap(fenBefore);
    const clean = raw.replace(/[+#!?]/g, '').trim();
    const suffix = /[+#]$/.test(raw) ? raw[raw.length - 1] : '';

    if (/^(O-O-O|0-0-0)/.test(clean)) {
      return { fromSq: mover === 'w' ? 'e1' : 'e8', toSq: mover === 'w' ? 'c1' : 'c8', piece: mover === 'w' ? 'K' : 'k', promo: null, san: 'O-O-O' + suffix };
    }
    if (/^(O-O|0-0)/.test(clean)) {
      return { fromSq: mover === 'w' ? 'e1' : 'e8', toSq: mover === 'w' ? 'g1' : 'g8', piece: mover === 'w' ? 'K' : 'k', promo: null, san: 'O-O' + suffix };
    }

    const destMatch = clean.match(/([a-h][1-8])$/);
    if (!destMatch) return null;
    const toSq = destMatch[1];
    const promoMatch = clean.match(/=([QRBN])/i);
    const promo = promoMatch ? promoMatch[1].toUpperCase() : null;

    let elPiece = getPieceTypeFromMoveEl(el);
    let hasPieceIcon = false;
    if (el) {
      if (el.querySelector && el.querySelector('img, svg, wc-piece, [class*="piece"], [class*="figurine"], [class*="icon"], [data-piece], [data-figurine]')) {
        hasPieceIcon = true;
      }
      if (/[♔♕♖♗♘♙♚♛♜♝♞♟]/.test(raw)) hasPieceIcon = true;
    }
    const rawPieceMatch = raw.match(/^[KQRBN]/);
    if (rawPieceMatch) elPiece = rawPieceMatch[0];

    const isWhite = mover === 'w';
    const dir = isWhite ? 1 : -1;
    const pawnCands = [];
    const pieceCands = [];

    {
      const pawn = isWhite ? 'P' : 'p';
      const destRank = parseInt(toSq[1], 10);
      const destFile = toSq[0];
      const hasX = clean.includes('x');
      const fromFileMatch = clean.match(/^([a-h])x/);
      if (hasX || (fromFileMatch && fromFileMatch[1] !== destFile)) {
        const fromFile = fromFileMatch ? fromFileMatch[1] : (clean[0] !== destFile ? clean[0] : null);
        const sr = destRank - dir;
        if (fromFile && sr >= 1 && sr <= 8) {
          const fromSq = fromFile + sr;
          if (map[fromSq] === pawn) pawnCands.push({ fromSq, toSq, piece: pawn, promo });
        }
      } else {
        const sr = destRank - dir;
        if (sr >= 1 && sr <= 8) {
          const fromSq = destFile + sr;
          if (map[fromSq] === pawn) pawnCands.push({ fromSq, toSq, piece: pawn, promo });
          else {
            const sr2 = destRank - 2 * dir;
            if (sr2 >= 1 && sr2 <= 8) {
              const fromSq2 = destFile + sr2;
              if (map[fromSq2] === pawn) pawnCands.push({ fromSq: fromSq2, toSq, piece: pawn, promo });
            }
          }
        }
      }
    }

    {
      const targetTypes = elPiece && 'NBRQK'.includes(elPiece) ? [elPiece] : ['N', 'B', 'R', 'Q', 'K'];
      for (const t of targetTypes) {
        const target = isWhite ? t : t.toLowerCase();
        for (const [sq, p] of Object.entries(map)) {
          if (p !== target) continue;
          const sf = sq.charCodeAt(0) - 97;
          const sr = parseInt(sq[1], 10);
          const df = toSq.charCodeAt(0) - 97;
          const dr = parseInt(toSq[1], 10);
          if (sq === toSq) continue;
          if (pieceCanReach(t, sf, sr, df, dr, map)) {
            pieceCands.push({ fromSq: sq, toSq, piece: p, promo: null });
          }
        }
      }
    }

    const isCapture = clean.includes('x') || (map[toSq] && map[toSq].toLowerCase() !== mover);
    const filterCands = (cands) => {
      if (!cands.length) return cands;
      let f = cands;
      if (isCapture) {
        const cf = f.filter(c => {
          if (map[c.toSq] && map[c.toSq].toLowerCase() !== mover) return true;
          if ((c.piece === 'P' || c.piece === 'p') && c.fromSq[0] !== c.toSq[0]) return true;
          return false;
        });
        if (cf.length) f = cf;
      }
      let disamb = clean.slice(0, clean.length - 2).replace(/x|=/g, '');
      if (rawPieceMatch) disamb = disamb.slice(1);
      disamb = disamb.replace(/[♔♕♖♗♘♙♚♛♜♝♞♟]/g, '').trim();
      if (f.length > 1 && disamb) {
        const dFile = disamb.match(/[a-h]/);
        const dRank = disamb.match(/[1-8]/);
        const df = f.filter(c => {
          if (dFile && c.fromSq[0] !== dFile[0]) return false;
          if (dRank && c.fromSq[1] !== dRank[0]) return false;
          return true;
        });
        if (df.length) f = df;
      }
      return f;
    };

    const fPawn = filterCands(pawnCands);
    const fPiece = filterCands(pieceCands);

    let chosen = null;
    if (elPiece && 'NBRQK'.includes(elPiece)) chosen = fPiece[0] || fPawn[0];
    else if (hasPieceIcon) chosen = fPiece[0] || fPawn[0];
    else chosen = fPawn[0] || fPiece[0];
    if (!chosen) return null;

    const pieceLetter = chosen.piece.toLowerCase() === 'p' ? '' : chosen.piece.toUpperCase();
    const fromFilePrefix = chosen.piece.toLowerCase() === 'p' && map[toSq] ? chosen.fromSq[0] : '';
    const sanPretty = `${pieceLetter}${fromFilePrefix}${isCapture ? 'x' : ''}${toSq}${promo ? '=' + promo : ''}${suffix}`;
    return { fromSq: chosen.fromSq, toSq: chosen.toSq, piece: chosen.piece, promo: chosen.promo, san: sanPretty };
  }

  // ---------- Expected Points model (Chess.com Classification V2) ----------

  function cpToWinProbability(cp) {
    if (cp >= 10000) return 1;
    if (cp <= -10000) return 0;
    return 1 / (1 + Math.exp(-0.00368208 * cp));
  }

  function whiteAdvFromResult(result, sideToMove) {
    if (!result || result.scoreValue === undefined) return 0;
    if (result.scoreType === 'mate') {
      if (result.scoreValue === 0) return 0;
      return sideToMove === 'w'
        ? (result.scoreValue > 0 ? 10000 : -10000)
        : (result.scoreValue > 0 ? -10000 : 10000);
    }
    return result.scoreValue * (sideToMove === 'w' ? 1 : -1);
  }

  function expectedPointsForWhite(result, sideToMove) {
    if (!result || result.scoreValue === undefined) return 0.5;
    if (result.scoreType === 'mate') {
      const m = result.scoreValue;
      if (m === 0) return 0.5;
      return sideToMove === 'w' ? (m > 0 ? 1 : 0) : (m > 0 ? 0 : 1);
    }
    const cpWhite = result.scoreValue * (sideToMove === 'w' ? 1 : -1);
    return cpToWinProbability(cpWhite);
  }

  function classifyExpectedPoints(epLoss) {
    if (epLoss <= 0.001) return 'best';
    if (epLoss <= 0.02) return 'excellent';
    if (epLoss <= 0.05) return 'good';
    if (epLoss <= 0.10) return 'inaccuracy';
    if (epLoss <= 0.20) return 'mistake';
    return 'blunder';
  }

  function pieceValue(piece) {
    switch ((piece || '').toLowerCase()) {
      case 'p': return 1;
      case 'n': case 'b': return 3;
      case 'r': return 5;
      case 'q': return 9;
      default: return 0;
    }
  }

  function isSacrifice(fenBefore, fenAfter, fromSq, toSq, moverIsWhite) {
    const prevMap = fenBoardToMap(fenBefore);
    const nextMap = fenBoardToMap(fenAfter);
    const moved = prevMap[fromSq];
    if (!moved) return false;
    if (pieceValue(moved) < 3) return false;

    for (const [sq, p] of Object.entries(nextMap)) {
      if (!p) continue;
      const isEnemy = moverIsWhite ? (p === p.toLowerCase()) : (p === p.toUpperCase());
      if (!isEnemy) continue;
      if (canPieceReach(p, sq, toSq, nextMap)) return true;
    }
    return false;
  }

  function movedPieceCreatesThreat(fenAfter, toSq) {
    const map = fenBoardToMap(fenAfter);
    const piece = map[toSq];
    if (!piece) return false;
    const moverIsWhite = piece === piece.toUpperCase();
    for (const [sq, p] of Object.entries(map)) {
      if (!p) continue;
      const isEnemy = moverIsWhite ? (p === p.toLowerCase()) : (p === p.toUpperCase());
      if (!isEnemy) continue;
      if (p.toLowerCase() === 'q' || p.toLowerCase() === 'k') {
        if (canPieceReach(piece, toSq, sq, map)) return true;
      }
    }
    return false;
  }

  // ---------- Badge lifecycle ----------

  function removeBadgesOnSquare(sq) {
    if (!sq) return;
    const remaining = [];
    for (const badge of state.badges) {
      if (badge.dataset.sq === sq) {
        if (badge.parentNode) badge.parentNode.removeChild(badge);
      } else {
        remaining.push(badge);
      }
    }
    state.badges = remaining;
  }

  function removeBadge(badge) {
    if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
    const idx = state.badges.indexOf(badge);
    if (idx !== -1) state.badges.splice(idx, 1);
  }

  // ---------- Render ----------

  function gradeColor(grade) {
    const map = {
      brilliant: '#1baca6', great: '#5b9bd5', best: '#81b64c',
      excellent: '#96bc4b', good: '#95b776', book: '#a88865',
      tricky: '#8b7bd8', inaccuracy: '#f7c631', mistake: '#e58f2a',
      miss: '#ff7769', blunder: '#ca3431'
    };
    return map[grade] || '#888';
  }

  function renderEvalBar(whiteAdv) {
    const fill = document.getElementById('clr-eval-fill');
    const text = document.getElementById('clr-eval-text');
    if (!fill || !text) return;
    const clamped = Math.max(-1000, Math.min(1000, whiteAdv));
    const pct = 50 + (clamped / 1000) * 50;
    fill.style.width = pct + '%';
    fill.style.marginLeft = '0';
    fill.style.background = '#e8e8e8';
    text.textContent = (whiteAdv >= 0 ? '+' : '') + (clamped / 100).toFixed(2);
  }

  function renderMoveList() {
    const list = document.getElementById('clr-move-list');
    if (!list) return;
    list.innerHTML = state.moves.map((m, i) =>
      `<div class="clr-move-row"><span class="clr-move-san">${i + 1}. ${m.san}</span><span class="clr-grade" style="color:${gradeColor(m.grade)}">${m.grade.toUpperCase()}</span></div>`
    ).join('');
    list.scrollTop = list.scrollHeight;
  }

  function computeAccuracy(epLosses) {
    if (!epLosses.length) return 0;
    const avg = epLosses.reduce((a, b) => a + b, 0) / epLosses.length;
    return Math.max(0, Math.min(100, 100 * Math.exp(-avg * 4)));
  }

  function renderAccuracy() {
    const el = document.getElementById('clr-accuracy');
    if (!el) return;
    const w = computeAccuracy(state.accuracies.white);
    const b = computeAccuracy(state.accuracies.black);
    el.innerHTML = `<span>White ${w.toFixed(1)}%</span><span>Black ${b.toFixed(1)}%</span>`;
  }

  function placeGradeBadge(toSq, grade) {
    if (!CFG.showGrades || !toSq) return;
    let file = toSq.charCodeAt(0) - 97;
    let rank = 8 - parseInt(toSq[1], 10);

    const board = getBoardElement();
    if (!board) return;

    const rect = board.getBoundingClientRect();
    const flipped = board.classList.contains('flipped');
    if (flipped) { file = 7 - file; rank = 7 - rank; }

    const sqSize = rect.width / 8;
    const x = rect.left + file * sqSize;
    const y = rect.top + rank * sqSize;

    const meta = {
      brilliant:  { sym: '!!', bg: '#1baca6' },
      great:      { sym: '!',  bg: '#5b9bd5' },
      best:       { sym: '★',  bg: '#81b64c' },
      excellent:  { sym: '✓',  bg: '#96bc4b' },
      good:       { sym: '✓',  bg: '#95b776' },
      book:       { sym: '📖', bg: '#a88865' },
      tricky:     { sym: '!?', bg: '#8b7bd8' },
      inaccuracy: { sym: '?!', bg: '#f7c631' },
      mistake:    { sym: '?',  bg: '#e58f2a' },
      miss:       { sym: '✕',  bg: '#ff7769' },
      blunder:    { sym: '??', bg: '#ca3431' }
    };
    const info = meta[grade] || { sym: '?', bg: '#888' };

    const badge = document.createElement('div');
    badge.className = 'clr-badge';
    badge.dataset.sq = toSq;
    badge.textContent = info.sym;
    Object.assign(badge.style, {
      position: 'fixed',
      left: (x + sqSize * 0.04) + 'px',
      top: (y + sqSize * 0.04) + 'px',
      minWidth: (sqSize * 0.34) + 'px',
      height: (sqSize * 0.34) + 'px',
      padding: '0 3px',
      borderRadius: (sqSize * 0.17) + 'px',
      background: info.bg,
      color: '#fff',
      fontWeight: '900',
      fontSize: (sqSize * 0.2) + 'px',
      lineHeight: (sqSize * 0.34) + 'px',
      textAlign: 'center',
      pointerEvents: 'none',
      zIndex: '99998',
      boxShadow: '0 2px 6px rgba(0,0,0,0.6)',
      border: '2px solid rgba(255,255,255,0.85)'
    });
    document.body.appendChild(badge);
    state.badges.push(badge);

    setTimeout(() => {
      if (badge.parentNode) removeBadge(badge);
    }, 15000);
  }

  // ---------- Grading loop ----------

  async function gradeMove(raw, el, isLatest) {
    const fenBefore = state.lastFen;
    const [, turn] = fenBefore.split(' ');
    const mover = turn;
    const moverIsWhite = mover === 'w';

    let resolved = null;

    if (isLatest) {
      const domMap = getBoardMapFromDom();
      if (domMap) {
        const prevMap = fenBoardToMap(fenBefore);
        const diff = findMoveFromDiff(prevMap, domMap);
        if (diff) {
          const candFen = applyMoveToFen(fenBefore, diff.fromSq, diff.toSq, diff.promo);
          if (candFen) {
            const candBoard = candFen.split(' ')[0];
            const domBoard = mapToFenBoard(domMap);
            if (candBoard === domBoard) {
              resolved = {
                fromSq: diff.fromSq,
                toSq: diff.toSq,
                piece: diff.piece,
                promo: diff.promo,
                fen: candFen
              };
            }
          }
        }
      }
    }

    if (!resolved) {
      const fb = resolveFallback(fenBefore, raw, el);
      if (!fb) {
        console.warn('[CLR] could not resolve move:', raw);
        state.processedCount++;
        return;
      }
      const fenAfter = applyMoveToFen(fenBefore, fb.fromSq, fb.toSq, fb.promo);
      if (!fenAfter) {
        console.warn('[CLR] applyMoveToFen failed:', raw, fb);
        state.processedCount++;
        return;
      }
      resolved = { ...fb, fen: fenAfter };
    }

    const mapBefore = fenBoardToMap(fenBefore);
    const piece = mapBefore[resolved.fromSq];
    const isPawn = piece === 'P' || piece === 'p';
    const pieceLetter = isPawn ? '' : piece.toUpperCase();
    const isCapture = !!mapBefore[resolved.toSq] || (isPawn && resolved.fromSq[0] !== resolved.toSq[0]);
    const suffix = /[+#]$/.test(raw) ? raw[raw.length - 1] : '';
    let pretty;
    if (piece === 'K' && resolved.fromSq === 'e1' && resolved.toSq === 'g1') pretty = 'O-O' + suffix;
    else if (piece === 'K' && resolved.fromSq === 'e1' && resolved.toSq === 'c1') pretty = 'O-O-O' + suffix;
    else if (piece === 'k' && resolved.fromSq === 'e8' && resolved.toSq === 'g8') pretty = 'O-O' + suffix;
    else if (piece === 'k' && resolved.fromSq === 'e8' && resolved.toSq === 'c8') pretty = 'O-O-O' + suffix;
    else {
      const fromFilePrefix = isPawn && isCapture ? resolved.fromSq[0] : '';
      pretty = `${pieceLetter}${fromFilePrefix}${isCapture ? 'x' : ''}${resolved.toSq}${resolved.promo ? '=' + resolved.promo : ''}${suffix}`;
    }

    const fenAfter = resolved.fen;
    const sideAfter = fenAfter.split(' ')[1];

    const resultAfter = await ENGINE.evaluate(fenAfter);
    const whiteAdvAfter = whiteAdvFromResult(resultAfter, sideAfter);

    const epBefore = cpToWinProbability(state.lastWhiteAdv);
    const epAfter = expectedPointsForWhite(resultAfter, sideAfter);
    const epLoss = moverIsWhite
      ? Math.max(0, epBefore - epAfter)
      : Math.max(0, epAfter - epBefore);

    let grade = classifyExpectedPoints(epLoss);

    const playedUci = (resolved.fromSq + resolved.toSq + (resolved.promo ? resolved.promo.toLowerCase() : '')).toLowerCase();
    const engineBest = (resultAfter.best || '').toLowerCase();
    if (engineBest && playedUci === engineBest) grade = 'best';

    if (grade !== 'brilliant') {
      const losingToEqualOrWin = moverIsWhite
        ? (epBefore < 0.30 && epAfter >= 0.45)
        : (epBefore > 0.70 && epAfter <= 0.55);
      const equalToWin = moverIsWhite
        ? (epBefore >= 0.30 && epBefore <= 0.55 && epAfter > 0.65)
        : (epBefore <= 0.70 && epBefore >= 0.45 && epAfter < 0.35);

      if (grade === 'best' && (losingToEqualOrWin || equalToWin)) grade = 'great';
    }

    if (grade === 'best' || grade === 'excellent' || grade === 'great') {
      const sac = isSacrifice(fenBefore, fenAfter, resolved.fromSq, resolved.toSq, moverIsWhite);
      const notAlreadyWinning = moverIsWhite ? epBefore < 0.85 : epBefore > 0.15;
      const notBadAfter = moverIsWhite ? epAfter >= 0.45 : epAfter <= 0.55;
      if (sac && notAlreadyWinning && notBadAfter) grade = 'brilliant';
    }

    if (state.lastOpponentEpLoss >= 0.12 &&
        grade !== 'best' && grade !== 'great' && grade !== 'brilliant') {
      const moverStillNotWinning = moverIsWhite ? epAfter < 0.55 : epAfter > 0.45;
      const hadChance = moverIsWhite ? epBefore < 0.60 : epBefore > 0.40;
      if (moverStillNotWinning && hadChance) grade = 'miss';
    }

    if (grade === 'good' || grade === 'inaccuracy') {
      const check = /[+#]/.test(raw);
      const threat = movedPieceCreatesThreat(fenAfter, resolved.toSq);
      if ((check || threat) && epLoss >= 0.02 && epLoss <= 0.15) grade = 'tricky';
    }

    if (state.processedCount < 10 && epLoss <= 0.025 &&
        grade !== 'brilliant' && grade !== 'great' && grade !== 'tricky') {
      grade = 'book';
    }

    removeBadgesOnSquare(resolved.fromSq);

    state.moves.push({ san: pretty, grade, cp: whiteAdvAfter });
    state.accuracies[moverIsWhite ? 'white' : 'black'].push(epLoss);
    state.lastFen = fenAfter;
    state.lastWhiteAdv = whiteAdvAfter;
    state.lastOpponentEpLoss = epLoss;
    state.processedCount++;

    console.log('[CLR] graded', pretty, 'epLoss', epLoss.toFixed(4), 'grade', grade, 'eval', whiteAdvAfter);

    renderEvalBar(whiteAdvAfter);
    renderMoveList();
    renderAccuracy();
    placeGradeBadge(resolved.toSq, grade);

    const status = document.getElementById('clr-status');
    if (status) status.textContent = `${pretty} → ${grade} (${(epLoss * 100).toFixed(1)}%)`;
  }

  function tick() {
    if (!SITE || state.busy || !state.engineReady) return;
    const entries = getMoveElements();
    if (entries.length <= state.processedCount) return;

    state.busy = true;
    (async () => {
      try {
        while (state.processedCount < entries.length) {
          const idx = state.processedCount;
          const entry = entries[idx];
          const isLatest = idx === entries.length - 1;
          await gradeMove(entry.raw, entry.el, isLatest);
        }
      } catch (e) {
        console.warn('[CLR] queue error', e);
      } finally {
        state.busy = false;
      }
    })();
  }

  function mountOverlay() {
    if (document.getElementById('clr-root')) return;
    const root = document.createElement('div');
    root.id = 'clr-root';
    root.innerHTML = `
      <div id="clr-panel">
        <div id="clr-eval-bar-wrap">
          <div id="clr-eval-bar"><div id="clr-eval-fill"></div></div>
          <span id="clr-eval-text">0.00</span>
        </div>
        <div id="clr-accuracy"><span>White —</span><span>Black —</span></div>
        <div id="clr-move-list"></div>
        <div id="clr-status">waiting for moves…</div>
      </div>`;
    document.body.appendChild(root);
  }

  function boot() {
    if (!SITE) return;
    mountOverlay();
    console.log('[CLR] boot on', SITE);

    chrome.storage.local.get({ depth: 10, showBar: true, showGrades: true }, (cfg) => {
      Object.assign(CFG, cfg);
      const fastDepth = Math.min(cfg.depth || 10, 12);
      ENGINE.setDepth(fastDepth);
      ENGINE.init(fastDepth).then(async () => {
        const status = document.getElementById('clr-status');
        if (status) status.textContent = 'engine warming up…';
        const res = await ENGINE.evaluate(START_FEN);
        state.lastWhiteAdv = whiteAdvFromResult(res, 'w');
        state.engineReady = true;
        if (status) status.textContent = 'engine ready';
        console.log('[CLR] engine ready depth', fastDepth);
        tick();
      }).catch(e => console.warn('[CLR] init failed', e));
    });

    setInterval(tick, 250);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();