import type { Folder, Folders } from '../types'

const REASONS = new Map([
  ['pinned', 'Bạn đã giữ lại'],
  ['running-run', 'NA đang chạy trong thư mục'],
  ['process-cwd', 'Có chương trình đang dùng thư mục'],
  ['process-args', 'Có chương trình đang dùng thư mục'],
  ['child-worktree', 'Còn thư mục con chưa dọn'],
  ['locked-or-prunable', 'Git đang khoá thư mục'],
  ['in-progress', 'Đang merge hoặc rebase dở'],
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
  ['git-error', 'Git báo lỗi'],
])

/** Some reasons carry a detail after a colon, such as "git-error: …". */
export const reasonText = (reason: string | null): string =>
  reason === null ? 'Sẵn sàng dọn' : (REASONS.get(reason.split(':')[0] ?? '') ?? reason)

/** What a row says: a lock comes first, as it is why the person cannot remove the folder. */
export const statusText = ({ reason, lock }: Pick<Folder, 'reason' | 'lock'>): string =>
  lock === null ? reasonText(reason) : [...new Set([reasonText(lock), reasonText(reason)])].join(' · ')

const isText = (value: unknown) => typeof value === 'string'
const isTextOrNull = (value: unknown) => value === null || isText(value)

const isFolder = (value: unknown): value is Folder => {
  if (typeof value !== 'object' || value === null) return false
  const one = value as Record<string, unknown>
  return (
    isText(one.path) &&
    isText(one.branch) &&
    isText(one.main) &&
    ['run', 'node', 'parent'].includes(one.kind as string) &&
    Array.isArray(one.jobs) &&
    one.jobs.every(isText) &&
    isTextOrNull(one.reason) &&
    isTextOrNull(one.lock) &&
    typeof one.isPinned === 'boolean' &&
    typeof one.lastActivity === 'number'
  )
}

/** Reads what `--list` printed; throws at any other shape. */
export const parseFolders = (stdout: string): Folders => {
  const value = JSON.parse(stdout) as Partial<Folders> | null
  if (typeof value?.scannedAt !== 'number' || !Array.isArray(value.folders) || !value.folders.every(isFolder))
    throw new Error('danh sách thư mục không đúng dạng')

  return { scannedAt: value.scannedAt, folders: value.folders }
}

const isWithin = (path: string, parent: string) =>
  path === parent || path.startsWith(parent.endsWith('/') ? parent : `${parent}/`)

export const isOfProject = (folder: Folder, root: string): boolean =>
  isWithin(folder.main, root) || isWithin(root, folder.main) || isWithin(root, folder.path)

/** What can go, what waits, what the person keeps, what is locked. */
const rankOf = ({ reason, lock }: Folder) =>
  lock === null ? (reason === null ? 0 : 1) : lock === 'pinned' ? 2 : 3

export type FolderGroup = { main: string; isOwn: boolean; folders: Folder[] }

/** The open project's folders under its root, then each other repository's. */
export const groupsOf = (folders: readonly Folder[], root: string): FolderGroup[] => {
  const groups = new Map<string, FolderGroup>()
  for (const folder of folders) {
    const isOwn = isOfProject(folder, root)
    const key = isOwn ? '' : folder.main
    const group = groups.get(key) ?? { main: isOwn ? root : folder.main, isOwn, folders: [] }
    group.folders.push(folder)
    groups.set(key, group)
  }
  for (const group of groups.values())
    group.folders.sort((a, b) => rankOf(a) - rankOf(b) || a.lastActivity - b.lastActivity)

  return [...groups.values()].sort((a, b) => Number(b.isOwn) - Number(a.isOwn) || a.main.localeCompare(b.main))
}

export const summaryOf = ({ scannedAt, folders }: Folders): string => {
  if (scannedAt === 0) return 'Thư mục NA'
  if (folders.length === 0) return 'Không có thư mục nào'
  return `${folders.length} thư mục, ${folders.filter(one => one.reason === null).length} sẵn sàng dọn`
}

/** `undefined` is not measured yet, `null` could not be. */
export const sizeText = (kb: number | null | undefined): string => {
  if (kb === undefined) return '…'
  if (kb === null) return '?'
  const mb = Math.max(1, Math.round(kb / 1024))
  return mb < 1024 ? `≈ ${mb} MB` : `≈ ${(kb / 1024 / 1024).toFixed(1).replace('.', ',')} GB`
}

export const agoText = (at: number, now: number): string => {
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return 'vừa xong'
  if (minutes < 60) return `${minutes} phút trước`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} giờ trước`
  return `${Math.floor(minutes / 60 / 24)} ngày trước`
}

export const jobsText = (jobs: readonly string[]): string =>
  jobs.slice(0, 2).join(', ') + (jobs.length > 2 ? ` và ${jobs.length - 2} run khác` : '')
