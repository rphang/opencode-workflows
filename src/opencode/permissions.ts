// opencode permission rules as seen by the plugin: evaluation mirrors opencode 2.0.15–2.3.0 (unchanged)
// (core/src/permission.ts `evaluate`: rulesets are flattened, the LAST matching rule wins, no match
// means "ask"; core/src/util/wildcard.ts `match`). A session's effective rules are its agent's rules
// followed by the session's own `permissions` (docs/OPENCODE-API-NOTES.md "Permissions").
//
// Where the plugin cannot ask (opencode before 2.3.0 has no ctx.permission.assert; see
// permission-assert.ts for where it now asks), it evaluates the rules itself and treats "ask" as
// "not allowed" (fail closed), except where noted by the caller.

import type { Plugin } from "@opencode/plugin"
import { createWorkflowChildLookup } from "./children.ts"
import type { ModelRef } from "./model.ts"

export interface PermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}

/** opencode's Wildcard.match: `*` any run (including `/`), `?` one char; `\` normalised to `/`. */
export function wildcardMatch(input: string, pattern: string): boolean {
  const normalized = input.replaceAll("\\", "/")
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"
  return new RegExp("^" + escaped + "$", process.platform === "win32" ? "si" : "s").test(normalized)
}

/** Effect of the last rule matching (action, resource); "ask" when none matches (opencode default). */
export function evaluatePermission(
  action: string,
  resource: string,
  ...rulesets: ReadonlyArray<ReadonlyArray<PermissionRule>>
): PermissionRule["effect"] {
  const flat = rulesets.flat()
  let hit: PermissionRule | undefined
  for (let i = flat.length - 1; i >= 0 && !hit; i--) {
    const r = flat[i]!
    if (wildcardMatch(action, r.action) && wildcardMatch(resource, r.resource)) hit = r
  }
  return hit?.effect ?? "ask"
}

export interface AgentInfo {
  id: string
  mode?: "subagent" | "primary" | "all"
  permissions: PermissionRule[]
  /** The agent definition's own model (opencode `Agent.Info.model`), when it sets one. */
  model?: ModelRef
}

type AgentCtx = Pick<Plugin.Context, "agent">

/** ctx.agent.get → the agent, or undefined when opencode does not know it. */
export async function getAgentInfo(ctx: AgentCtx, agentID: string): Promise<AgentInfo | undefined> {
  let res: any
  try {
    res = await (ctx as any).agent.get({ agentID })
  } catch (e) {
    if (/not found/i.test(e instanceof Error ? e.message : String(e))) return undefined
    throw e
  }
  const data = res && typeof res === "object" && "data" in res ? res.data : res
  if (!data || typeof data !== "object") return undefined
  return {
    id: String(data.id ?? agentID),
    mode: data.mode,
    permissions: Array.isArray(data.permissions) ? data.permissions.map((r: PermissionRule) => ({ ...r })) : [],
    ...agentModelOf(data.model),
  }
}

/** `{model}` when `value` is a model ref `{providerID, id, variant?}`, else nothing. */
function agentModelOf(value: unknown): { model?: ModelRef } {
  if (!value || typeof value !== "object") return {}
  const { providerID, id, variant } = value as Partial<ModelRef>
  if (typeof providerID !== "string" || !providerID || typeof id !== "string" || !id) return {}
  return { model: { providerID, id, ...(typeof variant === "string" && variant ? { variant } : {}) } }
}

/**
 * The rules in force for a session running `agentID`: the agent's rules, then the session's.
 * `agentID` defaults to the session's stored agent. Unknown agent → session rules only.
 */
export async function effectiveSessionRules(
  ctx: Pick<Plugin.Context, "agent" | "session">,
  sessionID: string,
  agentID?: string,
): Promise<PermissionRule[]> {
  const info = (await ctx.session.get({ sessionID } as any)) as any
  const agent = agentID ?? (typeof info?.agent === "string" ? info.agent : undefined)
  const agentRules = agent ? ((await getAgentInfo(ctx, agent))?.permissions ?? []) : []
  const sessionRules: PermissionRule[] = Array.isArray(info?.permissions) ? info.permissions : []
  return [...agentRules, ...sessionRules]
}

/** Tools denied in every workflow child: they wait on the user in a session the user never sees. */
export const CHILD_DENIED_INTERACTIVE_TOOLS = ["question"] as const

/**
 * X33: opencode 2.6's cross-session tools (`core/src/tool/plugin/cross-session.ts`, namespace
 * `opencode.session`), denied in every workflow child. A child is a root session, so opencode's
 * subagent depth limit never stops it, and with these tools it could prompt other sessions (the
 * orchestrator's included) or start new ones outside the workflow. opencode hides a tool whose
 * permission key (`options.permission ?? id`, the id being the effective name: namespace dots become
 * `_`, `core/src/tool/runtime.ts` effectiveName) is denied for every resource (`core/src/tool.ts`
 * snapshot, `isActionDenied`). Rules for an action no tool uses are inert, so older hosts are
 * unaffected. The `subagent` tool is left alone.
 */
export const CHILD_DENIED_CROSS_SESSION_TOOLS = ["opencode_session_create", "opencode_session_prompt"] as const

export const CHILD_ASK_DENIED_MESSAGE =
  "workflow agents cannot ask for approval: this workflow agent runs in a background session the user " +
  "does not see, so the request was denied. Continue without it, or report that it is needed in your reply."

/** The event opencode passes to `permission.hook("evaluate", …)` (plugin PermissionEvaluation). */
export interface PermissionEvaluationEvent {
  readonly sessionID: string
  effect: PermissionRule["effect"]
  message?: string
}

/**
 * `permission.hook("evaluate")` callback: an "ask" raised by a workflow child session (metadata
 * `workflowRunId`) becomes "deny" with an explanation, because nobody sees that session's prompts and
 * the agent would wait forever (opencode shows and auto-accepts asks only for the viewed session and
 * its parentID family; plugin-created children have no parentID). Other sessions are untouched.
 * opencode runs the hook for the sessions of the plugin instance's own location, so every instance
 * (including the one loaded in a worktree) guards its own children.
 */
export function createChildAskGuard(ctx: Pick<Plugin.Context, "session">, cacheLimit = 4096) {
  const workflowRunOf = createWorkflowChildLookup(ctx, cacheLimit)
  return async (event: PermissionEvaluationEvent): Promise<void> => {
    if (event.effect !== "ask" || !event.sessionID) return
    if ((await workflowRunOf(event.sessionID)) === undefined) return
    event.effect = "deny"
    event.message = CHILD_ASK_DENIED_MESSAGE
  }
}
