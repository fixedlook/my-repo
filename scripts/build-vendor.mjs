import { copyFile } from 'node:fs/promises';
import { build } from 'esbuild';

const version = '1.4.0';

await build({
  stdin: {
    contents: `
      import { Chess, DEFAULT_POSITION, validateFen } from 'chess.js';
      const api = { Chess, DEFAULT_POSITION, validateFen };
      globalThis.ChessJS = api;
    `,
    resolveDir: process.cwd(),
    sourcefile: 'chess-browser.js',
    loader: 'js'
  },
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2020',
  legalComments: 'eof',
  banner: {
    js: `/*! chess.js ${version} | BSD-2-Clause | https://github.com/jhlywa/chess.js */`
  },
  footer: {
    js: "if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.ChessJS;"
  },
  outfile: 'vendor/chess.js'
});

await copyFile('node_modules/chess.js/LICENSE', 'vendor/chess.LICENSE.txt');
console.log(`Built vendor/chess.js from chess.js ${version}`);
