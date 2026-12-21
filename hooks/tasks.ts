import type { Counts, Job, Plan, Run, Task, TaskStatus } from '../types'

export const EMPTY_PLAN: Plan = { defaults: { agents: 1, reviewers: 5 }, jobs: [] }

/** How far each count may go. The review has five parts, so five reviewers. */
export const LIMITS = {
  agents: { min: 1, max: 8 },
  reviewers: { min: 0, max: 5 },
} as const

const MAX_JOBS = 10
export const STATUSES = ['todo', 'passed', 'blocked'] as const satisfies readonly TaskStatus[]

/** What Claude is told wherever it may be about to hand work to NA. */
export const BOARD_RULE =
  'Chia cây xong thì gọi tool task_board để hiện bảng task trong pane; gọi lại nó trước mỗi lần giao lá hoặc mở review, vì người dùng chỉnh số NA và số review ở đó.'

const clamp = (kind: keyof Counts, count: number) =>
  Math.min(LIMITS[kind].max, Math.max(LIMITS[kind].min, count))

export const countsOf = (plan: Plan, task: Task): Counts => ({
  agents: task.agents ?? plan.defaults.agents,
  reviewers: task.reviewers ?? plan.defaults.reviewers,
})

/** `n16` as 16; undefined for anything that is no node of a tree. */
export const nodeOf = (name: unknown): number | undefined => {
  const digits = typeof name === 'string' ? /^n([1-9]\d{0,8})$/.exec(name)?.[1] : undefined
  return digits === undefined ? undefined : Number(digits)
}

// A node's binary digits spell its path from the root, so a parent's are the
// start of its children's.
const path = (node: number) => node.toString(2)

/** Deleted tasks still count, so a merge does not turn into a leaf. */
export const isLeaf = (job: Job, node: number): boolean =>
  ![...job.tasks, ...(job.removed ?? [])].some(task => task.node !== node && path(task.node).startsWith(path(node)))

const isDone = (job: Job): boolean =>
  job.tasks.length > 0 && job.tasks.every(task => task.status === 'passed')

/** Drops the oldest finished jobs over the limit; unfinished ones always stay. */
const trim = (jobs: Job[]): Job[] => {
  const over = Math.max(0, jobs.length - MAX_JOBS)
  // The first is the job being added.
  const old = new Set(jobs.slice(1).filter(isDone).reverse().slice(0, over))
  return jobs.filter(job => !old.has(job))
}

/** Adds a job or changes its tasks; counts the person set are kept. Only a title brings back a deleted task. */
export const putTasks = (
  plan: Plan,
  name: string,
  changes: { node: number; title?: string; status?: TaskStatus }[],
): Plan => {
  const held = plan.jobs.find(job => job.name === name)
  const tasks = new Map((held?.tasks ?? []).map(task => [task.node, task]))
  const removed = new Map((held?.removed ?? []).map(task => [task.node, task]))
  for (const { node, title, status } of changes) {
    if (removed.has(node) && title === undefined) continue
    removed.delete(node)
    const old = tasks.get(node) ?? { node, title: '', status: 'todo' as const }
    tasks.set(node, {
      ...old,
      ...(title === undefined ? {} : { title }),
      ...(status === undefined ? {} : { status }),
    })
  }
  const job: Job = {
    name,
    tasks: [...tasks.values()],
    changed: held?.changed ?? [],
    removed: [...removed.values()],
  }
  return {
    ...plan,
    jobs: held
      ? plan.jobs.map(one => (one.name === name ? job : one))
      : trim([job, ...plan.jobs]),
  }
}

export const removeJob = (plan: Plan, name: string): Plan => ({
  ...plan,
  jobs: plan.jobs.filter(job => job.name !== name),
})

/** Deletes one task; Claude has to hear of it only if it was still to do. */
export const removeTask = (plan: Plan, name: string, node: number): Plan => ({
  ...plan,
  jobs: plan.jobs.map(job => {
    const task = job.tasks.find(one => one.node === node)
    if (job.name !== name || !task) return job
    const changed = job.changed.filter(one => one !== node)
    return {
      ...job,
      tasks: job.tasks.filter(one => one !== task),
      changed: task.status === 'passed' ? changed : [...changed, node],
      removed: [...(job.removed ?? []), task],
    }
  }),
})

