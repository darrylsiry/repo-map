'use strict';
/*
 * Repo Map: a live view of every git repo on this computer and on GitHub.
 *
 * What it does to your repos: on its own it only runs `git fetch`, which downloads GitHub's latest
 * commits into the hidden .git folder so the two sides can be compared. Nothing you can see changes.
 * The one thing that can change your files is the Pull button. It is off until you switch it on in
 * Settings, and it only ever fast-forwards (no merging, no rebasing): if uncommitted files would clash,
 * Git refuses and nothing changes. Repo Map never pushes and never changes anything on GitHub.
 */
// Extra file-reading threads, so one folder waiting on a permission prompt cannot hold up the rest.
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const P = require('./platform');
const config = require('./config');
const github = require('./github');
const autostart = require('./autostart');
const pkg = require('../package.json');

const HOME = P.HOME;
const overrides = {};             // settings given on the command line: they win over saved ones and are never saved
let cfg = config.load();
let PORT = cfg.port;
let HOSTS = new Set();
let skip = P.skipper(cfg.skipDirs);
let ENV = process.env;
// Which Git to run. ok: new enough to use. modern: can compare every branch with main in one call.
let GIT = { path: 'git', ok: false, text: null, problem: 'missing', modern: false, showStash: false };

function locateGit() {
  const found = P.findGit();
  const legacy = !!process.env.REPOMAP_LEGACY_GIT;      // lets the tests exercise the path older Gits take
  if (!found) GIT = { path: 'git', ok: false, text: null, problem: 'missing', modern: false, showStash: false };
  else {
    const ok = P.atLeast(found.version, P.MIN_GIT);
    GIT = { path: found.path, ok, text: found.text, problem: ok ? null : 'old',
      modern: !legacy && P.atLeast(found.version, [2, 41]), showStash: !legacy && P.atLeast(found.version, [2, 35]) };
  }
  ENV = P.gitEnv();
  return GIT.ok;
}

// ---------- small helpers ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = s => crypto.createHash('sha1').update(s).digest('hex');
const tilde = p => P.tilde(p);
const expand = p => P.expand(p);
const lines = s => String(s || '').split(/\r?\n/);
const firstLine = s => lines(s).map(x => x.trim()).filter(Boolean)[0] || '';
const plural = (k, w, ws) => `${k} ${k === 1 ? w : ws || w + 's'}`;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function run(cmd, args, opts = {}) {
  return new Promise(resolve => {
    execFile(cmd, args, { cwd: opts.cwd, env: opts.env || ENV, timeout: opts.timeout || 20000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (err, stdout, stderr) => resolve({ ok: !err, out: stdout || '', err: (stderr || '') || (err ? String(err.message) : '') }));
  });
}
const git = (cwd, args, opts) => run(GIT.path, args, { cwd, ...opts });

function limiter(max) {
  let active = 0; const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active++;
    const { fn, res, rej } = queue.shift();
    fn().then(res, rej).finally(() => { active--; next(); });
  };
  return fn => new Promise((res, rej) => { queue.push({ fn, res, rej }); next(); });
}
// Run fn at most once at a time; callers that arrive mid-run share the same result.
function single(fn) {
  let inflight = null;
  return (...a) => inflight || (inflight = fn(...a).finally(() => { inflight = null; }));
}

// ---------- state ----------
const S = {
  paths: [],                 // repo folders found on this computer
  clones: new Map(),         // path -> scan result
  meta: new Map(),           // path -> { fetching, lastFetchTry, fetchError, fetchedSig, tlSig, timeline }
  gh: null,                  // what GitHub last said (filled in just below)
  discoveredAt: 0,
  localAt: 0,
  startedAt: Date.now(),
  payload: { version: '0', repos: [], activity: [], totals: {}, github: {} },
  roots: [],                 // the folders being looked in, and whether each could be read
  gen: 0,                    // goes up when the folders to look in change
  ghGen: 0,                  // goes up when the GitHub sign-in changes
  firstRun: false, tokenSaved: false, autostart: false, update: null,
};
const blankGh = () => ({ login: null, repos: new Map(), at: 0, ok: false, error: null, signedIn: false, source: null, rejected: false, fullAt: 0 });
S.gh = blankGh();
const metaFor = p => { let m = S.meta.get(p); if (!m) S.meta.set(p, m = {}); return m; };

// ---------- finding repos on this computer ----------
// The first time a program reads Documents, Downloads or Desktop, the system may stop and ask permission,
// and that read waits until the question is answered. So each top-level folder is walked on its own,
// the first pass moves on after a few seconds with whatever it has, and slow folders join when they finish.
let discovering = null;
async function discover() {
  const gen = S.gen;
  const uid = process.getuid ? process.getuid() : null;
  // Git refuses to work in a repo that belongs to a different user account, and so does Repo Map.
  const mine = async dir => {
    if (uid === null) return true;
    try { return (await fsp.stat(path.join(dir, '.git'))).uid === uid; } catch { return false; }
  };
  const stillThere = () => S.paths.filter(p => fs.existsSync(path.join(p, '.git')));
  const settle = found => {
    if (gen !== S.gen) return;                         // the folders to look in changed while this walk was running
    S.paths = [...new Set([...stillThere(), ...found])].sort();
    for (const p of [...S.clones.keys()]) if (!S.paths.includes(p)) S.clones.delete(p);
  };
  S.discoveredAt = Date.now();
  S.autostart = autostart.status().installed;
  if (discovering) { settle([]); return; }          // an earlier walk is still waiting on a folder: don't pile up
  const found = new Set();
  async function walk(dir, depth) {
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    const dotgit = ents.find(e => e.name === '.git');
    // A .git *folder* marks a real repo. A .git *file* is a worktree or submodule; its parent repo reports it.
    if (dotgit && !P.sameName(dir, HOME)) { if (dotgit.isDirectory() && await mine(dir)) found.add(dir); return; }
    if (depth >= cfg.maxDepth) return;
    for (const e of ents) {
      if (!e.isDirectory() || skip(e.name)) continue;
      await walk(path.join(dir, e.name), depth + 1);
    }
  }
  const tasks = [], roots = [];
  for (const r of cfg.roots) {
    const root = path.resolve(expand(r));
    let ents;
    try { ents = await fsp.readdir(root, { withFileTypes: true }); } catch { roots.push({ path: root, display: tilde(root), ok: false }); continue; }
    roots.push({ path: root, display: tilde(root), ok: true });
    if (!P.sameName(root, HOME) && ents.some(e => e.name === '.git' && e.isDirectory())) { if (await mine(root)) found.add(root); continue; }
    for (const e of ents) if (e.isDirectory() && !skip(e.name)) tasks.push(walk(path.join(root, e.name), 1));
  }
  if (gen !== S.gen) return;
  S.roots = roots;
  let done = false;
  const walking = discovering = Promise.all(tasks).then(() => { done = true; if (discovering === walking) discovering = null; settle(found); });
  await Promise.race([walking, sleep(8000)]);
  if (!done) { settle(found); log('some folders are slow to read (the system may be waiting for a permission answer); carrying on with the rest'); }
}

// ---------- reading one repo folder ----------
function parseRemote(url) {
  if (!url) return null;
  // A remote that is just another folder on this computer (or a file:// address) has no host.
  if (/^[A-Za-z]:[\\/]/.test(url) || /^(file:|[\\/.~])/i.test(url)) return { host: null, full: null, key: null };
  const m = url.match(/^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/) || url.match(/^(?:[^@/]+@)?([^:/]+):(.+?)(?:\.git)?\/?$/);
  if (!m) return { host: null, full: null, key: null };
  const host = m[1].toLowerCase().replace(/^(ssh|www)\.github\.com$/, 'github.com');
  return { host, full: m[2], key: (host + '/' + m[2]).toLowerCase() };   // credentials in the URL are never kept
}

