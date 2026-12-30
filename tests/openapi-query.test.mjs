import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHydraContextBlock } from "../scripts/lib/context-format.mjs";
import { createHydraWrapper } from "../scripts/lib/hydra/index.mjs";
import { HydraClient, normalizeRetrievalResponse } from "../scripts/lib/hydra-client.mjs";

test("query preserves envelope warnings", async () => {
  const wrapper = createHydraWrapper({ sdkClient: { query: async () =>
    ({ success: true, data: { chunks: [] }, meta: { warnings: [{ code: "partial", collections: ["c"] }] } })
  } });
  const result = await wrapper.context.query({ query: "q" });
  assert.deepEqual(result.warnings, [{ code: "partial", collections: ["c"] }]);
});

test("retrieval exposes additive structured fields", () => {
  const result = normalizeRetrievalResponse({
    chunks: [{ text: "x", chunk_metadata: { page: 2 } }],
    tabular_data: [{ rows: [[1]] }], temporal_facts: [{ observed_at: "2025-01-01" }],
    graph_context: { query_paths: [{ triplets: [{ source: { name: "a", database: "db", collection: "c", source_id: "s", read_status: "ready" }, relation: { canonical_predicate: "is" }, target: { name: "b" } }] }] },
    warnings: [{ code: "partial", collections: ["c"] }]
  });
  assert.deepEqual(result.chunks[0].chunkMetadata, { page: 2 });
  assert.deepEqual(result.tabularData, [{ rows: [[1]] }]);
  assert.equal(result.temporalFacts[0].observed_at, "2025-01-01");
  assert.deepEqual(result.warnings[0].collections, ["c"]);
  assert.equal(result.graphContext.queryPathsDetailed[0].triplets[0].source.database, "db");
});

test("HydraClient preserves metadata keys and redacts sensitive properties", async () => {
  const metadata = {
    customerID: "first", customer_id: "second", nestedMap: {
      customerID: 1, customer_id: 2, token_count: 120, tokenizer: "cl100k_base", password: "short", token: 123,
      secret: { nested: "hidden" }, api_key: "abc", "API key": "def",
      authorization: "bearer", cookie: ["session"], private_key: "key",
      safeText: "password=verylongpassword"
    }, list: [{ accessToken: "secret value", validKey: "visible" }]
  };
  for (const field of ["chunkMetadata", "chunk_metadata"]) {
    const client = new HydraClient({ sdkClient: { query: async () => ({
      success: true, data: { chunks: [{ chunkContent: "hello", [field]: metadata }] }
    }) } });
    const result = await client.recallKnowledge("q");
    const actual = result.chunks[0].chunkMetadata;
    assert.equal(actual.customerID, "first");
    assert.equal(actual.customer_id, "second");
    assert.equal(actual.nestedMap.customerID, 1);
    assert.equal(actual.nestedMap.customer_id, 2);
    assert.equal(actual.nestedMap.token_count, 120);
    assert.equal(actual.nestedMap.tokenizer, "cl100k_base");
    for (const key of ["password", "token", "secret", "api_key", "API key", "authorization", "cookie", "private_key"]) {
      assert.equal(actual.nestedMap[key], "[REDACTED]");
    }
    assert.equal(actual.nestedMap.safeText, "[REDACTED:generic-secret]");
    assert.deepEqual(actual.list, [{ accessToken: "[REDACTED]", validKey: "visible" }]);
  }
});

test("vendored SDK recall retains and redacts wire metadata", async () => {
  const client = new HydraClient({ apiKey: "test-key", tenantId: "test-db", fetch: async () =>
    new Response(JSON.stringify({ success: true, data: { chunks: [{
      chunk_content: "hello", chunk_metadata: { customerID: "one", customer_id: "two", password: "short" }
    }] } }), { status: 200, headers: { "content-type": "application/json" } })
  });
  const result = await client.recallKnowledge("q");
  assert.deepEqual(result.chunks[0].chunkMetadata, {
    customerID: "one", customer_id: "two", password: "[REDACTED]"
  });
});

