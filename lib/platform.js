'use strict';
// Everything that differs between Windows, macOS and Linux lives in this file.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const HOME = os.homedir();
const MIN_GIT = [2, 23];          // older than this cannot say which folder a branch is checked out in

// ---------- where Repo Map keeps its own files ----------
// REPOMAP_HOME moves all of it somewhere else (the tests use this so they never touch a real install).
function dataDir(platform = process.platform, env = process.env, home = HOME) {
  if (env.REPOMAP_HOME) return env.REPOMAP_HOME;
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local'), 'RepoMap');
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'RepoMap');
  return path.posix.join(env.XDG_DATA_HOME || path.posix.join(home, '.local', 'share'), 'repo-map');
}
function logPath(platform = process.platform, env = process.env, home = HOME) {
  if (!env.REPOMAP_HOME && platform === 'darwin') return path.posix.join(home, 'Library', 'Logs', 'RepoMap.log');
  return (platform === 'win32' ? path.win32 : path.posix).join(dataDir(platform, env, home), 'repo-map.log');
}

// ---------- paths ----------
// Show a path under the home folder as ~/... (or ~\... on Windows).
function tilde(p, home = HOME, win = WIN) {
  if (!p) return p;
  const same = (a, b) => (win ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (same(p, home)) return '~';
  const next = p[home.length];
  return same(p.slice(0, home.length), home) && (next === '/' || (win && next === '\\')) ? '~' + p.slice(home.length) : p;
}
// The reverse, for paths people type or paste. Windows "Copy as path" wraps the path in quotes, so those come off.
function expand(p, home = HOME) {
  p = String(p == null ? '' : p).trim().replace(/^"(.*)"$/, '$1').trim();
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
}
// Git on Windows reports paths with forward slashes; turn them back into the kind Windows itself uses.
const fromGit = p => (WIN && p ? path.win32.normalize(p) : p);
const sameName = (a, b) => (WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
const realCache = new Map();
function real(p) {
  let r = realCache.get(p);
  if (r === undefined) {
    try { r = fs.realpathSync.native(p); } catch { r = path.resolve(p); }
    if (realCache.size > 2000) realCache.clear();
    realCache.set(p, r);
  }
  return r;
}
// Do two paths point at the same folder, allowing for shortcuts (symlinks) and Windows ignoring upper/lower case?
function samePath(a, b) {
  if (!a || !b) return false;
  if (sameName(path.resolve(a), path.resolve(b))) return true;
  return sameName(real(a), real(b));
}
// A path written so it can be pasted into a terminal as one piece.
function shellQuote(p, win = WIN) {
  if (win) return `"${p}"`;
  return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

// ---------- folders never worth looking inside for repos ----------
const SKIP = {
  all: ['node_modules'],
  darwin: ['Library', 'Applications', 'Music', 'Movies', 'Pictures', 'Public'],
  win32: ['AppData', 'Application Data', 'Local Settings', 'Windows', 'Program Files', 'Program Files (x86)', 'ProgramData',
    'System Volume Information', 'Music', 'Videos', 'Pictures', 'Saved Games', 'Searches', 'Links', 'Contacts', 'Favorites', '3D Objects'],
  linux: ['snap', 'proc', 'sys', 'dev', 'lost+found'],
};
function skipper(extra = [], platform = process.platform) {
  const loose = platform === 'win32' || platform === 'darwin';
  const norm = s => (loose ? s.toLowerCase() : s);
  const set = new Set([...SKIP.all, ...(SKIP[platform] || SKIP.linux), ...extra].map(norm));
  return name => name.startsWith('.') || name.startsWith('$') || set.has(norm(name));
}

// ---------- finding programs ----------
function which(name, env = process.env) {
  for (const raw of String(env.PATH || env.Path || '').split(path.delimiter)) {
    const dir = raw.replace(/^"|"$/g, '');
    if (!dir) continue;
    const file = path.join(dir, WIN ? name + '.exe' : name);
    try { if (fs.statSync(file).isFile()) return file; } catch { /* keep looking */ }
  }
  return null;
}
const versionOrder = (a, b) => a.localeCompare(b, undefined, { numeric: true });

function gitCandidates(env = process.env) {
  const list = [];
  if (WIN) {
    for (const base of [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]) {
      if (base) list.push(path.join(base, 'Git', 'cmd', 'git.exe'));
    }
    if (env.USERPROFILE) list.push(path.join(env.USERPROFILE, 'scoop', 'shims', 'git.exe'));
    // GitHub Desktop carries its own copy of Git, which will do when no other is installed.
    if (env.LOCALAPPDATA) {
      const desktop = path.join(env.LOCALAPPDATA, 'GitHubDesktop');
      try {
        for (const d of fs.readdirSync(desktop).filter(n => n.startsWith('app-')).sort(versionOrder).reverse()) {
          list.push(path.join(desktop, d, 'resources', 'app', 'git', 'cmd', 'git.exe'));
        }
      } catch { /* GitHub Desktop is not installed */ }
    }
  } else {
    list.push('/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git');
    if (MAC) list.push('/Applications/GitHub Desktop.app/Contents/Resources/app/git/bin/git');
  }
  return list;
}
// On a Mac without Apple's developer tools, /usr/bin/git is a stand-in that pops up an "install tools?" window
// when run. Check for the tools first so Repo Map never causes that window.
let appleTools = null;
function appleToolsInstalled() {
  if (appleTools === null) {
    try { execFileSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore', timeout: 5000 }); appleTools = true; } catch { appleTools = false; }
  }
  return appleTools;
}
function findGit() {
  const tried = new Set();
  for (const file of [which('git'), ...gitCandidates()]) {
    if (!file || tried.has(file)) continue;
    tried.add(file);
    if (MAC && real(file) === '/usr/bin/git' && !appleToolsInstalled()) continue;
    try {
      const out = execFileSync(file, ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(out);
      if (m) return { path: file, version: [+m[1], +m[2], +(m[3] || 0)], text: m[0] };
    } catch { /* not a working Git: keep looking */ }
  }
  return null;
}
function findGh(env = process.env) {
  const list = [which('gh')];
  if (WIN) { for (const base of [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)']]) if (base) list.push(path.join(base, 'GitHub CLI', 'gh.exe')); }
  else list.push('/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh');
  for (const file of list) { try { if (file && fs.statSync(file).isFile()) return file; } catch { /* keep looking */ } }
  return null;
}
const atLeast = (v, min) => { for (let i = 0; i < min.length; i++) { if ((v[i] || 0) !== min[i]) return (v[i] || 0) > min[i]; } return true; };
// Is version a newer than version b? (plain x.y.z numbers)
function newer(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0), pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

// The environment every git command runs in: never wait for a typed answer, never pop up a sign-in window,
// never take locks that could get in the way of other tools, and always answer in plain English so the
// replies can be read reliably.
function gitEnv(env = process.env) {
  const out = { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', NO_COLOR: '1' };
  // A program started at login gets a very short list of places to look for other programs; add the usual ones.
  if (!WIN) out.PATH = [...new Set([...String(env.PATH || '/usr/bin:/bin').split(':'), '/opt/homebrew/bin', '/usr/local/bin'])].filter(Boolean).join(':');
  return out;
}

// The Node.js to start at login. The exact file running now can disappear when Node is upgraded
// (Homebrew and version managers keep each version in its own folder), so prefer the stable
// name found on the PATH when it is the same program.
function stableNode() {
  const exact = process.execPath;
  const onPath = which('node');
  if (onPath && !/fnm_multishells/i.test(onPath)) {
    try { if (fs.realpathSync(onPath) === fs.realpathSync(exact)) return onPath; } catch { /* fall through */ }
  }
  return exact;
}

function openBrowser(url) {
  const [cmd, args] = WIN ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] : MAC ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* no browser to open: the address is printed anyway */ }
}

module.exports = {
  WIN, MAC, HOME, MIN_GIT, dataDir, logPath, tilde, expand, fromGit, sameName, samePath, shellQuote, skipper,
  which, gitCandidates, findGit, findGh, atLeast, newer, gitEnv, stableNode, openBrowser,
};
