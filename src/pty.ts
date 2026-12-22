import XTermPkg from "@xterm/headless"
import type { PtySession, SessionKind } from "./types"
import { conversationExists } from "./persistence"
import { config } from "./config"

const { Terminal: XTerm } = XTermPkg as any

export const ptySessions = new Map<number, PtySession>()
// Per-session extra env vars, merged over process.env at spawn. In-memory only
// (not persisted) — added via the env modal, applied on the next (re)spawn.
export const sessionEnv = new Map<number, Record<string, string>>()
export const pinnedToBottom = new Set<number>()
// True while a session's PTY is actively streaming output (Claude generating,
// or its TUI spinner still animating). Drives the tab spinner.
export const activity = new Map<number, boolean>()
// True once a session has been silent long enough (or rang the bell) that its
// turn is finished and it's awaiting your input — as opposed to a brief pause
// mid-task. This is the "waiting for input" vs "still working" distinction.
export const waiting = new Map<number, boolean>()
// True when a session entered the waiting state while you were looking at a
// DIFFERENT tab — i.e. it wants your attention. Cleared by setVisibleSessions.
export const attention = new Map<number, boolean>()
// Sessions whose process was stopped for being idle in the background (see
// hibernateStale). The tab stays; revisiting it respawns with --resume.
export const hibernated = new Set<number>()
// Last moment each live session showed output or was on screen — the clock
// hibernation measures staleness against.
const lastActive = new Map<number, number>()
const idleTimers = new Map<number, ReturnType<typeof setTimeout>>()
const waitingTimers = new Map<number, ReturnType<typeof setTimeout>>()

// The sessions currently painted on screen — one normally, two while a split
// pane is open. A session that finishes its turn while on screen isn't
// "unseen", so it never raises an attention flag.
let visibleIds = new Set<number>()

// Called by the UI whenever the set of on-screen sessions changes. Becoming
// visible also acknowledges (clears) a session's pending attention flag.
export function setVisibleSessions(ids: number[]) {
  // Leaving the screen restarts the staleness clock: a tab you just looked
  // away from is not stale, however long ago it last printed.
  const now = Date.now()
  for (const id of visibleIds) lastActive.set(id, now)
  visibleIds = new Set(ids)
  for (const id of ids) attention.delete(id)
}

// Silence before the streaming spinner stops, and the (longer) sustained
// silence before we treat a turn as finished/awaiting input. waitingMs must
// exceed the ~1s cadence of Claude's "esc to interrupt" timer so a long tool
// call isn't mistaken for a finished turn.
const IDLE_MS = config.timing.idleMs
const WAITING_MS = config.timing.waitingMs

// Fired when a session finishes a turn. The UI uses this to recompute anything
// that can only have changed while claude was working — the git worktree state,
// which is too expensive to poll.
type WaitingListener = (id: number) => void
const waitingListeners = new Set<WaitingListener>()
export function onSessionWaiting(fn: WaitingListener): () => void {
  waitingListeners.add(fn)
  return () => waitingListeners.delete(fn)
}

// Enter the "waiting for input" state: turn finished, flag attention if the
// tab isn't in view. Called from the sustained-idle timer and on the bell.
function markWaiting(id: number, onUpdate: () => void) {
  if (waiting.get(id)) return
  waiting.set(id, true)
  if (!visibleIds.has(id)) attention.set(id, true)
  for (const fn of waitingListeners) fn(id)
  onUpdate()
}

interface SpawnOpts {
  claudeSessionId: string
  cwd: string
  kind?: SessionKind
}

// Children need the PTY as their CONTROLLING terminal, not merely as stdin.
// Bun.Terminal gives them the PTY on fd 0-2 but leaves them in csm's session
// with no ctty of their own, and the consequences are not subtle: /dev/tty
// still resolves to the terminal csm itself is running in, so anything opening
// it directly — lazygit, fzf's Ctrl+T, gpg pinentry, sudo's password prompt —
// draws straight over csm's UI instead of into its pane. bash also refuses job
// control ("cannot set terminal process group"), since that needs a ctty too.
//
// Bun exposes no option for this, so the child is wrapped in setsid(1), which
// makes it a session leader and adopts its stdin as the controlling terminal.
// setsid execs rather than forks when the caller isn't already a process group
// leader, so the wrapper does not disturb exit codes or killing. Where setsid
// is unavailable (notably macOS) the child is spawned as before.
let leaderPrefix: string[] | null = null
function sessionLeader(): string[] {
  if (leaderPrefix === null) leaderPrefix = Bun.which("setsid") ? ["setsid", "-c"] : []
  return leaderPrefix
}

