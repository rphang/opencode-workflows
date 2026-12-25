// The desktop companion's host wiring (src/gui/window.ts, X28–X30) against a fake GUI host: what it
// registers, the RPC calls it makes (Server.RpcAsync to the `dynamic-workflows` RPC, on each tab's server
// and Location), how it routes the server's events (one Server.OnEvent subscription), the resync timer,
// the panel's nodes and buttons, and the finish notice. The pure parts are in tests/parity/gui.test.ts.

import { describe, expect, test } from "bun:test"
import en from "../../src/gui/locales/en.json"
import { translator } from "../../src/gui/model.ts"
import type { Clock, Host, PanelSpec, PillSpec, CommandSpec, ServerEvent, ServerResponse, TabInfo, Ui, View } from "../../src/gui/port.ts"
import { setup } from "../../src/gui/window.ts"
import { agent, DIR, run, S } from "../helpers/fake-tree-rpc.ts"

// ---- fake node library: plain records ----------------------------------------------------------

interface Node {
  type: string
  props: Record<string, any>
  children: (Node | null | undefined | false)[]
  content?: string
}

const ui: Ui<Node> = {
  col: (props, children = []) => ({ type: "col", props, children }),
  row: (props, children = []) => ({ type: "row", props, children }),
  text: (content, props = {}) => ({ type: "text", props, children: [], content }),
  iconButton: (props) => ({ type: "iconButton", props, children: [] }),
  switch: (props) => ({ type: "switch", props, children: [] }),
}

function walk(n: Node | null | undefined | false, out: Node[] = []): Node[] {
  if (!n) return out
  out.push(n)
  for (const c of n.children) walk(c, out)
  return out
}

const texts = (n: Node | null) => walk(n).filter((x) => x.type === "text").map((x) => x.content)

const view: View<Node> = { Memo: (_key, _version, build) => build() ?? null }

// ---- fake clock ------------------------------------------------------------------------------------

