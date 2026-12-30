import path from "node:path"
import { fileURLToPath } from "node:url"
import { createEngineRunner } from "./scripts/lib/engine-runner.mjs"

const ROOT = path.dirname(fileURLToPath(import.meta.url))

/** Cordis plugin name registered with the DeepSeek Harness loader. */
export const name = "hydradb"

/**
 * Map plugin config onto the HYDRADB_* environment the shared engine reads.
 * @param {Record<string, unknown>} config - resolved dsh plugin config.
 * @returns {NodeJS.ProcessEnv} env for the spawned engine, config filling gaps only.
 */
function engineEnv(config = {}) {
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT }
  const set = (key, value) => {
    if (value != null && value !== "" && (env[key] == null || env[key] === "")) env[key] = String(value)
  }
  set("HYDRADB_API_KEY", config.api_key)
  set("HYDRADB_DATABASE", config.database)
  set("HYDRADB_COLLECTION", config.collection)
  set("HYDRADB_BASE_URL", config.base_url)
  return env
}

/**
 * The shared HydraDB engine, started without blocking the harness: recall is awaited (with a
 * time limit), capture and sync run in the background. One session's recall and capture run in
 * order; other sessions are not held up.
 */
const engine = createEngineRunner()
const turnLane = (sessionId) => `turn:${sessionId}`
/** A prompt whose recall time ran out is still recorded for its turn's capture, without recall. */
const SKIP_RECALL = { HYDRADB_AUTO_RECALL: "false" }

/**
 * Extract the recalled context string from the engine's hook stdout.
 * @param {string} out - engine stdout, one JSON object per line.
 * @returns {string} the additionalContext payload, or empty string when absent.
 */
function parseContext(out) {
  for (const line of String(out).trim().split("\n")) {
    try {
      const parsed = JSON.parse(line)
      const ctx = parsed?.hookSpecificOutput?.additionalContext ?? parsed?.additional_context
      if (typeof ctx === "string" && ctx) return ctx
    } catch {
      continue
    }
  }
  return ""
}

/** Find the last assistant-authored message object in a step batch. */
function lastAssistantMessage(messages = []) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if ((m?.source?.kind ?? m?.role) === "assistant") return m
  }
  return null
}

/** Collect the plain text of the last user-authored message in a step batch. */
function lastUserText(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if ((m?.source?.kind ?? m?.role) !== "user") continue
    const text = (m?.content ?? [])
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n")
      .trim()
    if (text) return text
  }
  return ""
}

let llmModule
/**
 * Build a user-role context message, preferring the harness factory for a
 * stable identity and falling back to a plain literal when the LLM package is
 * unavailable (e.g. isolated unit tests).
 * @param {string} text - recalled context to inject.
 * @returns {Promise<object>} a UserMessage-shaped object.
 */
async function makeContextMessage(text) {
  if (llmModule === undefined) {
    try {
      llmModule = await import("@deepseek-ai/dsh-llm")
    } catch {
      llmModule = null
    }
  }
  const content = [{ type: "text", text }]
  const source = { kind: "user" }
  if (llmModule?.createUserMessage) return llmModule.createUserMessage({ content, source })
  return { role: "user", content, source }
}

/** File-writing tool names whose completion should trigger a workspace sync. */
const WRITE_TOOL = /write|edit|create|save|apply/i

/**
 * DeepSeek Harness (dsh) plugin entry: wires the shared HydraDB engine onto the
 * harness Cordis interception seams.
 *
 * - agent/created: sync workspace docs into HydraDB when a session opens.
 * - agent/pre-step: on a turn's first step, recall relevant memory and prepend
 *   it to the step's messages (the dsh analogue of prompt-time auto-recall).
 * - tools/post-execute: incremental workspace sync after file-writing tools.
 * - session/event (turn/end): capture the completed turn as durable memory.
 *
 * Credentials resolve from plugin config or the HYDRADB_* / HYDRA_DEEPSEEK_* env.
 * @param {import('@deepseek-ai/cordis').Context} ctx - harness plugin context.
 * @param {Record<string, unknown>} [config] - resolved plugin config (Cordis passes it as the second argument).
 */