test("real SDK preserves table record keys", async () => {
  const client = new HydraClient({ apiKey: "test-key", tenantId: "db", fetch: async () =>
    new Response(JSON.stringify({ success: true, data: { chunks: [],
      tabular_data: { records: [{ customerID: 1, customer_id: 2, nestedMap: { fieldID: 3, field_id: 4 } }] }
    } }), { status: 200, headers: { "content-type": "application/json" } })
  });
  const result = await client.recallKnowledge("a");
  assert.deepEqual(result.tabularData.records[0], { customerID: 1, customer_id: 2, nestedMap: { fieldID: 3, field_id: 4 } });
});

test("agent context includes bounded table and warnings from real recall", async () => {
  async function recall(data, warnings) {
    const client = new HydraClient({ apiKey: "test-key", tenantId: "db", fetch: async () =>
      new Response(JSON.stringify({ success: true, data, meta: { warnings } }), { status: 200, headers: { "content-type": "application/json" } }) });
    return client.recallKnowledge("q");
  }
  const table = { records: [{ customerID: "A", customer_id: "B" }] };
  for (const data of [{ chunks: [], tabular_data: table }, { chunks: [{ chunk_content: "prose" }], tabular_data: table, llm_prompt: "server prompt" }]) {
    const result = await recall(data, [{ code: "PARTIAL", message: "incomplete", collections: ["db"] }]);
    const context = buildHydraContextBlock({ query: "q", knowledge: result, maxContextChars: 3000 });
    assert.match(context, /customerID/); assert.match(context, /customer_id/);
    assert.match(context, /PARTIAL/); assert.match(context, /incomplete/);
    if (data.chunks.length) assert.match(context, /prose|server prompt/);
  }
  const warningOnly = await recall({ chunks: [] }, [{ code: "PARTIAL", message: "incomplete" }]);
  assert.match(buildHydraContextBlock({ query: "q", knowledge: warningOnly, maxContextChars: 3000 }), /PARTIAL/);
  const huge = await recall({ chunks: [], tabular_data: { records: Array.from({length: 100}, (_, i) => ({ value: "x".repeat(300), i })) } }, []);
  const context = buildHydraContextBlock({ query: "q", knowledge: huge, maxContextChars: 1200 });
  assert.ok(context.length <= 1200); assert.match(context, /omitted/i);
});

test("recall keeps SDK error handling and timeout cancellation", async () => {
  let calls = 0;
  const failing = new HydraClient({ apiKey: "test", tenantId: "db", fetch: async () => {
    calls += 1;
    return new Response(JSON.stringify({ message: "denied" }), { status: 403, headers: { "content-type": "application/json" } });
  } });
  await assert.rejects(failing.recallKnowledge("q"), /403/);
  assert.equal(calls, 1);
  let aborted = false;
  const slow = new HydraClient({ apiKey: "test", tenantId: "db", requestTimeoutMs: 5, fetch: async (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => {
      aborted = true; reject(new DOMException("aborted", "AbortError"));
    }, { once: true }))
  });
  await assert.rejects(slow.recallKnowledge("q"), /timed out|aborted|timeout/i);
  assert.equal(aborted, true);
});

