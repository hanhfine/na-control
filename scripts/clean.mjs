// clean.mjs - remove stale NA agent git worktrees. Never lose unmerged work.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Statuses meaning the run is finished; anything else counts as running.
const DONE = new Set(['done', 'failed', 'cancelled', 'canceled', 'stopped', 'incomplete']);
// Markers inside a worktree git dir meaning an operation is in progress.
const IN_PROGRESS = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD'];
const THIRTY_MIN = 30 * 60 * 1000;
const ONE_DAY = 24 * 60 * 60 * 1000;
const LOCK_MS = 10 * 60 * 1000;
// Writing the pins takes milliseconds: how long to wait for another writer, and
// how old a lock must be to have been left behind.
const PINS_WAIT_MS = 2000;
const PINS_LOCK_MS = 10 * 1000;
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

// The task boards the mod keeps, by session: { name, tasks: [{ node, status }] }[].
export function readBoards(dir) {
  const boards = new Map();
  let names;
  try { names = fs.readdirSync(dir); } catch { return boards; }
  const files = names.filter(n => n.startsWith('na-control') && n.endsWith('.json')).map(n => path.join(dir, n));
  files.sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs); // the newest wins
  for (const f of files) {
    let held;
    try { held = JSON.parse(fs.readFileSync(f, 'utf8')); }
    catch (e) { throw new Error('bad store ' + f + ': ' + e.message); }
    for (const [key, plan] of Object.entries(held)) {
      if (key.startsWith('tasks:') && Array.isArray(plan?.jobs)) boards.set(key.slice(6), plan.jobs);
    }
  }
  return boards;
}

// What the boards say of these runs: 'passed' once Claude has reviewed and
// accepted each node, 'unknown' when a run is on no board. `whole` asks for
// every node of the job, not only those the runs worked on.
function jobState(boards, runs, whole) {
  let isUnknown = runs.length === 0, isOpen = false;
  for (const r of runs) {
    const m = /^(.+)-n(\d+)(?=-|$)/.exec(r.name || '');
    // A resumed session has a new id, so the job's name alone is tried next.
    const job = m && [boards.get(r.session) ?? [], ...[...boards.values()].reverse()].flat().find(j => j.name === m[1]);
    const tasks = job ? job.tasks.filter(t => whole || t.node === Number(m[2])) : [];
    if (tasks.length === 0) isUnknown = true;
    if (tasks.some(t => t.status === 'blocked')) return 'blocked';
    if (tasks.some(t => t.status !== 'passed')) isOpen = true;
  }
  return isOpen ? 'open' : isUnknown ? 'unknown' : 'passed';
}

// Folders the work of NA was merged in, by path: { branch, runs }. Kept on
// disk, as the link is lost once the folders of the runs are gone.
function readParents(file) {
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new Error('bad file ' + file + ': ' + e.message); }
}
function writeParents(file, parents) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(parents));
  fs.renameSync(file + '.tmp', file);
}

// Before anything goes: the link of a parent to its runs goes with their folders.
function rememberParents(file, cands) {
  writeParents(file, Object.fromEntries(cands.filter(c => c.kind !== 'run' && c.runs.length > 0)
    .map(c => [c.path, { branch: c.branch, runs: c.runs }])));
}

function pinsFile(agentsDir) { return path.join(agentsDir, '..', 'na-pins.json'); }

// Folders the person keeps, by path: { branch }. Throws on a broken file, as
// taking it for an empty one would let a cleaning remove them.
function readPins(file) {
  if (!fs.existsSync(file)) return {};
  let pins;
  try { pins = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new Error('bad file ' + file + ': ' + e.message); }
  if (pins === null || typeof pins !== 'object' || Array.isArray(pins)) throw new Error('bad file ' + file);
  return pins;
}
// The path may since hold another folder, on another branch: that is not kept.
function isPinned(c, pins) { return pins[c.path]?.branch === c.branch; }

