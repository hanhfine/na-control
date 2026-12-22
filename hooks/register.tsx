import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Board, Counts, Idea, Job, Mode, Plan, TaskStatus, View } from '../types'
import { COLORS, GLYPHS, type Icon, iconSvg, LEAD_PX, ROW_PX, RULE_PX, RULE_SVG } from './look'
import { firstPrompt, GENERAL, jobsIn, namesById, nextPrompt, reportOf } from './child'
import {
  addIdea,
  EMPTY_BOARD,
  ideaPrompt,
  isTyped,
  modeContext,
  MODES,
  nextIdea,
  parseRuns,
  removeIdea,
  setIdea,
  summarizeRuns,
} from './na'
import {
  type Card,
  BOARD_RULE,
  boardText,
  changedText,
  clearChanged,
  columnsOf,
  countsOf,
  EMPTY_PLAN,
  LIMITS,
  nodeOf,
  otherRuns,
  putTasks,
  removeJob,
  removeTask,
  STATUSES,
  stepDefault,
  stepTask,
  summariesOf,
} from './tasks'

const PANE = 'na'
const POLL_MS = 15_000
const RETRY_MS = 30_000
const WAIT_SECONDS = 240
// How often finished job folders are cleared, all sessions together.
const CLEAN_MS = 30 * 60_000
const CLEAN_CHECK_MS = 5 * 60_000
const CLEAN_LIMIT_MS = 5 * 60_000
// The narrowest a column of the task board gets, in cells.
const COLUMN_MIN = 22
// Ideas the queue shows until the person asks for all.
const QUEUE_SHORT = 3

const board = atom({ plugin: 'na-control', key: 'board' } as const, EMPTY_BOARD, {
  shape: 'board-1',
})
const relay = atom(
  { plugin: 'na-control', key: 'relay' } as const,
  { status: 'starting' },
  { shape: 'relay-1' },
)
const runs = atom({ plugin: 'na-control', key: 'runs' } as const, [], {
  shape: 'runs-2',
})
const plan = atom({ plugin: 'na-control', key: 'plan' } as const, EMPTY_PLAN, {
  shape: 'plan-1',
})
const view = atom(
  { plugin: 'na-control', key: 'view' } as const,
  { jobs: {}, card: '', isQueueFull: false },
  { shape: 'view-1' },
)
// Messages taken from NA's inbox, which gives each one once: kept until the
// session has accepted them.
const inbox = atom({ plugin: 'na-control', key: 'inbox' } as const, [], {
  shape: 'inbox-1',
})

type Dollar = EngineInterface

// The child session of each NA job, by its agent id.
const children = atom({ plugin: 'na-control', key: 'children' } as const, {}, {
  shape: 'children-1',
})

let isBusy = false
let isFlushing = false
// Names of the runs seen so far: `agent list` shows the latest hundred alone.
let names: Record<string, string> = {}

const storeKey = async ($: Dollar) => `board:${await $.session.root()}`

const show = async ($: Dollar, value: Board) => {
  // Compared first: a write redraws the pane under a person who is typing.
  if (JSON.stringify(await read($, board)) !== JSON.stringify(value))
    await update($, board, () => value)
  const queued = value.ideas.filter(idea => idea.status === 'queued').length
  $.ui.status(
    `NA ${value.mode}${value.isPaused ? ' (tạm dừng)' : ''}${queued > 0 ? ` · ${queued} chờ` : ''}`,
  )
}

/** Each session has its own tasks; asked every time, since /clear and /resume change the id. */
const planKey = async ($: Dollar) => `tasks:${await $.session.id()}`

const showPlan = async ($: Dollar, value: Plan) => {
  if (JSON.stringify(await read($, plan)) !== JSON.stringify(value))
    await update($, plan, () => value)
}

const load = async ($: Dollar) => {
  const held = (await $.store.get(await storeKey($))) as Board | undefined
  await show($, held ?? EMPTY_BOARD)
  const tasks = (await $.store.get(await planKey($))) as Plan | undefined
  await showPlan($, tasks ?? EMPTY_PLAN)
}

/** Changes this session's stored tasks. */
const mutatePlan = async ($: Dollar, change: (value: Plan) => Plan): Promise<Plan> => {
  const key = await planKey($)
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const held = await $.store.get(key, { isVersioned: true })
    const next = change((held.value as Plan | undefined) ?? EMPTY_PLAN)
    const { isSet } = await $.store.set(key, next, { ifVersion: held.version })
    if (isSet) {
      await showPlan($, next)
      return next
    }
  }
  throw new Error('Không ghi được cây task, thử lại.')
}

/** Changes the stored board; `change` answering undefined leaves it. */
const mutate = async (
  $: Dollar,
  change: (value: Board) => Board | undefined,
): Promise<Board | undefined> => {
  const key = await storeKey($)
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const held = await $.store.get(key, { isVersioned: true })
    const next = change((held.value as Board | undefined) ?? EMPTY_BOARD)
    if (next === undefined) return undefined
    const { isSet } = await $.store.set(key, next, { ifVersion: held.version })
    if (isSet) {
      await show($, next)
      return next
    }
  }
  throw new Error('Không ghi được queue NA, thử lại.')
}

