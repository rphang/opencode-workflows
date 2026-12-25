import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createOpencodeRunner, STRUCTURED_SUBAGENT_PREAMBLE, SUBAGENT_PREAMBLE } from "../../src/opencode/runner.ts"
import { evaluatePermission } from "../../src/opencode/permissions.ts"
import {
  attemptsUsed,
  createSubmitRegistry,
  createSubmitTool,
  currentAttemptMissed,
  retryPrompt,
  SUBMIT_STORAGE_PREFIX,
} from "../../src/opencode/submit.ts"
import { EFFORT_VARIANTS, formatModelRef, parseModelRef, resolveChildModel } from "../../src/opencode/model.ts"
import type { AgentOptions, AgentRecord, AgentRequest } from "../../src/types.ts"
import { createFakeCtx, type FakeCtxOptions } from "../helpers/fake-opencode-ctx.ts"

const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" }, n: { type: "number" } },
  required: ["answer"],
  additionalProperties: false,
}

function setup(fakeOpts: FakeCtxOptions = {}, runnerOpts: Record<string, unknown> = {}) {
  const fake = createFakeCtx(fakeOpts)
  const registry = createSubmitRegistry(fake.ctx.storage)
  fake.setSubmitTool(createSubmitTool(registry))
  const runner = createOpencodeRunner(fake.ctx as any, {
    parentSessionID: fake.parentID,
    runId: "run1",
    registry,
    git: fake.git,
    ...runnerOpts,
  })
  return { fake, registry, runner }
}

function req(prompt: string, opts: AgentOptions = {}, extra: Partial<AgentRequest> = {}) {
  const updates: Partial<AgentRecord>[] = []
  const controller = new AbortController()
  const request: AgentRequest = {
    runId: "run1",
    index: 0,
    prompt,
    opts,
    signal: controller.signal,
    onUpdate: (u) => updates.push(u),
    ...extra,
  }
  return { request, updates, controller }
}

const ENV_KEYS = ["MAX_STRUCTURED_OUTPUT_RETRIES", "OPENCODE_WORKFLOW_AGENT_TIMEOUT_MS"]
const saved: Record<string, string | undefined> = {}
beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

// ---------------------------------------------------------------------------------------------

