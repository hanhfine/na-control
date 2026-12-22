/** `claude`: Claude works alone. The other two hand the work to NA. */
export type Mode = 'claude' | 'normal' | 'idle'

export type Idea = {
  id: number
  text: string
  status: 'queued' | 'active' | 'blocked'
  note?: string
}

/** The mode and queue every session of a project shares, in `$.store`. */
export type Board = {
  mode: Mode
  isPaused: boolean
  nextId: number
  ideas: Idea[]
}

/** How many NA agents work on a leaf, and how many review it. */
export type Counts = { agents: number; reviewers: number }

export type TaskStatus = 'todo' | 'passed' | 'blocked'

/** One node of the tree Claude split a job into; no count means the default. */
export type Task = Partial<Counts> & { node: number; title: string; status: TaskStatus }

/**
 * `changed`: nodes the person set or deleted since Claude last read them.
 * `removed`: tasks the person deleted; absent until the first one.
 */
export type Job = { name: string; tasks: Task[]; changed: number[]; removed?: Task[] }

/** The jobs of one session, newest first, in `$.store`. */
export type Plan = { defaults: Counts; jobs: Job[] }

/** What the person folded or unfolded in the pane; a job not named here follows the default. */
export type View = { jobs: Record<string, boolean>; card: string; isQueueFull: boolean }

export type Run = { name: string; status: string; isLive: boolean }

export type Relay = { status: 'starting' | 'listening' | 'error'; note?: string }

declare module 'claude-code' {
  interface PluginState {
    'na-control': {
      board: Shaped<Board>
      relay: Shaped<Relay>
      plan: Shaped<Plan>
      view: Shaped<View>
      runs: Shaped<Run[]>
      inbox: Shaped<string[]>
      children: Shaped<Record<string, string>>
    }
  }
}