function parseStatus(out) {
  const s = { oid: null, head: null, detached: false, upstream: null, ahead: null, behind: null, staged: 0, unstaged: 0, untracked: 0, conflicts: 0, stash: 0 };
  for (const line of lines(out)) {
    if (line.startsWith('# branch.oid ')) s.oid = line.slice(13) === '(initial)' ? null : line.slice(13);
    else if (line.startsWith('# branch.head ')) { const h = line.slice(14); if (h === '(detached)') s.detached = true; else s.head = h; }
    else if (line.startsWith('# branch.upstream ')) s.upstream = line.slice(18);
    else if (line.startsWith('# stash ')) s.stash = +line.slice(8) || 0;
    else if (line.startsWith('# branch.ab ')) { const m = line.match(/\+(\d+) -(\d+)/); if (m) { s.ahead = +m[1]; s.behind = +m[2]; } }
    else if (line.startsWith('1 ') || line.startsWith('2 ')) { const xy = line.slice(2, 4); if (xy[0] !== '.') s.staged++; if (xy[1] !== '.') s.unstaged++; if (xy[0] !== '.' && xy[1] !== '.') s.both = (s.both || 0) + 1; }
    else if (line.startsWith('u ')) s.conflicts++;
    else if (line.startsWith('? ')) s.untracked++;
  }
  s.total = s.staged + s.unstaged - (s.both || 0) + s.untracked + s.conflicts;
  return s;
}

function parseWorktrees(out) {
  const list = []; let cur = null;
  for (const line of lines(out)) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9) }; list.push(cur); }
    else if (!cur) continue;
    else if (line.startsWith('HEAD ')) cur.oid = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'detached') cur.detached = true;
    else if (line.startsWith('locked')) cur.locked = true;
    else if (line.startsWith('prunable')) cur.prunable = true;
  }
  return list;
}

const LOG_FMT = '--format=%H%x00%ct%x00%an%x00%s';
const parseLog = out => lines(out).filter(Boolean).map(l => { const [oid, t, author, subject] = l.split('\0'); return { oid, t: +t * 1000, author, subject }; });

async function buildTimeline(dir, def, hasLocal, hasRemote) {
  const L = 'refs/heads/' + def, R = 'refs/remotes/origin/' + def;
  if (hasLocal && hasRemote) {
    const [lo, ro, mb] = await Promise.all([
      git(dir, ['log', '-n', '40', LOG_FMT, `${R}..${L}`]),
      git(dir, ['log', '-n', '40', LOG_FMT, `${L}..${R}`]),
      git(dir, ['merge-base', L, R]),
    ]);
    const base = mb.ok ? mb.out.trim() : null;
    const sh = base ? await git(dir, ['log', '-n', '5', LOG_FMT, base]) : null;
    return { branch: def, laptop: parseLog(lo.out), github: parseLog(ro.out), both: sh ? parseLog(sh.out) : [] };
  }
  if (hasLocal) { const r = await git(dir, ['log', '-n', '8', LOG_FMT, L]); return { branch: def, laptop: parseLog(r.out), github: [], both: [], noRemote: true }; }
  if (hasRemote) { const r = await git(dir, ['log', '-n', '6', LOG_FMT, R]); return { branch: def, laptop: [], github: [], both: parseLog(r.out), noLocal: true }; }
  return null;
}

// People with more than one GitHub account often reach GitHub through an SSH nickname (github-work, gh-personal).
// When the repo behind the nickname is one of yours on GitHub, it is the same repo under another spelling.
function githubAlias(remote) {
  if (!remote || !remote.key || remote.host === 'github.com') return remote;
  const key = 'github.com/' + remote.full.toLowerCase();
  if ((/github|^gh[-_.]/.test(remote.host) || !remote.host.includes('.')) && S.gh.repos.has(key)) return { host: 'github.com', full: remote.full, key };
  return remote;
}

function explainGitError(text) {
  if (/dubious ownership/.test(text)) return 'this folder belongs to a different user account on this computer, so Git will not read it';
  if (/not a git repository/i.test(text)) return 'this folder is no longer a working Git repo';
  return firstLine(text) || 'Git could not read this folder';
}

