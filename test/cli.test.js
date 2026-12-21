'use strict';
// The commands people type: install, status, stop, start, uninstall. The login file is written into a
// temporary folder and the system is never told about it, so this cannot affect a real login.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const H = require('./helpers');
const pkg = require('../package.json');

let base, home, env, port;
before(async () => {
  base = H.tempDir('cli-repos'); home = H.tempDir('cli-home');
  H.makeRepos(base);
  port = await H.freePort();
  env = { REPOMAP_HOME: home, REPOMAP_AUTOSTART_DIR: path.join(home, 'login-items') };
});
after(async () => { await H.cli(['stop', '--port', String(port)], env); await H.sleep(300); H.remove(base); H.remove(home); });

const up = async () => { try { const s = await H.state(port); return !!(s && s.app); } catch { return false; } };
const loginFile = () => { const dir = env.REPOMAP_AUTOSTART_DIR; return fs.existsSync(dir) ? fs.readdirSync(dir).map(n => path.join(dir, n)) : []; };

test('--version and --help answer without starting anything', async () => {
  assert.equal((await H.cli(['--version'], env)).out.trim(), pkg.version);
  const help = await H.cli(['--help'], env);
  assert.equal(help.code, 0); assert.match(help.out, /install\s+Keep a copy and start it by itself/);
  const bad = await H.cli(['--nonsense'], env);
  assert.equal(bad.code, 1); assert.match(bad.out, /does not know the option --nonsense/);
  assert.equal(await up(), false);
});

test('install keeps its own copy, writes one login file, and starts running', async () => {
  const r = await H.cli(['install', '--port', String(port), '--root', base, '--no-open'], env);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Repo Map is installed and running/);
  assert.ok(fs.existsSync(path.join(home, 'app', 'bin', 'repo-map.js')), 'program copied');
  assert.ok(fs.existsSync(path.join(home, 'app', 'public', 'index.html')));
  assert.ok(!fs.existsSync(path.join(home, 'app', 'test')), 'tests are not part of the copy');
  const files = loginFile();
  assert.equal(files.length, 1);
  const text = fs.readFileSync(files[0], 'utf8');
  assert.ok(text.includes(path.join(home, 'app', 'bin', 'repo-map.js')) || text.includes(path.join(home, 'app', 'bin', 'repo-map.js').replace(/%/g, '%%')), 'the login file runs the kept copy');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')), { port, roots: [base] });
  const s = await H.until(async () => { const x = await H.state(port); return x.env.scanned && x; }, 40000, 'the installed copy to finish its first look');
  assert.equal(s.totals.folders, 4);
  assert.equal(s.settings.autostart, true);
  assert.equal(s.settings.allowPull, false);
});

test('status reports what is going on', async () => {
  const r = await H.cli(['status'], env);
  assert.equal(r.code, 0);
  assert.match(r.out, new RegExp(`Running:\\s+yes, at http://localhost:${port}`));
  assert.match(r.out, /Starts at login:\s+yes/);
  assert.match(r.out, /Repo folders:\s+4/);
  assert.match(r.out, /Pull button:\s+off/);
  assert.match(r.out, /Git:\s+\d+\.\d+/);
});

test('running it a second time opens the one already running rather than starting another', async () => {
  const r = await H.cli(['--no-open'], env);
  assert.equal(r.code, 0);
  assert.match(r.out, /already running/);
});

test('stop stops it, and start brings it back in the background', async () => {
  const stop = await H.cli(['stop'], env);
  assert.match(stop.out, /Repo Map has stopped\. It will start again the next time you log in\./);
  assert.equal(await up(), false);
  assert.match((await H.cli(['stop'], env)).out, /not running/);
  const start = await H.cli(['start', '--no-open'], env);
  assert.equal(start.code, 0, start.out);
  assert.match(start.out, /running in the background/);
  assert.equal(await up(), true);
});

test('uninstall stops it and removes everything install added, and only that', async () => {
  fs.writeFileSync(path.join(home, 'something-of-yours.txt'), 'not ours');
  const r = await H.cli(['uninstall'], env);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /stopped and removed/);
  await H.until(async () => !(await up()), 10000, 'it to stop');
  assert.deepEqual(loginFile(), []);
  assert.deepEqual(fs.readdirSync(home).sort(), ['login-items', 'something-of-yours.txt'], 'only files Repo Map did not create are left');
  assert.match((await H.cli(['uninstall'], env)).out, /was not installed/);
});
