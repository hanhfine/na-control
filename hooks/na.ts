import type { Board, Idea, Mode, Run } from '../types'
import { BOARD_RULE } from './tasks'

export const MODES = ['claude', 'normal', 'idle'] as const satisfies readonly Mode[]

export const EMPTY_BOARD: Board = {
  mode: 'normal',
  isPaused: false,
  nextId: 1,
  ideas: [],
}

const FINISHED = new Set(['done', 'failed', 'cancelled', 'canceled', 'stopped', 'incomplete'])

export const addIdea = (board: Board, text: string): Board => ({
  ...board,
  nextId: board.nextId + 1,
  ideas: [...board.ideas, { id: board.nextId, text, status: 'queued' }],
})

export const setIdea = (
  board: Board,
  id: number,
  change: Pick<Idea, 'status' | 'note'>,
): Board => ({
  ...board,
  ideas: board.ideas.map(idea =>
    idea.id === id ? { id, text: idea.text, ...change } : idea,
  ),
})

export const removeIdea = (board: Board, id: number): Board => ({
  ...board,
  ideas: board.ideas.filter(idea => idea.id !== id),
})

/**
 * Whether a prompt is the person's own message, which idle mode queues. A slash
 * command runs, and an event the desktop app sends as the host's turn passes.
 */
export const isTyped = (prompt: {
  text: string
  command?: unknown
  isMeta?: true
  origin: { kind: string }
}): boolean =>
  ['composer', 'bridge', 'sdk'].includes(prompt.origin.kind) &&
  prompt.command === undefined &&
  !prompt.isMeta &&
  !/^\s*($|\/|<[a-z-]+-event\b)/.test(
    prompt.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ''),
  )

/** The idea to hand over by itself: idle mode only, one at a time. */
export const nextIdea = (board: Board): Idea | undefined =>
  board.mode === 'idle' &&
  !board.isPaused &&
  !board.ideas.some(idea => idea.status === 'active')
    ? board.ideas.find(idea => idea.status === 'queued')
    : undefined

/** What Claude is told with each prompt; only the person's own takes orders. */
export const modeContext = (mode: Mode, isOwn: boolean): string => {
  const now = `Mode NA hiện tại: ${mode}.`
  if (!isOwn) return now
  return mode === 'claude'
    ? `${now} Claude tự xử lý tin này, không giao việc mới cho NA. Cây NA đang chạy dở vẫn theo quy trình.`
    : `${now} Tự động làm việc trong tin này theo quy trình NA trong CLAUDE.md, priority "${mode}", không cần hỏi lại có dùng NA không. ${BOARD_RULE}`
}

export const ideaPrompt = (idea: Idea, mode: Mode): string =>
  [
    `Ý tưởng #${idea.id} người dùng gõ vào ô chat, lấy từ queue NA (mode ${mode}):`,
    '',
    idea.text,
    '',
    mode === 'claude'
      ? 'Claude tự làm, không giao NA.'
      : `Làm theo quy trình NA trong CLAUDE.md: spec ngắn, chia cây, giao lá cho NA với priority "${mode}". ${BOARD_RULE}`,
    `Xong hết thì gọi tool idea_done của na-control với id ${idea.id}, status "done"; cần người dùng quyết thì status "blocked" kèm note.`,
  ].join('\n')

/** The runs in `aaa agent list`, newest first; of one name, the newest. */
export const parseRuns = (stdout: string): Run[] => {
  const runs = new Map<string, Run>()
  for (const line of stdout.split('\n')) {
    const cells = line.trim().split(/\s{2,}/)
    const [id, status] = cells
    if (!id?.startsWith('ag-') || status === undefined) continue
    const name = cells.length > 5 ? cells.slice(5).join(' ') : id
    if (!runs.has(name)) runs.set(name, { name, status, isLive: !FINISHED.has(status) })
  }

  return [...runs.values()]
}

/**
 * One line per unfinished run, a task's reviewers (`<task>-r1` to `-r5`)
 * counted together.
 */
export const summarizeRuns = (runs: Run[]): string[] => {
  const lines: string[] = []
  const reviews = new Map<string, { done: number; live: number }>()
  for (const { name, status, isLive } of runs) {
    const review = /^(.+)-r[1-5]$/.exec(name)
    if (review?.[1] !== undefined) {
      const count = reviews.get(review[1]) ?? { done: 0, live: 0 }
      if (isLive) count.live += 1
      else count.done += 1
      reviews.set(review[1], count)
    } else if (isLive) {
      lines.push(`${name} · ${status}`)
    }
  }
  for (const [task, { done, live }] of reviews)
    if (live > 0) lines.push(`${task} · review ${done}/${done + live}`)

  return lines
}
