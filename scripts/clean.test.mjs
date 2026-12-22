import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { clean, list, pin, remove, sizes, unpin } from './clean.mjs';

const HOUR = 3600_000;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A repo whose path has a space and Vietnamese letters, and an empty record folder. */
const setUp = (t, name = 'dọn thử ') => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'dự án');
  const agents = path.join(root, 'aaa', 'agents');
  fs.mkdirSync(repo); fs.mkdirSync(agents, { recursive: true });
  git(repo, 'init', '-qb', 'main');
  git(repo, 'config', 'user.name', 't'); git(repo, 'config', 'user.email', 't@t');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'first');
  const record = (id, rest) => fs.writeFileSync(path.join(agents, id + '.json'),
    JSON.stringify({ id, status: 'done', repo, updated: new Date().toISOString(), ...rest }));
  const ext = (hex, status = 'done', from = repo) => {
    const dir = from + '-ext-' + hex;
    git(from, 'worktree', 'add', '-qb', 'ext/ag-' + hex, dir);
    record('ag-' + hex, { status, worktree: dir, cwd: dir });
    return dir;
  };
  const na = name => {
    const dir = path.join(root, 'na-' + name);
    git(repo, 'worktree', 'add', '-qb', 'na/' + name, dir);
    record('ag-seed', {});
    return dir;
  };
  const commit = (dir, file, text) => {
    fs.writeFileSync(path.join(dir, file), text);
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', file);
  };
  const store = path.join(root, 'store');
  /** Puts `việc` on the board of session `s`: { node: status }. */
  const board = nodes => {
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'na-control_x.json'), JSON.stringify({ 'cleaned-at': 1, 'tasks:s': { jobs: [
      { name: 'việc', tasks: Object.entries(nodes).map(([node, status]) => ({ node: Number(node), status })) }] } }));
  };
  const linked = (name, branch, from) => {
    const dir = path.join(root, name);
    git(repo, 'worktree', 'add', '-qb', branch, dir, from);
    return dir;
  };
  const run = (hours, rest = {}) => clean({ agentsDir: agents, storeDir: store, now: Date.now() + hours * HOUR, ...rest });
  const look = (hours, rest = {}) => list({ agentsDir: agents, storeDir: store, now: Date.now() + hours * HOUR, ...rest });
  const drop = (dir, branch, hours = 0, rest = {}) => remove(dir, branch, { agentsDir: agents, storeDir: store, now: Date.now() + hours * HOUR, ...rest });
  const pins = path.join(agents, '..', 'na-pins.json');
  return { root, repo, agents, store, record, ext, na, commit, board, linked, run, look, drop, pins, at: { agentsDir: agents } };
};
const HEX = '0123456789ab';
const why = out => out.kept.map(k => k.reason);

test('a merged worktree goes with its branch, and no backup is made', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  w.commit(dir, 'b.txt', 'b\n'); git(w.repo, 'merge', '-q', '--ff-only', 'ext/ag-' + HEX);
  assert.deepEqual(w.run(1), { removed: [{ path: dir, backup: null, saved: null }], kept: [] });
  assert.equal(fs.existsSync(dir), false);
  assert.equal(git(w.repo, 'branch', '--list', 'ext/*'), '');
  assert.equal(git(w.repo, 'for-each-ref', 'refs/na-cleaned'), '');
});

test('changes main already has need no backup', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  w.commit(w.repo, 'b.txt', 'b\n'); w.commit(w.repo, 'b.txt', 'later\n');
  assert.deepEqual(w.run(1).removed, [{ path: dir, backup: null, saved: null }]);
});

test('unmerged work stays a day, then goes with all of it in a backup ref', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  w.commit(dir, 'b.txt', 'committed\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'edited\n');
  fs.writeFileSync(path.join(dir, 'mới.txt'), 'new\n');
  assert.deepEqual(why(w.run(23)), ['unmerged-recent']);
  const [{ backup }] = w.run(25).removed;
  assert.equal(fs.existsSync(dir), false);
  assert.equal(git(w.repo, 'show', backup + ':b.txt'), 'committed');
  assert.equal(git(w.repo, 'show', backup + ':a.txt'), 'edited');
  assert.equal(git(w.repo, 'show', backup + ':mới.txt'), 'new');
});

