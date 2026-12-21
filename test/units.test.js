'use strict';
// The pure pieces: paths on each operating system, reading Git's output, and the login files.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const P = require('../lib/platform');
const config = require('../lib/config');
const github = require('../lib/github');
const autostart = require('../lib/autostart');
const server = require('../lib/server');

test('Repo Map keeps its own files in the usual place for each system', () => {
  assert.equal(P.dataDir('win32', { LOCALAPPDATA: 'C:\\Users\\Ann\\AppData\\Local' }, 'C:\\Users\\Ann'), 'C:\\Users\\Ann\\AppData\\Local\\RepoMap');
  assert.equal(P.dataDir('win32', {}, 'C:\\Users\\Ann'), 'C:\\Users\\Ann\\AppData\\Local\\RepoMap');
  assert.equal(P.dataDir('darwin', {}, '/Users/ann'), '/Users/ann/Library/Application Support/RepoMap');
  assert.equal(P.dataDir('linux', {}, '/home/ann'), '/home/ann/.local/share/repo-map');
  assert.equal(P.dataDir('linux', { XDG_DATA_HOME: '/data' }, '/home/ann'), '/data/repo-map');
  assert.equal(P.dataDir('darwin', { REPOMAP_HOME: '/tmp/x' }, '/Users/ann'), '/tmp/x');
  assert.equal(P.logPath('darwin', {}, '/Users/ann'), '/Users/ann/Library/Logs/RepoMap.log');
  assert.equal(P.logPath('win32', { LOCALAPPDATA: 'C:\\L' }, 'C:\\Users\\Ann'), 'C:\\L\\RepoMap\\repo-map.log');
});

test('paths under the home folder are shown short, and only those', () => {
  assert.equal(P.tilde('/Users/ann/GitHub/app', '/Users/ann', false), '~/GitHub/app');
  assert.equal(P.tilde('/Users/ann', '/Users/ann', false), '~');
  assert.equal(P.tilde('/Users/annabel/app', '/Users/ann', false), '/Users/annabel/app');
  assert.equal(P.tilde('C:\\Users\\Ann\\source\\repos\\app', 'C:\\Users\\Ann', true), '~\\source\\repos\\app');
  assert.equal(P.tilde('c:\\users\\ann\\app', 'C:\\Users\\Ann', true), '~\\app');
  assert.equal(P.tilde('D:\\work\\app', 'C:\\Users\\Ann', true), 'D:\\work\\app');
});

test('a pasted path loses its quotes and its ~', () => {
  assert.equal(P.expand('~', '/home/ann'), '/home/ann');
  assert.equal(P.expand('  "D:\\Projects"  ', '/home/ann'), 'D:\\Projects');
  assert.equal(P.expand('~/code', '/home/ann'), path.join('/home/ann', 'code'));
});

test('paths in commands are quoted for the shell people will paste them into', () => {
  assert.equal(P.shellQuote('C:\\Users\\Ann\\My Repos\\app', true), '"C:\\Users\\Ann\\My Repos\\app"');
  assert.equal(P.shellQuote('/Users/ann/GitHub/app', false), '/Users/ann/GitHub/app');
  assert.equal(P.shellQuote('/Users/ann/My Repos/it\'s', false), `'/Users/ann/My Repos/it'\\''s'`);
});

test('folders that never hold repos are skipped, whatever their capitals on Windows and macOS', () => {
  const win = P.skipper([], 'win32'), mac = P.skipper(['Scratch'], 'darwin'), linux = P.skipper([], 'linux');
  for (const n of ['AppData', 'appdata', 'node_modules', '.git', '$Recycle.Bin', 'Program Files']) assert.equal(win(n), true, n);
  for (const n of ['Documents', 'source', 'OneDrive', 'GitHub']) assert.equal(win(n), false, n);
  assert.equal(mac('Library'), true); assert.equal(mac('scratch'), true); assert.equal(mac('Documents'), false);
  assert.equal(linux('snap'), true); assert.equal(linux('Library'), false);
});

test('version numbers compare as numbers', () => {
  assert.equal(P.atLeast([2, 41, 0], [2, 41]), true);
  assert.equal(P.atLeast([2, 39, 5], [2, 41]), false);
  assert.equal(P.atLeast([3, 0, 0], [2, 41]), true);
  assert.equal(P.newer('0.10.0', '0.9.9'), true);
  assert.equal(P.newer('0.1.0', '0.1.0'), false);
  assert.equal(P.newer('0.1.0', '0.2.0'), false);
});

