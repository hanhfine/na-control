import { read } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import type { Folder } from '../types'
import {
  cleanIfDue, cleanNow, folders, folderSizes, folderView, pinFolder, removeFolder, rescan, resetFolders, revealFolder, scanFolders,
  tickFolders,
} from './folders-run'

const MINUTE = 60_000
const FOLDER: Folder = {
  path: '/x/ag-1', branch: 'ext/ag-1', main: '/project', kind: 'run', jobs: ['ocr-n2'],
  reason: 'job-open', lock: null, isPinned: false, lastActivity: 0,
}
const listOf = (...paths: string[]) =>
  JSON.stringify({ scannedAt: 1, folders: paths.map(path => ({ ...FOLDER, path })) })
const KEPT = { exitCode: 0, stdout: '{"removed":[],"kept":[]}', stderr: '' }

/** The engine as far as the folders reach it: the kit gives a test no `$.state` of the mod's. */
const setUp = () => {
  const values = () => {
    const held = new Map<string, { value: unknown; version: number }>()
    return {
      held,
      get: (key: string) => held.get(key) ?? { value: undefined, version: 0 },
      set: (key: string, value: unknown, ifVersion?: number) => {
        const { version } = held.get(key) ?? { version: 0 }
        if (ifVersion !== undefined && ifVersion !== version) return { isSet: false, version }
        held.set(key, { value, version: version + 1 })
        return { isSet: true, version: version + 1 }
      },
    }
  }
  const state = values()
  const store = values()
  const world = {
    now: 1e12, store, toasts: [] as string[], calls: [] as string[][], argv: [] as string[][],
    panes: [] as { id: string; isPlaced: boolean }[],
    listed: listOf(), answer: KEPT.stdout, cleaned: KEPT.stdout, held: '', hold: undefined as Promise<void> | undefined,
  }
  const $: any = {
    plugin: { root: '/mod' },
    clock: { now: async () => world.now },
    ui: { toast: (text: string) => void world.toasts.push(text), panes: async () => world.panes },
    state: {
      get: async (ref: any) => state.get(ref.key),
      set: async (ref: any, value: unknown, options?: any) => state.set(ref.key, value, options?.ifVersion),
    },
    store: {
      get: async (key: string, options?: any) => (options?.isVersioned ? store.get(key) : store.get(key).value),
      set: async (key: string, value: unknown, options?: any) => store.set(key, value, options?.ifVersion),
    },
    process: {
      run: async (argv: string[]) => {
        world.argv.push(argv)
        if (argv[0] !== '/bin/sh') return KEPT
        const [command = 'clean', ...rest] = argv.slice(4)
        world.calls.push([command, ...rest])
        if (command === world.held) await world.hold
        const stdout =
          command === 'clean' ? world.cleaned
          : command === '--list' ? world.listed
          : command === '--remove' ? world.answer
          : command === '--sizes' ? JSON.stringify({ sizes: Object.fromEntries(rest.map(one => [one, 2048])) })
          : '{}'
        return stdout === '' ? { exitCode: 1, stdout, stderr: 'bad record' } : { exitCode: 0, stdout, stderr: '' }
      },
    },
  }
  const count = (command: string) => world.calls.filter(one => one[0] === command).length
  const hold = (command = '--list') => {
    let release = () => {}
    world.held = command
    world.hold = new Promise<void>(resolve => (release = resolve))
    return () => {
      world.hold = undefined
      release()
    }
  }
  return { $, world, count, hold }
}

/** Lets work under way go as far as it can. */
const settle = async () => {
  for (let i = 0; i < 100; i += 1) await Promise.resolve()
}

test('one scan runs at a time, and a change during it asks for another', async () => {
  const { $, world, count, hold } = setUp()
  const release = hold()
  world.listed = listOf('/x/ag-1', '/x/ag-2')
  const scan = scanFolders($)
  await settle()
  expect((await read($, folderView)).work).toBe('scan')
  await scanFolders($)
  await pinFolder($, FOLDER, true)
  await pinFolder($, FOLDER, false)
  expect(world.calls).toEqual([['--list'], ['--pin', '/x/ag-1', '--branch', 'ext/ag-1'], ['--unpin', '/x/ag-1']])
  release()
  await settle()
  world.listed = listOf('/x/ag-1')
  await scan
  expect(count('--list')).toBe(2)
  expect((await read($, folderView)).work).toBe('')
  // Free again: a forced scan runs, a plain one waits its minute.
  await scanFolders($)
  expect(count('--list')).toBe(2)
  await scanFolders($, { isForced: true })
  expect(count('--list')).toBe(3)
  expect((await read($, folders)).folders.length).toBe(1)
  expect((await $.store.get('folders')).folders.length).toBe(1)
  // The clock of the fake stands still while scans run, so their times are some ms ahead of it.
  world.now += MINUTE + 10
  await scanFolders($)
  expect(count('--list')).toBe(4)
})

