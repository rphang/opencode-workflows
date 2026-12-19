// Builds the desktop app companion (src/gui, X28–X30) into a Psychoscript GUI plugin folder, dist/gui/:
//   plugin.toml       the manifest (src/gui/plugin.toml, `version` set to the package's), the target of
//                     the package's `./gui-experimental` export
//   init.js           the window half: src/gui/init.ts and everything it imports (src/client included) in
//                     one CommonJS file, with the modules the app provides (`@opencode/plugin`,
//                     `@opencode/ui`, `@rune/*`) kept external
//   locales/en.json   the catalog `I18n.T` reads
//   icons/*.svg       the plugin's own icons (`running`, `steer`), named by file name
//
// The plugin VM runs ES2021 CommonJS with no node globals: Bun keeps newer syntax as written (it does
// not lower class fields), so the sources avoid it, and tests/unit/install-docs.test.ts parses the
// output as ES2021 and checks what it requires and uses.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "..")
const SRC = path.join(ROOT, "src", "gui")

/** The window half's entry, relative to the repo root. */
export const GUI_ENTRY = "src/gui/init.ts"

/** The modules the plugin VM provides that the bundle may require (`@rune/*` is provided too, unused). */
export const GUI_PROVIDED: readonly string[] = ["@opencode/plugin", "@opencode/ui"]

/** The plugin's files besides init.js, relative to src/gui (and to the output folder). */
export function guiAssets(): string[] {
  const list = (dir: string, ext: string) =>
    readdirSync(path.join(SRC, dir))
      .filter((f) => f.endsWith(ext))
      .sort()
      .map((f) => `${dir}/${f}`)
  return [...list("locales", ".json"), ...list("icons", ".svg")]
}

/** src/gui/plugin.toml for the package: the package's version, without the editor-only comments. */
export function manifestText(template: string, version: string): string {
  if (!/^version = "[^"]*"$/m.test(template)) throw new Error("src/gui/plugin.toml has no version line")
  return (
    template
      .split("\n")
      .filter((line) => !line.startsWith("#"))
      .join("\n")
      .replace(/^version = "[^"]*"$/m, `version = ${JSON.stringify(version)}`)
      .trim() + "\n"
  )
}

/** Writes the plugin folder to `outDir` (an absolute path, emptied first) and returns its plugin.toml. */
export async function buildGui(outDir: string): Promise<string> {
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  const result = await Bun.build({
    entrypoints: [path.join(ROOT, GUI_ENTRY)],
    root: ROOT,
    target: "browser",
    format: "cjs",
    external: ["@opencode/*", "@rune/*"],
    sourcemap: "none",
    // Readable output: a stack trace from the app should point somewhere.
    minify: false,
  })
  if (!result.success || result.outputs.length !== 1) {
    throw new Error(`GUI build failed:\n${result.logs.map((l) => String(l)).join("\n")}`)
  }
  writeFileSync(path.join(outDir, "init.js"), await result.outputs[0]!.text())
  for (const rel of guiAssets()) {
    mkdirSync(path.dirname(path.join(outDir, rel)), { recursive: true })
    copyFileSync(path.join(SRC, rel), path.join(outDir, rel))
  }
  const version = (JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string }).version
  const manifest = path.join(outDir, "plugin.toml")
  writeFileSync(manifest, manifestText(readFileSync(path.join(SRC, "plugin.toml"), "utf8"), version))
  return manifest
}
