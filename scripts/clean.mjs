// clean.mjs - remove stale NA agent git worktrees. Never lose unmerged work.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Statuses meaning the run is finished; anything else counts as running.
const DONE = new Set(['done', 'failed', 'cancelled', 'canceled', 'stopped', 'incomplete']);
// Markers inside a worktree git dir meaning an operation is in progress.
const IN_PROGRESS = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD'];
const A_RE = /-ext-([0-9a-f]{12})$/;
const THIRTY_MIN = 30 * 60 * 1000;
const ONE_DAY = 24 * 60 * 60 * 1000;
const LOCK_MS = 10 * 60 * 1000;
// Ignored folders a tool makes again; every other ignored file is saved first.
const GENERATED = new Set(['node_modules', 'build', 'dist', 'target', 'obj', 'cache', '.cache', '.gradle', '.agents',
  '.alf', '.next', '.venv', 'venv', '__pycache__', 'DerivedData', 'Pods', 'Library', 'Temp', '.DS_Store']);
const CAPACITOR_COPY = /(^|\/)android\/app\/src\/main\/assets\/public$/;
const SAVE_LIMIT = 200 * 1024 * 1024;

function git(cwd, args, env) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_LITERAL_PATHSPECS: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}
function tryGit(cwd, args, env) {
  try { return git(cwd, args, env); } catch { return null; }
}
function rp(p) { try { return fs.realpathSync(p); } catch { return p; } }
function inside(p, dir) { return p === dir || p.startsWith(dir + path.sep); }

// Read run records (<id>.json) from the agents dir. Throws on corrupt JSON.
export function readRecords(dir) {
  const out = [];
  let names;
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue; // *.jsonl and others are ignored
    const p = path.join(dir, n);
    let rec;
    try { rec = JSON.parse(fs.readFileSync(p, 'utf8')); }
    catch (e) { throw new Error('bad record ' + p + ': ' + e.message); }
    out.push(rec);
  }
  return out;
}

// Parse "git worktree list --porcelain -z" output into entries.
function listWorktrees(cwd) {
  const out = tryGit(cwd, ['worktree', 'list', '--porcelain', '-z']);
  if (out === null) return null;
  const res = [];
  // With -z a NUL ends each line, and an empty line ends each entry.
  for (const chunk of out.split('\0\0')) {
    if (!chunk) continue;
    const e = {};
    for (const line of chunk.split('\0')) {
      const i = line.indexOf(' ');
      const k = i < 0 ? line : line.slice(0, i), v = i < 0 ? '' : line.slice(i + 1);
      if (k === 'worktree') e.path = v;
      else if (k === 'HEAD') e.head = v;
      else if (k === 'branch') e.branch = v.replace(/^refs\/heads\//, '');
      else if (k === 'detached') e.detached = true;
      else if (k === 'locked') e.locked = true;
      else if (k === 'prunable') e.prunable = true;
    }
    res.push(e);
  }
  return res;
}

// Candidates: A) "-ext-<hex>" dir + branch "ext/ag-<hex>" + matching record;
// B) "na-" dir with branch "na/...". First entry of each list is the main tree.
function discover(records) {
  const commons = new Map(); // commonDir -> worktree entries
  const seen = new Set();
  for (const r of records) {
    if (!r.repo || !fs.existsSync(r.repo)) continue;
    const cd = tryGit(r.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (cd === null) continue;
    const key = rp(cd.trim());
    if (seen.has(key)) continue;
    seen.add(key);
    const wts = listWorktrees(key);
    if (wts) commons.set(key, wts);
  }
  const cands = [];
  for (const wts of commons.values()) {
    for (let i = 1; i < wts.length; i++) { // i=0 is the main tree, never touched
      const w = wts[i];
      const p = rp(w.path);
      const m = A_RE.exec(path.basename(p));
      if (m && w.branch === 'ext/ag-' + m[1] &&
          records.some(r => r.id === 'ag-' + m[1] && r.worktree && rp(r.worktree) === p)) {
        cands.push({ path: p, main: wts[0].path, kind: 'A', branch: w.branch, entry: w });
      } else if (path.basename(p).startsWith('na-') && (w.branch || '').startsWith('na/')) {
        cands.push({ path: p, main: wts[0].path, kind: 'B', branch: w.branch, entry: w });
      }
    }
  }
  // A before B: a B parent whose child is an A removed this run must still go.
  cands.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'A' ? -1 : 1));
  return { cands, all: [...commons.values()].flat() };
}

