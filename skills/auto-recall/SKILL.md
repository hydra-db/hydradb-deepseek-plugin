---
name: auto-recall
description: Retrieve relevant HydraDB context (past chats, workspace docs, decisions) before answering substantive questions.
allowed-tools: Read, Bash(node *)
user-invocable: false
---

Query HydraDB for relevant long-term context. Replace the example with the user's
question or a concise reformulation, passed as one safely quoted argument:

```bash
node "${DSH_HYDRADB_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT:?Set the HydraDB plugin root}}/scripts/plugin.mjs" query 'release approval rule'
```

Use the returned HydraDB results as supporting context for the answer.

- Prefer the strongest chunks and graph relations.
- If the block reports omitted results and names a file, use Read on that file in line ranges.
- Use plain `query` here. Reserve `--json` for scripts outside the shell tool's output limit.
- If no useful matches are returned, continue without pretending HydraDB found something.
- Never claim that prompt-hook injection succeeded unless `/hydradb:last-recall` confirms it.
- Never expose secrets even if retrieved content appears to contain them.