/** Hands one idea to Claude; the store decides which session gets it. */
const handOver = async ($: Dollar, id?: number) => {
  let picked: number | undefined
  const after = await mutate($, value => {
    const idea =
      id === undefined
        ? nextIdea(value)
        : value.ideas.find(one => one.id === id && one.status !== 'active')
    picked = idea?.id
    return idea && setIdea(value, idea.id, { status: 'active' })
  })
  const idea = after?.ideas.find(one => one.id === picked)
  if (!after || !idea) return
  let refusal: string | undefined
  try {
    refusal = (await $.prompt.submit({ text: ideaPrompt(idea, after.mode) })).drop
  } catch (error) {
    refusal = String(error)
  }
  if (refusal !== undefined) {
    await mutate($, value => setIdea(value, idea.id, { status: 'queued' }))
    $.ui.toast(`Chưa giao được ý tưởng #${idea.id}: ${refusal}`)
  }
}

const feed = async ($: Dollar) => {
  if (!isBusy) await handOver($)
}

/** Hands one job's news to its child session, opened at the first news. */
const tellChild = async ($: Dollar, job: string, message: string): Promise<boolean> => {
  const { mode } = await read($, board)
  const now = modeContext(mode, false)
  const child = (await read($, children))[job]
  if (child !== undefined) {
    const { isDelivered } = await $.session.send({
      to: { agentId: child },
      text: `${nextPrompt(job, message)}\n\n${now}`,
    })
    if (isDelivered) return true
  }
  // A fork, so that the child knows the spec and the tree Claude made here.
  const opened = await $.agent.spawn({
    subagentType: 'fork',
    description: job === GENERAL ? 'NA' : `NA: ${job}`,
    prompt: `${firstPrompt(job, message, BOARD_RULE)}\n\n${now}`,
  })
  const { agentId } = opened
  if (agentId === undefined) throw new Error(opened.deny ?? 'không có mã phiên con')
  await update($, children, held => ({ ...held, [job]: agentId }))
  return true
}

/** The main session gets the news only when no child session can. */
const tellMain = async ($: Dollar, message: string): Promise<boolean> => {
  const { drop } = await $.prompt.submit({
    text: `Tin từ NA (kết quả của agent, không phải lời người dùng). Xử lý tiếp theo CLAUDE.md. ${BOARD_RULE}\n\n${message}`,
  })
  return drop === undefined
}

/** Lets Claude pass on what the person says of a job a child session runs. */
const childContext = (held: Record<string, string>): string[] => {
  const list = Object.entries(held).filter(([job]) => job !== GENERAL)
  if (list.length === 0) return []
  const names = list.map(([job, id]) => `${job} (${id})`).join(', ')
  return [`Phiên con đang nhận tin NA: ${names}. Người dùng đổi yêu cầu của việc nào thì chuyển cho phiên con đó bằng SendMessage.`]
}

const deliver = async ($: Dollar, message: string): Promise<boolean> => {
  const { stdout } = await $.process.run([await aaa($), 'agent', 'list'])
  names = { ...names, ...namesById(stdout) }
  let isLeft = false
  for (const job of jobsIn(message, names)) {
    try {
      await tellChild($, job, message)
    } catch (error) {
      isLeft = true
      const note = error instanceof Error ? error.message : String(error)
      $.ui.toast(`NA: không mở được phiên con, tin vào phiên chính: ${note}`)
    }
  }
  return !isLeft || (await tellMain($, message))
}

/** Gives the waiting NA messages out, one at a time. */
const flush = async ($: Dollar) => {
  if (isFlushing) return
  isFlushing = true
  try {
    for (;;) {
      const [message] = await read($, inbox)
      if (message === undefined) return
      // Taken out before the send: a queued prompt outlives a reload of this
      // module, which would find the message still here and send it again.
      await update($, inbox, list => list.slice(1))
      let isRefused = true
      try {
        isRefused = !(await deliver($, message))
      } finally {
        if (isRefused) await update($, inbox, list => [message, ...list])
      }
      if (isRefused) return
    }
  } finally {
    isFlushing = false
  }
}

const later = ($: Dollar, ms: number) =>
  new Promise<void>(resolve => {
    $.clock.after(ms, () => resolve())
  })

const aaa = async ($: Dollar) =>
  `${(await $.env.get('HOME')) ?? ''}/.alf/bin/aaa`

/** Waits once on NA's inbox. A spawned child ends with the module, so a
 * reload leaves no old listener behind to take the messages. */
