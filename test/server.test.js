'use strict';
// The whole thing, end to end, against throwaway repos: finding them, comparing them, the safety guards,
// settings, and every way a pull can go. Runs the same on Windows, macOS and Linux.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const H = require('./helpers');

let base, home, repos, srv, port;
const clone = async name => H.cloneOf(await H.state(port), name);
const pull = name => H.request(port, 'POST', '/api/pull', { page: true, body: { path: repos.dirs[name] } });

before(async () => {
  base = H.tempDir('repos'); home = H.tempDir('home');
  repos = H.makeRepos(base);
  // something set aside with `git stash` in one copy, so the stash count is covered too
  H.write(repos.dirs['clean-behind'], 'other.txt', 'set aside\n');
  H.git(repos.dirs['clean-behind'], 'stash', '-q');
  srv = await H.startServer({ home, roots: [base] });
  port = srv.port;
});
after(async () => { if (srv) await srv.stop(); H.remove(base); H.remove(home); });

test('finds the repo folders, and nothing inside hidden folders', async () => {
  const s = await H.state(port);
  const found = s.repos.flatMap(r => r.clones.map(c => c.folder)).sort();
  assert.deepEqual(found, ['clean-behind', 'dirty-clash', 'dirty-noclash', 'other-branch']);
  assert.equal(s.totals.folders, 4);
  assert.equal(s.env.git.ok, true);
  assert.equal(s.settings.firstRun, true);
  assert.equal(s.github.off, true);
});

test('each folder is compared with the other side correctly', async () => {
  for (const name of ['clean-behind', 'dirty-clash', 'dirty-noclash', 'other-branch']) {
    const { clone: c, repo } = await clone(name);
    assert.equal(c.error, null, name);
    assert.deepEqual(c.main, { state: 'behind', ahead: 0, behind: 2 }, name);
    assert.equal(c.path, repos.dirs[name], name);
    assert.equal(repo.lane.state, 'behind', name);
    assert.equal(repo.kind, 'local', name);      // the stand-in remote is a folder, not GitHub
  }
  assert.equal((await clone('dirty-clash')).clone.dirty.total, 1);
  assert.equal((await clone('clean-behind')).clone.dirty.total, 0);
  assert.equal((await clone('clean-behind')).clone.stashes, 1);
  const other = await clone('other-branch');
  assert.equal(other.clone.head.branch, 'feature');
  const feature = other.repo.branches.find(b => b.name === 'feature');
  assert.deepEqual(feature.vsMain, { ahead: 1, behind: 2 });
  assert.equal(feature.state, 'laptop-only');
});

test('the page is served with headers that stop other sites framing it', async () => {
  const r = await H.request(port, 'GET', '/');
  assert.equal(r.status, 200);
  assert.match(r.text, /<title>Repo Map<\/title>/);
  assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(r.headers['x-frame-options'], 'DENY');
});

test('requests that are not from the Repo Map page cannot change anything', async () => {
  const target = { path: repos.dirs['clean-behind'] };
  const origin = `http://localhost:${port}`;
  assert.equal((await H.request(port, 'GET', '/api/state', { headers: { host: `evil.example:${port}` } })).status, 403, 'wrong Host');
  assert.equal((await H.request(port, 'POST', '/api/pull', { body: target })).status, 403, 'no origin, no header');
  assert.equal((await H.request(port, 'POST', '/api/pull', { body: target, headers: { origin } })).status, 403, 'right origin, no header');
  assert.equal((await H.request(port, 'POST', '/api/pull', { body: target, headers: { origin: 'https://evil.example', 'x-repo-map': '1' } })).status, 403, 'another site');
  assert.equal((await H.request(port, 'POST', '/api/settings', { body: { allowPull: true } })).status, 403);
  assert.equal((await H.request(port, 'POST', '/api/github-token', { body: { token: 'x' } })).status, 403);
  assert.equal((await H.request(port, 'DELETE', '/api/github-token')).status, 403);
  assert.equal((await H.request(port, 'POST', '/api/refresh')).status, 403);
  assert.equal((await H.state(port)).settings.allowPull, false);
});

test('the Pull button is off until switched on, and the server enforces it', async () => {
  const r = await pull('clean-behind');
  assert.equal(r.status, 403);
  assert.match(r.json.message, /switched off/);
  assert.notEqual(H.git(repos.dirs['clean-behind'], 'rev-parse', 'main'), repos.remoteMain);
  assert.equal(fs.existsSync(path.join(home, 'config.json')), false, 'nothing saved yet');
});

test('settings refuse folders that are not real, and save what is', async () => {
  const set = body => H.request(port, 'POST', '/api/settings', { page: true, body });
  assert.match((await set({ roots: [base, 'not/a/full/path'] })).json.message, /not a full path/);
  assert.match((await set({ roots: [path.join(base, 'no-such-folder')] })).json.message, /There is no folder/);
  assert.match((await set({ roots: [path.join(repos.dirs['clean-behind'], 'file.txt')] })).json.message, /is a file, not a folder/);
  assert.match((await set({ roots: [] })).json.message, /at least one folder/);
  assert.deepEqual((await H.state(port)).settings.roots.map(r => r.path), [base], 'unchanged after refusals');
  assert.equal((await set({ allowPull: true })).json.ok, true);
  const s = await H.state(port);
  assert.equal(s.settings.allowPull, true);
  assert.equal(s.settings.firstRun, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).allowPull, true);
});

