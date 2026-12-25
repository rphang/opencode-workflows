# AGENTS.md

Contributor and coding-agent guide for `@rphang/opencode-workflows`, an opencode v2 plugin that
reproduces Claude Code's dynamic workflows (`workflow` tool running a JS orchestration script:
`agent()`, `parallel()`, `pipeline()`, `phase()`, `log()`, `budget`, `workflow()`, resume from
journal). Parity target: `docs/PARITY.md`. The upstream behavior it mirrors is documented at
https://code.claude.com/docs/en/workflows and in the `Workflow` section of
https://code.claude.com/docs/en/agent-sdk/typescript (link to those pages; do not copy them into
the repo).

## Rules

- **TDD.** Write or extend the failing test first, then the code, then run the tests. Never
  finish a change with red tests.
- Run tests with `npx bun test <path>` (Bun is a devDependency; no global bun is needed).
  `npm test` runs the unit and parity suites. `npm run typecheck` (`tsc --noEmit` and the desktop
  companion's `tsc -p src/gui`) must stay clean.
- Do not add dependencies without discussing it first. Runtime dependencies: `psychoscript` (the
  script interpreter; 0.x, pinned exactly, each bump reviewed against the P15/P16 guard tests),
  `acorn`, `ajv`. `@opencode/plugin` is a devDependency and an optional peer (use **`import type`
  only** from it: the host provides it at runtime). The plugin no longer depends on `effect` or
  `@opencode/codemode`: opencode forces its own `effect` on every plugin module, so an interpreter
  built on effect broke whenever the two versions drifted; psychoscript's root entry imports no effect.
  The `@opencode/*` devDependencies follow one opencode release (2.6.4); `engines.opencode` and the
  peer range (`>=2.4.0 <3`) say which hosts are expected to work for the server and TUI parts
  (opencode does not enforce them; the daily canary workflow tests the latest release); the desktop
  part needs 2.6. The TUI build adds devDependencies only (`@opentui/core`, `@opentui/solid` 0.9.18
  and `solid-js` 1.9.17, opencode 2.6.4's catalog, with an npm `overrides` for `solid-js` like
  opencode's own); the TUI provides them at runtime. The GUI build needs nothing more: Bun bundles
  it, and the desktop app provides its host modules.
- The engine (`src/engine.ts` and friends) is host-agnostic. Everything opencode-specific lives in
  `src/opencode/`. Engine tests use the fake runner in `tests/helpers/`.
- The TUI companion (live progress tree) lives in `src/tui/`: `store.ts` is pure and unit-tested; the
  `.tsx` files only render. `dist/tui.js` is built by `scripts/build-tui.ts` with the host modules
  external.
- The desktop app companion (composer pill, side panel tree, finish notice; experimental GUI API,
  opencode 2.6+) is a Psychoscript GUI plugin in `src/gui/`: `model.ts` is pure and unit-tested;
  `window.ts` wires the host (`setup(host, ui)`, all state inside it, no module state; tested with a
  fake host in `tests/unit/gui-window.test.ts`) and `panel.ts` only builds nodes. Both are written
  against the structural port in `port.ts`; only `init.ts` sees the host's types and binds them
  (`src/gui/tsconfig.json`, excluded from the root program). `plugin.toml`, `locales/` and `icons/`
  are the plugin folder's other files. `dist/gui/` is built by `scripts/build-gui.ts` (Bun, CommonJS,
  host modules external). The app's VM runs ES2021 with no node globals: no class fields (declare
  them and assign in the constructor), no `Buffer`/`process`/`Proxy`; the install-docs tests parse the
  bundle as ES2021 and run it in a context without node globals. Target contract 1.21 (no 1.22-only API, except `Sessions.SetOwner`, optional and checked at run time; `tsc -p src/gui` uses the installed, newer
  types, so `tests/unit/gui-contract.test.ts` checks the floor from the host's `@since` tags).
- Both companions share the host-agnostic client logic in `src/client/` (tree store, rows, actions,
  resync driver: no Solid, opentui, SDK, node builtins or class fields). The server entry
  (`src/index.ts`) never imports `src/tui`, `src/gui` or `src/client`; `tests/unit/install-docs.test.ts`
  checks it.
- Every PARITY ID needs a test in `tests/parity/` whose name starts with the ID.
- Plain TypeScript, ESM. Bun loads `.ts` directly in development; `npm run build` produces the
  published `dist/` bundle.
- Keep the repo free of personal data: no absolute local paths, usernames, emails, API keys or
  session transcripts with real paths. Use placeholders such as `<project>` and `<data-dir>`.

## Script sandbox

Scripts run in `psychoscript` 0.20.0 (the confined bytecode interpreter opencode's own codemode wraps
since 2.4; 0.20.0 is the version opencode 2.6.x uses), through its Promise API (`Runtime.make` +
`program(code).run({signal})`, plus a one-time `Runtime.warmup()` at plugin start): async functions,
closures, destructuring, generators, classes (fields, static, getters, `extends`), getters/setters,
Promise, Map/Set/WeakMap/JSON/Math/Date/RegExp, `this`, `bind`/`call`/`apply`, `Object.freeze`,
Buffer, BigInt, typed arrays, `ArrayBuffer`, `DataView`, `Array.fromAsync`; NO `#private`, `new` on
plain functions, `globalThis`, `Reflect`, `Proxy`, `Intl`, `eval`, timers (`queueMicrotask`
included), `performance`, `Atomics`, `SharedArrayBuffer`, `WeakRef`, class static blocks. A failed
run's message is Node-style (`Name: msg` then `at fn (<program>:L:C)` frames, wrapper and prelude
included); `remapMessage` folds it into one line ending in the innermost body frame, `(line N, col
C)`. psychoscript has a global `require(name)`/`import(name)` that return native globals
(`require("Math")`, still true in 0.20.0), so `src/sandbox.ts` hides `require`, guards `crypto`
(typed arrays included), and rejects `import()` to keep the P15 guards intact. Keep `typescript` and
`globalObject` off (P14 relies on acorn rejecting TypeScript; `globalThis` must stay undefined). Host functions are exposed with `Host.fn`; the run uses `translate:
{functions:"error", promises:"error"}`, so a function or a promise inside a host-call argument fails
the call (opencode's codemode 2.4 drops functions and awaits promises, which would reorder agent
indices). Host functions cannot call program functions, so `parallel`/`pipeline`/`budget` are written
in a JS prelude inside the interpreter. Verified: host-global async calls run concurrently, host
errors surface as catchable exceptions, `const Date = ...` shadowing works and `new Date()` on a user
function throws. Known gap (hygiene, not a boundary): `new Date(0).constructor.now()` reaches the clock.