test('a Git remote address is read the same however it is written', () => {
  const key = u => { const r = server.parseRemote(u); return r && r.key; };
  for (const u of ['https://github.com/Ann/App.git', 'https://github.com/Ann/App', 'git@github.com:Ann/App.git', 'ssh://git@github.com/Ann/App.git',
    'https://ann:secret@github.com/Ann/App.git', 'ssh://git@ssh.github.com:443/Ann/App.git']) assert.equal(key(u), 'github.com/ann/app', u);
  assert.equal(key('git@github-work:Ann/App.git'), 'github-work/ann/app');
  // another folder on the same computer is not a host, on any system
  for (const u of ['C:\\repos\\origin.git', 'C:/repos/origin.git', '/srv/git/origin.git', '../origin.git', 'file:///srv/origin.git', '\\\\server\\share\\origin.git']) assert.equal(key(u), null, u);
  assert.equal(server.parseRemote(''), null);
  assert.equal(JSON.stringify(server.parseRemote('https://ann:secret@github.com/Ann/App.git')).includes('secret'), false);
});

test('git status is read correctly, with Windows line endings too', () => {
  const out = ['# branch.oid 1234abcd', '# branch.head main', '# branch.upstream origin/main', '# branch.ab +2 -3', '# stash 1',
    '1 .M N... 100644 100644 100644 aaa bbb changed.txt', '1 A. N... 000000 100644 100644 aaa bbb added.txt', '1 MM N... 100644 100644 100644 aaa bbb both.txt',
    '? new.txt', 'u UU N... 100644 100644 100644 100644 a b c clash.txt', ''];
  for (const eol of ['\n', '\r\n']) {
    const s = server.parseStatus(out.join(eol));
    assert.deepEqual({ head: s.head, ahead: s.ahead, behind: s.behind, total: s.total, untracked: s.untracked, conflicts: s.conflicts, stash: s.stash },
      { head: 'main', ahead: 2, behind: 3, total: 5, untracked: 1, conflicts: 1, stash: 1 });
  }
  assert.equal(server.parseStatus('# branch.oid (initial)\n# branch.head main\n').oid, null);
  assert.equal(server.parseStatus('# branch.oid 12\n# branch.head (detached)\n').detached, true);
});

test('worktrees are read from Git\'s list', () => {
  const list = server.parseWorktrees('worktree /r/app\nHEAD 111\nbranch refs/heads/main\n\nworktree /r/app-wt\nHEAD 222\nbranch refs/heads/agent/fix\n\nworktree /r/gone\nHEAD 333\ndetached\nprunable gitdir file points to non-existent location\n');
  assert.deepEqual(list.map(w => [w.path, w.branch || null, !!w.detached, !!w.prunable]), [['/r/app', 'main', false, false], ['/r/app-wt', 'agent/fix', false, false], ['/r/gone', null, true, true]]);
});

test('a pull is only ever planned as a fast-forward', () => {
  const clone = (cur, main, extra = {}) => ({ local: new Map([['main', { oid: 'a', ahead: 0, behind: 0, worktree: null, upstream: 'origin/main', ...main }], ...(extra.local || [])]),
    remoteRefs: new Map([['main', { oid: 'b' }]]), defaultBranch: 'main', head: { branch: cur }, path: '/r', op: extra.op || null });
  assert.deepEqual(server.pullPlan(clone('main', { behind: 2 })).steps.map(s => s.args), [['merge', '--ff-only', 'refs/remotes/origin/main']]);
  assert.deepEqual(server.pullPlan(clone('feature', { behind: 2 })).steps.map(s => s.args), [['fetch', '.', 'refs/remotes/origin/main:refs/heads/main']]);
  const diverged = server.pullPlan(clone('main', { behind: 2, ahead: 1 }));
  assert.equal(diverged.steps.length, 0); assert.match(diverged.blocked, /both here and on GitHub/);
  assert.equal(server.pullPlan(clone('feature', { behind: 2, worktree: '/elsewhere' })).steps.length, 0);
  assert.equal(server.pullPlan(clone('main', { behind: 2 }, { op: 'merge' })).steps.length, 0);
  assert.equal(server.pullPlan(clone('main', { behind: 0, oid: 'b' })).steps.length, 0);
  for (const step of [...server.pullPlan(clone('main', { behind: 2 })).steps, ...server.pullPlan(clone('feature', { behind: 2 })).steps]) {
    assert.ok(!step.args.some(a => /rebase|force|reset|push|^\+/.test(a)), step.args.join(' '));
  }
});

test('Git\'s refusals are explained in plain words', () => {
  assert.match(server.explainPullFailure('error: Your local changes to the following files would be overwritten by merge:\n\tfile.txt', 'main'), /Nothing was changed\. Files in this folder that are not committed clash/);
  assert.match(server.explainPullFailure('fatal: Not possible to fast-forward, aborting.', 'main'), /has moved both here and on GitHub/);
  assert.match(server.explainPullFailure("fatal: Unable to create '/r/.git/index.lock': File exists.", 'main'), /Another Git command is running/);
});

test('the sign-in Git already has can be read from its reply, and nothing else', () => {
  assert.equal(github.parseCredential('protocol=https\nhost=github.com\nusername=ann\npassword=gho_abc123\n'), 'gho_abc123');
  assert.equal(github.parseCredential('protocol=https\r\nhost=github.com\r\nusername=ann\r\npassword=gho_abc123\r\n'), 'gho_abc123');
  assert.equal(github.parseCredential('protocol=https\nhost=github.com\n'), null);
  assert.equal(github.parseCredential(null), null);
});

