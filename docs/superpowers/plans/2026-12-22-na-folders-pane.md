# Pane "Thư mục NA" Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Một pane liệt kê mọi worktree do NA sinh ra, nói vì sao từng cái còn được giữ, và cho dọn ngay, giữ lại, xoá từng cái.

**Architecture:** `scripts/clean.mjs` vẫn là nơi duy nhất quyết định; thêm các lệnh liệt kê, xoá một thư mục, giữ, bỏ giữ, đo dung lượng. Mod gọi script, giữ kết quả trong `$.store` cho mọi phiên, và vẽ pane từ `$.state`. Logic thuần, phần chạy và phần vẽ nằm ở ba tệp riêng.

**Tech Stack:** Node (chỉ thư viện chuẩn), git, plugin TSX của Claude Code 2.1.354.

**Spec:** `docs/superpowers/specs/2026-12-22-na-folders-pane-design.md`

## Global Constraints

- `~/.claude/skills/na-control` được các phiên đang mở nạp trực tiếp. Làm trên nhánh `feat/na-folders` trong một worktree ngoài `~/.claude/skills`; chỉ gộp vào `main` khi Task 5 qua hết. Không push khi người dùng chưa đồng ý.
- Không xoá, giữ hay bỏ giữ thư mục thật nào của người dùng để kiểm thử. Trên máy thật chỉ chạy `--list`, `--sizes`, `--dry-run`.
- Không thêm thư viện. Chữ trong giao diện là tiếng Việt; comment và commit là tiếng Anh như repo hiện tại.
- Mỗi lệnh của script in đúng một dòng JSON; lỗi ghi stderr, thoát mã 1.
- Commit kết thúc bằng `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.
- Trong kế hoạch, `$CC` là `~/.local/share/claude/versions/2.1.354` (bản `claude` trên PATH cũ hơn). Test script: `node --test scripts/clean.test.mjs`. Test mod: `$CC plugin test .`.

## Review Focus

1. Danh sách quét bắt đầu trước một lần xoá nhưng xong sau: thư mục đã xoá không được hiện lại. → Task 3
2. Xoá tay hết thư mục con: thư mục cha vẫn phải còn trong danh sách ở lần quét sau. → Task 2
3. NA bắt đầu chạy trong thư mục giữa lúc bấm "Xoá" và lúc xác nhận: từ chối, hiện lý do mới. → Task 2 (script), Task 4 (pane)
4. Đường dẫn có dấu cách, tiếng Việt hoặc nháy đơn đi qua `/bin/sh`: phải nguyên vẹn. → Task 1
5. Phiên tắt hoặc mod nạp lại giữa lượt quét: pane không kẹt ở "đang quét" mãi. → Task 3

## File Structure

| Tệp | Việc |
|---|---|
| `scripts/clean.mjs` | sửa: `lockReason`, `list`, `remove`, `pin`, `unpin`, `sizes`, CLI |
| `scripts/clean.test.mjs` | sửa: test cho các lệnh trên |
| `hooks/folders.ts` | mới: kiểu nhận từ script, chữ, nhóm, thứ tự. Không dùng `$` |
| `hooks/folders-run.ts` | mới: atom, gọi script, tranh quyền quét, các thao tác |
| `hooks/folders-pane.tsx` | mới: vẽ pane và dòng tóm tắt |
| `hooks/folders.test.ts` | mới: test cho `folders.ts` |
| `hooks/register.tsx` | sửa: nối hẹn giờ, `/na folders`, hai chỗ vẽ; chuyển `clean` sang `folders-run.ts` |
| `hooks/register.test.tsx` | sửa: thế giới giả trả lời các lệnh mới, test pane |
| `types/index.d.ts` | sửa: kiểu `Folder` và ba khoá state |

---

### Task 1: Script liệt kê, giữ lại, đo dung lượng

**Files:** Modify `scripts/clean.mjs`; Test `scripts/clean.test.mjs`

**Interfaces — Produces:**

```js
// opts như của clean(): { now, procs, commands, agentsDir, storeDir }
export function list(opts)                 // { scannedAt: number, folders: Folder[] }
export function pin(dir, branch, opts)     // { pinned: true }
export function unpin(dir, opts)           // { pinned: false }
export function sizes(dirs)                // { sizes: { [dir]: number /* KB */ | null } }
function lockReason(c, context)            // mã khoá hoặc null
function readPins(file)                    // { [path]: { branch } }; không có tệp: {}; hỏng: throw
```

`Folder` đúng như trong spec. Tệp giữ: `path.join(agentsDir, '..', 'na-pins.json')`. `context` của `clean` có thêm `pins`.

- [ ] **Step 1: Viết test.** Trong `setUp` thêm `look = (hours, rest = {}) => list({ agentsDir: agents, storeDir: store, now: Date.now() + hours * HOUR, ...rest })` và `at = { agentsDir: agents }`. Các test, mỗi dòng một test:

```js
// 'a listing tells why each folder stays and what locks it'
//   ext chưa gộp: look(1).folders[0]
{ path: dir, branch: 'ext/ag-' + HEX, main: w.repo, kind: 'run', reason: 'unmerged-recent', lock: null, isPinned: false }
//   (so các khoá này; jobs có tên run; lastActivity là số > 0). look(25): reason === null, lock === null

