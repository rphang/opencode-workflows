// Pure logic of the desktop app companion (X28–X30): what the composer pill, the side panel tree and
// the finish notice show, computed from the shared client state (src/client/tree.ts), and the adapters
// between the host's server API and the shared resync driver. No host calls and no host modules:
// src/gui/window.ts and src/gui/panel.ts call the host and build its nodes, and
// tests/parity/gui.test.ts checks this module without a host.

import type { RpcEvent } from "../client/sync.ts"
import type { FinishedEvent, RunView } from "../plugin/live.ts"
import { RPC_ID } from "../plugin/rpc-def.ts"
import { activityText, formatDuration, formatTokens } from "../plugin/units.ts"
import {
  actionFor,
  finishMessage,
  footerParts,
  isActive,
  messagesText,
  modelForms,
  progressText,
  STATUS_ICON,
  targetFor,
  type Action,
  type Row,
  type SessionLike,
  type TreeStore,
} from "../client/tree.ts"
import en from "./locales/en.json"
import type { IconName, NotifySpec, ServerResponse, ToastSpec, Tone } from "./port.ts"

/** The GUI plugin's id (plugin.toml `id`): it prefixes the command (`dynamic-workflows.tree`) and the panel key. */
export const PLUGIN_ID = "dynamic-workflows"

/** The panel's id; its host key is `${plugin id}:tree`. */
export const PANEL_ID = "tree"

/** The plugin's own icons (`icons/<name>.svg` in the plugin folder, named by file name). */
export const OWN_ICONS = { running: "running", steer: "steer" } as const

export function panelKey(pluginID: string): string {
  return `${pluginID}:${PANEL_ID}`
}

// ---- copy ----------------------------------------------------------------------------------------

export type Params = Record<string, string | number | boolean>
export type Translate = (key: string, params?: Params) => string

/** `ctx.t` for tests and as a fallback: `{{name}}` interpolation, the key itself when it is missing. */
export function translator(messages: Readonly<Record<string, string>> = en): Translate {
  return (key, params) => {
    const template = messages[key]
    if (template === undefined) return key
    return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name: string) => (params && name in params ? String(params[name]) : m))
  }
}

// ---- the server: RPC answers and events ----------------------------------------------------------

/** The prefix of the server plugin's RPC events on the server's event stream (`rpc.<id>.<name>`). */
export const RPC_EVENT_PREFIX = `rpc.${RPC_ID}.`

/** An RPC failure as the resync driver classifies it (listErrorKind reads `type` and `message`). */
export function rpcError(type: string, message: string): Error & { type: string } {
  return Object.assign(new Error(message), { type })
}

function isObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object"
}

/**
 * The output of an RPC call (`Server.RpcAsync` → `POST /api/rpc/<id>/<method>` → `{output}`), or a
 * thrown rpcError: the server's `{type, message}` (400 `rpc.unavailable` while the plugin is not
 * loaded in that Location), or the transport's error. Reads `{data: {output}}` too, as opencode's own
 * goal plugin does.
 */
export function rpcOutput(res: ServerResponse | null | undefined): unknown {
  if (!res) throw rpcError("rpc.error", "no server answered")
  const json = res.json
  if (res.ok) {
    if (isObject(json) && "output" in json) return json.output
    if (isObject(json) && isObject(json.data) && "output" in json.data) return json.data.output
    throw rpcError("rpc.invalid_output", "the RPC answer has no output")
  }
  const err = isObject(json) ? (isObject(json.error) ? json.error : isObject(json.data) && "type" in json.data ? json.data : json) : {}
  const type = typeof err.type === "string" ? err.type : "rpc.error"
  const message =
    typeof err.message === "string" && err.message ? err.message : res.error || res.text || (res.status ? `HTTP ${res.status}` : "no answer")
  throw rpcError(type, message)
}