export const stepDefault = (plan: Plan, kind: keyof Counts, step: number): Plan => ({
  ...plan,
  defaults: { ...plan.defaults, [kind]: clamp(kind, plan.defaults[kind] + step) },
})

export const stepTask = (
  plan: Plan,
  name: string,
  node: number,
  kind: keyof Counts,
  step: number,
): Plan => ({
  ...plan,
  jobs: plan.jobs.map(job =>
    job.name === name
      ? {
          ...job,
          changed: [...job.changed.filter(one => one !== node), node],
          tasks: job.tasks.map(task =>
            task.node === node
              ? { ...task, [kind]: clamp(kind, countsOf(plan, task)[kind] + step) }
              : task,
          ),
        }
      : job,
  ),
})

/** Notes that Claude has now been given the job's counts. */
export const clearChanged = (plan: Plan, name: string): Plan => ({
  ...plan,
  jobs: plan.jobs.map(job => (job.name === name ? { ...job, changed: [] } : job)),
})

export const COLUMNS = [
  { id: 'todo', title: 'Chờ làm' },
  { id: 'work', title: 'Đang làm' },
  { id: 'review', title: 'Review' },
  { id: 'passed', title: 'Đạt' },
] as const

/** `text` says what the column alone does not. */
export type Progress = {
  column: (typeof COLUMNS)[number]['id']
  text?: string
  kind: 'idle' | 'live' | 'blocked'
}

const RUN_TAIL = /^(?:-a\d+)?(?:-f(\d+))?(-r\d+)?$/

/** The fix round and review part of a run's name; null for another task's run. */
const partsOf = (job: Job, node: number, run: string) => {
  const start = `${job.name}-n${node}`
  return run.startsWith(start) ? RUN_TAIL.exec(run.slice(start.length)) : null
}

/** Where a task stands: Claude's word for the end, NA's runs until then. */
export const progressOf = (job: Job, task: Task, runs: Run[]): Progress => {
  if (task.status === 'passed') return { column: 'passed', kind: 'idle' }
  if (task.status === 'blocked')
    return { column: 'review', text: 'cần bạn quyết', kind: 'blocked' }
  let round = 0
  let found = false
  const work = { live: 0, all: 0 }
  let review = { live: 0, all: 0 }
  for (const { name, isLive } of runs) {
    const parts = partsOf(job, task.node, name)
    if (!parts) continue
    found = true
    const at = Number(parts[1] ?? 0)
    if (parts[2] === undefined) {
      work.all += 1
      if (isLive) work.live += 1
    } else if (at >= round) {
      // Only the newest round of reviews counts.
      if (at > round) review = { live: 0, all: 0 }
      round = at
      review.all += 1
      if (isLive) review.live += 1
    }
  }
  if (work.live > 0) return { column: 'work', text: `${work.live} NA`, kind: 'live' }
  if (review.live > 0)
    return { column: 'review', text: `xong ${review.all - review.live}/${review.all}`, kind: 'live' }
  if (found) return { column: 'review', text: 'chờ Claude', kind: 'idle' }
  return { column: 'todo', kind: 'idle' }
}

export type Card = { task: Task; progress: Progress }

/** The board's leaves by column; the merges are Claude's and only counted. */
export const columnsOf = (job: Job, runs: Run[]) => {
  const cards = job.tasks
    .filter(task => isLeaf(job, task.node))
    .map((task): Card => ({ task, progress: progressOf(job, task, runs) }))
    .sort((a, b) => (path(a.task.node) < path(b.task.node) ? -1 : 1))
  return COLUMNS.map(column => ({
    ...column,
    cards: cards.filter(card => card.progress.column === column.id),
  }))
}

const ownsRun = (job: Job, run: Run) =>
  job.tasks.some(task => partsOf(job, task.node, run.name) !== null)