test('a scan left behind by a closed session is taken over', async () => {
  const { $, world, count } = setUp()
  const left = (minutes: number) =>
    $.store.set('folders-scan', { startedAt: world.now - minutes * MINUTE, finishedAt: 0, isAgain: false })
  await left(4)
  await scanFolders($)
  expect(count('--list')).toBe(0)
  await left(6)
  await scanFolders($)
  expect(count('--list')).toBe(1)
})

test('a scan taken over does not free the one that took it', async () => {
  const { $, world, count, hold } = setUp()
  const release = hold()
  const late = scanFolders($)
  await settle()
  world.now += 6 * MINUTE
  const releaseNext = hold()
  const next = scanFolders($)
  await settle()
  expect(count('--list')).toBe(2)
  release()
  await late
  world.now += 2 * MINUTE
  await scanFolders($)
  expect(count('--list')).toBe(2)
  releaseNext()
  await next
})

test('a reload does not leave the pane at work, and keeps the list', async () => {
  const { $, world, hold } = setUp()
  world.listed = listOf('/x/ag-1')
  await scanFolders($)
  world.now += MINUTE
  const release = hold()
  const scan = scanFolders($)
  await settle()
  expect((await read($, folderView)).work).toBe('scan')
  await resetFolders($)
  expect(await read($, folderView)).toEqual({ work: '', error: '', asking: '', open: {} })
  expect((await read($, folders)).folders.length).toBe(1)
  release()
  await scan
})

test('a failed scan keeps the last list and tells why', async () => {
  const { $, world } = setUp()
  world.listed = listOf('/x/ag-1')
  await scanFolders($)
  for (const [bad, why] of [['', 'bad record'], ['{"scannedAt":2,"folders":[{}]}', 'không đúng dạng']] as const) {
    world.listed = bad
    await scanFolders($, { isForced: true })
    expect((await read($, folders)).folders.map(one => one.path)).toEqual(['/x/ag-1'])
    expect((await read($, folderView)).error).toContain(why)
    expect((await read($, folderView)).work).toBe('')
  }
  world.listed = listOf()
  await scanFolders($, { isForced: true })
  expect((await read($, folderView)).error).toBe('')
  expect((await read($, folders)).folders).toEqual([])
})

test('sizes are read again after an hour', async () => {
  const { $, world, count } = setUp()
  world.listed = listOf('/x/ag-1')
  world.panes = [{ id: 'na-folders', isPlaced: true }]
  await tickFolders($)
  world.now += 59 * MINUTE
  await tickFolders($)
  expect(count('--sizes')).toBe(1)
  world.now += 2 * MINUTE
  await tickFolders($)
  expect(count('--sizes')).toBe(2)
})

test('sizes of folders that left are dropped', async () => {
  const { $, world } = setUp()
  world.panes = [{ id: 'na-folders', isPlaced: true }]
  world.listed = listOf('/x/ag-1', '/x/ag-2')
  await tickFolders($)
  expect(await read($, folderSizes)).toEqual({ '/x/ag-1': { kb: 2048, at: world.now }, '/x/ag-2': { kb: 2048, at: world.now } })
  world.listed = listOf('/x/ag-2')
  world.now += MINUTE
  await tickFolders($)
  expect(Object.keys(await read($, folderSizes))).toEqual(['/x/ag-2'])
  expect(Object.keys(await $.store.get('folder-sizes'))).toEqual(['/x/ag-2'])
  expect(world.calls.filter(one => one[0] === '--sizes').length).toBe(2)
})

test('a session sees what another one scanned, its own pane closed', async () => {
  const { $, world, count } = setUp()
  await $.store.set('folders', { scannedAt: 7, folders: [FOLDER] })
  await $.store.set('folder-sizes', { '/x/ag-1': { kb: 5, at: 1 } })
  await tickFolders($)
  expect((await read($, folders)).scannedAt).toBe(7)
  expect(await read($, folderSizes)).toEqual({ '/x/ag-1': { kb: 5, at: 1 } })
  expect([count('--list'), count('--sizes')]).toEqual([0, 0])
  expect(world.toasts).toEqual([])
})

test('a scan older than a removal does not bring the folder back', async () => {
  const { $, world, hold } = setUp()
  world.listed = listOf('/x/ag-1', '/x/ag-2')
  await scanFolders($)
  const paths = async () => [
    (await read($, folders)).folders.map(one => one.path),
    (await $.store.get('folders')).folders.map((one: Folder) => one.path),
  ]
  const release = hold()
  const scan = scanFolders($, { isForced: true })
  await settle()
  world.answer = '{"removed":[{"path":"/x/ag-1","backup":null,"saved":null}],"kept":[]}'
  await removeFolder($, FOLDER)
  // Gone at once, the scan still under way.
  expect(await paths()).toEqual([['/x/ag-2'], ['/x/ag-2']])
  release()
  const releaseNext = hold()
  await settle()
  expect(await paths()).toEqual([['/x/ag-2'], ['/x/ag-2']])
  world.listed = listOf('/x/ag-2')
  releaseNext()
  await scan
  expect(await paths()).toEqual([['/x/ag-2'], ['/x/ag-2']])
})

