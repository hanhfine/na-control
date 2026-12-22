import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { Folder, Folders, FolderSizes, FolderView } from '../types'
import { parseFolders, reasonText } from './folders'

// Declarations throughout: past an import the engine follows `$` only into one.
type Dollar = EngineInterface

export const FOLDERS_PANE = 'na-folders'

// How often finished job folders are cleared, all sessions together.
const CLEAN_MS = 30 * 60_000
const LIMIT_MS = 5 * 60_000
const SCAN_MS = 60_000
const SIZE_MS = 60 * 60_000
const SCAN_FAILED = 'Chưa đọc được danh sách: '

const NO_FOLDERS: Folders = { scannedAt: 0, folders: [] }
const NO_VIEW: FolderView = { work: '', error: '', asking: '', open: {} }

export const folders = atom({ plugin: 'na-control', key: 'folders' } as const, NO_FOLDERS, {
  shape: 'folders-1',
})
export const folderSizes = atom({ plugin: 'na-control', key: 'folderSizes' } as const, {}, {
  shape: 'folder-sizes-1',
})
export const folderView = atom({ plugin: 'na-control', key: 'folderView' } as const, NO_VIEW, {
  shape: 'folder-view-1',
})

// An app opened from the Dock may have a PATH without node or lsof.
const SH =
  'PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin" exec node "$0" "$@"'

async function runScript($: Dollar, args: string[]): Promise<string> {
  const { exitCode, stdout, stderr } = await $.process.run(
    ['/bin/sh', '-c', SH, `${$.plugin.root}/scripts/clean.mjs`, ...args],
    { timeoutMs: LIMIT_MS },
  )
  if (exitCode !== 0) throw new Error(stderr.trim().slice(0, 200) || `mã ${exitCode}`)
  return stdout
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** What the panes draw: the engine lets an atom be read only in the file that makes it. */
export async function readFolders($: Dollar) {
  return {
    list: await read($, folders),
    sizes: await read($, folderSizes),
    view: await read($, folderView),
  }
}

export async function setView($: Dollar, change: Partial<FolderView>) {
  await update($, folderView, value => ({ ...value, ...change }))
}

// Compared first: a write redraws the pane.
async function showFolders($: Dollar, value: Folders) {
  if (JSON.stringify(await read($, folders)) !== JSON.stringify(value)) await update($, folders, () => value)
}

async function showSizes($: Dollar, value: FolderSizes) {
  if (JSON.stringify(await read($, folderSizes)) !== JSON.stringify(value))
    await update($, folderSizes, () => value)
}

/** What the sessions share, into this one's pane. */
async function mirror($: Dollar) {
  await showFolders($, ((await $.store.get('folders')) as Folders | undefined) ?? NO_FOLDERS)
  await showSizes($, ((await $.store.get('folder-sizes')) as FolderSizes | undefined) ?? {})
}

/** At `session.start`: work under way before a reload has nobody to end it. */
export async function resetFolders($: Dollar) {
  await update($, folderView, () => NO_VIEW)
  await mirror($)
}

/** One scan for all sessions; `startedAt` also tells whose it is. */
type Scan = { startedAt: number; finishedAt: number; isAgain: boolean }

/** Changes the shared scan; `change` answering undefined leaves it. */
async function mutateScan($: Dollar, change: (scan: Scan) => Scan | undefined) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const held = await $.store.get('folders-scan', { isVersioned: true })
    const next = change((held.value as Scan | undefined) ?? { startedAt: 0, finishedAt: 0, isAgain: false })
    if (next === undefined) return undefined
    const { isSet } = await $.store.set('folders-scan', next, { ifVersion: held.version })
    if (isSet) return next
  }
  return undefined
}

/** The start of the scan this call may run; undefined: another runs, or the last is fresh. */
async function claimScan($: Dollar, isForced: boolean): Promise<number | undefined> {
  const now = await $.clock.now()
  let mine: number | undefined
  await mutateScan($, scan => {
    mine = undefined
    if (scan.startedAt > scan.finishedAt && now - scan.startedAt < LIMIT_MS)
      return isForced && !scan.isAgain ? { ...scan, isAgain: true } : undefined
    if (!isForced && scan.finishedAt > 0 && now - scan.finishedAt < SCAN_MS) return undefined
    mine = Math.max(now, scan.finishedAt + 1)
    return { ...scan, startedAt: mine, isAgain: false }
  })
  return mine
}

