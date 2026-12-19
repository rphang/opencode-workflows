// Formatters with no host dependency (no Buffer, process or node builtins, no imports): durations,
// costs, token counts, model refs and the live activity line. The server's text views (format.ts,
// which re-exports them) and both companions (src/client, src/gui) share them; the desktop app's
// Psychoscript VM has no node globals, so nothing here may use one.

/** "0.9s", "42.0s", "1m05s", "1h02m". */
export function formatDuration(ms: number): string {
  const safe = Math.max(0, ms)
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`
  const totalSec = Math.floor(safe / 1000)
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60)
    const s = totalSec % 60
    return `${m}m${String(s).padStart(2, "0")}s`
  }
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  return `${h}h${String(m).padStart(2, "0")}m`
}

/** 0.4213 → "$0.42", 0.0042 → "$0.0042". */
export function formatCost(n: number): string {
  if (!(n > 0)) return "$0"
  return "$" + (n >= 0.01 ? n.toFixed(2) : n.toFixed(4))
}

/** 950 → "950", 12_345 → "12.3k", 2_500_000 → "2.5M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** `openai/gpt-5.4-mini` of `openai/gpt-5.4-mini#high` (live step events carry no variant). */
export function modelBase(model: string): string {
  const i = model.indexOf("#")
  return i < 0 ? model : model.slice(0, i)
}

/**
 * The model to show for an agent (X19): the recorded one (with its variant), unless its live step runs
 * on another model (an opencode fallback not yet recorded), then that one; else `fallback`.
 */
export function shownModel(recorded: string | null | undefined, live: string | null | undefined, fallback: string | null = null): string | null {
  if (live && (!recorded || modelBase(recorded) !== live)) return live
  return recorded || fallback
}

/** What a running agent is doing right now (X11): the live overlay from the activity tap. */
export interface LiveActivity {
  kind: "tool" | "text" | "reasoning" | "waiting"
  text: string
  at: number
  tokens: number
  cost: number
  model: string | null
}

/**
 * "» bash npm test", '“The main risk…”', "thinking…", "waiting for the model". Narrow glyphs only:
 * emoji-capable ones (⚙ ✎ ✉) render double-width in some terminals (Windows conhost) and shift the line.
 */
export function activityText(a: Pick<LiveActivity, "kind" | "text">): string {
  if (a.kind === "text") return a.text ? `“${a.text}”` : "writing…"
  if (a.kind === "reasoning") return a.text ? `thinking: ${a.text}` : "thinking…"
  if (a.kind === "waiting") return "waiting for the model"
  return `» ${a.text}`
}