test("table records and agent context redact segmented credentials without erasing metadata", async () => {
  const record = {
    admin_password: "p@ss", signing_secret: "signing", aws_secret_access_key: "aws-key",
    secret_key: "secret-key-value", webhook_secret: "webhook-value",
    "x-api-key": "header-api-value", personal_access_token: "personal-token-value",
    dbPrivateKey: { value: "private-value" }, authorization_header: "auth-value", session_cookie: "cookie-value",
    token_count: 120, tokenizer: "cl100k_base", cookie_policy_enabled: true
  };
  const client = new HydraClient({ apiKey: "test", tenantId: "db", fetch: async () =>
    new Response(JSON.stringify({ success: true, data: { chunks: [], tabular_data: { records: [record] } } }),
      { status: 200, headers: { "content-type": "application/json" } })
  });
  const result = await client.recallKnowledge("q");
  const actual = result.tabularData.records[0];
  for (const key of ["admin_password", "signing_secret", "aws_secret_access_key", "secret_key", "webhook_secret", "x-api-key", "personal_access_token", "dbPrivateKey", "authorization_header", "session_cookie"]) {
    assert.equal(actual[key], "[REDACTED]", key);
  }
  assert.equal(actual.token_count, 120);
  assert.equal(actual.tokenizer, "cl100k_base");
  assert.equal(actual.cookie_policy_enabled, true);
  const text = buildHydraContextBlock({ query: "q", knowledge: result, maxContextChars: 3000 });
  for (const secret of ["p@ss", "signing\"", "aws-key", "secret-key-value", "webhook-value", "header-api-value", "personal-token-value", "private-value", "auth-value", "cookie-value"]) assert.ok(!text.includes(secret), secret);
  assert.match(text, /"token_count":120/);
  assert.match(text, /"tokenizer":"cl100k_base"/);
  assert.match(text, /"cookie_policy_enabled":true/);
});

test("compact legacy credential names are redacted in records and agent context", async () => {
  const record = { accesstoken: "compact-token-value", clientsecret: "compact-secret-value",
    dbpassword: "compact-db-value", AUTHPASSWORD: "compact-auth-value", DBPASSWORD: "compact-upper-db-value",
    token_count: 120, tokenizer: "cl100k_base", tokencount: 121, cookie_policy_enabled: true };
  const client = new HydraClient({ apiKey: "test", tenantId: "db", fetch: async () =>
    new Response(JSON.stringify({ success: true, data: { chunks: [], tabular_data: { records: [record] } } }),
      { status: 200, headers: { "content-type": "application/json" } }) });
  const result = await client.recallKnowledge("q");
  const actual = result.tabularData.records[0];
  for (const key of ["accesstoken", "clientsecret", "dbpassword", "AUTHPASSWORD", "DBPASSWORD"]) {
    assert.equal(actual[key], "[REDACTED]", key);
  }
  assert.equal(actual.token_count, 120);
  assert.equal(actual.tokenizer, "cl100k_base");
  assert.equal(actual.tokencount, 121);
  assert.equal(actual.cookie_policy_enabled, true);
  const context = buildHydraContextBlock({ query: "q", knowledge: result, maxContextChars: 3000 });
  for (const key of ["accesstoken", "clientsecret", "dbpassword", "AUTHPASSWORD", "DBPASSWORD"]) {
    assert.ok(!context.includes(record[key]), key);
    assert.ok(context.includes(`"${key}":"[REDACTED]"`), key);
  }
  assert.match(context, /"token_count":120/);
  assert.match(context, /"tokenizer":"cl100k_base"/);
  assert.match(context, /"tokencount":121/);
  assert.match(context, /"cookie_policy_enabled":true/);
});

const FACTS = "## Related facts\n\nFacts from the knowledge graph that connect entities in the results.\n\nThe approval decision was NICKEL-82.";
const SOURCES = "## Sources\n\nThe documents the results above came from, each listed once.\n\n";
const renderedResult = (n, text, id = `note-${n}`) =>
  `### ${n}. Decision ${n}\n- **Relevance:** 0.72 · **Type:** memory\n- **Id:** ${id}\n\n**Original content:**\n${text}`;

function serverAnswer(bodies, extra = FACTS) {
  return {
    chunks: bodies.map((text, i) => ({ id: `note-${i + 1}`, chunk_content: text })),
    llm_prompt: [
      "## Results\n\nThe chunks retrieved for this query, ranked by relevance to it.",
      ...bodies.map((text, i) => renderedResult(i + 1, text)),
      extra
    ].join("\n\n")
  };
}