// 'a lock hidden behind a wait is still told': repo lồng như test nested-repo sẵn có
look(0.1).folders[0]  // reason 'recent-activity', lock 'nested-repo'
look(48).folders[0]   // reason 'nested-repo',     lock 'nested-repo'

// 'each lock is told': lần lượt trên cùng một dir ở look(48)
//   procs trong dir → 'process-cwd'; commands có dir → 'process-args'; worktree lock → 'locked-or-prunable';
//   MERGE_HEAD → 'in-progress:MERGE_HEAD'; bản ghi status 'running' → 'running-run'

// 'an unmerged parent is locked whatever it waits for': tree(w), board { 1: 'todo', 4: 'passed' }, look(1)
//   parent: lock 'child-worktree', reason 'child-worktree'
//   sau w.run(1): parent: reason 'job-open', lock 'unmerged-parent'

// 'large ignored files lock a folder': .gitignore '*.bin', tệp x.bin 201 MB tạo bằng fs.truncateSync; look(25)
//   reason 'large-ignored-files', lock 'large-ignored-files'

// 'a listing writes nothing and does not wait for a cleaning'
//   fs.mkdirSync(path.join(w.agents, '..', 'clean.lock')); look(1).folders.length === 1
//   git for-each-ref và danh sách tệp của path.dirname(w.agents) như trước khi gọi

// 'a pinned folder never goes until it is unpinned'
pin(dir, 'ext/ag-' + HEX, at); why(w.run(48))  // ['pinned']
look(48).folders[0]                            // reason 'pinned', lock 'pinned', isPinned true
unpin(dir, at); w.run(48).removed.length       // 1

