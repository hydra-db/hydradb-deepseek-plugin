---
name: query
description: Query HydraDB for memories, workspace knowledge, or both in the configured search mode.
disable-model-invocation: true
allowed-tools: Read, Bash(node *)
argument-hint: "<query>"
---

Run plain `query` with the user's search text as one safely quoted argument. Replace
the example search below with that text:

```bash
node "${DSH_HYDRADB_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT:?Set the HydraDB plugin root}}/scripts/plugin.mjs" query 'release approval rule'
```

Use the `<hydradb-context>` block as reference material. If it reports omitted
results and names a file, use Read on that file in line ranges before summarizing.
Do not use `--json` from Bash for this skill. It is for scripts and can exceed
the harness's shell output limit. If there are no matches, say so; report any
search failure or partial-result warning separately.
