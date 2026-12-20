'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

test('manifest is BOM-free JSON and every referenced extension file exists', () => {
  const manifestPath = path.join(root, 'manifest.json');
  const bytes = fs.readFileSync(manifestPath);
  assert.equal(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, false);
  const manifest = JSON.parse(bytes.toString('utf8'));
  assert.equal(manifest.manifest_version, 3);

  const scripts = manifest.content_scripts.flatMap(entry => entry.js || []);
  assert.deepEqual(scripts, [
    'vendor/chess.js', 'core.js', 'engine/bridge.js', 'content.js'
  ]);
  const resources = manifest.web_accessible_resources.flatMap(entry => entry.resources);
  for (const relative of [...scripts, ...resources, 'overlay.css', 'popup.html', 'popup.js']) {
    assert.equal(fs.existsSync(path.join(root, relative)), true, `${relative} is missing`);
  }
});

test('runtime JavaScript and vendored dependency are BOM-free', () => {
  for (const relative of [
    'core.js', 'content.js', 'engine/bridge.js', 'popup.js', 'vendor/chess.js'
  ]) {
    const bytes = fs.readFileSync(path.join(root, relative));
    assert.equal(bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, relative);
  }
  assert.ok(fs.statSync(path.join(root, 'vendor', 'chess.js')).size < 100000);
  assert.ok(fs.statSync(path.join(root, 'engine', 'stockfish.wasm')).size > 1000000);
});

test('popup and content defaults use the same depth and bounds', () => {
  const popup = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
  const content = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  assert.match(popup, /depth: 12/);
  assert.match(popup, /Math\.max\(8, Math\.min\(22/);
  assert.match(content, /depth: 12/);
  assert.match(content, /Math\.max\(8, Math\.min\(22/);
  assert.doesNotMatch(content, /Math\.min\(cfg\.depth \|\| 10, 12\)/);
});