// 'a pin holds one branch at one path': pin(dir, 'ext/khác', at) → w.run(48).removed.length === 1
// 'a pinned child keeps its parent': tree(w) gộp vào main, pin(node); w.run(48)
//   removed chỉ có own; kept có { node: 'pinned' } và { parent: 'child-worktree' }
// 'a broken pin file removes nothing': ghi '{' vào na-pins.json; w.run(48), look(48), pin, unpin đều throws; dir còn
// 'a cleaning forgets pins of folders that are gone': pin(đường dẫn không tồn tại); w.run(1); tệp giữ là {}
//   và với dryRun: true thì mục đó còn nguyên
// 'sizes are told in KB, null for what cannot be read'
sizes([dir, dir + '-không'])  // { sizes: { [dir]: số > 0, [dir + '-không']: null } }
```

  Test CLI, qua đúng dòng `/bin/sh` của mod (hằng `SH` ở Task 3), với thư mục gốc tên `dự 'án' NA`:
  `--pin <path> --branch <branch>` in `{"pinned":true}` và khoá trong `na-pins.json` bằng đúng `path`; `--list` in một dòng; tham số lạ `--x` thoát mã 1, stderr khác rỗng, không xoá gì.

- [ ] **Step 2: Chạy test.** Expected: các test mới FAIL vì `list` không được export; 18 test cũ PASS.

- [ ] **Step 3: Viết `lockReason` và `list`.** Tách các phép kiểm trong `keepReason` thành hàm nhỏ dùng chung, không đổi thứ tự của `keepReason`; thêm `pinned` lên đầu cả hai. `lockReason` xét: `pinned`, `locked-or-prunable`, `git-error`, `in-progress:*`, `running-run`, `process-cwd`, `process-args`, `child-worktree`, `nested-repo`, `unmerged-parent` (chỉ `kind === 'parent'`), rồi `large-ignored-files` vì phải duyệt tệp. `list` gọi `discover(records, readParents(...))`, `removedPaths` rỗng, không lấy khoá, không `writeParents`; `reason = keepReason(...) ?? lock`. Lỗi của riêng một thư mục thành `reason` và `lock` `'git-error: …'`, không làm hỏng cả danh sách.

- [ ] **Step 4: Viết `pin`, `unpin`, `sizes`.** Khoá: thư mục `na-pins.lock`, thử lại mỗi 50 ms bằng `Atomics.wait`, tối đa 2 giây rồi throw; khoá cũ hơn 10 giây thì giành lại. Ghi tệp tạm cùng thư mục rồi `renameSync`. Khoá của mục là `rp(dir)`. `removeCandidate` đọc lại tệp giữ ở chỗ đang đọc lại records và trả `{ reason: 'pinned' }`. `clean` thật bỏ mục có đường dẫn không tồn tại. `sizes` gọi `du -sk` từng thư mục.

- [ ] **Step 5: Viết CLI** cho `--list`, `--pin`, `--unpin`, `--branch`, `--sizes`; tham số lạ là lỗi. `lsof` và `ps` chỉ chạy cho `--list` và các lệnh dọn.

- [ ] **Step 6: Chạy test.** Expected: PASS hết, không sửa assertion của test cũ. Chạy thêm `time node scripts/clean.mjs --list` trên máy thật và ghi lại thời gian; quá 30 giây thì dừng và báo, vì nhịp quét trong spec dựa trên mức 12 giây.

- [ ] **Step 7: Commit** `List NA folders, pin them and tell their size`.

### Task 2: Script xoá một thư mục

**Files:** Modify `scripts/clean.mjs`; Test `scripts/clean.test.mjs`

**Interfaces — Consumes:** `lockReason`, `readPins`, `pin`. **Produces:** `export function remove(dir, branch, opts)` → `{ removed: [{ path, backup, saved }], kept: [{ path, reason }], busy?: true }`

- [ ] **Step 1: Viết test.** `drop = (dir, branch, hours = 0, rest) => remove(dir, branch, { …như look })`:

```js
// 'a person may remove a folder that only waits': nút trên bảng 'blocked', chưa gộp, vừa hoạt động
//   commit b.txt, sửa a.txt chưa commit; drop(dir, branch) → removed.length 1, backup khác null
//   git show backup:b.txt và backup:a.txt đúng nội dung; dir không còn
// 'no lock gives way to a person': với từng khoá pinned, running-run, process-cwd, nested-repo, MERGE_HEAD:
//   removed là [], kept là [{ path: dir, reason: <mã> }], dir còn
// 'a run that starts before the answer stops it': ghi record 'running' sau look(), rồi drop → 'running-run'
// 'only a folder it found itself goes': sai nhánh; w.repo với 'main'; worktree không dính NA
//   → kept [{ path, reason: 'not-found' }], thư mục còn
// 'a removed child still ties its parent': tree(w); drop(own), drop(node)
//   look(1).folders.map(f => f.path) là [parent]; drop(parent, 'moc/gộp') → 'unmerged-parent'
//   gộp vào main rồi drop(parent) → removed 1, nhánh moc/gộp còn
// 'a removal waits its turn': có clean.lock mới → { removed: [], kept: [], busy: true }, dir còn
// CLI: --remove <path> --branch <branch> in một dòng JSON; thiếu --branch thoát mã 1 và dir còn
```

- [ ] **Step 2: Chạy test.** Expected: FAIL vì `remove` không được export.
- [ ] **Step 3: Viết `remove` và CLI.** Lấy `clean.lock`; `discover`; `writeParents` như `clean` (tách phần đó thành hàm chung); tìm mục có `path === rp(dir)` và đúng `branch`; `lockReason`; rồi `removeCandidate`. Lỗi git thành `kept` với `'git-error: …'`.
- [ ] **Step 4: Chạy test.** Expected: PASS hết.
- [ ] **Step 5: Commit** `Remove one NA folder on request`.

### Task 3: Dữ liệu trong mod

**Files:** Create `hooks/folders.ts`, `hooks/folders-run.ts`, `hooks/folders.test.ts`; Modify `types/index.d.ts`, `hooks/register.tsx` (`clean` và `cleanQuietly`, khoảng dòng 320–360; hẹn giờ dòng 444), `hooks/register.test.tsx`

**Interfaces — Consumes:** JSON của các lệnh ở Task 1 và 2. **Produces:**

```ts
// types/index.d.ts (Folder như spec)
export type Folders = { scannedAt: number; folders: Folder[] }
export type FolderSizes = Record<string, { kb: number | null; at: number }>
export type FolderView = {
  work: '' | 'scan' | 'clean' | 'remove'
  error: string
  asking: string                 // path đang hỏi lại
  open: Record<string, boolean>  // nhóm project khác, theo main
}
// PluginState['na-control']: folders, folderSizes, folderView

