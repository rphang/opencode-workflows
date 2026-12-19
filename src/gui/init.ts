// Desktop app companion of @rphang/opencode-workflows (X28–X30): a composer pill with the session's
// active runs, the live progress tree as a side panel, and a system notification when a run finishes.
//
// OpenCode's desktop app (2.6+) loads it as a Psychoscript GUI plugin: the package's
// `./gui-experimental` export names dist/gui/plugin.toml, and this module is that folder's `init.js`,
// one CommonJS ES2021 file built by scripts/build-gui.ts with the host modules (`@opencode/plugin`,
// `@opencode/ui`) external. Only this file sees the host's own types (`tsc -p src/gui`); it binds them
// to the port the rest of src/gui is written against (src/gui/port.ts), and TypeScript checks here that
// the installed types (contract 1.22 in 2.6.4) fit. The GUI plugin API is experimental; the manifest
// declares contract 1.21 (opencode 2.6.0), which tests/unit/gui-contract.test.ts holds the port and
// this file to.

import plugin = require("@opencode/plugin")
import ui = require("@opencode/ui")
import type { Host } from "./port.ts"
import { setup } from "./window.ts"

function bind(ctx: WindowContext): Host<UiNode> {
  return {
    id: ctx.id,
    services: {
      Server: ctx.GetService("Server"),
      Servers: ctx.GetService("Servers"),
      Sessions: ctx.GetService("Sessions"),
      Tabs: ctx.GetService("Tabs"),
      Layout: ctx.GetService("Layout"),
      Toast: ctx.GetService("Toast"),
      Dialog: ctx.GetService("Dialog"),
      Notifications: ctx.GetService("Notifications"),
      I18n: ctx.GetService("I18n"),
    },
    CreateSignal: () => ctx.CreateSignal(),
    AddComposerPill: (spec) => ctx.AddComposerPill(spec),
    AddPanel: (spec) => ctx.AddPanel(spec),
    AddCommand: (spec) => ctx.AddCommand(spec),
    Disposing: ctx.Disposing,
    FocusChanged: ctx.FocusChanged,
  }
}

export = plugin.defineWindow((ctx) => setup(bind(ctx), ui))
