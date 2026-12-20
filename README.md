# Chess Live Review

A Manifest V3 browser extension for local move grades, an evaluation bar, and
accuracy estimates on chess.com and lichess. Stockfish runs in a Web Worker;
positions are never sent to an analysis service.

## Install

1. Open `chrome://extensions`.
2. Enable **Developer Mode**.
3. Choose **Load unpacked** and select this directory.
4. Open or refresh a standard chess game on chess.com or lichess.

No npm install, build step, account, or network download is required to load the
extension. The Stockfish WASM and the browser bundle of chess.js are included.

## Settings

The popup controls the eval bar, move grades, and engine depth (8–22, default
12). Refresh the game after changing settings. Deeper searches take longer.

## How the review is calculated

- Moves are replayed as legal SAN with chess.js. Castling, en passant,
  promotion, disambiguation, check/mate, and FEN clocks are handled by the rules
  library rather than by board-DOM diffs.
- Every played move uses before- and after-position analyses at the same depth.
  The after-position is cached and reused as the next before-position.
- `bestmove` comes from the **before** position. UCI scores and WDL are converted
  from the side-to-move perspective to White's perspective.
- When available, Stockfish WDL supplies expected score:
  `win + draw / 2`. The centipawn fallback is
  `1 / (1 + exp(-0.00368208 * cp))`; it is an expected-score approximation, not
  a literal win probability. Mate and terminal draw scores are handled directly.
- The eval bar shows White's expected score, not a linear centipawn clamp.

Grades use expected-score loss from the mover's perspective:

| Grade | Meaning |
| --- | --- |
| Best | The played UCI move matches the before-position engine `bestmove` |
| Excellent | Loss ≤ 0.02 |
| Good | Loss ≤ 0.05 |
| Inaccuracy | Loss ≤ 0.10 |
| Mistake | Loss ≤ 0.20 |
| Blunder | Loss > 0.20 |
| Miss | A conservative missed-win case: at least 0.90 before, at least 0.70 after, and loss ≥ 0.20 |

Move accuracy applies the [Lichess-published accuracy
curve](https://lichess.org/page/accuracy) to the expected-score drop. Game
accuracy is the harmonic mean of that side's move accuracies, so a single severe
blunder is not hidden by an arithmetic average. A side with no analysed moves
shows `—`, not 0%. These values are depth-dependent estimates and do **not**
claim to reproduce chess.com's or lichess.org's complete review algorithms.

## Files

- `manifest.json` — extension registration and local resource permissions
- `popup.html` / `popup.js` — settings
- `content.js` — site DOM adapters, review session, and overlay
- `core.js` — legal move replay and pure scoring/accuracy functions
- `engine/bridge.js` — Stockfish worker lifecycle and UCI parser
- `engine/stockfish.js` / `engine/stockfish.wasm` — local Stockfish 18 Lite
- `vendor/chess.js` — bundled chess.js 1.4.0; license in `vendor/`
- `overlay.css` — panel and badge styling
- `tests/` — unit, DOM integration, manifest, and real-WASM tests

## Development

```sh
npm ci                 # test/build dependencies only
npm run check          # JavaScript syntax checks
npm test               # includes a real Stockfish WASM protocol test
```

The committed vendor bundle means `npm ci` is not needed for extension use. After
changing the pinned chess.js version, run `npm run build:vendor` and review the
generated diff.

## Limits

The review currently targets the main move list of standard games that start
from the normal initial position. Chess960, variants, custom-FEN games, and
sideline variations are not replayed. Site markup changes can require updates to
the selectors in `content.js`.

Stockfish is GPLv3; chess.js is BSD-2-Clause. This project is not affiliated with
chess.com, lichess.org, or Stockfish.
