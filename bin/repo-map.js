#!/usr/bin/env node
'use strict';
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';

if (Number(process.versions.node.split('.')[0]) < 20) {
  console.error(`Repo Map needs Node.js 20 or newer, and this computer has ${process.versions.node}.\nGet the current version from https://nodejs.org and try again.`);
  process.exit(1);
}

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const P = require('../lib/platform');
const config = require('../lib/config');
const autostart = require('../lib/autostart');
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
const SELF = path.join(ROOT, 'bin', 'repo-map.js');
const CMD = `npx ${pkg.name}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const say = (...a) => console.log(...a);
function fail(message) { console.error(message); process.exit(1); }

const HELP = `Repo Map ${pkg.version}
A live dashboard of every Git repo on this computer and how it compares with GitHub.

  ${CMD}               Start it and open the dashboard. Leave the window open; Ctrl+C stops it.
  ${CMD} install       Keep a copy and start it by itself every time you log in.
  ${CMD} uninstall     Stop it and remove everything "install" added.
  ${CMD} open          Open the dashboard in your browser (starting it in the background if needed).
  ${CMD} stop          Stop it for now.
  ${CMD} status        Show what Repo Map found on this computer. Useful when asking for help.

Options
  --port <number>      Use a different port (the default is ${config.DEFAULTS.port}).
  --root <folder>      Look for repos in this folder instead of the saved ones. Can be given more than once.
  --no-open            Do not open the browser.
`;

function parseArgs(argv) {
  const o = { cmd: null, port: null, roots: [], open: true, quiet: false, bad: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => (a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i]);
    if (a === '-h' || a === '--help' || a === 'help') o.cmd = 'help';
    else if (a === '-v' || a === '--version' || a === 'version') o.cmd = 'version';
    else if (a === '--port' || a.startsWith('--port=')) {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1 || n > 65535) o.bad = '--port needs a number between 1 and 65535.'; else o.port = n;
    } else if (a === '--root' || a.startsWith('--root=')) {
      const v = value();
      if (!v) o.bad = '--root needs a folder after it.'; else o.roots.push(v);
    } else if (a === '--no-open') o.open = false;
    else if (a === '--quiet') { o.quiet = true; o.open = false; }
    else if (a.startsWith('-')) o.bad = `Repo Map does not know the option ${a}`;
    else if (!o.cmd) o.cmd = a;
    else o.bad = `Unexpected extra word: ${a}`;
  }
  return o;
}

// ---------- talking to a Repo Map that is already running ----------
function pidNote() { try { return JSON.parse(fs.readFileSync(autostart.paths().pid, 'utf8')); } catch { return null; } }
function portFor(o) {
  const envPort = Number(process.env.REPOMAP_PORT);
  if (o.port) return o.port;
  if (Number.isInteger(envPort) && envPort > 0) return envPort;
  const note = pidNote();
  return (note && note.port) || config.load().port;
}
const urlFor = port => `http://localhost:${port}`;

// Is anything answering on the port, and is it Repo Map?
function ping(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/state', timeout: 2500 }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(text); } catch { /* something else lives on this port */ }
        const ours = !!j && Array.isArray(j.repos) && !!j.timing;
        resolve({ up: true, ours, pid: ours && Number.isInteger(j.pid) ? j.pid : null, state: ours ? j : null });
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ up: false, ours: false, pid: null, state: null }));
  });
}
async function waitFor(port, wantUp, ms) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const s = await ping(port);
    if (wantUp ? s.ours : !s.up) return true;
    await sleep(250);
  }
  return false;
}
// Stops the running copy. It is only ever stopped when the process answering on the port is the same one
// Repo Map itself wrote down when it started.
async function stopRunning(port) {
  const s = await ping(port), note = pidNote();
  if (!s.ours || !s.pid || !note || note.pid !== s.pid) return false;
  try { process.kill(s.pid, 'SIGTERM'); } catch { return false; }
  return waitFor(port, false, 8000);
}