// Changes the pins under a lock, as each open session may write them.
function changePins(agentsDir, change) {
  const file = pinsFile(agentsDir);
  const lockDir = path.join(agentsDir, '..', 'na-pins.lock');
  const until = Date.now() + PINS_WAIT_MS;
  for (;;) {
    try { fs.mkdirSync(lockDir); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let since = Date.now();
      try { since = fs.statSync(lockDir).mtimeMs; } catch {} // given back just now
      if (Date.now() - since > PINS_LOCK_MS) { try { fs.rmdirSync(lockDir); } catch {} }
      else if (Date.now() > until) throw new Error('busy: ' + lockDir);
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    const pins = readPins(file);
    change(pins);
    fs.writeFileSync(file + '.tmp', JSON.stringify(pins));
    fs.renameSync(file + '.tmp', file);
  } finally {
    try { fs.rmdirSync(lockDir); } catch {}
  }
}

// Keeps a folder from every cleaning until it is unpinned.
export function pin(dir, branch, opts = {}) {
  changePins(folders(opts).agentsDir, pins => { pins[rp(dir)] = { branch }; });
  return { pinned: true };
}
export function unpin(dir, opts = {}) {
  changePins(folders(opts).agentsDir, pins => { delete pins[rp(dir)]; });
  return { pinned: false };
}

// The local branch a branch was cut from, as its reflog tells.
function cutFrom(cwd, branch) {
  const log = tryGit(cwd, ['reflog', 'show', '--format=%gs', 'refs/heads/' + branch, '--']);
  const m = /^branch: Created from (?:refs\/heads\/)?(.+)$/.exec((log || '').trim().split('\n').pop());
  return m && m[1] !== 'HEAD' && m[1] !== branch ? m[1] : null;
}

// Candidates, by what was done in them and not by their names:
// run: the folder a run was given; node: one Claude made for a node ("na-" with
// a branch "na/..."); parent: any other that runs started from, or that the
// branch of such a folder was cut from. The first of each list is the main tree.
function discover(records, known) {
  const commons = new Map(); // commonDir -> worktree entries
  const asked = new Set();
  for (const dir of [...records.map(r => r.repo), ...Object.keys(known)]) {
    if (!dir || asked.has(dir) || !fs.existsSync(dir)) continue;
    asked.add(dir);
    const cd = tryGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (cd === null) continue;
    const key = rp(cd.trim());
    if (commons.has(key)) continue;
    const wts = listWorktrees(key);
    if (wts) commons.set(key, wts);
  }
  const cands = [];
  for (const wts of commons.values()) {
    const linked = wts.slice(1).filter(w => w.branch).map(w => ({ path: rp(w.path), main: wts[0].path, mainBranch: wts[0].branch, branch: w.branch, entry: w, runs: [], from: null }));
    for (const c of linked) {
      const own = records.find(r => r.worktree && rp(r.worktree) === c.path && 'ext/' + r.id === c.branch);
      if (own) { c.kind = 'run'; c.runs = [own]; c.startedIn = own.origCwd || own.repo; continue; }
      c.runs = records.filter(r => r.worktree && rp(r.worktree) !== c.path && [r.origCwd, r.repo].some(f => f && inside(rp(f), c.path)));
      if (fs.existsSync(c.path)) c.from = cutFrom(c.path, c.branch);
      if (known[c.path]?.branch === c.branch) c.runs = [...c.runs, ...known[c.path].runs];
      c.kind = path.basename(c.path).startsWith('na-') && c.branch.startsWith('na/') ? 'node' : 'parent';
    }
    // Runs count for the folder theirs was cut from too, and on up.
    for (const c of linked) {
      const seen = new Set([c]);
      for (let up = c; up.from !== null;) {
        const next = linked.find(o => o.kind !== 'run' && o.branch === up.from);
        if (!next || seen.has(next)) break;
        seen.add(next);
        next.runs = [...next.runs, ...c.runs];
        up = next;
      }
    }
    for (const c of linked) {
      if (c.kind !== 'run') c.children = linked.filter(o => o !== c && (o.from === c.branch || o.path.startsWith(c.path + '-ext-') || (o.startedIn && inside(rp(o.startedIn), c.path)))).map(o => o.path);
      const byKey = new Map(c.runs.map(r => [r.session + ' ' + r.name, { session: r.session, name: r.name }]));
      c.runs = [...byKey.values()];
    }
    cands.push(...linked.filter(c => c.kind !== 'parent' || c.runs.length > 0));
  }
  return cands;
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

// Where work of a folder must have gone to count as merged. A parent has its
// own children on branches that hold all it has, so only those above it count.
function isTarget(c, b) {
  if (b.startsWith('ext/')) return false;
  if (b === c.from) return true;
  if (c.kind === 'parent') return b === c.mainBranch || b === 'main' || b === 'master';
  return c.kind === 'run' || !b.startsWith('na/');
}

// Merged = HEAD is contained in some target branch AND every uncommitted change
// already exists in that branch's history (or the deleted path is gone there).
function isMerged(c, entries) {
  const head = tryGit(c.path, ['rev-parse', 'HEAD']);
  if (head === null) return false;
  const branches = (tryGit(c.path, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']) || '')
    .split('\n').map(s => s.trim()).filter(b => b && b !== c.branch && isTarget(c, b));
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

// All the folder holds now, tracked or not, as a git tree made with a temp index.
function treeOf(c) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'na-clean-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
    git(c.path, ['read-tree', 'HEAD'], env);
    git(c.path, ['add', '-A'], env);
    return git(c.path, ['write-tree'], env).trim();
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// Keeps unmerged work as refs/na-cleaned/<name>-<ts>.
function makeBackup(c, tree, now) {
  // Characters a ref name refuses would leave the folder there for good.
  const name = path.basename(c.path).replace(/[^\p{L}\p{N}_-]+/gu, '-');
  const ref = 'refs/na-cleaned/' + name + '-' + fmtTs(now);
  const env = {
    GIT_AUTHOR_NAME: 'na-clean', GIT_AUTHOR_EMAIL: 'na-clean@localhost',
    GIT_COMMITTER_NAME: 'na-clean', GIT_COMMITTER_EMAIL: 'na-clean@localhost',
  };
  try {
    const commit = git(c.path, ['commit-tree', tree, '-p', 'HEAD'], env).trim();
    git(c.path, ['update-ref', ref, commit, '0'.repeat(commit.length)]); // never over an older one
    if (git(c.path, ['rev-parse', ref]).trim() !== commit) return null;
    return ref;
  } catch { return null; }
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

// Where the run records and the stores of the mod are.
function folders(opts) {
  return {
    agentsDir: opts.agentsDir ?? process.env.NA_AGENTS_DIR ?? path.join(os.homedir(), '.alf', 'aaa', 'external-agents'),
    storeDir: opts.storeDir ??
      path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'store'),
  };
}

// Main entry. opts: { now, procs (process cwd list), commands (their
// command lines), agentsDir, storeDir, dryRun }.
export function clean(opts = {}) {
  const now = opts.now ?? Date.now();
  const procs = opts.procs ?? [];
  const { agentsDir, storeDir } = folders(opts);
  const parentsFile = path.join(agentsDir, '..', 'na-parents.json');
  const lockDir = path.join(agentsDir, '..', 'clean.lock');
  if (!acquireLock(lockDir, now)) return { removed: [], kept: [], busy: true };
  try {
    const records = readRecords(agentsDir); // throws on corrupt JSON: nothing removed
    const boards = readBoards(storeDir);
    const pins = readPins(pinsFile(agentsDir));
    const cands = discover(records, readParents(parentsFile));
    if (opts.dryRun !== true) {
      rememberParents(parentsFile, cands);
      if (Object.keys(pins).some(p => !fs.existsSync(p))) {
        // Only tidying: the next cleaning does it if another writer is at work.
        try {
          changePins(agentsDir, all => { for (const p of Object.keys(all)) if (!fs.existsSync(p)) delete all[p]; });
        } catch {}
      }
    }
    const context = { records, boards, pins, procs, commands: opts.commands ?? [], now, removedPaths: new Set(), statusOf: statusEntries };
    const removed = [], kept = [];
    // A folder goes after its children, so those that wait for one are tried again.
    for (let left = cands; left.length > 0;) {
      const waiting = [];
      const before = removed.length;
      for (const c of left) {
        try {
          const reason = keepReason(c, context);
          if (reason === 'child-worktree') { waiting.push(c); continue; }
          if (reason) { kept.push({ path: c.path, reason }); continue; }
          const r = removeCandidate(c, records, agentsDir, now, opts.dryRun === true);
          if (r.reason) { kept.push({ path: c.path, reason: r.reason }); continue; }
          context.removedPaths.add(c.path);
          removed.push({ path: c.path, backup: r.backup, saved: r.saved });
        } catch (e) {
          kept.push({ path: c.path, reason: 'git-error: ' + (e.message || e) });
        }
      }
      if (removed.length === before) {
        kept.push(...waiting.map(c => ({ path: c.path, reason: 'child-worktree' })));
        break;
      }
      left = waiting;
    }
    return { removed, kept };
  } finally {
    try { fs.rmdirSync(lockDir); } catch {}
  }
}

// Removes one folder the person chose, whatever it waits for, unless a lock holds.
export function remove(dir, branch, opts = {}) {
  const now = opts.now ?? Date.now();
  const { agentsDir } = folders(opts);
  const parentsFile = path.join(agentsDir, '..', 'na-parents.json');
  const lockDir = path.join(agentsDir, '..', 'clean.lock');
  const kept = reason => ({ removed: [], kept: [{ path: dir, reason }] });
  if (!acquireLock(lockDir, now)) return { removed: [], kept: [], busy: true };
  try {
    const records = readRecords(agentsDir);
    const pins = readPins(pinsFile(agentsDir));
    const cands = discover(records, readParents(parentsFile));
    const c = cands.find(o => o.path === rp(dir) && o.branch === branch);
    if (!c) return kept('not-found');
    rememberParents(parentsFile, cands);
    try {
      const lock = lockReason(c, {
        records, pins, procs: opts.procs ?? [], commands: opts.commands ?? [],
        removedPaths: new Set(), statusOf: statusEntries,
      });
      if (lock) return kept(lock);
      const r = removeCandidate(c, records, agentsDir, now, false);
      return r.reason ? kept(r.reason) : { removed: [{ path: c.path, backup: r.backup, saved: r.saved }], kept: [] };
    } catch (e) {
      return kept('git-error: ' + (e.message || e));
    }
  } finally {
    try { fs.rmdirSync(lockDir); } catch {}
  }
}

// Every folder a cleaning looks at, with why it stays and what locks it.
// Writes nothing and takes no lock, so it may run beside a cleaning.
export function list(opts = {}) {
  const now = opts.now ?? Date.now();
  const { agentsDir, storeDir } = folders(opts);
  const records = readRecords(agentsDir);
  const context = {
    records, boards: readBoards(storeDir), pins: readPins(pinsFile(agentsDir)),
    procs: opts.procs ?? [], commands: opts.commands ?? [], now, removedPaths: new Set(),
  };
  const statuses = new Map(); // git status is slow in a big folder: asked once for each
  context.statusOf = dir => {
    if (!statuses.has(dir)) statuses.set(dir, statusEntries(dir));
    return statuses.get(dir);
  };
  const cands = discover(records, readParents(path.join(agentsDir, '..', 'na-parents.json')));
  return {
    scannedAt: now,
    folders: cands.map(c => {
      let reason, lock, last = 0;
      try {
        lock = lockReason(c, context);
        reason = keepReason(c, context) ?? lock;
        last = lastActivity(c, records, context.statusOf(c.path) ?? []);
      } catch (e) {
        reason = lock = 'git-error: ' + (e.message || e);
      }
      return {
        path: c.path, branch: c.branch, main: c.main, kind: c.kind,
        jobs: [...new Set(c.runs.map(r => r.name).filter(Boolean))],
        lastActivity: Math.round(last), reason, lock, isPinned: isPinned(c, context.pins),
      };
    }),
  };
}

// Disk use in KB by folder, null for one that cannot be read.
export function sizes(dirs) {
  const told = {};
  for (const dir of dirs) {
    let out;
    try { out = execFileSync('du', ['-sk', '--', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch (e) { out = String(e.stdout || ''); } // du fails for one unreadable file, and still tells the sum
    const m = /^(\d+)\s/.exec(out);
    told[dir] = m ? Number(m[1]) : null;
  }
  return { sizes: told };
}

// An app may be at work in a folder with its own cwd elsewhere, as Unity is.
function isNamedIn(command, dir) {
  for (let i = command.indexOf(dir); i >= 0; i = command.indexOf(dir, i + 1)) {
    const next = command[i + dir.length];
    if (next === undefined || /[\s/"':;,]/.test(next)) return true;
  }
  return false;
}

// Reasons that hold whatever the age of the folder, cheap to tell.
function heldReason(c, { records, pins, procs, commands, removedPaths }) {
  if (isPinned(c, pins)) return 'pinned';
  if (c.entry.locked || c.entry.prunable) return 'locked-or-prunable';
  const gd = tryGit(c.path, ['rev-parse', '--absolute-git-dir']);
  if (gd === null) return 'git-error';
  for (const m of IN_PROGRESS) {
    if (fs.existsSync(path.join(gd.trim(), m))) return 'in-progress:' + m;
  }
  if (runningInside(records, c.path)) return 'running-run';
  for (const p of procs) if (inside(rp(p), c.path)) return 'process-cwd';
  if (commands.some(line => isNamedIn(line, c.path) || isNamedIn(line, c.entry.path))) return 'process-args';
  if ((c.children ?? []).some(p => !removedPaths.has(p))) return 'child-worktree';
  return null;
}

// A backup would hold only the commit id of a repo nested in the folder.
function hasNestedRepo(c, entries) {
  return entries.some(e => {
    try { return fs.lstatSync(path.join(c.path, e.p)).isDirectory(); } catch { return false; }
  });
}

function isTooBigToSave(ignored) { return ignored.reduce((sum, f) => sum + f.size, 0) > SAVE_LIMIT; }

// Why a folder must not go even when the person asks, or null.
function lockReason(c, context) {
  const held = heldReason(c, context);
  if (held) return held;
  const entries = context.statusOf(c.path);
  if (entries === null) return 'git-error';
  if (hasNestedRepo(c, entries)) return 'nested-repo';
  if (c.kind === 'parent' && !isMerged(c, entries)) return 'unmerged-parent';
  return isTooBigToSave(ignoredFiles(c)) ? 'large-ignored-files' : null;
}

// Why a cleaning leaves a folder there, or null.
function keepReason(c, context) {
  const { records, boards, now, statusOf } = context;
  const held = heldReason(c, context);
  if (held) return held;
  // Before git status, which is slow in a big folder.
  if (now - lastActivity(c, records, []) < THIRTY_MIN) return 'recent-activity';
  const entries = statusOf(c.path);
  if (entries === null) return 'git-error';
  if (hasNestedRepo(c, entries)) return 'nested-repo';
  const idle = now - lastActivity(c, records, entries);
  if (idle < THIRTY_MIN) return 'recent-activity';
  const isParent = c.kind === 'parent';
  const state = jobState(boards, c.runs, isParent);
  if (state === 'blocked') return 'blocked-job'; // waits for the person
  if (state === 'open' && (isParent || idle < ONE_DAY)) return 'job-open';
  if (isParent) {
    // It may be a folder of the person's own: it never goes with work unmerged.
    if (state === 'unknown' && idle < ONE_DAY) return 'no-board-recent';
    if (!isMerged(c, entries)) return 'unmerged-parent';
    return hasCommits(c) ? null : 'not-started';
  }
  // A passed node was reviewed; main seldom has it to the letter, as merging edits it
  // and leaves its marker files out. A backup keeps the rest.
  if (idle < ONE_DAY && state !== 'passed' && !isMerged(c, entries)) return 'unmerged-recent';
  // Claude makes its folders before handing them out: one with no commit may be waiting.
  if (idle < ONE_DAY && c.kind === 'node' && entries.length === 0 && !hasCommits(c)) return 'not-started';
  return null;
}

function hasCommits(c) {
  const log = tryGit(c.path, ['reflog', 'show', '--format=%h', 'refs/heads/' + c.branch, '--']);
  return log !== null && log.trim().split('\n').length > 1;
}

function removeCandidate(c, records, agentsDir, now, dryRun) {
  const head = git(c.path, ['rev-parse', 'HEAD']).trim();
  const entries = statusEntries(c.path) ?? [];
  let backup = null;
  const ignored = ignoredFiles(c);
  if (isTooBigToSave(ignored)) return { reason: 'large-ignored-files' };
  if (dryRun) {
    return { backup: isMerged(c, entries) ? null : 'would-back-up', saved: ignored.length ? ignored.map(f => f.rel) : null };
  }
  let tree = null;
  if (entries.length > 0 || !isMerged(c, entries)) {
    try { tree = treeOf(c); } catch { return { reason: 'backup-failed' }; }
  }
  if (!isMerged(c, entries)) {
    backup = makeBackup(c, tree, now);
    if (backup === null) return { reason: 'backup-failed' };
  }
  // Re-read what may have changed since the start, right before removing.
  if (runningInside(readRecords(agentsDir), c.path)) return { reason: 'running-run' };
  if (isPinned(c, readPins(pinsFile(agentsDir)))) return { reason: 'pinned' };
  const saved = ignored.length ? saveIgnored(c, ignored, agentsDir, now) : null;
  if (JSON.stringify(statusEntries(c.path)) !== JSON.stringify(entries)) return { reason: 'changed-meanwhile' };
  // The status is the same for a file edited twice; its content is not.
  if (entries.length > 0 && treeOf(c) !== tree) return { reason: 'changed-meanwhile' };
  // From the main tree: the folder itself is gone after the first command.
  git(c.main, ['worktree', 'remove', '--force', c.path]);
  // The branch of a parent folder may be the person's, and costs nothing to keep.
  if (c.kind !== 'parent') tryGit(c.main, ['update-ref', '-d', 'refs/heads/' + c.branch, head]);
  return { backup, saved };
}

// The folders processes are at work in, and their command lines.
function processes() {
  // Without a UTF-8 locale both print other letters as codes, and no path with them would match.
  const env = { ...process.env, LC_ALL: 'en_US.UTF-8' };
  let out;
  try { out = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fn'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch (e) { out = String(e.stdout || ''); } // it fails for one unreadable process, and still tells the others
  const procs = out.split('\n').filter(l => l[0] === 'n').map(l => l.slice(1));
  if (procs.length === 0) throw new Error('lsof: no output');
  // Not this process: the folder to remove is among its own arguments.
  const commands = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n').filter(line => parseInt(line, 10) !== process.pid);
  return { procs, commands };
}

// A call without arguments cleans, so one it does not know must never pass for that.
function main(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' }, list: { type: 'boolean' }, sizes: { type: 'boolean' },
      pin: { type: 'string' }, unpin: { type: 'string' }, remove: { type: 'string' }, branch: { type: 'string' },
    },
  });
  const asked = ['dry-run', 'list', 'sizes', 'pin', 'unpin', 'remove'].filter(name => values[name] !== undefined);
  if (asked.length > 1) throw new Error('one of these at a time: ' + asked.map(name => '--' + name).join(' '));
  if ((values.pin ?? values.remove) === undefined !== (values.branch === undefined)) {
    throw new Error('--branch goes with --pin or --remove, and they with it');
  }
  if ([values.pin, values.unpin, values.remove, values.branch].includes('')) throw new Error('empty argument');
  if ((values.sizes === true) !== (positionals.length > 0)) throw new Error('--sizes and folders go together');
  if (values.pin !== undefined) return pin(values.pin, values.branch);
  if (values.unpin !== undefined) return unpin(values.unpin);
  if (values.sizes) return sizes(positionals);
  if (values.remove !== undefined) return remove(values.remove, values.branch, processes());
  if (values.list) return list(processes());
  return clean({ ...processes(), dryRun: values['dry-run'] === true });
}

// CLI: node scripts/clean.mjs [--dry-run | --list | --pin <folder> --branch <branch>
// | --unpin <folder> | --remove <folder> --branch <branch> | --sizes <folder>...]. Prints exactly one JSON line.
const self = process.argv[1];
if (self && rp(path.resolve(self)) === rp(fileURLToPath(import.meta.url))) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))));
  } catch (e) {
    console.error(String(e && e.message || e));
    process.exit(1);
  }
}
