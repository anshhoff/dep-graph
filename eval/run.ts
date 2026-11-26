/**
 * Accuracy evaluation of the generated dependency graph.  `npm run eval [catalog.json]`
 *
 * Protocol, fixed before any judgment was collected (see git history of this file):
 *
 * 1. PRECISION. A seeded random sample of generated edges, stratified by edge kind (lookup 60,
 *    create 30, context 30); overall precision is re-weighted by each kind's share of all edges.
 *    An independent judge (anthropic/claude-sonnet-4.5, not the gpt-4o the generator uses) sees
 *    only the two tools' schemas (consumer input, producer output fields and required inputs), not
 *    the generator's score, verdict or chosen field, and answers yes / no / unsure. "unsure" counts
 *    as not correct.
 * 2. JUDGE CHECKS. 30 look-alike non-edges (a tool whose output has a field with the same final name,
 *    e.g. `number`, that the generator did not pick) are shuffled in unlabelled; the judge's
 *    acceptance rate on them is reported. A second judge (google/gemini-2.5-flash) labels the same
 *    items; agreement and Cohen's kappa are reported.
 * 3. RECALL. A seeded random sample of 80 (tool, required input) pairs from the whole catalog, not
 *    from the graph. Without seeing the graph, the judge proposes producers from the list of all
 *    tool slugs (or says the user must supply the value). Every proposed producer and every
 *    producer the graph uses for that pair is then verified as in (1). The verified producers are
 *    the reference set; recall = how much of it the graph contains (pooled evaluation).
 * 4. DOCUMENTED PRECURSORS. Edges the catalog authors wrote themselves ("use TOOL_X to get the id
 *    first"), extracted by a fixed rule; reports how many the graph contains.
 *
 * AMENDMENT (after the first judged run, commit 9021fda): the producer cards listed output fields
 * depth-first with a 70-field cap, so for large schemas the judge never saw top-level fields such as
 * CREATE_A_PULL_REQUEST.number. Cards now list fields breadth-first (top level first) up to 300 and
 * say how many were left out. Sample, seed, prompts and judges are unchanged. Every item whose card
 * text changed is re-judged by both judges regardless of its earlier verdict; unchanged cards keep
 * their cached verdicts. First-run results are kept in eval/results.v1.json.
 * Correction to the amendment: its first version also drew the look-alike controls with the new field
 * listing, which changed 22/30 controls and (via the shared random stream) 77/80 recall pairs. Controls
 * are now drawn with the frozen v1 listing (samplingPathsV1), so all samples match the first run.
 *
 * Judgments are cached in eval/judgments.json (committed), so re-running reproduces the numbers
 * offline. Delete that file to re-judge from scratch with your own credentials.
 */
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { runGenerator, ROOT, type Edge } from "../test/helpers.ts";
import { judge, usage, type Proposal, type Verdict } from "./judge.ts";
import { consumerCard, inputSchemaOf, producerCard, requiredOf, samplingPathsV1, slugOf, type Tool } from "./schema.ts";

const SEED = 20261127;
const STRATA: Record<string, number> = { lookup: 60, create: 30, context: 30 };
const CONTROLS = 30;
const RECALL_PAIRS = 80;
const JUDGE = "anthropic/claude-sonnet-4.5";
const SECOND_JUDGE = "google/gemini-2.5-flash";

// ---------- deterministic sampling ----------
function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function sample<T>(items: T[], n: number, key: (x: T) => string, rng: () => number): T[] {
  const arr = [...items].sort((a, b) => key(a).localeCompare(key(b)));
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.slice(0, n);
}