// ---------- starting ----------
// Keep the log from growing for ever: past 2 MB, only the most recent part is kept.
function trimLog(file) {
  try {
    const size = fs.statSync(file).size;
    if (size < 2 * 1024 * 1024) return;
    const keep = 256 * 1024, buf = Buffer.alloc(keep), fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, keep, size - keep); fs.closeSync(fd);
    fs.writeFileSync(file, buf.subarray(buf.indexOf(10) + 1));
  } catch { /* no log yet */ }
}
// Start a server that keeps running after this command has finished, with no window of its own.
function launchInBackground(script, o) {
  const logFile = P.logPath();
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  trimLog(logFile);
  const out = fs.openSync(logFile, 'a');
  const args = [script, 'serve'];
  if (o.port) args.push('--port', String(o.port));
  for (const r of o.roots) args.push('--root', r);
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', out, out], windowsHide: true, cwd: P.HOME });
  child.on('error', () => {});
  child.unref();
  fs.closeSync(out);
}
const portBusy = port => `Another program on this computer is already using port ${port}.\nPick a different one, for example:  ${CMD} --port ${port + 1}`;

async function serve(o, foreground) {
  const port = portFor(o);
  if (foreground) {
    const s = await ping(port);
    if (s.ours) { say(`Repo Map is already running: ${urlFor(port)}`); if (o.open) P.openBrowser(urlFor(port)); return; }
    if (s.up) fail(portBusy(port));
  } else trimLog(P.logPath());
  const server = require('../lib/server');
  let started;
  try { started = await server.start({ port: o.port, roots: o.roots }); }
  catch (e) {
    if (e && e.code === 'EADDRINUSE') {
      // Started by the system at login while a copy is already running: that is fine, not a failure.
      if (!foreground) { say(`Port ${port} is already in use; Repo Map may already be running.`); process.exit(0); }
      fail(portBusy(port));
    }
    throw e;
  }
  if (!foreground) return;
  say(`\n  Repo Map is running:  ${started.url}\n`);
  say('  Leave this window open while you use it. Press Ctrl+C to stop.');
  if (!autostart.status().installed) say(`  To have it start by itself whenever you log in:  ${CMD} install`);
  say('');
  if (o.open) P.openBrowser(started.url);
}

async function startBackground(o) {
  const port = portFor(o), url = urlFor(port);
  const s = await ping(port);
  if (!s.ours) {
    if (s.up) { if (o.quiet) return; fail(portBusy(port)); }
    launchInBackground(SELF, o);
    if (o.quiet) return;                         // at login: start it and get out of the way
    if (!(await waitFor(port, true, 20000))) fail(`Repo Map did not start. The reason should be at the end of this file:\n  ${P.logPath()}`);
  }
  if (!o.quiet) say(`Repo Map is running in the background: ${url}\nStop it with:  ${CMD} stop`);
  if (o.open) P.openBrowser(url);
}

// ---------- install / uninstall ----------
async function install(o) {
  // A port or folders given here become the saved settings, because the copy that starts at login reads those.
  const patch = {};
  if (o.port) patch.port = o.port;
  if (o.roots.length) {
    patch.roots = o.roots.map(r => path.resolve(P.expand(r)));
    for (const dir of patch.roots) { try { if (!fs.statSync(dir).isDirectory()) throw new Error(); } catch { fail(`There is no folder at ${dir}`); } }
  }
  if (Object.keys(patch).length) config.save(patch);
  const port = o.port || config.load().port;
  const before = await ping(portFor(o));
  if (before.up && !before.ours) fail(portBusy(portFor(o)));
  if (before.ours) await stopRunning(portFor(o));      // an older copy with no note of itself is stopped by the system below
  const done = autostart.install(ROOT);
  if (!done.managed) launchInBackground(done.script, { port: null, roots: [] });
  const up = await waitFor(port, true, 25000);
  const t = p => P.tilde(p);
  say(up ? `\n  Repo Map is installed and running:  ${urlFor(port)}` : `\n  Repo Map is installed, but it has not answered yet. Give it a moment, then open ${urlFor(port)}\n  If it stays quiet, the reason should be at the end of the log below.`);
  say('  It will start by itself every time you log in.\n');
  say(`    Its own copy of the program   ${t(done.app)}`);
  say(`    What starts it at login       ${t(done.item)}`);
  say(`    Log                           ${t(done.log)}`);
  if (P.MAC && done.managed) say('\n  macOS may show a notice that "node" was added as a background item. That is Repo Map.');
  say(`\n  To remove all of it:  ${CMD} uninstall\n`);
  if (up && o.open) P.openBrowser(urlFor(port));
  if (!up) process.exitCode = 1;
}

