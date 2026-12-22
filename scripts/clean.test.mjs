import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { clean } from './clean.mjs';

const HOUR = 3600_000;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A repo whose path has a space and Vietnamese letters, and an empty record folder. */
const setUp = t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dọn thử ')));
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
  return { root, repo, agents, store, record, ext, na, commit, board, linked, run };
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
