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

// Main entry. opts: { now, procs (process cwd list), commands (their
// command lines), agentsDir, storeDir, dryRun }.
export function clean(opts = {}) {
  const now = opts.now ?? Date.now();
  const procs = opts.procs ?? [];
  const agentsDir = opts.agentsDir ?? process.env.NA_AGENTS_DIR ??
    path.join(os.homedir(), '.alf', 'aaa', 'external-agents');
  const storeDir = opts.storeDir ??
    path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'store');
  const parentsFile = path.join(agentsDir, '..', 'na-parents.json');
  const lockDir = path.join(agentsDir, '..', 'clean.lock');
  if (!acquireLock(lockDir, now)) return { removed: [], kept: [], busy: true };
  try {
    const records = readRecords(agentsDir); // throws on corrupt JSON: nothing removed
    const boards = readBoards(storeDir);
    const cands = discover(records, readParents(parentsFile));
    if (opts.dryRun !== true) {
      writeParents(parentsFile, Object.fromEntries(cands.filter(c => c.kind !== 'run' && c.runs.length > 0)
        .map(c => [c.path, { branch: c.branch, runs: c.runs }])));
    }
    const context = { records, boards, procs, commands: opts.commands ?? [], now, removedPaths: new Set() };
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

// An app may be at work in a folder with its own cwd elsewhere, as Unity is.
function isNamedIn(command, dir) {
  for (let i = command.indexOf(dir); i >= 0; i = command.indexOf(dir, i + 1)) {
    const next = command[i + dir.length];
    if (next === undefined || /[\s/"':;,]/.test(next)) return true;
  }
  return false;
}

function keepReason(c, { records, boards, procs, commands, now, removedPaths }) {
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
  if (idle < ONE_DAY && !isMerged(c, entries)) return 'unmerged-recent';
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
  // The branch of a parent folder may be the person's, and costs nothing to keep.
  if (c.kind !== 'parent') tryGit(c.main, ['update-ref', '-d', 'refs/heads/' + c.branch, head]);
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
  const commands = execFileSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n');
  if (procs.length === 0) { console.error('lsof: no output'); process.exit(1); }
  try {
    console.log(JSON.stringify(clean({ procs, commands, dryRun })));
  } catch (e) {
    console.error(String(e && e.message || e));
    process.exit(1);
  }
}
