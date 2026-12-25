// The window half of the desktop app companion (X28–X30). It talks to the server plugin only through
// the `dynamic-workflows` RPC, on the server and Location of each open session tab:
//   calls  list / control   → Server.RpcAsync(id, method, input, {server, directory})
//   events delta / finished → one Server.OnEvent("rpc.dynamic-workflows.", {server: "*"}) subscription,
//                             routed by the event's server to that server's syncs
// A sync that gave up (plugin missing there) retries on a reconnect, `plugin.updated`, any delta, and
// when the user switches tab or routed session.
//
// State, all created here (no module state): one TreeSync (src/client/sync.ts) per server and Location
// that an open tab needs, pruned as tabs close; and per-tab view state (folds, scope, selection) keyed by
// server and session. Surfaces: a composer pill (X28), the side panel `tree` with the /wf command, its
// launcher in the + menu and a mobile view (X29), and the finish notice (X30). The host is the port in
// src/gui/port.ts; src/gui/init.ts binds the real one.

import { TreeSync, type RpcEvent, type SyncRpc } from "../client/sync.ts"
import { actionFor, isActive, isOpen, rowsFor, runKey, type Action, type ControlRequest, type Expanded, type Row, type SessionLike } from "../client/tree.ts"
import type { FinishedEvent } from "../plugin/live.ts"
import { RPC_ID } from "../plugin/rpc-def.ts"
import {
  actionToast,
  controlToast,
  entryKey,
  notifyPlan,
  OWN_ICONS,
  ownerPlan,
  PANEL_ID,
  panelLine,
  pillView,
  reconcilePlan,
  rpcEventName,
  RPC_EVENT_PREFIX,
  rpcOutput,
  sessionData,
  sessionTarget,
  shouldToast,
  toRpcEvent,
  wantedEntries,
  type SessionTarget,
  type Translate,
} from "./model.ts"
import { treePanel } from "./panel.ts"
import type { Clock, Host, Ui } from "./port.ts"

const RESYNC_MS = 15_000
const TICK_MS = 1_000

type EventName = "delta" | "finished"

interface Entry {
  serverID: string
  directory: string
  sync: TreeSync
  hub: Map<EventName, Set<(e: RpcEvent) => void>>
}

interface ViewState {
  expanded: Expanded
  all: boolean
  selected: string | null
}

/** The host's frame-clock timers (globals in the plugin VM and in Bun). */
export const hostClock: Clock = {
  every: (ms, fn) => {
    const id = setInterval(fn, ms)
    return () => clearInterval(id)
  },
  later: (ms, fn) => {
    const id = setTimeout(fn, ms)
    return () => clearTimeout(id)
  },
  now: () => Date.now(),
}

function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message)
  return String(e)
}