const modelBlock = (data, options) =>
  buildHydraContextBlock({ query: "q", memory: normalizeRetrievalResponse(data), ...options });

test("server Markdown redacts credential columns and unlabelled table values without hiding safe facts", () => {
  const table = "| name | db\\_pwd (TEXT) | metadata | renamed |\n| --- | --- | --- | --- |\n| Ledger | fixture-password | verified | unrelated-alias-fixture |";
  const otherTable = "| api\\_key |\n| --- |\n| one-column-secret |";
  const data = {
    chunks: [],
    llm_prompt: `## Table query\n\n${table}\n\n${otherTable}\n\n${FACTS}`,
    tabular_data: { records: [{ name: "Ledger", db_pwd: null, bearer_token: "unrelated-alias-fixture" }] }
  };
  const block = modelBlock(data);
  assert.match(block, /\| Ledger \| \[REDACTED\] \| verified \| \[REDACTED\] \|/);
  assert.match(block, /\| api\\_key \|\n\| --- \|\n\| \[REDACTED\] \|/);
  assert.doesNotMatch(block, /fixture-password|unrelated-alias-fixture|one-column-secret/);
  assert.ok(block.includes(FACTS));
  const malformed = modelBlock({ ...data, llm_prompt: `## Table query\n\nalias: unrelated-alias-fixture\nstatus: verified\n\n${FACTS}` });
  assert.ok(malformed.includes(`alias: [REDACTED]\nstatus: verified\n\n${FACTS}`));
});

test("credential values from structured table records are also masked in related facts", () => {
  const facts = `${FACTS}\nThe old alias was recall-fixture-token; the ledger stayed verified.`;
  const tableData = { records: [{ status: "verified", bearer_token: "recall-fixture-token", access_key: 123 }] };
  for (const table of [
    "| status | alias |\n| --- | --- |\n| verified | recall-fixture-token |",
    "alias: recall-fixture-token\nstatus: verified"
  ]) {
    const block = modelBlock({
      chunks: [],
      llm_prompt: `## Table query\n\n${table}\n\nLegacy code: 123\n\n${facts} The report has 123 entries.`,
      tabular_data: tableData
    });
    assert.doesNotMatch(block, /recall-fixture-token/);
    assert.match(block, /Legacy code: \[REDACTED\]/);
    assert.ok(block.includes(FACTS));
    assert.match(block, /The old alias was \[REDACTED\]; the ledger stayed verified\. The report has 123 entries\./);
  }
});

test("credential cells and bold credential values are removed from both formatted and fallback results", () => {
  const note = [
    "- **Status:** active · **Password:** camel-fixture · **Owner:** Release team",
    "- **API key**: lark-fixture",
    "- __DB\\_PWD__ = kite-fixture",
    "- **Cookie:** raven-fixture",
    "",
    "| **Authorization** (TEXT) | Status |",
    "| --- | --- |",
    "| finch-fixture | verified |",
    "",
    "A safe fact follows."
  ].join("\n");
  const { chunks, llm_prompt } = serverAnswer([note]);
  for (const data of [{ chunks, llm_prompt }, { chunks }]) {
    const normalized = normalizeRetrievalResponse(data);
    const block = buildHydraContextBlock({ query: "q", memory: normalized });
    for (const text of [block, normalized.chunks[0].text]) {
      assert.doesNotMatch(text, /(?:camel|lark|kite|raven|finch)-fixture/);
      assert.match(text, /\*\*Status:\*\* active · \[REDACTED:credential-field\] · \*\*Owner:\*\* Release team/);
      assert.match(text, /\| \[REDACTED\] \| verified \|/);
      assert.ok(text.includes("A safe fact follows."));
    }
  }
  const graphOnly = modelBlock({ chunks: [], query_paths: ["**Authorization:** fallback-fixture · **Owner:** Release team"] });
  assert.match(graphOnly, /\[REDACTED:credential-field\] · \*\*Owner:\*\* Release team/);
  assert.doesNotMatch(graphOnly, /fallback-fixture/);
});

