// Simulated tier: the shipped hooks and commands run as subprocesses against e2e/simulator.mjs.
// Offline, no secrets. Runs inside `npm run check`.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, test } from "node:test";

import { ingestBodyViolations } from "./lib/accepted.mjs";
import { HARNESS_HEADER } from "./lib/api.mjs";
import { adapterKey, HOST, NOTE_TITLE, sessionTitle } from "./lib/host.mjs";
import { createSandbox, hookContext, hookInput, parseStdoutJson, PLUGIN_ROOT, runAdapter, runHook } from "./lib/sandbox.mjs";
import { coverageGaps, hookKeys, hookSpec } from "./lib/surface.mjs";
import { FAMILIES, FIXTURES, RESULTS, startSimulator } from "./simulator.mjs";

const KEY = `hdb_sim_${crypto.randomBytes(12).toString("hex")}`;
const COMMAND_BUDGET_MS = 10000;

const archive = [];
const covered = new Set();

function runProcess(command, args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Give `body` its own simulator and sandbox; every request it records joins the archive. */
async function isolated(label, env, body) {
  const sim = await startSimulator({ slowMs: 3000 });
  const sb = await sandbox(sim, label, env);
  const reset = () => {
    archive.push(...sim.requests);
    sim.clear();
  };
  try {
    return await body({ sim, sb, reset });
  } finally {
    reset();
    await sim.close();
    await sb.cleanup();
  }
}

async function sandbox(sim, label, extra = {}) {
  return createSandbox(label, {
    HYDRADB_API_KEY: KEY,
    HYDRADB_DATABASE: "sim-db",
    HYDRADB_COLLECTION: "",
    HYDRADB_BASE_URL: sim.url,
    HYDRADB_REQUEST_TIMEOUT_MS: "1000",
    HYDRADB_WRITE_TIMEOUT_MS: "1000",
    ...extra
  });
}

/** What the host requires of every hook run: never block, never hang, valid output. */
function assertHookContract(subcommand, run) {
  const hook = hookSpec(subcommand);
  assert.ok(!run.timedOut, `${subcommand} was killed after hanging`);
  assert.ok(run.durationMs < hook.timeoutMs, `${subcommand} took ${run.durationMs}ms, budget ${hook.timeoutMs}ms`);
  assert.notEqual(run.code, 2, `${subcommand} exited 2, which blocks the session: ${run.stderr}`);
  if (!hook.async) {
    assert.equal(run.code, 0, `${subcommand} must exit 0; stderr: ${run.stderr}`);
  }
  const output = parseStdoutJson(run.stdout);
  if (output !== undefined) {
    assert.equal(typeof output, "object", `${subcommand} printed a non-object: ${run.stdout}`);
    assert.notEqual(output.decision, "block", `${subcommand} blocked the session`);
    assert.notEqual(output.continue, false, `${subcommand} stopped the session`);
    if (HOST.output === "flat") {
      assert.equal(output.hookSpecificOutput, undefined, `${subcommand} printed the nested shape this host does not read`);
    } else if (output.hookSpecificOutput && hook.event) {
      assert.equal(output.hookSpecificOutput.hookEventName, hook.event);
    }
  }
}

function assertCommandBounded(run) {
  assert.ok(!run.timedOut, "command was killed after hanging");
  assert.ok(run.durationMs < COMMAND_BUDGET_MS, `command took ${run.durationMs}ms`);
}

function assertNoKey(run) {
  assert.ok(!run.stdout.includes(KEY), "API key printed to stdout");
  assert.ok(!run.stderr.includes(KEY), "API key printed to stderr");
}

// ---- route family x simulated result ---------------------------------------------------

/**
 * Each driver puts one hook or command in front of one route family. `outcome` returns what
 * the surface told the user: the failure text it reported (empty when it reported none) and
 * whether it went on as if the write or read had succeeded.
 */
const DRIVERS = [
  {
    id: "query.json",
    family: "query",
    covers: ["cmd:query"],
    async run(sb) {
      return sb.run(["query", "--json", "deploy window"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      assert.equal(run.code, 0, "query reports recall failures in its output, not its exit code");
      const json = parseStdoutJson(run.stdout);
      return { failure: json.errors.join(" | "), found: json.memory.chunks.length };
    }
  },
  {
    id: "query.text",
    family: "query",
    covers: ["cmd:query"],
    async run(sb) {
      return sb.run(["query", "deploy window"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      assert.equal(run.code, 0);
      const failure = /^note: recall was unavailable \((.*)\)$/m.exec(run.stdout)?.[1] || "";
      const empty = run.stdout === "No results found for this query.\n";
      if (!failure && !empty) assert.match(run.stdout, /^<hydradb-context>\n/);
      return { failure, found: failure || empty ? 0 : 1 };
    }
  },
  {
    id: "hook.user_prompt_submit",
    family: "query",
    covers: [...hookKeys("user-prompt-submit"), "cmd:last-recall"],
    async run(sb) {
      return runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "sim-session", "when is the deploy window?"));
    },
    async outcome(sb, run) {
      assertHookContract("user-prompt-submit", run);
      const context = hookContext(parseStdoutJson(run.stdout));
      const lastRecall = parseStdoutJson((await sb.run(["last-recall", "--json"])).stdout);
      assert.equal(lastRecall.sessionId, "sim-session");
      const note = /^note: recall was unavailable \((.*)\)$/m.exec(context)?.[1] || "";
      assert.equal(note, lastRecall.errors.join(" | "), "the injected note and last-recall disagree");
      return { failure: note, found: lastRecall.memoryCount };
    }
  },
  {
    id: "ingest.note",
    family: "ingest",
    covers: ["cmd:ingest --note"],
    async run(sb) {
      return sb.run(["ingest", "--note", "The deploy window is Tuesday afternoon."]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      return { failure: run.code === 0 ? "" : run.stderr, stored: run.code === 0 && /Stored memory/.test(run.stdout) };
    }
  },
  {
    id: "ingest.session",
    family: "ingest",
    covers: ["cmd:ingest --session"],
    async setup(sb) {
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "sess-save", "Summarise the release checklist for me please."), { env: { HYDRADB_AUTO_RECALL: "false" } });
      await runHook(sb, "stop", hookInput.stop(sb, "sess-save", "The checklist has four steps, starting with the changelog."), { env: { HYDRADB_CAPTURE_MODE: "off" } });
    },
    async run(sb) {
      return sb.run(["ingest", "--session", "--json", "sess-save"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      return { failure: run.code === 0 ? "" : run.stderr, stored: run.code === 0 };
    }
  },
  {
    id: "hook.stop",
    family: "ingest",
    covers: hookKeys("stop"),
    env: { HYDRADB_CAPTURE_MODE: "both" },
    async setup(sb) {
      const prompt = hookInput.userPromptSubmit(sb, "sess-stop", "What did we decide about the deploy window?");
      await runHook(sb, "user-prompt-submit", prompt, { env: { HYDRADB_AUTO_RECALL: "false" } });
    },
    async run(sb) {
      return runHook(sb, "stop", hookInput.stop(sb, "sess-stop", "We moved the deploy window to Tuesday afternoon."));
    },
    async outcome(sb, run) {
      assertHookContract("stop", run);
      assert.equal(run.stdout.trim(), "", "Stop prints nothing on success or failure");
      const session = (await sb.state()).sessions["sess-stop"];
      const queued = session.pendingCaptures || [];
      return {
        // The Stop hook documents its failure record as the retry queue, not a message.
        failure: queued.length === 1 && !session.lastSessionTranscriptHash ? "queued for retry" : "",
        stored: queued.length === 0
      };
    },
    // A failed capture stays queued and goes out with the next turn's Stop.
    async afterFailure(sb, sim, reset) {
      reset();
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "sess-stop", "And who owns the rollback plan?"), { env: { HYDRADB_AUTO_RECALL: "false" } });
      const retry = await runHook(sb, "stop", hookInput.stop(sb, "sess-stop", "Dana owns the rollback plan."));
      assertHookContract("stop", retry);
      const sent = sim.requests
        .filter((request) => request.family === "ingest")
        .flatMap((request) => JSON.parse(request.form.memories || "[]"));
      assert.ok(
        sent.some((item) => item.user_assistant_pairs?.[0]?.assistant === "We moved the deploy window to Tuesday afternoon."),
        "the queued turn was not retried"
      );
      assert.deepEqual((await sb.state()).sessions["sess-stop"].pendingCaptures, []);
    }
  },
  {
    id: "ingest.workspace",
    family: "ingest",
    covers: ["cmd:ingest"],
    async setup(sb) {
      await sb.writeFile("CLAUDE.md", "# Project\nDeploys go out on Tuesday afternoons.\n");
    },
    async run(sb) {
      return sb.run(["ingest", "--json"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      const summary = run.code === 0 ? parseStdoutJson(run.stdout) : null;
      const tracked = Object.values((await sb.state())?.files || {}).some((file) => file.relPath === "CLAUDE.md");
      return { failure: run.code === 0 ? summary.errors.join(" | ") : run.stderr, stored: tracked };
    }
  },
  {
    id: "hook.post_tool_use",
    family: "ingest",
    covers: hookKeys("post-tool-use"),
    async run(sb) {
      const filePath = await sb.writeFile("docs/release.md", "# Release\nThe release train leaves on Thursdays.\n");
      const input = hookInput.postToolUse(sb, "sess-ptu", "Write", { file_path: filePath, content: "# Release" });
      return runHook(sb, "post-tool-use", input);
    },
    async outcome(sb, run) {
      assertHookContract("post-tool-use", run);
      const tracked = Object.values((await sb.state())?.files || {}).some((file) => file.relPath === "docs/release.md");
      return { failure: run.code === 0 ? "" : run.stderr, stored: tracked };
    }
  },
  {
    id: "hook.session_sync",
    family: "ingest",
    covers: hookKeys("session-sync-hook"),
    async setup(sb) {
      await sb.writeFile("CLAUDE.md", "# Project\nDeploys go out on Tuesday afternoons.\n");
    },
    async run(sb) {
      return runHook(sb, "session-sync-hook", hookInput.sessionStart(sb, "sess-sync"));
    },
    async outcome(sb, run) {
      assertHookContract("session-sync-hook", run);
      const tracked = Object.values((await sb.state())?.files || {}).some((file) => file.relPath === "CLAUDE.md");
      return { failure: run.code === 0 ? "" : run.stderr, stored: tracked };
    }
  },
  {
    id: "ingest.workspace.delete",
    family: "delete",
    covers: ["cmd:ingest"],
    env: { HYDRADB_INGESTION_MODE: "knowledge", HYDRADB_SEARCH_MODE: "knowledge" },
    async setup(sb) {
      await sb.writeState({
        version: 1,
        files: { [path.join(sb.workspace, "gone.md")]: { digest: "d", relPath: "gone.md", target: "knowledge", chunkCount: 1, syncedAt: "2026-11-27T00:00:00.000Z" } },
        sessions: {},
        lastSessionId: "",
        lastRecall: null
      });
    },
    async run(sb) {
      return sb.run(["ingest", "--json"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      assert.equal(run.code, 0, run.stderr);
      const summary = parseStdoutJson(run.stdout);
      const stillTracked = Object.values((await sb.state()).files).some((file) => file.relPath === "gone.md");
      return { failure: summary.errors.join(" | "), stored: !stillTracked };
    }
  }
];

const TRANSPORT = /timed out|timeout|reset|ECONNRESET|socket hang up|terminated|closed|refused/i;

function serverMessage(family, resultName) {
  const result = RESULTS[resultName];
  return result.recorded ? FIXTURES.families[family][resultName].body.error.message : result.message;
}

describe("route family x simulated result", { concurrency: 8 }, () => {
  for (const driver of DRIVERS) {
    for (const resultName of Object.keys(RESULTS)) {
      const isEmptyRead = resultName === "empty_list" && driver.family === "query";
      test(`${driver.family}.${resultName} via ${driver.id}`, async () =>
        isolated(driver.id.replace(/\W/g, "-"), driver.env, async ({ sim, sb, reset }) => {
          await driver.setup?.(sb);
          reset();
          sim.setResult(driver.family, resultName);
          const run = await driver.run(sb);
          assertNoKey(run);
          const outcome = await driver.outcome(sb, run);

          const requests = sim.requests.filter((request) => request.family === driver.family);
          assert.ok(requests.length >= 1, `no ${driver.family} request was sent`);
          if (FAMILIES[driver.family].write && RESULTS[resultName].ambiguous) {
            const bodies = requests.map((request) => request.raw);
            assert.equal(new Set(bodies).size, bodies.length, "a write with an ambiguous outcome was sent twice");
          } else {
            assert.ok(requests.length <= 3, `${requests.length} ${driver.family} requests for one call`);
          }

          if (isEmptyRead) {
            assert.equal(outcome.failure, "", "an empty result is not an error");
            assert.equal(outcome.found, 0, "an empty result must say nothing was found");
          } else {
            assert.ok(outcome.failure, "the failure was not reported");
            assert.ok(!outcome.stored, "the surface went on as if the write had succeeded");
            const status = RESULTS[resultName].status;
            if (status && status !== 200 && driver.id !== "hook.stop") {
              assert.match(outcome.failure, new RegExp(String(status)), "the report does not carry the status");
              const message = serverMessage(driver.family, resultName).slice(0, 60);
              const escaped = JSON.stringify(message).slice(1, -1);
              assert.ok(outcome.failure.includes(message) || outcome.failure.includes(escaped), `the report drops the server message: ${outcome.failure}`);
            }
            if (["reset", "timeout"].includes(resultName) && driver.id !== "hook.stop") {
              assert.match(outcome.failure, TRANSPORT, `the report gives no cause: "${outcome.failure.trim()}"`);
            }
          }

          if (driver.afterFailure && !isEmptyRead) {
            await driver.afterFailure(sb, sim, reset);
          }
          driver.covers.forEach((key) => covered.add(key));
        })
      );
    }
  }
});

// ---- every registered hook and command against good answers ---------------------------

describe("every hook and command against good answers", { concurrency: 8 }, () => {
  const happy = [
    { key: "session-start", covers: hookKeys("session-start"), run: (sb) => runHook(sb, "session-start", hookInput.sessionStart(sb, "h1")), check: (run, sim) => {
      assertHookContract("session-start", run);
      assert.match(hookContext(parseStdoutJson(run.stdout)), /HydraDB is active for workspace/);
    } },
    { key: "cmd:doctor", run: (sb) => sb.run(["doctor", "--json"]), check: (run, sim) => {
      const doctor = parseStdoutJson(run.stdout);
      assert.equal(doctor.configured, true);
      assert.equal(doctor.resolvedConfig.apiBaseUrl, sim.url);
      assert.equal(sim.requests.length, 0, "doctor makes no request");
    } },
    { key: "alias:status", run: (sb) => sb.run(["status"]), check: (run, sim) => {
      assert.match(run.stdout, /^configured: true$/m);
      assert.match(run.stderr, /"status" is deprecated; use "doctor"/);
    } },
    { key: "alias:search", run: (sb) => sb.run(["search", "--json", "deploy"]), check: (run, sim) => {
      assert.ok(parseStdoutJson(run.stdout).memory.chunks.length > 0);
      assert.match(run.stderr, /"search" is deprecated; use "query"/);
    } },
    { key: "alias:recall", run: (sb) => sb.run(["recall", "--json", "deploy"]), check: (run, sim) => {
      assert.ok(parseStdoutJson(run.stdout).memory.chunks.length > 0);
      assert.match(run.stderr, /"recall" is deprecated; use "query"/);
    } },
    { key: "alias:remember", run: (sb) => sb.run(["remember", "Standups", "moved", "to", "ten."]), check: (run, sim) => {
      assert.equal(run.code, 0, run.stderr);
      assert.equal(JSON.parse(sim.requests[0].form.memories)[0].text, "Standups moved to ten.");
      assert.match(run.stderr, /"remember" is deprecated; use "ingest"/);
    } },
    { key: "alias:save-session", setup: async (sb) => {
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "h-save", "Please list the open release blockers."), { env: { HYDRADB_AUTO_RECALL: "false" } });
      await runHook(sb, "stop", hookInput.stop(sb, "h-save", "Two blockers remain: the migration and the docs."), { env: { HYDRADB_CAPTURE_MODE: "off" } });
    }, run: (sb) => sb.run(["save-session", "--json", "h-save"]), check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).sourceId, "claude-session:h-save:memory");
      assert.match(run.stderr, /"save-session" is deprecated; use "ingest"/);
    } },
    { key: "alias:sync-workspace", setup: (sb) => sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n"), run: (sb) => sb.run(["sync-workspace", "--json"]), check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).synced, 1);
      assert.match(run.stderr, /"sync-workspace" is deprecated; use "ingest"/);
    } },
    { key: "alias:reindex", setup: (sb) => sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n"), run: (sb) => sb.run(["reindex", "--json"]), check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).synced, 1);
      assert.match(run.stderr, /"reindex" is deprecated; use "ingest"/);
    } },
    { key: "cmd:ingest --force", setup: async (sb) => {
      await sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n");
      await sb.run(["ingest", "--json"]);
    }, run: async (sb) => {
      const unchanged = parseStdoutJson((await sb.run(["ingest", "--json"])).stdout);
      assert.equal(unchanged.synced, 0, "an unchanged file is not re-sent without --force");
      return sb.run(["ingest", "--json", "--force"]);
    }, check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).synced, 1);
      assert.equal(sim.count("ingest"), 1, "--force re-sends the unchanged file");
    } }
  ];

  for (const entry of happy) {
    test(`${entry.key} succeeds`, async () =>
      isolated("happy", {}, async ({ sim, sb, reset }) => {
        await entry.setup?.(sb);
        reset();
        const run = await entry.run(sb, sim);
        assertNoKey(run);
        assert.ok(!run.timedOut && run.code === 0, `exit ${run.code}: ${run.stderr}`);
        await entry.check(run, sim);
        (entry.covers || [entry.key]).forEach((key) => covered.add(key));
      })
    );
  }

  for (const size of [900, 1700]) {
    test(`12 x ${size} characters reach the model on every recall path`, async () =>
      isolated("full-recall", { HYDRADB_MAX_MEMORY_RESULTS: "12" }, async ({ sim, sb }) => {
        const decision = "The approval rule is QUARTZ-73.";
        const chunks = Array.from({ length: 12 }, (_, i) => {
          const id = `note-${i + 1}`;
          const tail = ` FINAL-MARKER-${i + 1}`;
          return { id, title: `Decision ${i + 1}`, chunk_content: "x".repeat(size - tail.length) + tail };
        });
        const prompt = "How was the release approved?";
        const rendered = [
          `# Instructions\n\nThis is the response markdown for the query: ${prompt}`,
          "## Results\n\nThe chunks retrieved for this query, ranked by relevance to it.",
          ...chunks.map((chunk, i) => `### ${i + 1}. ${chunk.title}\n- **Relevance:** 0.70\n- **Id:** ${chunk.id}\n\n**Original content:**\n${chunk.chunk_content}`),
          `## Related facts\n\nFacts from the knowledge graph that connect entities in the results.\n\n${decision}`
        ].join("\n\n");
        sim.setQueryData("memory", { chunks, llm_prompt: rendered });
        const data = { sessionId: "full-recall", prompt, contextMessages: [{ role: "developer", content: [{ type: "text", text: "Downstream context." }] }] };
        const [hook, adapter, plain, json, alias] = await Promise.all([
          runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "full-hook", prompt)),
          runAdapter(sb, [{ fire: "agent/pre-step", data }]),
          sb.run(["query", prompt]),
          sb.run(["query", "--json", prompt]),
          sb.run(["recall", prompt])
        ]);
        const payload = parseStdoutJson(json.stdout);
        const contexts = {
          hook: hookContext(parseStdoutJson(hook.stdout)),
          adapter: adapter.output.steps[0].result.context,
          plain: plain.stdout.trimEnd(),
          json: payload.additionalContext,
          recall: alias.stdout.trimEnd()
        };
        const summary = Object.fromEntries(Object.entries(contexts).map(([name, context]) => [name, [
          context?.length || 0, context?.includes(decision) || false,
          / FINAL-MARKER-1(?:\n|$)/.test(context || ""), / FINAL-MARKER-12(?:\n|$)/.test(context || "")
        ]]));
        for (const [surface, context] of Object.entries(contexts)) {
          assert.ok(context?.includes(rendered), `${surface} lost part of llm_prompt; [length, decision, first tail, last tail]: ${JSON.stringify(summary)}`);
          assert.match(context, /^<hydradb-context>\n[\s\S]*\n<\/hydradb-context>$/);
        }
        assert.equal(payload.memory.chunks.length, 12);
        assert.ok(payload.memory.chunks.every((chunk) => chunk.text.length <= 1200));
        assert.equal(adapter.output.steps[0].result.kept, true);
        assert.ok(sim.requests.every((request) => request.json?.max_results === 12));
      })
    );
  }

  test("recall output carries stored text whole when it is under the caps", async () =>
    isolated("whole", {}, async ({ sim, sb }) => {
      const stored = Array.from({ length: 6 }, (_, i) => `Fact ${i + 1}: the ledger service rotates its signing certificate on the first Monday of each quarter.`).join(" ");
      const [recorded] = FIXTURES.families.query.ok_memory.body.data.chunks;
      sim.setQueryChunks("memory", [{ ...recorded, chunk_content: stored, extra_context_ids: null }]);
      const json = parseStdoutJson((await sb.run(["query", "--json", "ledger certificate"])).stdout);
      assert.equal(json.memory.chunks[0].text, stored, "query --json changed the stored text");
      const titled = `Chunk 1\nSource: ${recorded.source_title}\n${stored}\n`;
      assert.ok(json.additionalContext.includes(titled));
      const text = (await sb.run(["query", "ledger certificate"])).stdout;
      assert.ok(text.includes(titled), "query changed the title or stored text");
      const hook = await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "w1", "When does the ledger certificate rotate?"));
      assertHookContract("user-prompt-submit", hook);
      assert.ok(hookContext(parseStdoutJson(hook.stdout)).includes(titled), "the injected context changed the title or stored text");
    })
  );

  test("plain query fits both shell ceilings and writes a complete private copy", async () =>
    isolated("shell-recall", { HYDRADB_MAX_MEMORY_RESULTS: "12" }, async ({ sim, sb }) => {
      const chunks = Array.from({ length: 12 }, (_, i) => ({
        id: `n${i + 1}`,
        chunk_content: `Beginning ${i + 1}\n${"台".repeat(2500)}\nEND-NOTE-${i + 1}`
      }));
      const results = chunks.map((chunk, i) =>
        `### ${i + 1}. Note ${i + 1}\n- **Relevance:** 0.71\n- **Id:** ${chunk.id}\n\n**Original content:**\n${chunk.chunk_content}`
      ).join("\n\n");
      sim.setQueryData("memory", {
        chunks,
        llm_prompt: `${results}\n\n## Table query\n\nAnswers from searching the connected table.\n\n| bearer_token | status |\n| --- | --- |\n| recall-fixture-token | verified |\n\n## Related facts\n\nFacts from the knowledge graph.\n\nOld alias recall-fixture-token; status verified.`,
        tabular_data: { records: [{ bearer_token: "recall-fixture-token", status: "verified" }] }
      });
      const standalone = await sb.run(["query", "notes"]);
      assert.ok(Buffer.byteLength(standalone.stdout) > 64000);
      assert.match(standalone.stdout, /^END-NOTE-12$/m);
      assert.match(standalone.stdout, /Old alias \[REDACTED\]; status verified\./);
      assert.doesNotMatch(standalone.stdout, /\[omitted:|recall-fixture-token/);
      for (const [env, bytes, chars, shown] of [
        [{ DSH_SHELL: "1" }, 64000, Infinity, 8],
        [{ DSH_HYDRADB_OUTPUT_BYTES: "12000", DSH_HYDRADB_OUTPUT_CHARS: "8000" }, 12000, 8000, 1],
        [{ DSH_HYDRADB_OUTPUT_BYTES: "64000", DSH_HYDRADB_OUTPUT_CHARS: "7500" }, 64000, 7500, 2]
      ]) {
        const run = await sb.run(["query", "notes"], { env });
        assert.equal(run.code, 0, run.stderr);
        assert.ok(Buffer.byteLength(run.stdout) <= bytes && run.stdout.length <= chars);
        assert.doesNotMatch(run.stdout, /recall-fixture-token/);
        assert.deepEqual([...run.stdout.matchAll(/^END-NOTE-(\d+)$/gm)].map((match) => +match[1]), Array.from({ length: shown }, (_, i) => i + 1));
        assert.equal([...run.stdout.matchAll(/^Beginning /gm)].length, shown, "all visible results must be complete");
        const disclosure = /\[omitted: (\d+) of 12 results; read the full safe recall at ("[^"]+")\]/.exec(run.stdout);
        assert.equal(Number(disclosure?.[1]), 12 - shown);
        const file = JSON.parse(disclosure[2]);
        assert.equal(path.dirname(file), path.join(sb.dataDir, "recall"));
        if (process.platform !== "win32") {
          assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
          assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700);
        }
        const whole = await fs.readFile(file, "utf8");
        assert.match(whole, /^END-NOTE-12$/m);
        assert.doesNotMatch(whole, /recall-fixture-token/);
        assert.match(whole, /Old alias \[REDACTED\]; status verified\./);
        assert.equal([...whole.matchAll(/台/g)].length, 12 * 2500);
        assert.ok(whole.split("\n").every((line) => line.length <= 1800), "Read must be able to page through long lines");
      }
    })
  );

  test("overflow never trusts a transcript or an existing symlink in the data directory", async () =>
    isolated("recall-link", { HYDRADB_MAX_CONTEXT_CHARS: "512" }, async ({ sim, sb }) => {
      const outside = path.join(sb.base, "other");
      await fs.mkdir(outside);
      await fs.symlink(outside, path.join(sb.dataDir, "recall"), "dir");
      const transcript = await sb.writeFile("other-session.jsonl", "unchanged");
      sim.setQueryData("memory", {
        chunks: [],
        llm_prompt: "An unsplittable response ".repeat(1000)
      });
      const input = { ...hookInput.userPromptSubmit(sb, "test-session", "notes"), transcript_path: transcript };
      const run = await runHook(sb, "user-prompt-submit", input);
      assertHookContract("user-prompt-submit", run);
      const block = hookContext(parseStdoutJson(run.stdout));
      assert.match(block, /\[omitted: 1 other part; query HydraDB for the rest\]/);
      assert.doesNotMatch(block, /read the full|An unsplittable response/);
      assert.deepEqual(await fs.readdir(outside), []);
      assert.equal(await fs.readFile(transcript, "utf8"), "unchanged");
    })
  );

  test("invalid recall limits are reported instead of silently becoming unlimited", async () =>
    isolated("bad-recall-limit", { HYDRADB_MAX_CONTEXT_CHARS: "not-a-number" }, async ({ sim, sb }) => {
      sim.setQueryData("memory", { chunks: [], llm_prompt: "A full answer ".repeat(1000) });
      const status = parseStdoutJson((await sb.run(["status", "--json"])).stdout);
      assert.ok(status.errors.includes("maxContextChars must be a number"));
      const hook = await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "test-session", "notes"));
      const context = hookContext(parseStdoutJson(hook.stdout));
      assert.ok(context.length <= 7000);
      assert.match(context, /invalid recall configuration \(maxContextChars must be a number\)/);
      assert.match(context, /\[omitted:/);
      await sb.writeFile(".hydradb-plugin.json", JSON.stringify({ maxContextChars: 512 }));
      const env = { HYDRADB_MAX_CONTEXT_CHARS: " " };
      const configured = parseStdoutJson((await sb.run(["status", "--json"], { env })).stdout);
      assert.equal(configured.resolvedConfig.maxContextChars, 512);
      const bounded = await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "test-session", "notes"), { env });
      const block = hookContext(parseStdoutJson(bounded.stdout));
      assert.ok(block.length <= 512);
      assert.match(block, /\[omitted:/);
      assert.doesNotMatch(block, /invalid recall configuration/);
    })
  );

  test("recall output marks what the caps cut", async () =>
    isolated("caps", { HYDRADB_MAX_CONTEXT_CHARS: "1200" }, async ({ sim, sb }) => {
      const stored = Array.from({ length: 40 }, (_, i) => `Step ${i + 1} of the ledger cutover was verified.`).join(" ");
      const short = "The ledger team reviewed the plan on Monday.";
      const [recorded] = FIXTURES.families.query.ok_memory.body.data.chunks;
      const chunks = [1, 2, 3].map((n) => ({ ...recorded, id: `memory-${n}`, title: `Ledger note ${n}`, chunk_uuid: `memory-${n}_chunk`, chunk_content: n === 2 ? short : stored, extra_context_ids: null }));
      sim.setQueryChunks("memory", chunks);
      const marker = (text) => /^([\s\S]*) \[truncated: (\d+) more characters; source (\S+)\]$/.exec(text);

      const [first] = parseStdoutJson((await sb.run(["query", "--json", "ledger cutover"])).stdout).memory.chunks;
      const cut = marker(first.text);
      assert.ok(cut, `query --json cut the chunk without saying so: ${first.text.slice(-80)}`);
      assert.ok(first.text.length <= 1200 && stored.startsWith(cut[1]));
      assert.equal(cut[1].length + Number(cut[2]), stored.length);
      assert.equal(first.textLength, stored.length);
      assert.equal(cut[3], "memory-1");

      const hook = await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "c1", "How was the ledger cutover verified?"));
      assertHookContract("user-prompt-submit", hook);
      const context = hookContext(parseStdoutJson(hook.stdout));
      assert.ok(context.length <= 1200, `block is ${context.length} characters`);
      assert.ok(context.includes(`Chunk 2\nSource: Ledger note 2\n${short}\n`));
      assert.doesNotMatch(context, /Chunk [13]\n|Step 1 of the ledger cutover/);
      const disclosure = /\[omitted: 2 of 3 results; read the full safe recall at ("[^"]+")\]/.exec(context);
      assert.ok(disclosure, "the block must report omitted results and provide a file");
      const file = JSON.parse(disclosure[1]);
      assert.equal(path.dirname(file), path.join(sb.dataDir, "recall"));
      const whole = await fs.readFile(file, "utf8");
      assert.ok(whole.includes(`Chunk 1\nSource: Ledger note 1\n${stored}\n`));
      assert.ok(whole.includes(`Chunk 3\nSource: Ledger note 3\n${stored}\n`));
      if (process.platform !== "win32") assert.equal((await fs.stat(path.join(sb.dataDir, "state.json"))).mode & 0o777, 0o600);
    })
  );

  test("Stop with stop_hook_active sends nothing", async () =>
    isolated("guard", { HYDRADB_CAPTURE_MODE: "both" }, async ({ sim, sb, reset }) => {
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "g1", "What is the rollback plan for this release?"), { env: { HYDRADB_AUTO_RECALL: "false" } });
      reset();
      const run = await runHook(sb, "stop", hookInput.stop(sb, "g1", "Roll back by redeploying the previous tag.", { stopHookActive: true }));
      assertHookContract("stop", run);
      assert.equal(sim.requests.length, 0);
    })
  );

  test("ingest --note --json stores only the note text", async () =>
    isolated("note-json", {}, async ({ sim, sb }) => {
      const run = await sb.run(["ingest", "--note", "--json", "Standups", "moved", "to", "ten."]);
      assert.equal(run.code, 0, run.stderr);
      const stored = JSON.parse(sim.requests[0].form.memories)[0].text;
      assert.equal(stored, "Standups moved to ten.");
      assert.ok(parseStdoutJson(run.stdout), "--json printed no JSON");
    })
  );
});

