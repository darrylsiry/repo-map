'use strict';
/*
 * Starting Repo Map by itself at login.
 *
 * `install` keeps its own copy of the program (so it keeps working after the download is cleaned away) and adds
 * one small, readable file that the system runs at login:
 *   macOS    ~/Library/LaunchAgents/local.repo-map.plist
 *   Windows  the Startup folder:  Repo Map.cmd
 *   Linux    ~/.config/autostart/repo-map.desktop
 * `uninstall` removes exactly the files this created and nothing else.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const P = require('./platform');

const LABEL = 'local.repo-map';
const PARTS = ['bin', 'lib', 'public', 'package.json', 'README.md', 'LICENSE'];     // what the kept copy is made of
// REPOMAP_AUTOSTART_DIR puts the login file somewhere harmless and skips telling the system about it (for tests).
const testDir = () => process.env.REPOMAP_AUTOSTART_DIR || null;

function itemPath() {
  if (P.WIN) return path.join(testDir() || path.join(process.env.APPDATA || path.join(P.HOME, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'), 'Repo Map.cmd');
  if (P.MAC) return path.join(testDir() || path.join(P.HOME, 'Library', 'LaunchAgents'), LABEL + '.plist');
  return path.join(testDir() || path.join(process.env.XDG_CONFIG_HOME || path.join(P.HOME, '.config'), 'autostart'), 'repo-map.desktop');
}
function paths() {
  const data = P.dataDir();
  return { data, app: path.join(data, 'app'), script: path.join(data, 'app', 'bin', 'repo-map.js'), item: itemPath(), log: P.logPath(), pid: path.join(data, 'repo-map.pid') };
}

// ---------- the three login files (plain text, so anyone can read what they do) ----------
const xml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function plistText({ node, script, log, pathEnv }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(script)}</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(pathEnv)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}
function cmdText({ node, script }) {
  const pct = s => String(s).replace(/%/g, '%%');
  return [
    '@echo off',
    'rem Repo Map: starts the dashboard quietly when you log in.',
    'rem To stop that, delete this file or run:  npx repo-map uninstall',
    'chcp 65001 >nul',
    `set "REPO_MAP_NODE=${pct(node)}"`,
    'if not exist "%REPO_MAP_NODE%" set "REPO_MAP_NODE=node"',
    `"%REPO_MAP_NODE%" "${pct(script)}" start --quiet`,
    '',
  ].join('\r\n');
}
function desktopText({ node, script }) {
  const q = s => '"' + String(s).replace(/(["`$\\])/g, '\\$1').replace(/%/g, '%%') + '"';
  return `[Desktop Entry]
Type=Application
Name=Repo Map
Comment=Starts the Repo Map dashboard when you log in
Exec=${q(node)} ${q(script)} start --quiet
NoDisplay=true
X-GNOME-Autostart-enabled=true
`;
}

// ---------- installing ----------
function copyTree(from, to) {
  const st = fs.statSync(from);
  if (st.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) copyTree(path.join(from, name), path.join(to, name));
  } else if (st.isFile()) fs.copyFileSync(from, to);
}

const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function launchctl(args) {
  try { execFileSync('/bin/launchctl', args, { stdio: 'ignore', timeout: 15000 }); return true; } catch { return false; }
}
const domain = () => `gui/${process.getuid()}`;
const managed = () => P.MAC && !testDir();        // macOS starts and stops it for us

// Copies the program into place and writes the login file. Returns what it did; the caller starts the server.
function install(source) {
  const p = paths();
  if (!P.samePath(source, p.app)) {
    const fresh = p.app + '.new';
    fs.rmSync(fresh, { recursive: true, force: true });
    fs.mkdirSync(fresh, { recursive: true });
    for (const part of PARTS) if (fs.existsSync(path.join(source, part))) copyTree(path.join(source, part), path.join(fresh, part));
    fs.rmSync(p.app, { recursive: true, force: true });
    fs.renameSync(fresh, p.app);
  }
  const node = P.stableNode();
  const text = P.WIN ? cmdText({ node, script: p.script })
    : P.MAC ? plistText({ node, script: p.script, log: p.log, pathEnv: P.gitEnv().PATH })
    : desktopText({ node, script: p.script });
  fs.mkdirSync(path.dirname(p.item), { recursive: true });
  fs.writeFileSync(p.item, text);
  let started = false;
  if (managed()) {
    fs.mkdirSync(path.dirname(p.log), { recursive: true });
    launchctl(['bootout', `${domain()}/${LABEL}`]);
    // The old copy can take a moment to let go; try a few times before giving up.
    for (let i = 0; i < 6 && !started; i++) { started = launchctl(['bootstrap', domain(), p.item]); if (!started) sleepSync(700); }
  }
  return { ...p, node, started, managed: managed() };
}

function uninstall() {
  const p = paths();
  if (managed()) launchctl(['bootout', `${domain()}/${LABEL}`]);
  const removed = [];
  const drop = (file, opts) => { if (fs.existsSync(file)) { fs.rmSync(file, { force: true, ...opts }); removed.push(file); } };
  drop(p.item);
  drop(p.app, { recursive: true });
  drop(p.app + '.new', { recursive: true });
  for (const name of ['config.json', 'config.json.tmp', 'github-token', 'repo-map.pid', 'repo-map.log']) drop(path.join(p.data, name));
  drop(p.log);
  try { fs.rmdirSync(p.data); } catch { /* something else is in there: leave it */ }
  return removed;
}

function status() {
  const p = paths();
  return { installed: fs.existsSync(p.item) && fs.existsSync(p.script), item: p.item, script: p.script, managed: managed() };
}

module.exports = { LABEL, paths, itemPath, plistText, cmdText, desktopText, install, uninstall, status, managed };
