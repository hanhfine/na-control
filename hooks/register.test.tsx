import { expect, mock, test } from 'claude-code/testing'

import type { Board } from '../types'
import { addIdea, EMPTY_BOARD, nextIdea, setIdea, summarizeRuns } from './na'

const PANE = {
  plugin: 'na-control',
  component: 'Pane',
  requestId: 'na',
  surface: 'desktop',
  props: {
    title: 'NA',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'na-control',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 20,
    bodyColumns: 90,
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const type = ($: any, text: string, rest = {}) =>
  $.prompt.submit({ text, wait: false, origin: { kind: 'composer' }, ...rest })

type World = { prompts: string[]; news: string[]; refuse: boolean; hold: boolean; list: string }

/** Stands for the engine and the `aaa` CLI beneath the mod. */
const setUp = async ($: any, on: any) => {
  const world: World = { prompts: [], news: [], refuse: false, hold: false, list: '' }
  const clock = mock.clock(on)
  mock.store(on)
  mock.env(on, { HOME: '/home/me' })
  on('command.register', () => ({ value: { command: 'na' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__na-control__idea_done' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.root', () => ({ value: '/project' }))
  on('session.id', () => ({ value: 'session-1' }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('turn.start', (_: unknown, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))
  on('process.run', () => ({
    value: { exitCode: 0, stdout: world.list, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('process.spawn', async function* () {
    while (world.news.length === 0) await clock.sleep(1000)
    yield { stream: 'stdout', text: world.news.shift() }
    return { value: { code: 0, signal: null } }
  })
  on('prompt.submit', async (_: unknown, e: any) => {
    if (world.refuse) return { drop: 'stopped' }
    world.prompts.push(e.text)
    while (world.hold) await clock.sleep(1000)
    return { text: e.text, context: e.context }
  })
  await $.session.start({ cwd: '/project', surface: 'desktop', isInteractive: true })
  await clock.settle()

  return { world, clock }
}

const runNa = ($: any, args: string) =>
  $.command.run({ command: 'na', args, origin: { kind: 'composer' }, presentation: {} })

const endTurn = ($: any, reason = 'answer') =>
  $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: reason === 'aborted', turnId: 't', reason })

test('normal mode lets a typed message through as it is', async ($, on) => {
  const { world, clock } = await setUp($, on)
  const sent = await type($, 'Xuất Word')
  await clock.settle()
  expect(sent.drop).toBe(undefined)
  expect(world.prompts).toEqual(['Xuất Word'])
})

test('idle mode queues what is typed and hands it over one at a time', async ($, on) => {
  const { world, clock } = await setUp($, on)
  await runNa($, 'idle')
  await $.turn.start({ text: 'việc đang chạy', turnId: 't' })
  expect((await type($, 'Một')).drop).toContain('#1')
  expect((await type($, 'Hai')).drop).toContain('#2')
  await clock.settle()
  expect(world.prompts.length).toBe(0)
  await endTurn($)
  await clock.settle()
  expect(world.prompts.length).toBe(1)
  expect(world.prompts[0]).toContain('Một')
  expect(world.prompts[0]).toContain('priority "idle"')
})

test('idle mode lets commands, attachments, app events and other senders through', async ($, on) => {
  const { world } = await setUp($, on)
  await runNa($, 'idle')
  await type($, '/review', { command: { name: 'review', args: '' } })
  await type($, 'xem ảnh', { attachments: [{ type: 'image' }] })
  await type($, '<ci-monitor-event>x</ci-monitor-event>', { origin: { kind: 'sdk' } })
  await type($, '<system-reminder>x</system-reminder>', { origin: { kind: 'sdk' } })
  await type($, 'xong việc nền', { origin: { kind: 'task-notification' } })
  expect(world.prompts.length).toBe(5)
})

test('idle mode hands over one idea at a time, the next after idea_done', async ($, on) => {
  const { world, clock } = await setUp($, on)
  await runNa($, 'idle')
  await runNa($, 'add Một')
  await runNa($, 'add Hai')
  await clock.settle()
  expect(world.prompts.length).toBe(1)
  await endTurn($)
  await clock.settle()
  expect(world.prompts.length).toBe(1)

  await $.tool.run({ tool: 'mcp__na-control__idea_done', id: 1, status: 'done' } as any)
  await endTurn($)
  await clock.settle()
  expect(world.prompts.length).toBe(2)
  expect(world.prompts[1]).toContain('Hai')
})

test('a paused queue stays, and Chạy ngay still works', async ($, on) => {
  const { world, clock } = await setUp($, on)
  await runNa($, 'pause')
  await runNa($, 'idle')
  await runNa($, 'add Một')
  await endTurn($)
  await clock.settle()
  expect(world.prompts.length).toBe(0)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'run-1' })
  await clock.settle()
  expect(world.prompts.length).toBe(1)
  await ui.unmount()
})

test('an idea the session refuses goes back to the queue', async ($, on) => {
  const { world, clock } = await setUp($, on)
  world.refuse = true
  await runNa($, 'add Một')
  await clock.settle()
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ key: 'run-1' })).toBeDefined()
  await ui.unmount()
})

test('NA news reaches Claude, and a refused one is kept and sent again', async ($, on) => {
  const { world, clock } = await setUp($, on)
  world.refuse = true
  world.news.push('- run.done ag-1: result: PONG')
  await clock.advance(1000)
  expect(world.prompts.length).toBe(0)
  world.refuse = false
  await endTurn($, 'aborted')
  await clock.settle()
  expect(world.prompts.length).toBe(0)
  await endTurn($)
  await clock.settle()
  expect(world.prompts.length).toBe(1)
  expect(world.prompts[0]).toContain('PONG')
})

test('news in the prompt queue is no longer held, so a reload cannot send it twice', async ($, on) => {
  const { world, clock } = await setUp($, on)
  world.hold = true
  world.news.push('- run.done ag-1: result: PONG')
  await clock.advance(1000)
  expect(world.prompts.length).toBe(1)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /tin chờ Claude/ })).toBe(undefined)
  await ui.unmount()
  world.hold = false
  await clock.advance(1000)
})

test('claude mode sends all to Claude alone and holds the queue', async ($, on) => {
  const { world, clock } = await setUp($, on)
  await runNa($, 'claude')
  const sent = await type($, 'thêm nút xuất Word')
  expect(sent.drop).toBe(undefined)
  expect(JSON.stringify(sent.context)).toContain('không giao việc mới cho NA')
  await runNa($, 'add Một')
  await endTurn($)
  await clock.settle()
  expect(world.prompts).toEqual(['thêm nút xuất Word'])
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'run-1' })
  await clock.settle()
  expect(world.prompts[1]).toContain('Claude tự làm')
  await ui.unmount()
})