test('a run at work keeps the folder, a reviewer or an unknown status too', t => {
  const w = setUp(t); const dir = w.ext(HEX, 'running');
  assert.deepEqual(why(w.run(48)), ['running-run']);
  w.record('ag-' + HEX, { worktree: dir }); w.record('ag-ffffffffffff', { status: 'lạ', cwd: path.join(dir, 'sub') });
  assert.deepEqual(why(w.run(48)), ['running-run']);
});

test('a process inside, a lock, a merge under way or recent work keeps it', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  assert.deepEqual(why(w.run(48, { procs: [path.join(dir, 'x')] })), ['process-cwd']);
  assert.deepEqual(why(w.run(0.4)), ['recent-activity']);
  git(w.repo, 'worktree', 'lock', dir);
  assert.deepEqual(why(w.run(48)), ['locked-or-prunable']);
  git(w.repo, 'worktree', 'unlock', dir);
  const mark = path.join(git(dir, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD');
  fs.writeFileSync(mark, '');
  assert.deepEqual(why(w.run(48)), ['in-progress:MERGE_HEAD']);
});

test('a nested repo is kept: a backup could not hold it', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  fs.mkdirSync(path.join(dir, 'in')); git(path.join(dir, 'in'), 'init', '-q');
  git(path.join(dir, 'in'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x', '--allow-empty');
  assert.deepEqual(why(w.run(48)), ['nested-repo']);
});

test("Claude's folder waits for its children, and a day when nothing was done in it", t => {
  const w = setUp(t); const dir = w.na('việc 1'.replace(' ', '-'));
  assert.deepEqual(why(w.run(1)), ['not-started']);
  w.commit(dir, 'b.txt', 'b\n'); git(w.repo, 'merge', '-q', '--ff-only', git(dir, 'branch', '--show-current'));
  const child = w.ext(HEX, 'running', dir);
  assert.deepEqual(why(w.run(1)), ['running-run', 'child-worktree']);
  w.record('ag-' + HEX, { worktree: child });
  assert.deepEqual(w.run(1).removed.map(r => r.path), [child, dir]);
});

test('other worktrees and the main tree are left alone', t => {
  const w = setUp(t); w.ext(HEX);
  git(w.repo, 'worktree', 'add', '-qb', 'na/x', path.join(w.root, 'other'));
  git(w.repo, 'worktree', 'add', '-qb', 'moc/x', path.join(w.root, 'na-x'));
  git(w.repo, 'worktree', 'add', '-qb', 'ext/ag-aaaaaaaaaaaa', w.repo + '-ext-aaaaaaaaaaaa');
  assert.equal(w.run(48).removed.length, 1);
  assert.equal(git(w.repo, 'worktree', 'list').split('\n').length, 4);
});

test('a node Claude has not passed keeps its folder a day, a blocked one for good', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  w.record('ag-' + HEX, { worktree: dir, session: 's', name: 'việc-n4-f1' });
  w.board({ 4: 'todo', 5: 'passed' });
  assert.deepEqual(why(w.run(1)), ['job-open']);
  w.board({ 4: 'blocked' });
  assert.deepEqual(why(w.run(48)), ['blocked-job']);
  w.board({ 4: 'passed', 5: 'todo' });
  assert.deepEqual(w.run(1).removed.map(r => r.path), [dir]);
});

test('a passed node goes without the day, what main lacks of it in a backup', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  w.record('ag-' + HEX, { worktree: dir, session: 's', name: 'việc-n4' });
  w.commit(dir, 'a.txt', 'before the merge changed it\n');
  fs.writeFileSync(path.join(dir, '.leaf-ready'), 'x\n');
  w.board({ 2: 'todo', 4: 'todo' });
  assert.deepEqual(why(w.run(1)), ['job-open']);
  w.board({ 2: 'todo', 4: 'passed' });
  assert.deepEqual(why(w.run(0.4)), ['recent-activity']);
  const [{ backup }] = w.run(1).removed;
  assert.equal(fs.existsSync(dir), false);
  assert.equal(git(w.repo, 'show', backup + ':a.txt'), 'before the merge changed it');
  assert.equal(git(w.repo, 'show', backup + ':.leaf-ready'), 'x');
});

