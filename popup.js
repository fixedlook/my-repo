'use strict';

const depthEl = document.getElementById('depth');
const barEl = document.getElementById('showBar');
const gradesEl = document.getElementById('showGrades');
const statusEl = document.getElementById('save-status');

function normalizedDepth() {
  const parsed = Number.parseInt(depthEl.value, 10);
  return Math.max(8, Math.min(22, Number.isFinite(parsed) ? parsed : 12));
}

chrome.storage.local.get({ depth: 12, showBar: true, showGrades: true }, config => {
  depthEl.value = Math.max(8, Math.min(22, Number.parseInt(config.depth, 10) || 12));
  barEl.checked = config.showBar !== false;
  gradesEl.checked = config.showGrades !== false;
});

function save() {
  const depth = normalizedDepth();
  depthEl.value = depth;
  chrome.storage.local.set({
    depth,
    showBar: barEl.checked,
    showGrades: gradesEl.checked
  }, () => {
    if (chrome.runtime.lastError) {
      statusEl.textContent = 'Could not save settings.';
      statusEl.dataset.error = 'true';
      return;
    }
    statusEl.textContent = 'Saved. Refresh the game to apply.';
    statusEl.dataset.error = 'false';
  });
}

depthEl.addEventListener('change', save);
barEl.addEventListener('change', save);
gradesEl.addEventListener('change', save);