/** `delta` or `finished` for one of our RPC events (`rpc.dynamic-workflows.delta`), else null. */
export function rpcEventName(type: string): "delta" | "finished" | null {
  if (!type.startsWith(RPC_EVENT_PREFIX)) return null
  const name = type.slice(RPC_EVENT_PREFIX.length)
  return name === "delta" || name === "finished" ? name : null
}

/**
 * A server event as the resync driver takes it: the payload and its Location. The host may hand over
 * the payload itself or the stream's `{location, data}` envelope (opencode's goal plugin unwraps both),
 * and may name the directory on the event.
 */
export function toRpcEvent(e: { data?: unknown; directory?: string }): RpcEvent {
  const raw = e.data
  const envelope = isObject(raw) && "data" in raw && !("seq" in raw) && !("runId" in raw) ? raw : undefined
  const data = envelope ? envelope.data : raw
  const dir =
    (typeof e.directory === "string" && e.directory) ||
    (isObject(envelope?.location) && typeof envelope.location.directory === "string" ? envelope.location.directory : undefined)
  return dir ? { location: { directory: dir }, data } : { data }
}

/** A session as `GET /api/session/<id>` answers it (`{data: …}` or the session itself), for sessionTarget. */
export function sessionData(json: unknown): SessionLike | undefined {
  const info = isObject(json) && isObject(json.data) ? json.data : json
  return isObject(info) && typeof info.id === "string" ? (info as SessionLike) : undefined
}

// ---- targets and the per-Location syncs ----------------------------------------------------------

/** Where a session's tree lives: its server, and the session and Location the runs belong to. */
export interface SessionTarget {
  serverID: string
  sessionID: string | null
  directory: string
}

/**
 * The target of a session shown in a tab: itself and its directory, or, for a workflow child (its
 * metadata names the run and the parent), the parent session and the parent's Location (design §B.6).
 * `getSession` reads the server's synced session data; one it does not know (or that throws) counts as
 * unknown.
 */
export function sessionTarget(
  s: { serverID: string; sessionID: string; directory: string },
  getSession: (id: string) => SessionLike | undefined,
): SessionTarget {
  const safe = (id: string): SessionLike | undefined => {
    try {
      return getSession(id) ?? undefined
    } catch {
      return undefined
    }
  }
  const t = targetFor({ type: "session", sessionID: s.sessionID }, safe, s.directory)
  return { serverID: s.serverID, sessionID: t.sessionID, directory: t.directory }
}

/** One TreeSync per server and Location (every run there; views filter by session). */
export function entryKey(serverID: string, directory: string): string {
  return `${serverID}\n${directory}`
}

/** The server/Location pairs the open sessions need, by entryKey (a target without a directory yet is skipped). */
export function wantedEntries(targets: Iterable<SessionTarget>): Map<string, { serverID: string; directory: string }> {
  const out = new Map<string, { serverID: string; directory: string }>()
  for (const t of targets) {
    if (!t.serverID || !t.directory) continue
    const key = entryKey(t.serverID, t.directory)
    if (!out.has(key)) out.set(key, { serverID: t.serverID, directory: t.directory })
  }
  return out
}

/** Which syncs to start and which to dispose so the map matches the open sessions. */
export function reconcilePlan(existing: Iterable<string>, wanted: Map<string, unknown>): { create: string[]; dispose: string[] } {
  const have = new Set(existing)
  return {
    create: [...wanted.keys()].filter((k) => !have.has(k)),
    dispose: [...have].filter((k) => !wanted.has(k)),
  }
}

// ---- the agents' sessions in the app's lists (X35) -----------------------------------------------

/**
 * Which agent sessions to mark again: hidden unless open, since hiding a session hides its tab too.
 * `marked` holds what each was last marked (true = hidden); unchanged ones are left out.
 */
export function ownerPlan(agentSessions: Iterable<string>, open: ReadonlySet<string>, marked: ReadonlyMap<string, boolean>): Map<string, boolean> {
  const out = new Map<string, boolean>()
  for (const id of [...marked.keys(), ...agentSessions]) {
    const hide = !open.has(id)
    if (marked.get(id) !== hide) out.set(id, hide)
  }
  return out
}

