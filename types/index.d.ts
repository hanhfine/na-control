/** `claude`: Claude works alone. The other two hand the work to NA. */
export type Mode = 'claude' | 'normal' | 'idle'

export type Idea = {
  id: number
  text: string
  status: 'queued' | 'active' | 'blocked'
  note?: string
}

/** What one project keeps across sessions, in `$.store`. */
export type Board = {
  mode: Mode
  isPaused: boolean
  nextId: number
  ideas: Idea[]
}

export type Relay = { status: 'starting' | 'listening' | 'error'; note?: string }

declare module 'claude-code' {
  interface PluginState {
    'na-control': {
      board: Shaped<Board>
      relay: Shaped<Relay>
      runs: Shaped<string[]>
      inbox: Shaped<string[]>
    }
  }
}
