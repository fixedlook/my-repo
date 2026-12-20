# QuietSquare Review

[Download the packaged extension](./quietsquare-review.zip)

A lightweight Chrome Manifest V3 extension that adds a local evaluation bar, an estimated move grade, an engine top move, and an accuracy estimate to Chess.com **analysis, game-review, and computer-bot practice** boards. In bot practice the panel updates as moves are played; in reviews, step through the moves to see grades. The grade badge appears beside the piece that made the move.

The extension runs Stockfish locally in a Web Worker. It does not call Chess.com's private APIs, upload positions, or claim to reproduce Chess.com's proprietary grading or accuracy formula. Grades and accuracy are transparent approximations based on a depth-10 Stockfish search and centipawn loss. “Brilliant” is a heuristic (best engine move plus an apparent sound sacrifice), not Chess.com's official classification.

It deliberately does not activate on live or daily games against human opponents; bot-practice pages are supported.

## Install in Chrome

1. Download or clone this repository.
2. Open `chrome://extensions` and switch on **Developer mode**.
3. Choose **Load unpacked** and select the `extension/` directory.
4. Open a Chess.com analysis or game-review page. Step through the moves to see grades update.

The turn selector in the panel lets you correct the side to move if the board is loaded at a position where Chess.com does not expose it. Position changes are detected from the rendered board; the extension analyzes the current review position and the immediately preceding observed position.

## Engine and license

The bundled single-threaded Stockfish.js 17.1 lite build is distributed under GPLv3. The license and upstream author credits are included at `extension/vendor/Stockfish-LICENSE.txt` and `extension/vendor/Stockfish-AUTHORS.txt`. Corresponding source for this exact engine release is available at [nmrugg/stockfish.js v17.1.0](https://github.com/nmrugg/stockfish.js/tree/v17.1.0); the project incorporates the Stockfish source and NNUE networks. No other runtime dependencies are used.

## Notes

- The engine uses one thread, a 48 MB hash, and a fixed search depth of 10 to keep browser resource use modest.
- Accuracy is an illustrative average of per-move estimates for observed review positions; it is not the Chess.com accuracy score.
- If the page starts in the middle of a game and Chess.com exposes no turn indicator, use the panel’s turn selector to set it before stepping through moves.