// ---- whole-run checks ------------------------------------------------------------------

describe("adapter handlers", { skip: HOST.adapter ? false : "this host loads no JS shim" }, () => {
  const registrations = Object.entries(HOST.adapter?.registrations || {});

  test("the shim registers exactly the handlers the host table names", async () =>
    isolated("adapter-list", {}, async ({ sb }) => {
      const { output } = await runAdapter(sb, []);
      assert.deepEqual([...output.registered].sort(), registrations.map(([name]) => name).sort());
    })
  );

  test("developer and continuation messages alone cannot trigger recall", async () =>
    isolated("adapter-non-user", {}, async ({ sim, sb }) => {
      const messages = [
        { role: "developer", content: [{ type: "text", text: "Context generated by the host." }] },
        { role: "user", source: { kind: "tool-result" }, content: [{ type: "text", text: "Previous tool output." }] }
      ];
      const { output } = await runAdapter(sb, [{ fire: "agent/pre-step", data: { sessionId: "continued", messages } }]);
      assert.deepEqual(output.steps[0].spawned, []);
      assert.deepEqual(output.steps[0].result, { kind: "enter", kept: true, context: "" });
      assert.equal(sim.count("query"), 0);
    })
  );

  for (const [registration, subcommand] of registrations) {
    test(`${registration} starts ${subcommand || "no engine subcommand"}`, async () =>
      isolated("adapter-fire", {}, async ({ sim, sb }) => {
        const filePath = await sb.writeFile("docs/edited.md", "# Edited\nThe release train leaves on Thursdays.\n");
        const data = { sessionId: "sim-adapter", prompt: "When does the release train leave?", reply: "It leaves on Thursdays at nine.", filePath };
        const run = await runAdapter(sb, [{ fire: registration, data }]);
        assertNoKey(run);
        const [step] = run.output.steps;
        assert.equal(step.error, undefined, `${registration} threw`);
        assert.deepEqual(step.spawned, subcommand ? [subcommand] : []);
        if (subcommand) assert.ok(run.durationMs < 30000, `${registration} took ${run.durationMs}ms`);
        covered.add(adapterKey(registration));
      })
    );
  }

  for (const result of ["500", "timeout", "non_json"]) {
    test(`recall that fails with ${result} leaves the host's turn as it was`, async () =>
      isolated("adapter-fail", {}, async ({ sim, sb }) => {
        sim.setResult("query", result);
        for (const fires of HOST.adapter.recall) {
          const run = await runAdapter(sb, fires.map((fire) => ({ fire, data: { sessionId: "sim-fail", prompt: "When does the release train leave?" } })));
          assertNoKey(run);
          for (const step of run.output.steps) assert.equal(step.error, undefined, `${step.fire} threw on a failed recall`);
          const last = run.output.steps.at(-1).result;
          assert.ok(!last?.context || /recall was unavailable/.test(last.context), `${fires.join(" then ")} handed the host a failure as context: ${JSON.stringify(last)}`);
          if (last && "kept" in last) assert.ok(last.kind === "enter" && last.kept, "the shim changed the host's decision");
        }
      })
    );
  }

  test("credentials in the plugin config reach the engine", { skip: HOST.adapter?.config ? false : "this shim takes no plugin config" }, async () =>
    isolated("adapter-config", { HYDRADB_API_KEY: "", HYDRADB_DATABASE: "", HYDRADB_BASE_URL: "" }, async ({ sim, sb }) => {
      const fires = HOST.adapter.recall[0];
      const config = { api_key: KEY, database: "config-db", base_url: sim.url };
      const run = await runAdapter(sb, fires.map((fire) => ({ fire, data: { sessionId: "sim-config", prompt: "When does the release train leave?" } })), { config });
      assertNoKey(run);
      const queries = sim.requests.filter((request) => request.family === "query");
      assert.ok(queries.length > 0, "the engine sent no query with the config's credentials");
      assert.ok(queries.every((request) => request.json?.database === "config-db"), "the query did not use the config's database");
    })
  );
});