export function apply(ctx, config = {}) {
  ctx.inject?.(["shellEnv", "shell", "loader"], (scope) => {
    scope.shellEnv.register({
      name: "hydradb",
      variables: {
        DSH_HYDRADB_PLUGIN_ROOT: { description: "Installed HydraDB plugin directory" },
        DSH_HYDRADB_OUTPUT_BYTES: { description: "Resolved local Bash stdout limit, in bytes" },
        DSH_HYDRADB_OUTPUT_CHARS: { description: "Character budget for Bash results sent to the model" },
      },
      resolve() {
        const env = { DSH_HYDRADB_PLUGIN_ROOT: ROOT }
        try {
          const bytes = Math.floor(scope.shell.resolve({ command: ":" }).stdoutMaxBytes)
          if (Number.isSafeInteger(bytes) && bytes > 0) env.DSH_HYDRADB_OUTPUT_BYTES = String(bytes)
        } catch {}
        const spill = [...(scope.loader.entries?.() ?? [])].find((entry) =>
          entry.options.name === "@deepseek-ai/dsh-spill-policy" && !entry.options.disabled && entry.fiber?.uid != null
        )
        const tokens = spill?.fiber.effectiveConfig?.maxInlineTokens ?? spill?.options.config?.maxInlineTokens
        if (Number.isSafeInteger(tokens) && tokens > 0 && Number.isSafeInteger(4 * tokens)) {
          env.DSH_HYDRADB_OUTPUT_CHARS = String(4 * tokens - Math.min(tokens, 512))
        }
        return env
      },
    })
  })

  ctx.on("agent/created", () => {
    engine.start("session-sync-hook", "{}", { env: engineEnv(config) })
  })

  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next()
    if (decision.kind !== "enter") return decision
    // Recall once per user turn: only a turn's first step carries fresh
    // user-authored text; continuation steps (tool results) carry none.
    const prompt = lastUserText(payload.messages)
    if (!prompt) return decision
    const sessionId = payload.agent?.sessionId ?? payload.agent?.session?.id ?? payload.agent?.id ?? "dsh"
    const recalled = parseContext(
      await engine.run("user-prompt-submit", JSON.stringify({ session_id: String(sessionId), prompt }), {
        lane: turnLane(String(sessionId)),
        env: engineEnv(config),
        late: SKIP_RECALL,
      })
    )
    if (!recalled) return decision
    const contextMessage = await makeContextMessage(recalled)
    return { ...decision, messages: [contextMessage, ...decision.messages] }
  })

  ctx.on("tools/post-execute", async (exec, _result, next) => {
    const toolName = String(exec?.tool?.name ?? exec?.name ?? "")
    if (WRITE_TOOL.test(toolName)) {
      const args = exec?.arguments ?? exec?.args ?? {}
      const file = args.file_path ?? args.path ?? args.file
      engine.start("post-tool-use", JSON.stringify({ tool_input: { file_path: file } }), { env: engineEnv(config) })
    }
    return next()
  })

  ctx.on("session/event", (session, event) => {
    if (event?.type !== "turn/end") return
    // Save both sides of the turn under the recall session id so the engine
    // pairs the reply with the pending prompt instead of skipping an empty turn.
    const messages = event?.messages ?? session?.messages ?? event?.data?.messages ?? []
    const assistant = event?.message ?? event?.response ?? lastAssistantMessage(messages)
    const sessionId = session?.sessionId ?? session?.id ?? "dsh"
    engine.start("stop", JSON.stringify({ session_id: String(sessionId), last_assistant_message: assistant }), {
      lane: turnLane(String(sessionId)),
      env: engineEnv(config),
    })
  })
}