/** A folder of any name, a node folder cut from it, and the run's own folder. */
const tree = w => {
  const parent = w.linked('gộp-chung', 'moc/gộp', 'main');
  w.commit(parent, 'spec.md', 'spec\n');
  const node = w.linked('na-việc-n4', 'na/việc-n4', 'moc/gộp');
  const own = w.ext(HEX, 'done', node);
  w.record('ag-' + HEX, { worktree: own, repo: node, origCwd: node, cwd: own, session: 's', name: 'việc-n4' });
  w.commit(own, 'b.txt', 'b\n');
  git(node, 'merge', '-q', '--ff-only', 'ext/ag-' + HEX);
  git(parent, 'merge', '-q', '--ff-only', 'na/việc-n4');
  return { parent, node, own };
};

test('the parent folder goes once its whole job passed and it is merged, and its branch stays', t => {
  const w = setUp(t); const { parent, node, own } = tree(w);
  w.board({ 1: 'todo', 4: 'passed' });
  const first = w.run(1);
  assert.deepEqual(first.removed.map(r => r.path), [own, node]);
  assert.deepEqual(first.kept, [{ path: parent, reason: 'job-open' }]);
  // The folders of the runs are gone: the link is held on disk.
  w.board({ 1: 'passed', 4: 'passed' });
  assert.deepEqual(why(w.run(400)), ['unmerged-parent']);
  git(w.repo, 'merge', '-q', '--ff-only', 'moc/gộp');
  fs.writeFileSync(path.join(parent, 'mới.txt'), 'x');
  assert.deepEqual(why(w.run(400)), ['unmerged-parent']);
  fs.rmSync(path.join(parent, 'mới.txt'));
  assert.deepEqual(why(w.run(1, { commands: ['/Applications/Unity -projectPath ' + parent + ' -x'] })), ['process-args']);
  assert.deepEqual(w.run(1, { commands: ['vim ' + parent + '-2/a'] }).removed, [{ path: parent, backup: null, saved: null }]);
  assert.equal(git(w.repo, 'branch', '--list', 'moc/*', '--format=%(refname:short)'), 'moc/gộp');
  assert.deepEqual(w.run(1), { removed: [], kept: [] });
});

test('all three levels go in one run, the parent last; with no board it waits a day', t => {
  const w = setUp(t); const { parent, node, own } = tree(w);
  git(w.repo, 'merge', '-q', '--ff-only', 'moc/gộp');
  assert.deepEqual(w.run(1, { dryRun: true }).kept, [{ path: parent, reason: 'no-board-recent' }]);
  assert.equal(fs.existsSync(path.join(w.agents, '..', 'na-parents.json')), false);
  assert.deepEqual(w.run(25).removed.map(r => r.path), [own, node, parent]);
});

test('a folder no run is tied to is left alone, merged or not', t => {
  const w = setUp(t); tree(w);
  const mine = w.linked('của-tôi', 'feat/mine', 'main');
  const later = w.linked('sau', 'feat/later', 'moc/gộp');
  w.commit(mine, 'm.txt', 'm\n'); git(w.repo, 'merge', '-q', '--no-edit', 'feat/mine');
  const out = w.run(400);
  assert.equal(fs.existsSync(mine) && fs.existsSync(later), true);
  assert.equal([...out.removed, ...out.kept].some(r => r.path === mine || r.path === later), false);
});