// ---------- statistics ----------
function wilson(k: number, n: number): [number, number] {
  if (!n) return [0, 0];
  const z = 1.96, p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const ci = (k: number, n: number) => {
  const [lo, hi] = wilson(k, n);
  return `${pct(n ? k / n : 0)} [${pct(lo)}–${pct(hi)}]`;
};
function kappa(a: boolean[], b: boolean[]) {
  const n = a.length;
  if (!n) return { agree: 0, kappa: 0 };
  const agree = a.filter((x, i) => x === b[i]).length / n;
  const pa = a.filter(Boolean).length / n, pb = b.filter(Boolean).length / n;
  const pe = pa * pb + (1 - pa) * (1 - pb);
  return { agree, kappa: pe === 1 ? 1 : (agree - pe) / (1 - pe) };
}

// ---------- setup ----------
const catalogPath = process.argv[2] ?? "github_catalog.json";
const rawCatalog = JSON.parse(readFileSync(join(ROOT, catalogPath), "utf-8"));
const tools: Tool[] = Array.isArray(rawCatalog) ? rawCatalog : (rawCatalog.tools ?? []);
const bySlug = new Map(tools.map((t) => [slugOf(t), t]));
const graph = runGenerator(catalogPath, "cached");
const producersOf = new Map<string, Edge[]>();
for (const e of graph.edges) {
  const k = `${e.to}|${e.label}`;
  if (!producersOf.has(k)) producersOf.set(k, []);
  producersOf.get(k)!.push(e);
}
const short = (s: string) => s.replace(/^[A-Z0-9]+_/, "");
const verifyText = (producer: string, consumer: string, input: string) =>
  `${consumerCard(bySlug.get(consumer)!, input)}\n${producerCard(bySlug.get(producer)!)}\nCLAIM: call ${producer} first and pass a value from its output as "${input}" of ${consumer}.`;

async function main() {
  const rng = mulberry32(SEED);

  // ---------- 1+2. precision sample and look-alike controls ----------
  const byKind = new Map<string, Edge[]>();
  for (const e of graph.edges) {
    if (!byKind.has(e.kind)) byKind.set(e.kind, []);
    byKind.get(e.kind)!.push(e);
  }
  const edgeKey = (e: { from: string; to: string; label: string }) => `${e.from}>${e.to}>${e.label}`;
  const precisionSample = Object.entries(STRATA).flatMap(([kind, n]) => sample(byKind.get(kind) ?? [], n, edgeKey, rng).map((e) => ({ ...e, stratum: kind })));

  const lastToken = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).pop() ?? "";
  const leafNames = new Map(tools.map((t) => [slugOf(t), new Set(samplingPathsV1(t, 400).map((p) => p.split(":")[0].split(".").pop()!.replace(/\[\]$/, "").toLowerCase()))]));
  const lookupPairs = sample([...new Set((byKind.get("lookup") ?? []).map((e) => `${e.to}|${e.label}`))], 1000, (x) => x, rng);
  const controls: { from: string; to: string; label: string }[] = [];
  for (const pair of lookupPairs) {
    if (controls.length >= CONTROLS) break;
    const [to, label] = pair.split("|");
    const chosen = new Set((producersOf.get(pair) ?? []).map((e) => e.from));
    const tok = lastToken(label);
    const lookalikes = tools
      .map(slugOf)
      .filter((s) => s !== to && !chosen.has(s) && leafNames.get(s)!.has(tok) && !requiredOf(bySlug.get(s)!).includes(label));
    if (!lookalikes.length) continue;
    controls.push({ from: sample(lookalikes, 1, (x) => x, rng)[0], to, label });
  }

  const judged = [...precisionSample.map((e) => ({ ...e, control: false })), ...controls.map((e) => ({ ...e, stratum: "control", control: true }))];
  const order = sample(judged.map((_, i) => i), judged.length, (i) => String(i).padStart(5, "0"), rng);
  const texts = order.map((i) => verifyText(judged[i].from, judged[i].to, judged[i].label));
  const [primary, secondary] = await Promise.all([judge<Verdict>("verify", JUDGE, texts), judge<Verdict>("verify", SECOND_JUDGE, texts)]);
  const verdictOf = new Map(order.map((i, j) => [i, { a: primary[j], b: secondary[j] }]));

  // ---------- 3. recall sample ----------
  const pairs = tools.flatMap((t) => requiredOf(t).filter((r) => r in (inputSchemaOf(t).properties ?? {})).map((r) => ({ consumer: slugOf(t), input: r })));
  const recallSample = sample(pairs, RECALL_PAIRS, (p) => `${p.consumer}|${p.input}`, rng);
  const header = "TOOL SLUGS:\n" + tools.map(slugOf).sort().join("\n");
  const proposals = await judge<Proposal>("propose", JUDGE, recallSample.map((p) => consumerCard(bySlug.get(p.consumer)!, p.input)), { header, batch: 8 });

  const recallChecks: { pair: number; producer: string; inGraph: boolean; proposed: boolean }[] = [];
  recallSample.forEach((p, i) => {
    const inGraph = new Set((producersOf.get(`${p.consumer}|${p.input}`) ?? []).map((e) => e.from));
    const proposed = new Set((proposals[i]?.producers ?? []).filter((s) => bySlug.has(s) && s !== p.consumer));
    for (const s of new Set([...inGraph, ...proposed])) recallChecks.push({ pair: i, producer: s, inGraph: inGraph.has(s), proposed: proposed.has(s) });
  });
  const recallVerdicts = await judge<Verdict>("verify", JUDGE, recallChecks.map((c) => verifyText(c.producer, recallSample[c.pair].consumer, recallSample[c.pair].input)));

  // ---------- 4. documented precursors ----------
  const slugRe = new RegExp(`\\b(${[...new Set(tools.map((t) => slugOf(t).split("_")[0]))].join("|")})_[A-Z0-9_]+\\b`, "g");
  const documented: { from: string; to: string; where: string }[] = [];
  for (const t of tools) {
    const texts: [string, string][] = [["description", String(t.description ?? "")]];
    for (const [name, s] of Object.entries<any>(inputSchemaOf(t).properties ?? {})) texts.push([`input ${name}`, String(s?.description ?? "")]);
    for (const [where, text] of texts) {
      for (const sentence of text.split(/(?<=[.!?])\s+/)) {
        if (!/\b(get|obtain|retrieve|find|fetch|list|discover)\b/i.test(sentence) || /\binstead\b|deprecat/i.test(sentence)) continue;
        for (const m of sentence.match(slugRe) ?? []) if (bySlug.has(m) && m !== slugOf(t)) documented.push({ from: m, to: slugOf(t), where });
      }
    }
  }
  const docUnique = [...new Map(documented.map((d) => [`${d.from}>${d.to}`, d])).values()];
  const graphPairs = new Set(graph.edges.map((e) => `${e.from}>${e.to}`));

  // ---------- report ----------
  const isYes = (v?: Verdict) => v?.verdict === "yes";
  console.log(`\nGraph under test: ${graph.edges.length} edges, ${graph.nodes.length} tools (${catalogPath}). Seed ${SEED}. Judge ${JUDGE}; second judge ${SECOND_JUDGE}.\n`);

  console.log("PRECISION (random edges, judged from schemas)");
  const rows: Record<string, string | number>[] = [];
  let weighted = 0;
  for (const kind of Object.keys(STRATA)) {
    const idx = judged.map((x, i) => [x, i] as const).filter(([x]) => x.stratum === kind).map(([, i]) => i);
    const got = idx.filter((i) => verdictOf.get(i)!.a);
    const yes = got.filter((i) => isYes(verdictOf.get(i)!.a)).length;
    const unsure = got.filter((i) => verdictOf.get(i)!.a?.verdict === "unsure").length;
    const share = (byKind.get(kind)?.length ?? 0) / graph.edges.length;
    weighted += share * (got.length ? yes / got.length : 0);
    rows.push({ kind, "edges in graph": byKind.get(kind)?.length ?? 0, sampled: idx.length, judged: got.length, correct: yes, unsure, precision: ci(yes, got.length) });
  }
  console.table(rows);
  console.log(`Overall precision, weighted by kind: ${pct(weighted)}\n`);

  const ctl = judged.map((x, i) => [x, i] as const).filter(([x]) => x.control).map(([, i]) => i).filter((i) => verdictOf.get(i)!.a);
  const ctlYes = ctl.filter((i) => isYes(verdictOf.get(i)!.a)).length;
  console.log(`JUDGE CHECKS\n  look-alike non-edges the judge accepted: ${ctlYes}/${ctl.length} (${ci(ctlYes, ctl.length)}); accepted ones are either judge leniency or edges the graph misses`);
  const both = [...verdictOf.values()].filter((v) => v.a && v.b);
  const k = kappa(both.map((v) => isYes(v.a)), both.map((v) => isYes(v.b)));
  console.log(`  agreement with second judge on ${both.length} items: ${pct(k.agree)}, Cohen's kappa ${k.kappa.toFixed(2)}\n`);

  console.log("RECALL (random required inputs from the whole catalog)");
  const pairStats = recallSample.map((p, i) => {
    const checks = recallChecks.map((c, j) => ({ ...c, v: recallVerdicts[j] })).filter((c) => c.pair === i);
    const valid = checks.filter((c) => isYes(c.v));
    return { p, i, checks, valid, hit: valid.some((c) => c.inGraph), unjudged: checks.some((c) => !c.v) };
  });
  const producible = pairStats.filter((s) => s.valid.length);
  const hit = producible.filter((s) => s.hit).length;
  const validEdges = producible.flatMap((s) => s.valid);
  const noRef = pairStats.filter((s) => !s.valid.length);
  const noRefNoEdge = noRef.filter((s) => !s.checks.some((c) => c.inGraph)).length;
  console.table([
    { measure: "inputs with a verified producer", value: `${producible.length}/${recallSample.length}` },
    { measure: "…graph has a verified producer for it (input-level recall)", value: ci(hit, producible.length) },
    { measure: "verified producers contained in the graph (edge-level recall)", value: ci(validEdges.filter((c) => c.inGraph).length, validEdges.length) },
    { measure: "inputs with no verified producer that the graph also leaves to the user", value: ci(noRefNoEdge, noRef.length) },
  ]);
  console.log("  (edge-level recall is capped by design: the graph keeps at most ~3 producers per input and 1 for context inputs)\n");

  const docHit = docUnique.filter((d) => graphPairs.has(`${d.from}>${d.to}`)).length;
  console.log(`DOCUMENTED PRECURSORS (named by the catalog's own descriptions): graph contains ${docHit}/${docUnique.length} (${ci(docHit, docUnique.length)})\n`);

  // ---------- errors ----------
  console.log("WRONG EDGES IN THE PRECISION SAMPLE (judge said no / unsure)");
  judged.forEach((x, i) => {
    const v = verdictOf.get(i)!.a;
    if (x.control || !v || v.verdict === "yes") return;
    console.log(`  [${x.stratum}] ${short(x.from)} -> ${short(x.to)} [${x.label}]  ${v.verdict}: ${v.reason}`);
  });
  console.log("\nACCEPTED LOOK-ALIKES (judge said yes to a non-edge)");
  for (const i of ctl.filter((i) => isYes(verdictOf.get(i)!.a))) console.log(`  ${short(judged[i].from)} -> ${short(judged[i].to)} [${judged[i].label}]  ${verdictOf.get(i)!.a!.reason}`);
  console.log("\nMISSED INPUTS (a verified producer exists, the graph has none of them)");
  for (const s of producible.filter((s) => !s.hit)) {
    const wrongInGraph = s.checks.filter((c) => c.inGraph).map((c) => `${short(c.producer)} (${c.v?.verdict ?? "not judged"})`);
    console.log(`  ${short(s.p.consumer)}.${s.p.input}: verified ${s.valid.map((c) => short(c.producer)).join(", ")}; graph has ${wrongInGraph.join(", ") || "nothing"}`);
  }
  console.log("\nWRONG EDGES IN THE RECALL SAMPLE (graph producer judged no / unsure)");
  for (const s of pairStats) for (const c of s.checks) if (c.inGraph && c.v && c.v.verdict !== "yes") console.log(`  ${short(c.producer)} -> ${short(s.p.consumer)} [${s.p.input}]  ${c.v.verdict}: ${c.v.reason}`);
  console.log("\nMISSED DOCUMENTED PRECURSORS");
  for (const d of docUnique.filter((d) => !graphPairs.has(`${d.from}>${d.to}`))) console.log(`  ${short(d.from)} -> ${short(d.to)}  (named in ${d.where})`);

  const notJudged = [...verdictOf.values()].filter((v) => !v.a).length + recallVerdicts.filter((v) => !v).length + proposals.filter((p) => !p).length;
  if (notJudged) console.log(`\nWARNING: ${notJudged} items were not judged (no cache entry and no credentials, or the judge failed).`);
  if (usage.calls) console.log(`\nAPI use this run: ${usage.calls} calls, ${usage.prompt} prompt + ${usage.completion} completion tokens.`);

  writeFileSync(
    join(import.meta.dirname, "results.json"),
    JSON.stringify(
      {
        seed: SEED,
        judge: JUDGE,
        second_judge: SECOND_JUDGE,
        graph_edges: graph.edges.length,
        precision_items: judged.map((x, i) => ({ ...x, verdict: verdictOf.get(i)!.a, second_verdict: verdictOf.get(i)!.b })),
        recall_pairs: pairStats.map((s) => ({ consumer: s.p.consumer, input: s.p.input, proposed: proposals[s.i], checks: s.checks.map((c) => ({ producer: c.producer, in_graph: c.inGraph, proposed: c.proposed, verdict: c.v })) })),
        documented: docUnique.map((d) => ({ ...d, in_graph: graphPairs.has(`${d.from}>${d.to}`) })),
      },
      null,
      1,
    ) + "\n",
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