/** Runs that no job on the board shows. */
export const otherRuns = (jobs: Job[], runs: Run[]): Run[] =>
  runs.filter(run => !jobs.some(job => ownsRun(job, run)))

export type Summary = { job: Job; text: string; kind: Progress['kind']; isOpen: boolean }

/** One line per job, the running ones first; without any, the newest unfinished one opens. */
export const summariesOf = (jobs: Job[], runs: Run[]): Summary[] => {
  const lines = jobs.map(job => {
    const live = runs.filter(run => run.isLive && ownsRun(job, run)).length
    const isBlocked = job.tasks.some(task => task.status === 'blocked')
    const share = (label: string, tasks: Task[]) =>
      tasks.length > 0
        ? [`${label} ${tasks.filter(task => task.status === 'passed').length}/${tasks.length}`]
        : []
    const text = isDone(job)
      ? 'xong'
      : [
          ...share('đạt', job.tasks.filter(task => isLeaf(job, task.node))),
          ...share('gộp', job.tasks.filter(task => !isLeaf(job, task.node))),
          ...(live > 0 ? [`${live} NA đang chạy`] : []),
          ...(isBlocked ? ['cần bạn quyết'] : []),
        ].join(' · ')
    const kind = isBlocked ? 'blocked' : live > 0 ? 'live' : 'idle'
    return { job, text, kind, isOpen: live > 0 } as const
  })
  const isRunning = lines.some(line => line.isOpen)
  const next = isRunning ? undefined : lines.find(line => !isDone(line.job))
  return [...lines.filter(line => line.isOpen), ...lines.filter(line => !line.isOpen)].map(
    line => ({ ...line, isOpen: line.isOpen || line.job === next?.job }),
  )
}

const line = (plan: Plan, task: Task) => {
  const { agents, reviewers } = countsOf(plan, task)
  return `n${task.node}${task.title ? ` (${task.title})` : ''}: ${agents} NA làm, ${reviewers} NA review`
}

const HOW =
  'Nhiều hơn 1 NA làm: tách lá thành từng ấy phần độc lập, không đụng chung file, tên run <việc>-n16-a1, -a2…; không tách được đủ thì giao ít hơn và nói rõ. ' +
  'Ít hơn 5 NA review: chia đủ 5 mục soát cho từng ấy reviewer; 0 thì Claude tự soát. Không dừng run đang chạy.'

/** The unfinished tasks the person deleted, told apart from ones merely tidied away. */
const removedLines = (job: Job, isShown: (node: number) => boolean = () => true): string[] => {
  const gone = (job.removed ?? []).filter(task => task.status !== 'passed' && isShown(task.node))
  if (gone.length === 0) return []
  const names = gone.map(({ node, title }) => `n${node}${title ? ` (${title})` : ''}`)
  return [`Người dùng đã xóa: ${names.join(', ')}. Không giao, không review; nút cha gộp phần còn lại.`]
}

/** The unfinished leaves of a job with the counts to use, for Claude. */
export const boardText = (plan: Plan, name: string): string => {
  const job = plan.jobs.find(one => one.name === name)
  const open = job?.tasks.filter(task => task.status !== 'passed' && isLeaf(job, task.node)) ?? []
  return [
    ...(open.length > 0
      ? [`Việc ${name}, số NA người dùng đặt cho từng lá:`, ...open.map(task => `- ${line(plan, task)}`)]
      : [`Việc ${name}: không còn lá nào chưa đạt.`]),
    ...(job ? removedLines(job) : []),
    ...(open.length > 0 ? [HOW] : []),
  ].join('\n')
}

export const changedText = (plan: Plan, job: Job): string => {
  const isChanged = (node: number) => job.changed.includes(node)
  return [
    `Người dùng vừa chỉnh bảng task của việc ${job.name} trong pane NA:`,
    ...job.tasks.filter(task => isChanged(task.node)).map(task => `- ${line(plan, task)}`),
    ...removedLines(job, isChanged),
    `Áp dụng ngay cho phần chưa chạy. ${HOW}`,
  ].join('\n')
}