test('a broken store removes nothing', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  w.board({}); fs.writeFileSync(path.join(w.store, 'na-control_x.json'), '{');
  assert.throws(() => w.run(48), /bad store/);
  assert.equal(fs.existsSync(dir), true);
});

test('a dry run changes nothing', t => {
  const w = setUp(t); const dir = w.ext(HEX); w.commit(dir, 'b.txt', 'b\n');
  const before = git(w.repo, 'for-each-ref');
  assert.deepEqual(w.run(48, { dryRun: true }).removed, [{ path: dir, backup: 'would-back-up', saved: null }]);
  assert.equal(git(w.repo, 'for-each-ref'), before);
  assert.equal(fs.existsSync(dir), true);
});

test('ignored files only the folder has are copied out first; generated ones are not', t => {
  const w = setUp(t);
  w.commit(w.repo, '.gitignore', 'node_modules/\nonly/\n*.log\n.env\n');
  const dir = w.ext(HEX);
  const put = (base, file, text) => {
    fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    fs.writeFileSync(path.join(base, file), text);
  };
  put(dir, 'node_modules/x/i.js', 'x'); put(dir, 'only/sâu/t.mjs', 'test'); put(dir, 'only/build/o', 'o');
  put(dir, 'same.log', 'same'); put(w.repo, 'same.log', 'same');
  put(dir, '.env', 'mine'); put(w.repo, '.env', 'main');
  fs.symlinkSync('nowhere', path.join(dir, 'link.log'));
  const dry = w.run(1, { dryRun: true }).removed[0].saved;
  assert.deepEqual([...dry].sort(), ['.env', 'link.log', 'only/sâu/t.mjs']);
  assert.equal(fs.existsSync(path.join(w.agents, '..', 'na-cleaned')), false);
  const { saved } = w.run(1).removed[0];
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(fs.readdirSync(saved).sort(), ['.env', 'link.log', 'only']);
  assert.deepEqual(fs.readdirSync(path.join(saved, 'only')), ['sâu']);
  assert.equal(fs.readFileSync(path.join(saved, 'only/sâu/t.mjs'), 'utf8'), 'test');
  assert.equal(fs.readFileSync(path.join(saved, '.env'), 'utf8'), 'mine');
  assert.equal(fs.statSync(saved).mode & 0o777, 0o700);
});

test('the folder stays when its ignored files cannot be copied out', t => {
  const w = setUp(t);
  w.commit(w.repo, '.gitignore', '*.log\n');
  const dir = w.ext(HEX);
  fs.writeFileSync(path.join(dir, 'x.log'), 'x');
  fs.writeFileSync(path.join(w.agents, '..', 'na-cleaned'), 'in the way');
  assert.match(why(w.run(1))[0], /^git-error/);
  assert.equal(fs.existsSync(dir), true);
  fs.rmSync(path.join(w.agents, '..', 'na-cleaned'));
  fs.truncateSync(path.join(dir, 'x.log'), 201 * 1024 * 1024);
  assert.deepEqual(why(w.run(1)), ['large-ignored-files']);
});

test('a broken record or a run of another cleaner removes nothing', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  const lock = path.join(w.agents, '..', 'clean.lock');
  fs.mkdirSync(lock);
  assert.equal(clean({ agentsDir: w.agents, storeDir: w.store }).busy, true);
  assert.equal(fs.existsSync(lock), true);
  fs.rmdirSync(lock);
  fs.writeFileSync(path.join(w.agents, 'ag-bad.json'), '{');
  assert.throws(() => w.run(48), /bad record/);
  assert.equal(fs.existsSync(dir), true);
  assert.equal(fs.existsSync(lock), false);
});

test('the command prints one line of JSON', t => {
  const w = setUp(t); w.ext(HEX);
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'clean.mjs');
  const out = execFileSync(process.execPath, [script, '--dry-run'], { encoding: 'utf8', env: { ...process.env, NA_AGENTS_DIR: w.agents } });
  assert.deepEqual(JSON.parse(out).kept.map(k => k.reason), ['recent-activity']);
});

