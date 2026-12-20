# Chess Live Review

Browser extension: live move grades, eval bar, accuracy overlay for chess.com and lichess.

## Install

1. `chrome://extensions`
2. Developer Mode on
3. Load unpacked
4. Point at this folder
5. Open a chess.com or lichess game

## Files

- `manifest.json`
- `popup.html` / `popup.js` — settings (depth, toggles)
- `overlay.css` — panel styling
- `content.js` — game state scraping, move classification, overlay
- `engine/bridge.js` — Stockfish WASM worker wrapper
- `engine/stockfish.worker.js` + `engine/stockfish.wasm` — downloaded engine

## Notes

- Engine runs locally in a WebWorker.
- DOM selectors target current chess.com/lichess markup. If the panel sits at
  "waiting for moves…", the selectors in `content.js` need updating against
  the live DOM.
- Accuracy uses an `exp(-avg/800)` approximation, not chess.com's curve.