test('pull: a clean folder is brought up to date', async () => {
  const r = await pull('clean-behind');
  assert.equal(r.json.ok, true, r.text);
  assert.match(r.json.message, /^Pulled 2 commits into main\.$/);
  assert.equal(H.git(repos.dirs['clean-behind'], 'rev-parse', 'main'), repos.remoteMain);
  assert.equal(H.read(repos.dirs['clean-behind'], 'file.txt'), 'v3\n');
  assert.equal((await clone('clean-behind')).clone.main.state, 'synced');
  assert.equal((await pull('clean-behind')).json.message, 'Already up to date. There was nothing to pull.');
});

test('pull: uncommitted work that would clash stops it, and nothing changes', async () => {
  const dir = repos.dirs['dirty-clash'], before = H.git(dir, 'rev-parse', 'main');
  const r = await pull('dirty-clash');
  assert.equal(r.json.ok, false);
  assert.match(r.json.message, /^Nothing was changed\. Files in this folder that are not committed clash/);
  assert.equal(H.read(dir, 'file.txt'), 'my local edit\n');
  assert.equal(H.git(dir, 'rev-parse', 'main'), before);
  assert.equal((await clone('dirty-clash')).clone.main.state, 'behind');
});

test('pull: uncommitted work that does not clash is kept', async () => {
  const dir = repos.dirs['dirty-noclash'];
  assert.equal((await pull('dirty-noclash')).json.ok, true);
  assert.equal(H.git(dir, 'rev-parse', 'main'), repos.remoteMain);
  assert.equal(H.read(dir, 'other.txt'), 'my local edit\n');
  assert.equal(H.read(dir, 'file.txt'), 'v3\n');
});

test('pull: a folder on another branch has main updated without its files being touched', async () => {
  const dir = repos.dirs['other-branch'];
  assert.equal((await pull('other-branch')).json.ok, true);
  assert.equal(H.git(dir, 'rev-parse', 'main'), repos.remoteMain);
  assert.equal(H.git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature');
  assert.equal(H.read(dir, 'file.txt'), 'v1\n');
  assert.equal(H.git(dir, 'status', '--porcelain'), '');
});

test('pull: a branch that changed on both sides is never touched', async () => {
  const dir = repos.dirs['dirty-clash'];
  H.git(dir, 'checkout', '-q', '--', 'file.txt');
  H.write(dir, 'mine.txt', 'local commit\n'); H.git(dir, 'add', '.'); H.git(dir, 'commit', '-q', '-m', 'a commit only here');
  const before = H.git(dir, 'rev-parse', 'main');
  const r = await pull('dirty-clash');
  assert.equal(r.json.ok, false);
  assert.match(r.json.message, /changed both here and on GitHub/);
  assert.equal(H.git(dir, 'rev-parse', 'main'), before);
  const c = await H.until(async () => { const x = await clone('dirty-clash'); return x.clone.main.state === 'diverged' && x; });
  assert.deepEqual(c.clone.main, { state: 'diverged', ahead: 1, behind: 2 });
  assert.equal(c.clone.pull, null, 'no Pull button is offered');
});

test('pull: only folders Repo Map found can be named', async () => {
  for (const p of [base, path.join(base, '.remote', 'seed'), '/etc', 42, null]) {
    assert.equal((await H.request(port, 'POST', '/api/pull', { page: true, body: { path: p } })).status, 404, String(p));
  }
});

test('an older Git, which counts branches one at a time, reaches the same answers', async () => {
  const modern = await H.state(port);
  const oldHome = H.tempDir('home-old');
  const old = await H.startServer({ home: oldHome, roots: [base], env: { REPOMAP_LEGACY_GIT: '1' } });
  try {
    const legacy = await H.state(old.port);
    const view = s => s.repos.map(r => ({ folder: r.clones[0].folder, lane: r.lane, stashes: r.clones[0].stashes, dirty: r.clones[0].dirty.total,
      branches: r.branches.map(b => [b.name, b.state, b.ahead, b.behind, b.vsMain]) })).sort((a, b) => a.folder.localeCompare(b.folder));
    assert.deepEqual(view(legacy), view(modern));
    assert.equal(view(legacy).find(v => v.folder === 'clean-behind').stashes, 1);
  } finally { await old.stop(); H.remove(oldHome); }
});

test('folders to look in can be added and removed while it runs', async () => {
  const extra = H.tempDir('extra'), dir = path.join(extra, 'deep', 'down', 'another-repo');
  try {
    fs.mkdirSync(dir, { recursive: true });
    H.git(dir, 'init', '-q', '-b', 'main'); H.write(dir, 'a.txt', 'a\n'); H.git(dir, 'add', '.'); H.git(dir, 'commit', '-q', '-m', 'only here');
    const set = roots => H.request(port, 'POST', '/api/settings', { page: true, body: { roots } });
    assert.equal((await set([base, `"${extra}"`])).json.ok, true, 'a path pasted with quotes round it is accepted');
    const found = await H.until(async () => { const s = await H.state(port); return s.env.scanned && H.cloneOf(s, 'another-repo'); }, 30000, 'the new folder to be found');
    assert.equal(found.repo.kind, 'local');
    assert.match(found.repo.summary.headline, /^Only on this computer/);
    assert.equal((await H.state(port)).totals.folders, 5);
    assert.equal((await set([base])).json.ok, true);
    await H.until(async () => { const s = await H.state(port); return s.env.scanned && !H.cloneOf(s, 'another-repo') && s.totals.folders === 4; }, 30000, 'the removed folder to disappear');
  } finally { H.remove(extra); }
});