const of = (listing, dir) => listing.folders.find(f => f.path === dir);
const told = f => [f.reason, f.lock];

test('a listing tells why each folder stays and what locks it', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  w.record('ag-' + HEX, { worktree: dir, session: 's', name: 'ocr-n16' });
  w.commit(dir, 'b.txt', 'b\n');
  const { folders: [{ lastActivity, ...folder }], scannedAt } = w.look(1);
  assert.deepEqual(folder, { path: dir, branch: 'ext/ag-' + HEX, main: w.repo, kind: 'run', jobs: ['ocr-n16'],
    reason: 'unmerged-recent', lock: null, isPinned: false });
  assert.ok(Math.abs(Date.now() - lastActivity) < HOUR);
  assert.ok(scannedAt > Date.now());
  assert.deepEqual(told(w.look(25).folders[0]), [null, null]);
});

test('a lock hidden behind a wait is still told', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  fs.mkdirSync(path.join(dir, 'in')); git(path.join(dir, 'in'), 'init', '-q');
  git(path.join(dir, 'in'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x', '--allow-empty');
  assert.deepEqual(told(w.look(0.1).folders[0]), ['recent-activity', 'nested-repo']);
  assert.deepEqual(told(w.look(48).folders[0]), ['nested-repo', 'nested-repo']);
});

test('each lock is told', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  const locked = (reason, rest) => assert.deepEqual(told(w.look(48, rest).folders[0]), [reason, reason]);
  locked('process-cwd', { procs: [path.join(dir, 'x')] });
  locked('process-args', { commands: ['vim ' + dir + '/a.txt'] });
  git(w.repo, 'worktree', 'lock', dir);
  locked('locked-or-prunable');
  git(w.repo, 'worktree', 'unlock', dir);
  const mark = path.join(git(dir, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD');
  fs.writeFileSync(mark, '');
  locked('in-progress:MERGE_HEAD');
  fs.rmSync(mark);
  w.record('ag-' + HEX, { worktree: dir, status: 'running' });
  locked('running-run');
});

test('an unmerged parent is locked whatever it waits for', t => {
  const w = setUp(t); const { parent } = tree(w);
  w.board({ 1: 'todo', 4: 'passed' });
  assert.deepEqual(told(of(w.look(1), parent)), ['child-worktree', 'child-worktree']);
  w.run(1);
  assert.deepEqual(told(of(w.look(1), parent)), ['job-open', 'unmerged-parent']);
  git(w.repo, 'merge', '-q', '--ff-only', 'moc/gộp');
  assert.deepEqual(told(of(w.look(1), parent)), ['job-open', null]);
});

test('large ignored files lock a folder', t => {
  const w = setUp(t);
  w.commit(w.repo, '.gitignore', '*.bin\n');
  const dir = w.ext(HEX);
  fs.writeFileSync(path.join(dir, 'x.bin'), ''); fs.truncateSync(path.join(dir, 'x.bin'), 201 * 1024 * 1024);
  assert.deepEqual(told(w.look(25).folders[0]), ['large-ignored-files', 'large-ignored-files']);
});

test('a listing writes nothing and does not wait for a cleaning', t => {
  const w = setUp(t); tree(w);
  const aaa = path.dirname(w.agents);
  fs.mkdirSync(path.join(aaa, 'clean.lock'));
  const held = () => [git(w.repo, 'for-each-ref'), fs.readdirSync(aaa, { recursive: true }).sort()];
  const before = held();
  assert.equal(w.look(48).folders.length, 3);
  assert.deepEqual(held(), before);
});

test('a pinned folder never goes until it is unpinned', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  assert.deepEqual(pin(dir, 'ext/ag-' + HEX, w.at), { pinned: true });
  assert.deepEqual(why(w.run(48)), ['pinned']);
  const folder = w.look(48).folders[0];
  assert.deepEqual([...told(folder), folder.isPinned], ['pinned', 'pinned', true]);
  assert.deepEqual(unpin(dir, w.at), { pinned: false });
  assert.equal(w.run(48).removed.length, 1);
});

test('a pin holds one branch at one path', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  pin(dir, 'ext/khác', w.at);
  assert.equal(w.look(48).folders[0].isPinned, false);
  assert.equal(w.run(48).removed.length, 1);
});