test('what GitHub says about a repo is reshaped, even when parts are missing', () => {
  const full = github.shapeRepo({
    nameWithOwner: 'Ann/App', name: 'App', url: 'https://github.com/Ann/App', isPrivate: true, isArchived: false, isFork: false, pushedAt: '2026-01-02T03:04:05Z',
    defaultBranchRef: { name: 'main', target: { oid: 'aaa', statusCheckRollup: { state: 'SUCCESS' } } },
    refs: { totalCount: 2, nodes: [{ name: 'main', target: { oid: 'aaa', committedDate: '2026-01-02T03:04:05Z', messageHeadline: 'hello', author: { name: 'Ann', user: { login: 'ann' } } } }, null] },
    open: { nodes: [{ number: 7, title: 'Add thing', url: 'u', isDraft: true, headRefName: 'thing', baseRefName: 'main', updatedAt: '2026-01-02T03:04:05Z', createdAt: '2026-01-01T03:04:05Z', author: { login: 'dependabot[bot]', __typename: 'Bot' }, mergeable: 'MERGEABLE', reviewDecision: null, commits: { nodes: [{ commit: { statusCheckRollup: null } }] } }] },
    merged: { nodes: [] },
  });
  assert.equal(full.key, 'github.com/ann/app'); assert.equal(full.ci, 'SUCCESS'); assert.equal(full.branches.length, 1);
  assert.equal(full.branchesComplete, false); assert.equal(full.openPRs[0].isBot, true); assert.equal(full.openPRs[0].checks, null);
  const bare = github.shapeRepo({ nameWithOwner: 'Ann/Empty', name: 'Empty', url: 'u', pushedAt: null, defaultBranchRef: null, refs: null, open: null, merged: null });
  assert.deepEqual([bare.defaultBranch, bare.branches.length, bare.openPRs.length, bare.mergedPRs.length, bare.pushedAt], [null, 0, 0, 0, 0]);
});

test('settings that make no sense fall back to the defaults', () => {
  const c = config.clean({ port: 'abc', maxDepth: 99, roots: [], allowPull: 'yes', skipDirs: ['tmp', 5], githubSeconds: 1 });
  assert.equal(c.port, 4517); assert.equal(c.maxDepth, 6); assert.deepEqual(c.roots, ['~']); assert.equal(c.allowPull, false);
  assert.deepEqual(c.skipDirs, ['tmp']); assert.equal(c.githubSeconds, 60);
  const d = config.clean({ port: 5000, roots: ['D:\\work', ' ~ '], allowPull: true });
  assert.equal(d.port, 5000); assert.deepEqual(d.roots, ['D:\\work', '~']); assert.equal(d.allowPull, true);
  assert.equal(config.DEFAULTS.allowPull, false, 'the Pull button must ship switched off');
});

test('the files that start Repo Map at login say exactly what to run', () => {
  const plist = autostart.plistText({ node: '/opt/homebrew/bin/node', script: '/Users/ann/Library/Application Support/RepoMap/app/bin/repo-map.js', log: '/Users/ann/Library/Logs/RepoMap.log', pathEnv: '/usr/bin:/bin' });
  assert.match(plist, /<string>\/opt\/homebrew\/bin\/node<\/string>\s*<string>\/Users\/ann\/Library\/Application Support\/RepoMap\/app\/bin\/repo-map\.js<\/string>\s*<string>serve<\/string>/);
  assert.match(plist, /<key>SuccessfulExit<\/key><false\/>/);
  assert.match(autostart.plistText({ node: '/n', script: '/Users/R&D <x>/s.js', log: '/l', pathEnv: '/p' }), /\/Users\/R&amp;D &lt;x&gt;\/s\.js/);
  const cmd = autostart.cmdText({ node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\Users\\100%Ann\\AppData\\Local\\RepoMap\\app\\bin\\repo-map.js' });
  assert.ok(cmd.includes('set "REPO_MAP_NODE=C:\\Program Files\\nodejs\\node.exe"'));
  assert.ok(cmd.includes('"%REPO_MAP_NODE%" "C:\\Users\\100%%Ann\\AppData\\Local\\RepoMap\\app\\bin\\repo-map.js" start --quiet'));
  assert.ok(cmd.includes('if not exist "%REPO_MAP_NODE%" set "REPO_MAP_NODE=node"'));
  assert.ok(cmd.split('\r\n').length > 5 && !/[^\r]\n/.test(cmd), 'Windows line endings throughout');
  const desktop = autostart.desktopText({ node: '/usr/bin/node', script: '/home/ann/.local/share/repo-map/app/bin/repo-map.js' });
  assert.match(desktop, /^Exec="\/usr\/bin\/node" "\/home\/ann\/\.local\/share\/repo-map\/app\/bin\/repo-map\.js" start --quiet$/m);
});