// hooks/folders.ts
export const parseFolders: (stdout: string) => Folders          // sai dạng: throw
export const reasonText: (reason: string | null) => string
export const isOfProject: (folder: Folder, root: string) => boolean
export const groupsOf: (folders: readonly Folder[], root: string) => { main: string; isOwn: boolean; folders: Folder[] }[]
export const summaryOf: (value: Folders) => string
export const sizeText: (kb: number | null | undefined) => string
export const agoText: (at: number, now: number) => string
export const jobsText: (jobs: readonly string[]) => string

// hooks/folders-run.ts
export const FOLDERS_PANE = 'na-folders'
export const folders, folderSizes, folderView   // ba atom
export const resetFolders: ($) => Promise<void>              // session.start
export const tickFolders: ($) => Promise<void>               // mỗi POLL_MS
export const scanFolders: ($, options?: { isForced?: boolean }) => Promise<void>
export const cleanIfDue: ($) => Promise<void>                // clean cũ, 30 phút
export const cleanNow: ($) => Promise<void>
export const removeFolder: ($, folder: Folder) => Promise<void>
export const pinFolder: ($, folder: Folder, isPinned: boolean) => Promise<void>
export const revealFolder: ($, folder: Folder) => Promise<void>   // ['open', folder.path]
```

Chữ của `reasonText`:

| Mã | Chữ |
|---|---|
| `null` | Sẵn sàng dọn |
| `pinned` | Bạn đã giữ lại |
| `running-run` | NA đang chạy trong thư mục |
| `process-cwd`, `process-args` | Có chương trình đang dùng thư mục |
| `child-worktree` | Còn thư mục con chưa dọn |
| `locked-or-prunable` | Git đang khoá thư mục |
| `in-progress:*` | Đang merge hoặc rebase dở |
| `nested-repo` | Có repo khác nằm bên trong |
| `large-ignored-files` | Tệp ngoài git quá 200 MB, không lưu lại được |
| `unmerged-parent` | Thư mục cha chưa gộp |
| `recent-activity` | Vừa có hoạt động, chờ 30 phút |
| `unmerged-recent` | Chưa gộp, chờ 24 giờ |
| `not-started` | Chưa có commit nào |
| `job-open` | Nút chưa đạt trên bảng task |
| `blocked-job` | Nút đang chờ bạn quyết |
| `no-board-recent` | Không có trên bảng task, chờ 24 giờ |
| `backup-failed` | Không lưu được phần chưa gộp |
| `changed-meanwhile` | Thư mục vừa thay đổi |
| `not-found` | Thư mục không còn hoặc đã đổi nhánh |
| `git-error*` | Git báo lỗi |
| mã khác | chính mã đó |

- [ ] **Step 1: Viết `folders.test.ts`.**

```ts
// mọi mã trong bảng ra đúng chữ; 'in-progress:MERGE_HEAD' và 'git-error: x' khớp theo đầu; 'lạ' → 'lạ'
summaryOf({ scannedAt: 0, folders: [] })                    // 'Thư mục NA'
summaryOf({ scannedAt: 5, folders: [] })                    // 'Không có thư mục nào'
summaryOf({ scannedAt: 5, folders: [ready, waiting] })      // '2 thư mục, 1 sẵn sàng dọn'
sizeText(undefined)  // '…'    sizeText(null) // '?'
sizeText(512)        // '≈ 1 MB'   sizeText(1258291) // '≈ 1,2 GB'
agoText(now - 30_000, now)   // 'vừa xong'
agoText(now - 5 * 60_000, now) // '5 phút trước'; 3 giờ → '3 giờ trước'; 50 giờ → '2 ngày trước'
jobsText(['a-n1', 'a-n2'])                  // 'a-n1, a-n2'
jobsText(['a-n1', 'a-n2', 'a-n3', 'a-n4'])  // 'a-n1, a-n2 và 2 run khác'
// isOfProject: root '/w' + main '/w/app' → true; root '/w/app/src' + main '/w/app' → true;
//   root === folder.path → true; root '/w/ap' + main '/w/app' → false
// groupsOf: nhóm isOwn đứng đầu và gộp mọi main của project; nhóm khác theo tên main;
//   trong nhóm: lock null và reason null, rồi lock null, rồi 'pinned', rồi còn lại; cùng loại: lastActivity nhỏ trước
// parseFolders: '{}', 'x', folders có phần tử thiếu path → throw
```

- [ ] **Step 2: Chạy.** Expected: FAIL vì chưa có `./folders`. Viết `folders.ts`. Chạy lại. Expected: PASS.

- [ ] **Step 3: Sửa thế giới giả trong `register.test.tsx`.** `argv[3]` là script, `argv[4]` là lệnh. `cleans` chỉ đếm khi `argv[4] === undefined`; thêm `calls: string[][]` (`argv.slice(4)`), `listed` (stdout của `--list`, `''` là lỗi), `answer` (stdout của `--remove`), `panes: { id, isPlaced }[]` cho `on('ui.panes')`, `holdList: boolean` để giữ `--list` chưa xong.

- [ ] **Step 4: Viết test trong `register.test.tsx`.**

```ts
// 'folders are read only while their pane is drawn': không có pane: 5 phút không có '--list' nào
//   ngoài lượt sau tự dọn; có pane isPlaced: đúng 1 lượt đầu, thêm 1 sau khi qua 60 giây kể từ lúc lượt trước xong
// 'one scan runs at a time, and a change during it asks for another'
//   holdList; scan đang chạy; pinFolder → chưa có '--list' thứ hai; thả ra → đúng một lượt nữa,
//   store 'folders' là kết quả của lượt sau
// 'a scan left behind by a closed session is taken over': store 'folders-scan' = { startedAt: now - 6 phút,
//   finishedAt: 0, isAgain: false } → quét được; now - 4 phút → chưa quét
// 'a reload does not leave the pane at work': folderView.work 'scan' trước session.start → '' sau đó
// 'a failed scan keeps the last list and tells why': listed = '' → folders như cũ, folderView.error khác ''
//   lượt sau thành công → error ''
// 'sizes are read one folder a time, again after an hour': mỗi lệnh '--sizes' có đúng 1 đường dẫn
```

  Test "finished job folders are cleared each half hour" giữ nguyên assertion về `cleans` và toast.

- [ ] **Step 5: Viết `folders-run.ts`.** Mọi lệnh đi qua một hàm `runScript($, args: string[]): Promise<string>`, argv là `['/bin/sh', '-c', SH, script, ...args]` với

```ts
export const SH =
  'PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin" exec node "$0" "$@"'
