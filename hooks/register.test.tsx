import { expect, mock, test } from 'claude-code/testing'

import type { Board, Folder } from '../types'
import { addIdea, EMPTY_BOARD, nextIdea, parseRuns, setIdea, summarizeRuns } from './na'
import { columnsOf, EMPTY_PLAN, progressOf, putTasks, removeTask, stepTask, summariesOf } from './tasks'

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

type World = {
  prompts: string[]
  news: string[]
  refuse: boolean
  hold: boolean
  session: string
  list: string
  /** Child sessions opened, and what was sent to each afterwards. */
  spawned: { subagentType?: string; prompt: string }[]
  sent: { to: string; text: string }[]
  noSpawn: boolean
  gone: string[]
  /** What the cleaning script prints, its runs and the toasts. */
  cleaned: string
  cleans: number
  toasts: string[]
  /** The script's other commands, and what `--list` and `--remove` print; '' is a failure. */
  calls: string[][]
  listed: string
  answer: string
  holdList: boolean
  holdClean: boolean
  opened: string[]
  panes: { id: string; isPlaced: boolean }[]
}

/** Stands for the engine and the `aaa` CLI beneath the mod. */
const setUp = async ($: any, on: any, tick = 1000) => {
  const world: World = {
    prompts: [], news: [], refuse: false, hold: false, session: 'session-1', list: '',
    spawned: [], sent: [], noSpawn: false, gone: [],
    cleaned: '{"removed":[],"kept":[]}', cleans: 0, toasts: [],
    calls: [], listed: '{"scannedAt":1,"folders":[]}', answer: '{"removed":[],"kept":[]}', holdList: false, holdClean: false,
    opened: [], panes: [],
  }
  const clock = mock.clock(on)
  mock.store(on)
  mock.env(on, { HOME: '/home/me' })
  on('command.register', () => ({ value: { command: 'na' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__na-control__idea_done' } }))
  on('ui.open', (_: unknown, e: any) => {
    world.opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_: unknown, e: any) => {
    world.toasts.push(e.text)
    return { value: undefined }
  })
  on('session.root', () => ({ value: '/project' }))
  on('session.id', () => ({ value: world.session }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('turn.start', (_: unknown, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))
  on('ui.panes', () => ({ value: world.panes }))
  on('process.run', async (_: unknown, e: any) => {
    const isScript = e.argv[3]?.endsWith('/scripts/clean.mjs')
    const [command, ...rest] = e.argv.slice(4)
    let stdout = world.list
    if (isScript && command === undefined) {
      world.cleans += 1
      while (world.holdClean) await clock.sleep(1000)
      stdout = world.cleaned
    } else if (isScript) {
      world.calls.push([command, ...rest])
      while (command === '--list' && world.holdList) await clock.sleep(1000)
      stdout =
        command === '--list' ? world.listed
        : command === '--remove' ? world.answer
        : command === '--sizes' ? JSON.stringify({ sizes: Object.fromEntries(rest.map((one: string) => [one, 2048])) })
        : JSON.stringify({ pinned: command === '--pin' })
    }
    const isBad = isScript && stdout === ''
    return {
      value: { exitCode: isBad ? 1 : 0, stdout, stderr: isBad ? 'bad record' : '', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })
  on('process.spawn', async function* () {
    while (world.news.length === 0) await clock.sleep(tick)
    yield { stream: 'stdout', text: world.news.shift() }
    return { value: { code: 0, signal: null } }
  })
  on('agent.spawn', (_: unknown, e: any) => {
    if (world.noSpawn) return { deny: 'hết chỗ' }
    world.spawned.push({ subagentType: e.subagentType ?? e.subagent_type, prompt: e.prompt })
    // The engine reads the id off the result of the Agent call beneath.
    const agentId = `child-${world.spawned.length}`
    return { model: 'm', agentId, result: { status: 'async_launched', agentId, resolvedModel: 'm' } }
  })
  on('session.send', (_: unknown, e: any) => {
    if (world.gone.includes(e.to)) return { isDelivered: false, reason: 'gone' }
    world.sent.push({ to: e.to, text: e.text })
    return { isDelivered: true }
  })
  on('agent.report', (_: unknown, e: any) => ({ text: e.text }))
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

const LIST = 'ag-1  done  0m  lặng 0m  -  ocr-n2\nag-2  done  0m  lặng 0m  -  ocr-n2-r1\nag-3  done  0m  lặng 0m  -  pdf-n4'

const report = ($: any, agentId: string, text: string, status = 'completed') =>
  $.agent.report({ agentId, subagentType: 'fork', provider: { kind: 'plugin', plugin: 'na-control' }, status, text } as any)

test('news of a job opens one child session, and later news goes to it', async ($, on) => {
  const { world, clock } = await setUp($, on)
  world.list = LIST
  world.news.push('- ag-1: PONG')
  await clock.advance(1000)
  await clock.settle()
  expect(world.spawned.length).toBe(1)
  expect(world.spawned[0]!.subagentType).toBe('fork')
  expect(world.spawned[0]!.prompt).toContain('- ag-1: PONG')
  world.news.push('- ag-2: PASS')
  await clock.advance(1000)
  await clock.settle()
  expect(world.spawned.length).toBe(1)
  expect(world.sent.length).toBe(1)
  expect(world.sent[0]!.to).toBe('child-1')
  expect(world.sent[0]!.text).toContain('- ag-2: PASS')
  // Another job has a child of its own, and the main session heard nothing.
  world.news.push('- ag-3: PASS')
  await clock.advance(1000)
  await clock.settle()
  expect(world.spawned.length).toBe(2)
  expect(world.prompts).toEqual([])
})

test('a child session that is gone is replaced', async ($, on) => {
  const { world, clock } = await setUp($, on)
  world.list = LIST
  world.news.push('- ag-1: một')
  await clock.advance(1000)
  await clock.settle()
  world.gone.push('child-1')
  world.news.push('- ag-1: hai')
  await clock.advance(1000)
  await clock.settle()
  expect(world.spawned.length).toBe(2)
  expect(world.spawned[1]!.prompt).toContain('- ag-1: hai')
  expect(world.prompts).toEqual([])
})

test('news with no child session goes to the main one, kept while that refuses', async ($, on) => {
  const { world, clock } = await setUp($, on)
  world.noSpawn = true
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
  world.noSpawn = true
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

test('the main session hears of a child only when it is done, stuck or unclear', async ($, on) => {
  const { world, clock } = await setUp($, on)
  world.list = LIST
  world.news.push('- ag-1: PONG')
  await clock.advance(1000)
  await clock.settle()
  expect((await report($, 'child-1', '[TIẾP TỤC]\nđã mở review')).consumed).toBeDefined()
  expect((await report($, 'child-1', '[XONG]\nviệc ocr xong')).text).toContain('việc ocr xong')
  expect((await report($, 'child-1', '[CẦN QUYẾT]\nchọn A hay B')).text).toContain('chọn A hay B')
  expect((await report($, 'child-1', 'không có nhãn')).text).toBe('không có nhãn')
  expect((await report($, 'child-1', '[TIẾP TỤC]', 'failed')).consumed).toBe(undefined)
  // An agent the mod did not open reports as it always did.
  expect((await report($, 'other', '[TIẾP TỤC]')).consumed).toBe(undefined)
})

test('the next idea starts when a child ends its turn, and Claude knows the child', async ($, on) => {
  const { world, clock } = await setUp($, on)
  world.list = LIST
  await runNa($, 'idle')
  await runNa($, 'add Một')
  await runNa($, 'add Hai')
  await clock.settle()
  await endTurn($)
  world.news.push('- ag-1: PONG')
  await clock.advance(1000)
  await clock.settle()
  await $.tool.run({ tool: 'mcp__na-control__idea_done', id: 1, status: 'done' } as any)
  expect(world.prompts.length).toBe(1)
  await $.turn.complete({ agentId: 'child-1', answer: '[XONG]', durationMs: 1, isAborted: false, turnId: 'c', reason: 'answer' } as any)
  await clock.settle()
  expect(world.prompts.length).toBe(2)
  expect(world.prompts[1]).toContain('Hai')
  await runNa($, 'normal')
  expect(JSON.stringify((await type($, 'đổi màu')).context)).toContain('ocr (child-1)')
})

test('finished job folders are cleared each half hour, and a failure is told', async ($, on) => {
  const { world, clock } = await setUp($, on, 3_600_000)
  world.cleaned = '{"removed":[{"path":"/a","backup":null,"saved":null},{"path":"/b","backup":"refs/na-cleaned/b-1","saved":"/s"}],"kept":[]}'
  await clock.advance(5 * MINUTE)
  await clock.settle()
  expect(world.cleans).toBe(1)
  expect(world.toasts.at(-1)).toContain('đã dọn 2 thư mục')
  expect(world.toasts.at(-1)).toContain('1 thư mục chưa gộp')
  expect(world.toasts.at(-1)).toContain('tệp ngoài git của 1 thư mục')
  await clock.advance(25 * MINUTE)
  await clock.settle()
  expect(world.cleans).toBe(1)
  world.cleaned = ''
  await clock.advance(5 * MINUTE)
  await clock.settle()
  expect(world.cleans).toBe(2)
  expect(world.toasts.at(-1)).toContain('bad record')
})

const MINUTE = 60_000
const FOLDER: Folder = {
  path: '/x/ag-1', branch: 'ext/ag-1', main: '/project', kind: 'run', jobs: ['ocr-n2'],
  reason: 'job-open', lock: null, isPinned: false, lastActivity: 0,
}
const listOf = (...paths: string[]) =>
  JSON.stringify({ scannedAt: 1, folders: paths.map(path => ({ ...FOLDER, path })) })
const OPEN = [{ id: 'na', isPlaced: true }, { id: 'na-folders', isPlaced: true }]
const countOf = (world: World, command: string) => world.calls.filter(one => one[0] === command).length

test('folders are read only while their pane is drawn', async ($, on) => {
  const { world, clock } = await setUp($, on, 3_600_000)
  world.panes = [{ id: 'na', isPlaced: true }, { id: 'na-folders', isPlaced: false }]
  await clock.advance(4 * MINUTE)
  await clock.settle()
  expect(countOf(world, '--list')).toBe(0)
  // The cleaning reads them once, so that the summary is not too old.
  await clock.advance(1 * MINUTE)
  await clock.settle()
  expect([world.cleans, countOf(world, '--list')]).toEqual([1, 1])
  await clock.advance(4 * MINUTE)
  await clock.settle()
  expect(countOf(world, '--list')).toBe(1)

  world.panes = OPEN
  await clock.advance(15_000)
  await clock.settle()
  expect(countOf(world, '--list')).toBe(2)
  await clock.advance(45_000)
  await clock.settle()
  expect(countOf(world, '--list')).toBe(2)
  await clock.advance(15_000)
  await clock.settle()
  expect(countOf(world, '--list')).toBe(3)
})

test('sizes are read one folder a time', async ($, on) => {
  const { world, clock } = await setUp($, on, 3_600_000)
  world.listed = listOf('/x/ag-1', '/x/ag-2')
  world.panes = OPEN
  const measured = () => world.calls.filter(one => one[0] === '--sizes')
  await clock.advance(15_000)
  await clock.settle()
  await clock.advance(15_000)
  await clock.settle()
  expect(measured()).toEqual([['--sizes', '/x/ag-1'], ['--sizes', '/x/ag-2']])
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
  const list = 'ag-1  done  0m  lặng 1m  -  x\nag-2  running  0m  lặng 0m  -  y-n17\nag-3  incomplete  9m  lặng 9m  ext/ag-3  y-n16'
  expect(summarizeRuns(parseRuns(list))).toEqual(['y-n17 · running'])
})

const board = ($: any, job: string, tasks?: unknown[]) =>
  $.tool.run({ tool: 'mcp__na-control__task_board', job, ...(tasks ? { tasks } : {}) } as any)

for (const surface of ['desktop', 'terminal'] as const)
  test(`the ${surface} pane shows the board and sets the counts Claude reads`, async ($, on) => {
    const { world, clock } = await setUp($, on)
    const first = await board($, 'ocr', [
      { node: 'n1', title: 'Gộp' },
      { node: 'n2', title: 'Quét' },
      { node: 'n3', title: 'Lưu' },
    ])
    expect(first.result).toContain('n2 (Quét): 1 NA làm, 5 NA review')
    expect(first.result).not.toContain('n1 (Gộp)')
    const wide = { ...PANE.props, bodyColumns: 126 }
    const ui = await $.ui.mount({ ...PANE, surface, props: wide } as any)
    for (const id of ['todo', 'work', 'review', 'passed'])
      expect(((await ui.find({ key: `column-ocr-${id}` })) as any).props.width).toBe(30)
    expect(await ui.find({ type: 'Text', text: /^đạt 0\/2 · gộp 0\/1$/ })).toBeDefined()
    // Merges are counted, not drawn; steppers wait for a press on their card.
    expect(await ui.find({ key: 'card-ocr-n1' })).toBe(undefined)
    expect(await ui.find({ type: 'Text', text: /^1 làm · 5 review$/ })).toBeDefined()
    expect(await ui.find({ key: 'agents-ocr-n2-more' })).toBe(undefined)
    await ui.press({ key: 'open-ocr-n2' })
    await clock.settle()
    expect(await ui.find({ key: 'agents-ocr-n3-more' })).toBe(undefined)
    await ui.press({ key: 'agents-ocr-n2-more' })
    await clock.settle()
    await ui.press({ key: 'reviewers-ocr-n2-less' })
    await clock.settle()
    await ui.press({ key: 'default-reviewers-less' })
    await clock.settle()
    await ui.press({ key: 'default-reviewers-less' })
    await clock.settle()

    await ui.press({ key: 'apply-ocr' })
    await clock.settle()
    expect(world.prompts.length).toBe(1)
    expect(world.prompts[0]).toContain('n2 (Quét): 2 NA làm, 4 NA review')
    expect(world.prompts[0]).not.toContain('n3')
    expect(await ui.find({ key: 'apply-ocr' })).toBe(undefined)

    const again = await board($, 'ocr', [{ node: 'n2', title: 'Quét ảnh' }])
    expect(again.result).toContain('n2 (Quét ảnh): 2 NA làm, 4 NA review')
    expect(again.result).toContain('n3 (Lưu): 1 NA làm, 3 NA review')
    await ui.press({ key: 'delete-ocr-n3' })
    await clock.settle()
    expect(await ui.find({ key: 'card-ocr-n3' })).toBe(undefined)
    await ui.press({ key: 'apply-ocr' })
    await clock.settle()
    expect(world.prompts[1]).toContain('đã xóa: n3 (Lưu)')
    expect(world.prompts[1]).not.toContain('n2')
    // A status alone does not bring a deleted task back; a title does.
    expect((await board($, 'ocr', [{ node: 'n3', status: 'todo' }])).result).toContain('đã xóa: n3 (Lưu)')
    const back = (await board($, 'ocr', [{ node: 'n3', title: 'Lưu lại' }])).result
    expect(back).toContain('n3 (Lưu lại): 1 NA làm')
    expect(back).not.toContain('đã xóa')
    await ui.press({ key: 'fold-ocr' })
    await clock.settle()
    expect(await ui.find({ key: 'card-ocr-n2' })).toBe(undefined)
    await ui.press({ key: 'fold-ocr' })
    await clock.settle()
    expect(await ui.find({ key: 'card-ocr-n2' })).toBeDefined()
    await ui.press({ key: 'drop-ocr' })
    await clock.settle()
    expect(await ui.find({ key: 'job-ocr' })).toBe(undefined)
    await ui.unmount()
  })

for (const surface of ['desktop', 'terminal'] as const)
  test(`the ${surface} pane keeps many jobs and ideas short`, async ($, on) => {
    const { world, clock } = await setUp($, on)
    await board($, 'cu', [{ node: 'n2', title: 'A' }, { node: 'n3', title: 'B', status: 'blocked' }])
    await board($, 'moi', [{ node: 'n1', title: 'C' }])
    world.list = 'ag-1  running  0m  lặng 0m  -  cu-n2\nag-2  running  0m  lặng 0m  -  la-n1'
    await clock.advance(15_000)
    await runNa($, 'pause')
    for (const text of ['Một', 'Hai', 'Ba', 'Bốn', 'Năm']) await runNa($, `add ${text}`)
    await clock.settle()
    const ui = await $.ui.mount({ ...PANE, surface } as any)
    // The running job is open, stacked and without its empty columns.
    expect(await ui.find({ key: 'column-cu-work' })).toBeDefined()
    expect(await ui.find({ key: 'column-cu-todo' })).toBe(undefined)
    expect(await ui.find({ key: 'card-moi-n1' })).toBe(undefined)
    expect(await ui.find({ key: 'blocked-cu-n3' })).toBeDefined()
    expect(await ui.find({ key: 'live-la-n1' })).toBeDefined()
    expect(await ui.find({ key: 'live-cu-n2' })).toBe(undefined)
    expect(await ui.find({ key: 'row-3' })).toBeDefined()
    expect(await ui.find({ key: 'row-4' })).toBe(undefined)
    await ui.press({ key: 'queue-more' })
    await clock.settle()
    expect(await ui.find({ key: 'row-5' })).toBeDefined()
    await ui.unmount()
  })

test('a refused notice keeps the button, and bad calls are denied', async ($, on) => {
  const { world, clock } = await setUp($, on)
  await board($, 'ocr', [{ node: 'n1', title: 'Quét' }])
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'open-ocr-n1' })
  await clock.settle()
  await ui.press({ key: 'agents-ocr-n1-more' })
  await clock.settle()
  world.refuse = true
  await ui.press({ key: 'apply-ocr' })
  await clock.settle()
  expect(await ui.find({ key: 'apply-ocr' })).toBeDefined()
  await ui.unmount()
  expect((await board($, 'ocr', [{ node: '16' }])).deny).toContain('không hợp lệ')
  expect((await board($, 'khác')).deny).toContain('Chưa có việc')
})

test('task rules: order, limits and progress', () => {
  const plan = putTasks(EMPTY_PLAN, 'a', [6, 3, 4, 1, 2, 5].map(node => ({ node })))
  const job = plan.jobs[0]!
  const nodes = (of: typeof job, runs: [string, boolean][] = []) =>
    columnsOf(of, runs.map(([name, isLive]) => ({ name, status: '', isLive }))).map(({ cards }) =>
      cards.map(({ task }) => task.node),
    )
  expect(nodes(job)).toEqual([[4, 5, 6], [], [], []])
  const moved = putTasks(plan, 'a', [{ node: 4, status: 'passed' }, { node: 2, status: 'passed' }]).jobs[0]!
  expect(nodes(moved, [['a-n5', true], ['a-n6', false], ['a-n6-r1', true]])).toEqual([[], [5], [6], [4]])
  const line = (jobs: (typeof job)[], runs: [string, boolean][] = []) =>
    summariesOf(jobs, runs.map(([name, isLive]) => ({ name, status: '', isLive }))).map(
      ({ job: { name }, text, isOpen }) => `${name}${isOpen ? '*' : ''} ${text}`,
    )
  const done = { ...putTasks(EMPTY_PLAN, 'b', [{ node: 1, status: 'passed' }]).jobs[0]! }
  expect(line([done, moved])).toEqual(['b xong', 'a* đạt 1/3 · gộp 1/3'])
  const other = { ...moved, name: 'c' }
  expect(line([other, moved], [['a-n5', true], ['a-n5-r1', true]])).toEqual([
    'a* đạt 1/3 · gộp 1/3 · 2 NA đang chạy',
    'c đạt 1/3 · gộp 1/3',
  ])
  expect(stepTask(plan, 'a', 4, 'agents', -5).jobs[0]!.tasks.find(one => one.node === 4)!.agents).toBe(1)
  expect(stepTask(plan, 'a', 4, 'reviewers', 9).jobs[0]!.tasks.find(one => one.node === 4)!.reviewers).toBe(5)

  const four = job.tasks.find(one => one.node === 4)!
  const at = (...runs: [string, boolean][]) =>
    progressOf(job, four, runs.map(([name, isLive]) => ({ name, status: '', isLive }))).text
  expect(at(['a-n40', true], ['b-n4', true])).toBe(undefined)
  expect(at(['a-n4-a1', true], ['a-n4-a2', true])).toBe('2 NA')
  expect(at(['a-n4', false])).toBe('chờ Claude')
  expect(at(['a-n4', false], ['a-n4-r1', false], ['a-n4-r2', true])).toBe('xong 1/2')
  // A second round in either order: the first round's reviews no longer count.
  const rounds: [string, boolean][] = [['a-n4-f1-r1', true], ['a-n4-f1', false], ['a-n4-r1', false], ['a-n4-r2', false]]
  expect(at(...rounds)).toBe('xong 0/1')
  expect(at(...rounds.reverse())).toBe('xong 0/1')
})

test('over ten jobs only finished ones leave, the oldest first', () => {
  const add = (plan: typeof EMPTY_PLAN, name: string, status: 'todo' | 'passed') =>
    putTasks(plan, name, [{ node: 1, status }])
  const names = (plan: typeof EMPTY_PLAN) => plan.jobs.map(job => job.name).join(' ')
  let plan = add(add(add(EMPTY_PLAN, 'a', 'todo'), 'b', 'passed'), 'c', 'passed')
  for (const name of ['d', 'e', 'f', 'g', 'h', 'i', 'j']) plan = add(plan, name, 'todo')
  expect(names(plan)).toBe('j i h g f e d c b a')
  plan = add(plan, 'k', 'todo')
  expect(names(plan)).toBe('k j i h g f e d c a')
  plan = add(add(plan, 'l', 'todo'), 'm', 'passed')
  expect(names(plan)).toBe('m l k j i h g f e d a')
})

test('deleting tasks keeps merges as merges, and a passed one needs no notice', () => {
  const plan = putTasks(EMPTY_PLAN, 'a', [{ node: 1 }, { node: 2, status: 'passed' }, { node: 3 }])
  const tidy = removeTask(plan, 'a', 2).jobs[0]!
  expect(tidy.changed).toEqual([])
  const bare = removeTask(removeTask(plan, 'a', 2), 'a', 3).jobs[0]!
  expect(bare.changed).toEqual([3])
  expect(columnsOf(bare, []).every(({ cards }) => cards.length === 0)).toBe(true)
})

test('each session has its own tasks', async ($, on) => {
  const { world, clock } = await setUp($, on)
  const ui = await $.ui.mount(PANE)
  await board($, 'ocr', [{ node: 'n1', title: 'Nhận chữ' }])
  await clock.settle()
  expect(await ui.find({ key: 'card-ocr-n1' })).toBeDefined()

  world.session = 'session-2'
  await clock.advance(15_000)
  await clock.settle()
  expect(await ui.find({ key: 'card-ocr-n1' })).toBe(undefined)

  world.session = 'session-1'
  await clock.advance(15_000)
  await clock.settle()
  expect(await ui.find({ key: 'card-ocr-n1' })).toBeDefined()
  await ui.unmount()
})

for (const surface of ['desktop', 'terminal'] as const)
  test(`only a card with a live run spins on ${surface}`, async ($, on) => {
    const { world, clock } = await setUp($, on)
    await board($, 'a', [
      { node: 'n1', title: 'Gốc' },
      { node: 'n2', title: 'Làm' },
      { node: 'n6', title: 'Soát' },
      { node: 'n7', title: 'Chờ' },
    ])
    world.list =
      'ag-1  running  0m  lặng 0m  -  a-n2\nag-2  running  0m  lặng 0m  -  a-n6-r1\nag-3  done  0m  lặng 0m  -  a-n7'
    await clock.advance(15_000)
    const ui = await $.ui.mount({ ...PANE, surface } as any)
    const spins = async (node: number) =>
      /animateTransform|◐/.test(JSON.stringify(await ui.find({ key: `card-a-n${node}` })))
    expect(await spins(2)).toBe(true)
    expect(await spins(6)).toBe(true)
    expect(await spins(7)).toBe(false)
    await ui.unmount()
  })

const FOLDERS_PANE = { ...PANE, requestId: 'na-folders', props: { ...PANE.props, title: 'Thư mục NA' } }
const foldersOf = (...changes: Partial<Folder>[]) =>
  JSON.stringify({ scannedAt: 1, folders: changes.map(change => ({ ...FOLDER, ...change })) })
const A = { path: '/x/ag-1', branch: 'ext/ag-1' }
const B = { path: '/x/ag-2', branch: 'ext/ag-2' }

/** The folders pane on a surface, once its first scan and sizes are in. */
const openPane = async ($: any, on: any, surface: string, ...changes: Partial<Folder>[]) => {
  const { world, clock } = await setUp($, on, 3_600_000)
  world.listed = foldersOf(...changes)
  world.panes = OPEN
  await clock.advance(15_000)
  await clock.settle()
  const ui = await $.ui.mount({ ...FOLDERS_PANE, surface } as any)
  const press = async (key: string) => {
    await ui.press({ key })
    await clock.settle()
  }
  const has = async (key: string) => (await ui.find({ key })) !== undefined
  const wordsOf = async (key: string) => JSON.stringify(await ui.find({ key }))
  return { world, clock, ui, press, has, wordsOf }
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`the NA pane on ${surface} tells how many folders there are and opens their pane`, async ($, on) => {
    const { world, clock } = await setUp($, on, 3_600_000)
    const ui = await $.ui.mount({ ...PANE, surface } as any)
    expect(JSON.stringify(await ui.find({ key: 'folders-open' }))).toContain('Thư mục NA')
    world.listed = foldersOf(A, { ...B, reason: null })
    await ui.press({ key: 'folders-open' })
    await clock.settle()
    expect(world.opened.at(-1)).toBe('na-folders')
    expect(countOf(world, '--list')).toBe(1)
    expect(JSON.stringify(await ui.find({ key: 'folders-open' }))).toContain('2 thư mục, 1 sẵn sàng dọn')
    await ui.unmount()
  })

  test(`a folder on ${surface} shows its runs, reason, size and age`, async ($, on) => {
    const { ui, wordsOf } = await openPane($, on, surface, {
      ...A, jobs: ['ocr-n16'], reason: 'unmerged-recent', lastActivity: -3 * 60 * MINUTE,
    })
    const words = await wordsOf('folder-/x/ag-1')
    for (const part of ['ag-1', 'ocr-n16', 'Chưa gộp, chờ 24 giờ', '≈ 2 MB', '3 giờ trước']) expect(words).toContain(part)
    await ui.unmount()
  })

  test(`other projects stay folded on ${surface} until pressed`, async ($, on) => {
    const { ui, press, has } = await openPane($, on, surface, A, { path: '/other/x', main: '/other' })
    expect(await has('folder-/x/ag-1')).toBe(true)
    expect(await has('folder-/other/x')).toBe(false)
    expect(await ui.find({ type: 'Text', text: /^1 thư mục$/ })).toBeDefined()
    await press('group-/other')
    expect(await has('folder-/other/x')).toBe(true)
    await press('group-/other')
    expect(await has('folder-/other/x')).toBe(false)
    await ui.unmount()
  })

  test(`a locked folder on ${surface} has no way to be removed`, async ($, on) => {
    const { ui, has } = await openPane($, on, surface, { ...A, reason: 'running-run', lock: 'running-run' })
    expect([await has('open-/x/ag-1'), await has('pin-/x/ag-1')]).toEqual([true, true])
    expect(await has('remove-/x/ag-1')).toBe(false)
    await ui.unmount()
  })

  test(`a lock behind a wait shows on ${surface}`, async ($, on) => {
    const { ui, wordsOf } = await openPane($, on, surface, { ...A, reason: 'recent-activity', lock: 'nested-repo' })
    expect(await wordsOf('folder-/x/ag-1')).toContain('Có repo khác nằm bên trong')
    await ui.unmount()
  })

  test(`removing on ${surface} asks first, one folder at a time`, async ($, on) => {
    const { world, ui, press, has, wordsOf } = await openPane($, on, surface, A, B)
    await press('remove-/x/ag-1')
    expect(await wordsOf('folder-/x/ag-1')).toContain('Xoá ag-1? Phần chưa gộp được lưu trước.')
    await press('remove-/x/ag-2')
    expect([await has('remove-yes-/x/ag-1'), await has('remove-yes-/x/ag-2')]).toEqual([false, true])
    await press('remove-no-/x/ag-2')
    expect(await has('remove-yes-/x/ag-2')).toBe(false)
    expect(countOf(world, '--remove')).toBe(0)
    await press('remove-/x/ag-1')
    await press('remove-yes-/x/ag-1')
    expect(world.calls.filter(one => one[0] === '--remove')).toEqual([['--remove', '/x/ag-1', '--branch', 'ext/ag-1']])
    await ui.unmount()
  })

  test(`a refused removal on ${surface} tells the new reason and reads again`, async ($, on) => {
    const { world, ui, press, wordsOf, has } = await openPane($, on, surface, A)
    expect(await has('folders-error')).toBe(false)
    world.answer = '{"removed":[],"kept":[{"path":"/x/ag-1","reason":"running-run"}]}'
    const before = countOf(world, '--list')
    await press('remove-/x/ag-1')
    await press('remove-yes-/x/ag-1')
    expect(await wordsOf('folders-error')).toContain('NA đang chạy trong thư mục')
    expect(countOf(world, '--list')).toBe(before + 1)
    await ui.unmount()
  })

  test(`pins on ${surface} go to the script`, async ($, on) => {
    const { world, ui, press, wordsOf } = await openPane($, on, surface, A, {
      ...B, isPinned: true, reason: 'pinned', lock: 'pinned',
    })
    expect(await wordsOf('pin-/x/ag-1')).toContain('Giữ lại')
    expect(await wordsOf('pin-/x/ag-2')).toContain('Bỏ giữ')
    await press('pin-/x/ag-1')
    await press('pin-/x/ag-2')
    expect(world.calls.filter(one => /pin$/.test(one[0]!))).toEqual([
      ['--pin', '/x/ag-1', '--branch', 'ext/ag-1'],
      ['--unpin', '/x/ag-2'],
    ])
    await ui.unmount()
  })

  test(`clean now on ${surface} does not wait for the half hour`, async ($, on) => {
    const { world, clock, ui, press } = await openPane($, on, surface, A)
    await clock.advance(5 * MINUTE)
    await clock.settle()
    expect(world.cleans).toBe(1)
    await press('folders-clean')
    expect(world.cleans).toBe(2)
    await ui.unmount()
  })

  test(`nothing on ${surface} can be pressed twice while at work`, async ($, on) => {
    const { world, clock, ui, press, has } = await openPane($, on, surface, A)
    await press('remove-/x/ag-1')
    world.holdClean = true
    await press('folders-clean')
    for (const key of ['folders-scan', 'folders-clean', 'remove-/x/ag-1', 'remove-yes-/x/ag-1'])
      expect(await has(key)).toBe(false)
    expect(await ui.find({ type: 'Text', text: /Đang dọn/ })).toBeDefined()
    world.holdClean = false
    await clock.advance(1000)
    await clock.settle()
    expect([await has('folders-scan'), await has('remove-/x/ag-1')]).toEqual([true, true])
    await press('folders-scan')
    expect(countOf(world, '--list')).toBe(3)
    await ui.unmount()
  })
}

test('/na folders opens the pane without waiting for the scan', async ($, on) => {
  const { world, clock } = await setUp($, on, 3_600_000)
  world.holdList = true
  expect((await runNa($, 'folders')).text).toBe('Đã mở pane Thư mục NA.')
  expect(world.opened.at(-1)).toBe('na-folders')
  expect((await runNa($, 'lạ')).text).toContain('folders')
  world.holdList = false
  await clock.advance(1000)
  await clock.settle()
})
