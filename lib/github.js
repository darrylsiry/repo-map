'use strict';
/*
 * How Repo Map signs in to GitHub, and the one kind of request it makes there: read-only questions
 * about your repos, branches and pull requests. It reuses a sign-in this computer already has, looking in
 * this order and stopping at the first one found:
 *   1. a token you saved in Repo Map's Settings
 *   2. a GH_TOKEN or GITHUB_TOKEN environment variable
 *   3. the GitHub command-line tool (gh), if you use it
 *   4. the GitHub sign-in that Git itself has saved (Git Credential Manager, macOS Keychain, ...)
 * The sign-in is held in memory, sent only to api.github.com, and never written to the log.
 */
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const P = require('./platform');

const SOURCES = {
  saved: 'the token saved in Repo Map',
  env: 'a token in this computer’s environment (GH_TOKEN)',
  gh: 'the GitHub command-line tool',
  git: 'the GitHub sign-in that Git has saved',
};
const sha = s => crypto.createHash('sha1').update(s).digest('hex');
const tokenFile = () => path.join(P.dataDir(), 'github-token');

function exec(cmd, args, { env, input = '', timeout = 15000 } = {}) {
  return new Promise(resolve => {
    const child = execFile(cmd, args, { env, cwd: P.HOME, timeout, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout));
    if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
}

// ---------- the token saved from Settings ----------
function saved() { try { return fs.readFileSync(tokenFile(), 'utf8').trim() || null; } catch { return null; } }
function save(token) {
  fs.mkdirSync(path.dirname(tokenFile()), { recursive: true });
  fs.writeFileSync(tokenFile(), token + '\n', { mode: 0o600 });
  try { fs.chmodSync(tokenFile(), 0o600); } catch { /* Windows keeps this folder private to the account already */ }
  forget();
}
function remove() { try { fs.unlinkSync(tokenFile()); } catch { /* nothing saved */ } forget(); }

// ---------- finding a sign-in ----------
// What `git credential fill` prints is a list of name=value lines; the sign-in is the one called password.
function parseCredential(out) {
  const m = /^password=(.+)$/m.exec(String(out || '').replace(/\r/g, ''));
  return m ? m[1].trim() || null : null;
}

let cached = null, nothingAt = 0;
function forget() { cached = null; nothingAt = 0; }

async function auth({ gitPath, env }) {
  const now = Date.now();
  if (cached && now - cached.at < 15 * 60000) return cached;
  if (now - nothingAt < 2 * 60000) return null;
  let token = saved(), source = 'saved';
  if (!token) { token = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim() || null; source = 'env'; }
  if (!token) {
    const gh = P.findGh();
    if (gh) {
      const out = await exec(gh, ['auth', 'token', '--hostname', 'github.com'], { env: { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' } });
      token = (out && out.trim().split(/\s+/)[0]) || null; source = 'gh';
    }
  }
  if (!token && gitPath) {
    // Ask Git for the sign-in it already has. Every way Git could stop to ask a question is switched off,
    // so with nothing saved this simply comes back empty.
    const out = await exec(gitPath, ['-c', 'core.askPass=', 'credential', 'fill'],
      { env: { ...env, GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }, input: 'protocol=https\nhost=github.com\n\n' });
    token = parseCredential(out); source = 'git';
  }
  if (!token) { nothingAt = now; return null; }
  return (cached = { token, source, at: now });
}

// ---------- asking GitHub ----------
function graphql(token, query, variables) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ query, variables: variables || {} });
    const req = https.request({
      hostname: 'api.github.com', path: '/graphql', method: 'POST', timeout: 60000,
      headers: { authorization: 'bearer ' + token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'repo-map', accept: 'application/json' },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        if (res.statusCode === 401) return reject(Object.assign(new Error('GitHub did not accept the sign-in'), { code: 'AUTH' }));
        let j = null;
        try { j = JSON.parse(text); } catch { /* handled below */ }
        if (!j || !j.data) {
          const why = j && ((j.errors && j.errors[0] && j.errors[0].message) || j.message);
          return reject(new Error(why || `GitHub answered with an error (${res.statusCode})`));
        }
        resolve(j.data);       // some answers are partly blank (repos a token may not see): the caller copes
      });
    });
    req.on('timeout', () => req.destroy(new Error('GitHub took too long to answer')));
    req.on('error', e => reject(new Error(e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN' ? 'no internet connection' : e.message)));
    req.end(body);
  });
}

const whoami = async token => (await graphql(token, 'query { viewer { login } }')).viewer.login;

const GQL = `query($cursor: String) {
  viewer {
    login
    repositories(first: 25, after: $cursor, ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], orderBy: {field: PUSHED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        nameWithOwner name url isPrivate isArchived isFork pushedAt
        defaultBranchRef { name target { ... on Commit { oid statusCheckRollup { state } } } }
        refs(refPrefix: "refs/heads/", first: 80, orderBy: {field: TAG_COMMIT_DATE, direction: DESC}) {
          totalCount
          nodes { name target { ... on Commit { oid committedDate messageHeadline author { name user { login } } } } }
        }
        open: pullRequests(states: OPEN, first: 30, orderBy: {field: UPDATED_AT, direction: DESC}) {
          nodes { number title url isDraft headRefName baseRefName updatedAt createdAt author { login __typename } mergeable reviewDecision
                  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }
        }
        merged: pullRequests(states: MERGED, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
          nodes { number title url headRefName mergedAt headRefOid author { login __typename } mergeCommit { oid } }
        }
      }
    }
  }
}`;

// One repo as GitHub describes it, reshaped into what the rest of Repo Map uses.
function shapeRepo(n) {
  const list = x => ((x && x.nodes) || []).filter(Boolean);
  const who = a => (a ? a.login : 'someone');
  const isBot = a => !!a && (a.__typename === 'Bot' || /\[bot\]$/.test(a.login));
  const rollup = c => (c && c.statusCheckRollup ? c.statusCheckRollup.state : null);
  const branches = list(n.refs).filter(b => b.target && b.target.oid).map(b => ({
    name: b.name, oid: b.target.oid, t: Date.parse(b.target.committedDate), subject: b.target.messageHeadline,
    author: (b.target.author && (b.target.author.user ? b.target.author.user.login : b.target.author.name)) || '',
  }));
  const total = n.refs && n.refs.totalCount != null ? n.refs.totalCount : branches.length;
  return {
    key: ('github.com/' + n.nameWithOwner).toLowerCase(),
    name: n.name, fullName: n.nameWithOwner, url: n.url, isPrivate: !!n.isPrivate, isArchived: !!n.isArchived, isFork: !!n.isFork,
    pushedAt: Date.parse(n.pushedAt) || 0, defaultBranch: n.defaultBranchRef ? n.defaultBranchRef.name : null,
    ci: n.defaultBranchRef ? rollup(n.defaultBranchRef.target) : null,
    branchCount: total, branches, branchesComplete: total <= branches.length,
    sig: sha(branches.map(b => b.name + b.oid).join(',')),
    openPRs: list(n.open).map(p => {
      const last = list(p.commits)[0];
      return {
        number: p.number, title: p.title, url: p.url, isDraft: p.isDraft, head: p.headRefName, base: p.baseRefName,
        updatedAt: Date.parse(p.updatedAt), createdAt: Date.parse(p.createdAt), author: who(p.author), isBot: isBot(p.author),
        mergeable: p.mergeable, review: p.reviewDecision, checks: last ? rollup(last.commit) : null,
      };
    }),
    mergedPRs: list(n.merged).map(p => ({
      number: p.number, title: p.title, url: p.url, head: p.headRefName, mergedAt: Date.parse(p.mergedAt), headOid: p.headRefOid,
      author: who(p.author), isBot: isBot(p.author), mergeOid: p.mergeCommit ? p.mergeCommit.oid : null,
    })).sort((a, b) => b.mergedAt - a.mergedAt),
  };
}

// Repos come 25 at a time, most recently pushed first. `more` says whether later pages were left unread.
async function listRepos(token, maxPages) {
  const repos = new Map();
  let cursor = null, login = null, more = false;
  for (let page = 0; page < maxPages; page++) {
    const v = (await graphql(token, GQL, { cursor })).viewer;
    login = v.login;
    for (const n of (v.repositories.nodes || [])) if (n) { const r = shapeRepo(n); repos.set(r.key, r); }
    more = !!v.repositories.pageInfo.hasNextPage;
    cursor = v.repositories.pageInfo.endCursor;
    if (!more) break;
  }
  return { login, repos, more };
}

module.exports = { SOURCES, auth, forget, saved, save, remove, parseCredential, graphql, whoami, shapeRepo, listRepos };