export function setup<N>(ctx: Host<N>, ui: Ui<N>, clock: Clock = hostClock): void {
  const { Server, Servers, Sessions, Tabs, Layout, Toast, Dialog, Notifications, I18n } = ctx.services
  const t: Translate = (key, params) => I18n.T(key, params)
  const changed = ctx.CreateSignal()
  const entries = new Map<string, Entry>()
  const views = new Map<string, ViewState>()
  const contributions: { Refresh(): void }[] = []
  let focused = true
  let disposed = false
  let reconcileSoon: (() => void) | undefined

  /** Something shown changed: redraw, and ask the host for the pill and the panel again. */
  const bump = () => {
    if (disposed) return
    changed.Fire()
    for (const c of contributions) c.Refresh()
  }
  const currentServer = () => Servers.Current() || "local"

  // ---- the agents' sessions in the app's lists (X35) ------------------------------------------

  /** Agent sessions already marked → hidden or shown. */
  const owned = new Map<string, boolean>()
  const mark = (sessionID: string, hide: boolean) => {
    if (typeof Sessions.SetOwner !== "function" || owned.get(sessionID) === hide) return
    owned.set(sessionID, hide)
    Sessions.SetOwner(sessionID, { hideFromList: hide, badge: "wf" })
  }
  /** Hides every known agent's session, except those open: hiding a session hides its tab too. */
  const markAgents = () => {
    const agents = [...entries.values()].flatMap((e) => [...e.sync.tree.agents.values()].flatMap((m) => [...m.values()]))
    const ids = agents.flatMap((a) => (a.sessionID ? [a.sessionID] : []))
    for (const [id, hide] of ownerPlan(ids, new Set(openSessions().map((s) => s.sessionID)), owned)) mark(id, hide)
  }

  // ---- targets ------------------------------------------------------------------------------

  /** A session as the server has it (metadata, Location): a cached GET, refreshed with the session. */
  const sessionOf = (serverID: string, id: string): SessionLike | undefined => {
    const s = Sessions.Get(id, serverID)
    const res = Server.Resource(`/api/session/${Server.EncodeUri(id)}`, s?.version ?? 0, { server: serverID })
    return sessionData(res?.json) ?? (s ? { id, location: { directory: s.directory } } : undefined)
  }
  const targetOf = (serverID: string, sessionID: string, directory: string): SessionTarget =>
    sessionTarget({ serverID, sessionID, directory }, (id) => sessionOf(serverID, id))
  const entryOf = (target: SessionTarget | undefined) => (target ? entries.get(entryKey(target.serverID, target.directory)) : undefined)
  const viewKey = (serverID: string, sessionID: string) => `${serverID}\n${sessionID}`

  /** The open session tabs (and the routed session) as server, session and Location. */
  const openSessions = (): { serverID: string; sessionID: string; directory: string }[] => {
    const out = Tabs.List().flatMap((tab) =>
      tab.kind === "session" && tab.sessionId && tab.directory ? [{ serverID: tab.server, sessionID: tab.sessionId, directory: tab.directory }] : [],
    )
    const routed = Sessions.Routed()
    const server = currentServer()
    if (routed?.id && routed.directory && !out.some((s) => s.serverID === server && s.sessionID === routed.id)) {
      out.push({ serverID: server, sessionID: routed.id, directory: routed.directory })
    }
    return out
  }

  // ---- syncs (one per server and Location) --------------------------------------------------

  const call = async (serverID: string, method: string, input: unknown, directory: string) =>
    rpcOutput(await Server.RpcAsync(RPC_ID, method, input, { server: serverID, directory }))

  const createEntry = (key: string, serverID: string, directory: string) => {
    const hub: Entry["hub"] = new Map()
    const rpc: SyncRpc = {
      list: (input, options) => call(serverID, "list", input, options.location.directory),
      events: {
        on: (name, handler) => {
          let set = hub.get(name)
          if (!set) hub.set(name, (set = new Set()))
          set.add(handler)
          return () => void set.delete(handler)
        },
      },
    }
    const sync = new TreeSync({
      rpc,
      // Every run of the Location: the pill, the panel and the notice filter by session.
      target: () => ({ directory, sessionID: null }),
      onChange: () => {
        if (!disposed) markAgents()
        bump()
      },
      onFinished: (e) => finished(serverID, e),
      schedule: (fn, ms) => clock.later(ms, fn),
    })
    entries.set(key, { serverID, directory, sync, hub })
    sync.start()
  }

  /** Starts the syncs the open tabs need and disposes the others. */
  const reconcile = () => {
    if (disposed) return
    reconcileSoon?.()
    reconcileSoon = undefined
    const open = openSessions()
    const wanted = wantedEntries(open.map((s) => targetOf(s.serverID, s.sessionID, s.directory)))
    const plan = reconcilePlan(entries.keys(), wanted)
    for (const k of plan.dispose) {
      entries.get(k)?.sync.dispose()
      entries.delete(k)
    }
    for (const k of plan.create) {
      const w = wanted.get(k)!
      createEntry(k, w.serverID, w.directory)
    }
    // Forget the view state of tabs that closed.
    const keep = new Set(open.map((s) => viewKey(s.serverID, s.sessionID)))
    for (const k of [...views.keys()]) if (!keep.has(k)) views.delete(k)
    markAgents()
    if (plan.create.length || plan.dispose.length) bump()
  }
  /** From a render (which must not start requests): reconcile on the next frame. */
  const scheduleReconcile = () => {
    if (!reconcileSoon && !disposed) reconcileSoon = clock.later(0, reconcile)
  }

  const refreshServer = (serverID: string) => {
    for (const e of entries.values()) if (e.serverID === serverID) void e.sync.refresh()
  }

  // ---- events (one subscription for every connected server) ---------------------------------

  Server.OnEvent(RPC_EVENT_PREFIX, { server: "*" }).Connect((event) => {
    const name = rpcEventName(event.type)
    if (!name || disposed) return
    const serverID = event.serverId || currentServer()
    const e = toRpcEvent(event)
    for (const entry of [...entries.values()]) {
      if (entry.serverID !== serverID) continue
      for (const h of [...(entry.hub.get(name) ?? [])]) h(e)
    }
  })
  // A plugin was (re)loaded or changed on a server: start over there (it may have been missing).
  Server.OnEvent("plugin.updated", { server: "*" }).Connect((event) => {
    if (!disposed) refreshServer(event.serverId || currentServer())
  })
  Server.Connected.Connect((up) => {
    if (!up || disposed) return
    reconcile()
    refreshServer(currentServer())
  })
  /** The user moved to another tab or session: syncs follow, and the routed one retries if it gave up. */
  const onNavigate = () => {
    if (disposed) return
    reconcile()
    const routed = Sessions.Routed()
    if (!routed?.id || !routed.directory) return
    const e = entryOf(targetOf(currentServer(), routed.id, routed.directory))
    if (e && (e.sync.state === "unavailable" || e.sync.state === "error")) void e.sync.refresh()
  }
  Tabs.Changed.Connect(onNavigate)
  Sessions.RoutedChanged.Connect(onNavigate)
  ctx.FocusChanged.Connect((f) => {
    focused = f
  })

  const anyActive = () => [...entries.values()].some((e) => [...e.sync.tree.runs.values()].some(isActive))
  // Resync while a run is active (missed events), and pick up targets that changed (a child's metadata).
  const stopPeriodic = clock.every(RESYNC_MS, () => {
    reconcile()
    for (const e of entries.values()) if ([...e.sync.tree.runs.values()].some(isActive)) void e.sync.resync()
  })
  // The elapsed times move while a run is active.
  const stopTicker = clock.every(TICK_MS, () => {
    if (anyActive()) bump()
  })
  ctx.Disposing.Connect(() => {
    disposed = true
    stopPeriodic()
    stopTicker()
    reconcileSoon?.()
    reconcileSoon = undefined
    for (const e of entries.values()) e.sync.dispose()
    entries.clear()
    views.clear()
  })

  // ---- finish notice (X30) ------------------------------------------------------------------

  const finished = (serverID: string, e: FinishedEvent) => {
    // A tab counts for its target session: a workflow child's tab stands for its parent.
    const open = openSessions().flatMap((s) => {
      const target = targetOf(s.serverID, s.sessionID, s.directory)
      return target.sessionID ? [{ serverID: target.serverID, sessionID: target.sessionID }] : []
    })
    const plan = notifyPlan(e, serverID, open)
    if (!plan) return
    Notifications.Notify(plan.notify)
    if (shouldToast({ focused })) Toast.Show(plan.toast)
  }

  // ---- actions ------------------------------------------------------------------------------

  const viewOf = (key: string): ViewState => {
    let v = views.get(key)
    if (!v) views.set(key, (v = { expanded: new Map(), all: false, selected: null }))
    return v
  }

  const control = async (target: SessionTarget, req: ControlRequest) => {
    try {
      const res = await call(target.serverID, "control", req, target.directory)
      if (disposed) return
      Toast.Show(controlToast(res, t))
    } catch (e) {
      if (disposed) return
      Toast.Show({ title: t("control.title"), description: errText(e), variant: "error" })
    }
    void entryOf(target)?.sync.resync()
  }

  const runAction = async (a: Action, target: SessionTarget, view: ViewState, rows: Row[]) => {
    switch (a.type) {
      case "open":
        // Only agents are marked; the parent's own session is never owned.
        if (owned.has(a.sessionID)) mark(a.sessionID, false)
        Tabs.Open({ server: target.serverID, sessionId: a.sessionID, focus: true })
        return
      case "toast":
        Toast.Show(actionToast(a))
        return
      case "control":
        return control(target, a.control)
      case "confirm": {
        const ok = await Dialog.ConfirmAsync({ title: a.title, body: a.message, confirmLabel: t("confirm.stop"), destructive: true })
        if (ok && !disposed) await control(target, a.control)
        return
      }
      case "prompt": {
        const text = await Dialog.PromptAsync({ title: a.title, body: a.description, placeholder: t("prompt.placeholder"), confirmLabel: t("prompt.submit") })
        if (!disposed && typeof text === "string" && text.trim()) await control(target, { ...a.control, text: text.trim() })
        return
      }
      case "expand":
        view.expanded.set(a.key, a.open)
        return bump()
      case "toggle":
        view.expanded.set(a.key, !isOpen(rows, a.key))
        return bump()
      case "filter":
        view.all = !view.all
        return bump()
    }
  }

  // ---- side panel (X29) ---------------------------------------------------------------------

  const togglePanel = () => {
    const session = Sessions.Routed()
    if (!session) {
      Toast.Show({ title: t("command.noSession") })
      return
    }
    Layout.TogglePanel(PANEL_ID, { sessionId: session.id })
  }
  /** Opens the panel next to a session with one run selected and unfolded (from the pill). */
  const showRun = (serverID: string, sessionID: string, runId: string) => {
    const v = viewOf(viewKey(serverID, sessionID))
    v.expanded.set(runKey(runId), true)
    v.selected = runKey(runId)
    bump()
    Layout.OpenPanel(PANEL_ID, { sessionId: sessionID })
  }

  contributions.push(
    ctx.AddPanel({
      id: PANEL_ID,
      title: t("panel.title"),
      description: t("panel.description"),
      icon: "branch-out",
      // Wide enough for an agent row's detail with its model and four buttons. The user can still drag
      // the region, and the host remembers that width.
      width: 420,
      // The launcher (the host's default) is the panel's entry in the side panel's + menu.
      launcher: true,
      mobile: { title: t("panel.mobile"), order: 60, kind: "menu", icon: "branch-out" },
      tabTitle: () => t("panel.title"),
      render: (view, props) => {
        const serverID = currentServer()
        const target = targetOf(serverID, props.sessionId, props.directory)
        const entry = entryOf(target)
        if (!entry) scheduleReconcile()
        const key = viewKey(serverID, props.sessionId)
        return view.Memo(`tree:${key}`, `${changed.Version()}:${target.directory}:${target.sessionID}`, () => {
          const v = viewOf(key)
          const rows = entry?.sync.available ? rowsFor(entry.sync.tree, v.expanded, { directory: entry.directory, sessionID: v.all ? null : target.sessionID }) : []
          return treePanel(ui, {
            t,
            rows,
            now: clock.now(),
            line: panelLine(entry?.sync, t),
            empty: t(v.all ? "panel.empty.all" : "panel.empty.session"),
            all: v.all,
            setAll: (all) => {
              v.all = all
              bump()
            },
            selected: v.selected,
            select: (k) => {
              v.selected = k
              bump()
            },
            viewedSessionID: target.sessionID,
            isOpen: (k) => isOpen(rows, k),
            icons: { urgent: OWN_ICONS.steer },
            run: (row, k) => {
              const a = actionFor(row, k)
              if (a) void runAction(a, target, v, rows)
            },
          })
        })
      },
    }),
  )

  ctx.AddCommand({
    id: PANEL_ID,
    title: t("command.tree"),
    group: t("command.group"),
    section: "session",
    slash: { name: "wf" },
    requiresSession: true,
    run: togglePanel,
  })

  // ---- composer pill (X28) ------------------------------------------------------------------

  contributions.push(
    ctx.AddComposerPill({
      id: "workflows",
      show: (props) => {
        const serverID = currentServer()
        const target = targetOf(serverID, props.sessionId, props.directory)
        const e = entryOf(target)
        if (!e) scheduleReconcile()
        if (!e?.sync.available) return null
        const v = pillView(e.sync.tree, target.sessionID, t, { running: OWN_ICONS.running })
        if (!v) return null
        return {
          label: v.label,
          icon: v.icon,
          title: v.title,
          ...(v.tone ? { tone: v.tone } : {}),
          rows: v.rows.map((r) => ({ ...r, run: () => showRun(serverID, props.sessionId, r.id) })),
        }
      },
    }),
  )

  reconcile()
}