// ---- composer pill (X28) -------------------------------------------------------------------------

export interface PillRow {
  /** The run id. */
  id: string
  label: string
  detail: string
  icon: IconName
  tone?: Tone
}

export interface PillView {
  label: string
  title: string
  icon: IconName
  tone?: Tone
  rows: PillRow[]
}

function runTone(tree: TreeStore, r: RunView): Tone | undefined {
  if (r.error || tree.agentsOf(r.runId).some((a) => a.status === "failed")) return "danger"
  if (r.status === "paused" || (r.warnings ?? 0) > 0) return "warning"
  return undefined
}

/** A run as the client may receive it from an older server plugin: missing fields read as defaults. */
function normalized(r: RunView): RunView {
  return {
    ...r,
    agents: { total: 0, done: 0, running: 0, queued: 0, ...((r.agents as Partial<RunView["agents"]> | undefined) ?? {}) },
    tokens: Number(r.tokens) || 0,
    cost: Number(r.cost) || 0,
    startedAt: Number(r.startedAt) || 0,
    workflowName: r.workflowName || r.runId,
  }
}

/**
 * The pill above a session's composer: `wf <done>/<total> · <tokens> · $<cost>` of its newest active
 * run (` +n` for more), the name (and `‖ paused`) as its title, one row per active run. Danger tone on a
 * run error or a failed agent, warning while paused or with warnings. Undefined (no pill) when the
 * session has no active run.
 */
export function pillView(
  tree: TreeStore,
  sessionID: string | null | undefined,
  t: Translate = translator(),
  /** The plugin's own icons: `running` animates a running run's row. */
  icons: { running?: IconName } = {},
): PillView | undefined {
  if (!sessionID) return undefined
  const runs = [...tree.runs.values()].map(normalized)
  const parts = footerParts(runs, sessionID)
  if (!parts) return undefined
  const mine = runs.filter((r) => isActive(r) && r.parentSessionID === sessionID).sort((a, b) => b.startedAt - a.startedAt)
  const top = mine[0]!
  const rows = mine.map((r): PillRow => {
    const tone = runTone(tree, r)
    return {
      id: r.runId,
      label: r.workflowName,
      detail: progressText(r),
      icon: r.status === "paused" ? "circle-exclamation" : (icons.running ?? "status-active"),
      ...(tone ? { tone } : {}),
    }
  })
  const tones = rows.map((r) => r.tone)
  const tone = tones.includes("danger") ? "danger" : tones.includes("warning") ? "warning" : undefined
  return {
    label: `wf${parts.stats}`,
    title: t(top.status === "paused" ? "pill.titlePaused" : "pill.title", { name: top.workflowName }),
    icon: "branch-out",
    ...(tone ? { tone } : {}),
    rows,
  }
}

// ---- panel rows (X29) ----------------------------------------------------------------------------

export type ButtonID = "fold" | "open" | "pause" | "resume" | "stop" | "message" | "urgent"

export interface RowButton {
  id: ButtonID
  /** The actionFor key the button dispatches. */
  key: string
  icon: IconName
  label: string
}

const BUTTON_ICON: Record<ButtonID, IconName> = {
  fold: "chevron-down",
  open: "square-arrow-top-right",
  pause: "circle-ban-sign",
  resume: "refresh",
  stop: "stop",
  message: "speech-bubble",
  // Fallback only: the panel passes the plugin's own steer icon (src/gui/icons/steer.svg), the artwork
  // of the catalog's former `outline-steer`.
  urgent: "enter",
}

/**
 * The buttons of a row: each dispatches `actionFor(row, key)`, the same action as the TUI key, and is
 * shown only when that action applies (not a "not running" toast). Fold on run and phase rows (the one
 * direction that changes something), open (unless it is the session the panel is next to), pause or
 * resume on run rows, stop, message and urgent message.
 */