function runningInside(records, dir) {
  for (const r of records) {
    if (DONE.has(r.status)) continue;
    for (const f of [r.cwd, r.origCwd, r.repo, r.worktree]) {
      if (f && inside(rp(f), dir)) return true;
    }
  }
  return false;
}

// Uncommitted changes as [{xy, p}] from git status -z (no renames).
function statusEntries(wt) {
  const out = tryGit(wt, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'],
    { GIT_OPTIONAL_LOCKS: '0' });
  if (out === null) return null;
  const res = [];
  for (const e of out.split('\0')) {
    if (e.length < 4) continue;
    res.push({ xy: e.slice(0, 2), p: e.slice(3) });
  }
  return res;
}

// Merged = HEAD is contained in some target branch AND every uncommitted change
// already exists in that branch's history (or the deleted path is gone there).
function isMerged(c, entries) {
  const head = tryGit(c.path, ['rev-parse', 'HEAD']);
  if (head === null) return false;
  const branches = (tryGit(c.path, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']) || '')
    .split('\n').map(s => s.trim()).filter(Boolean)
    .filter(b => !b.startsWith('ext/') && (c.kind === 'A' || !b.startsWith('na/')));
  for (const b of branches) {
    if (tryGit(c.path, ['merge-base', '--is-ancestor', head.trim(), 'refs/heads/' + b]) === null) continue;
    let ok = true;
    for (const e of entries) {
      const full = path.join(c.path, e.p);
      let st;
      try { st = fs.lstatSync(full); } catch { st = null; }
      if (e.xy.includes('T') || (st && st.isSymbolicLink())) { ok = false; break; } // symlinks: unmerged
      if (e.xy === '??' || e.xy[1] !== 'D') {
        if (!st) { ok = false; break; }
        const h = tryGit(c.path, ['hash-object', '--path=' + e.p, e.p]);
        if (h === null) { ok = false; break; }
        const log = tryGit(c.path, ['log', b, '--format=', '--raw', '--no-abbrev', '-m', '--', e.p]);
        if (log === null) { ok = false; break; }
        const found = log.split('\n').some(l => l.startsWith(':') && l.split(' ')[3] === h.trim());
        if (!found) { ok = false; break; }
      } else {
        // deleted: path must be gone from the tip of this target branch
        if (tryGit(c.path, ['ls-tree', '--name-only', 'refs/heads/' + b, '--', e.p]) !== '') { ok = false; break; }
      }
    }
    if (ok) return true;
  }
  return false;
}

function lastActivity(c, records, entries) {
  let t = 0;
  for (const r of records) {
    for (const f of [r.cwd, r.origCwd, r.repo, r.worktree]) {
      if (f && inside(rp(f), c.path)) t = Math.max(t, Date.parse(r.updated) || 0);
    }
  }
  const gd = tryGit(c.path, ['rev-parse', '--absolute-git-dir']);
  if (gd !== null) {
    for (const f of ['HEAD', 'index']) {
      try { t = Math.max(t, fs.statSync(path.join(gd.trim(), f)).mtimeMs); } catch {}
    }
  }
  for (const e of entries) {
    try { t = Math.max(t, fs.statSync(path.join(c.path, e.p)).mtimeMs); } catch {}
  }
  return t;
}

function fmtTs(now) {
  const d = new Date(now);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return p(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

// Backup unmerged state into refs/na-cleaned/<name>-<ts> via a temp index.
function makeBackup(c, now) {
  // Characters a ref name refuses would leave the folder there for good.
  const name = path.basename(c.path).replace(/[^\p{L}\p{N}_-]+/gu, '-');
  const ref = 'refs/na-cleaned/' + name + '-' + fmtTs(now);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'na-clean-'));
  try {
    const env = {
      GIT_INDEX_FILE: path.join(tmp, 'index'),
      GIT_AUTHOR_NAME: 'na-clean', GIT_AUTHOR_EMAIL: 'na-clean@localhost',
      GIT_COMMITTER_NAME: 'na-clean', GIT_COMMITTER_EMAIL: 'na-clean@localhost',
    };
    git(c.path, ['read-tree', 'HEAD'], env);
    git(c.path, ['add', '-A'], env);
    const tree = git(c.path, ['write-tree'], env).trim();
    const commit = git(c.path, ['commit-tree', tree, '-p', 'HEAD'], env).trim();
    git(c.path, ['update-ref', ref, commit, '0'.repeat(commit.length)]); // never over an older one
    if (git(c.path, ['rev-parse', ref]).trim() !== commit) return null;
    return ref;
  } catch { return null; }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// Files in ignored paths that no tool makes again and the main tree lacks.
function ignoredFiles(c) {
  const out = git(c.path, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
  const files = [];
  const walk = (rel) => {
    if (GENERATED.has(path.basename(rel)) || CAPACITOR_COPY.test(rel)) return;
    const full = path.join(c.path, rel);
    const st = fs.lstatSync(full);
    if (st.isDirectory()) { for (const n of fs.readdirSync(full)) walk(path.join(rel, n)); return; }
    if (!st.isFile() && !st.isSymbolicLink()) return; // sockets, pipes
    if (st.isFile()) {
      try {
        const twin = path.join(c.main, rel);
        if (fs.lstatSync(twin).size === st.size && fs.readFileSync(twin).equals(fs.readFileSync(full))) return;
      } catch {}
    }
    files.push({ rel, size: st.size });
  };
  for (const e of out.split('\0')) {
    const rel = e.replace(/\/$/, '');
    if (rel && !rel.split('/').some(part => GENERATED.has(part))) walk(rel);
  }
  return files;
}

// Copies them beside the run records, not into git: one may hold a secret.
function saveIgnored(c, files, agentsDir, now) {
  const dir = path.join(agentsDir, '..', 'na-cleaned', path.basename(c.path) + '-' + fmtTs(now));
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 }); // throws if there: never over an older one
  for (const f of files) {
    const to = path.join(dir, f.rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const from = path.join(c.path, f.rel);
    if (fs.lstatSync(from).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
  }
  return path.resolve(dir);
}

function acquireLock(lockDir, now) {
  for (let i = 0; i < 2; i++) {
    try { fs.mkdirSync(lockDir); return true; }
    catch (e) {
      if (e.code !== 'EEXIST') return false;
      if (i === 0 && now - fs.statSync(lockDir).mtimeMs < LOCK_MS) return false; // fresh lock: busy
      try { fs.rmdirSync(lockDir); } catch { return false; } // stale: take over
    }
  }
  return false;
}

// Main entry. opts: { now, procs (process cwd list), agentsDir, dryRun }.
export function clean(opts = {}) {
  const now = opts.now ?? Date.now();
  const procs = opts.procs ?? [];
  const agentsDir = opts.agentsDir ?? process.env.NA_AGENTS_DIR ??
    path.join(os.homedir(), '.alf', 'aaa', 'external-agents');
  const lockDir = path.join(agentsDir, '..', 'clean.lock');
  if (!acquireLock(lockDir, now)) return { removed: [], kept: [], busy: true };
  try {
    const records = readRecords(agentsDir); // throws on corrupt JSON: nothing removed
    const { cands, all } = discover(records);
    const removedPaths = new Set();
    const removed = [], kept = [];
    for (const c of cands) {
      try {
        const reason = keepReason(c, records, procs, all, removedPaths, now);
        if (reason) { kept.push({ path: c.path, reason }); continue; }
        const r = removeCandidate(c, records, agentsDir, now, opts.dryRun === true);
        if (r.reason) { kept.push({ path: c.path, reason: r.reason }); continue; }
        removedPaths.add(c.path);
        removed.push({ path: c.path, backup: r.backup, saved: r.saved });
      } catch (e) {
        kept.push({ path: c.path, reason: 'git-error: ' + (e.message || e) });
      }
    }
    return { removed, kept };
  } finally {
    try { fs.rmdirSync(lockDir); } catch {}
  }
}

function keepReason(c, records, procs, all, removedPaths, now) {
  if (c.entry.locked || c.entry.prunable) return 'locked-or-prunable';
  const gd = tryGit(c.path, ['rev-parse', '--absolute-git-dir']);
  if (gd === null) return 'git-error';
  for (const m of IN_PROGRESS) {
    if (fs.existsSync(path.join(gd.trim(), m))) return 'in-progress:' + m;
  }
  if (runningInside(records, c.path)) return 'running-run';
  for (const p of procs) if (inside(rp(p), c.path)) return 'process-cwd';
  if (c.kind === 'B') {
    for (const w of all) {
      const wp = rp(w.path);
      if (wp !== c.path && wp.startsWith(c.path + '-ext-') && !removedPaths.has(wp)) return 'child-worktree';
    }
  }
  // Before git status, which is slow in a big folder.
  if (now - lastActivity(c, records, []) < THIRTY_MIN) return 'recent-activity';
  const entries = statusEntries(c.path);
  if (entries === null) return 'git-error';
  // A backup would hold only the commit id of a repo nested in the folder.
  for (const e of entries) {
    try { if (fs.lstatSync(path.join(c.path, e.p)).isDirectory()) return 'nested-repo'; } catch {}
  }
  const idle = now - lastActivity(c, records, entries);
  if (idle < THIRTY_MIN) return 'recent-activity';
  if (idle < ONE_DAY && !isMerged(c, entries)) return 'unmerged-recent';
  // Claude makes its folders before handing them out: one with no commit may be waiting.
  if (idle < ONE_DAY && c.kind === 'B' && entries.length === 0) {
    const log = tryGit(c.path, ['reflog', 'show', '--format=%h', 'refs/heads/' + c.branch]);
    if (log === null || log.trim().split('\n').length < 2) return 'not-started';
  }
  return null;
}

function removeCandidate(c, records, agentsDir, now, dryRun) {
  const head = git(c.path, ['rev-parse', 'HEAD']).trim();
  const entries = statusEntries(c.path) ?? [];
  let backup = null;
  const ignored = ignoredFiles(c);
  if (ignored.reduce((sum, f) => sum + f.size, 0) > SAVE_LIMIT) return { reason: 'large-ignored-files' };
  if (dryRun) {
    return { backup: isMerged(c, entries) ? null : 'would-back-up', saved: ignored.length ? ignored.map(f => f.rel) : null };
  }
  if (!isMerged(c, entries)) {
    backup = makeBackup(c, now);
    if (backup === null) return { reason: 'backup-failed' };
  }
  // Re-read records and re-check rule 2 right before removing.
  if (runningInside(readRecords(agentsDir), c.path)) return { reason: 'running-run' };
  if (JSON.stringify(statusEntries(c.path)) !== JSON.stringify(entries)) return { reason: 'changed-meanwhile' };
  const saved = ignored.length ? saveIgnored(c, ignored, agentsDir, now) : null;
  // From the main tree: the folder itself is gone after the first command.
  git(c.main, ['worktree', 'remove', '--force', c.path]);
  tryGit(c.main, ['update-ref', '-d', 'refs/heads/' + c.branch, head]);
  return { backup, saved };
}

// CLI: node scripts/clean.mjs [--dry-run]. Prints exactly one JSON line.
const self = process.argv[1];
if (self && rp(path.resolve(self)) === rp(fileURLToPath(import.meta.url))) {
  const dryRun = process.argv.includes('--dry-run');
  let procs = [];
  try {
    const out = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fn'], { encoding: 'utf8' });
    procs = out.split('\n').filter(l => l[0] === 'n').map(l => l.slice(1));
  } catch (e) {
    procs = String(e.stdout || '').split('\n').filter(l => l[0] === 'n').map(l => l.slice(1));
  }
  if (procs.length === 0) { console.error('lsof: no output'); process.exit(1); }
  try {
    console.log(JSON.stringify(clean({ procs, dryRun })));
  } catch (e) {
    console.error(String(e && e.message || e));
    process.exit(1);
  }
}