```

  Tranh quyền quét dùng khoá store `folders-scan`, giá trị `{ startedAt, finishedAt, isAgain }`, ghi bằng `ifVersion`:
  - Đang chạy là `startedAt > finishedAt` và chưa quá `CLEAN_LIMIT_MS`. Khi đó lượt thường bỏ qua; lượt `isForced` ghi `isAgain: true` rồi thôi.
  - Lượt thường chỉ chạy khi `now - finishedAt >= 60_000`.
  - Xong lượt: ghi `folders` vào store, rồi ghi `finishedAt`. Nếu `isAgain` đang là true thì xoá cờ và quét tiếp trước khi nhả quyền. Lỗi cũng phải nhả quyền.

  `tickFolders` chép `folders` và `folder-sizes` từ store sang state (so trước khi ghi như `show`), rồi quét và đo dung lượng nếu pane `na-folders` có `isPlaced`. Đo tuần tự, mỗi phiên một vòng đo, bỏ mục của thư mục không còn trong danh sách.

  `cleanIfDue`, `cleanNow`, `removeFolder`, `pinFolder` kết thúc bằng `scanFolders($, { isForced: true })`. `cleanNow` ghi `cleaned-at` là giờ hiện tại rồi dọn không điều kiện; `busy` thì toast `NA: đang dọn, thử lại sau.`; không xoá được gì thì toast `NA: chưa có thư mục nào sẵn sàng dọn.` `removeFolder` toast `NA: đã xoá <tên>.`, thêm ` Phần chưa gộp ở <backup>.` và ` Tệp ngoài git ở <saved>.` khi có; bị từ chối thì `folderView.error` là `Chưa xoá <tên>: <reasonText>.`

- [ ] **Step 6: Nối `register.tsx`.** `session.start` gọi `resetFolders`; `POLL_MS` gọi thêm `tickFolders`; `CLEAN_CHECK_MS` gọi `cleanIfDue`. Xoá `clean` và các hằng đã chuyển khỏi `register.tsx`.

- [ ] **Step 7: Chạy** `$CC plugin test .` và `$CC plugin validate .`. Expected: PASS hết; validate không báo khoá state nào ngoài contract. Nếu engine không nhận atom khai báo ở tệp được import, chuyển ba atom sang `register.tsx` và truyền vào.

- [ ] **Step 8: Commit** `Keep the list of NA folders in the mod`.

### Task 4: Pane và dòng tóm tắt

**Files:** Create `hooks/folders-pane.tsx`; Modify `hooks/register.tsx` (`command.run` khoảng dòng 449, pane NA dòng 680), `hooks/register.test.tsx`

**Interfaces — Consumes:** mọi thứ Task 3 xuất ra; `COLORS`, `GLYPHS`, `iconSvg`, `ROW_PX` của `look.ts`. **Produces:**

```ts
export const openFolders: ($) => Promise<void>      // ui.open id 'na-folders', title 'Thư mục NA', rồi scanFolders nếu cũ hơn 1 phút
export const drawFolders: ($, e) => Promise<Tree>   // cho ui.render { component: 'Pane', requestId: 'na-folders' }
```

Khoá của phần tử, để test tìm: `folders-open` (dòng ở pane NA), `folders-scan`, `folders-clean`, `folders-error`, `group-<main>`, và với mỗi thư mục `folder-<path>`, `open-<path>`, `pin-<path>`, `remove-<path>`, `remove-yes-<path>`, `remove-no-<path>`.

- [ ] **Step 1: Viết test**, chạy cho cả `desktop` và `terminal` như các test pane sẵn có:

```ts
// 'the NA pane tells how many folders there are and opens their pane'
//   chưa có dữ liệu: nhãn 'Thư mục NA'; có: '2 thư mục, 1 sẵn sàng dọn'; bấm → ui.open với id 'na-folders'
//   '/na folders' cũng mở; trả { text: 'Đã mở pane Thư mục NA.' }; câu hướng dẫn cú pháp có 'folders'
// 'a folder shows its runs, reason, size and age': dòng có tên thư mục, 'ocr-n16', 'Chưa gộp, chờ 24 giờ', '≈ 1,2 GB', '3 giờ trước'
// 'other projects stay folded until pressed': có 'group-/other' kèm số thư mục, không có 'folder-/other/x'; bấm → có
// 'a locked folder has no way to be removed': có 'open-' và 'pin-', không có 'remove-'
// 'removing asks first, one folder at a time'
//   bấm remove-A → có 'Xoá A? Phần chưa gộp được lưu trước.', chưa có lệnh '--remove'
//   bấm remove-B → A hết hỏi; bấm remove-no-B → không còn hỏi, vẫn chưa có lệnh nào
//   bấm remove-A, remove-yes-A → calls có ['--remove', pathA, '--branch', branchA]
// 'a refused removal tells the new reason and reads again': answer = kept 'running-run'
//   folders-error chứa 'NA đang chạy trong thư mục'; có thêm một '--list'
// 'pins go to the script': bấm pin → ['--pin', path, '--branch', branch]; thư mục isPinned có nhãn 'Bỏ giữ' → ['--unpin', path]
// 'clean now does not wait for the half hour': vừa dọn xong; bấm folders-clean → cleans tăng 1
// 'nothing can be pressed twice while at work': work 'clean' → bấm folders-scan, folders-clean, remove-yes không thêm lệnh nào
```

- [ ] **Step 2: Chạy.** Expected: các test mới FAIL.
- [ ] **Step 3: Viết `folders-pane.tsx` và nối vào `register.tsx`.** Đầu pane: `<tổng số> thư mục · quét <agoText>`, "Quét lại", "Dọn ngay"; khi `work` khác rỗng thì thay hai nút bằng icon `spin` và chữ "Đang quét", "Đang dọn" hoặc "Đang xoá". Mỗi thư mục hai dòng: tên và nút ở mép phải; dưới là chữ mờ gồm run, lý do, dung lượng, lần hoạt động cuối. Dòng ở pane NA nằm cuối cây. Các thao tác chạy qua `start` để nút không chờ.
- [ ] **Step 4: Chạy** `$CC plugin test .`. Expected: PASS hết.
- [ ] **Step 5: Commit** `Show NA folders in a pane of their own`.

### Task 5: Tài liệu, phiên bản, kiểm trên máy thật

**Files:** Modify `README.md` (mục "Tự dọn thư mục job" và bảng lệnh `/na`), `.claude-plugin/plugin.json`

- [ ] **Step 1: README.** Thêm mục "Pane Thư mục NA": cách mở, ba nút, khi nào "Xoá" bị khoá, nơi lưu phần chưa gộp, `~/.alf/aaa/na-pins.json`. Phiên bản `0.6.0`.
- [ ] **Step 2: Chạy toàn bộ:** test script, test mod, `$CC plugin validate .`, và `tsc -p .` nếu thư mục kiểu đã có. Expected: 0 fail.
- [ ] **Step 3: So trên máy thật.** Chạy `--list` rồi `--dry-run`. Expected: tập đường dẫn như nhau; mỗi thư mục có cùng lý do, trừ cái vừa đổi trạng thái giữa hai lượt. Ghi các chỗ lệch.
- [ ] **Step 4: Commit** `Release 0.6.0: a pane for NA folders`.
- [ ] **Step 5: Review cả nhánh, gộp vào `main` trên máy**, rồi mở pane thật trong app để xem danh sách, nhóm và bước hỏi lại (bấm "Thôi", không xoá). Hỏi người dùng trước khi push.