function manualClock() {
  let now = 1_000_000
  const timers: { at: number; every: number | null; fn: () => void; dead: boolean }[] = []
  const add = (ms: number, fn: () => void, every: boolean) => {
    const t = { at: now + ms, every: every ? ms : null, fn, dead: false }
    timers.push(t)
    return () => void (t.dead = true)
  }
  const clock: Clock = {
    every: (ms, fn) => add(ms, fn, true),
    later: (ms, fn) => add(ms, fn, false),
    now: () => now,
  }
  /** Moves time forward, firing every timer due on the way. */
  const advance = (ms: number) => {
    const end = now + ms
    for (;;) {
      const due = timers.filter((t) => !t.dead && t.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      now = due.at
      if (due.every) due.at += due.every
      else due.dead = true
      due.fn()
    }
    now = end
  }
  const live = () => timers.filter((t) => !t.dead).length
  return { clock, advance, live }
}

// ---- fake host -----------------------------------------------------------------------------------

interface RpcCall {
  rpcId: string
  method: string
  input: any
  options: any
}

function fakeHost(opts: { noSetOwner?: boolean;  tabs?: TabInfo[]; current?: string; sessions?: Record<string, unknown> } = {}) {
  const pills: PillSpec[] = []
  const panels: PanelSpec<Node>[] = []
  const commands: CommandSpec[] = []
  const calls: RpcCall[] = []
  const toasts: any[] = []
  const notified: any[] = []
  const opened: any[] = []
  const owned: [string, any][] = []
  const panelCalls: [string, string, any][] = []
  const confirms: any[] = []
  const prompts: any[] = []
  const resources: string[] = []
  const subs: { prefix: string; options: any; cb: (e: ServerEvent) => void }[] = []
  const connected: ((up: boolean) => void)[] = []
  const tabsChanged: (() => void)[] = []
  const routedChanged: ((session: { id: string; directory: string; version: number } | undefined) => void)[] = []
  const disposing: (() => void)[] = []
  const focus: ((f: boolean) => void)[] = []
  let fires = 0
  let refreshes = 0
  const state = {
    tabs: opts.tabs ?? [{ kind: "session", server: "local", directory: DIR, sessionId: S }],
    current: opts.current ?? "local",
    routed: S as string | null,
    sessions: opts.sessions ?? {},
    confirm: true,
    prompt: "go on" as string | null,
    /** The answer of the next RpcAsync calls: by method. */
    answer: (call: RpcCall): ServerResponse => (call.method === "list" ? listAnswer() : controlAnswer(call)),
  }
  const listAnswer = (): ServerResponse => ({ ok: true, status: 200, json: { output: { ok: true, seq: 1, runs: [run()], agents: [agent(0), agent(1)] } }, text: "" })
  const controlAnswer = (call: RpcCall): ServerResponse => ({ ok: true, status: 200, json: { output: { ok: true, message: `${call.input.action} done` } }, text: "" })
  const contribution = () => ({ Refresh: () => void refreshes++ })
  const host: Host<Node> = {
    id: "dynamic-workflows",
    services: {
      Server: {
        RpcAsync: async (rpcId, method, input, options) => {
          const call = { rpcId, method, input, options }
          calls.push(call)
          return state.answer(call)
        },
        Resource: (path, _version, options) => {
          resources.push(`${options?.server}:${path}`)
          const id = decodeURIComponent(path.split("/").pop()!)
          const s = state.sessions[id]
          return s ? { json: { data: s } } : {}
        },
        OnEvent: (prefix, options) => ({ Connect: (cb: (e: ServerEvent) => void) => void subs.push({ prefix, options, cb }) }),
        EncodeUri: (s) => encodeURIComponent(s),
        Connected: { Connect: (cb: (up: boolean) => void) => void connected.push(cb) },
      },
      Servers: { Current: () => state.current },
      Sessions: {
        Get: (id, server) => {
          const tab = state.tabs.find((t) => t.sessionId === id && t.server === server)
          return tab ? { id, directory: tab.directory, version: 1 } : null
        },
        Routed: () => (state.routed ? { id: state.routed, directory: DIR, version: 1 } : null),
        RoutedChanged: { Connect: (cb) => void routedChanged.push(cb) },
        ...(opts.noSetOwner ? {} : { SetOwner: (id: string, spec?: unknown) => void owned.push([id, spec]) }),
      },
      Tabs: {
        List: () => state.tabs,
        Open: (spec) => {
          opened.push(spec)
          return "tab"
        },
        Changed: { Connect: (cb: () => void) => void tabsChanged.push(cb) },
      },
      Layout: {
        OpenPanel: (id, o) => void panelCalls.push(["open", id, o]),
        TogglePanel: (id, o) => void panelCalls.push(["toggle", id, o]),
      },
      Toast: { Show: (spec) => void toasts.push(spec) },
      Dialog: {
        ConfirmAsync: async (spec) => {
          confirms.push(spec)
          return state.confirm
        },
        PromptAsync: async (spec) => {
          prompts.push(spec)
          return state.prompt
        },
      },
      Notifications: { Notify: (spec) => void notified.push(spec) },
      I18n: { T: (key, args) => translator(en)(key, args) },
    },
    CreateSignal: () => ({ Fire: () => void fires++, Version: () => fires }),
    AddComposerPill: (spec) => (pills.push(spec), contribution()),
    AddPanel: (spec) => (panels.push(spec), contribution()),
    AddCommand: (spec) => (commands.push(spec), contribution()),
    Disposing: { Connect: (cb: () => void) => void disposing.push(cb) },
    FocusChanged: { Connect: (cb: (f: boolean) => void) => void focus.push(cb) },
  }
  /** Sends one server event to the subscriptions whose prefix matches. */
  const emit = (e: ServerEvent) => {
    for (const s of subs) if (e.type.startsWith(s.prefix)) s.cb(e)
  }
  return {
    host,
    state,
    pills,
    panels,
    commands,
    calls,
    toasts,
    notified,
    opened,
    owned,
    panelCalls,
    confirms,
    prompts,
    resources,
    subs,
    emit,
    connect: (up: boolean) => connected.forEach((cb) => cb(up)),
    tabsChanged: () => tabsChanged.forEach((cb) => cb()),
    routedChanged: () => routedChanged.forEach((cb) => cb(state.routed ? { id: state.routed, directory: DIR, version: 1 } : undefined)),
    dispose: () => disposing.forEach((cb) => cb()),
    setFocus: (f: boolean) => focus.forEach((cb) => cb(f)),
    fires: () => fires,
    refreshes: () => refreshes,
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
}

async function started(opts: Parameters<typeof fakeHost>[0] = {}) {
  const h = fakeHost(opts)
  const c = manualClock()
  setup(h.host, ui, c.clock)
  await flush()
  return { ...h, ...c }
}

const pill = (h: Awaited<ReturnType<typeof started>>, sessionId = S, directory = DIR) => h.pills[0]!.show({ sessionId, directory })
const panel = (h: Awaited<ReturnType<typeof started>>, sessionId = S, directory = DIR) =>
  h.panels[0]!.render(view, { sessionId, directory, width: 420 }) as Node | null

function button(root: Node | null, rowTitle: string, label: string): Node {
  const row = walk(root).find((n) => n.type === "row" && n.props.role === "listitem" && texts(n).includes(rowTitle))
  if (!row) throw new Error(`no row ${rowTitle}`)
  const b = walk(row).find((n) => n.type === "iconButton" && n.props.label === label)
  if (!b) throw new Error(`no ${label} button on ${rowTitle}`)
  return b
}

// ---- tests ---------------------------------------------------------------------------------------

describe("X35 workflow agents in the desktop session lists", () => {
  const HIDDEN = { hideFromList: true, badge: "wf" }
  const SHOWN = { hideFromList: false, badge: "wf" }

  test("X35 the agents' sessions are hidden and badged, once each; the parent never is", async () => {
    const h = await started()
    expect(h.owned).toEqual([["ses_c0", HIDDEN], ["ses_c1", HIDDEN]])
    h.emit({ type: "rpc.dynamic-workflows.delta", serverId: "local", directory: DIR, data: { seq: 2, runs: [run()], agents: [agent(1, { tokens: 5 }), agent(2), agent(3, { sessionID: null })] } })
    expect(h.owned.slice(2)).toEqual([["ses_c2", HIDDEN]])
  })

  test("X35 an agent opened in a tab is shown (the app also hides the tab of a hidden session), before the tab opens, and hidden again once it closes", async () => {
    const h = await started()
    const openTab = h.host.services.Tabs.Open
    let atOpen: unknown
    h.host.services.Tabs.Open = (spec) => {
      atOpen = h.owned.at(-1)
      return openTab(spec)
    }
    button(panel(h), "#0 agent 0", "Open session").props.onPress()
    await flush()
    expect(atOpen).toEqual(["ses_c0", SHOWN])
    const parentTab = h.state.tabs[0]!
    h.state.tabs = [parentTab, { kind: "session", server: "local", directory: DIR, sessionId: "ses_c0" }]
    h.tabsChanged()
    expect(h.owned.at(-1)).toEqual(["ses_c0", SHOWN])
    h.state.tabs = [parentTab]
    h.tabsChanged()
    expect(h.owned.at(-1)).toEqual(["ses_c0", HIDDEN])
  })

  test("X35 an app without Sessions.SetOwner (contract 1.21) works as before", async () => {
    const h = await started({ noSetOwner: true })
    expect(h.owned).toEqual([])
    expect(pill(h)!.label).toBe("wf 0/2 · 0 · $0")
  })
})

describe("desktop companion host wiring (X28–X30)", () => {
  test("registers one composer pill, the `tree` panel (its launcher is the + menu entry; a mobile view) and the /wf command", async () => {
    const h = await started()
    expect(h.pills.map((p) => p.id)).toEqual(["workflows"])
    expect(h.panels).toHaveLength(1)
    const p = h.panels[0]!
    expect(p).toMatchObject({ id: "tree", title: "Workflows", icon: "branch-out", width: 420 })
    expect(p.launcher).not.toBe(false)
    expect(p.description).toBe(en["panel.description"])
    expect(p.mobile).toEqual({ title: "Workflows", order: 60, kind: "menu", icon: "branch-out" })
    expect(p.tabTitle?.(S)).toBe("Workflows")
    expect(h.commands).toHaveLength(1)
    expect(h.commands[0]).toMatchObject({ id: "tree", title: en["command.tree"], group: "Workflows", section: "session", slash: { name: "wf" }, requiresSession: true })
  })

  test("lists the runs of each open session tab's server and Location through RpcAsync on the `dynamic-workflows` RPC", async () => {
    const h = await started({
      tabs: [
        { kind: "session", server: "local", directory: DIR, sessionId: S },
        { kind: "session", server: "local", directory: DIR, sessionId: "ses_b" },
        { kind: "session", server: "http://remote", directory: "/r", sessionId: "ses_r" },
        { kind: "draft", server: "local", directory: "/d" },
      ],
    })
    const lists = h.calls.filter((c) => c.method === "list")
    expect(lists.map((c) => [c.rpcId, c.options.server, c.options.directory, c.input])).toEqual([
      ["dynamic-workflows", "local", DIR, { all: true }],
      ["dynamic-workflows", "http://remote", "/r", { all: true }],
    ])
    // One event subscription for every connected server; plugin.updated is followed too.
    expect(h.subs.map((s) => [s.prefix, s.options?.server])).toEqual([
      ["rpc.dynamic-workflows.", "*"],
      ["plugin.updated", "*"],
    ])
  })

  test("X28 the pill shows the routed session's active run; its row opens the panel on that run, selected and unfolded", async () => {
    const h = await started()
    const v = pill(h)!
    expect(v).toMatchObject({ label: "wf 0/2 · 0 · $0", title: "Workflow deep-research", icon: "branch-out" })
    expect(v.rows).toHaveLength(1)
    expect(v.rows![0]).toMatchObject({ id: "wf_ab12", label: "deep-research", icon: "running" })
    expect(pill(h, "ses_other")).toBeNull()
    v.rows![0]!.run!()
    expect(h.panelCalls).toEqual([["open", "tree", { sessionId: S }]])
    const root = panel(h)
    const runRow = walk(root).find((n) => n.props.role === "listitem" && texts(n).includes("deep-research"))!
    expect(runRow.props.selected).toBe(true)
    expect(texts(root)).toContain("#0 agent 0")
  })

  test("X28 deltas are routed by the event's server and Location, unwrapped either way; one from another server changes nothing", async () => {
    const h = await started()
    const before = h.fires()
    h.emit({ type: "rpc.dynamic-workflows.delta", serverId: "local", directory: DIR, data: { seq: 2, runs: [run({ agents: { total: 2, done: 1, running: 1, queued: 0 } })], agents: [] } })
    expect(pill(h)!.label).toBe("wf 1/2 · 0 · $0")
    expect(h.fires()).toBeGreaterThan(before)
    h.emit({ type: "rpc.dynamic-workflows.delta", serverId: "local", data: { location: { directory: DIR }, data: { seq: 3, runs: [run({ tokens: 2000 })], agents: [] } } })
    expect(pill(h)!.label).toBe("wf 0/2 · 2.0k · $0")
    h.emit({ type: "rpc.dynamic-workflows.delta", serverId: "http://elsewhere", directory: DIR, data: { seq: 4, runs: [run({ cost: 5 })], agents: [] } })
    expect(pill(h)!.label).toBe("wf 0/2 · 2.0k · $0")
  })

  test("X28 the desktop app's own event shape: a bare payload with no Location on the event routes by the runs' directory", async () => {
    // opencode 2.6's desktop host builds each Server.OnEvent value from type, data, serverId and server
    // only: no `directory`, no {location, data} envelope.
    const h = await started()
    h.emit({ type: "rpc.dynamic-workflows.delta", serverId: "local", data: { seq: 2, epoch: null, runs: [run({ agents: { total: 2, done: 1, running: 1, queued: 0 } })], agents: [] } })
    expect(pill(h)!.label).toBe("wf 1/2 · 0 · $0")
    // The same bare shape from another Location of that server changes nothing here.
    h.emit({ type: "rpc.dynamic-workflows.delta", serverId: "local", data: { seq: 3, epoch: null, runs: [run({ directory: "/elsewhere", tokens: 9000 })], agents: [] } })
    expect(pill(h)!.label).toBe("wf 1/2 · 0 · $0")
    const fin = { runId: "wf_ab12", parentSessionID: S, directory: DIR, workflowName: "deep-research", status: "completed", agents: 2, tokens: 1000, cost: 0.5, durationMs: 1000 }
    h.emit({ type: "rpc.dynamic-workflows.finished", serverId: "local", data: fin })
    expect(h.notified).toHaveLength(1)
  })

  test("X29 stop confirms (destructive) and calls `control` on the run's server and Location, then toasts the answer and resyncs", async () => {
    const h = await started()
    button(panel(h), "deep-research", "Stop").props.onPress()
    await flush()
    expect(h.confirms).toHaveLength(1)
    expect(h.confirms[0]).toMatchObject({ confirmLabel: "Stop", destructive: true })
    const control = h.calls.filter((c) => c.method === "control")
    expect(control).toEqual([{ rpcId: "dynamic-workflows", method: "control", input: { runId: "wf_ab12", action: "stop" }, options: { server: "local", directory: DIR } }])
    expect(h.toasts.at(-1)).toEqual({ title: "Workflows", description: "stop done", variant: "success" })
    expect(h.calls.filter((c) => c.method === "list").length).toBe(2)
    // Cancelled: nothing is sent.
    h.state.confirm = false
    button(panel(h), "deep-research", "Stop").props.onPress()
    await flush()
    expect(h.calls.filter((c) => c.method === "control")).toHaveLength(1)
  })

  test("X29 message prompts and sends the trimmed text; a refused control is an error toast; open uses Tabs.Open on the run's server", async () => {
    const h = await started()
    h.state.prompt = "  check the tests  "
    button(panel(h), "#0 agent 0", "Message").props.onPress()
    await flush()
    expect(h.prompts[0]).toMatchObject({ placeholder: en["prompt.placeholder"], confirmLabel: "Send" })
    expect(h.calls.find((c) => c.method === "control")!.input).toMatchObject({ runId: "wf_ab12", action: "message", agentIndex: 0, text: "check the tests" })
    const answer = h.state.answer
    h.state.answer = (c) => (c.method === "control" ? { ok: false, status: 400, json: { type: "rpc.unavailable", message: "not loaded" }, text: "" } : answer(c))
    button(panel(h), "deep-research", "Pause run").props.onPress()
    await flush()
    expect(h.toasts.at(-1)).toEqual({ title: "Workflows", description: "not loaded", variant: "error" })
    button(panel(h), "#0 agent 0", "Open session").props.onPress()
    expect(h.opened).toEqual([{ server: "local", sessionId: "ses_c0", focus: true }])
  })

  test("X29 the scope switch shows every run of the project; folds are kept per tab", async () => {
    const h = await started()
    h.emit({
      type: "rpc.dynamic-workflows.delta",
      serverId: "local",
      directory: DIR,
      data: { seq: 2, runs: [run({ runId: "wf_other", workflowName: "review", parentSessionID: "ses_b", startedAt: 5 })], agents: [] },
    })
    expect(texts(panel(h))).not.toContain("review")
    const sw = walk(panel(h)).find((n) => n.type === "switch")!
    expect(sw.props.checked).toBe(false)
    sw.props.onChange({ checked: true })
    expect(texts(panel(h))).toContain("review")
    expect(walk(panel(h)).find((n) => n.type === "switch")!.props.checked).toBe(true)
    // Another tab keeps its own scope.
    expect(texts(panel(h, "ses_b"))).toContain("review")
    expect(texts(panel(h, "ses_b"))).not.toContain("deep-research")
    button(panel(h), "deep-research", "Collapse").props.onPress()
    expect(texts(panel(h))).not.toContain("#0 agent 0")
    button(panel(h), "deep-research", "Expand").props.onPress()
    expect(texts(panel(h))).toContain("#0 agent 0")
  })

  test("X28 resync every 15 s while a run is active; plugin.updated and a reconnect start over; a 1 s tick redraws the elapsed times", async () => {
    const h = await started()
    const lists = () => h.calls.filter((c) => c.method === "list").length
    expect(lists()).toBe(1)
    const fires = h.fires()
    h.advance(1000)
    expect(h.fires()).toBeGreaterThan(fires)
    h.advance(14_000)
    await flush()
    expect(lists()).toBe(2)
    h.emit({ type: "plugin.updated", serverId: "local", data: {} })
    await flush()
    expect(lists()).toBe(3)
    h.connect(true)
    await flush()
    expect(lists()).toBe(4)
    // Nothing active: no periodic list, no tick.
    h.emit({ type: "rpc.dynamic-workflows.delta", serverId: "local", directory: DIR, data: { seq: 2, runs: [run({ status: "completed", endedAt: 10 })], agents: [] } })
    const quiet = h.fires()
    h.advance(30_000)
    await flush()
    expect(lists()).toBe(4)
    expect(h.fires()).toBe(quiet)
  })

  test("X28 a workflow child's tab targets its parent session and Location (metadata read with Server.Resource)", async () => {
    const h = await started({
      tabs: [{ kind: "session", server: "local", directory: "/work/wt", sessionId: "ses_child" }],
      sessions: {
        ses_child: { id: "ses_child", location: { directory: "/work/wt" }, metadata: { workflowRunId: "wf_ab12", parentSessionID: S } },
        [S]: { id: S, location: { directory: DIR } },
      },
    })
    expect(h.resources).toContain("local:/api/session/ses_child")
    expect(h.calls.filter((c) => c.method === "list").map((c) => c.options.directory)).toEqual([DIR])
    expect(pill(h, "ses_child", "/work/wt")!.label).toBe("wf 0/2 · 0 · $0")
  })

  test("X28 when the RPC is unavailable the pill stays hidden and, after the retries, the panel says why in one line", async () => {
    const h = fakeHost()
    h.state.answer = () => ({ ok: false, status: 400, json: { type: "rpc.unavailable", message: "RPC is unavailable" }, text: "" })
    const c = manualClock()
    setup(h.host, ui, c.clock)
    for (let i = 0; i < 8; i++) {
      await flush()
      c.advance(5000)
    }
    await flush()
    expect(h.pills[0]!.show({ sessionId: S, directory: DIR })).toBeNull()
    const line = texts(h.panels[0]!.render(view, { sessionId: S, directory: DIR, width: 420 }) as Node)
    expect(line.some((s) => s?.startsWith("workflows RPC unavailable"))).toBe(true)
  })

  test("X28 a sync that gave up tries again when the user switches tab or session; a ready one does not", async () => {
    const h = fakeHost()
    const unavailable = () => ({ ok: false, status: 400, json: { type: "rpc.unavailable", message: "RPC is unavailable" }, text: "" })
    const answer = h.state.answer
    h.state.answer = unavailable
    const c = manualClock()
    setup(h.host, ui, c.clock)
    for (let i = 0; i < 8; i++) {
      await flush()
      c.advance(5000)
    }
    await flush()
    const lists = () => h.calls.filter((x) => x.method === "list").length
    const gaveUp = lists()
    expect(h.pills[0]!.show({ sessionId: S, directory: DIR })).toBeNull()
    // The plugin has loaded meanwhile: switching tabs retries, and the pill comes back.
    h.state.answer = answer
    h.tabsChanged()
    await flush()
    expect(lists()).toBe(gaveUp + 1)
    expect(h.pills[0]!.show({ sessionId: S, directory: DIR })!.label).toBe("wf 0/2 · 0 · $0")
    // Ready now: another switch (tab or routed session) does not call `list` again.
    h.tabsChanged()
    h.routedChanged()
    await flush()
    expect(lists()).toBe(gaveUp + 1)
    // Give up again, then route another session of that Location: that retries too.
    h.state.answer = unavailable
    h.emit({ type: "plugin.updated", serverId: "local", data: {} })
    for (let i = 0; i < 8; i++) {
      await flush()
      c.advance(5000)
    }
    await flush()
    const again = lists()
    h.state.answer = answer
    h.routedChanged()
    await flush()
    expect(lists()).toBe(again + 1)
  })

  test("X30 a finished run notifies through Notifications.Notify (dedupe id, parent session and server); only a focused window toasts too", async () => {
    const h = await started()
    const fin = { runId: "wf_ab12", parentSessionID: S, directory: DIR, workflowName: "deep-research", status: "completed", agents: 2, tokens: 1000, cost: 0.5, durationMs: 1000 }
    h.emit({ type: "rpc.dynamic-workflows.finished", serverId: "local", data: fin })
    expect(h.notified).toEqual([
      { id: "dynamic-workflows:local:wf_ab12", title: "Workflow deep-research completed", body: "2 agents · 1.0k tokens · $0.50 · 1.0s", variant: "default", sessionId: S, server: "local" },
    ])
    expect(h.toasts.at(-1)).toMatchObject({ title: "Workflow deep-research completed", variant: "success" })
    const toasts = h.toasts.length
    h.setFocus(false)
    h.emit({ type: "rpc.dynamic-workflows.delta", serverId: "local", directory: DIR, data: { seq: 2, runs: [run({ runId: "wf_2" })], agents: [] } })
    h.emit({ type: "rpc.dynamic-workflows.finished", serverId: "local", data: { ...fin, runId: "wf_2", status: "failed" } })
    expect(h.notified.at(-1)).toMatchObject({ id: "dynamic-workflows:local:wf_2", variant: "error" })
    expect(h.toasts.length).toBe(toasts)
  })

  test("X29 /wf toggles the panel next to the routed session; without one it says so", async () => {
    const h = await started()
    h.commands[0]!.run()
    expect(h.panelCalls).toEqual([["toggle", "tree", { sessionId: S }]])
    h.state.routed = null
    h.commands[0]!.run()
    expect(h.toasts.at(-1)).toEqual({ title: en["command.noSession"] })
  })

  test("closing a tab disposes its sync; Disposing stops every timer and sync", async () => {
    const h = await started()
    h.state.tabs = []
    h.state.routed = null
    h.tabsChanged()
    await flush()
    expect(pill(h)).toBeNull()
    h.state.tabs = [{ kind: "session", server: "local", directory: DIR, sessionId: S }]
    h.tabsChanged()
    await flush()
    expect(h.calls.filter((c) => c.method === "list").length).toBe(2)
    h.dispose()
    expect(h.live()).toBe(0)
    h.advance(60_000)
    await flush()
    expect(h.calls.filter((c) => c.method === "list").length).toBe(2)
  })
})