/** Ends a scan; the start of the next one when a change asked for it meanwhile. */
async function endScan($: Dollar, mine: number): Promise<number | undefined> {
  const now = Math.max(await $.clock.now(), mine)
  const next = await mutateScan($, scan => {
    if (scan.startedAt !== mine) return undefined
    return scan.isAgain
      ? { ...scan, startedAt: Math.max(now, mine + 1), isAgain: false }
      : { ...scan, finishedAt: now }
  })
  return next !== undefined && next.startedAt !== mine ? next.startedAt : undefined
}

/** Reads the folders anew. A forced one that finds a scan under way has it run once more. Answers whether it read. */
export async function scanFolders($: Dollar, { isForced = false }: { isForced?: boolean } = {}): Promise<boolean> {
  let mine = await claimScan($, isForced)
  if (mine === undefined) return false

  await update($, folderView, value => (value.work === '' ? { ...value, work: 'scan' as const } : value))
  let error = ''
  while (mine !== undefined) {
    error = ''
    try {
      const value = parseFolders(await runScript($, ['--list']))
      const scan = (await $.store.get('folders-scan')) as Scan
      // Its list is old if it took longer than its limit and was taken over, or if
      // a folder changed meanwhile: the scan that follows tells then.
      if (scan.startedAt === mine && !scan.isAgain) await $.store.set('folders', value)
    } catch (thrown) {
      error = SCAN_FAILED + messageOf(thrown)
    }
    mine = await endScan($, mine)
  }
  await mirror($)
  await update($, folderView, value => ({
    ...value,
    work: value.work === 'scan' ? '' : value.work,
    // What a removal said stays until the person acts again.
    error: error !== '' ? error : value.error.startsWith(SCAN_FAILED) ? '' : value.error,
  }))
  return true
}

/** The scan a person asks for: when another is under way, this pane shows no work, so say it. */
export async function rescan($: Dollar) {
  if (await scanFolders($, { isForced: true })) return
  if ((await read($, folderView)).work === '')
    $.ui.toast('NA: đang có lượt quét khác, danh sách sẽ được cập nhật sau đó.')
}

/** Takes removed folders off the shared list: the next scan may be minutes away. */
async function dropFolders($: Dollar, removed: readonly Removed[]) {
  const gone = new Set(removed.map(one => one.path))
  for (let attempt = 0; attempt < 10 && gone.size > 0; attempt += 1) {
    const held = await $.store.get('folders', { isVersioned: true })
    const value = held.value as Folders | undefined
    if (value === undefined) return
    const next = { ...value, folders: value.folders.filter(one => !gone.has(one.path)) }
    if ((await $.store.set('folders', next, { ifVersion: held.version })).isSet) return showFolders($, next)
  }
}

let isMeasuring = false

/** Reads the sizes one folder at a time: on a large one it takes a while. */
async function measure($: Dollar) {
  if (isMeasuring) return
  isMeasuring = true
  try {
    for (const { path } of (await read($, folders)).folders) {
      const held = ((await $.store.get('folder-sizes')) as FolderSizes | undefined) ?? {}
      const last = held[path]
      if (last && (await $.clock.now()) - last.at < SIZE_MS) continue
      const kb = await runScript($, ['--sizes', path]).then(
        stdout => (JSON.parse(stdout) as { sizes: Record<string, number | null> }).sizes[path] ?? null,
        () => null,
      )
      await saveSizes($, { [path]: { kb, at: await $.clock.now() } })
    }
    await saveSizes($, {})
  } finally {
    isMeasuring = false
  }
}

/** Adds sizes to the shared ones and drops those of folders that left. */
async function saveSizes($: Dollar, added: FolderSizes) {
  const listed = new Set((await read($, folders)).folders.map(one => one.path))
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const held = await $.store.get('folder-sizes', { isVersioned: true })
    const before = (held.value as FolderSizes | undefined) ?? {}
    const next = Object.fromEntries(Object.entries({ ...before, ...added }).filter(([path]) => listed.has(path)))
    const isSame = JSON.stringify(next) === JSON.stringify(before)
    if (isSame || (await $.store.set('folder-sizes', next, { ifVersion: held.version })).isSet)
      return showSizes($, next)
  }
}

/** Runs with the board's poll; only a pane on screen costs a scan. */
export async function tickFolders($: Dollar) {
  await mirror($)
  const panes = await $.ui.panes()
  if (!panes.some(pane => pane.id === FOLDERS_PANE && pane.isPlaced)) return
  await scanFolders($)
  await measure($)
}