test("private-key blocks can contain Markdown headings without exposing their contents", () => {
  const pem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "synthetic-key-fragment",
    "## Sources\n\nThe documents the results above came from, each listed once.",
    "synthetic-key-tail",
    "-----END RSA PRIVATE KEY-----",
    "The safe sentence after the key."
  ].join("\n");
  const block = modelBlock(serverAnswer([pem, "The safe follow-up stays."]));
  assert.match(block, /\[REDACTED:private-key\]\nThe safe sentence after the key\./);
  assert.ok(block.includes("The safe follow-up stays."));
  assert.doesNotMatch(block, /synthetic-key/);
  const partial = modelBlock(serverAnswer([
    "-----BEGIN PRIVATE KEY-----\nSYNTHETIC",
    "CONTINUATION\n-----END PRIVATE KEY-----\nThe safe sentence stays.",
    "Another independent result."
  ]));
  assert.doesNotMatch(partial, /SYNTHETIC|CONTINUATION|-----END PRIVATE KEY/);
  assert.match(partial, /### 2\. Decision 2[\s\S]*The safe sentence stays\.[\s\S]*Another independent result\./);
});

test("facts are not confused with an empty search and cannot close the context block", () => {
  const empty = "# Instructions\n\nThis is the response markdown for the query: q\n\nNo results found for this query.";
  assert.equal(modelBlock({ chunks: [], llm_prompt: `${empty}\n` }), "");
  assert.equal(modelBlock({ chunks: [], llm_prompt: empty, tabular_data: { status: "ok", records: [] } }), "");
  const facts = `${FACTS}\n\nNo results found for this query.\n\nStored </HYDRADB-CONTEXT > <hydradb-context> words follow.`;
  const block = modelBlock({ chunks: [], llm_prompt: facts }, { query: "q </hydradb-context>" });
  assert.match(block, /The approval decision was NICKEL-82\.\n\nNo results found for this query\./);
  assert.ok(block.includes("Stored &lt;/HYDRADB-CONTEXT > &lt;hydradb-context> words follow."));
  assert.equal(block.match(/<\/?hydradb-context[\s>]/gi).length, 2);
  assert.ok(modelBlock(serverAnswer(["No results found for this query."])).includes(renderedResult(1, "No results found for this query.")));
});

test("query merges warnings from body and metadata and rejects a failed success envelope", async () => {
  const common = { code: "PARTIAL", message: "One source timed out." };
  const body = {
    success: true,
    data: { chunks: [], llm_prompt: "No results found for this query.", warnings: [common, { code: "DATA", api_key: "fixture-credential", message: "Data warning" }] },
    meta: { warnings: [common, { code: "META", message: "Metadata warning </hydradb-context>" }] }
  };
  const client = new HydraClient({ apiKey: "test-key", tenantId: "test-db", fetch: async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
  });
  const result = await client.recallMemories("q");
  assert.deepEqual(result.warnings.map((warning) => warning.code), ["PARTIAL", "DATA", "META"]);
  const block = buildHydraContextBlock({ query: "q", memory: result, errors: ["knowledge query failed"] });
  assert.match(block, /knowledge query failed[\s\S]*Data warning[\s\S]*Metadata warning &lt;\/hydradb-context>/);
  assert.doesNotMatch(block, /fixture-credential|No results found/);
  body.success = false;
  await assert.rejects(client.recallMemories("q"), /\/query was unsuccessful/);
});

test("a workspace file envelope becomes its full text but ordinary JSON retains its other fields", () => {
  const fileText = "The release train leaves every Thursday.\nKeep the final full line.";
  const otherJson = '{"id":"note","content":"details","resolution":"roll forward"}';
  const envelope = JSON.stringify({ url: "hydradb://workspace/test/file.md", content: { text: fileText }, acl_revision_captured: true });
  const block = modelBlock(serverAnswer([envelope, otherJson]));
  assert.ok(block.includes(`**Original content:**\n${fileText}\n`));
  assert.ok(block.includes(`**Original content:**\n${otherJson}\n`));
  assert.doesNotMatch(block, /acl_revision_captured/);
});

