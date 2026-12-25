# opencode plugin API: verified facts for the workflow runner

The sections after the `Changes in …` ones were observed live on opencode **2.0.15** (`npx opencode2 run --standalone`) using
the throwaway plugins in `tests/e2e/spikes/` (`explore.js`, `runner-live.ts`), unless it is marked
*(source)*, which means it was read from the v2 branch of `anomalyco/opencode` (`packages/core/src`).
The fake in `tests/helpers/fake-opencode-ctx.ts` mirrors these shapes. The first sections list what
changed in later releases (the current pin is **2.6.4**).

## Changes in 2.6.x (2.6.4) *(release notes, plugin types and a live `serve` probe; desktop app not run)*

Read from the 2.6.0–2.6.4 release notes and the `@opencode/plugin` / `@opencode/client` 2.6.4 types.
The plugin's unit and parity suites pass against 2.6.4; the `GET` probes below were run against
`opencode serve` 2.6.4 in a sandbox (no model calls).

- **Desktop app and GUI plugins (breaking).** The desktop app left Electron/SolidJS for a native app
  (Rune). GUI plugins are now Psychoscript plugin folders: the `./gui-experimental` export names a
  `plugin.toml` (`id`, `name`, `version`, `contract`, `entry`, `capabilities`, …; schema in
  `@opencode/plugin/gui-experimental/plugin.schema.json`) whose `entry` is plain CommonJS JavaScript
  run in the app's script VM: ES2021, `require("@opencode/plugin")` and `require("@opencode/ui")`
  only, `task`/`setTimeout`/`setInterval`/`console`, no `Buffer`, `process` or class fields.
  `plugin.defineWindow(ctx => …)` registers contributions (`AddComposerPill`, `AddPanel`,
  `AddCommand`, …) and reads services with `ctx.GetService(name)` (`Server.RpcAsync`,
  `Server.OnEvent`, `Server.Resource`, `Tabs`, `Layout`, `Dialog`, `Toast`, `Notifications`, `I18n`).
  Contract 1.21 is 2.6.0–2.6.3, 1.22 is 2.6.4 (`ui.tree`, `ui.progressBar`, `allServers`, the
  `server-rpc` capability, `Sessions.SetOwner`, `session.row`/`composer.add` menus are 1.22-only).
- **`Host.resolve(...).gui` is a union:** `{format: "psychoscript", manifest}` or
  `{format: "legacy-cjs", file}`, plus `guiError?` when the export exists but cannot be used. The
  server loads only the first; a `.cjs`/`.js` entry logs `legacy Electron .cjs GUI bundle is no
  longer supported; migrate to Psychoscript plugin.toml`, a missing or non-manifest export
  `ignoring invalid ./gui-experimental export`, a bad manifest `ignoring invalid or escaped …` /
  `ignoring unreadable ./gui-experimental plugin.toml manifest`. These are warnings: the server and
  TUI parts keep loading, so the canary scans the logs for them.
- **`GET /api/plugin/gui?id=<id>`** (probed) answers `{data: {directory, manifest, revision,
  options}}` with local paths (no more `code`), so the app loads GUI plugins only from its own local
  sidecar; an unknown id is a 404 `PluginNotFoundError`. `GET /api/plugin` lists
  `features: {server, tui, gui}`. The app asks the user to trust a package plugin's capabilities,
  keyed by a SHA-256 of its files, so every release asks again.
- **Plugin RPC over HTTP** (probed): `POST /api/rpc/<id>/<method>?location[directory]=…` with
  `{input}` answers `{output}`; an unknown plugin is a 400 `{_tag: "RpcError", type:
  "rpc.unavailable"}`, bad input a 400 `rpc.invalid_input`. The event stream (`GET /api/event`)
  sends `{id, type, location?, data}` envelopes; the GUI's `Server.OnEvent` hands the plugin the
  payload, and the companion also accepts the envelope.
- **`experimental.step` session hook** (#70824): runs before each model step (and after a compaction
  inside one) with `{sessionID, first, messages}`; messages pushed there are recorded before the step
  as user messages without going through the inbox (they never wake the session or count as a
  prompt). A candidate for steering delivery; the plugin does not use it yet.