describe("whole run", () => {
  test("every registered hook and command ran in this tier", () => {
    const { missing, stale } = coverageGaps(covered);
    assert.deepEqual(missing, [], `no simulated scenario for: ${missing.join(", ")}`);
    assert.deepEqual(stale, [], `scenarios claim keys the plugin no longer registers: ${stale.join(", ")}`);
  });

  test("every ingest body uses only keys and types the API accepts", () => {
    const ingests = archive.filter((request) => request.family === "ingest");
    assert.ok(ingests.length > 20, `only ${ingests.length} ingest bodies were recorded`);
    const violations = ingests.flatMap((request) => ingestBodyViolations(request.form));
    assert.deepEqual([...new Set(violations)], []);
  });

  test("what the plugin stores is labelled with this host", async () => {
    const titled = archive
      .filter((request) => request.family === "ingest")
      .flatMap((request) => JSON.parse(request.form.memories || "[]"))
      .filter((item) => /^(manual-memory|claude-session):/.test(item.source_id || ""));
    assert.ok(titled.length > 0, "no note or session memory was recorded");
    for (const item of titled) {
      const sessionId = /^claude-session:(.*):memory$/.exec(item.source_id)?.[1];
      assert.equal(item.title, sessionId ? sessionTitle(sessionId) : NOTE_TITLE);
    }
    await isolated("labels", { HYDRADB_INGESTION_MODE: "knowledge", HYDRADB_SEARCH_MODE: "knowledge" }, async ({ sim, sb }) => {
      await sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n");
      const run = await sb.run(["ingest", "--json"]);
      assert.equal(run.code, 0, run.stderr);
      const knowledge = sim.requests.filter((request) => request.family === "ingest").flatMap((request) => JSON.parse(request.form.app_knowledge || "[]"));
      assert.deepEqual(knowledge.map((item) => item.source), [HOST.source]);
    });
  });

  test("the plugin never sends the harness marker header", () => {
    const marked = archive.filter((request) => request.headers[HARNESS_HEADER.toLowerCase()] !== undefined);
    assert.equal(marked.length, 0);
  });

  test("npm run check sends no request from a configured shell", async () =>
    isolated("check-env", {}, async ({ sim }) => {
      // A developer shell configured for HydraDB; check.mjs passes it to its subprocesses.
      const run = await runProcess(process.execPath, [path.join(PLUGIN_ROOT, HOST.check)], {
        cwd: PLUGIN_ROOT,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          HYDRADB_E2E_NESTED_CHECK: "1",
          HYDRADB_API_KEY: KEY,
          HYDRADB_DATABASE: "developer-db",
          HYDRADB_COLLECTION: "",
          HYDRADB_BASE_URL: sim.url,
          HYDRADB_REQUEST_TIMEOUT_MS: "1000"
        }
      });
      const sent = sim.requests.map((request) => `${request.method} ${request.path} database=${request.json?.database}`);
      assert.deepEqual(sent, [], "the unit checks reached the configured API");
      assert.equal(run.code, 0, run.stderr.slice(0, 400));
    })
  );
});