async function uninstall(o) {
  const port = portFor(o);
  await stopRunning(port);
  const removed = autostart.uninstall();
  if (autostart.managed()) await waitFor(port, false, 5000);
  if (!removed.length) return say('Repo Map was not installed, so there was nothing to remove.');
  say('Repo Map has been stopped and removed. Deleted:');
  for (const f of removed) say('  ' + P.tilde(f));
  say('Your repos were not touched.');
}

async function status(o) {
  const port = portFor(o), s = await ping(port), git = P.findGit(), auto = autostart.status();
  const row = (k, v) => say(`  ${(k + ':').padEnd(18)}${v}`);
  say(`Repo Map ${pkg.version}`);
  row('Computer', `${process.platform} ${process.arch}`);
  row('Node.js', process.version);
  row('Git', git ? `${git.text}  (${P.tilde(git.path)})${P.atLeast(git.version, P.MIN_GIT) ? '' : `  too old: ${P.MIN_GIT.join('.')} or newer is needed`}` : 'not found');
  row('Running', s.ours ? `yes, at ${urlFor(port)}` : s.up ? `no (something else is using port ${port})` : 'no');
  row('Starts at login', auto.installed ? 'yes' : `no  (turn on with: ${CMD} install)`);
  if (s.state && s.state.github) {
    const g = s.state.github;
    row('GitHub', g.ok ? `signed in as ${g.login}, using ${g.source}` : g.error ? `problem: ${g.error}` : g.signedIn ? 'checking' : 'no sign-in found');
    row('Repo folders', String(s.state.totals && s.state.totals.folders != null ? s.state.totals.folders : 0));
    row('Pull button', s.state.settings && s.state.settings.allowPull ? 'on' : 'off');
    if (s.state.settings) row('Looking in', s.state.settings.roots.map(r => r.display + (r.ok ? '' : ' (cannot be read)')).join(', '));
  } else row('Looking in', config.load().roots.join(', '));
  row('Settings file', P.tilde(config.file()) + (config.exists() ? '' : '  (not created yet: defaults in use)'));
  row('Log', P.tilde(P.logPath()));
}

// ---------- main ----------
(async () => {
  const o = parseArgs(process.argv.slice(2));
  if (o.bad) fail(`${o.bad}\n\n${HELP}`);
  switch (o.cmd || 'run') {
    case 'help': return say(HELP);
    case 'version': return say(pkg.version);
    case 'run': return serve(o, true);
    case 'serve': return serve(o, false);
    case 'start': return startBackground(o);
    case 'open': return startBackground({ ...o, open: true });
    case 'stop': {
      const port = portFor(o), s = await ping(port);
      if (!s.ours) return say('Repo Map is not running.');
      if (await stopRunning(port)) return say('Repo Map has stopped.' + (autostart.status().installed ? ' It will start again the next time you log in.' : ''));
      return fail(`Repo Map did not stop. If it was started in a terminal window, press Ctrl+C there.`);
    }
    case 'install': return install(o);
    case 'uninstall': return uninstall(o);
    case 'status': return status(o);
    default: return fail(`Repo Map does not know the command "${o.cmd}".\n\n${HELP}`);
  }
})().catch(e => fail(`Repo Map stopped with an error: ${e && e.stack ? e.stack : e}`));
