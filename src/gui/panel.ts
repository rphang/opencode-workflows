// The side panel tree (X29) as host nodes: run → phases → agents, each row with its status glyph,
// title, a muted detail line and icon buttons, under a switch for the scope. It only builds nodes: rows,
// buttons and texts come from src/gui/model.ts, and every button goes back through `run(row, key)`
// (actionFor, as the TUI keys do). Colors are the host's semantic tokens, so they follow the theme.

import type { Row } from "../client/tree.ts"
import { rowButtons, rowText, type ButtonID, type RowTone, type Translate } from "./model.ts"
import type { Color, IconName, Ui } from "./port.ts"

export interface TreePanelModel {
  t: Translate
  rows: Row[]
  now: number
  /** Why the tree is not there (one line), or "". */
  line: string
  /** What an empty tree says. */
  empty: string
  all: boolean
  setAll: (all: boolean) => void
  selected: string | null
  select: (key: string) => void
  viewedSessionID: string | null
  isOpen: (key: string) => boolean
  run: (row: Row, key: string) => void
  /** Icons that replace the catalog defaults per button (the plugin's own `steer`). */
  icons?: Partial<Record<ButtonID, IconName>>
}

const TONE_COLOR: Record<RowTone, Color | undefined> = {
  danger: "status-danger",
  warning: "status-warning",
  success: "status-success",
  muted: undefined,
}

/** One row: glyph, title over detail, then its buttons. Indented by depth; the selected row is filled. */
function rowNode<N>(ui: Ui<N>, m: TreePanelModel, row: Row): N {
  const text = rowText(row, m.now)
  const buttons = rowButtons(row, { open: m.isOpen(row.key), viewedSessionID: m.viewedSessionID, icons: m.icons }, m.t)
  const tone = text.tone ? TONE_COLOR[text.tone] : undefined
  const selected = m.selected === row.key
  return ui.row(
    {
      key: `row:${row.key}`,
      role: "listitem",
      label: text.title,
      w: "full",
      align: "center",
      gap: 6,
      py: 3,
      pr: 4,
      pl: 4 + text.depth * 14,
      radius: 4,
      selected,
      ...(selected ? { fill: "surface-selected" as const } : {}),
      hover: "surface-hover",
      opacity: text.tone === "muted" ? 0.7 : 1,
      onPress: () => m.select(row.key),
    },
    [
      ui.text(text.glyph, { key: `glyph:${row.key}`, w: 14, textAlign: "center", ...(tone ? { color: tone } : {}) }),
      ui.col({ key: `body:${row.key}`, grow: 1, minW: 0, gap: 0 }, [
        ui.text(text.title, { key: `title:${row.key}`, truncate: true, size: 13, weight: row.kind === "run" ? "semibold" : "regular" }),
        ui.text(text.detail, { key: `detail:${row.key}`, truncate: true, size: 12, tabular: true, color: "text-weak", help: text.hint ?? text.detail }),
      ]),
      ui.row(
        { key: `buttons:${row.key}`, gap: 1, shrink: false },
        buttons.map((b) =>
          ui.iconButton({ key: `${b.id}:${row.key}`, icon: b.icon, label: b.label, help: b.label, size: "small", onPress: () => m.run(row, b.key) }),
        ),
      ),
    ],
  )
}

/** The whole panel: the scope switch, a status or empty line, and the rows. */
export function treePanel<N>(ui: Ui<N>, m: TreePanelModel): N {
  return ui.col({ key: "wf-panel", w: "full", h: "full", scrollY: true, pad: 8, gap: 2 }, [
    ui.row({ key: "wf-scope", w: "full", align: "center", gap: 8, px: 4, pb: 6 }, [
      ui.col({ key: "wf-scope-text", grow: 1, minW: 0, gap: 0 }, [
        ui.text(m.t("panel.scope"), { key: "wf-scope-title", size: 13 }),
        ui.text(m.t("panel.scope.description"), { key: "wf-scope-help", size: 12, color: "text-weak" }),
      ]),
      ui.switch({ key: "wf-scope-switch", label: m.t("panel.scope"), checked: m.all, onChange: (e) => m.setAll(!!e.checked) }),
    ]),
    m.line ? ui.text(m.line, { key: "wf-line", color: "text-weak" }) : null,
    !m.line && m.rows.length === 0 ? ui.text(m.empty, { key: "wf-empty", color: "text-weak" }) : null,
    ui.col(
      { key: "wf-rows", role: "list", label: m.t("panel.title"), w: "full", gap: 2 },
      m.rows.map((row) => rowNode(ui, m, row)),
    ),
  ])
}
