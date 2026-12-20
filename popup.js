const depthEl = document.getElementById('depth');
const barEl = document.getElementById('showBar');
const gradesEl = document.getElementById('showGrades');

chrome.storage.local.get({ depth: 14, showBar: true, showGrades: true }, (cfg) => {
  depthEl.value = cfg.depth;
  barEl.checked = cfg.showBar;
  gradesEl.checked = cfg.showGrades;
});

function save() {
  chrome.storage.local.set({
    depth: Math.max(8, Math.min(22, parseInt(depthEl.value, 10) || 14)),
    showBar: barEl.checked,
    showGrades: gradesEl.checked
  });
}

depthEl.addEventListener('change', save);
barEl.addEventListener('change', save);
gradesEl.addEventListener('change', save);