test('a pinned child keeps its parent', t => {
  const w = setUp(t); const { parent, node, own } = tree(w);
  git(w.repo, 'merge', '-q', '--ff-only', 'moc/gộp');
  pin(node, 'na/việc-n4', w.at);
  const out = w.run(48);
  assert.deepEqual(out.removed.map(r => r.path), [own]);
  assert.deepEqual(out.kept, [{ path: node, reason: 'pinned' }, { path: parent, reason: 'child-worktree' }]);
});

test('a broken pin file removes nothing', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  for (const text of ['{', '[]', 'null']) {
    fs.writeFileSync(w.pins, text);
    for (const act of [() => w.run(48), () => w.look(48), () => w.drop(dir, 'ext/ag-' + HEX), () => pin(dir, 'x', w.at), () => unpin(dir, w.at)]) assert.throws(act, /bad file/);
    assert.equal(fs.readFileSync(w.pins, 'utf8'), text);
  }
  assert.equal(fs.existsSync(dir), true);
  assert.deepEqual(fs.readdirSync(path.dirname(w.pins)).filter(n => n.endsWith('.lock')), []);
});

test('a cleaning forgets pins of folders that are gone', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  const gone = path.join(w.root, 'không còn');
  pin(dir, 'ext/ag-' + HEX, w.at); pin(gone, 'x', w.at);
  const held = () => Object.keys(JSON.parse(fs.readFileSync(w.pins, 'utf8')));
  w.run(1, { dryRun: true });
  assert.deepEqual(held(), [dir, gone]);
  w.run(1);
  assert.deepEqual(held(), [dir]);
});

test('a pin waits for another to be written, and takes over a lock left behind', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  const lock = path.join(w.agents, '..', 'na-pins.lock');
  fs.mkdirSync(lock);
  assert.throws(() => pin(dir, 'x', w.at), /busy/);
  assert.equal(fs.existsSync(w.pins), false);
  const old = new Date(Date.now() - 11_000);
  fs.utimesSync(lock, old, old);
  assert.deepEqual(pin(dir, 'x', w.at), { pinned: true });
  assert.equal(fs.existsSync(lock), false);
});

test('sizes are told in KB, null for what cannot be read', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  const { sizes: told } = sizes([dir, dir + '-không']);
  assert.ok(told[dir] > 0);
  assert.equal(told[dir + '-không'], null);
});

/** Runs the script the way the mod does: through sh, the path and all as arguments. */
const SH = 'PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin" exec node "$0" "$@"';
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'clean.mjs');
const cli = (w, ...args) => {
  const env = { ...process.env, NA_AGENTS_DIR: w.agents, CLAUDE_CONFIG_DIR: path.join(w.root, 'config'), PATH: path.dirname(process.execPath) + ':' + process.env.PATH };
  return spawnSync('/bin/sh', ['-c', SH, file, ...args], { encoding: 'utf8', env });
};

test('paths with spaces, quotes and Vietnamese letters go through the shell whole', t => {
  const w = setUp(t, "dự 'án' $HOME \"NA\" "); const dir = w.ext(HEX);
  const branch = 'ext/ag-' + HEX;
  assert.equal(cli(w, '--pin', dir, '--branch', branch).stdout, '{"pinned":true}\n');
  assert.deepEqual(JSON.parse(fs.readFileSync(w.pins, 'utf8')), { [dir]: { branch } });
  const { stdout } = cli(w, '--list');
  assert.equal(stdout.trimEnd().split('\n').length, 1);
  assert.equal(of(JSON.parse(stdout), dir).isPinned, true);
  assert.ok(JSON.parse(cli(w, '--sizes', dir).stdout).sizes[dir] > 0);
  assert.equal(cli(w, '--unpin', dir).stdout, '{"pinned":false}\n');
});

