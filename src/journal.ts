// Agent cache keys and resume replay (P41, P42).

import { createHash } from "node:crypto"
import type { RunStore } from "./store.ts"
import type { AgentOptions, JournalEntry, RunSummary } from "./types.ts"

/** JSON with object keys sorted recursively; undefined-valued properties dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? "null"
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : sortKeys(x)))
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v).sort()) {
      const x = (v as Record<string, unknown>)[k]
      if (x !== undefined) out[k] = sortKeys(x)
    }
    return out
  }
  return v
}

/**
 * Stable identity of an agent() call for resume: sha256 over the prompt and the options that
 * change what the agent does. `label` and `phase` are presentation only and excluded.
 */
export function agentKey(prompt: string, opts: AgentOptions = {}): string {
  const o = opts ?? {}
  const material = canonicalJson({
    prompt,
    opts: {
      schema: o.schema,
      model: o.model,
      effort: o.effort,
      isolation: o.isolation,
      agentType: o.agentType,
    },
  })
  return createHash("sha256").update(material).digest("hex")
}

/** How long a relaunch waits for the script to start the agent whose result comes next (P41). */
export const DEFAULT_REPLAY_STALL_MS = 500

export interface ReplayOptions {
  /**
   * When the script holds cached results but does not start the agent whose result came next in the
   * previous run for this long, the held results are handed back anyway (in that order) and the
   * order is no longer enforced. Default DEFAULT_REPLAY_STALL_MS.
   */
  stallMs?: number
}

/**
 * Replays a prior run's journal (P41).
 *
 * Matching is positional, in agent START order: a call is served from cache only while no
 * divergence has happened yet and the prior entry at that index exists, completed, and has the same
 * key. The first miss makes every later call run live. An agent that was steered (X06: in `steered`,
 * or its entry flagged `steered`) is always a miss: its result depended on messages that are not part
 * of its key and are not replayed.
 *
 * Hand-back order: a cached agent()'s promise settles only through turn(), in the previous run's
 * COMPLETION order (journal line order; the last line for an index counts). An entry's turn comes
 * once the script has started it again and every entry that finished before it was handed back.
 * The interpreter delivers settled host calls one at a time, in settle order, and runs every job
 * they wake before the next, so an unedited script starts its agents in the same order as before,
 * even when the agents of pipeline() items or parallel() tasks finished out of order. Resolving
 * cached results at once (in START order) would let later stages start in another order, which
 * the positional match reads as an edit (Claude Code fixed the same bug in v2.1.305).
 *
 * The order is given up, and every held entry handed back at once, after a divergence, after
 * `stallMs` with held entries but no new call (an edit dropped or delayed an agent that finished
 * early), and on close(). Journals of every version carry the order, so nothing new is written.
 */
export class ReplayCursor {
  private byIndex = new Map<number, JournalEntry>()
  /** Indices in the previous run's completion order. */
  private readonly order: number[]
  private next = 0
  private readonly held = new Map<number, () => void>()
  private ordered = true
  private stallTimer?: ReturnType<typeof setTimeout>
  private readonly stallMs: number
  private expected = 0
  private _hits = 0
  private _diverged = false

  constructor(
    entries: readonly JournalEntry[],
    private readonly steered: ReadonlySet<number> = new Set(),
    /** The run the entries come from (shown on cached agents, X21). */
    readonly sourceRunId?: string,
    options: ReplayOptions = {},
  ) {
    const last = new Map<number, number>()
    entries.forEach((e, pos) => {
      this.byIndex.set(e.index, e) // last line for an index wins
      last.set(e.index, pos)
    })
    this.order = [...last.entries()].sort((a, b) => a[1] - b[1]).map(([index]) => index)
    this.stallMs = Math.max(0, options.stallMs ?? DEFAULT_REPLAY_STALL_MS)
  }

  get hits(): number {
    return this._hits
  }

  get diverged(): boolean {
    return this._diverged
  }

  take(index: number, key: string): JournalEntry | undefined {
    if (this._diverged) return undefined
    const e = this.byIndex.get(index)
    if (index !== this.expected || !e || e.status !== "completed" || e.key !== key || e.steered || this.steered.has(index)) {
      this._diverged = true
      this.unorder()
      return undefined
    }
    this.expected++
    this._hits++
    return e
  }

  /**
   * Resolves when the entry take() returned for `index` may be handed back to the script: at once
   * when it is next in the previous run's completion order (or the order was given up), otherwise
   * once the entries that finished before it were handed back.
   */
  turn(index: number): Promise<void> {
    if (!this.ordered) return Promise.resolve()
    const p = new Promise<void>((resolve) => this.held.set(index, resolve))
    // Pump after the caller chained its handlers on `p`: entries released in one pump must reach
    // the script in completion order, so every one of them needs its handlers in place first.
    queueMicrotask(() => this.pump())
    return p
  }

  /** Hands back every held entry and stops enforcing the order (the run is over). */
  close(): void {
    this.unorder()
  }

  private pump() {
    while (this.ordered && this.next < this.order.length) {
      const index = this.order[this.next]!
      const resolve = this.held.get(index)
      if (resolve) {
        this.held.delete(index)
        this.next++
        resolve()
        continue
      }
      // Not started again yet (or its turn() is still to come): wait for it.
      break
    }
    this.armStall()
  }

  private armStall() {
    if (this.stallTimer) clearTimeout(this.stallTimer)
    this.stallTimer = undefined
    if (!this.ordered || this.held.size === 0) return
    // Not unref'd: a held agent() is pending work of the run; close() clears the timer at finish.
    this.stallTimer = setTimeout(() => this.unorder(), this.stallMs)
  }

  private unorder() {
    this.ordered = false
    if (this.stallTimer) clearTimeout(this.stallTimer)
    this.stallTimer = undefined
    const rest = [...this.order.slice(this.next).filter((i) => this.held.has(i)), ...this.held.keys()]
    for (const index of rest) {
      const resolve = this.held.get(index)
      if (!resolve) continue
      this.held.delete(index)
      resolve()
    }
  }
}

export interface ResumeState {
  runId: string
  summary?: RunSummary
  entries: JournalEntry[]
  /** Agent indices that received steering messages (X06). */
  steered: Set<number>
  cursor: ReplayCursor
}

/** Loads a prior run for resume. Throws `nothing to resume` when it or its journal is missing/empty (P42). */
export async function loadForResume(store: RunStore, runId: string): Promise<ResumeState> {
  const loc = await store.findRun(runId)
  if (!loc) throw new Error(`nothing to resume: run ${runId} was not found`)
  const entries = await store.readJournal(runId)
  if (entries.length === 0) throw new Error(`nothing to resume: run ${runId} has no saved agent results`)
  const summary = await store.readSummary(runId)
  const steered = new Set((await store.readJournalMessages(runId)).map((m) => m.index))
  // X18: journals written before the model was journaled take it from the run's agent records.
  for (const e of entries) {
    if (e.model !== undefined || e.status !== "completed") continue
    const rec = await store.readAgentRecord(runId, e.index).catch(() => undefined)
    if (rec && rec.key === e.key && typeof rec.model === "string" && rec.model) e.model = rec.model
  }
  return { runId, summary, entries, steered, cursor: new ReplayCursor(entries, steered, runId) }
}