// Command for a shell tab: the configured shell, else $SHELL, else whatever
// common shell is actually installed.
export function shellCommand(): string[] {
  const configured = config.behavior.shell.trim()
  if (configured) return configured.split(/\s+/)
  const env = (process.env.SHELL ?? "").trim()
  if (env) return [env, "-l"]
  for (const candidate of ["bash", "zsh", "sh"]) {
    if (Bun.which(candidate)) return [candidate, "-l"]
  }
  return ["sh"]
}

// Markers saying "you are inside a multiplexer". They describe the terminal csm
// was launched from, not this PTY, whose far end is xterm.js — and Claude Code
// reads them as "24-bit colour will not survive" and quantizes every hex it
// renders down to the 256-colour cube. Inside tmux that turns a theme's
// #15204a into palette index 23, which is how a session launched from a tmux
// pane ends up looking nothing like the same session launched outside one.
// xterm.js does 24-bit colour and csm paints it faithfully, so the markers are
// simply false here and are dropped.
const MULTIPLEXER_ENV = ["TMUX", "TMUX_PANE", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "STY"]

function outerEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (MULTIPLEXER_ENV.includes(key)) continue
    env[key] = value
  }
  return env
}

export function spawnSession(id: number, cols: number, rows: number, onUpdate: () => void, opts: SpawnOpts) {
  hibernated.delete(id)
  lastActive.set(id, Date.now())
  const xterm = new XTerm({ cols, rows, allowProposedApi: true })
  pinnedToBottom.add(id)
  const pty = new Bun.Terminal({
    cols, rows,
    data(_t: any, data: Uint8Array) {
      xterm.write(data, () => {
        session.hasData = true
        lastActive.set(id, Date.now())
        if (pinnedToBottom.has(id)) xterm.scrollToBottom()
        // Claude announces its state in the title (see onTitleChange below);
        // once it has, output is just repainting and says nothing about turns.
        if (titleState) { onUpdate(); return }
        // Output resumed: back to "working", clear any waiting flag. Mark active
        // only on the rising edge so React re-renders once, not per byte.
        if (!activity.get(id)) { activity.set(id, true); onUpdate() }
        if (waiting.get(id)) { waiting.set(id, false); onUpdate() }
        clearTimeout(idleTimers.get(id))
        idleTimers.set(id, setTimeout(() => {
          activity.set(id, false)
          idleTimers.delete(id)
          onUpdate()
        }, IDLE_MS))
        // Separate, longer timer: sustained silence ⇒ the turn is done and it's
        // waiting for input (not just a mid-task pause).
        clearTimeout(waitingTimers.get(id))
        waitingTimers.set(id, setTimeout(() => {
          waitingTimers.delete(id)
          markWaiting(id, onUpdate)
        }, WAITING_MS))
        onUpdate()
      })
    },
  })
  // A BEL (e.g. Claude Code's permission/notification bell) is a definitive
  // "needs you" signal — enter the waiting state immediately.
  if (typeof xterm.onBell === "function") {
    xterm.onBell(() => markWaiting(id, onUpdate))
  }
  // Claude Code keeps the terminal title in step with its turn: "✳ <topic>"
  // when idle, a spinner glyph ("◐ <topic>") while working. That is the
  // reliable signal; guessing from output silence is not, since idle repaints
  // (a hint clearing, typed text echoing back) look like a turn that started
  // and finished, flipping the tab to busy and re-raising attention on a tab
  // you had already read. Silence remains the fallback for shell tabs and for
  // a claude that never sets a title.
  let titleState: "working" | "idle" | null = null
  if (opts.kind !== "shell" && typeof xterm.onTitleChange === "function") {
    xterm.onTitleChange((title: string) => {
      const next = /^[^\p{L}\p{N}\s✳]\s/u.test(title) ? "working" : "idle"
      const prev = titleState
      titleState = next
      if (prev === null) {
        // Hand over from the silence heuristic: its timers would fight us.
        clearTimeout(idleTimers.get(id)); idleTimers.delete(id)
        clearTimeout(waitingTimers.get(id)); waitingTimers.delete(id)
      }
      if (next === prev) return
      if (next === "working") {
        activity.set(id, true)
        waiting.set(id, false)
        onUpdate()
      } else {
        activity.set(id, false)
        onUpdate()
        // Only a real turn ending means "waiting for you"; the first idle title
        // at startup is not one.
        if (prev === "working") markWaiting(id, onUpdate)
      }
    })
  }
  // xterm.js answers terminal queries (device attributes, cursor position
  // reports, …) on `onData`. Without this wire-back, anything the child asks
  // the terminal about gets no reply and it falls back to conservative
  // defaults. Keyboard input is written to the PTY directly from App.tsx.
  if (typeof xterm.onData === "function") {
    xterm.onData((reply: string) => {
      try { pty.write(reply) } catch { }
    })
  }
  // A shell tab is just a shell: no conversation, so nothing to resume.
  // Otherwise resume the conversation if it exists, else start it with our id.
  const argv = opts.kind === "shell"
    ? shellCommand()
    : [
        "claude",
        ...(conversationExists(opts.claudeSessionId)
          ? ["--resume", opts.claudeSessionId]
          : ["--session-id", opts.claudeSessionId]),
        "--settings", '{"tui":"fullscreen"}',
      ]
  const proc = Bun.spawn(
    [...sessionLeader(), ...argv],
    {
      terminal: pty,
      cwd: opts.cwd,
      env: {
        ...outerEnv(),
        // The emulator on this PTY is xterm.js, not whatever terminal csm was
        // launched from — passing the outer TERM through (kitty, ghostty, …)
        // makes the child read terminfo for features xterm.js lacks. It does
        // do 24-bit color, so keep COLORTERM.
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        ...(sessionEnv.get(id) ?? {}),
      },
    },
  )
  const session: PtySession = { xterm, pty, proc, hasData: false }
  ptySessions.set(id, session)
  // If claude dies on its own (killSession removes the map entry first, so
  // deliberate kills don't match), show a banner and let Enter respawn it.
  proc.exited.then((code) => {
    if (ptySessions.get(id) !== session) return
    session.exited = true
    clearTimeout(idleTimers.get(id))
    idleTimers.delete(id)
    clearTimeout(waitingTimers.get(id))
    waitingTimers.delete(id)
    activity.set(id, false)
    waiting.set(id, false)
    lastActive.delete(id)
    const what = opts.kind === "shell" ? "shell" : "claude"
    xterm.write(`\r\n\x1b[1;31m[${what} exited (code ${code})]\x1b[0m press Enter to restart\r\n`, () => {
      if (pinnedToBottom.has(id)) xterm.scrollToBottom()
      onUpdate()
    })
  })
}