test('arguments it does not know are refused, and nothing is removed', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  w.record('ag-' + HEX, { worktree: dir, updated: new Date(0).toISOString() });
  const old = new Date(Date.now() - 48 * HOUR);
  const gd = git(dir, 'rev-parse', '--absolute-git-dir');
  for (const f of ['HEAD', 'index']) fs.utimesSync(path.join(gd, f), old, old);
  for (const args of [['--x'], ['x'], ['--list', '--dry-run'], ['--pin', dir], ['--branch', 'b'], ['--unpin'], ['--sizes'],
    ['--remove', dir], ['--remove', dir, '--pin', dir, '--branch', 'ext/ag-' + HEX], ['--remove', '', '--branch', 'x']]) {
    const out = cli(w, ...args);
    assert.deepEqual([out.status, out.stdout], [1, ''], args.join(' '));
    assert.notEqual(out.stderr, '');
  }
  assert.equal(fs.existsSync(dir), true);
  assert.equal(JSON.parse(cli(w).stdout).removed.length, 1); // it was ready to go
});

test('a person may remove a folder that only waits', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  w.record('ag-' + HEX, { worktree: dir, session: 's', name: 'việc-n4' });
  w.board({ 4: 'blocked' });
  w.commit(dir, 'b.txt', 'b\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'edited\n');
  assert.deepEqual(told(w.look(1).folders[0]), ['blocked-job', null]);
  const out = w.drop(dir, 'ext/ag-' + HEX);
  assert.deepEqual([out.removed.map(r => r.path), out.kept], [[dir], []]);
  const [{ backup }] = out.removed;
  assert.equal(git(w.repo, 'show', backup + ':b.txt'), 'b');
  assert.equal(git(w.repo, 'show', backup + ':a.txt'), 'edited');
  assert.equal(fs.existsSync(dir), false);
});