export function rowButtons(
  row: Row,
  opts: { open: boolean; viewedSessionID?: string | null; icons?: Partial<Record<ButtonID, IconName>> },
  t: Translate = translator(),
): RowButton[] {
  const out: RowButton[] = []
  const add = (id: ButtonID, key: string, label: string, icon: IconName = opts.icons?.[id] ?? BUTTON_ICON[id]) => out.push({ id, key, icon, label })
  const applies = (a: Action | null): a is Action => !!a && a.type !== "toast"
  if (row.kind !== "agent") {
    const key = opts.open ? "left" : "right"
    if (applies(actionFor(row, key))) add("fold", key, t(opts.open ? "button.collapse" : "button.expand"), opts.open ? "chevron-down" : "chevron-right")
  }
  if (row.kind !== "phase") {
    const a = actionFor(row, "return")
    if (applies(a) && !(a.type === "open" && opts.viewedSessionID && a.sessionID === opts.viewedSessionID)) add("open", "return", t("button.open"))
  }
  if (row.kind === "run") {
    const a = actionFor(row, "p")
    if (applies(a) && a.type === "control") {
      const resume = a.control.action === "resume"
      add(resume ? "resume" : "pause", "p", t(resume ? "button.resume" : "button.pause"))
    }
  }
  if (applies(actionFor(row, "x"))) add("stop", "x", t("button.stop"))
  if (applies(actionFor(row, "m"))) add("message", "m", t("button.message"))
  if (applies(actionFor(row, "M"))) add("urgent", "M", t("button.urgent"))
  return out
}

export type RowTone = "danger" | "warning" | "success" | "muted"

export interface RowTextView {
  glyph: string
  title: string
  detail: string
  depth: 0 | 1 | 2
  tone?: RowTone
  /** The detail with full `provider/model` refs, for the hover text; absent when it is the same. */
  hint?: string
}

/**
 * A model as the narrow panel shows it: the ref without its provider (`deepseek-v4.1-flash-free#low`),
 * each one of a comma-separated list the same way; a free-form label stays as written.
 */
export function shortModel(model: string): string {
  return model
    .split(", ")
    .map((m) => modelForms(m)[1] ?? m)
    .join(", ")
}

function withHint(view: RowTextView, full: string[], short: string[]): RowTextView {
  const detail = short.join(" · ")
  const hint = full.join(" · ")
  return hint === detail ? { ...view, detail } : { ...view, detail, hint }
}

const STATUS_TONE: Record<string, RowTone> = { failed: "danger", paused: "warning", completed: "success", stopped: "muted", cached: "muted" }

function firstLine(s: string): string {
  return s.split("\n")[0] ?? ""
}

/** A row as the panel shows it: a status glyph, a title and a muted detail line. */
export function rowText(row: Row, now: number = Date.now()): RowTextView {
  if (row.kind === "run") {
    const r = normalized(row.run)
    const time = formatDuration((r.endedAt ?? now) - r.startedAt)
    const parts = [r.status, progressText(r), time]
    if (r.steeredAgents) parts.push(`${r.steeredAgents} steered`)
    parts.push(r.runId)
    const tone = r.error ? "danger" : STATUS_TONE[r.status]
    return { glyph: STATUS_ICON[r.status] ?? "?", title: r.workflowName, detail: parts.join(" · "), depth: 0, ...(tone ? { tone } : {}) }
  }
  if (row.kind === "phase") {
    const p = row.phase
    const parts = [`${p.done}/${p.agents}`]
    if (p.running) parts.push(`${p.running} running`)
    if (p.tokens) parts.push(formatTokens(p.tokens))
    if (p.elapsedMs !== null && p.elapsedMs !== undefined) parts.push(formatDuration(p.elapsedMs))
    // A declared phase is listed before its first agent starts (0/0): that is pending, not done.
    const done = p.agents > 0 && p.done >= p.agents
    const view: RowTextView = { glyph: p.running ? STATUS_ICON.running! : done ? STATUS_ICON.completed! : STATUS_ICON.queued!, title: row.title, detail: "", depth: 1 }
    return p.model ? withHint(view, [p.model, ...parts], [shortModel(p.model), ...parts]) : { ...view, detail: parts.join(" · ") }
  }
  const a = row.agent
  const parts: string[] = [a.status]
  if (a.status !== "queued") {
    parts.push(formatTokens(Number(a.tokens) || 0))
    if (a.startedAt !== null && a.startedAt !== undefined) parts.push(formatDuration((a.endedAt ?? now) - a.startedAt))
  }
  const modelAt = a.model ? parts.push(a.model) - 1 : -1
  if (a.status === "running" && a.activity) parts.push(activityText(a.activity))
  if (a.status === "failed" && a.error) parts.push(firstLine(a.error))
  const msgs = a.messages ? messagesText(a.messages) : ""
  if (msgs) parts.push(msgs)
  const tone = STATUS_TONE[a.status]
  const view: RowTextView = { glyph: STATUS_ICON[a.status] ?? "?", title: `#${a.index} ${a.label}`, detail: "", depth: 2, ...(tone ? { tone } : {}) }
  const short = parts.map((part, i) => (i === modelAt ? shortModel(part) : part))
  return withHint(view, parts, short)
}