test('a cleaning takes its folders off the list at once', async () => {
  const { $, world, hold } = setUp()
  world.listed = listOf('/x/ag-1', '/x/ag-2')
  await scanFolders($)
  world.cleaned = '{"removed":[{"path":"/x/ag-2","backup":null,"saved":null}],"kept":[]}'
  const release = hold()
  const cleaning = cleanNow($)
  await settle()
  expect((await read($, folders)).folders.map(one => one.path)).toEqual(['/x/ag-1'])
  release()
  await cleaning
})

test('a scan that must wait for another session says so', async () => {
  const { $, world, count } = setUp()
  await $.store.set('folders-scan', { startedAt: world.now - MINUTE, finishedAt: 0, isAgain: false })
  await rescan($)
  expect(count('--list')).toBe(0)
  expect(world.toasts).toEqual(['NA: đang có lượt quét khác, danh sách sẽ được cập nhật sau đó.'])
  world.now += 5 * MINUTE
  await rescan($)
  expect(count('--list')).toBe(1)
  expect(world.toasts.length).toBe(1)
})

test('a removal tells where the work went, or why it was refused', async () => {
  const { $, world, count } = setUp()
  world.answer = '{"removed":[{"path":"/x/ag-1","backup":"refs/na-cleaned/a","saved":"/s"}],"kept":[]}'
  await removeFolder($, FOLDER)
  expect(world.calls).toEqual([['--remove', '/x/ag-1', '--branch', 'ext/ag-1'], ['--list']])
  expect(world.toasts).toEqual(['NA: đã xoá ag-1. Phần chưa gộp ở refs/na-cleaned/a. Tệp ngoài git ở /s.'])
  expect((await read($, folderView)).error).toBe('')
  for (const [answer, error] of [
    ['{"removed":[],"kept":[{"path":"/x/ag-1","reason":"running-run"}]}', 'Chưa xoá ag-1: NA đang chạy trong thư mục.'],
    ['{"removed":[],"kept":[],"busy":true}', 'Chưa xoá ag-1: đang dọn, thử lại sau.'],
    ['', 'Chưa xoá ag-1: bad record'],
  ] as const) {
    world.answer = answer
    await removeFolder($, FOLDER)
    // Told after the scan that follows, too.
    expect(await read($, folderView)).toEqual({ work: '', error, asking: '', open: {} })
  }
  expect(count('--list')).toBe(4)
  expect(world.toasts.length).toBe(1)
})

test('one press at a time: a second one while at work does nothing', async () => {
  const { $, count, hold } = setUp()
  const release = hold('--remove')
  const first = removeFolder($, FOLDER)
  await settle()
  await removeFolder($, FOLDER)
  await cleanNow($)
  expect([count('--remove'), count('clean')]).toEqual([1, 0])
  release()
  await first
})

test('cleaning now does not wait for the half hour, and starts it again', async () => {
  const { $, world, count } = setUp()
  await cleanIfDue($)
  await cleanIfDue($)
  expect(count('clean')).toBe(1)
  world.now += 10 * MINUTE
  await cleanNow($)
  expect(count('clean')).toBe(2)
  expect(world.toasts).toEqual(['NA: chưa có thư mục nào sẵn sàng dọn.'])
  world.cleaned = '{"removed":[{"path":"/x/ag-1","backup":"r","saved":null}],"kept":[]}'
  await cleanNow($)
  expect(world.toasts.at(-1)).toBe('NA: đã dọn 1 thư mục job xong, 1 thư mục chưa gộp đã lưu ở refs/na-cleaned.')
  world.cleaned = '{"removed":[],"kept":[],"busy":true}'
  await cleanNow($)
  expect(world.toasts.at(-1)).toBe('NA: đang dọn, thử lại sau.')
  world.cleaned = ''
  await cleanNow($)
  expect(await read($, folderView)).toEqual({ work: '', error: 'Chưa dọn được: bad record', asking: '', open: {} })
  expect(count('--list')).toBe(5)
  world.now += 29 * MINUTE
  await cleanIfDue($)
  expect(count('clean')).toBe(5)
  world.now += MINUTE
  world.cleaned = KEPT.stdout
  await cleanIfDue($)
  expect(count('clean')).toBe(6)
  // The regular cleaning says nothing when nothing went.
  expect(world.toasts.length).toBe(3)
})

test('paths reach the script and the opener as they are', async () => {
  const { $, world } = setUp()
  const path = `/x/a b'; $(touch y)`
  await removeFolder($, { ...FOLDER, path })
  await revealFolder($, { ...FOLDER, path })
  expect(world.argv[0]?.slice(3)).toEqual(['/mod/scripts/clean.mjs', '--remove', path, '--branch', 'ext/ag-1'])
  expect(world.argv[0]?.[2]).toContain('"$@"')
  expect(world.argv.at(-1)).toEqual(['open', path])
})