test('no lock gives way to a person', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  const branch = 'ext/ag-' + HEX;
  const refused = (reason, rest) => {
    assert.deepEqual(w.drop(dir, branch, 48, rest), { removed: [], kept: [{ path: dir, reason }] });
    assert.equal(fs.existsSync(dir), true);
  };
  pin(dir, branch, w.at); refused('pinned'); unpin(dir, w.at);
  refused('process-cwd', { procs: [dir] });
  const mark = path.join(git(dir, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD');
  fs.writeFileSync(mark, ''); refused('in-progress:MERGE_HEAD'); fs.rmSync(mark);
  fs.mkdirSync(path.join(dir, 'in')); git(path.join(dir, 'in'), 'init', '-q');
  git(path.join(dir, 'in'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x', '--allow-empty');
  refused('nested-repo');
  fs.rmSync(path.join(dir, 'in'), { recursive: true });
  // A run that began after the person was shown the folder.
  assert.deepEqual(told(w.look(48).folders[0]), [null, null]);
  w.record('ag-ffffffffffff', { status: 'running', cwd: dir }); refused('running-run');
});

test('only a folder it found itself goes', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  const own = w.linked('của tôi', 'của-tôi', 'main');
  for (const [at, branch] of [[dir, 'ext/khác'], [w.repo, 'main'], [own, 'của-tôi'], [path.join(w.root, 'không có'), 'x']]) {
    const had = fs.existsSync(at);
    assert.deepEqual(w.drop(at, branch, 48), { removed: [], kept: [{ path: at, reason: 'not-found' }] });
    assert.equal(fs.existsSync(at), had);
  }
});

test('a removed child still ties its parent', t => {
  const w = setUp(t); const { parent, node, own } = tree(w);
  assert.deepEqual(w.drop(node, 'na/việc-n4').kept, [{ path: node, reason: 'child-worktree' }]);
  assert.equal(w.drop(own, 'ext/ag-' + HEX).removed.length, 1);
  assert.equal(w.drop(node, 'na/việc-n4').removed.length, 1);
  assert.deepEqual(w.look(1).folders.map(f => f.path), [parent]);
  assert.deepEqual(w.drop(parent, 'moc/gộp').kept, [{ path: parent, reason: 'unmerged-parent' }]);
  git(w.repo, 'merge', '-q', '--ff-only', 'moc/gộp');
  assert.equal(w.drop(parent, 'moc/gộp').removed.length, 1);
  assert.equal(git(w.repo, 'branch', '--list', 'moc/*', '--format=%(refname:short)'), 'moc/gộp');
});

test('a removal waits its turn', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  const lock = path.join(w.agents, '..', 'clean.lock');
  fs.mkdirSync(lock);
  assert.deepEqual(remove(dir, 'ext/ag-' + HEX, w.at), { removed: [], kept: [], busy: true });
  assert.equal(fs.existsSync(dir), true);
  fs.rmdirSync(lock);
  assert.equal(w.drop(dir, 'ext/ag-' + HEX).removed.length, 1);
  assert.equal(fs.existsSync(lock), false);
});

test('the command removes one folder, and needs its branch', t => {
  const w = setUp(t, "dự 'án' NA "); const dir = w.ext(HEX);
  assert.equal(cli(w, '--remove', dir).status, 1);
  assert.equal(fs.existsSync(dir), true);
  const { stdout } = cli(w, '--remove', dir, '--branch', 'ext/ag-' + HEX);
  assert.equal(stdout, JSON.stringify({ removed: [{ path: dir, backup: null, saved: null }], kept: [] }) + '\n');
  assert.equal(fs.existsSync(dir), false);
});

// Without a UTF-8 locale ps and lsof garble the letters of a path; an app from the Dock has none.
for (const locale of ['', 'en_US.UTF-8']) {
  const env = w => ({ ...process.env, LANG: locale, LC_ALL: locale, NA_AGENTS_DIR: w.agents, CLAUDE_CONFIG_DIR: path.join(w.root, 'config') });
  const command = (w, ...args) => JSON.parse(spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', env: env(w) }).stdout);

  test('the command does not take itself for a user of the folder, locale ' + (locale || 'none'), t => {
    for (const name of ['na-plain-', 'dọn thử ']) {
      const w = setUp(t, name); const dir = w.na('x');
      const out = command(w, '--remove', dir, '--branch', 'na/x');
      assert.deepEqual([out.removed.map(r => r.path), out.kept], [[dir], []]);
    }
  });

  test('a program at work in a folder keeps it, locale ' + (locale || 'none'), async t => {
    const w = setUp(t); const dir = w.ext(HEX);
    const refusal = async (args, options) => {
      const child = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)', ...args], { stdio: ['ignore', 'pipe', 'ignore'], ...options });
      try {
        await new Promise(resolve => child.stdout.once('data', resolve));
        return why(command(w, '--remove', dir, '--branch', 'ext/ag-' + HEX));
      } finally { child.kill(); }
    };
    assert.deepEqual(await refusal([], { cwd: dir }), ['process-cwd']);
    assert.deepEqual(await refusal([dir], { cwd: w.root }), ['process-args']);
    assert.equal(fs.existsSync(dir), true);
  });
}

test('an edit made during a removal keeps the folder', t => {
  const w = setUp(t); const dir = w.ext(HEX);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  // Saves the file again right after the backup is written.
  const bin = path.join(w.root, 'bin'); fs.mkdirSync(bin);
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
"${real}" "$@"; code=$?
case "$*" in "update-ref refs/na-cleaned/"*) echo two > "${dir}/a.txt";; esac
exit $code
`, { mode: 0o755 });
  const { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = bin + ':' + PATH;
  const out = w.drop(dir, 'ext/ag-' + HEX);
  assert.deepEqual(why(out), ['changed-meanwhile']);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'two\n');
});
