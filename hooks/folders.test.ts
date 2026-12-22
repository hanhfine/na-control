import { expect, test } from 'claude-code/testing'

import type { Folder } from '../types'
import { agoText, groupsOf, isOfProject, jobsText, parseFolders, reasonText, sizeText, statusText, summaryOf } from './folders'

const folder = (path: string, rest: Partial<Folder> = {}): Folder => ({
  path, branch: 'b', main: '/w/app', kind: 'run', jobs: [], reason: null, lock: null, isPinned: false, lastActivity: 0, ...rest,
})

test('each reason has its words, and an unknown one stays as it is', () => {
  const words: [string | null, string][] = [
    [null, 'Sẵn sàng dọn'],
    ['pinned', 'Bạn đã giữ lại'],
    ['running-run', 'NA đang chạy trong thư mục'],
    ['process-cwd', 'Có chương trình đang dùng thư mục'],
    ['process-args', 'Có chương trình đang dùng thư mục'],
    ['child-worktree', 'Còn thư mục con chưa dọn'],
    ['locked-or-prunable', 'Git đang khoá thư mục'],
    ['in-progress:MERGE_HEAD', 'Đang merge hoặc rebase dở'],
    ['nested-repo', 'Có repo khác nằm bên trong'],
    ['large-ignored-files', 'Tệp ngoài git quá 200 MB, không lưu lại được'],
    ['unmerged-parent', 'Thư mục cha chưa gộp'],
    ['recent-activity', 'Vừa có hoạt động, chờ 30 phút'],
    ['unmerged-recent', 'Chưa gộp, chờ 24 giờ'],
    ['not-started', 'Chưa có commit nào'],
    ['job-open', 'Nút chưa đạt trên bảng task'],
    ['blocked-job', 'Nút đang chờ bạn quyết'],
    ['no-board-recent', 'Không có trên bảng task, chờ 24 giờ'],
    ['backup-failed', 'Không lưu được phần chưa gộp'],
    ['changed-meanwhile', 'Thư mục vừa thay đổi'],
    ['not-found', 'Thư mục không còn hoặc đã đổi nhánh'],
    ['git-error: x', 'Git báo lỗi'],
    ['lạ', 'lạ'],
    ['constructor', 'constructor'],
  ]
  for (const [reason, text] of words) expect(reasonText(reason)).toBe(text)
})

test('the summary counts the folders and the ready ones', () => {
  expect(summaryOf({ scannedAt: 0, folders: [] })).toBe('Thư mục NA')
  expect(summaryOf({ scannedAt: 5, folders: [] })).toBe('Không có thư mục nào')
  expect(summaryOf({ scannedAt: 5, folders: [folder('/a'), folder('/b', { reason: 'job-open' })] })).toBe('2 thư mục, 1 sẵn sàng dọn')
})

test('sizes, times and run names are short', () => {
  expect([undefined, null, 512, 1258291].map(sizeText)).toEqual(['…', '?', '≈ 1 MB', '≈ 1,2 GB'])
  const now = 1e12
  const MINUTE = 60_000
  expect([0.5, 5, 180, 3000].map(minutes => agoText(now - minutes * MINUTE, now))).toEqual(['vừa xong', '5 phút trước', '3 giờ trước', '2 ngày trước'])
  expect(jobsText([])).toBe('')
  expect(jobsText(['a-n1', 'a-n2'])).toBe('a-n1, a-n2')
  expect(jobsText(['a-n1', 'a-n2', 'a-n3', 'a-n4'])).toBe('a-n1, a-n2 và 2 run khác')
})

test('a folder is of the project the session is in, above or below', () => {
  const one = folder('/x/ag-1')
  expect(['/w', '/w/app', '/w/app/src', '/x/ag-1', '/x/ag-1/src', '/'].map(root => isOfProject(one, root))).toEqual([true, true, true, true, true, true])
  expect(['/w/ap', '/w/app2', '/x'].map(root => isOfProject(one, root))).toEqual([false, false, false])
})

test('the project comes first, then the others by name; what can go stands on top', () => {
  const folders = [
    folder('/locked', { reason: 'running-run', lock: 'running-run' }),
    folder('/pinned', { reason: 'pinned', lock: 'pinned', isPinned: true }),
    folder('/waiting', { reason: 'job-open' }),
    folder('/ready-new', { lastActivity: 9 }),
    folder('/ready-old', { lastActivity: 1, main: '/w/lib' }),
    folder('/z', { main: '/other/z' }),
    folder('/b', { main: '/other/b' }),
  ]
  expect(groupsOf(folders, '/w').map(group => [group.main, group.isOwn, group.folders.map(one => one.path)])).toEqual([
    ['/w', true, ['/ready-old', '/ready-new', '/waiting', '/pinned', '/locked']],
    ['/other/b', false, ['/b']],
    ['/other/z', false, ['/z']],
  ])
  expect(groupsOf([folder('/z', { main: '/other/z' })], '/w').map(group => group.isOwn)).toEqual([false])
  expect(groupsOf([], '/w')).toEqual([])
})

test('a result of another shape is an error, not half a list', () => {
  const good = { scannedAt: 5, folders: [folder('/a')] }
  expect(parseFolders(JSON.stringify(good))).toEqual(good)
  const { path: _, ...noPath } = folder('/a')
  for (const bad of ['', 'x', 'null', '{}', '{"scannedAt":5}', JSON.stringify({ scannedAt: 5, folders: [folder('/a'), noPath] }), JSON.stringify({ scannedAt: 5, folders: [null] }), JSON.stringify({ scannedAt: 5, folders: [{ ...folder('/a'), jobs: 'a' }] })])
    expect(() => parseFolders(bad)).toThrow()
})

test('a row tells its lock first, then what it waits for', () => {
  expect(statusText({ reason: null, lock: null })).toBe('Sẵn sàng dọn')
  expect(statusText({ reason: 'job-open', lock: null })).toBe('Nút chưa đạt trên bảng task')
  expect(statusText({ reason: 'pinned', lock: 'pinned' })).toBe(reasonText('pinned'))
  expect(statusText({ reason: 'recent-activity', lock: 'nested-repo' })).toBe(
    'Có repo khác nằm bên trong · Vừa có hoạt động, chờ 30 phút',
  )
})