describe("model.ts", () => {
  test("parseModelRef splits provider/model#variant on the first slash", () => {
    expect(parseModelRef("openai/gpt-5.4-mini")).toEqual({ providerID: "openai", id: "gpt-5.4-mini" })
    expect(parseModelRef("anthropic/claude-haiku-4-5#high")).toEqual({
      providerID: "anthropic",
      id: "claude-haiku-4-5",
      variant: "high",
    })
    expect(parseModelRef("openrouter/anthropic/claude-3")).toEqual({ providerID: "openrouter", id: "anthropic/claude-3" })
    expect(parseModelRef("haiku")).toBeUndefined()
    expect(parseModelRef("/x")).toBeUndefined()
    expect(parseModelRef("x/")).toBeUndefined()
  })

  test("EFFORT_VARIANTS covers every effort level", () => {
    for (const e of ["low", "medium", "high", "xhigh", "max"] as const) expect(EFFORT_VARIANTS[e][0]).toBe(e)
  })

  test("P25 default is the parent's model; explicit ref overrides; no model.list call needed", async () => {
    const { ctx, calls } = createFakeCtx()
    const parentModel = { providerID: "openai", id: "gpt-5.4-mini", variant: "default" }
    expect(await resolveChildModel(ctx as any, { parentModel })).toEqual({ model: parentModel, warnings: [] })
    expect(await resolveChildModel(ctx as any, { parentModel, requested: "anthropic/claude-haiku-4-5" })).toEqual({
      model: { providerID: "anthropic", id: "claude-haiku-4-5" },
      warnings: [],
    })
    expect(calls.modelList).toBe(0)
  })

  test("P25 bare alias resolves via the model list (parent provider first, newest release)", async () => {
    const { ctx } = createFakeCtx()
    const parentModel = { providerID: "openai", id: "gpt-5.4-mini" }
    const r = await resolveChildModel(ctx as any, { parentModel, requested: "haiku" })
    expect(r.model).toEqual({ providerID: "anthropic", id: "claude-haiku-4-5" })
    const exact = await resolveChildModel(ctx as any, { parentModel, requested: "gpt-5" })
    expect(exact.model).toEqual({ providerID: "openai", id: "gpt-5" })
  })

  test("P25 unknown bare alias falls back to the parent model with a warning", async () => {
    const { ctx } = createFakeCtx()
    const parentModel = { providerID: "openai", id: "gpt-5.4-mini" }
    const r = await resolveChildModel(ctx as any, { parentModel, requested: "nosuchmodel" })
    expect(r.model).toEqual(parentModel)
    expect(r.warnings.join("\n")).toContain("nosuchmodel")
  })

  test("P27 the agent definition's model sits between opts.model and the parent's model", async () => {
    const { ctx, calls } = createFakeCtx()
    const parentModel = { providerID: "openai", id: "gpt-5.4-mini", variant: "default" }
    const agentModel = { providerID: "anthropic", id: "claude-haiku-4-5" }
    expect(await resolveChildModel(ctx as any, { parentModel, agentModel })).toEqual({ model: agentModel, warnings: [] })
    expect(await resolveChildModel(ctx as any, { parentModel, agentModel, requested: "openai/gpt-5" })).toEqual({
      model: { providerID: "openai", id: "gpt-5" },
      warnings: [],
    })
    expect(calls.modelList).toBe(0)
    // An unknown opts.model falls back to the agent's model, not the parent's.
    const unknown = await resolveChildModel(ctx as any, { parentModel, agentModel, requested: "nosuchmodel" })
    expect(unknown.model).toEqual(agentModel)
    expect(unknown.warnings.join("\n")).toMatch(/nosuchmodel.*agent's model/)
    // Effort maps onto the agent's model; it replaces a variant the agent definition set.
    const effort = await resolveChildModel(ctx as any, { parentModel, agentModel: { ...agentModel, variant: "high" }, effort: "max" })
    expect(effort.model).toEqual({ ...agentModel, variant: "max" })
    // A bare alias prefers the agent model's provider.
    const alias = await resolveChildModel(ctx as any, { parentModel, agentModel, requested: "claude-haiku" })
    expect(alias.model).toEqual({ providerID: "anthropic", id: "claude-haiku-4-5" })
  })

  test("P26 effort maps to a variant the model lists", async () => {
    const { ctx } = createFakeCtx()
    const parentModel = { providerID: "openai", id: "gpt-5.4-mini", variant: "default" }
    const r = await resolveChildModel(ctx as any, { parentModel, effort: "high" })
    expect(r).toEqual({ model: { providerID: "openai", id: "gpt-5.4-mini", variant: "high" }, warnings: [] })
    const max = await resolveChildModel(ctx as any, { parentModel, effort: "max" })
    expect(max.model?.variant).toBe("xhigh")
    const low = await resolveChildModel(ctx as any, { requested: "openai/gpt-5", effort: "low" })
    expect(low.model).toEqual({ providerID: "openai", id: "gpt-5", variant: "low" })
  })

  test("P26 effort is ignored with a warning when the model has no matching variant", async () => {
    const { ctx } = createFakeCtx()
    const r = await resolveChildModel(ctx as any, { requested: "opencode/mimo-v2.6-flash-free", effort: "high" })
    expect(r.model).toEqual({ providerID: "opencode", id: "mimo-v2.6-flash-free" })
    expect(r.warnings.length).toBe(1)
    expect(r.warnings[0]).toContain("effort")
    const xhigh = await resolveChildModel(ctx as any, { requested: "openai/gpt-5", effort: "xhigh" })
    expect(xhigh.model?.variant).toBe("high")
  })

  test("P26 an explicit #variant wins over effort", async () => {
    const { ctx } = createFakeCtx()
    const r = await resolveChildModel(ctx as any, { requested: "openai/gpt-5.4-mini#low", effort: "high" })
    expect(r.model).toEqual({ providerID: "openai", id: "gpt-5.4-mini", variant: "low" })
  })

  test("P26 effort without any known model is ignored with a warning", async () => {
    const { ctx } = createFakeCtx()
    const r = await resolveChildModel(ctx as any, { effort: "high" })
    expect(r.model).toBeUndefined()
    expect(r.warnings.length).toBe(1)
  })
})

// ---------------------------------------------------------------------------------------------

describe("submit.ts", () => {
  test("tool definition: name, JSON-schema input with `output`, codemode off", () => {
    const tool = createSubmitTool(createSubmitRegistry())
    expect(tool.name).toBe("workflow_submit")
    expect((tool.input as any).required).toEqual(["output"])
    expect(tool.options).toMatchObject({ codemode: false })
  })

  test("invalid output returns the validation error as content (no throw), valid output is accepted", async () => {
    const registry = createSubmitRegistry()
    const tool = createSubmitTool(registry)
    await registry.register("s1", SCHEMA)
    const tctx = { sessionID: "s1" } as any
    const bad = await tool.execute({ output: { answer: 1 } }, tctx)
    expect(String(bad.content)).toContain("/answer")
    expect(String(bad.content)).toMatch(/call workflow_submit again/i)
    const ok = await tool.execute({ output: { answer: "x" } }, tctx)
    expect(String(ok.content)).toMatch(/accepted/i)
    const st = await registry.read("s1")
    expect(st?.accepted).toEqual({ value: { answer: "x" } })
    expect(st?.failures).toBe(1)
  })

  test("output passed as a JSON string is parsed before validation", async () => {
    const registry = createSubmitRegistry()
    const tool = createSubmitTool(registry)
    await registry.register("s1", SCHEMA)
    const ok = await tool.execute({ output: '{"answer":"y"}' }, { sessionID: "s1" } as any)
    expect(String(ok.content)).toMatch(/accepted/i)
    expect((await registry.read("s1"))?.accepted).toEqual({ value: { answer: "y" } })
  })

  test("a session without a registered schema gets an explanatory message", async () => {
    const tool = createSubmitTool(createSubmitRegistry())
    const r = await tool.execute({ output: {} }, { sessionID: "nope" } as any)
    expect(String(r.content)).toMatch(/only available to workflow agents/i)
  })

  test("after the retry budget the tool tells the model to stop", async () => {
    process.env.MAX_STRUCTURED_OUTPUT_RETRIES = "2"
    const registry = createSubmitRegistry()
    const tool = createSubmitTool(registry)
    await registry.register("s1", SCHEMA)
    await tool.execute({ output: {} }, { sessionID: "s1" } as any)
    const r = await tool.execute({ output: {} }, { sessionID: "s1" } as any)
    expect(String(r.content)).toMatch(/no attempts left/i)
  })

  test("state is mirrored to storage so another plugin instance (other location) can serve the tool", async () => {
    const storage = new Map<string, unknown>()
    const store = {
      get: async (k: string) => storage.get(k) as any,
      set: async (k: string, v: unknown) => void storage.set(k, v),
      remove: async (k: string) => void storage.delete(k),
    }
    const a = createSubmitRegistry(store)
    const b = createSubmitRegistry(store)
    await a.register("s1", SCHEMA)
    expect(storage.has(SUBMIT_STORAGE_PREFIX + "s1")).toBe(true)
    const r = await createSubmitTool(b).execute({ output: { answer: "z" } }, { sessionID: "s1" } as any)
    expect(String(r.content)).toMatch(/accepted/i)
    expect((await a.read("s1"))?.accepted).toEqual({ value: { answer: "z" } })
    await a.unregister("s1")
    expect(storage.has(SUBMIT_STORAGE_PREFIX + "s1")).toBe(false)
  })

  const sharedStore = () => {
    const storage = new Map<string, unknown>()
    return {
      storage,
      get: async (k: string) => structuredClone(storage.get(k)) as any,
      set: async (k: string, v: unknown) => void storage.set(k, structuredClone(v)),
      remove: async (k: string) => void storage.delete(k),
    }
  }

  test("P21 X23 copies are ordered by a monotonic rev: another instance's nudge (no new failure) is not dropped", async () => {
    const store = sharedStore()
    const a = createSubmitRegistry(store)
    const b = createSubmitRegistry(store)
    await a.register("s1", SCHEMA)
    expect((await a.read("s1"))?.rev).toBe(1)
    await b.nextAttempt("s1", "nudge")
    // a's memory copy has the same failures (0) but an older rev: storage wins.
    expect(await a.read("s1")).toMatchObject({ failures: 0, missed: 1, nudges: 1, mark: 0, rev: 2 })
  })

  test("P21 X23 an accepted copy still wins over a newer rev without acceptance", async () => {
    const store = sharedStore()
    const a = createSubmitRegistry(store)
    await a.register("s1", SCHEMA)
    await a.submit("s1", { answer: "x" })
    const stale = { schema: SCHEMA, failures: 0, rev: 9 }
    store.storage.set(SUBMIT_STORAGE_PREFIX + "s1", stale)
    expect((await a.read("s1"))?.accepted).toEqual({ value: { answer: "x" } })
  })

  test("P21 X23 attempt accounting: a stop after an invalid submission is not a missed attempt; a stop without one is", async () => {
    const registry = createSubmitRegistry()
    await registry.register("s1", SCHEMA)
    let st = (await registry.read("s1"))!
    expect(currentAttemptMissed(st)).toBe(true)
    expect(attemptsUsed(st)).toBe(1) // the first attempt ended without a submission
    await registry.submit("s1", { answer: 1 })
    st = (await registry.read("s1"))!
    expect(currentAttemptMissed(st)).toBe(false)
    expect(attemptsUsed(st)).toBe(1) // the invalid submission is the attempt: not counted twice
    expect(retryPrompt(st)).toContain("failed schema validation")
    st = (await registry.nextAttempt("s1", "prompt"))!
    expect(st).toMatchObject({ failures: 1, missed: 0, mark: 1, nudges: 0 })
    expect(attemptsUsed(st)).toBe(2) // that new attempt, if it ends now, missed
    expect(retryPrompt(st)).toContain("did not call")
    st = (await registry.nextAttempt("s1", "nudge"))!
    expect(st).toMatchObject({ failures: 1, missed: 1, mark: 1, nudges: 1 })
    expect(attemptsUsed(st)).toBe(3)
  })

  test("P21 two parallel workflow_submit calls in one instance both count (no lost update)", async () => {
    const store = sharedStore()
    // Reads take a while: both calls read the same state unless the registry serializes them.
    const slow = {
      ...store,
      get: async (k: string) => {
        const v = await store.get(k)
        await new Promise((r) => setTimeout(r, 5))
        return v
      },
    }
    const registry = createSubmitRegistry(slow)
    await registry.register("s1", SCHEMA)
    const results = await Promise.all([registry.submit("s1", { answer: 1 }), registry.submit("s1", { answer: 2 })])
    expect(results.map((r) => r.status)).toEqual(["invalid", "invalid"])
    expect((await registry.read("s1"))?.failures).toBe(2)
    expect((store.storage.get(SUBMIT_STORAGE_PREFIX + "s1") as any).failures).toBe(2)
  })

  test("P21 X23 another instance's stale copy cannot rewrite storage after the runner unregistered", async () => {
    const store = sharedStore()
    const runnerSide = createSubmitRegistry(store)
    const worktree = createSubmitRegistry(store)
    await runnerSide.register("s1", SCHEMA)
    await worktree.submit("s1", { answer: 1 }) // the worktree instance now holds a memory copy
    await runnerSide.unregister("s1")
    expect(await worktree.submit("s1", { answer: "late" })).toEqual({ status: "unknown_session" })
    expect(await worktree.nextAttempt("s1", "nudge")).toBeUndefined()
    expect(await worktree.read("s1")).toBeUndefined()
    expect(store.storage.has(SUBMIT_STORAGE_PREFIX + "s1")).toBe(false)
  })

  test("P21 X23 equal revs: the stored copy (the latest write) wins over the local one", async () => {
    const store = sharedStore()
    const a = createSubmitRegistry(store)
    await a.register("s1", SCHEMA)
    await a.nextAttempt("s1", "prompt") // a: rev 2 in memory and storage
    const other = { ...(store.storage.get(SUBMIT_STORAGE_PREFIX + "s1") as any), failures: 1, lastError: "from b" }
    store.storage.set(SUBMIT_STORAGE_PREFIX + "s1", other) // another instance's write from the same base: also rev 2
    expect((await a.read("s1"))?.lastError).toBe("from b")
  })

  test("P21 X23 the tool's `no attempts left` counts missed attempts too", async () => {
    process.env.MAX_STRUCTURED_OUTPUT_RETRIES = "3"
    const registry = createSubmitRegistry()
    const tool = createSubmitTool(registry)
    await registry.register("s1", SCHEMA)
    await registry.nextAttempt("s1", "nudge")
    await registry.nextAttempt("s1", "nudge")
    const r = await tool.execute({ output: {} }, { sessionID: "s1" } as any)
    expect(String(r.content)).toMatch(/no attempts left/i)
  })
})

// ---------------------------------------------------------------------------------------------

describe("createOpencodeRunner", () => {
  test("P20 plain agent: tagged child session, parent model, final text, usage", async () => {
    const { fake, runner } = setup({
      respond: () => ({ text: "hello world", tokens: { input: 10, output: 3, reasoning: 2, cacheRead: 4, cacheWrite: 1 }, cost: 0.5 }),
    })
    const { request, updates } = req("say hi", { label: "greeter", phase: "Greet" }, { index: 3 })
    const out = await runner.run(request)
    expect(out.status).toBe("completed")
    if (out.status !== "completed") return
    expect(out.value).toBe("hello world")
    expect(out.usage).toEqual({ input: 10, output: 3, reasoning: 2, cacheRead: 4, cacheWrite: 1, cost: 0.5 })
    expect(out.sessionID).toBe(fake.children()[0].info.id)
    const create = fake.calls.create[0]
    expect(create.title).toBe("wf #3 · greeter")
    expect(create.metadata).toEqual({
      workflowRunId: "run1",
      workflowAgentIndex: 3,
      parentSessionID: fake.parentID,
      workflowPhase: "Greet",
    })
    expect(create.model).toEqual({ providerID: "openai", id: "gpt-5.4-mini", variant: "default" })
    expect(create.location).toBeUndefined()
    expect(fake.calls.prompt[0].text).toBe(`${SUBAGENT_PREAMBLE}\n\nsay hi`)
    expect(updates[0]).toEqual({ sessionID: out.sessionID })
  })

  test("P20 last assistant message with text wins; multiple text parts are joined", async () => {
    const { runner } = setup({
      respond: ({ session }) => {
        session.messages.push({ type: "assistant", content: [{ type: "text", text: "old" }] })
        return { text: "new" }
      },
    })
    const out = await runner.run(req("x").request)
    expect(out.status === "completed" && out.value).toBe("new")
  })

  test("P62 default title uses the first prompt line when no label", async () => {
    const { fake, runner } = setup()
    await runner.run(req("Review the file\nwith details").request)
    expect(fake.calls.create[0].title).toBe("wf #0 · Review the file")
  })

  test("P62 the title names the workflow, clipped when long", async () => {
    for (const [workflowName, want] of [["api-review", "wf api-review #0 · greeter"], ["x".repeat(60), `wf ${"x".repeat(37)}... #0 · greeter`]] as const) {
      const fake = createFakeCtx()
      const runner = createOpencodeRunner(fake.ctx as any, { parentSessionID: fake.parentID, runId: "run1", git: fake.git, workflowName })
      await runner.run(req("say hi", { label: "greeter" }).request)
      expect(fake.calls.create[0].title).toBe(want)
    }
  })

  test("P60/P61/P63/X33 permissions: parent rules copied, then question, cross-session tools, workflow and workflow_submit denied", async () => {
    const parentRules = [{ action: "edit", resource: "*", effect: "deny" }]
    const { fake, runner } = setup({ parent: { permissions: parentRules } })
    await runner.run(req("x").request)
    expect(fake.calls.create[0].permissions).toEqual([
      ...parentRules,
      { action: "question", resource: "*", effect: "deny" },
      { action: "opencode_session_create", resource: "*", effect: "deny" },
      { action: "opencode_session_prompt", resource: "*", effect: "deny" },
      { action: "workflow", resource: "*", effect: "deny" },
      { action: "workflow_submit", resource: "*", effect: "deny" },
    ])
  })

  test("P60 extra denied tools are configurable", async () => {
    const { fake, runner } = setup({}, { deniedTools: ["workflow", "workflow_control"] })
    await runner.run(req("x").request)
    const actions = fake.calls.create[0].permissions.map((r: any) => `${r.action}:${r.effect}`)
    expect(actions).toEqual([
      "question:deny",
      "opencode_session_create:deny",
      "opencode_session_prompt:deny",
      "workflow:deny",
      "workflow_control:deny",
      "workflow_submit:deny",
    ])
  })

  test("P27 agentType selects the child agent", async () => {
    const { fake, runner } = setup()
    await runner.run(req("x", { agentType: "explore" }).request)
    expect(fake.calls.create[0].agent).toBe("explore")
  })

  test("P61 without parentAgent the parent's stored Session.Info.agent is inherited", async () => {
    const { fake, runner } = setup({ parent: { agent: "plan" } })
    await runner.run(req("x").request)
    expect(fake.calls.create[0].agent).toBe("plan")
  })

  test("P61 parentAgent option wins over the stored agent; primary agentType fails before any session", async () => {
    const { fake, runner } = setup({ parent: { agent: "build" } }, { parentAgent: "plan" })
    const out = await runner.run(req("x", { agentType: "build" }).request)
    expect(out).toMatchObject({ retryable: false })
    expect(out.status).toBe("failed")
    expect((out as { error?: string }).error).toMatch(/primary agent/)
    expect(fake.calls.create.length).toBe(0)
  })

  test("P61 evaluatePermission mirrors opencode: last match wins, wildcards, default ask", () => {
    const rules = [
      { action: "subagent", resource: "*", effect: "allow" as const },
      { action: "subagent", resource: "exp*", effect: "deny" as const },
    ]
    expect(evaluatePermission("subagent", "explore", rules)).toBe("deny")
    expect(evaluatePermission("subagent", "general", rules)).toBe("allow")
    expect(evaluatePermission("edit", "x", rules)).toBe("ask")
  })

  test("P25 opts.model overrides the model", async () => {
    const { fake, runner } = setup()
    await runner.run(req("x", { model: "anthropic/claude-haiku-4-5#max" }).request)
    expect(fake.calls.create[0].model).toEqual({ providerID: "anthropic", id: "claude-haiku-4-5", variant: "max" })
  })

  test("P26 effort maps to variant; unsupported effort reports a warning via onUpdate", async () => {
    const { fake, runner } = setup()
    await runner.run(req("x", { effort: "medium" }).request)
    expect(fake.calls.create[0].model).toEqual({ providerID: "openai", id: "gpt-5.4-mini", variant: "medium" })
    const r = req("y", { effort: "high", model: "opencode/mimo-v2.6-flash-free" })
    await runner.run(r.request)
    expect(fake.calls.create[1].model).toEqual({ providerID: "opencode", id: "mimo-v2.6-flash-free" })
    const w = r.updates.find((u) => u.warnings)
    expect(w?.warnings?.[0]).toContain("effort")
  })

  test("P25 getParent option supplies the parent session instead of session.get", async () => {
    const { fake, runner } = setup(
      {},
      { getParent: async () => ({ model: { providerID: "anthropic", id: "claude-haiku-4" }, permissions: [] }) },
    )
    await runner.run(req("x").request)
    expect(fake.calls.parentGet).toBe(0)
    expect(fake.calls.create[0].model).toEqual({ providerID: "anthropic", id: "claude-haiku-4" })
  })

  test("parent lookup failure still runs the agent on the default model, with a warning", async () => {
    const { fake, runner } = setup({ getParentError: "gone" })
    const r = req("x")
    const out = await runner.run(r.request)
    expect(out.status).toBe("completed")
    expect(fake.calls.create[0].model).toBeUndefined()
    expect(r.updates.some((u) => u.warnings?.some((w) => w.includes("gone")))).toBe(true)
  })

  // ------------------------------------------------------------------ structured output

  test("P21 schema: submit tool allowed, instructions appended, validated object returned", async () => {
    const { fake, runner, registry } = setup({ respond: () => ({ submit: [{ answer: "42" }], text: "" }) })
    const out = await runner.run(req("compute", { schema: SCHEMA }).request)
    expect(out).toMatchObject({ status: "completed", value: { answer: "42" } })
    const perms = fake.calls.create[0].permissions
    expect(perms.at(-1)).toEqual({ action: "workflow_submit", resource: "*", effect: "allow" })
    expect(perms.some((r: any) => r.action === "workflow_submit" && r.effect === "deny")).toBe(false)
    expect(fake.calls.prompt[0].text).toStartWith(`${STRUCTURED_SUBAGENT_PREAMBLE}\n\ncompute\n\n`)
    expect(fake.calls.prompt[0].text).toContain("workflow_submit")
    expect(fake.calls.prompt).toHaveLength(1)
    // registry cleaned up
    expect(await registry.read(out.sessionID!)).toBeUndefined()
    expect([...fake.storage.keys()].filter((k) => k.startsWith(SUBMIT_STORAGE_PREFIX))).toEqual([])
  })

  test("P21 invalid then valid submission in the same turn succeeds without re-prompt", async () => {
    const { fake, runner } = setup({ respond: () => ({ submit: [{ answer: 1 }, { answer: "ok" }] }) })
    const out = await runner.run(req("x", { schema: SCHEMA }).request)
    expect(out).toMatchObject({ status: "completed", value: { answer: "ok" } })
    expect(String(fake.calls.submitResults[0].result.content)).toContain("/answer")
    expect(fake.calls.prompt).toHaveLength(1)
  })

  test("P21 no submission: re-prompts, then succeeds when the model submits", async () => {
    const { fake, runner } = setup({
      respond: ({ turn }) => (turn === 0 ? { text: "I think the answer is 42" } : { submit: [{ answer: "42" }] }),
    })
    const out = await runner.run(req("x", { schema: SCHEMA }).request)
    expect(out).toMatchObject({ status: "completed", value: { answer: "42" } })
    expect(fake.calls.prompt).toHaveLength(2)
    expect(fake.calls.prompt[1].text).toContain("workflow_submit")
  })

  test("P21 retries exhausted -> falls back to JSON in the last reply", async () => {
    process.env.MAX_STRUCTURED_OUTPUT_RETRIES = "2"
    const { fake, runner } = setup({ respond: () => ({ text: 'Here:\n```json\n{"answer":"from-text"}\n```' }) })
    const out = await runner.run(req("x", { schema: SCHEMA }).request)
    expect(out).toMatchObject({ status: "completed", value: { answer: "from-text" } })
    expect(fake.calls.prompt).toHaveLength(2)
  })

  test("P21 retries exhausted with invalid output -> schema_failed naming the last validation failure", async () => {
    process.env.MAX_STRUCTURED_OUTPUT_RETRIES = "3"
    const { fake, runner } = setup({ respond: () => ({ submit: [{ answer: 7 }], text: "done" }) })
    const out = await runner.run(req("x", { schema: SCHEMA }).request)
    expect(out.status).toBe("schema_failed")
    if (out.status !== "schema_failed") return
    expect(out.error).toContain("structured output failed validation after 3 attempts")
    expect(out.error).toContain("/answer")
    expect(fake.calls.prompt).toHaveLength(3)
    expect(out.usage.input).toBe(300)
  })

  test("P21 failures within one turn count against the budget (no endless re-prompting)", async () => {
    process.env.MAX_STRUCTURED_OUTPUT_RETRIES = "3"
    const { fake, runner } = setup({ respond: () => ({ submit: [{}, {}, {}, {}] }) })
    const out = await runner.run(req("x", { schema: SCHEMA }).request)
    expect(out.status).toBe("schema_failed")
    expect(fake.calls.prompt).toHaveLength(1)
  })

  test("P21 submission made through another plugin instance (shared storage) is picked up", async () => {
    const fake = createFakeCtx({ respond: () => ({ submit: [{ answer: "remote" }] }) })
    const local = createSubmitRegistry(fake.ctx.storage)
    const remote = createSubmitRegistry(fake.ctx.storage)
    fake.setSubmitTool(createSubmitTool(remote))
    const runner = createOpencodeRunner(fake.ctx as any, {
      parentSessionID: fake.parentID,
      runId: "run1",
      registry: local,
      git: fake.git,
    })
    const out = await runner.run(req("x", { schema: SCHEMA }).request)
    expect(out).toMatchObject({ status: "completed", value: { answer: "remote" } })
  })

  // ------------------------------------------------------------------ failures / abort

  test("P23 abort mid-run interrupts the child session and returns stopped", async () => {
    const { fake, runner } = setup({ respond: () => ({ hang: true, text: "partial" }) })
    const r = req("x")
    const p = runner.run(r.request)
    while (fake.calls.prompt.length === 0) await Bun.sleep(1)
    await Bun.sleep(5)
    r.controller.abort()
    const out = await p
    expect(out.status).toBe("stopped")
    expect(out.sessionID).toBe(fake.children()[0].info.id)
    expect(fake.calls.interrupt).toEqual([{ sessionID: out.sessionID }])
  })

  test("P23 opencode 2.4: stopping an agent cancels its pending session.wait through the wait's signal", async () => {
    const { fake, runner } = setup({ respond: () => ({ hang: true, text: "partial" }) })
    const r = req("x")
    const p = runner.run(r.request)
    while (fake.calls.prompt.length === 0) await Bun.sleep(1)
    await Bun.sleep(5)
    const waits = fake.calls.waitSignals as AbortSignal[]
    expect(waits.length).toBeGreaterThan(0)
    expect(waits.every((s) => !s.aborted)).toBe(true)
    r.controller.abort()
    expect((await p).status).toBe("stopped")
    // The turn's wait was cancelled (it rejects on 2.4; the runner swallows that), not left pending.
    expect(waits[0]!.aborted).toBe(true)
  })

  test("P23 already-aborted signal: nothing is created", async () => {
    const { fake, runner } = setup()
    const r = req("x")
    r.controller.abort()
    const out = await runner.run(r.request)
    expect(out.status).toBe("stopped")
    expect(fake.calls.create).toHaveLength(0)
  })

  test("P23 terminal failure (outcome failed) -> failed with the assistant error message", async () => {
    const { runner } = setup({
      respond: () => ({ outcome: "failed", error: { type: "api", message: "rate limited" } }),
    })
    const out = await runner.run(req("x").request)
    expect(out.status).toBe("failed")
    if (out.status === "failed") expect(out.error).toContain("rate limited")
  })

  test("P23 failed turn with no assistant message (bad model) -> failed", async () => {
    const { runner } = setup({ respond: () => ({ outcome: "failed", noAssistant: true }) })
    const out = await runner.run(req("x").request)
    expect(out.status).toBe("failed")
    if (out.status === "failed") expect(out.error).toMatch(/failed/)
  })

  test("P23 2.3.0: a failed turn with no assistant message reports the failed idle marker's error", async () => {
    const { runner } = setup({
      respond: () => ({ outcome: "failed", noAssistant: true, idleError: { type: "provider.auth", message: "invalid api key", status: 401 } }),
    })
    const out = await runner.run(req("x").request)
    expect(out.status).toBe("failed")
    if (out.status === "failed") expect(out.error).toBe("provider.auth: invalid api key")
  })

  test("P23 2.3.0: the failed idle marker's error wins over an assistant message's error", async () => {
    const { runner } = setup({
      respond: () => ({ outcome: "failed", error: { type: "api", message: "stream broke" }, idleError: { type: "api", message: "rate limited" } }),
    })
    const out = await runner.run(req("x").request)
    if (out.status !== "failed") throw new Error(`expected failed, got ${out.status}`)
    expect(out.error).toBe("api: rate limited")
  })

  test("P23 2.3.0: an interrupted step's aborted error is not reported as the failure", async () => {
    let interrupted = false
    const { fake, runner } = setup({
      respond: ({ turn }) =>
        turn === 0
          ? {
              steps: 10,
              stepDelayMs: 5,
              text: "partial",
              onStep: async (i) => {
                if (i === 1 && !interrupted) {
                  interrupted = true
                  await fake.ctx.session.interrupt({ sessionID: fake.children()[0]!.info.id, resume: true })
                }
              },
            }
          : { outcome: "failed", noAssistant: true },
    })
    const out = await runner.run(req("x").request)
    if (out.status !== "failed") throw new Error(`expected failed, got ${out.status}`)
    // The interrupted step's message carries {type:"aborted"}; the successor failed with no error text.
    expect(fake.children()[0]!.messages.some((m) => m.error?.type === "aborted")).toBe(true)
    expect(out.error).not.toMatch(/aborted|Step interrupted/)
    expect(out.error).toBe("agent session failed (terminal error)")
  })

  test("P51 child interrupted from outside (not our abort) counts as failed", async () => {
    const { fake, runner } = setup({ respond: () => ({ hang: true }) })
    const p = runner.run(req("x").request)
    while (fake.calls.prompt.length === 0) await Bun.sleep(1)
    await Bun.sleep(5)
    await fake.ctx.session.interrupt({ sessionID: fake.children()[0].info.id })
    const out = await p
    expect(out.status).toBe("failed")
    if (out.status === "failed") expect(out.error).toMatch(/interrupted/)
  })

  test("empty reply is a failure, not an empty string", async () => {
    const { runner } = setup({ respond: () => ({}) })
    const out = await runner.run(req("x").request)
    expect(out.status).toBe("failed")
    if (out.status === "failed") expect(out.error).toMatch(/no text/)
  })

  test("session.create throwing -> failed", async () => {
    const { runner } = setup({ createError: "boom" })
    const out = await runner.run(req("x").request)
    expect(out).toMatchObject({ status: "failed" })
    if (out.status === "failed") expect(out.error).toContain("boom")
  })

  test("OPENCODE_WORKFLOW_AGENT_TIMEOUT_MS interrupts and fails the agent", async () => {
    process.env.OPENCODE_WORKFLOW_AGENT_TIMEOUT_MS = "30"
    const { fake, runner } = setup({ respond: () => ({ hang: true }) })
    const out = await runner.run(req("x").request)
    expect(out.status).toBe("failed")
    expect(out).toMatchObject({ retryable: false })
    if (out.status === "failed") expect(out.error).toMatch(/timed out after 30ms/)
    expect(fake.calls.interrupt).toHaveLength(1)
  })

  // ------------------------------------------------------------------ worktree

  test("P28 isolation worktree: runs in a fresh worktree, removed when unchanged", async () => {
    const { fake, runner } = setup()
    const r = req("x", { isolation: "worktree" }, { index: 2 })
    const out = await runner.run(r.request)
    expect(out.status).toBe("completed")
    expect(fake.calls.worktreeCreate).toEqual([{ projectID: fake.projectID, name: "wf-run1-2" }])
    const dir = fake.calls.create[0].location.directory
    expect(dir).toContain("wf-run1-2")
    expect(fake.calls.worktreeRemove).toEqual([{ projectID: fake.projectID, directory: dir, force: false }])
    expect(r.updates.some((u) => u.worktree)).toBe(false)
  })

  test("P28 worktree with changes is kept and its path reported", async () => {
    const { fake, runner } = setup({ respond: () => ({ text: "edited", writeFile: true }) })
    const r = req("x", { isolation: "worktree" })
    const out = await runner.run(r.request)
    expect(out.status).toBe("completed")
    expect(fake.calls.worktreeRemove).toHaveLength(0)
    const dir = fake.calls.create[0].location.directory
    expect(r.updates.find((u) => u.worktree)?.worktree).toBe(dir)
  })

  test("P28 worktree creation failure -> failed (no session created)", async () => {
    const { fake, runner } = setup({ worktreeCreateError: "not a git repo" })
    const out = await runner.run(req("x", { isolation: "worktree" }).request)
    expect(out.status).toBe("failed")
    if (out.status === "failed") expect(out.error).toContain("not a git repo")
    expect(fake.calls.create).toHaveLength(0)
  })

  test("P28 git failure while checking changes keeps the worktree (safe default)", async () => {
    const { fake, runner } = setup(
      {},
      {
        git: async (args: string[]) => {
          if (args[0] === "rev-parse") return "abc\n"
          throw new Error("git missing")
        },
      },
    )
    const out = await runner.run(req("x", { isolation: "worktree" }).request)
    expect(out.status).toBe("completed")
    expect(fake.calls.worktreeRemove).toHaveLength(0)
  })

  test("P28 worktree is cleaned up after an aborted agent too", async () => {
    const { fake, runner } = setup({ respond: () => ({ hang: true }) })
    const r = req("x", { isolation: "worktree" })
    const p = runner.run(r.request)
    while (fake.calls.prompt.length === 0) await Bun.sleep(1)
    r.controller.abort()
    expect((await p).status).toBe("stopped")
    expect(fake.calls.worktreeRemove).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------------------------

describe("a child session deleted mid-run (opencode 2.6 SessionNotFoundError)", () => {
  const notFound = (sessionID: string) =>
    Object.assign(new Error(`Session not found: ${sessionID}`), { _tag: "SessionNotFoundError", sessionID })

  test("the agent fails with a clear, non-retryable reason when the child's session is gone", async () => {
    const { fake, runner } = setup({ respond: () => ({ text: "done" }) })
    const deleted = new Set<string>()
    const session = fake.ctx.session as any
    for (const method of ["get", "context"] as const) {
      const original = session[method].bind(session)
      session[method] = async (input: { sessionID: string }) => {
        if (deleted.has(input.sessionID)) throw notFound(input.sessionID)
        return original(input)
      }
    }
    const originalPrompt = session.prompt.bind(session)
    session.prompt = async (input: { sessionID: string; text: string }) => {
      const r = await originalPrompt(input)
      deleted.add(input.sessionID) // the user deletes the child while it runs
      return r
    }
    const out = await runner.run(req("x").request)
    expect(out).toMatchObject({ status: "failed", retryable: false, sessionID: fake.children()[0].info.id })
    if (out.status !== "failed") return
    expect(out.error).toBe(`agent session ${fake.children()[0].info.id} was deleted while the agent ran`)
  })

  test("a SessionNotFoundError for another session stays a plain error", async () => {
    const { fake, runner } = setup({ respond: () => ({ text: "done" }) })
    const session = fake.ctx.session as any
    session.context = async () => {
      throw notFound("ses_other")
    }
    const out = await runner.run(req("x").request)
    expect(out.status).toBe("failed")
    if (out.status !== "failed") return
    expect(out.retryable).toBeUndefined()
    expect(out.error).toBe("Session not found: ses_other")
  })
})

describe("X18 the agent's resolved model", () => {
  test("X18 formatModelRef: provider/model#variant, variant only when set (opencode's \"default\" is no variant)", () => {
    expect(formatModelRef({ providerID: "openai", id: "gpt-5.4-mini" })).toBe("openai/gpt-5.4-mini")
    expect(formatModelRef({ providerID: "openai", id: "gpt-5.4-mini", variant: "high" })).toBe("openai/gpt-5.4-mini#high")
    expect(formatModelRef({ providerID: "openai", id: "gpt-5.4-mini", variant: "default" })).toBe("openai/gpt-5.4-mini")
    expect(formatModelRef({ providerID: "openrouter", id: "anthropic/claude-3", variant: "" })).toBe("openrouter/anthropic/claude-3")
    expect(formatModelRef(undefined)).toBeUndefined()
    expect(formatModelRef({ id: "x" } as any)).toBeUndefined()
    expect(formatModelRef("openai/x" as any)).toBeUndefined()
  })

  test("X18 the model the child session reports is sent via onUpdate right after the session id, before the first prompt", async () => {
    const { fake, runner } = setup()
    let promptedWith: string | undefined
    const { request, updates } = req("x", { effort: "high" })
    const orig = fake.ctx.session.prompt
    fake.ctx.session.prompt = async (input: any) => {
      promptedWith ??= updates.find((u) => u.model)?.model
      return orig(input)
    }
    const out = await runner.run(request)
    expect(out.status).toBe("completed")
    expect(updates[0]).toEqual({ sessionID: out.sessionID })
    expect(updates[1]).toEqual({ model: "openai/gpt-5.4-mini#high" })
    expect(promptedWith).toBe("openai/gpt-5.4-mini#high")
    // The parent's "default" variant is not shown.
    const plain = req("y")
    await runner.run(plain.request)
    expect(plain.updates.find((u) => u.model)?.model).toBe("openai/gpt-5.4-mini")
    expect(plain.updates.some((u) => u.warnings?.length)).toBe(false)
  })

  test("X18 a child that runs on another model than requested records the actual one and a warning", async () => {
    const { runner } = setup({ childModel: () => ({ providerID: "opencode", id: "mimo-v2.6-flash-free" }) })
    const { request, updates } = req("x", { model: "anthropic/claude-haiku-4-5#max" })
    await runner.run(request)
    expect(updates.find((u) => u.model)?.model).toBe("opencode/mimo-v2.6-flash-free")
    const warnings = updates.filter((u) => u.warnings).at(-1)?.warnings ?? []
    expect(warnings.join("\n")).toContain("requested anthropic/claude-haiku-4-5#max")
    expect(warnings.join("\n")).toContain("opencode/mimo-v2.6-flash-free")
  })

  test("X18 no model reported by the session: the requested one is recorded; neither known: nothing", async () => {
    const reqd = setup({ childModel: () => undefined })
    const a = req("x", { model: "anthropic/claude-haiku-4-5" })
    await reqd.runner.run(a.request)
    expect(a.updates.find((u) => u.model)?.model).toBe("anthropic/claude-haiku-4-5")
    expect(a.updates.some((u) => u.warnings?.length)).toBe(false)
    const none = setup({ parent: { model: undefined }, childModel: () => undefined })
    const b = req("y")
    await none.runner.run(b.request)
    expect(b.updates.some((u) => "model" in u)).toBe(false)
  })

  test("X18 a model change during the run (opencode fallback) updates the model and warns once", async () => {
    const { runner } = setup({
      respond: () => ({ text: "ok", model: { providerID: "opencode", id: "free-model" } }),
    })
    const { request, updates } = req("x")
    await runner.run(request)
    const models = updates.filter((u) => u.model).map((u) => u.model)
    expect(models).toEqual(["openai/gpt-5.4-mini", "opencode/free-model"])
    const warnings = updates.filter((u) => u.warnings).at(-1)?.warnings ?? []
    expect(warnings.filter((w) => w.includes("opencode/free-model"))).toHaveLength(1)
  })
})