## Live opencode (e2e)

Never run live tests against your real opencode data or config. Use an isolated sandbox inside the
repo (`.sandbox/` is git-ignored):

```sh
# OPENCODE_TEST_HOME: else opencode also loads this repo's AGENTS.md;
# CLAUDE_CONFIG_DIR: else the plugin loads your ~/.claude/workflows (P53)
export XDG_DATA_HOME=$PWD/.sandbox/data XDG_CONFIG_HOME=$PWD/.sandbox/config \
       XDG_STATE_HOME=$PWD/.sandbox/state XDG_CACHE_HOME=$PWD/.sandbox/cache \
       OPENCODE_TEST_HOME=$PWD/.sandbox CLAUDE_CONFIG_DIR=$PWD/.sandbox/claude
npx opencode2 run --standalone --auto --format json -m openai/gpt-5.4-mini "..."
```

Do not edit `src/` while a live run is in progress: opencode reloads the plugin when its source
files change.

The automated suite does this for you: `OPENCODE_E2E=1 npx bun test tests/e2e --timeout 600000`
with `OPENAI_API_KEY` set (see `docs/E2E.md`). Child sessions default to a free `opencode/*`
model. Plugin logs: `.sandbox/data/opencode/log/opencode.log`. Plugin `console` output is not
visible; write debug logs to a file with an absolute path.

Verified live on 2.0.15: `ctx.tool.transform(e => e.add({id, name, description, input: <JSON
Schema>, options:{codemode:false}, execute(input, tctx)}))`; `tctx = {sessionID, agent,
messageID, id, progress, signal}`; `ctx.session.create({title, metadata, agent?, model?,
permissions?, location?, id?})` returns the Session.Info (`.id`); `prompt({sessionID, text})`;
`wait({sessionID})` resolves when idle; `get({sessionID})` → `{model, tokens:{input,output,
reasoning,cache:{read,write}}, cost, outcome:"succeeded"|...}`; `context({sessionID})` → array of
messages; assistant messages are `{type:"assistant", content:[{type:"text", text}|{type:"reasoning"}|...]}`;
`ctx.storage.get/set` work. More API notes: `docs/OPENCODE-API-NOTES.md`.

## Docs map

- `docs/PARITY.md` — behavior spec, one ID per behavior, each with a parity test (`P` = Claude Code
  parity, `X` = extensions marked `EXT`).
- `docs/E2E.md` — live test harness, known gotchas, the demo script.
- `docs/OPENCODE-API-NOTES.md` — observed opencode plugin API behavior (2.0.15 live, 2.3.0 deltas).
- `docs/design/` — approved designs for features beyond Claude Code (steering, live progress tree)
  and design decisions such as how the parent model sees per-agent outputs (`agent-output-access.md`).
- `docs/notes/` — maintainer notes and drafts (not published anywhere).
- `docs/assets/` — images used by the README.