/** The panel's status line: "" when the tree is there, else why not (one line). */
export function panelLine(sync: { available: boolean; status: string } | undefined, t: Translate = translator()): string {
  if (!sync) return t("panel.unavailable")
  if (sync.available) return ""
  return sync.status || t("panel.loading")
}

// ---- toasts --------------------------------------------------------------------------------------

/** The host toast for an action's info message (a row action that does not apply). */
export function actionToast(a: Extract<Action, { type: "toast" }>): ToastSpec {
  return { title: a.message, variant: "default", icon: a.variant === "warning" ? "warning" : "info" }
}

/** The host toast for a `control` answer ({ok, message}). */
export function controlToast(res: unknown, t: Translate = translator()): ToastSpec {
  const r = (res && typeof res === "object" ? res : {}) as { ok?: unknown; message?: unknown }
  return {
    title: t("control.title"),
    description: typeof r.message === "string" && r.message ? r.message : t("control.done"),
    variant: r.ok === true ? "success" : "error",
  }
}

// ---- finish notice (X30) -------------------------------------------------------------------------

export interface NotifyPlan {
  notify: NotifySpec
  toast: ToastSpec
}

/**
 * The notice for a finished run: a system notification (the user's Agent or Errors notification
 * settings; the host shows it only while the window is not in front), opening the run's parent session
 * on click and sent at most once across the app's windows (`id`), plus the toast a focused window shows
 * instead. Null unless the parent session is open in a tab on that server.
 */
export function notifyPlan(
  e: Pick<FinishedEvent, "runId" | "parentSessionID" | "workflowName" | "status" | "agents" | "tokens" | "cost" | "durationMs">,
  serverID: string,
  open: readonly { serverID: string; sessionID: string }[],
): NotifyPlan | null {
  const parent = e.parentSessionID
  if (!parent || !open.some((s) => s.serverID === serverID && s.sessionID === parent)) return null
  const m = finishMessage({
    workflowName: e.workflowName || e.runId,
    status: e.status,
    agents: Number(e.agents) || 0,
    tokens: Number(e.tokens) || 0,
    cost: Number(e.cost) || 0,
    durationMs: Number(e.durationMs) || 0,
  })
  return {
    notify: {
      id: `${PLUGIN_ID}:${serverID}:${e.runId}`,
      title: m.title,
      body: m.message,
      variant: e.status === "failed" ? "error" : "default",
      sessionId: parent,
      server: serverID,
    },
    toast: { title: m.title, description: m.message, variant: e.status === "completed" ? "success" : e.status === "failed" ? "error" : "default" },
  }
}

/**
 * Whether a window toasts a finish. The host shows the system notification only while the window is
 * not in front and does not say whether it did, so the focused window toasts (at most one window has
 * focus) and the others leave it to the notification.
 */
export function shouldToast(where: { focused: boolean }): boolean {
  return where.focused
}
