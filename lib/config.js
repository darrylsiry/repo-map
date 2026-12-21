'use strict';
// Settings. Only what the person has changed is written to config.json; everything else uses the defaults below.
const fs = require('node:fs');
const path = require('node:path');
const { dataDir } = require('./platform');

const DEFAULTS = Object.freeze({
  port: 4517,
  roots: ['~'],            // where to look for repos
  maxDepth: 6,             // how many folders deep to look
  skipDirs: [],            // extra folder names never worth looking inside
  allowPull: false,        // the Pull button: off until switched on in Settings
  updateCheck: true,       // once a day, ask whether a newer Repo Map exists
  localSeconds: 20,        // how often to re-read the repos on this computer
  githubSeconds: 60,       // how often to ask GitHub what changed
  fetchMinutes: 10,        // fetch every repo at least this often, even if GitHub looks unchanged
  discoverMinutes: 5,      // how often to look for new repo folders
});

const file = () => path.join(dataDir(), 'config.json');
const exists = () => fs.existsSync(file());

function read() {
  try {
    const j = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}

// Turn whatever is in the file into settings that are safe to use: wrong types and silly values fall back to the defaults.
function clean(raw) {
  const c = { ...DEFAULTS, roots: [...DEFAULTS.roots], skipDirs: [] };
  const num = (key, min, max) => { const v = Number(raw[key]); if (raw[key] != null && Number.isFinite(v) && v >= min && v <= max) c[key] = Math.round(v); };
  num('port', 1, 65535); num('maxDepth', 1, 12);
  num('localSeconds', 5, 3600); num('githubSeconds', 30, 3600); num('fetchMinutes', 1, 1440); num('discoverMinutes', 1, 1440);
  const list = key => (Array.isArray(raw[key]) ? raw[key].filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()).slice(0, 30) : null);
  const roots = list('roots'); if (roots && roots.length) c.roots = roots;
  const skips = list('skipDirs'); if (skips) c.skipDirs = skips;
  if (typeof raw.allowPull === 'boolean') c.allowPull = raw.allowPull;
  if (typeof raw.updateCheck === 'boolean') c.updateCheck = raw.updateCheck;
  return c;
}

const load = () => clean(read());

function save(patch) {
  const next = { ...read(), ...patch };
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = file() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  fs.renameSync(tmp, file());
  return clean(next);
}

module.exports = { DEFAULTS, file, exists, clean, load, save };