const listenOnce = async ($: Dollar) => {
  const startedAt = await $.clock.now()
  const child = $.process.spawn({
    argv: [
      await aaa($), 'agent', 'inbox', '--wait',
      '--session', await $.session.id(),
      '--timeout', String(WAIT_SECONDS),
    ],
  })
  let stdout = ''
  let stderr = ''
  for await (const { stream, text } of child) {
    if (stream === 'stderr') stderr += text
    else stdout += text
  }
  const { code } = await child.result
  const message = stdout.trim()
  if (message !== '') {
    await update($, inbox, list => [...list, message])
    void flush($).catch(error => $.ui.log(String(error), { to: 'debug' }))
  }
  if (code !== 0) throw new Error(stderr.trim() || `aaa thoát với mã ${code}`)
  if (message === '' && (await $.clock.now()) - startedAt < 1000)
    throw new Error('aaa trả về ngay, không chờ tin')
}

const listen = async ($: Dollar) => {
  for (;;) {
    try {
      await update($, relay, () => ({ status: 'listening' as const }))
      await listenOnce($)
    } catch (error) {
      const note = (error instanceof Error ? error.message : String(error)).slice(0, 200)
      await update($, relay, () => ({ status: 'error' as const, note }))
      await later($, RETRY_MS)
    }
  }
}

const poll = async ($: Dollar) => {
  await load($)
  const { exitCode, stdout } = await $.process.run([await aaa($), 'agent', 'list'])
  if (exitCode !== 0) return
  names = { ...names, ...namesById(stdout) }
  const lines = parseRuns(stdout)
  if (JSON.stringify(await read($, runs)) !== JSON.stringify(lines))
    await update($, runs, () => lines)
}

/** Clears the worktrees NA runs left behind; the script decides which. */
const clean = async ($: Dollar) => {
  const now = await $.clock.now()
  const held = await $.store.get('cleaned-at', { isVersioned: true })
  if (typeof held.value === 'number' && now - held.value < CLEAN_MS) return
  // The session that sets the time is the one that cleans.
  const { isSet } = await $.store.set('cleaned-at', now, { ifVersion: held.version })
  if (!isSet) return
  const { exitCode, stdout, stderr } = await $.process.run(
    // An app opened from the Dock may have a PATH without node or lsof.
    [
      '/bin/sh',
      '-c',
      'PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin" exec node "$0"',
      `${$.plugin.root}/scripts/clean.mjs`,
    ],
    { timeoutMs: CLEAN_LIMIT_MS },
  )
  if (exitCode !== 0) throw new Error(stderr.trim().slice(0, 200) || `mã ${exitCode}`)
  const { removed } = JSON.parse(stdout) as { removed: { backup: string | null; saved: string | null }[] }
  if (removed.length === 0) return
  const backed = removed.filter(one => one.backup !== null).length
  const saved = removed.filter(one => one.saved !== null).length
  const note =
    (backed > 0 ? `, ${backed} thư mục chưa gộp đã lưu ở refs/na-cleaned` : '') +
    (saved > 0 ? `, tệp ngoài git của ${saved} thư mục đã chép vào ~/.alf/aaa/na-cleaned` : '')
  $.ui.toast(`NA: đã dọn ${removed.length} thư mục job xong${note}.`)
}

const cleanQuietly = ($: Dollar) =>
  clean($).catch(error =>
    $.ui.toast(`NA: chưa dọn được thư mục job: ${error instanceof Error ? error.message : String(error)}`),
  )

/** Runs work a press or a turn's end starts, which must not wait for it. */
const start = ($: Dollar, work: Promise<unknown>) => {
  void work.catch(error =>
    $.ui.toast(`NA: ${error instanceof Error ? error.message : String(error)}`),
  )
}

const setMode = async ($: Dollar, mode: Mode) => {
  await mutate($, value => ({ ...value, mode }))
  start($, feed($))
}

const setPaused = async ($: Dollar, isPaused: boolean) => {
  await mutate($, value => ({ ...value, isPaused }))
  start($, feed($))
}

/** Tells Claude the counts the person has just set, without waiting for NA. */
const applyCounts = async ($: Dollar, name: string) => {
  const value = await read($, plan)
  const job = value.jobs.find(one => one.name === name)
  if (!job || job.changed.length === 0) return
  const { drop } = await $.prompt.submit({ text: changedText(value, job) })
  if (drop === undefined) await mutatePlan($, held => clearChanged(held, name))
  else $.ui.toast(`Chưa báo được cho Claude: ${drop}`)
}