// Facts about a folder that hardly ever change are re-read every couple of minutes, not on every pass.
async function slowFacts(dir, meta, fresh) {
  const now = Date.now();
  if (!fresh && meta.slow && now - meta.slow.at < 120000) return meta.slow;
  const [urlR, headR, sshR] = await Promise.all([
    git(dir, ['remote', 'get-url', 'origin']),
    git(dir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']),
    git(dir, ['config', '--get', 'core.sshCommand']),
  ]);
  return (meta.slow = { at: now, url: urlR.ok ? urlR.out.trim() : '', head: headR.ok ? headR.out.trim().replace(/^origin\//, '') : null, ssh: sshR.ok ? sshR.out.trim() : '' });
}

// How far each branch is ahead of and behind the main branch.
async function aheadBehind(dir, base, baseOid, refs) {
  const map = new Map();
  if (GIT.modern) {
    const ab = await git(dir, ['for-each-ref', `--format=%(refname)%00%(ahead-behind:${base})`, 'refs/heads', 'refs/remotes/origin']);
    if (ab.ok) {
      for (const line of lines(ab.out)) {
        const [ref, v] = line.split('\0'); if (!v) continue;
        const [ahead, behind] = v.split(' ').map(Number);
        map.set(ref, { ahead, behind });
      }
      return map;
    }
  }
  // Git older than 2.41 cannot count them all in one go, so each branch is counted on its own (most recent first).
  const lim = limiter(4);
  await Promise.all(refs.sort((a, b) => b[2] - a[2]).slice(0, 150).map(([ref, oid]) => lim(async () => {
    if (oid === baseOid) { map.set(ref, { ahead: 0, behind: 0 }); return; }
    const r = await git(dir, ['rev-list', '--left-right', '--count', `${ref}...${base}`]);
    const n = r.ok ? r.out.trim().split(/\s+/).map(Number) : null;
    if (n && n.length === 2) map.set(ref, { ahead: n[0], behind: n[1] });
  })));
  return map;
}

// fresh: re-read everything now (after a fetch or a pull) instead of trusting what was read a moment ago.
async function scanClone(dir, fresh) {
  const meta = metaFor(dir);
  const now = Date.now();
  const c = { path: dir, display: tilde(dir), folder: path.basename(dir) };
  const [st, slow, stashR] = await Promise.all([
    git(dir, ['status', '--porcelain=v2', '--branch', ...(GIT.showStash ? ['--show-stash'] : [])]),
    slowFacts(dir, meta, fresh),
    GIT.showStash ? null : git(dir, ['stash', 'list', '--format=%ct']),
  ]);
  if (!st.ok) { c.error = explainGitError(st.err); return c; }
  const s = parseStatus(st.out);
  c.head = { branch: s.detached ? null : s.head, detached: s.detached, oid: s.oid, unborn: !s.oid };
  c.dirty = { total: s.total, staged: s.staged, unstaged: s.unstaged, untracked: s.untracked, conflicts: s.conflicts };
  c.remote = githubAlias(parseRemote(slow.url));
  c.stashes = GIT.showStash ? s.stash : stashR && stashR.ok ? lines(stashR.out).filter(Boolean).length : 0;
  // A folder with no GitHub link is recognised by its very first commit, so two copies of it group together.
  if (!c.remote && s.oid && meta.root === undefined) {
    const rr = await git(dir, ['rev-list', '--max-parents=0', 'HEAD']);
    meta.root = rr.ok ? lines(rr.out.trim()).pop() || null : null;
  }
  c.root = meta.root || null;

  // every local branch and every branch this folder knows about on GitHub (as of its last fetch)
  const FMT = ['%(refname)', '%(objectname)', '%(upstream:short)', '%(upstream:track,nobracket)', '%(committerdate:unix)', '%(authorname)', '%(contents:subject)', '%(worktreepath)'].join('%00');
  const refsR = await git(dir, ['for-each-ref', '--format=' + FMT, 'refs/heads', 'refs/remotes/origin']);
  c.local = new Map(); c.remoteRefs = new Map();
  for (const line of lines(refsR.out)) {
    if (!line) continue;
    const [ref, oid, upstream, track, date, author, subject, wt] = line.split('\0');
    const info = { oid, t: +date * 1000, author, subject, vsBase: null };
    if (ref.startsWith('refs/heads/')) {
      const a = /ahead (\d+)/.exec(track), b = /behind (\d+)/.exec(track);
      const at = wt ? P.fromGit(wt) : null;
      // worktree: the *other* folder this branch is checked out in, if it is checked out somewhere other than here
      c.local.set(ref.slice(11), { ...info, upstream: upstream || null, upstreamGone: track === 'gone', ahead: a ? +a[1] : 0, behind: b ? +b[1] : 0, worktree: at && !P.samePath(at, dir) ? at : null });
    } else if (ref.startsWith('refs/remotes/origin/') && ref !== 'refs/remotes/origin/HEAD') {
      c.remoteRefs.set(ref.slice(20), info);
    }
  }

  // which branch is "main" here, and what everything else is measured against
  const ghRepo = c.remote && c.remote.key ? S.gh.repos.get(c.remote.key) : null;
  let def = ghRepo && ghRepo.defaultBranch ? ghRepo.defaultBranch : slow.head;
  if (!def || (!c.local.has(def) && !c.remoteRefs.has(def))) {
    def = ['main', 'master'].find(b => c.remoteRefs.has(b) || c.local.has(b)) || s.head || null;
  }
  c.defaultBranch = def;
  const sig = sha(refsR.out + '|' + def);            // changes whenever any branch moves
  const base = def && c.remoteRefs.has(def) ? 'refs/remotes/origin/' + def : def && c.local.has(def) ? 'refs/heads/' + def : null;
  if (base) {
    const key = sig + '|' + base;
    if (!meta.ab || meta.ab.key !== key) {
      const baseOid = (base.startsWith('refs/heads/') ? c.local.get(def) : c.remoteRefs.get(def)).oid;
      const refs = [...[...c.local].map(([n, v]) => ['refs/heads/' + n, v.oid, v.t]), ...[...c.remoteRefs].map(([n, v]) => ['refs/remotes/origin/' + n, v.oid, v.t])];
      meta.ab = { key, map: await aheadBehind(dir, base, baseOid, refs) };
    }
    for (const [ref, v] of meta.ab.map) {
      const target = ref.startsWith('refs/heads/') ? c.local.get(ref.slice(11)) : c.remoteRefs.get(ref.slice(20));
      if (target) target.vsBase = v;
    }
  }
  // a local branch with no upstream set, but a same-named branch on GitHub: compare them directly
  const pairs = new Map();
  for (const [name, l] of c.local) {
    const r = c.remoteRefs.get(name);
    if (l.upstream || !r) continue;
    if (l.oid === r.oid) { l.ahead = 0; l.behind = 0; continue; }
    const key = l.oid + ':' + r.oid;
    let n = meta.pairs && meta.pairs.get(key);
    if (!n) {
      const rr = await git(dir, ['rev-list', '--left-right', '--count', `refs/heads/${name}...refs/remotes/origin/${name}`]);
      n = rr.ok ? rr.out.trim().split(/\s+/).map(Number) : null;
      if (!n || n.length !== 2) n = null;
    }
    if (n) { l.ahead = n[0]; l.behind = n[1]; pairs.set(key, n); }
  }
  meta.pairs = pairs;

  // extra working folders (worktrees), which agents create to work in parallel; re-read when a branch moves, or once a minute
  if (fresh || !meta.wt || meta.wt.sig !== sig || now - meta.wt.at > 60000) {
    const wtR = await git(dir, ['worktree', 'list', '--porcelain']);
    const list = [];
    for (const w of (wtR.ok ? parseWorktrees(wtR.out).slice(1, 25) : [])) {
      const at = P.fromGit(w.path);
      const v = { path: at, display: tilde(at), branch: w.branch || null, detached: !!w.detached, prunable: !!w.prunable || !fs.existsSync(at), dirty: 0 };
      if (!v.prunable) { const ws = await git(at, ['status', '--porcelain=v2', '--branch']); if (ws.ok) v.dirty = parseStatus(ws.out).total; }
      list.push(v);
    }
    meta.wt = { sig, at: now, list };
  }
  c.worktrees = meta.wt.list.map(w => {
    const lb = w.branch && c.local.get(w.branch);
    return lb ? { ...w, t: lb.t, unique: lb.vsBase ? lb.vsBase.ahead : null } : { ...w };
  });

  // unfinished operations
  const gd = path.join(dir, '.git');
  c.op = fs.existsSync(path.join(gd, 'MERGE_HEAD')) ? 'merge'
    : fs.existsSync(path.join(gd, 'rebase-merge')) || fs.existsSync(path.join(gd, 'rebase-apply')) ? 'rebase'
    : fs.existsSync(path.join(gd, 'CHERRY_PICK_HEAD')) ? 'cherry-pick' : null;
  try { c.lastFetch = fs.statSync(path.join(gd, 'FETCH_HEAD')).mtimeMs; } catch { c.lastFetch = null; }

  // recent history of the main branch, recomputed only when something moved
  if (meta.tlSig !== sig) {
    meta.timeline = def ? await buildTimeline(dir, def, c.local.has(def), c.remoteRefs.has(def)) : null;
    meta.tlSig = sig;
  }
  c.timeline = meta.timeline;
  return c;
}

const scanAll = single(async () => {
  if (!S.discoveredAt || Date.now() - S.discoveredAt > cfg.discoverMinutes * 60000) await discover();
  const lim = limiter(4);
  const results = await Promise.all(S.paths.map(p => lim(() => scanClone(p).catch(e => ({ path: p, display: tilde(p), folder: path.basename(p), error: String(e.message || e) })))));
  S.clones = new Map(results.map(c => [c.path, c]));
  S.localAt = Date.now();
  rebuild();
});

// ---------- GitHub ----------
const pollGithub = single(async () => {
  for (let again = true; again;) {
    again = false;
    const gen = S.ghGen, now = Date.now();
    let next = null, source = null;
    try {
      const auth = process.env.REPOMAP_OFFLINE ? null : await github.auth({ gitPath: GIT.path, env: ENV });
      if (!auth) next = { ...blankGh(), at: now };
      else {
        source = auth.source;
        // Everything is re-read every ten minutes; in between, only the most recently active repos are.
        const full = !S.gh.ok || now - S.gh.fullAt > 10 * 60000;
        const r = await github.listRepos(auth.token, full ? 12 : 1);
        const whole = full || !r.more;
        next = { ...blankGh(), login: r.login, repos: whole ? r.repos : new Map([...S.gh.repos, ...r.repos]), at: now, ok: true, signedIn: true, source, fullAt: whole ? now : S.gh.fullAt };
      }
    } catch (e) {
      if (e.code === 'AUTH') github.forget();
      next = { ...S.gh, error: String(e.message || e).slice(0, 300), rejected: e.code === 'AUTH', source: S.gh.source || source };
      log('GitHub check failed:', next.error);
    }
    if (gen !== S.ghGen) { again = true; continue; }     // the sign-in changed while GitHub was answering: ask again
    S.gh = next;
  }
  rebuild();
  await syncFetches(false);
});

// Does this folder's picture of GitHub differ from what GitHub just told us?
function differs(c, gh) {
  for (const b of gh.branches) { const r = c.remoteRefs.get(b.name); if (!r || r.oid !== b.oid) return true; }
  if (gh.branchesComplete) { const names = new Set(gh.branches.map(b => b.name)); for (const name of c.remoteRefs.keys()) if (!names.has(name)) return true; }
  return false;
}

// A fetch over SSH must never stop to ask a question in the background (a passphrase, "trust this host?"),
// so SSH is told to fail quickly instead. Whatever SSH setup the repo already uses is kept.
function fetchEnv(dir) {
  const slow = metaFor(dir).slow || {};
  if (/^https?:/i.test(slow.url || '') || process.env.GIT_SSH) return ENV;
  const base = process.env.GIT_SSH_COMMAND || slow.ssh || 'ssh';
  if (/plink|tortoise/i.test(base)) return ENV;
  return { ...ENV, GIT_SSH_COMMAND: `${base} -o BatchMode=yes -o ConnectTimeout=10` };
}
const gitFetch = dir => git(dir, ['fetch', '--prune', '--quiet', 'origin'], { timeout: 120000, env: fetchEnv(dir) });

const fetchLimit = limiter(3);
async function fetchClone(dir, sig) {
  const meta = metaFor(dir);
  if (meta.fetching) return;
  meta.fetching = true; meta.lastFetchTry = Date.now();
  rebuild();
  const r = await gitFetch(dir);
  meta.fetching = false; meta.fetchedSig = sig;
  meta.fetchError = r.ok ? null : (firstLine(r.err) || 'fetch failed').slice(0, 200);
  try { S.clones.set(dir, await scanClone(dir, true)); } catch { /* next scan will pick it up */ }
  rebuild();
}

async function syncFetches(force) {
  const jobs = [];
  const now = Date.now();
  for (const c of S.clones.values()) {
    if (c.error || !c.remote || !c.remote.key) continue;
    const gh = S.gh.repos.get(c.remote.key);
    // Signed in to GitHub: only repos that are yours. Not signed in: any github.com repo, on the slow timer only.
    if (!gh && (S.gh.ok || c.remote.host !== 'github.com')) continue;
    const meta = metaFor(c.path);
    if (meta.fetching) continue;
    const last = Math.max(meta.lastFetchTry || 0, c.lastFetch || 0);
    const stale = now - last > cfg.fetchMinutes * 60000;
    const changed = !!gh && meta.fetchedSig !== gh.sig && differs(c, gh) && now - (meta.lastFetchTry || 0) > 15000;
    if (force || stale || changed) jobs.push(fetchLimit(() => fetchClone(c.path, gh ? gh.sig : null)));
  }
  if (jobs.length) { log(`fetching ${jobs.length} repo folder(s)`); await Promise.all(jobs); }
}

// ---------- pulling: the one thing Repo Map can change, and only when asked ----------
// A pull here is always a fast-forward: the laptop branch simply moves forward to where GitHub's is.
// Anything that would need merging, rebasing or overwriting is refused.
function pullPlan(c) {
  if (!c || c.error || !c.local) return { steps: [], count: 0, blocked: 'this folder cannot be read' };
  if (c.op) return { steps: [], count: 0, blocked: `a ${c.op} is unfinished in this folder` };
  const steps = []; let count = 0, blocked = null;
  const def = c.defaultBranch, cur = c.head.branch;
  const l = def && c.local.get(def), r = def && c.remoteRefs.get(def);
  if (l && r && l.oid !== r.oid && l.behind > 0) {
    if (l.ahead > 0) blocked = `${def} has changed both here and on GitHub`;
    else if (cur === def) { steps.push({ args: ['merge', '--ff-only', 'refs/remotes/origin/' + def], branch: def, n: l.behind }); count += l.behind; }
    else if (l.worktree) blocked = `${def} is checked out in a worktree`;
    // Not the checked-out branch: move it forward without touching any files in the folder.
    else { steps.push({ args: ['fetch', '.', `refs/remotes/origin/${def}:refs/heads/${def}`], branch: def, n: l.behind }); count += l.behind; }
  }
  if (cur && cur !== def) {
    const b = c.local.get(cur);
    if (b && b.upstream && b.upstream.startsWith('origin/') && !b.upstreamGone && b.behind > 0 && b.ahead === 0) {
      steps.push({ args: ['merge', '--ff-only', 'refs/remotes/' + b.upstream], branch: cur, n: b.behind }); count += b.behind;
    }
  }
  return { steps, count, blocked };
}

function explainPullFailure(text, branch) {
  if (/would be overwritten by merge/.test(text)) return `Nothing was changed. Files in this folder that are not committed clash with the incoming commits on ${branch}. Commit them or set them aside first, then pull again.`;
  if (/index\.lock|Another git process/.test(text)) return 'Nothing was changed. Another Git command is running in this folder right now. Try again in a moment.';
  if (/Not possible to fast-forward|non-fast-forward|diverg/i.test(text)) return `Nothing was changed. ${branch} has moved both here and on GitHub, so a simple pull is not possible.`;
  if (/refusing to fetch into|checked out at/.test(text)) return `Nothing was changed. ${branch} is checked out in another folder (a worktree), so it cannot be updated from here.`;
  return `Nothing was changed. Git said: ${firstLine(text) || 'the pull failed'}`;
}

async function pullClone(dir) {
  if (!cfg.allowPull) return { status: 403, ok: false, message: 'The Pull button is switched off. Switch it on in Settings first.' };
  if (typeof dir !== 'string' || !S.clones.has(dir)) return { status: 404, ok: false, message: 'Repo Map does not know that folder.' };
  const meta = metaFor(dir);
  if (meta.pulling) return { status: 409, ok: false, message: 'A pull is already running for this folder.' };
  meta.pulling = true;
  let result;
  try {
    const f = await gitFetch(dir);
    meta.lastFetchTry = Date.now();
    meta.fetchError = f.ok ? null : (firstLine(f.err) || 'fetch failed').slice(0, 200);
    if (!f.ok) return (result = { ok: false, message: `Nothing was changed. Could not reach GitHub for this folder (${meta.fetchError}).` });
    const c = await scanClone(dir, true);
    S.clones.set(dir, c);
    const plan = pullPlan(c);
    if (!plan.steps.length) return (result = { ok: !plan.blocked, message: plan.blocked ? `Nothing was changed: ${plan.blocked}.` : 'Already up to date. There was nothing to pull.' });
    const done = [];
    for (const st of plan.steps) {
      const r = await git(dir, st.args, { timeout: 120000 });
      if (!r.ok) {
        const raw = (r.err || r.out || '').trim();
        return (result = { ok: false, message: explainPullFailure(raw, st.branch) + (done.length ? ` (Already updated before that: ${done.join('; ')}.)` : ''), detail: raw.slice(0, 1200) });
      }
      done.push(`${plural(st.n, 'commit')} into ${st.branch}`);
    }
    return (result = { ok: true, message: `Pulled ${done.join(' and ')}.` });
  } catch (e) {
    return (result = { ok: false, message: `The pull did not finish: ${String(e.message || e)}` });
  } finally {
    meta.pulling = false;
    try { S.clones.set(dir, await scanClone(dir, true)); } catch { /* next scan will pick it up */ }
    rebuild();
    log('pull', tilde(dir), result && result.ok ? 'ok:' : 'refused:', result ? result.message : '');
  }
}

// ---------- turning raw data into what the page shows ----------
const SUSPECT = /(^|\/)(_to_delete|Downloads|Trash|\.Trash|backup|backups|archive|archived|old)(\/|$)/i;
function cloneScore(c) {
  let latest = c.lastFetch || 0;
  if (c.local) for (const l of c.local.values()) latest = Math.max(latest, l.t || 0);
  return (SUSPECT.test(c.path) ? -1e15 : 0) + (c.error ? -1e14 : 0) + latest;
}

function branchRows(c, gh) {
  const openBy = new Map(), mergedBy = new Map();
  if (gh) {
    for (const p of gh.openPRs) if (!openBy.has(p.head)) openBy.set(p.head, p);
    for (const p of gh.mergedPRs) if (!mergedBy.has(p.head)) mergedBy.set(p.head, p);
  }
  const def = c ? c.defaultBranch : gh ? gh.defaultBranch : null;
  const rows = [];
  const short = o => (o ? o.slice(0, 7) : '');
  const make = (name, l, r, rName) => {
    const row = {
      name, isDefault: name === def,
      local: l ? { oid: l.oid, short: short(l.oid), t: l.t, subject: l.subject, author: l.author, current: !!c && c.head.branch === name,
        worktree: l.worktree ? tilde(l.worktree) : null, hasUpstream: !!l.upstream, upstreamGone: !!l.upstreamGone } : null,
      remote: r ? { name: rName, oid: r.oid, short: short(r.oid), t: r.t, subject: r.subject, author: r.author, unfetched: !!r.unfetched } : null,
      ahead: null, behind: null, vsMain: (l && l.vsBase) || (r && r.vsBase) || null, pr: null,
    };
    if (l && r) { if (l.oid === r.oid) { row.ahead = 0; row.behind = 0; } else { row.ahead = l.ahead || 0; row.behind = l.behind || 0; } }
    row.state = l && r ? (row.ahead && row.behind ? 'diverged' : row.ahead ? 'ahead' : row.behind ? 'behind' : l.oid === r.oid ? 'synced' : 'diverged')
      : l ? (l.upstreamGone ? 'gone' : 'laptop-only') : 'github-only';
    if (!row.isDefault) {
      const key = rName || (l && l.upstream && l.upstream.startsWith('origin/') ? l.upstream.slice(7) : name);
      const op = openBy.get(key), mp = mergedBy.get(key);
      if (op) row.pr = { number: op.number, url: op.url, state: 'OPEN', isDraft: op.isDraft, title: op.title, checks: op.checks, isBot: op.isBot };
      else if (mp) row.pr = { number: mp.number, url: mp.url, state: 'MERGED', title: mp.title, mergedAt: mp.mergedAt };
    }
    const tip = l || r;
    row.t = Math.max(l ? l.t : 0, r ? r.t : 0);
    row.stale = Date.now() - row.t > 60 * 86400000;
    const unique = row.vsMain ? row.vsMain.ahead : null;
    const merged = row.pr && row.pr.state === 'MERGED' && !row.ahead && (!tip || !mergedBy.get(row.remote ? row.remote.name : name) || mergedBy.get(row.remote ? row.remote.name : name).headOid === tip.oid || unique === 0 || row.state === 'gone');
    // "Done" = nothing here that main doesn't already have, so there is nothing left to merge.
    row.done = !row.isDefault && !(row.pr && row.pr.state === 'OPEN') && !(row.local && row.local.current) && (unique === 0 || !!merged);
    return row;
  };
  if (c && c.local) {
    const claimed = new Set();
    for (const [name, l] of c.local) {
      let rName = null;
      if (l.upstream && l.upstream.startsWith('origin/')) rName = l.upstream.slice(7);
      else if (!l.upstream && c.remoteRefs.has(name)) rName = name;
      const r = rName && !l.upstreamGone ? c.remoteRefs.get(rName) : null;
      if (r) claimed.add(rName);
      rows.push(make(name, l, r || null, r ? rName : null));
    }
    for (const [name, r] of c.remoteRefs) if (!claimed.has(name)) rows.push(make(name, null, r, name));
    if (gh) for (const b of gh.branches) if (!c.remoteRefs.has(b.name)) rows.push(make(b.name, null, { ...b, vsBase: null, unfetched: true }, b.name));
  } else if (gh) {
    for (const b of gh.branches) rows.push(make(b.name, null, { ...b, vsBase: null }, b.name));
  }
  rows.sort((a, b) => (b.isDefault - a.isDefault) || ((b.local && b.local.current ? 1 : 0) - (a.local && a.local.current ? 1 : 0)) || (b.t - a.t));
  return rows;
}

function buildTodos(g, p, rows, gh, cloneParent) {
  const out = [];
  const q = s => P.shellQuote(s);
  if (!p) {
    if (gh && !gh.isArchived) out.push({ k: 'clone', text: 'This repo is only on GitHub. Nothing on this computer (including review agents) can see it until it is cloned.', cmd: `git clone ${gh.url}.git ${q(path.join(cloneParent, gh.name))}` });
    return out;
  }
  if (p.error) { out.push({ k: 'error', tone: 'bad', text: `Git could not read this folder: ${p.error}` }); return out; }
  const G = `git -C ${q(p.path)}`;
  const def = p.defaultBranch;
  const dirty = p.dirty.total;
  if (p.op) out.push({ k: 'op', tone: 'bad', text: `A ${p.op} was started in this folder and never finished. Finish or cancel it before anything else here.`, cmd: `${G} status` });
  const d = rows.find(r => r.isDefault);
  const onDef = p.head.branch === def;
  const act = g.kind === 'github' && pullPlan(p).steps.length ? 'pull' : undefined;   // the Pull button can do this one
  if (d && d.local && d.remote) {
    if (d.state === 'behind') {
      out.push(onDef
        ? { k: 'pull', text: `GitHub has ${plural(d.behind, 'commit')} on ${def} that this computer does not. Pull to bring ${d.behind === 1 ? 'it' : 'them'} down.${dirty ? ' Your uncommitted files are left alone unless they clash.' : ''}`, cmd: `${G} pull --ff-only`, act }
        : { k: 'pull', act, text: `GitHub has ${plural(d.behind, 'commit')} on ${def} that this computer does not. The folder is on a different branch (${p.head.branch || 'none'}), so this updates ${def} without switching branches.`, cmd: `${G} fetch origin ${def}:${def}` });
    } else if (d.state === 'ahead') {
      out.push({ k: 'push', text: `${plural(d.ahead, 'commit')} on ${def} exist${d.ahead === 1 ? 's' : ''} only on this computer. Push to send ${d.ahead === 1 ? 'it' : 'them'} to GitHub. This goes straight onto ${def}, with no pull request.`, cmd: `${G} push origin ${def}` });
    } else if (d.state === 'diverged') {
      out.push({ k: 'diverged', tone: 'bad', text: `${def} has moved in both places: ${plural(d.ahead, 'commit')} only here and ${plural(d.behind, 'commit')} only on GitHub. The two need combining before either side is complete. Ask Claude to reconcile them, or pull with rebase and then push.`, cmd: `${G} pull --rebase origin ${def}` });
    }
  }
  if (dirty) {
    const parts = [];
    const changed = p.dirty.total - p.dirty.untracked;
    if (changed) parts.push(`${changed} changed`);
    if (p.dirty.untracked) parts.push(`${p.dirty.untracked} new`);
    out.push({ k: 'dirty', text: `${plural(dirty, 'file')} in this folder ${dirty === 1 ? 'is' : 'are'} not committed (${parts.join(', ')}). Uncommitted work exists only in this folder and cannot be pushed.`, cmd: `${G} status --short` });
  }
  const cur = rows.find(r => r.local && r.local.current);
  if (cur && !cur.isDefault) {
    if (cur.state === 'behind') out.push({ k: 'pull', text: `The branch this folder is on (${cur.name}) is ${plural(cur.behind, 'commit')} behind its GitHub copy.`, cmd: `${G} pull --ff-only`, act });
    else if (cur.state === 'ahead') out.push({ k: 'push', text: `The branch this folder is on (${cur.name}) has ${plural(cur.ahead, 'commit')} that are not on GitHub.`, cmd: `${G} push` });
    else if (cur.state === 'diverged') out.push({ k: 'diverged', tone: 'bad', text: `The branch this folder is on (${cur.name}) has changed both here and on GitHub.` });
    else if (cur.state === 'laptop-only' && cur.vsMain && cur.vsMain.ahead) out.push({ k: 'push', text: `The branch this folder is on (${cur.name}) has never been pushed. Its ${plural(cur.vsMain.ahead, 'commit')} exist${cur.vsMain.ahead === 1 ? 's' : ''} only here.`, cmd: `${G} push -u origin ${cur.name}` });
  }
  const names = list => list.slice(0, 3).map(r => r.name).join(', ') + (list.length > 3 ? ` and ${list.length - 3} more` : '');
  const laptopOnly = rows.filter(r => !r.done && !r.isDefault && r !== cur && r.state === 'laptop-only' && r.vsMain && r.vsMain.ahead > 0);
  const unpushed = laptopOnly.filter(r => !r.local.worktree), side = laptopOnly.filter(r => r.local.worktree);
  if (unpushed.length) out.push({ k: 'push', text: `${plural(unpushed.length, 'branch', 'branches')} with commits exist${unpushed.length === 1 ? 's' : ''} only on this computer: ${names(unpushed)}. Push any you want kept on GitHub.`, cmd: `${G} push -u origin ${unpushed[0].name}` });
  if (side.length) out.push({ k: 'info', text: `${plural(side.length, 'worktree')} (side folders that agents work in) ${side.length === 1 ? 'holds' : 'hold'} commits that are not in ${def} and not on GitHub. If that work already reached ${def} another way, they are leftovers.` });
  if (g.kind === 'gone') out.push({ k: 'info', text: `This folder is linked to ${p.remote.full} on GitHub, which no longer exists there (deleted or renamed). Its history is only on this computer now.` });
  const lag = rows.filter(r => !r.isDefault && r !== cur && (r.state === 'behind' || r.state === 'ahead' || r.state === 'diverged') && !r.done);
  if (lag.length) out.push({ k: 'info', text: `${plural(lag.length, 'other branch', 'other branches')} differ${lag.length === 1 ? 's' : ''} between this computer and GitHub: ${names(lag)}. See the branch rows below.` });
  const gone = rows.filter(r => r.state === 'gone' && !(r.local && r.local.current));
  if (gone.length) out.push({ k: 'tidy', text: `${plural(gone.length, 'local branch', 'local branches')} ${gone.length === 1 ? 'was' : 'were'} deleted on GitHub, which usually means the pull request merged: ${names(gone)}. Safe to delete here. If Git refuses, the branch still holds something ${def} does not.`, cmd: `${G} branch -d ${gone.slice(0, 6).map(r => r.name).join(' ')}` });
  if (gh) {
    const mine = gh.openPRs.filter(x => !x.isBot), bots = gh.openPRs.filter(x => x.isBot);
    for (const x of mine.slice(0, 4)) {
      const bits = [];
      if (x.checks === 'FAILURE' || x.checks === 'ERROR') bits.push('its checks are failing');
      if (x.mergeable === 'CONFLICTING') bits.push('it conflicts with ' + x.base);
      out.push({ k: 'pr', tone: bits.length ? 'bad' : null, text: `Pull request #${x.number} “${x.title}” is open${x.isDraft ? ' as a draft' : ''}${bits.length ? ', and ' + bits.join(' and ') : ''}. Its commits are on GitHub but not in ${x.base} until it is merged.`, link: x.url, linkText: `Open #${x.number} on GitHub` });
    }
    if (mine.length > 4) out.push({ k: 'pr', text: `${mine.length - 4} more open pull requests.`, link: gh.url + '/pulls', linkText: 'See all on GitHub' });
    if (bots.length) out.push({ k: 'pr', text: `${plural(bots.length, 'automated pull request')} (dependency updates and similar) ${bots.length === 1 ? 'is' : 'are'} waiting for you to merge or close.`, link: gh.url + '/pulls', linkText: 'See them on GitHub' });
    const loose = rows.filter(r => !r.done && !r.isDefault && r.state === 'github-only' && !r.pr && r.vsMain && r.vsMain.ahead > 0);
    if (loose.length) out.push({ k: 'info', text: `${plural(loose.length, 'branch', 'branches')} on GitHub ${loose.length === 1 ? 'has' : 'have'} commits that are not in ${def} and no pull request: ${names(loose)}.` });
  }
  if (g.clones.length > 1) out.push({ k: 'copies', text: `This repo is on this computer in ${g.clones.length} folders. Anything pointed at one of the other folders may be reading old code. They are listed under “Elsewhere on this computer”.` });
  if (p.stashes) out.push({ k: 'stash', text: `${plural(p.stashes, 'stash', 'stashes')}: changes that were set aside and never put back.`, cmd: `${G} stash list` });
  const meta = metaFor(p.path);
  if (meta.fetchError) out.push({ k: 'error', tone: 'bad', text: `Could not check GitHub for this folder (${meta.fetchError}). The GitHub side shown here is as of the last successful check.` });
  if (g.kind === 'local') out.push({ k: 'info', text: p.head.unborn ? 'This folder is a git repo with no commits yet and no connection to GitHub.' : 'This folder is not connected to GitHub. Its history exists only on this computer.' });
  return out;
}

function viewClone(c, primary) {
  const meta = metaFor(c.path);
  const v = { path: c.path, display: c.display, folder: c.folder, primary, suspect: SUSPECT.test(c.path), error: c.error || null };
  if (c.error) return v;
  const def = c.defaultBranch, l = def && c.local.get(def), r = def && c.remoteRefs.get(def);
  let main = { state: 'unknown', ahead: 0, behind: 0 };
  if (l && r) { const a = l.oid === r.oid ? 0 : l.ahead || 0, b = l.oid === r.oid ? 0 : l.behind || 0; main = { state: a && b ? 'diverged' : a ? 'ahead' : b ? 'behind' : 'synced', ahead: a, behind: b }; }
  else if (l) main = { state: 'laptop-only', ahead: 0, behind: 0 };
  else if (r) main = { state: 'github-only', ahead: 0, behind: 0 };
  return { ...v, head: { branch: c.head.branch, detached: c.head.detached, unborn: c.head.unborn }, dirty: c.dirty, defaultBranch: def, main,
    worktrees: c.worktrees.map(w => ({ display: w.display, branch: w.branch, detached: w.detached, prunable: w.prunable, dirty: w.dirty, t: w.t || null, unique: w.unique == null ? null : w.unique })),
    stashes: c.stashes, op: c.op, lastFetch: c.lastFetch, fetchError: meta.fetchError || null, fetching: !!meta.fetching,
    pull: (plan => (plan.steps.length ? { count: plan.count, dirty: c.dirty.total } : null))(c.remote ? pullPlan(c) : { steps: [] }) };
}

function viewRepo(g, cloneParent) {
  const clones = g.clones.slice().sort((a, b) => cloneScore(b) - cloneScore(a));
  const p = clones[0] || null;
  const gh = g.gh;
  let usable = p && !p.error ? p : null;
  if (usable && g.kind === 'gone') {
    // The GitHub repo no longer exists, so what this folder remembers about it counts for nothing.
    const local = new Map([...usable.local].map(([k, l]) => [k, { ...l, upstream: null, upstreamGone: false, ahead: 0, behind: 0 }]));
    usable = { ...usable, local, remoteRefs: new Map() };
  }
  const rows = branchRows(usable, gh);
  const d = rows.find(r => r.isDefault) || null;
  const v = {
    id: g.key, kind: g.kind,
    name: gh ? gh.name : (p.remote && p.remote.full ? p.remote.full.split('/').pop() : p.folder),
    fullName: gh ? gh.fullName : (p.remote && p.remote.full) || null,
    url: gh ? gh.url : (p.remote && p.remote.host === 'github.com' ? 'https://github.com/' + p.remote.full : null),
    gh: null, clones: clones.map((c, i) => viewClone(c, i === 0)),
  };
  // the big lane on the repo's row: the main branch, laptop vs GitHub
  if (!p) v.lane = { state: 'github-only', hasL: false, hasR: true, ahead: 0, behind: 0, branch: gh.defaultBranch };
  else if (!usable) v.lane = { state: 'unknown', hasL: true, hasR: !!gh, ahead: 0, behind: 0, branch: null };
  else if (d) v.lane = { state: d.state, hasL: !!d.local, hasR: !!d.remote, ahead: d.ahead || 0, behind: d.behind || 0, branch: d.name };
  else v.lane = { state: g.kind === 'local' || !usable.remote ? 'laptop-only' : 'unknown', hasL: true, hasR: false, ahead: 0, behind: 0, branch: usable.head.branch };

  const mergedOnLaptop = mp => {
    if (!usable || !usable.timeline || !mp.mergeOid) return null;
    if (usable.timeline.github.some(x => x.oid === mp.mergeOid)) return false;
    return usable.timeline.github.length >= 40 ? null : !!(d && d.local);
  };
  if (gh) v.gh = {
    isPrivate: gh.isPrivate, isArchived: gh.isArchived, isFork: gh.isFork, pushedAt: gh.pushedAt, defaultBranch: gh.defaultBranch, ci: gh.ci,
    branchCount: gh.branchCount, openPRs: gh.openPRs,
    mergedPRs: gh.mergedPRs.slice(0, 6).map(m => ({ number: m.number, title: m.title, url: m.url, head: m.head, mergedAt: m.mergedAt, author: m.author, onLaptop: mergedOnLaptop(m) })),
  };

  v.branches = rows.filter(r => !r.done).map(r => ({ ...r, local: r.local && { ...r.local, oid: undefined }, remote: r.remote && { ...r.remote, oid: undefined } }));
  v.done = rows.filter(r => r.done).map(r => ({ name: r.name, where: r.local && r.remote ? 'both' : r.local ? 'laptop' : 'github', pr: r.pr ? { number: r.pr.number, url: r.pr.url } : null, t: r.t, gone: r.state === 'gone' }));

  if (usable && usable.timeline) {
    const tl = usable.timeline;
    const tag = (list, where) => list.map(x => ({ short: x.oid.slice(0, 7), t: x.t, author: x.author, subject: x.subject, where }));
    const gone = g.kind === 'gone';
    const moving = [...tag(tl.laptop, 'laptop'), ...tag(gone ? [] : tl.github, 'github')].sort((a, b) => b.t - a.t);
    v.timeline = { branch: tl.branch, noRemote: !!tl.noRemote || gone, noLocal: !!tl.noLocal, items: [...moving.slice(0, 14), ...tag(tl.both, gone ? 'laptop' : tl.noLocal ? 'github' : 'both')], hidden: Math.max(0, moving.length - 14) };
  } else v.timeline = null;

  v.todo = buildTodos({ ...g, clones }, p, rows, gh, cloneParent);

  // one-line summary and how loudly to show it
  const dirty = usable ? usable.dirty.total : 0;
  const cur = rows.find(r => r.local && r.local.current);
  const sum = { pull: false, push: false, dirty: dirty > 0, dirtyFiles: dirty, prs: gh ? gh.openPRs.length : 0, toPush: 0, toPull: 0, synced: false, headline: '' };
  if (d && d.local && d.remote) { sum.toPush = d.ahead || 0; sum.toPull = d.behind || 0; }
  if (cur && !cur.isDefault && cur.remote) { sum.toPush += cur.ahead || 0; sum.toPull += cur.behind || 0; }
  sum.pull = sum.toPull > 0; sum.push = sum.toPush > 0;
  const st = v.lane.state;
  if (!p) sum.headline = gh.isArchived ? 'Archived on GitHub, not on this computer' : 'Only on GitHub, not on this computer';
  else if (p.error) sum.headline = 'Git could not read this folder';
  else if (g.kind === 'local') sum.headline = usable.head.unborn ? 'Only on this computer, nothing committed yet' : 'Only on this computer, not on GitHub';
  else if (g.kind === 'gone') sum.headline = 'Its GitHub repo no longer exists';
  else if (st === 'behind') sum.headline = `${plural(d.behind, 'commit')} behind GitHub`;
  else if (st === 'ahead') sum.headline = `${plural(d.ahead, 'commit')} not pushed to GitHub yet`;
  else if (st === 'diverged') sum.headline = 'Changed both here and on GitHub';
  else if (st === 'synced') { sum.synced = !dirty && !sum.pull && !sum.push; sum.headline = dirty ? `Commits match, but ${plural(dirty, 'file')} not committed` : 'Matches GitHub'; }
  else sum.headline = 'Could not compare the two sides';
  v.summary = sum;
  const unpushedBranches = rows.some(r => !r.done && r.state === 'laptop-only' && r.vsMain && r.vsMain.ahead > 0);
  v.level = g.kind === 'external' || (gh && gh.isArchived) ? 'muted'
    : (sum.pull || sum.push || st === 'diverged' || dirty || (usable && usable.op) || (p && p.error)) ? 'act'
    : (sum.prs || unpushedBranches || (cur && !cur.isDefault) || g.kind === 'local' || g.kind === 'gone' || !p) ? 'watch' : 'ok';
  v.sortT = Math.max(gh ? gh.pushedAt : 0, ...rows.slice(0, 40).map(r => r.t || 0), 0);

  // recent events for the "latest activity" feed
  const acts = []; const seen = new Set();
  const add = (x, where, branch) => { if (!x || !x.t || seen.has(x.oid)) return; seen.add(x.oid); acts.push({ t: x.t, kind: 'commit', where, branch, subject: x.subject, author: x.author, short: x.short || x.oid.slice(0, 7) }); };
  for (const r of rows) {
    if (r.remote) add(r.remote, !r.local ? (usable && r.isDefault ? 'github' : 'github') : r.behind === 0 ? 'both' : 'github', r.remote.name);
    if (r.local && (!r.remote || r.local.oid !== r.remote.oid)) add(r.local, !r.remote ? 'laptop' : r.ahead === 0 ? 'both' : 'laptop', r.name);
  }
  if (gh) {
    for (const x of gh.openPRs) acts.push({ t: x.createdAt, kind: 'pr-open', where: 'github', number: x.number, subject: x.title, author: x.author, url: x.url, isDraft: x.isDraft });
    for (const x of gh.mergedPRs.slice(0, 6)) acts.push({ t: x.mergedAt, kind: 'pr-merged', where: 'github', number: x.number, subject: x.title, author: x.author, url: x.url });
  }
  v._acts = acts.sort((a, b) => b.t - a.t).slice(0, 6).map(a => ({ ...a, repo: v.name, repoId: v.id }));
  return v;
}

function rebuild() {
  const groups = new Map();
  for (const [key, r] of S.gh.repos) groups.set(key, { key, kind: 'github', gh: r, clones: [] });
  for (const c of S.clones.values()) {
    const key = c.remote && c.remote.key;
    if (!key) {
      const lk = 'local:' + (c.root || c.path);
      const lg = groups.get(lk) || { key: lk, kind: 'local', gh: null, clones: [] };
      lg.clones.push(c); groups.set(lk, lg);
      continue;
    }
    let g = groups.get(key);
    if (!g) {
      // Until GitHub has answered once, assume a github.com remote is yours rather than calling it someone else's.
      const yours = S.gh.ok && c.remote.host === 'github.com' && S.gh.login && c.remote.full.toLowerCase().startsWith(S.gh.login.toLowerCase() + '/');
      // Yours by name but not in your GitHub list: the repo was deleted or renamed there.
      groups.set(key, g = { key, kind: !S.gh.ok ? 'github' : yours ? 'gone' : 'external', gh: null, clones: [] });
    }
    g.clones.push(c);
  }
  // where you normally keep repos, used when suggesting where to clone
  const parents = new Map();
  for (const c of S.clones.values()) if (!SUSPECT.test(c.path)) { const d = path.dirname(c.path); parents.set(d, (parents.get(d) || 0) + 1); }
  const cloneParent = [...parents.entries()].sort((a, b) => b[1] - a[1])[0];
  const repos = [...groups.values()].map(g => viewRepo(g, cloneParent ? cloneParent[0] : path.join(HOME, 'GitHub')));
  const rank = { act: 0, watch: 1, ok: 2, muted: 3 };
  repos.sort((a, b) => rank[a.level] - rank[b.level] || b.sortT - a.sortT);
  const activity = repos.filter(r => r.level !== 'muted').flatMap(r => r._acts).sort((a, b) => b.t - a.t).slice(0, 24);
  for (const r of repos) delete r._acts;
  const mine = repos.filter(r => r.level !== 'muted');
  const totals = {
    toPush: mine.reduce((n, r) => n + r.summary.toPush, 0),
    toPull: mine.reduce((n, r) => n + r.summary.toPull, 0),
    folders: S.clones.size,
    dirtyRepos: mine.filter(r => r.summary.dirty).length,
    dirtyFiles: mine.reduce((n, r) => n + r.summary.dirtyFiles, 0),
    ghRepos: S.gh.repos.size,
    openPRs: mine.reduce((n, r) => n + r.summary.prs, 0),
  };
  const content = {
    app: { name: pkg.name, version: pkg.version, update: S.update },
    env: { platform: process.platform, scanned: S.localAt > 0, git: { ok: GIT.ok, version: GIT.text, problem: GIT.problem, need: P.MIN_GIT.join('.') } },
    settings: { allowPull: !!cfg.allowPull, roots: S.roots, home: HOME, firstRun: S.firstRun, autostart: S.autostart },
    github: { login: S.gh.login, ok: S.gh.ok, error: S.gh.error, signedIn: !!S.gh.signedIn, rejected: !!S.gh.rejected,
      checked: S.gh.at > 0, source: S.gh.source ? github.SOURCES[S.gh.source] : null, tokenSaved: S.tokenSaved, off: !!process.env.REPOMAP_OFFLINE },
    totals, repos, activity,
  };
  // Times inside the content only change when something really happened, so the version is stable while nothing moves.
  S.payload = { version: sha(JSON.stringify(content, (k, v) => (k === 'fetching' ? undefined : v))).slice(0, 12) + ':' + [...S.meta.values()].filter(m => m.fetching).length, ...content };
}

// ---------- background loops ----------
async function loop(name, fn, everyMs) {
  for (;;) {
    const t = Date.now();
    try { await fn(); } catch (e) { log(name, 'failed:', e && e.message ? e.message : e); }
    const took = Date.now() - t;
    // Never spend more than about a quarter of the time working: a slower computer simply refreshes less often.
    await sleep(Math.max(2000, everyMs - took, took * 3));
  }
}
const refreshNow = single(async () => {
  S.discoveredAt = 0;
  await scanAll();
  await pollGithub();
  await syncFetches(true);
  await scanAll();
});

// Once a day, ask the npm registry whether a newer Repo Map exists. Only the package name is sent.
// Stays off until package.json says the name has been published (see PUBLISHING.md).
async function checkForUpdate() {
  if (!cfg.updateCheck || !(pkg.repoMap && pkg.repoMap.updateCheck === true) || process.env.REPOMAP_OFFLINE) return;
  const latest = await new Promise(resolve => {
    const req = https.get(`https://registry.npmjs.org/${pkg.name.replace('/', '%2f')}/latest`, { timeout: 15000, headers: { accept: 'application/json', 'user-agent': 'repo-map' } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; if (text.length > 500000) req.destroy(); });
      res.on('end', () => { try { resolve(res.statusCode === 200 ? String(JSON.parse(text).version) : null); } catch { resolve(null); } });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
  const update = latest && /^\d+\.\d+\.\d+/.test(latest) && P.newer(latest, pkg.version) ? { latest } : null;
  if (JSON.stringify(update) !== JSON.stringify(S.update)) { S.update = update; rebuild(); }
}

// ---------- settings changed from the page ----------
function applyConfig() {
  cfg = { ...config.load(), ...overrides };
  skip = P.skipper(cfg.skipDirs);
  if (!S.roots.length) S.roots = cfg.roots.map(r => { const dir = path.resolve(expand(r)); return { path: dir, display: tilde(dir), ok: true }; });
}

async function applySettings(body) {
  const patch = {};
  if (typeof body.allowPull === 'boolean') patch.allowPull = body.allowPull;
  let rootsChanged = false;
  if (Array.isArray(body.roots)) {
    const roots = [];
    for (const raw of body.roots.slice(0, 30)) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const typed = expand(raw);
      if (!path.isAbsolute(typed)) return { ok: false, message: `“${raw.trim()}” is not a full path. Give the whole path to the folder, for example ${path.join(HOME, 'Projects')}` };
      const dir = path.resolve(typed);
      let st = null;
      try { st = await fsp.stat(dir); } catch { /* handled below */ }
      if (!st) return { ok: false, message: `There is no folder at ${dir}. Check the spelling and try again.` };
      if (!st.isDirectory()) return { ok: false, message: `${dir} is a file, not a folder.` };
      const keep = P.sameName(dir, HOME) ? '~' : dir;
      if (!roots.some(r => P.sameName(r, keep))) roots.push(keep);
    }
    if (!roots.length) return { ok: false, message: 'Keep at least one folder for Repo Map to look in.' };
    patch.roots = roots; rootsChanged = true;
    delete overrides.roots;
  }
  config.save(patch);
  S.firstRun = false;
  if (rootsChanged) {
    // Forget everything found so far and look again from the new list.
    S.gen++; discovering = null; S.roots = []; S.paths = []; S.clones = new Map(); S.discoveredAt = 0; S.localAt = 0;
  }
  applyConfig();
  rebuild();
  if (rootsChanged) scanAll().catch(() => {}).then(() => { S.discoveredAt = 0; return scanAll(); }).catch(() => {});
  return { ok: true };
}

async function saveToken(body) {
  const token = String((body && body.token) || '').trim();
  if (!/^[A-Za-z0-9_]{30,400}$/.test(token)) return { ok: false, message: 'That does not look like a GitHub token. Copy the whole thing: it starts with github_pat_ or ghp_' };
  let login = null;
  try { login = await github.whoami(token); }
  catch (e) {
    return { ok: false, message: e.code === 'AUTH' ? 'GitHub did not accept that token. Check that all of it was copied and that it has not expired.' : `Could not reach GitHub to check the token (${e.message}).` };
  }
  github.save(token);
  resetGithub();
  return { ok: true, login };
}
function resetGithub() {
  S.tokenSaved = !!github.saved();
  S.ghGen++; S.gh = blankGh(); github.forget();
  rebuild();
  if (GIT.ok) pollGithub().catch(() => {});
}

// ---------- web server ----------
const PAGE = path.join(__dirname, '..', 'public', 'index.html');
const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
  // No other site may put this page in a frame, and the page itself loads nothing from anywhere else.
  'content-security-policy': "default-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
};
function send(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(obj));
}
function readJson(req) {
  return new Promise(resolve => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; if (body.length > 16384) { req.destroy(); resolve(null); } });
    req.on('end', () => { try { const j = JSON.parse(body || '{}'); resolve(j && typeof j === 'object' && !Array.isArray(j) ? j : null); } catch { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}
// Only the Repo Map page itself may ask for anything to change: the request must come from this page's own
// address and carry a header that other web pages and plain forms cannot add.
const fromPage = req => HOSTS.has(String(req.headers.origin || '').replace(/^https?:\/\//, '').toLowerCase()) && req.headers['x-repo-map'] === '1';

function handler(req, res) {
  // Only answer requests that are really addressed to this computer.
  if (!HOSTS.has(String(req.headers.host || '').toLowerCase())) { res.writeHead(403); return res.end('forbidden'); }
  const url = new URL(req.url, 'http://localhost');
  const route = req.method + ' ' + url.pathname;
  if (route === 'GET /' || route === 'GET /index.html') {
    fs.readFile(PAGE, (err, buf) => {
      if (err) { res.writeHead(500); return res.end('index.html is missing'); }
      res.writeHead(200, PAGE_HEADERS);
      res.end(buf);
    });
    return;
  }
  if (route === 'GET /api/state') {
    return send(res, 200, {
      ...S.payload, pid: process.pid,
      timing: { now: Date.now(), localAt: S.localAt, githubAt: S.gh.at, fetching: [...S.meta.values()].filter(m => m.fetching).length, starting: GIT.ok && !S.localAt },
    });
  }
  if (!url.pathname.startsWith('/api/')) { res.writeHead(404); return res.end('not found'); }
  if (!fromPage(req)) return send(res, 403, { ok: false, message: 'Only the Repo Map page can do that.' });
  const answer = work => work.then(r => send(res, r.status || 200, r), e => send(res, 500, { ok: false, message: String(e && e.message ? e.message : e) }));
  const withBody = fn => answer(readJson(req).then(body => (body ? fn(body) : { status: 400, ok: false, message: 'That request could not be read.' })));
  if (route === 'POST /api/refresh') {
    if (GIT.ok) refreshNow().catch(e => log('refresh failed:', e.message));
    return send(res, 202, { ok: true });
  }
  if (route === 'POST /api/pull') return withBody(body => pullClone(body.path));
  if (route === 'POST /api/settings') return withBody(applySettings);
  if (route === 'POST /api/github-token') return withBody(saveToken);
  if (route === 'DELETE /api/github-token') { github.remove(); resetGithub(); return send(res, 200, { ok: true }); }
  res.writeHead(404); res.end('not found');
}

// A small note of which process is serving which port, so `repo-map stop` can find it.
function writePid() {
  const file = path.join(P.dataDir(), 'repo-map.pid');
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: PORT }) + '\n'); } catch { /* not essential */ }
  process.on('exit', () => { try { if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.unlinkSync(file); } catch { /* already gone */ } });
  // Asked to stop: leave cleanly, so the system does not treat it as a crash and start it again.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
}

async function background() {
  // No usable Git yet: the page explains what to install, and this keeps checking so it comes alive by itself.
  while (!GIT.ok) { rebuild(); await sleep(20000); if (locateGit()) log('found Git', GIT.text); }
  loop('scan', scanAll, cfg.localSeconds * 1000);
  await sleep(1500);
  loop('GitHub check', pollGithub, cfg.githubSeconds * 1000);
  loop('update check', checkForUpdate, 24 * 3600 * 1000);
}

// opts: { port, roots } from the command line. Rejects with code EADDRINUSE when the port is taken.
async function start(opts = {}) {
  const envPort = Number(process.env.REPOMAP_PORT);
  if (opts.port) overrides.port = Number(opts.port);
  else if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) overrides.port = envPort;
  const roots = opts.roots && opts.roots.length ? opts.roots : String(process.env.REPOMAP_ROOTS || '').split(path.delimiter).filter(Boolean);
  if (roots.length) overrides.roots = roots;
  S.firstRun = !config.exists();
  S.tokenSaved = !!github.saved();
  S.autostart = autostart.status().installed;
  applyConfig();
  PORT = cfg.port;
  HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`]);
  locateGit();
  rebuild();
  await new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(PORT, '127.0.0.1', () => { server.removeListener('error', reject); server.on('error', e => log('server error:', e.message)); resolve(); });
  });
  http.createServer(handler).on('error', () => {}).listen(PORT, '::1');   // also answer on IPv6 localhost when available
  writePid();
  log(`Repo Map ${pkg.version} is running at http://localhost:${PORT}` + (GIT.ok ? ` (Git ${GIT.text})` : ' (Git not found yet)'));
  background().catch(e => log('stopped working:', e && e.message ? e.message : e));
  return { port: PORT, url: `http://localhost:${PORT}` };
}

module.exports = { start, parseRemote, parseStatus, parseWorktrees, pullPlan, explainPullFailure };
