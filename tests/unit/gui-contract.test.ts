// The desktop companion declares plugin contract 1.21 (opencode 2.6.0–2.6.3), but `tsc -p src/gui`
// checks it against the installed @opencode/plugin types, which are a newer contract (1.22 in 2.6.4).
// Typechecking alone would accept a 1.22-only API that a 1.21 host lacks. The host's declarations tag
// every member added after the first contract with `@since <contract>`, so this test reads those tags
// and fails when the companion's port (src/gui/port.ts) or its host binding (src/gui/init.ts) names a
// member that only a contract newer than the manifest's has.

import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "../..")
const HOST_DTS = path.join(ROOT, "node_modules/@opencode/plugin/gui-experimental/opencode.d.ts")
const PORT = fs.readFileSync(path.join(ROOT, "src/gui/port.ts"), "utf8")
const INIT = fs.readFileSync(path.join(ROOT, "src/gui/init.ts"), "utf8")
const MANIFEST = fs.readFileSync(path.join(ROOT, "src/gui/plugin.toml"), "utf8")

type Members = Map<string, Map<string, string[]>>

/** interface → member → the `@since` of each declaration ("0" when untagged: the first contract). */
function hostMembers(source: string): Members {
  const out: Members = new Map()
  let iface: string | null = null
  let inDoc = false
  let since: string | null = null
  for (const line of source.split("\n")) {
    const head = line.match(/^(?:declare\s+)?interface\s+(\w+)/)
    if (head) {
      iface = head[1]!
      if (!out.has(iface)) out.set(iface, new Map())
      since = null
      continue
    }
    if (/^}/.test(line)) {
      iface = null
      continue
    }
    if (!iface) continue
    if (/^\s*\/\*\*/.test(line)) {
      inDoc = true
      since = null
    }
    if (inDoc) {
      const m = line.match(/@since\s+(\d+\.\d+)/)
      if (m) since = m[1]!
      if (line.includes("*/")) inDoc = false
      continue
    }
    const decl = line.match(/^    (?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*[(:<]/)
    if (decl) {
      const members = out.get(iface)!
      members.set(decl[1]!, [...(members.get(decl[1]!) ?? []), since ?? "0"])
    }
    since = null
  }
  return out
}

const contractOf = (toml: string) => toml.match(/^contract\s*=\s*"(\d+\.\d+)"/m)?.[1]
const newer = (v: string, than: string) => {
  const [a, b] = v.split(".").map(Number) as [number, number]
  const [c, d] = than.split(".").map(Number) as [number, number]
  return a > c || (a === c && b > d)
}

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")

/** The member names of `interface <name> { … }` (or a `<name>: { … }` block) in port.ts, by indentation. */
function portBlock(source: string, opener: RegExp, indent: string): string[] {
  const lines = stripComments(source).split("\n")
  const start = lines.findIndex((l) => opener.test(l))
  if (start < 0) throw new Error(`no ${opener} in port.ts`)
  // A one-line block: `Servers: { Current(): string | null }`.
  const inline = lines[start]!.match(/\{(.*)\}\s*$/)
  if (inline) {
    let body = inline[1]!
    // Drop parameter lists (`T(key: string, args?: …)`), innermost first.
    for (let prev = ""; prev !== body; ) [prev, body] = [body, body.replace(/\([^()]*\)/g, "()")]
    return [...body.matchAll(/(?:^|;|,)\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*[(:<]/g)].map((m) => m[1]!)
  }
  const names: string[] = []
  const close = indent.slice(2)
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith(`${close}}`)) break
    const m = line.match(new RegExp(`^${indent}(?:readonly\\s+)?([A-Za-z_$][\\w$]*)\\??\\s*[(:<]`))
    if (m) names.push(m[1]!)
  }
  return names
}

/** Every `key:` / `key?:` whose innermost bracket is `{` (an object type's member, not a parameter). */
function objectKeys(source: string): Set<string> {
  const out = new Set<string>()
  const stack: string[] = []
  const re = /[{}()[\]]|([A-Za-z_$][\w$]*)\s*\??\s*(?=:)/g
  for (let m = re.exec(source); m; m = re.exec(source)) {
    const t = m[0]
    if (t === "{" || t === "(" || t === "[") stack.push(t)
    else if (t === "}" || t === ")" || t === "]") stack.pop()
    else if (m[1] && stack[stack.length - 1] === "{") out.add(m[1])
  }
  return out
}

