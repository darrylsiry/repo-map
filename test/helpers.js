'use strict';
// Shared by the tests: throwaway repos, a throwaway Repo Map, and a way to talk to it.
// Everything lives in a temporary folder, and REPOMAP_HOME keeps Repo Map's own files there too,
// so running the tests never touches real repos, real settings or a real install.
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'repo-map.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function tempDir(name) { return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `repo-map-${name}-`))); }
function remove(dir) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Windows can hold a file for a moment */ } }

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'protocol.file.allow=always', ...args],
    { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const write = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text);
// Git for Windows is usually set to save text files with Windows line endings when it writes them out.
// That is the person's own Git setting and Repo Map leaves it alone, so the tests compare what a file says,
// not which kind of line ending it has.
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n');

// A stand-in for GitHub (a bare repo in a hidden folder) and four copies of it, each in a different situation.
// The stand-in ends up two commits ahead of every copy.
function makeRepos(base) {
  const hidden = path.join(base, '.remote');
  const origin = path.join(hidden, 'origin.git'), seed = path.join(hidden, 'seed');
  fs.mkdirSync(hidden, { recursive: true });
  git(hidden, 'init', '-q', '--bare', '-b', 'main', origin);
  git(hidden, 'clone', '-q', origin, seed);
  write(seed, 'file.txt', 'v1\n'); write(seed, 'other.txt', 'other\n');
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'first commit'); git(seed, 'push', '-q', 'origin', 'HEAD:main');
  const names = ['clean-behind', 'dirty-clash', 'dirty-noclash', 'other-branch'];
  for (const n of names) git(base, 'clone', '-q', origin, n);
  write(seed, 'file.txt', 'v2\n'); git(seed, 'commit', '-q', '-am', 'second commit');
  write(seed, 'file.txt', 'v3\n'); git(seed, 'commit', '-q', '-am', 'third commit');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  const dirs = Object.fromEntries(names.map(n => [n, path.join(base, n)]));
  write(dirs['dirty-clash'], 'file.txt', 'my local edit\n');
  write(dirs['dirty-noclash'], 'other.txt', 'my local edit\n');
  git(dirs['other-branch'], 'checkout', '-q', '-b', 'feature');
  write(dirs['other-branch'], 'feature.txt', 'work\n');
  git(dirs['other-branch'], 'add', '.'); git(dirs['other-branch'], 'commit', '-q', '-m', 'feature work');
  for (const n of names) git(dirs[n], 'fetch', '-q', 'origin');      // each copy now knows it is behind
  return { dirs, origin, remoteMain: git(origin, 'rev-parse', 'main') };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// One request to a Repo Map. `page: true` sends what the real page sends, so it is allowed to change things.
function request(port, method, urlPath, { body, page = false, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? null : JSON.stringify(body);
    const h = { ...headers };
    if (page) { h.origin = `http://localhost:${port}`; h['x-repo-map'] = '1'; }
    if (text !== null) { h['content-type'] = 'application/json'; h['content-length'] = Buffer.byteLength(text); }
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: h, timeout: 60000 }, res => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', c => { out += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(out); } catch { /* not JSON */ } resolve({ status: res.statusCode, json, text: out, headers: res.headers }); });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(text === null ? undefined : text);
  });
}
const state = async port => (await request(port, 'GET', '/api/state')).json;
async function until(fn, ms = 30000, what = 'the expected state') {
  const end = Date.now() + ms;
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { /* not ready yet */ }
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(200);
  }
}

// Start a Repo Map that looks only at `roots`, keeps its files in `home`, and never talks to GitHub or npm.
async function startServer({ home, roots, env = {} }) {
  const port = await freePort();
  const child = spawn(process.execPath, [CLI, 'serve', '--port', String(port), ...roots.flatMap(r => ['--root', r])],
    { env: { ...process.env, REPOMAP_HOME: home, REPOMAP_OFFLINE: '1', REPOMAP_AUTOSTART_DIR: path.join(home, 'autostart'), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', d => { log += d; }); child.stderr.on('data', d => { log += d; });
  const exited = new Promise(resolve => child.on('exit', resolve));
  await until(async () => { const s = await state(port); return s && s.env && s.env.scanned; }, 40000, `Repo Map to start (log so far: ${log})`);
  return { port, child, log: () => log, stop: async () => { child.kill(); await Promise.race([exited, sleep(5000)]); } };
}
function cli(args, env = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, REPOMAP_OFFLINE: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    child.on('exit', code => resolve({ code, out }));
  });
}
const cloneOf = (s, folder) => { for (const r of s.repos) for (const c of r.clones) if (c.folder === folder) return { repo: r, clone: c }; return null; };

module.exports = { CLI, sleep, tempDir, remove, git, write, read, makeRepos, freePort, request, state, until, startServer, cli, cloneOf };