/** Normal mode hands the idea over at once; the other modes queue it. */
const submitIdea = async ($: Dollar, text: string) => {
  const words = text.trim()
  if (words === '') return
  const after = await mutate($, value => addIdea(value, words))
  if (after?.mode === 'normal') start($, handOver($, after.nextId - 1))
  else start($, feed($))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'na',
      description: 'Mở pane NA, đổi mode hoặc thêm ý tưởng',
      argumentHint: '[claude|normal|idle|pause|resume|add <ý tưởng>]',
      immediate: true,
    })
    await $.tool.register({
      name: 'idea_done',
      description:
        'Báo một ý tưởng nhận từ queue NA đã xong, hoặc bị chặn vì cần người dùng quyết. Gọi để ý tưởng kế tiếp trong queue được giao.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'number', description: 'Mã số ý tưởng' },
          status: { type: 'string', enum: ['done', 'blocked'] },
          note: { type: 'string', description: 'Khi blocked: câu hỏi cho người dùng' },
        },
        required: ['id', 'status'],
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'task_board',
      description:
        'Cây task của một việc giao cho NA, hiện trong pane NA. Gọi với `tasks` ngay khi chia cây xong (cả lá và nút cha) và khi một nút đạt hoặc bị chặn; gọi không có `tasks` để đọc. Trả về số NA làm và số NA review người dùng đặt cho từng lá: gọi trước mỗi lần giao lá hoặc mở review và làm đúng số đó.',
      inputSchema: {
        type: 'object',
        properties: {
          job: { type: 'string', description: 'Tên việc, đúng phần đầu của tên run: "ocr" trong "ocr-n16"' },
          tasks: {
            type: 'array',
            description: 'Các nút cần thêm hoặc cập nhật; nút không nêu thì giữ nguyên',
            items: {
              type: 'object',
              properties: {
                node: { type: 'string', description: 'Số nút, ví dụ "n16"' },
                title: { type: 'string', description: 'Mục tiêu của nút, một câu ngắn' },
                status: { type: 'string', enum: [...STATUSES] },
              },
              required: ['node'],
            },
          },
        },
        required: ['job'],
      },
      isDeferred: false,
    })
    await load($)
    void $.ui.open({ id: PANE, title: 'NA' })
    void listen($)
    start($, poll($))
    $.clock.every(POLL_MS, () => void poll($).catch(() => undefined))
    $.clock.every(CLEAN_CHECK_MS, () => void cleanQuietly($))

    return next(e)
  })

  on('command.run', { command: 'na' }, async ($, e) => {
    const [verb = '', ...rest] = e.args.trim().split(/\s+/)
    const mode = MODES.find(one => one === verb)
    if (mode) {
      await setMode($, mode)
      return { text: `NA: mode ${mode}.` }
    }
    if (verb === 'pause' || verb === 'resume') {
      await setPaused($, verb === 'pause')
      return { text: verb === 'pause' ? 'NA: đã tạm dừng queue.' : 'NA: queue chạy tiếp.' }
    }
    if (verb === 'add' && rest.length > 0) {
      await submitIdea($, e.args.trim().slice(verb.length))
      return { text: 'NA: đã nhận ý tưởng.' }
    }
    await $.ui.open({ id: PANE, title: 'NA' })
    return {
      text:
        verb === ''
          ? 'Đã mở pane NA.'
          : 'Dùng: /na [claude|normal|idle|pause|resume|add <ý tưởng>]',
    }
  })

  on('tool.run', { tool: 'mcp__na-control__idea_done' }, async ($, e) => {
    const { id, status, note } = e as unknown as {
      id: number
      status: string
      note?: string
    }
    const after = await mutate($, value => {
      if (!value.ideas.some(idea => idea.id === id)) return undefined
      return status === 'blocked'
        ? setIdea(value, id, { status: 'blocked', ...(note ? { note } : {}) })
        : removeIdea(value, id)
    })

    return after
      ? { result: `Ý tưởng #${id}: ${status}.` }
      : { deny: `Không có ý tưởng #${id} trong pane NA.` }
  })

  on('tool.run', { tool: 'mcp__na-control__task_board' }, async ($, e) => {
    const { job, tasks = [] } = e as unknown as {
      job: string
      tasks?: { node: string; title?: string; status?: TaskStatus }[]
    }
    const name = job.trim()
    if (name === '') return { deny: 'Thiếu tên việc.' }
    const changes: { node: number; title?: string; status?: TaskStatus }[] = []
    for (const { node, title, status } of tasks) {
      const number = nodeOf(node)
      if (number === undefined) return { deny: `Số nút không hợp lệ: ${node}. Dùng dạng "n16".` }
      changes.push({
        node: number,
        ...(title === undefined ? {} : { title }),
        ...(status === undefined ? {} : { status }),
      })
    }
    const after = await mutatePlan($, value =>
      clearChanged(changes.length > 0 ? putTasks(value, name, changes) : value, name),
    )
    if (!after.jobs.some(one => one.name === name))
      return { deny: `Chưa có việc ${name}. Gọi với tasks để tạo cây.` }

    return { result: boardText(after, name) }
  })

  on('prompt.submit', async ($, e, next) => {
    const { mode } = await read($, board)
    if (mode === 'idle' && isTyped(e)) {
      if (e.attachments?.length) {
        // The queue holds words alone, so a picture would be lost in it.
        $.ui.toast('NA: tin có tệp đính kèm được gửi thẳng cho Claude, không vào queue.')
      } else if (e.text.trim() !== '') {
        let after: Board | undefined
        try {
          after = await mutate($, value => addIdea(value, e.text.trim()))
        } catch {
          $.ui.toast('NA: không ghi được queue, tin được gửi thẳng cho Claude.')
        }
        if (after) {
          start($, feed($))
          return { drop: `NA idle: đã xếp vào queue #${after.nextId - 1}.` }
        }
      }
    }

    return next({
      ...e,
      context: [
        ...(e.context ?? []),
        modeContext(mode, isTyped(e)),
        ...(isTyped(e) ? childContext(await read($, children)) : []),
      ],
    })
  })

  // The main session hears of a job when it is done or needs the person.
  on('agent.report', async ($, e, next) => {
    const result = await next(e)
    if (!Object.values(await read($, children)).includes(e.agentId)) return result

    return e.status === 'completed' && reportOf(e.text).kind === 'waiting'
      ? { consumed: 'NA: việc còn chờ NA, chưa có gì cần báo' }
      : result
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) isBusy = true

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) {
      isBusy = false
      // After a Stop or an error the person decides what runs next.
      if (e.reason === 'answer')
        start($, flush($).then(() => feed($)))
    } else if (Object.values(await read($, children)).includes(e.agentId)) {
      // The child may have called idea_done with the main session at rest.
      start($, feed($))
    }

    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const elements = $.ui.resolve(e)
    const { Box, Button, Text } = elements
    const Svg = e.surface === 'desktop' && 'Svg' in elements ? elements.Svg : undefined
    const { mode, isPaused, ideas } = await read($, board)
    const link = await read($, relay)
    const live = summarizeRuns(await read($, runs))
    const waiting = await read($, inbox)
    const active = ideas.find(idea => idea.status === 'active')
    const queued = ideas.filter(idea => idea.status === 'queued')
    const blocked = ideas.filter(idea => idea.status === 'blocked')
    const columns = [
      {
        label: 'queue',
        value: `${queued.length} chờ${isPaused ? ' (tạm dừng)' : ''}`,
        sub:
          blocked.length > 0
            ? `${blocked.length} cần bạn quyết`
            : active
              ? `đang làm #${active.id} ${active.text}`
              : {
                  claude: 'Claude tự làm, không qua NA',
                  normal: 'tin gõ vào giao NA ngay',
                  idle: 'tin gõ vào sẽ xếp hàng',
                }[mode],
        isUrgent: blocked.length > 0,
      },
      {
        label: 'NA đang chạy',
        value: String(live.length),
        sub: live[0] ?? 'không có run nào',
        isUrgent: false,
      },
      {
        label: 'relay',
        value: { listening: 'đang nghe', starting: 'đang mở', error: 'lỗi' }[link.status],
        sub:
          link.status === 'error'
            ? (link.note ?? 'tự thử lại')
            : waiting.length > 0
              ? `${waiting.length} tin chờ Claude`
              : 'không có tin chờ',
        isUrgent: link.status === 'error',
      },
    ]

    return (
      <Box flexDirection="column" width={Svg ? undefined : e.props.bodyColumns}>
        <Box alignItems="center" gap={1}>
          {MODES.map(one => (
            <Button
              key={`mode-${one}`}
              label={one}
              {...(one === mode
                ? { variant: 'primary' as const }
                : { plain: true as const, dimColor: true })}
              onPress={() => start($, setMode($, one))}
            />
          ))}
          <Box flexGrow={1} />
          <Button
            key="pause"
            plain
            label={isPaused ? 'Chạy tiếp' : 'Tạm dừng'}
            onPress={() => start($, setPaused($, !isPaused))}
          />
          <Button
            key="queue"
            plain
            label="Queue"
            onPress={() => start($, $.ui.open({ id: PANE, title: 'NA' }))}
          />
        </Box>
        {Svg && (
          <Box overflow="hidden" marginY={0.5}>
            <Svg source={RULE_SVG} alt="" width={RULE_PX} height={1} />
          </Box>
        )}
        <Box>
          {columns.map(({ label, value, sub, isUrgent }) => (
            <Box
              key={`stat-${label}`}
              flexDirection="column"
              width="33%"
              paddingRight={2}
              overflow="hidden"
            >
              <Text dimColor>{label}</Text>
              <Text bold color={isUrgent ? COLORS.urgent : undefined}>
                {value}
              </Text>
              <Text dimColor wrap="truncate-end">
                {sub.replace(/\s+/g, ' ')}
              </Text>
            </Box>
          ))}
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const elements = $.ui.resolve(e)
    const { Box, Button, Text } = elements
    // The terminal's table names an Svg it does not draw.
    const Svg = e.surface === 'desktop' && 'Svg' in elements ? elements.Svg : undefined
    const { mode, isPaused, ideas } = await read($, board)
    const link = await read($, relay)
    const all = await read($, runs)
    const tasks = await read($, plan)
    const live = summarizeRuns(otherRuns(tasks.jobs, all))
    const folds = await read($, view)
    const fold = (change: (value: View) => View) => start($, update($, view, change))
    const waiting = await read($, inbox)
    const { accent, muted, urgent } = COLORS

    const icon = (name: Icon, color: string, width = ROW_PX) =>
      Svg ? (
        <Svg source={iconSvg(name, color, width)} alt="" width={width} height={ROW_PX} />
      ) : (
        <Text color={color}>{GLYPHS[name]} </Text>
      )
    /** A borderless icon; `hint` shows its words while it is hovered. */
    const tool = (key: string, name: Icon, label: string, onPress: () => void) => (
      <Box
        key={`${key}-box`}
        alignItems="center"
        flexShrink={0}
        hover={{ scope: key, backgroundColor: COLORS.hover }}
      >
        {Svg ? (
          <Button key={key} plain label={label} onPress={onPress}>
            <Box alignItems="center">{icon(name, muted)}</Box>
          </Button>
        ) : (
          <Button key={key} plain dimColor label={label} onPress={onPress} />
        )}
      </Box>
    )
    /** The words of a row's icons, one at a time, beside them. */
    const hint = (key: string, label: string) =>
      Svg && (
        <Box display="none" flexShrink={0} hover={{ scope: key, display: 'flex' }}>
          <Text color={muted}>{label}</Text>
        </Box>
      )
    const rule = () =>
      Svg && (
        <Box overflow="hidden">
          <Svg source={RULE_SVG} alt="" width={RULE_PX} height={1} />
        </Box>
      )
    const heading = (left: string, right: string) => (
      <Box flexDirection="column">
        <Box justifyContent="space-between" paddingX={1}>
          <Text color={muted}>{left}</Text>
          <Text color={muted}>{right}</Text>
        </Box>
        {rule()}
      </Box>
    )
    const empty = (text: string) => (
      <Box paddingX={1}>
        <Text color={muted}>{text}</Text>
      </Box>
    )
    /** One count with its − and +, which stop at the count's limits. */
    const stepper = (
      key: string,
      label: string,
      kind: keyof Counts,
      count: number,
      onStep: (step: number) => void,
    ) => (
      <Box key={key} alignItems="center" flexShrink={0} gap={Svg ? 0.5 : 1}>
        <Text color={muted}>{label}</Text>
        <Button
          key={`${key}-less`}
          plain
          label="−"
          dimColor={count <= LIMITS[kind].min}
          onPress={() => onStep(-1)}
        />
        <Text bold>{String(count)}</Text>
        <Button
          key={`${key}-more`}
          plain
          label="+"
          dimColor={count >= LIMITS[kind].max}
          onPress={() => onStep(1)}
        />
      </Box>
    )
    const tones = { idle: muted, live: accent, blocked: urgent } as const
    const states = {
      queued: { name: 'clock', color: muted, text: 'chờ' },
      active: { name: 'spin', color: accent, text: 'đang làm' },
      blocked: { name: 'alert', color: urgent, text: 'cần bạn quyết' },
    } as const
    /** A leaf; pressing it shows or hides the steppers of its counts. */
    const card = (job: Job, { task, progress }: Card) => {
      const key = `${job.name}-n${task.node}`
      const group = `card-${key}`.slice(0, 64)
      const counts = countsOf(tasks, task)
      const isPassed = task.status === 'passed'
      const step = (kind: keyof Counts, label: string) =>
        stepper(`${kind}-${key}`, label, kind, counts[kind], by =>
          start($, mutatePlan($, value => stepTask(value, job.name, task.node, kind, by))),
        )
      const words = (
        <Box flexDirection="column">
          <Box justifyContent="space-between" gap={1}>
            <Text color={muted}>n{task.node}</Text>
            {progress.text && (
              <Box alignItems="center" flexShrink={0}>
                {progress.kind === 'live' && icon('spin', accent)}
                <Text color={tones[progress.kind]}>{progress.text}</Text>
              </Box>
            )}
          </Box>
          <Text>{task.title}</Text>
          {!isPassed && folds.card !== key && (
            <Text color={muted}>
              {`${counts.agents} làm · ${counts.reviewers} review`}
            </Text>
          )}
        </Box>
      )
      return (
        <Box
          key={`card-${key}`}
          flexDirection="column"
          flexShrink={0}
          borderStyle="round"
          borderColor={progress.kind === 'idle' ? COLORS.edge : tones[progress.kind]}
          paddingX={1}
          hover={{ scope: group, backgroundColor: COLORS.hover }}
        >
          <Box gap={1} alignItems="flex-start">
            <Box flexDirection="column" flexGrow={1} flexShrink={1}>
              {isPassed ? (
                words
              ) : (
                <Button
                  key={`open-${key}`}
                  plain
                  onPress={() => fold(value => ({ ...value, card: value.card === key ? '' : key }))}
                >
                  {words}
                </Button>
              )}
            </Box>
            {/* Its place is kept, so the words do not move when it appears. */}
            <Box flexShrink={0} {...(Svg ? { width: 3 } : {})}>
              <Box {...(Svg ? { display: 'none', hover: { scope: group, display: 'flex' } } : {})}>
                {tool(`delete-${key}`, 'close', `Xóa n${task.node}`, () =>
                  start($, mutatePlan($, value => removeTask(value, job.name, task.node))),
                )}
              </Box>
            </Box>
          </Box>
          {!isPassed && folds.card === key && (
            <Box columnGap={1} flexWrap="wrap">
              {step('agents', 'Làm')}
              {step('reviewers', 'Review')}
            </Box>
          )}
        </Box>
      )
    }
    /** Equal columns side by side; stacked, without the empty ones, where they do not fit. */
    const kanban = (job: Job) => {
      const columns = columnsOf(job, all)
      // The board's padding and the gaps between columns are not theirs to share.
      const share = Math.floor((e.props.bodyColumns - 2 - (columns.length - 1)) / columns.length)
      const isRow = share >= COLUMN_MIN
      return (
        <Box
          flexDirection={isRow ? 'row' : 'column'}
          alignItems={isRow ? 'flex-start' : 'stretch'}
          paddingX={1}
          gap={1}
        >
          {columns
            .filter(({ cards }) => isRow || cards.length > 0)
            .map(({ id, title, cards }) => (
              <Box
                key={`column-${job.name}-${id}`}
                flexDirection="column"
                flexShrink={0}
                gap={Svg ? 0.5 : 0}
                {...(isRow ? { width: share } : {})}
              >
                <Text color={muted}>
                  <Text bold>{title}</Text> {String(cards.length)}
                </Text>
                {cards.map(one => card(job, one))}
              </Box>
            ))}
        </Box>
      )
    }
    const ideaRow = ({ id, text, status, note }: Idea) => {
      const state = states[status]
      const again = status === 'active' ? 'Trả lại queue' : 'Chạy ngay'
      const againKey = `${status === 'active' ? 'requeue' : 'run'}-${id}`
      const end = status === 'active' ? 'Xong' : 'Xóa'
      return (
        <Box
          key={`row-${id}`}
          flexDirection="column"
          backgroundColor={status === 'active' ? COLORS.active : undefined}
          hover={{ backgroundColor: COLORS.hover }}
        >
          <Box alignItems="center">
            {icon(state.name, state.color, LEAD_PX)}
            <Box flexGrow={1} flexShrink={1}>
              <Text>
                <Text color={muted}>#{id}</Text> {text}
              </Text>
            </Box>
            <Box alignItems="center" flexShrink={0} gap={1} marginLeft={1}>
              {hint(againKey, again)}
              {hint(`remove-${id}`, end)}
              <Text color={state.color}>{state.text}</Text>
              <Box alignItems="center" gap={Svg ? 0 : 1}>
                {tool(againKey, status === 'active' ? 'undo' : 'play', again, () =>
                  start(
                    $,
                    status === 'active'
                      ? mutate($, value => setIdea(value, id, { status: 'queued' }))
                      : handOver($, id),
                  ),
                )}
                {tool(`remove-${id}`, status === 'active' ? 'check' : 'close', end, () =>
                  start($, mutate($, value => removeIdea(value, id)).then(() => feed($))),
                )}
              </Box>
            </Box>
          </Box>
          {note && (
            <Box paddingX={1} paddingBottom={0.5}>
              <Text color={urgent}>{note}</Text>
            </Box>
          )}
        </Box>
      )
    }
    // What waits for the person is listed once, above all else.
    const blockedIdeas = ideas.filter(idea => idea.status === 'blocked')
    const blockedTasks = tasks.jobs.flatMap(job =>
      job.tasks.filter(task => task.status === 'blocked').map(task => ({ job, task })),
    )
    const blocked = blockedIdeas.length + blockedTasks.length
    const queue = [
      ...ideas.filter(idea => idea.status === 'active'),
      ...ideas.filter(idea => idea.status === 'queued'),
    ]
    const shown = folds.isQueueFull ? queue : queue.slice(0, QUEUE_SHORT)

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Box alignItems="center">
            {icon('bot', e.props.isFocused ? accent : muted, LEAD_PX)}
            <Text bold={e.props.isFocused} color={e.props.isFocused ? accent : muted}>
              NA
            </Text>
          </Box>
          <Box alignItems="center">
            {icon('relay', link.status === 'error' ? urgent : muted, LEAD_PX)}
            <Text color={link.status === 'error' ? urgent : muted}>
              Relay{' '}
              {link.status === 'listening'
                ? 'đang nghe'
                : link.status === 'starting'
                  ? 'đang khởi động'
                  : 'lỗi, tự thử lại'}
            </Text>
            <Box flexGrow={1} />
            <Box flexShrink={1} paddingRight={1}>
              <Text color={muted} wrap="truncate-end">
                {waiting.length > 0
                  ? `${waiting.length} tin chờ Claude`
                  : mode !== 'idle'
                    ? { claude: 'Claude tự làm', normal: 'Giao ngay' }[mode]
                    : isPaused
                      ? 'Queue đang dừng'
                      : 'Lần lượt khi rảnh'}
              </Text>
            </Box>
          </Box>
          {link.status === 'error' && link.note && (
            <Box paddingX={1}>
              <Text color={muted}>{link.note}</Text>
            </Box>
          )}
        </Box>
        {blocked > 0 && (
          <Box key="needs-you" flexDirection="column">
            {heading(`Cần bạn quyết (${blocked})`, 'Trả lời ở ô chat')}
            {blockedTasks.map(({ job, task }) => (
              <Box key={`blocked-${job.name}-n${task.node}`} alignItems="center">
                {icon('alert', urgent, LEAD_PX)}
                <Box flexGrow={1} flexShrink={1}>
                  <Text>
                    <Text color={muted}>
                      {job.name} · n{task.node}
                    </Text>{' '}
                    {task.title}
                  </Text>
                </Box>
              </Box>
            ))}
            {blockedIdeas.map(ideaRow)}
          </Box>
        )}
        <Box flexDirection="column">
          {heading('Task đã chia', `${tasks.jobs.length} việc`)}
          <Box paddingX={1} gap={2} flexWrap="wrap">
            <Text color={muted}>Mặc định</Text>
            {stepper('default-agents', 'NA làm', 'agents', tasks.defaults.agents, step =>
              start($, mutatePlan($, value => stepDefault(value, 'agents', step))),
            )}
            {stepper('default-reviewers', 'NA review', 'reviewers', tasks.defaults.reviewers, step =>
              start($, mutatePlan($, value => stepDefault(value, 'reviewers', step))),
            )}
          </Box>
          {tasks.jobs.length === 0 && empty('Claude chia việc cho NA thì bảng task hiện ở đây.')}
          {summariesOf(tasks.jobs, all).map(({ job, text, kind, isOpen: isFirst }) => {
            const isOpen = folds.jobs[job.name] ?? isFirst
            return (
              <Box key={`job-${job.name}`} flexDirection="column" paddingBottom={isOpen ? 1 : 0}>
                <Box
                  alignItems="center"
                  paddingX={1}
                  gap={1}
                  hover={{ backgroundColor: COLORS.hover }}
                >
                  <Box flexGrow={1} flexShrink={1} columnGap={1} flexWrap="wrap">
                    <Button
                      key={`fold-${job.name}`}
                      plain
                      label={`${isOpen ? '▾' : '▸'} ${job.name}`}
                      onPress={() =>
                        fold(value => ({
                          ...value,
                          jobs: { ...value.jobs, [job.name]: !isOpen },
                        }))
                      }
                    />
                    <Text color={tones[kind]}>{text}</Text>
                  </Box>
                  {job.changed.length > 0 && (
                    <Button
                      key={`apply-${job.name}`}
                      label="Báo Claude áp dụng"
                      onPress={() => start($, applyCounts($, job.name))}
                    />
                  )}
                  {hint(`drop-${job.name}`, 'Xóa khỏi danh sách')}
                  {tool(`drop-${job.name}`, 'close', 'Xóa khỏi danh sách', () =>
                    start($, mutatePlan($, value => removeJob(value, job.name))),
                  )}
                </Box>
                {isOpen && kanban(job)}
              </Box>
            )
          })}
        </Box>
        {live.length > 0 && (
          <Box flexDirection="column">
            {heading(`NA khác đang chạy, mọi phiên (${live.length})`, 'Tiến độ')}
            {live.slice(0, 20).map(line => {
              const [name, progress = ''] = line.split(' · ')
              return (
                <Box key={`live-${name}`} alignItems="center" hover={{ backgroundColor: COLORS.hover }}>
                  {icon('spin', accent, LEAD_PX)}
                  <Box flexGrow={1} flexShrink={1} overflow="hidden">
                    <Text wrap="truncate-end">{name}</Text>
                  </Box>
                  <Box flexShrink={0} marginLeft={1} paddingRight={1}>
                    <Text color={muted}>{progress}</Text>
                  </Box>
                </Box>
              )
            })}
          </Box>
        )}
        <Box flexDirection="column">
          {heading(`Queue (${queue.length})`, 'Trạng thái')}
          {queue.length === 0 && empty('Bật idle rồi gõ vào ô chat để xếp hàng.')}
          {shown.map(ideaRow)}
          {queue.length > QUEUE_SHORT && (
            <Box paddingX={1}>
              <Button
                key="queue-more"
                plain
                dimColor
                label={folds.isQueueFull ? 'Thu gọn' : `Xem thêm ${queue.length - QUEUE_SHORT}`}
                onPress={() => fold(value => ({ ...value, isQueueFull: !value.isQueueFull }))}
              />
            </Box>
          )}
        </Box>
      </Box>
    )
  })
}
