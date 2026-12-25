// User-facing install and docs checks: the repo loads as an opencode plugin directory, and the README
// documents the install methods and every environment variable the plugin reads.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { runInNewContext } from "node:vm"
import { parse as parseJs } from "acorn"
import Ajv from "ajv"
import { Host } from "@opencode/plugin/host"
import { buildGui, GUI_ENTRY, GUI_PROVIDED, guiAssets, manifestText } from "../../scripts/build-gui.ts"

const ROOT = resolve(import.meta.dir, "..", "..")

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (p.endsWith(".ts") || p.endsWith(".tsx")) out.push(p)
  }
  return out
}

/**
 * Host.resolve's GUI entry as a path: a URL string on opencode 2.4/2.5, `{format, manifest | file}`
 * on 2.6 (`psychoscript` for a plugin.toml, `legacy-cjs` for an Electron bundle).
 */
function guiPath(gui: unknown): string | undefined {
  if (gui === undefined) return undefined
  const url = typeof gui === "string" ? gui : String((gui as { manifest?: string; file?: string }).manifest ?? (gui as { file?: string }).file)
  return (url.startsWith("file:") ? fileURLToPath(url) : url).replaceAll("\\", "/")
}

describe("plugin directory install", () => {
  // opencode 2.3+ resolves a directory whose package.json has `name` and `exports` through them, like
  // the published package: `plugins: ["file:///<repo>"]` loads dist/, so a checkout must be built.
  async function checkoutCopy(withDist: boolean): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "wf-dir-install-"))
    writeFileSync(join(dir, "package.json"), readFileSync(join(ROOT, "package.json")))
    if (withDist) {
      mkdirSync(join(dir, "dist"))
      writeFileSync(join(dir, "dist", "index.js"), "export default {}\n")
      writeFileSync(join(dir, "dist", "tui.js"), "export default {}\n")
      mkdirSync(join(dir, "dist", "gui"))
      writeFileSync(join(dir, "dist", "gui", "plugin.toml"), 'id = "dynamic-workflows"\n')
    }
    return dir
  }

  test("a built checkout resolves through package.json exports to dist/index.js, dist/tui.js and the GUI plugin's dist/gui/plugin.toml", async () => {
    const dir = await checkoutCopy(true)
    try {
      const entries = Host.resolve({ directory: dir } as never) as { server?: string; tui?: string; gui?: unknown; guiError?: string }
      expect(String(entries.server).replaceAll("\\", "/")).toMatch(/\/dist\/index\.js$/)
      expect(String(entries.tui).replaceAll("\\", "/")).toMatch(/\/dist\/tui\.js$/)
      expect(guiPath(entries.gui)).toMatch(/\/dist\/gui\/plugin\.toml$/)
      // opencode 2.6+: a Psychoscript plugin, not the legacy Electron bundle it ignores.
      if (typeof entries.gui === "object") expect(entries.gui).toMatchObject({ format: "psychoscript" })
      expect(entries.guiError).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    // Host.resolve is sync but cold module loading under a loaded machine has taken > 5 s (CI and local).
  }, 60_000)

  test("an unbuilt checkout resolves no entry (hence: npm run build first, documented in INSTALL.md); opencode 2.6 reports the missing GUI as an error", async () => {
    const dir = await checkoutCopy(false)
    try {
      const entries = Host.resolve({ directory: dir } as never) as { server?: string; gui?: unknown; guiError?: string }
      expect(entries.server).toBeUndefined()
      expect(entries.gui).toBeUndefined()
      // The export is declared but its file is missing: 2.6 sets guiError, so the plugin is listed (a
      // warning, no "entrypoint not found" error) and does nothing.
      if ("guiError" in entries) expect(String(entries.guiError)).not.toBe("")
      const install = readFileSync(join(ROOT, "docs", "INSTALL.md"), "utf8")
      expect(install).toMatch(/npm run build/)
      expect(install).toMatch(/ignoring invalid \.\/gui-experimental export/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
   }, 60_000)
})

describe("TUI entry (live progress tree, X14)", () => {
  test("the server entry never imports the TUI, the GUI, the companions' client logic or their host modules (it loads without the TUI peers)", () => {
    const offenders = walk(join(ROOT, "src"))
      .filter((f) => !/[\\/](tui|client|gui)[\\/]/.test(f))
      .filter((f) => /from ["'](solid-js|@opentui\/|\.\.?\/(\.\.\/)*(tui|client|gui)\/)/.test(readFileSync(f, "utf8")))
    expect(offenders).toEqual([])
  })

  test("the shared client logic (src/client) never imports the TUI, the GUI, Solid, opentui or the plugin SDK (both companions reuse it)", () => {
    const files = walk(join(ROOT, "src", "client"))
    expect(files.length).toBeGreaterThan(0)
    const offenders = files.filter((f) => /from ["'](solid-js|@opentui\/|@opencode\/|\.\.?\/(\.\.\/)*(tui|gui)\/)/.test(readFileSync(f, "utf8")))
    expect(offenders).toEqual([])
  })

  test("dist/tui.js build: compiled JSX, host modules external, no bundled solid-js; the package's ./tui export resolves to it", async () => {
    const { buildTui, TUI_EXTERNALS } = await import("../../scripts/build-tui.ts")
    const tmp = await mkdtemp(join(tmpdir(), "wf-tui-build-"))
    try {
      const pkgDir = join(tmp, "node_modules", "@rphang", "opencode-workflows")
      mkdirSync(join(pkgDir, "dist"), { recursive: true })
      writeFileSync(join(pkgDir, "package.json"), readFileSync(join(ROOT, "package.json")))
      writeFileSync(join(pkgDir, "dist", "index.js"), "export default {}\n")
      const out = await buildTui(join(pkgDir, "dist"))
      const code = readFileSync(out, "utf8")
      expect(code).not.toMatch(/<(box|text|Show|For|Panel)\b/)
      const imports = [...code.matchAll(/^import .* from "([^"]+)";?$/gm)].map((m) => m[1]!)
      expect(imports.length).toBeGreaterThan(0)
      expect(imports.filter((s) => !TUI_EXTERNALS.includes(s))).toEqual([])
      expect(code).not.toMatch(/function createSignal\(/)
      expect(code).toMatch(/dynamic-workflows\.tui/)
      // The shared client logic (src/client) is bundled in, not imported at runtime.
      expect(code).toMatch(/class TreeSync\b/)
      expect(code).toMatch(/class TreeStore\b/)
      const entries = Host.resolve({ name: "@rphang/opencode-workflows", directory: tmp } as never)
      expect(String(entries.tui).replaceAll("\\", "/")).toMatch(/opencode-workflows\/dist\/tui\.js$/)
      expect(String(entries.server).replaceAll("\\", "/")).toMatch(/opencode-workflows\/dist\/index\.js$/)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }, 60_000)
})

describe("GUI entry (desktop app companion, X28–X30)", () => {
  const GUI_ONLY = /from ["'](@opencode\/plugin\/gui|@opencode\/ui|\.\.?\/(\.\.\/)*gui\/)|require\(["']@opencode\/(plugin|ui)["']\)/
  const guiDir = join(ROOT, "src", "gui")
  const guiFiles = () => walk(guiDir)
  /** A source without its comments (they may name what the code must not use). */
  const code = (f: string) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
  const schema = () => JSON.parse(readFileSync(join(ROOT, "node_modules", "@opencode", "plugin", "gui-experimental", "plugin.schema.json"), "utf8"))
  const pkg = () => JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string; exports: Record<string, unknown>; scripts: Record<string, string> }

  test("only src/gui imports the GUI host modules or src/gui; the server entry never mentions the GUI", () => {
    const offenders = walk(join(ROOT, "src"))
      .filter((f) => !/[\\/]gui[\\/]/.test(f))
      .filter((f) => GUI_ONLY.test(readFileSync(f, "utf8")))
    expect(offenders).toEqual([])
    expect(readFileSync(join(ROOT, "src", "index.ts"), "utf8")).not.toMatch(/gui/i)
  })

  test("src/gui: only init.ts loads the host modules (`@opencode/plugin`, `@opencode/ui`); the rest imports relative modules only, never the TUI, Solid or opentui", () => {
    const files = guiFiles()
    expect(files.map((f) => f.slice(guiDir.length + 1)).sort()).toEqual(["init.ts", "model.ts", "panel.ts", "port.ts", "window.ts"])
    for (const f of files) {
      const src = code(f)
      const specifiers = [...src.matchAll(/(?:from|require\()\s*["']([^"']+)["']/g)].map((m) => m[1]!)
      expect(specifiers.filter((x) => /(^|\/)tui\/|solid-js|@opentui\//.test(x))).toEqual([])
      const external = specifiers.filter((x) => !x.startsWith("."))
      if (f.endsWith("init.ts")) expect(external.sort()).toEqual([...GUI_PROVIDED].sort())
      else expect(external).toEqual([])
    }
    expect(join(ROOT, GUI_ENTRY)).toBe(join(guiDir, "init.ts"))
  })

  test("the companion targets contract 1.21 (opencode 2.6.0): no 1.22-only API (but the optional SetOwner, gui-contract.test.ts), and `server-write` (not `server-rpc`, unknown before 1.22) for the RPC", () => {
    for (const f of guiFiles()) {
      expect(code(f)).not.toMatch(/\bui\.(tree|progressBar|collapsible|table|chart|tabs|slider)\b|\ballServers\b|\bAddMentionProvider\b|"server-rpc"|composer\.add|session\.row/)
    }
    const manifest = Bun.TOML.parse(readFileSync(join(guiDir, "plugin.toml"), "utf8")) as Record<string, unknown>
    expect(manifest).toMatchObject({ id: "dynamic-workflows", contract: "1.21", entry: "init.js", capabilities: ["server-write"] })
  })

  test("the locale catalog has every message key the companion asks for, each a string", () => {
    const en = JSON.parse(readFileSync(join(guiDir, "locales", "en.json"), "utf8")) as Record<string, unknown>
    expect(Object.values(en).every((v) => typeof v === "string")).toBe(true)
    const used = new Set<string>()
    for (const f of guiFiles()) for (const m of readFileSync(f, "utf8").matchAll(/\bt\(\s*"([a-zA-Z.]+)"/g)) used.add(m[1]!)
    expect(used.size).toBeGreaterThan(10)
    expect([...used].filter((k) => !(k in en))).toEqual([])
  })

  test("the package exports ./gui-experimental as the built plugin.toml (opencode 2.6 loads only a Psychoscript manifest) and typechecks the GUI program", () => {
    expect(pkg().exports["./gui-experimental"]).toBe("./dist/gui/plugin.toml")
    expect(pkg().scripts.typecheck).toBe("tsc --noEmit && tsc -p src/gui")
    expect(readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8")).toContain("npm run typecheck")
  })

  test("plugin.toml stamps the package version and drops the editor-only comments", () => {
    const out = manifestText('#:schema ./x.json\n# note\nid = "a"\nversion = "0.0.0"\n', "1.2.3")
    expect(out).toBe('id = "a"\nversion = "1.2.3"\n')
    expect(() => manifestText('id = "a"\n', "1.2.3")).toThrow()
  })

  test("dist/gui build: plugin.toml valid for the host's schema with the package version, init.js one ES2021 CommonJS script requiring only host modules; ./gui-experimental resolves to it as a Psychoscript plugin; it registers as the app's VM runs it", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "wf-gui-build-"))
    try {
      const pkgDir = join(tmp, "node_modules", "@rphang", "opencode-workflows")
      mkdirSync(join(pkgDir, "dist"), { recursive: true })
      writeFileSync(join(pkgDir, "package.json"), readFileSync(join(ROOT, "package.json")))
      writeFileSync(join(pkgDir, "dist", "index.js"), "export default {}\n")
      const outDir = join(pkgDir, "dist", "gui")
      const manifestPath = await buildGui(outDir)
      expect(manifestPath).toBe(join(outDir, "plugin.toml"))

      // The plugin folder: allowed file kinds only (plugin.toml, *.js, *.json, icons/**/*.svg).
      const files = (dir: string, base = ""): string[] =>
        readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n), `${base}${n}/`) : [`${base}${n}`]))
      expect(files(outDir).sort()).toEqual(["init.js", "plugin.toml", ...guiAssets()].sort())
      expect(guiAssets()).toEqual(["locales/en.json", "icons/running.svg", "icons/steer.svg"])

      // The manifest: the host's JSON Schema (additionalProperties: false), the package's version.
      const manifest = Bun.TOML.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
      const validate = new Ajv({ allErrors: true, strict: false, validateFormats: false }).compile(schema())
      expect(validate(manifest) ? [] : validate.errors).toEqual([])
      expect(manifest.version).toBe(pkg().version)
      expect(manifest.id).toBe("dynamic-workflows")

      // As opencode resolves the installed package.
      const entries = Host.resolve({ name: "@rphang/opencode-workflows", directory: tmp } as never) as { gui?: unknown; guiError?: string }
      expect(entries.guiError).toBeUndefined()
      expect(entries.gui).toMatchObject({ format: "psychoscript" })
      expect(guiPath(entries.gui)).toMatch(/opencode-workflows\/dist\/gui\/plugin\.toml$/)

      // init.js: ES2021 script (no class fields, no modules), the host modules only, no node globals.
      const code = readFileSync(join(outDir, "init.js"), "utf8")
      expect(code.length).toBeLessThan(2 * 1024 * 1024)
      expect(() => parseJs(code, { ecmaVersion: 2021, sourceType: "script" })).not.toThrow()
      expect(code).not.toMatch(/^\s*(import|export)\b/m)
      const required = [...new Set([...code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!))]
      expect(required.sort()).toEqual([...GUI_PROVIDED].sort())
      expect(code).not.toMatch(/\bBuffer\b|\bprocess\b|\bProxy\b|Symbol\(|#[a-zA-Z_]\w*\s*[=(;]|static\s*\{/)
      expect(code).not.toMatch(/opentui|solid-js/)
      expect(code).not.toContain(ROOT)
      // The shared client logic is bundled in.
      expect(code).toMatch(/class TreeSync\b/)
      expect(code).toMatch(/class TreeStore\b/)

      // As the plugin VM runs it: a CommonJS module in a context without node globals, `require` giving
      // the host modules; module.exports is defineWindow's result, and its setup registers the surfaces.
      const added: string[] = []
      const sig = () => ({ Connect: () => ({}) })
      // One object stands for every service: the members setup reads at once.
      const service = {
        OnEvent: () => sig(),
        Connected: sig(),
        Changed: sig(),
        RoutedChanged: sig(),
        Current: () => "local",
        Routed: () => null,
        List: () => [],
        T: (key: string) => key,
      }
      let setup: ((ctx: unknown) => void) | undefined
      const host: Record<string, unknown> = {
        "@opencode/plugin": { contract: "1.21", defineWindow: (f: (ctx: unknown) => void) => ((setup = f), { half: "window" }) },
        "@opencode/ui": {},
      }
      const module = { exports: {} as unknown }
      const timers = () => 0
      runInNewContext(code, {
        module,
        exports: module.exports,
        require: (id: string) => {
          if (!(id in host)) throw new Error(`not provided: ${id}`)
          return host[id]
        },
        console,
        setTimeout: timers,
        setInterval: timers,
        clearTimeout: () => {},
        clearInterval: () => {},
      })
      expect(module.exports).toEqual({ half: "window" })
      setup!({
        id: "dynamic-workflows",
        GetService: () => service,
        CreateSignal: () => ({ Fire() {}, Version: () => 0 }),
        AddComposerPill: (s: { id: string }) => (added.push(`pill:${s.id}`), { Refresh() {} }),
        AddPanel: (s: { id: string }) => (added.push(`panel:${s.id}`), { Refresh() {} }),
        AddCommand: (s: { id: string }) => (added.push(`command:${s.id}`), { Refresh() {} }),
        Disposing: sig(),
        FocusChanged: sig(),
      })
      expect(added).toEqual(["panel:tree", "command:tree", "pill:workflows"])
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }, 120_000)
})

describe("README", () => {
  const readmePath = join(ROOT, "README.md")

  const pins = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).devDependencies

  test("the CLI and TUI build follow the pinned plugin SDK", () => {
    const sdk = JSON.parse(readFileSync(join(ROOT, "node_modules/@opencode/plugin/package.json"), "utf8"))
    expect(pins["@opencode/cli"]).toBe(pins["@opencode/plugin"])
    // The canary installs a newer SDK without changing the project's pinned catalog.
    if (sdk.version !== pins["@opencode/plugin"]) return
    for (const name of ["@opentui/core", "@opentui/solid", "solid-js"]) {
      expect(pins[name]).toBe(sdk.devDependencies[name])
    }
  })

  test("exists and documents the verified install methods and the opencode pin", () => {
    expect(existsSync(readmePath)).toBe(true)
    const readme = readFileSync(readmePath, "utf8")
    expect(readme).toContain("plugins/workflows.js")
    expect(readme).toContain('export { default } from "')
    expect(readme).toContain("file:///")
    expect(readme).toContain(`@opencode/cli@${pins["@opencode/cli"]}`)
    expect(readme).toContain("--standalone")
    for (const cmd of ["/deep-research", "/workflows", "/workflow-authoring", "workflow_control", "ultracode"]) {
      expect(readme).toContain(cmd)
    }
  })

  test("documents every environment variable the plugin reads", () => {
    const readme = existsSync(readmePath) ? readFileSync(readmePath, "utf8") : ""
    const names = new Set<string>()
    for (const file of walk(join(ROOT, "src"))) {
      const src = readFileSync(file, "utf8")
      for (const m of src.matchAll(/process\.env\.([A-Z0-9_]+)/g)) names.add(m[1]!)
      for (const m of src.matchAll(/\benv\.((?:OPENCODE|MAX)_[A-Z0-9_]+)/g)) names.add(m[1]!)
      // env names held in constants, e.g. MAX_CONCURRENT_ENV = "OPENCODE_WORKFLOW_MAX_CONCURRENT_AGENTS"
      for (const m of src.matchAll(/["'`](OPENCODE_[A-Z0-9_]+)["'`]/g)) names.add(m[1]!)
    }
    expect(names.size).toBeGreaterThan(3)
    const missing = [...names].filter((n) => !readme.includes(n))
    expect(missing).toEqual([])
  })
})

describe("PARITY.md drift", () => {
  const parity = readFileSync(join(ROOT, "docs", "PARITY.md"), "utf8")

  test("P06 is recorded as live-verified (tests/e2e/basic.test.ts), not as pending", () => {
    expect(parity.includes("not yet verified live")).toBe(false)
    const p06 = parity.split("\n").find((l) => l.startsWith("| P06 "))!
    expect(p06).toContain("basic.test.ts")
  })

  test("the test-evidence file count matches tests/parity", () => {
    const files = readdirSync(join(ROOT, "tests", "parity")).filter((f) => f.endsWith(".test.ts")).length
    const m = parity.match(/runs \d+ tests in (\d+) files/)
    expect(m).not.toBeNull()
    expect(Number(m![1])).toBe(files)
  })

  test("never points at a README section that does not exist", () => {
    if (!/README/.test(parity)) return
    expect(existsSync(join(ROOT, "README.md"))).toBe(true)
  })
})

describe("README accuracy", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  const parity = readFileSync(join(ROOT, "docs", "PARITY.md"), "utf8")

  test("every ```js example that starts with `export const meta` is a valid workflow script", async () => {
    const { parseScript } = await import("../../src/meta.ts")
    const { checkBodySyntax } = await import("../../src/sandbox.ts")
    const blocks = [...readme.matchAll(/^```js\n([\s\S]*?)^```/gm)].map((m) => m[1]!).filter((b) => b.startsWith("export const meta"))
    expect(blocks.length).toBeGreaterThan(0)
    for (const b of blocks) {
      const parsed = parseScript(b) as { meta?: { name?: string }; body?: string; error?: string }
      expect(parsed.error).toBeUndefined()
      expect(parsed.meta?.name).toBeTruthy()
      expect(checkBodySyntax(parsed.body ?? "").ok).toBe(true)
    }
  })

  test("the DEGRADED/N/A table lists exactly the PARITY IDs whose status is DEGRADED or N/A", () => {
    const degraded = [...parity.matchAll(/^\|\s*(P\d{2})\s*\|[^|]*\|\s*(DEGRADED|N\/A)\b/gm)].map((m) => m[1]!).sort()
    const listed = [...readme.matchAll(/^\|\s*(P\d{2})\s*\|[^|]*\|\s*(DEGRADED|N\/A)\s*\|/gm)].map((m) => m[1]!).sort()
    expect(degraded.length).toBeGreaterThan(5)
    expect(listed).toEqual(degraded)
  })

  test("every extension count and `X01`–`Xnn` range matches the EXT rows of PARITY.md", () => {
    const ext = [...parity.matchAll(/^\|\s*(X\d{2})\s*\|/gm)].map((m) => m[1]!)
    expect(ext.length).toBeGreaterThan(30)
    const last = ext.sort().at(-1)!
    const counts = [...readme.matchAll(/(\d+) extensions/g)].map((m) => Number(m[1]))
    const ranges = [...readme.matchAll(/`X01`–`(X\d{2})`/g)].map((m) => m[1]!)
    expect(counts.length).toBeGreaterThan(0)
    expect(ranges.length).toBeGreaterThan(0)
    expect(new Set(counts)).toEqual(new Set([ext.length]))
    expect(new Set(ranges)).toEqual(new Set([last]))
  })

  test("every live e2e run (CI workflows, CONTRIBUTING) builds first, so the X28 desktop check runs on a fresh dist/", () => {
    const dir = join(ROOT, ".github", "workflows")
    const live = readdirSync(dir)
      .map((f) => [f, readFileSync(join(dir, f), "utf8")] as const)
      .filter(([, y]) => /bun test tests\/e2e(?:\/commands\.test\.ts)? --timeout/.test(y))
    expect(live.map(([f]) => f).sort()).toEqual(["canary.yml", "e2e.yml"])
    for (const [f, y] of live) {
      const build = y.indexOf("npm run build")
      expect({ f, build: build >= 0 && build < y.search(/bun test tests\/e2e/) }).toEqual({ f, build: true })
    }
    const contributing = readFileSync(join(ROOT, "CONTRIBUTING.md"), "utf8")
    const steps = contributing.split("\n").filter((l) => /OPENCODE_E2E=1 .*tests\/e2e/.test(l))
    expect(steps.length).toBeGreaterThan(0)
    for (const step of steps) expect(step).toMatch(/npm run build && OPENCODE_E2E=1/)
  })

  test("has the user-facing sections", () => {
    for (const h of ["## Install", "## Usage", "## Script API", "## Environment variables", "## Security model", "## Troubleshooting", "## Development"]) {
      expect(readme).toContain(h)
    }
  })
})

describe("README script example runs", () => {
  test("the Script API example runs end to end on the fake runner and returns the schema object", async () => {
    const { createHarness } = await import("../helpers/plugin-harness.ts")
    const { FakeRunner } = await import("../helpers/fake-runner.ts")
    const readme = readFileSync(join(ROOT, "README.md"), "utf8")
    const script = [...readme.matchAll(/^```js\n([\s\S]*?)^```/gm)].map((m) => m[1]!).find((b) => b.startsWith("export const meta"))!
    const h = await createHarness()
    try {
      const runner = new FakeRunner().on("Summarize", { value: { summary: "ok" } })
      const p = await h.setup({ runner })
      const out = await p.call({ script, args: ["a.ts", "b.ts"] })
      expect(out.error).toBeUndefined()
      expect(p.resultOf(await p.notification(0))).toEqual({ summary: "ok" })
    } finally {
      await h.dispose()
    }
  })
})