const host = hostMembers(fs.readFileSync(HOST_DTS, "utf8"))
const floor = contractOf(MANIFEST)!

/**
 * Members newer than the floor that the companion uses only when the host has them. Each must be optional
 * in the port, so TypeScript makes window.ts check for it.
 */
const OPTIONAL = new Set(["SessionsService.SetOwner"])
const OPTIONAL_KEYS = new Set(["SetOwner", "hideFromList"])

/** Why `iface.member` cannot be used on a `floor` host, or null when it can. */
function problem(iface: string, member: string): string | null {
  const versions = host.get(iface)?.get(member)
  if (!versions) return `${iface}.${member} is not in the host's types`
  if (versions.every((v) => newer(v, floor))) return `${iface}.${member} needs contract ${versions.sort()[0]} (manifest: ${floor})`
  return null
}

describe("desktop companion stays within its manifest's contract", () => {
  test("the manifest declares contract 1.21 and no capability that needs 1.22 (`server-rpc`)", () => {
    expect(floor).toBe("1.21")
    const caps = MANIFEST.match(/^capabilities\s*=\s*\[([^\]]*)\]/m)?.[1] ?? ""
    expect(caps).toContain("server-write")
    expect(caps).not.toMatch(/server-rpc/)
  })

  test("the host's tags are read: known 1.22 additions are flagged, 1.21 members are not", () => {
    expect(problem("UiLibrary", "progressBar")).toMatch(/needs contract 1\.22/)
    expect(problem("UiLibrary", "tree")).toMatch(/needs contract 1\.22/)
    expect(problem("ServerEventOptions", "allServers")).toMatch(/needs contract 1\.22/)
    expect(problem("SessionsService", "SetOwner")).toMatch(/needs contract 1\.22/)
    expect(problem("UiLibrary", "col")).toBeNull()
    expect(problem("ServerService", "RpcAsync")).toBeNull()
    expect(problem("SessionsService", "RoutedChanged")).toBeNull()
  })

  test("every node function of the port's `Ui` is in the host's UiLibrary at the manifest's contract", () => {
    const names = portBlock(PORT, /^export interface Ui<N>/, "  ")
    expect(names.length).toBeGreaterThan(3)
    expect(names.map((n) => problem("UiLibrary", n)).filter(Boolean)).toEqual([])
  })

  test("every service member the port uses is in that host service at the manifest's contract", () => {
    const services = portBlock(PORT, /^export interface Services \{/, "  ")
    expect(services).toContain("Server")
    const problems: string[] = []
    for (const s of services) {
      const p = problem("WindowServices", s)
      if (p) problems.push(p)
      for (const m of portBlock(PORT, new RegExp(`^  ${s}: \\{`), "    ")) {
        if (OPTIONAL.has(`${s}Service.${m}`)) {
          expect(PORT).toMatch(new RegExp(`^    ${m}\\?\\(`, "m"))
          continue
        }
        const q = problem(`${s}Service`, m)
        if (q) problems.push(q)
      }
    }
    expect(problems).toEqual([])
  })

  test("every window-context member the port and init.ts use is in WindowContext at the manifest's contract", () => {
    const fromPort = portBlock(PORT, /^export interface Host<N>/, "  ").filter((n) => n !== "services")
    const fromInit = [...stripComments(INIT).matchAll(/\bctx\.(\w+)/g)].map((m) => m[1]!)
    const names = [...new Set([...fromPort, ...fromInit])]
    expect(names).toContain("AddComposerPill")
    expect(names.map((n) => problem("WindowContext", n)).filter(Boolean)).toEqual([])
  })

  test("no option or prop name in port.ts exists in the host's types only at a newer contract (`allServers`, `stickyTop`, …)", () => {
    const declared = new Set([...stripComments(PORT).matchAll(/^\s+(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*[(:<]/gm)].map((m) => m[1]!))
    // Keys of inline object types too, such as an option bag in a parameter list (not the parameter names).
    for (const k of objectKeys(stripComments(PORT))) declared.add(k)
    const newerOnly = (name: string) => {
      let seen = false
      for (const members of host.values()) {
        const v = members.get(name)
        if (!v) continue
        seen = true
        if (!v.every((x) => newer(x, floor))) return false
      }
      return seen
    }
    expect([...declared].filter((n) => newerOnly(n) && !OPTIONAL_KEYS.has(n))).toEqual([])
  })
})