type Removed = { path: string; backup: string | null; saved: string | null }

const cleanedText = (removed: readonly Removed[]) => {
  const backed = removed.filter(one => one.backup !== null).length
  const saved = removed.filter(one => one.saved !== null).length
  return (
    `NA: đã dọn ${removed.length} thư mục job xong` +
    (backed > 0 ? `, ${backed} thư mục chưa gộp đã lưu ở refs/na-cleaned` : '') +
    (saved > 0 ? `, tệp ngoài git của ${saved} thư mục đã chép vào ~/.alf/aaa/na-cleaned` : '') +
    '.'
  )
}

async function clean($: Dollar) {
  const done = JSON.parse(await runScript($, [])) as { removed: Removed[]; busy?: true }
  await dropFolders($, done.removed)
  return done
}

/** Clears the worktrees NA runs left behind; the script decides which. */
export async function cleanIfDue($: Dollar) {
  const now = await $.clock.now()
  const held = await $.store.get('cleaned-at', { isVersioned: true })
  if (typeof held.value === 'number' && now - held.value < CLEAN_MS) return
  // The session that sets the time is the one that cleans.
  const { isSet } = await $.store.set('cleaned-at', now, { ifVersion: held.version })
  if (!isSet) return
  try {
    const { removed } = await clean($)
    if (removed.length > 0) $.ui.toast(cleanedText(removed))
  } catch (error) {
    $.ui.toast(`NA: chưa dọn được thư mục job: ${messageOf(error)}`)
  }
  await scanFolders($, { isForced: true })
}

/** One change of the person's at a time, then the list anew; `act` answers what went wrong. */
async function change($: Dollar, work: 'clean' | 'remove', act: () => Promise<string>) {
  let isMine = false
  await update($, folderView, value => {
    isMine = value.work === '' || value.work === 'scan'
    return isMine ? { ...value, work, error: '', asking: '' } : value
  })
  if (!isMine) return
  const error = await act()
  await setView($, { work: '', error })
  await scanFolders($, { isForced: true })
}

export async function cleanNow($: Dollar) {
  await change($, 'clean', async () => {
    try {
      await $.store.set('cleaned-at', await $.clock.now())
      const { removed, busy } = await clean($)
      $.ui.toast(
        busy ? 'NA: đang dọn, thử lại sau.'
        : removed.length === 0 ? 'NA: chưa có thư mục nào sẵn sàng dọn.'
        : cleanedText(removed),
      )
      return ''
    } catch (error) {
      return `Chưa dọn được: ${messageOf(error)}`
    }
  })
}

/** The branch goes along, so that the script refuses a path that now holds another one. */
export async function removeFolder($: Dollar, { path, branch }: Folder) {
  await change($, 'remove', async () => {
    const refused = `Chưa xoá ${nameOf(path)}: `
    try {
      const { removed, kept, busy } = JSON.parse(await runScript($, ['--remove', path, '--branch', branch])) as {
        removed: Removed[]
        kept: { path: string; reason: string }[]
        busy?: true
      }
      if (busy) return `${refused}đang dọn, thử lại sau.`
      await dropFolders($, removed)
      const [one] = removed
      if (!one) return `${refused}${reasonText(kept[0]?.reason ?? 'not-found')}.`
      $.ui.toast(
        `NA: đã xoá ${nameOf(path)}.` +
          (one.backup !== null ? ` Phần chưa gộp ở ${one.backup}.` : '') +
          (one.saved !== null ? ` Tệp ngoài git ở ${one.saved}.` : ''),
      )
      return ''
    } catch (error) {
      return refused + messageOf(error)
    }
  })
}

export async function pinFolder($: Dollar, { path, branch }: Folder, isPinned: boolean) {
  try {
    await runScript($, isPinned ? ['--pin', path, '--branch', branch] : ['--unpin', path])
    await setView($, { error: '' })
  } catch (error) {
    await setView($, { error: `Chưa ${isPinned ? 'giữ' : 'bỏ giữ'} được ${nameOf(path)}: ${messageOf(error)}` })
  }
  await rescan($)
}

export async function revealFolder($: Dollar, { path }: Folder) {
  const { exitCode, stderr } = await $.process.run(['open', path])
  await setView($, { error: exitCode === 0 ? '' : `Chưa mở được ${nameOf(path)}: ${stderr.trim().slice(0, 200)}` })
}