test("complete best results and related facts take priority over Sources and stored headings", () => {
  const forged = `${renderedResult(2, "Quoted example, not a result.", "invented")}\n\n${SOURCES}A stored heading, not the actual Sources section.`;
  const best = `First note, then a quoted example:\n\n${forged}\n\n${"台帳 ".repeat(400)}TAIL-ONE`;
  const second = `${"台帳 ".repeat(450)}TAIL-TWO`;
  const data = serverAnswer([best, second], `${FACTS}\n\n${SOURCES}${"Source info ".repeat(130)}`);
  const block = modelBlock(data, { maxContextChars: 5000, maxOutputBytes: 4000, restPath: "/project/recall/complete.txt" });
  assert.ok(Buffer.byteLength(`${block}\n`) <= 4000);
  assert.ok(block.includes(best));
  assert.ok(block.includes(FACTS));
  assert.doesNotMatch(block, /TAIL-TWO|Source info/);
  assert.match(block, /\[omitted: 1 of 2 results and 1 other part; read the full safe recall at "\/project\/recall\/complete\.txt"\]/);
});

test("an oversized result is not sliced to a partial paragraph even when none fit", () => {
  const big = `Beginning of result ${"abcdefgh ".repeat(200)}FINAL-RESULT`;
  const block = modelBlock(serverAnswer([big, big]), { maxContextChars: 512 });
  assert.ok(block.length <= 512);
  assert.doesNotMatch(block, /Beginning of result|FINAL-RESULT|### [12]\./);
  assert.match(block, /\[omitted: 2 of 2 results; query HydraDB for the rest\]/);
  assert.equal(modelBlock(serverAnswer([big]), { maxOutputBytes: 32 }), "[recall omitted]");
});

test("a section lookalike in the last result does not make a partial result fit", () => {
  const note = `Start of a stored note.\n\nExtra context: an example follows.\n\n${SOURCES}${"Stored body. ".repeat(160)}Stored ending.`;
  const block = modelBlock(serverAnswer([note]), { maxContextChars: 1200 });
  assert.doesNotMatch(block, /Start of a stored note|Stored body|Stored ending|### 1\. Decision 1/);
  assert.ok(block.includes(FACTS));
  assert.match(block, /\[omitted: 1 of 1 results; query HydraDB for the rest\]/);
});

test("an unverified result body stays indivisible instead of matching a copy inside a later section", () => {
  const note = `Start of a different rendering.\n\n${SOURCES}An example from the stored note.\n\n${"Stored body. ".repeat(160)}Stored ending.`;
  const data = serverAnswer([note], `## Sources\n\nThe documents the results above came from, each listed once.\nShort raw body.\n\n${FACTS}`);
  data.chunks[0].chunk_content = "Short raw body.";
  const block = modelBlock(data, { maxContextChars: 1200 });
  assert.doesNotMatch(block, /Start of a different rendering|Stored body|Stored ending|Short raw body|NICKEL-82/);
  assert.match(block, /\[omitted: 1 of 1 results; query HydraDB for the rest\]/);
});

test("a verified body boundary survives normalized line endings and redaction", () => {
  const note = `**Password:** recall-fixture-secret\n\n${"Stored body. ".repeat(160)}Stored ending.`;
  const data = serverAnswer([note]);
  data.llm_prompt = data.llm_prompt.replace("**Original content:**\n", "**Original content:**  \n\n").replaceAll("\n", "\r\n");
  const block = modelBlock(data, { maxContextChars: 1200 });
  assert.ok(block.includes(FACTS));
  assert.doesNotMatch(block, /Stored body|recall-fixture-secret/);
  assert.match(block, /\[omitted: 1 of 1 results; query HydraDB for the rest\]/);
});