- **`SessionNotFoundError`** (#70874): Promise plugins now get the public
  `{_tag: "SessionNotFoundError", sessionID, message}` (`isSessionNotFoundError` in `@opencode/client`)
  instead of the internal `Session.NotFoundError`; `context.signal` is forwarded to Promise tools.
- **Cross-session tools and subagent depth** (#70264, #71503): default subagent nesting is 2 (the
  `general` agent may spawn subagents), and `opencode.session.create` / `opencode.session.prompt`
  are on by default in local sessions, so a model (a workflow agent included) can create and message
  other sessions unless permissions deny those tools. The plugin denies both tools in every workflow
  child (X33; see "Namespaced tools and their permission key").
- **TUI.** OpenTUI 0.9.18 (`@opentui/solid` drops `TextareaProps.onKeyPress`); `dist/tui.js` needs no
  change.

## psychoscript per opencode release *(source)*

opencode pulls psychoscript in through `@opencode/codemode` (`packages/codemode/package.json` at each
tag). The plugin runs its own instance, pinned to the version of the newest opencode line it targets.

| opencode | psychoscript |
|---|---|
| 2.4.0, 2.4.1 | 0.2.1 |
| 2.4.2, 2.4.3 | 0.3.0 |
| 2.5.0 | 0.15.0 |
| 2.5.1 | 0.16.0 |
| 2.6.0 to 2.6.4 | 0.20.0 (the plugin's pin) |

From 0.5 on, a failed run's message is Node-style (`Name: msg` plus `at fn (<program>:L:C)` frames, and
a source excerpt for parse errors) instead of `msg (line L, col C)`; a thrown non-Error reads
`Uncaught 42` (was `Uncaught: 42`). From 0.20 the VM no longer warms itself up (`Runtime.warmup()`).
opencode 2.6.x's codemode runs it with `translate: {functions:"drop", promises:"await",
arrayBuffers:"preserve"}` and an optional `globalObject`; none of that applies to the plugin's own
instance.

## Changes in 2.4.x (2.4.3) *(source and executed probes; not re-verified live)*

Read from the `v2.3.0..v2.4.3` tags; claims were checked by a second, adversarial pass (source and
probe scripts). The plugin's unit and parity suites pass against 2.4.3.

- **Plugin API surface we call: unchanged.** `SessionDomain` is the same type; the session event
  names and shapes we subscribe to are unchanged; `ctx.session.wait` is still there (only the HTTP
  client's `client.session.wait` is marked deprecated).
- **Request options with a signal.** Plugin API calls take `{signal}` as a second argument
  (#65980, #66041). `ctx.session.wait({sessionID}, {signal})` rejects when the signal aborts
  (`"All fibers interrupted without error"`, not `signal.reason`) and drops the server-side waiter;
  it does **not** interrupt the session. 2.3 ignores the argument.
- **New background job kinds that wake their session:** `video` (registered while a video-capable
  model is configured; `experimental.video_generate:false` turns it off) and `codemode` (only with
  the `full_codemode` flag: an `execute` call started with `background:true` or running past 2
  minutes). They appear in the `experimental.idle` event's `background` list (`video`: `{kind,
  sessionID, path}`, `codemode`: `{kind, sessionID, jobID}`). Job reports are now
  `<background-result kind="…">` (was `<subagent>`). New event `experimental.job.updated
  {info: Job.Info}`; `experimental.job.list/cancel` exist on the client, not in the plugin context.
- **Permission reject batch narrowed** (#64343): rejecting a request rejects the pending requests of
  the same session with the same `source.messageID` (requests without a source all match), no longer
  every pending request of the session.
- **Code Mode / interpreter.** `@opencode/codemode` now wraps **psychoscript**, a separate
  package (#64487 and others; 0.2.1 in 2.4.0/2.4.1, 0.3.0 from 2.4.2, see the table below). codemode runs it with `translate: {functions:"drop", promises:"await"}`:
  a function inside a host-call argument is silently dropped and a promise argument is awaited
  (both were errors before). psychoscript's own default is `"error"`, and its root entry imports no
  `effect`. The plugin therefore runs scripts on psychoscript directly (see AGENTS.md). Newly
  supported in scripts: classes (fields, static, getters, `extends`, but not extending built-ins),
  getters/setters, labeled `continue`, async generators, iterator helpers, `Buffer`, `Error.stack`
  (raw program lines). `toLocale*` follows the host time zone. Still absent: `globalThis`, `Reflect`,
  `Intl`, `eval`, `Function` constructors, timers, `performance`.
- **Upstream overlap:** Code Mode has its own `agent()`/`llm()` with JSON-Schema results behind the
  `codemode_agents` flag (#66278; off in release builds, on with `OPENCODE_FLAGS=codemode_agents` or
  `experimental.codemode_agents`). It runs inside the host's Code Mode, not in this plugin.
- **Still true:** `parentID` and `location` are mutually exclusive and parentID children still post
  reports that wake the parent (only automation runs, `ses_aut_*`, are quiet); no inbox list/cancel,
  no structured session output, no child model inheritance, `vcs.status()` ignores the location.
- **TUI/GUI.** opencode 2.4.3 runs OpenTUI 0.9.9 (the precompiled `dist/tui.js` is byte-identical to
  the 0.8.4 build); the plugin peer floor dropped to `>=0.8.0`. The app catalog icon `outline-steer`
  was removed (#64577); GUI plugins declare their own SVG icons with `Plugin.define({ icons })` and
  read their names from `ctx.icons` (only on the setup context). New TUI slot
  `session.composer.top` and `data.job.list(sessionID)`. Plugins still cannot customise tool-call
  rendering, and GUI plugins still load only in the desktop app.
- **No version contract.** opencode never reads a plugin's `engines.opencode`; the host forces its own
  `effect` and `@opencode/plugin` on every plugin module (packages/plugin/src/runtime.ts), even under
  the plugin's `node_modules`, so a plugin dependency built on `effect` must match the host's.

## Changes in 2.3.0 *(source; not yet re-verified live)*

Read from the `v2.0.15..v2.3.0` tags of `anomalyco/opencode`; the unit and parity suites pass against
the 2.3.0 packages and `tsc` is clean against their types.

Seen live on 2.3.0 (TUI in tmux on Linux, free `opencode/*` models, the 0.3.0 plugin from a
directory install): the plugin loaded with its TUI part, a run's agents ran on their per-agent models
(one `#low` variant), a steering message sent from the agent dialog was read at the agent's next step
boundary (its reply ended with the requested marker), the sidebar `sidebar.content` slot rendered
for the session and for a workflow agent's session, the task notification reached the parent, and an
agent that hit `provider.free-limit` reported that error text (the failed-turn `error`, not the old
generic message). The idle hook, freeform input and background-subagent waits were not exercised.

- **Every `ctx.*` call the plugin makes keeps its 2.0.15 shape** (session, tool, permission, agent,
  model, worktree, storage, rpc, event, command). Type-only changes: `session.wait` moved to
  `ExperimentalSessionApi` (still on `ctx.session`; the client marks the old path "removed in the
  next minor"), `interrupt` now types `resume`, `event.subscribe` takes `{types?, signal?, onActivity?}`
  (#58864), `model.list` returns chat models only by default.
- **Dependencies:** `@opencode/plugin` and `@opencode/codemode` 2.3.0 depend on `effect` 4.1.0;
  codemode 2.3.0 with an older `effect` crashes every run (`fiber.succeedWith is not a function`).
  TUI plugins need OpenTUI 0.8 (`@opentui/*` >= 0.8.4 peer; older pins fail to install).
- **codemode** replaced its interpreter with a bytecode VM (#62642, #63377; 5–90× faster). It adds
  `this`, `bind`/`call`/`apply`, `Object.freeze`/`create`, `structuredClone`, `WeakMap`/`WeakSet`, and
  a global **`require(name)` / `import(name)` that return native globals** (#61151): `require("Math")`
  is the native Math, which bypassed the P15 guards until the sandbox hid `require` and rejected
  `import()`. Host functions still cannot receive functions. A global may return an Effect, which
  codemode interrupts on timeout/abort (#59948).
- **`session.create({parentID})`** is forwarded (#52359), but `parentID` and `location` are
  mutually exclusive (a child is forced into its parent's location), and every `parentID` child
  posts a `<subagent>` report with its last reply into the parent's inbox (steer) after **every**
  completed round and wakes the parent (#63209; the opt-out was removed in #63413). The runner
  therefore keeps creating root sessions (and P63 stays), archived with `session.update({archived: true})`
  (2.5+) as they start: prompting does not unarchive one, and the desktop app closes the open tab of a
  session when it is archived, so not at the end (X34). Upstream's own `subagent` tool is now
  always background (#63391): the call returns at once with the child's sessionID, the caller's
  turn may end, and the job's `<subagent>` report wakes the caller later
  (`core/tool/plugin/subagent.ts`). `session.wait()` is `awaitIdle` over executions only
  (`core/session/run-coordinator.ts`), so it resolves while the job runs; the job is visible to a
  plugin only in the `experimental.idle` event's `background` list. A workflow child that uses the
  tool would be read too early: the runner waits for such jobs through the idle hook (X31).
- **Failure text:** the `{type:"idle", outcome:"failed"}` context message carries
  `error: {type, message, status?}` (#53826). An interrupted step keeps its closed text and its
  assistant message gets `error: {type:"aborted", message:"Step interrupted"}` (#60674). Tokens of an
  interrupted step are still not counted. The runner reports the idle marker's error and skips
  aborted messages when it reads a result or an error (P23).
- **`experimental.idle` session hook:** runs when a session finishes model work with nothing pending,
  before it goes idle; input admitted from it (e.g. `synthetic`) continues the same execution
  (`core/session/runner/llm.ts`; `/goal` uses it). On 2.0.15 registering the name succeeds and never fires.
  Details: hooks are per Location (the instance of the session's directory runs them), run in
  sequence and are awaited; a rejected callback is a defect that fails the execution. After the
  hooks, `SessionInbox.has(…, "input")` counts any pending steer or queued item, `resume:false`
  included, so a steer admitted up to that check continues the execution. The event's
  `background` lists running shells/subagents/images with the owning `sessionID`. It does not run
  after an interrupted or failed execution. The plugin uses it for X22/X23 ("Inbox and steering").
- **Location eviction:** `LocationActivity` no longer evicts a location with an active execution or
  background job (#57416); `experimental.location_idle_timeout` overrides the 60-minute timeout.
- **`ctx.permission.assert({sessionID, agent?, action, resources, save?, metadata?, source?})`** asks
  through the native prompt and honours saved approvals (#54930). Evaluation order is unchanged:
  configured deny (agent rules, then session rules; an unknown agent denies everything), then saved
  approvals, then the `permission.evaluate` hooks (they see `metadata`). A deny, a hook's deny or a
  rejection with feedback rejects with a `Tool.Error` (`_tag: "Tool.Error"`, `message`); a plain
  rejection rejects with the `Permission.DeclinedError` defect (`_tag: "Permission.DeclinedError"`),
  which a tool must rethrow so the step ends. `source: {type:"tool", messageID, id}` ties the prompt
  to a tool call. There is no abort signal: the adapter runs it in its own fiber, and core drops a
  pending prompt only when that fiber ends, so a prompt stays until answered even after the tool call
  is cancelled. `permission.list({sessionID})` lists the session's pending requests (`{id, action,
  resources, source?, metadata?, …}`) and `permission.reply({sessionID, requestID, decision:
  "once"|"always"|"reject", message?})` answers one; a `reject` also rejects every other pending
  request of that session. P76 uses assert, and list + reply to withdraw a prompt nobody waits on.
- **Session `context` hook** (`ctx.session.hook("context", cb)`): runs before each primary model
  request with `{sessionID, agent, model: {providerID, id, variant?}, system, messages, options,
  tools: {[name]: {description, input}}}` (a copy); deleting a `tools` key drops that tool from the
  request (core/src/session/model-request.ts). X24 uses it with `ctx.model.list()`'s
  `capabilities.freeform`, the field core checks before it sends a tool's freeform encoding.
- **`ctx.vcs.status` still ignores the location**; keep the git shell-out.
- **Freeform tool input** (#61703): `freeform: {type:"text"}` on a tool whose input schema has exactly
  one property (a required string) lets models whose models.dev capabilities list it send raw text.
- **Plugin resolution:** a local directory whose `package.json` has `name` and `exports` resolves
  through them like the published package (#55246), so a checkout must be built; `rpc.call` no
  longer waits for plugins to load (#62796), so a TUI's first call can fail with `rpc.unavailable`.
- **TUI:** keymap layers can be registered at setup (#53010); `dialog.select` takes `search` and
  footer `actions` (#53009); a `sidebar.content` slot `{sessionID}`; a slot rendering a bare string
  throws. OpenTUI 0.8 still JSX-compiles only files outside `node_modules`, so `dist/tui.js` stays
  precompiled. GUI (desktop/web app) plugins are new and experimental (`./gui-experimental` export).
- **GUI entry resolution (2.3–2.5; replaced in 2.6, see above):** `Host.resolve(...).gui` is the package's `./gui-experimental` export (or
  `gui-experimental.cjs`/`.js` at the root of a directory without `exports`), and only a `.cjs`/`.js`
  file counts: the app evaluates it as CommonJS text (`new Function("require", "module", "exports",
  code)`) in each window and in its main process (window-only modules such as `solid-js` are inert
  placeholders there). Its default export must be `Plugin.define({ os?, i18n?, stores?, setup?, main? })`
  with a setup; it may require only the modules the preset lists (`@opencode/plugin/gui/vite`). The
  app's main process lists the plugins of its own server only; a window `setup` is synchronous, and
  `ctx.client` is that server's client, so calls for a session go through `ctx.servers.get(id).client`.
  RPC `events.on` does not reconnect after its stream ends.

## Session API (`ctx.session`)

- `create({title?, metadata?, agent?, model?, permissions?, location?, id?})` returns the
  Session.Info object:
  ```json
  {"id":"ses_…","projectID":"c5e10c0c9e…","model":{"id":"gpt-5.4-mini","providerID":"openai","variant":"default"},
   "cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},
   "time":{"created":…,"updated":…},"title":"[wf:live1] plain",
   "metadata":{"workflowRunId":"live1","workflowAgentIndex":0,"parentSessionID":"ses_…"},
   "permissions":[{"action":"workflow","resource":"*","effect":"deny"}, …],
   "location":{"directory":"C:\\…\\rproj"}}
  ```
  - `model` is `{providerID, id, variant?}`. If you omit it, the child does **not** inherit the
    parent's model. It gets opencode's default (a free `opencode/*` model), and `get()` shows no
    `model` field. So the runner always passes a model explicitly: `opts.model`, else the `agentType`
    agent's own `model` (`agent.get` → `Agent.Info.model`), else the parent's model (P25, P27).
  - A `variant` is stored as given, e.g. `{…, "variant":"high"}`. When no variant is given, opencode
    fills in `"default"`.
  - The plugin `create` has no `parentID` *(source: plugin/host.ts)*. The default `location` is the
    plugin's own location.
  - `metadata` and `permissions` are stored verbatim and returned by `get()`.
- `prompt({sessionID, text})` returns immediately with
  `{id, sessionID, time, type:"user", payload:{text}, delivery:"steer"}`.
- `wait({sessionID})` resolves with `undefined` once the session is idle.
- `get({sessionID})` returns Session.Info with cumulative `tokens`, `cost` (USD), and
  `outcome: "succeeded" | "failed" | "interrupted"`, plus `time.idle`.
- `context({sessionID})` returns an array of messages:
  - `{type:"user", text}`
  - `{type:"assistant", agent, model, content:[{type:"reasoning",…}|{type:"text",text}|{type:"tool", name, state:{status, input, content:[{type:"text",text}]}}], finish, cost, tokens, error?}`
  - `{type:"idle", outcome}`
- `interrupt({sessionID})` returns `{interrupted:true}`. The following `wait()` resolves and `get()`
  reports `outcome:"interrupted"`. **The tokens and cost of an interrupted turn are not counted**:
  `get()` showed 0 for all of them after interrupting a turn that had streamed for about 2.5
  seconds. As a result, stopped agents report whatever usage had been recorded before the stop.
- `synthetic({sessionID, text, description?, metadata?, delivery?, resume?})` puts an item in the
  session inbox and returns within a few ms with `{id, sessionID, type:"synthetic", delivery, …}`.
  See "Inbox and steering" below.
- `interrupt({sessionID, resume:true})` ends the current step and lets the session carry on with a
  successor execution that reads the inbox (verified live; used by urgent steering, X08). On an
  **idle** session it interrupts nothing (`{interrupted:false}`) but still starts an execution when
  a steer item is pending, and does nothing when none is (`execution.interrupt` →
  `SessionInbox.nextPromotable` → `wake`; the server API documents it as "resumes pending steering
  input"). Verified live in e2e `steer.test.ts` ("X03 opencode: …"). The runner uses this to deliver
  a steer that missed the turn.
- `wait()` is `execution.awaitIdle`: after an execution settles it checks again, so it also covers a
  successor execution started at settle or by a wake that happened before `wait()` was called.
- **Terminal failure** (tested with an unknown model `openai/no-such-model-xyz`): `wait()` resolves
  within milliseconds and `get().outcome` is `"failed"`. `context()` contains **only**
  `[user, {type:"idle", outcome:"failed"}]`, with no assistant message and no error text. When an
  assistant message does exist, `error: {type, message, status?}` is set on it *(types)*. The
  runner reports that message, or a generic "agent session failed (terminal error)". (2.3.0: the
  failed idle marker carries the error itself, and the runner reports it first.)

## Inbox and steering (X01–X08)

Verified live on 2.0.15 with a throwaway spike plugin (children on `openai/gpt-5.4-mini` calling a
3-second tool), and in `packages/core/src/session/{inbox,execution,run-coordinator}.ts` and
`runner/llm.ts` *(source)*:

- **`delivery:"steer"` items are promoted before every model step.** The drain loop in
  `runner/llm.ts` checks the inbox before each step, so a steer sent mid-turn becomes a user-role
  context message `{id, type:"synthetic", text, description?, metadata?}` at the next step
  boundary of the **same** execution: one execution, `wait()` resolves once, outcome
  `succeeded`. It is not read mid-step: the step in progress and all its tool calls finish first.
- **The returned `id` is the id of that context message**, so "was it delivered?" is
  `context().some(m => m.id === res.id)`. Its `time.created` is the delivery time.
- **`resume:false` can orphan a message.** A steer that lands after the drain loop's last check
  (as the final step starts), or while the session is idle, stays in the inbox and is never read
  (3 out of 3 live attempts). `resume:true` behaves the same mid-turn, and at the end of a turn
  wakes the session into a successor execution that reads it. `wait()` follows successor
  executions, but one started after `wait()` resolved is only seen by a later `wait()`. In the
  e2e runs (`tests/e2e/steer.test.ts`), messages sent up to 0.8 s after a child's last tool call
  returned were still read in the same execution: when a step finishes with items in the inbox,
  opencode takes another step.
- **Worktree children** (another Location) receive steers sent by the parent Location's plugin
  instance: `synthetic()` addresses the session by id (verified live).
- **`delivery:"queue"` runs as an extra turn after the current one**, and its reply becomes the
  last assistant message: for a workflow agent it would replace the result. The plugin never uses
  it for steering (only for the parent's task notification, P06).
- **`interrupt({resume:true})`** gives `execution.interrupted{reason:"user"}`, then a new execution
  that reads the inbox; `get().outcome` ends `succeeded`. The interrupted step's tokens are lost
  from the session usage, and the history gets an `{type:"idle", outcome:"interrupted"}` marker.
- The plugin API cannot list or cancel inbox items (`DELETE /api/session/:id/inbox/:inboxID` exists
  over HTTP only). opencode's session view does not render synthetic messages, so a steering
  message is visible in `/workflows <runId>` and `agents/<i>.json`, not in the child's transcript
  view (it is in the child's `context()`).

- **A parked steer is promoted in a step of its own, before queued items.** `promote()` publishes
  every pending steer and returns; a queued item is promoted at the next boundary. So a session
  with a parked `resume:false` steer (for example `/workflows` output) and a queued `resume:true`
  item (the task notification) runs two model steps when it wakes: one answering the steer, one
  the queued item. Reproduced live in e2e `steer.test.ts`.

How the runner uses this (design: `docs/design/steering-and-live-tree.md` §A.4): a message is sent
with `synthetic({delivery:"steer", resume:false})` only while the agent's turn runs, so it never
wakes the child by itself. When `wait()` resolves the runner stops accepting messages for that turn
and checks every sent id in `context()`. If one is missing (it arrived after the turn's last step
boundary and is parked), the runner calls `interrupt({resume:true})`, which starts the successor
turn that reads it, and checks again with a short backoff (about 2 s) before it reads the result,
then waits once more so the reply to a late message is complete. A message still missing then is
reported `undelivered` and stays parked: no turn ever runs after the result was read. A send whose
`synthetic()` returned no id gets the same wake and one short extra wait, and stays `sent`.
Messages for an agent that has no session yet are appended to its first prompt instead. (Before
0.2, messages went out with `resume:true`, which could start a successor turn after the runner
had given up verifying: that turn ran unread and its tokens were never counted.)

**opencode 2.3+: the `experimental.idle` hook** *(source; not yet live-verified)* closes most of
that race inside the execution (`src/opencode/idle.ts`, X22/X23). The plugin instance registers it
at setup (unless `OPENCODE_WORKFLOW_IDLE_HOOK=0`) and keeps a map of its live children (session id
→ mailbox, schema, stopping). When a child is about to go idle the hook stops its mailbox
(`finishing`), awaits sends in flight, and returns with the window reopened when a sent message is
not in `context()` yet: it waits in the inbox, so opencode continues the same execution with it.
A later message is refused `finishing` rather than parked; if the execution goes on anyway (another
plugin's idle hook, a user prompt, the cap), the session `context` hook, which runs before every
model request, reopens the window the hook closed. While the child's own subagent or image job
runs, the hook only records it (`workflow-jobs/<sessionID>` in `ctx.storage`) and the runner keeps
waiting after `wait()` until a report lists none (X31). For a schema agent without an accepted
submission it then sends the re-prompt text as a `resume:false` steer (a nudge, counted in the P21
budget through the submit registry). The verification and wake above stay as the fallback for
2.0.15, worktree children (their hook runs in the worktree instance, which has no mailbox; it can
still nudge through the shared storage), a hook that hit its 3 s cap, and interrupted or failed
turns. The plugin does not subscribe to `session.inbox.delivered` instead of checking
`context()`: the check is still needed for the fallback paths, and one mechanism is simpler.

## RPC, events and TUI plugins (X11–X16)

Verified live on 2.0.15: a throwaway spike (local `.tsx` TUI plugin) and the packaged plugin
installed from a local registry into an isolated sandbox (design: `docs/design/steering-and-live-tree.md`).

- **`ctx.rpc.register(definition, handlers)`** resolves `{events: {emit(name, data)}, dispose()}`.
  `definition` is plain data: `{id, methods: {name: {input, output}}, events: {name: {schema}}}` with
  JSON Schema values. Handlers must return JSON (`rpc.invalid_output "Expected JSON value"`
  otherwise); an input that fails its schema is rejected before the handler runs
  (`rpc.invalid_input`).
- **Over HTTP:** `POST /api/rpc/<id>/<method>` with header `x-opencode-directory: <url-encoded dir>`
  and the body **`{"input": {...}}`**; the reply is `{"output": {...}}`. A bare `{...}` body gives
  `{"_tag":"RpcError","type":"rpc.invalid_input","message":"Expected object"}`. The call goes to the
  plugin instance of that Location (booting it if needed).
- **RPC events** are published on the one global `/api/event` stream as `rpc.<id>.<name>`, with the
  emitting instance's `location.directory`. A TUI receives the events of every Location (the spike saw
  a worktree Location's events), so the client filters them itself. Calls are routed per Location;
  events are not.
- **`ctx.event.subscribe({signal})`** is an async iterable of every event. Child-session events used
  by the activity overlay: `session.step.started {model:{id, providerID}}`,
  `session.tool.input.started {id, name}`, `session.tool.called {id, input}` (no `name`: map it from
  the `id`), `session.text.started|delta {delta}|ended {text}`, `session.reasoning.*`,
  `session.usage.updated {cost, tokens}` (cumulative), `session.inbox.delivered`.
- **TUI entry.** `Host.resolve` returns `{server, tui, rpc}`: for a package it resolves
  `<name>/tui` through `exports`, for a directory `<dir>/tui`. When a TUI entry exists the server
  reports `features.tui` and the TUI imports it. The TUI swaps in its own `solid-js`, `solid-js/store`,
  `@opentui/*` and `@opencode/plugin/tui` for plugin modules, **including ESM files under
  `node_modules`** (`"type": "module"`), but it **JSX-compiles only local files**. So the published
  `dist/tui.js` is precompiled with `@opentui/solid`'s Babel transform (Solid universal mode) and
  keeps those modules external. Verified: installed as `@rphang/opencode-workflows@0.2.0-live.2` from
  a local registry, it loaded (`features:{server:true,tui:true}`) and rendered the footer and panel.
- **TUI API used:** `ui.slot({append:"prompt.footer.status" | "home.footer.status" | "session.panel" |
  "app"})`; `ui.panel.open(name)` works on a session route only and gives the panel focus;
  `<leader>left`/`<leader>right` move focus between session and panel. A `keymap.layer` created in
  the panel's render with `enabled: () => input.focused` receives plain keys (`up,k`, `return`, `x`,
  `shift+m`, `escape`). `ui.tabs.focus(childSessionID)` opens a workflow child in a new tab.
  `ui.dialog.confirm`/`prompt`/`select` and `ui.toast.show` work from a keymap command.
- **`attention.notify`** returns `{ok, notification, sound, skipped?}`: `skipped:"attention_disabled"`
  unless `cli.json` sets `attention.notifications` (or `.sound`), and `"focus_unknown"` in Windows
  conhost, which does not report focus. The plugin then shows a toast (seen live).
- **Windows conhost draws emoji-capable symbols (✉ ⚙ ✎) two cells wide** while opentui counts one, so
  the rest of the line shifts and characters get overwritten. The tree uses narrow glyphs only
  (● ✓ ✗ ◌ » and box-drawing).

## Permissions (P60/P61)

- A rule has the shape `{action, resource, effect: "allow"|"deny"|"ask"}`. For tools, `action` is
  the tool name (or `tool.options.permission`, if set).
- Effective rules are the agent's rules followed by the session's `permissions`. Evaluation uses
  `findLast`, so **later rules win** *(source: permission.ts)*.
- A tool whose last matching rule is `{resource:"*", effect:"deny"}` is **removed from the tool
  list** *(source: tool.ts `whollyDisabled`)*. **Verified live** with a `session.hook("context")`
  that logs `Object.keys(input.tools)`:
  - The parent session sees `…,workflow,workflow_submit`.
  - A child with `[{action:"workflow",resource:"*",effect:"deny"}, {action:"workflow_submit",…,"deny"}]`
    sees neither tool.
  - A schema child with `…workflow_submit allow` sees `workflow_submit` but not `workflow`.
- Parent sessions created by `opencode run` have **no** session-level `permissions` field (it is
  undefined), so there is usually nothing to copy. Restrictions such as Plan mode live in the
  **agent's** rules (`plugin/plan.ts` pushes `edit * deny` onto `plan`), so the runner creates the
  child with the parent's current agent (tool `ctx.agent`, else `Session.Info.agent`); with a
  different `agentType` it appends the parent agent's deny/ask rules to the child's session rules.
- `ctx.agent.get({agentID})` returns `{location, data: Agent.Info}` (`data.mode`:
  `"subagent"|"primary"|"all"`, `data.permissions`) and rejects with `Agent not found: <id>`.
  opencode's subagent tool refuses `mode === "primary"` and asserts `{action:"subagent",
  resource:<agent id>}` *(source: tool/plugin/subagent.ts)*; the runner mirrors both checks.
- File reads are gated by `external_directory` (resource `<dir>/*`, for paths outside the location
  and project directories) then `read` (resource: path relative to the location, or the absolute
  path) *(source: file-access.ts)*. Default agents allow `external_directory` for opencode's tmp,
  config and tool-output dirs; unmatched → `ask`. `scriptPath` checks mirror this (P76).

- **Asks and forms in children are never seen** *(source + live probe)*. The TUI shows (and
  auto-accepts) permission requests and question forms only for the viewed session and its
  `parentID` family; `opencode run --auto` answers only its own session. Plugin children have no
  parentID, so a child's "ask" (default agents ask for `external_directory` and `*.env` reads) or a
  `question` call waits forever. Fix (P63): children get `question` denied, and
  `ctx.permission.hook("evaluate", e => …)` rewrites `e.effect` "ask" → "deny" (plus `e.message`)
  for sessions whose metadata has `workflowRunId`. The hook sees the effect after saved "always"
  approvals *(source: permission.ts `evaluateInput`)*. Both the permission service and the hook
  registry are **per location**, so only the plugin instance loaded for the child's location sees
  its evaluations, and `ctx.permission.list({sessionID})` only lists requests in that location.
- **Namespaced tools and their permission key (2.6.4)** *(source)*. A tool registered with
  `options.namespace` gets the id `<namespace with "." → "_">_<name>` (`tool/runtime.ts`
  `effectiveName`). A request's tool list is built from the agent rules followed by the session's
  `permissions` (`session/context.ts`), and a tool is dropped when its key
  (`options.permission ?? id`) is denied for every resource (`tool.ts` `snapshot`; Code Mode's
  `check` filters the same way). The 2.6 cross-session tools (`tool/plugin/cross-session.ts`,
  namespace `opencode.session`, only when `environment.local`) are therefore keyed
  `opencode_session_create` and `opencode_session_prompt`, and do no permission check of their own.
  Their only guard is the subagent depth limit (`session/subagent-depth.ts`), which returns at once
  for a session without `parentID`, so it never applies to plugin children. The runner denies both
  keys in every child (X33).

## Plugin lifetime *(source)*

- A plugin instance is scoped to its location. Its cleanup runs on shutdown, and also on a live
  server when `Plugin.activate` closes every plugin after the first definition whose (id, revision)
  changed (adding or updating a plugin that sorts earlier, a pending npm install finishing), and
  when `LocationActivity` evicts a location after 60 minutes without durable session events there
  (it interrupts that location's active sessions, then `locations.invalidate`).
- `ctx.session.update({sessionID, title})` publishes a durable `Session.Renamed` event even when the
  title is unchanged; that event carries the session's location and refreshes its idle timer. The
  host uses it as a keep-alive for the parent while a run is active (every 20 min). Title
  generation compares title values, so a same-title rename does not block it.

## Tools

- `ctx.tool.transform(e => e.add({name, description, input: <JSON Schema>, options:{codemode:false}, execute}))`.
  `execute(input, tctx)` returns `{content: string | [{type:"text",text}], output?, metadata?}`.
  Returned content is shown to the model as the tool result, as the retry trace below shows.
- **Tools are registered per location (plugin instance).** A session whose `location` is another
  directory, such as a worktree, only sees the tools of the plugin instance loaded for that
  directory. In `explore.js` the plugin lived in an uncommitted `.opencode/`, the worktree did not
  have it, and the child could not find the tool. Consequences:
  - For worktree agents with a schema, the plugin must also load in the worktree. Either install it
    globally (`~/.config/opencode`), or ship it in a committed `.opencode/`.
  - The `workflow_submit` call is then handled by the worktree's instance. For that reason the
    submit registry mirrors its state to `ctx.storage`.
- **`ctx.storage` is shared across plugin instances.** It is backed by one global KV with the
  namespace `plugin:<hex(pluginID)>:` *(source: plugin/host.ts `storage`)*. **Verified live**: in
  `wtschema`, a schema agent inside a worktree submitted through the worktree instance's tool, and
  the runner in the parent instance read the accepted value. The `workflow-submit/<sessionID>` keys
  were gone from the `kv` table afterwards.

## Structured output: live retry trace

Schema `{code: {type:"string", pattern:"^ZX-[0-9]{4}$"}}`, prompt "submit 'abc'":
```
workflow_submit {"output":{"code":"abc"}}     -> "Output failed schema validation:\n/code: must match pattern \"^ZX-[0-9]{4}$\"\nFix the output and call workflow_submit again."
workflow_submit {"output":{"code":"ZX-0000"}} -> "Output accepted. …"
```
The runner returned `{status:"completed", value:{code:"ZX-0000"}}` with a single prompt. The model
retried inside the same turn.

## Models (P25/P26)

- `ctx.model.list()` returns `{location, data: ModelInfo[]}`. Each entry is
  `ModelInfo = {id, modelID, providerID, name, variants:[{id,…}], enabled, time:{released}, …}`.
  In this run it listed 62 models. Observed variants:
  - `openai/gpt-5.4-mini`: `none, low, medium, high, xhigh`
  - `openai/gpt-5`: `minimal, low, medium, high`
  - `opencode/mimo-v2.6-flash-free`: none
  - `opencode/muse-spark-1.3-contributor-free`: `minimal … xhigh`
- `ModelInfo.id` can differ from `modelID`. For example, `gpt-5.4-mini-fast` has
  `modelID: gpt-5.4-mini`. The session model ref uses `id`.
- **Verified live**: `effort:"high"` on the default model `openai/gpt-5.4-mini` produced a child
  whose `get().model` is `{…,"variant":"high"}`.

## Worktrees (P28)

- `ctx.worktree.create({projectID, name?, directory?, from?, branch?})` returns `{directory}`.
  `projectID` is `parent.projectID`, which equals `ctx.location.project.id`. The directory defaults
  to `<XDG_DATA_HOME>/opencode/worktree/<projectID[0:6]>/<name>` *(source: worktree/strategies.ts)*.
  A git project is required (in a non-git directory the project id is `"global"`). `branch` is a
  starting ref, not a new branch name.
- A session created with `location:{directory: worktree}` runs inside that directory, and opencode
  loads (activates) the plugins for that location (`setup` ran again with the worktree directory).
- `ctx.worktree.remove({projectID, directory, force:false})` returns `undefined` and deletes the
  directory (**verified live**: `wf-live1-4` and `wf-live1-6` were removed).
- `ctx.vcs.status({location:{directory: worktree}})` **ignores the directory** and reports the
  plugin's own location, which is the main checkout. For that reason the runner detects changes
  with `git status --porcelain` plus a comparison of `rev-parse HEAD` against the value recorded at
  creation, run through `node:child_process` in the worktree directory. **Verified live**: the
  `wtdirty` agent created `hello.txt`, so the worktree was kept and reported through
  `onUpdate({worktree})`. `git status` there shows `?? hello.txt`.

## Tool context

`tctx = {sessionID, agent, messageID, id, progress, signal}`. `progress(metadata)` returns a Promise.

## Live verification recipe

```sh
S=$PWD/.sandbox
# own git project + committed loader (so worktrees load the plugin too)
cd $S/rproj   # git repo; .opencode/plugins/loader.js = export { default } from "<abs>/tests/e2e/spikes/runner-live.ts"
export XDG_DATA_HOME=$S/r-data XDG_CONFIG_HOME=$S/r-config XDG_STATE_HOME=$S/r-state XDG_CACHE_HOME=$S/r-cache
export SPIKE_LOG="$(cygpath -w $S/r-live.log)"
npx opencode2 run --standalone --auto --format json -m openai/gpt-5.4-mini "Call the rt_live tool with mode=all and then reply OK."
```

Setup notes:
- The loader must be a **static** re-export. A top-level-await dynamic `import()` in the loader
  never activated: the run hung until timeout with a `Transport` error.
- Now and then (1 run in 5) `opencode run` stalls at startup: the server logs "cli starting" and
  the plugin never loads. Re-running the same command worked.
- To inspect finished sessions, read `r-data/opencode/opencode.db` with `bun:sqlite`: tables
  `session_message` (`data` JSON) and `kv`.

Live results (2026-09-23): `plain`, `schema`, `effort`, `abort` (stopped after 3s, child
`outcome:"interrupted"`), `wtclean` (removed), `wtdirty` (kept), `wtschema` (cross-instance
submit), and `retry` all behaved as specified.

## Plugin install resolution

- **A sandbox inside a checkout of this package breaks package installs.** With `XDG_CACHE_HOME`
  under the repo, resolving `@rphang/opencode-workflows/server` from the (not yet existing) cache
  directory falls back to Node's package *self-reference* (the repo's own `package.json` has that name
  and `exports`), so opencode loads the checkout's `dist/` and never installs the published copy. Put
  a `package.json` with another name at the sandbox root. Also seen once on Windows: the install's
  staging-directory rename failed with `EPERM`; restarting the server retried it and it worked.

- A config entry `"plugins": ["file:///<dir>"]` (or a plain directory path, or
  `{"package": "file:///<dir>", "options": {...}}`) is resolved by `Host.resolve({directory})`
  (`@opencode/plugin/dist/host.js`). On 2.0.15 it tried `<dir>/server` then `<dir>/index` and
  **ignored package.json `main`/`exports`** *(source)*, hence the root `server.ts` of 0.2.x; since
  2.3.0 it follows `exports` (see the first section), so the checkout must be built. **Verified live** on 2.0.15
  (`.sandbox/review/probe-install2.ts`, `opencode serve`): both directory forms load the plugin, and
  `options: {disabled: true}` reaches `setup` (plugin active, no workflow commands).
- A file target (`.../src/index.ts`) is rejected with `configured plugin path must be a directory`;
  the legacy `"plugin"` key and the tuple form `[url, options]` load nothing, silently.
- Loader files in a `plugins/` directory (`~/.config/opencode/plugins/`, `.opencode/plugins/`) always
  get `options: {}`.