test('normal mode tells Claude to use NA; news carries the mode alone', async ($, on) => {
  await setUp($, on)
  const sent = await type($, 'thêm nút xuất Word')
  expect(JSON.stringify(sent.context)).toContain('theo quy trình NA')
  expect(JSON.stringify(sent.context)).toContain('normal')
  await runNa($, 'claude')
  const other = await type($, 'tin nền', { origin: { kind: 'task-notification' } })
  expect(other.context).toEqual(['Mode NA hiện tại: claude.'])
})

test('the pane shows runs with their reviews counted', async ($, on) => {
  const { world, clock } = await setUp($, on)
  world.list = 'ag-1  running  0m  lặng 0m  -  ocr-n16-r1\nag-2  done  0m  lặng 0m  -  ocr-n16-r2'
  await clock.advance(15_000)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /^ocr-n16$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^review 1\/2$/ })).toBeDefined()
  await ui.unmount()
})

for (const surface of ['desktop', 'terminal'] as const)
  test(`the ${surface} band switches mode and pauses, the pane runs an idea`, async ($, on) => {
    const { world, clock } = await setUp($, on)
    const band = await $.ui.mount({ ...BAND, surface } as any)
    await band.press({ key: 'mode-claude' })
    await clock.settle()
    expect(await band.find({ type: 'Text', text: /Claude tự làm/ })).toBeDefined()
    await band.press({ key: 'mode-idle' })
    await clock.settle()
    await band.press({ key: 'pause' })
    await clock.settle()
    expect((await type($, 'Một')).drop).toContain('#1')
    await clock.settle()
    expect(world.prompts.length).toBe(0)
    expect(await band.find({ type: 'Text', text: /1 chờ \(tạm dừng\)/ })).toBeDefined()
    await band.press({ key: 'queue' })
    await band.press({ key: 'mode-normal' })
    await band.unmount()

    const ui = await $.ui.mount({ ...PANE, surface } as any)
    await ui.press({ key: 'run-1' })
    await clock.settle()
    expect(world.prompts.length).toBe(1)
    expect(await ui.find({ key: 'requeue-1' })).toBeDefined()
    await ui.press({ key: 'remove-1' })
    await clock.settle()
    expect(await ui.find({ key: 'requeue-1' })).toBe(undefined)
    await ui.unmount()
  })

test('queue and run rules', () => {
  const one: Board = addIdea({ ...EMPTY_BOARD, mode: 'idle' }, 'a')
  expect(nextIdea(one)?.id).toBe(1)
  expect(nextIdea({ ...one, isPaused: true })).toBe(undefined)
  expect(nextIdea({ ...one, mode: 'normal' })).toBe(undefined)
  expect(nextIdea(setIdea(one, 1, { status: 'active' }))).toBe(undefined)
  const blocked = addIdea(setIdea(one, 1, { status: 'blocked' }), 'b')
  expect(nextIdea(blocked)?.id).toBe(2)
  expect(summarizeRuns('ag-1  done  0m  lặng 1m  -  x\nag-2  running  0m  lặng 0m  -  y-n17')).toEqual(['y-n17 · running'])
})