export function killSession(id: number) {
  hibernated.delete(id)
  const s = ptySessions.get(id)
  if (!s) return
  try { s.proc.kill() } catch { }
  try { s.pty.close() } catch { }
  try { s.xterm.dispose() } catch { }
  ptySessions.delete(id)
  pinnedToBottom.delete(id)
  clearTimeout(idleTimers.get(id))
  idleTimers.delete(id)
  clearTimeout(waitingTimers.get(id))
  waitingTimers.delete(id)
  activity.delete(id)
  waiting.delete(id)
  attention.delete(id)
  lastActive.delete(id)
}

// Stop every claude session that has been off screen and silent for `afterMs`,
// freeing its process and xterm buffer entirely. Silent means no output at all:
// while Claude works its spinner and "esc to interrupt" timer repaint every
// second, so a turn in progress never qualifies. Shell tabs are left alone —
// they have nothing to resume and may be running a quiet job. Returns the ids
// stopped; the caller lets them respawn (with --resume) when next shown.
export function hibernateStale(afterMs: number, kinds: Map<number, SessionKind | undefined>): number[] {
  if (afterMs <= 0) return []
  const now = Date.now()
  const stopped: number[] = []
  for (const [id, s] of ptySessions) {
    if (visibleIds.has(id) || s.exited || activity.get(id)) continue
    if ((kinds.get(id) ?? "claude") !== "claude") continue
    if (now - (lastActive.get(id) ?? now) < afterMs) continue
    // An unseen finished turn should still show gold after the process is gone.
    const wanted = attention.get(id)
    killSession(id)
    if (wanted) attention.set(id, true)
    hibernated.add(id)
    stopped.push(id)
  }
  return stopped
}
