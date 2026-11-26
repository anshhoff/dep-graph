/**
 * Compare the schema-only graph with the LLM-refined one against the hand-checked GitHub edges in
 * test/gold/github.json. Answers "what does the LLM pass actually change, and is it better?".
 *
 *   npm run eval
 *
 * Uses the committed LLM cache; never calls the API. The gold set is small (tens of edges), so read
 * the numbers as a sanity check, not a benchmark.
 */
import { edgeKey, loadGold, runGenerator, scoreAgainstGold, type Graph } from "../test/helpers.ts";

const gold = loadGold();
const runs: [string, Graph][] = [
  ["schema only", runGenerator("github_catalog.json", "schema")],
  ["schema + LLM", runGenerator("github_catalog.json", "cached")],
];

const rows = runs.map(([name, g]) => {
  const s = scoreAgainstGold(g, gold);
  const kinds: Record<string, number> = {};
  for (const e of g.edges) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
  return {
    mode: name,
    edges: g.edges.length,
    lookup: kinds.lookup ?? 0,
    create: kinds.create ?? 0,
    context: kinds.context ?? 0,
    "expected found": `${s.found}/${gold.expected.length}`,
    "forbidden present": `${s.wrong.length}/${gold.forbidden.length}`,
    "user inputs kept": `${gold.user_inputs.length - s.stolen.length}/${gold.user_inputs.length}`,
  };
});
console.table(rows);

for (const [name, g] of runs) {
  const s = scoreAgainstGold(g, gold);
  for (const e of s.missing) console.log(`${name}: missing   ${edgeKey(e)}  (${e.why})`);
  for (const e of s.wrong) console.log(`${name}: wrong     ${edgeKey(e)}  (${e.why})`);
}

const [a, b] = runs.map(([, g]) => new Set(g.edges.map(edgeKey)));
console.log(`\nLLM pass: kept ${[...a].filter((k) => b.has(k)).length} schema edges, removed ${[...a].filter((k) => !b.has(k)).length}, added ${[...b].filter((k) => !a.has(k)).length}.`);
