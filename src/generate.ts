/**
 * Tool dependency graph generator.
 *
 *   node --import tsx src/generate.ts path/to/catalog.json
 *
 * Reads a toolkit catalog and writes `dependency_graph.json` (plus `graph.html`, a viewer) in the
 * working directory. Nothing about a particular toolkit is hardcoded: every edge is derived from
 * the catalog it is handed.
 *
 * Pipeline
 *   1. catalog.ts  parse each tool: verb/role, resource noun phrase, inputs, flattened output schema
 *   2. match.ts    for each identifier a tool needs, rank the tools whose output schema carries that
 *                  identifier on the right entity (issue_number <- issues[].number)
 *   3. llm.ts      optionally let a model prune each short candidate pool (cached; safe to skip)
 *   4. here        select edges, keep the graph acyclic, write JSON + visualization
 *
 * LLM access: OpenAI SDK pointed at `$LITMUS_API_URL/proxy/openai/v1` with LITMUS_ASSESSMENT_TOKEN.
 * Without credentials the generator still produces a complete graph from steps 1-2.
 */
import { readFileSync, writeFileSync } from "fs";
import { analyzeCatalog, type Catalog, type RawTool } from "./lib/catalog.ts";
import { refineWithLLM } from "./lib/llm.ts";
import { DEFAULT_OPTIONS, inferNeeds, selectHeuristic, type Candidate, type Need } from "./lib/match.ts";
import { renderHtml } from "./lib/viz.ts";

interface Node {
  id: string;
  service: string;
  name: string;
  /** Required inputs no other tool can supply: ask the user for these. */
  user_inputs: string[];
}
interface Edge {
  from: string;
  to: string;
  label: string;
  /**
   * lookup   find an existing entity (list / search / get) and read the field
   * create   make a new entity and use the field it returns (create an issue, then comment on it)
   * context  an input nearly every tool needs (owner, repo, org): one canonical lookup per toolkit
   */
  kind: "lookup" | "create" | "context";
  /** Where in the producer's output the value comes from. */
  via: string;
  /** Optional inputs of a listing producer to narrow results by (e.g. head = branch name for pull requests). */
  filters?: string[];
  /** How strong the evidence is that the producer yields this value (see confidenceOf). */
  confidence: number;
  source: "schema" | "llm";
}
export interface Graph {
  toolkit: string;
  nodes: Node[];
  edges: Edge[];
}

// The catalog path is the last CLI argument (the runner appends it after the run command).
const CATALOG_PATH = process.argv.length > 2 ? process.argv[process.argv.length - 1] : undefined;
const OUT_PATH = "dependency_graph.json";
const VIZ_PATH = "graph.html";

function loadCatalog(): RawTool[] {
  if (!CATALOG_PATH) throw new Error("pass the toolkit catalog path as the last argument");
  const data = JSON.parse(readFileSync(CATALOG_PATH, "utf-8"));
  const list = Array.isArray(data) ? data : (data.tools ?? data.items ?? data.data ?? data.actions ?? []);
  if (!Array.isArray(list)) throw new Error("catalog must be a list of tools or { tools: [...] }");
  return list;
}

interface Pick {
  need: Need;
  candidate: Candidate;
  rank: number;
  source: Edge["source"];
}

/**
 * Evidence-based confidence, independent of the ranking score: the score orders producers for one
 * input, the confidence says how sure we are that this producer yields the value at all.
 */
const EVIDENCE_CONFIDENCE: Record<Candidate["evidence"], number> = { own: 0.9, nested: 0.75, named: 0.6, inferred: 0.45 };
function confidenceOf(c: Candidate, source: Edge["source"]): number {
  let conf = EVIDENCE_CONFIDENCE[c.evidence];
  if (c.evidence === "nested" && c.score < 0.3) conf -= 0.1;
  if (source === "llm") conf += 0.08; // an independent check agreed
  return Number(Math.min(0.98, conf).toFixed(2));
}

/** Verbs that bring a new entity into existence (unlike "add assignees", which attaches existing ones). */
const MAKES_NEW = new Set(["create", "new", "generate", "register", "fork", "upload", "insert", "post", "duplicate", "copy", "clone", "draft", "compose", "make"]);

/** An exact creator match (the created object's own id/number) needs less contextual support than a lookup. */
const CREATOR_MIN_SCORE = 0.15;

function choose(needs: Need[], verdicts: Map<string, string[]>, catalog: Catalog): { picks: Pick[]; spare: Map<Need, Candidate[]> } {
  const chosenFor = new Map<Need, { chosen: Candidate[]; source: Edge["source"]; verdict?: string[] }>();
  for (const need of needs) {
    const verdict = verdicts.get(need.signature);
    let chosen: Candidate[];
    let source: Edge["source"] = "schema";
    if (verdict) {
      source = "llm";
      const limit = !need.required ? 1 : need.hub ? 3 : DEFAULT_OPTIONS.maxReaders + DEFAULT_OPTIONS.maxCreators;
      chosen = verdict
        .map((slug) => need.candidates.find((c) => c.producer === slug))
        .filter((c): c is Candidate => !!c)
        .slice(0, limit);
      // The model may not veto an unambiguous schema match (exact entity + exact field on a lister).
      const top = need.candidates[0];
      if (!chosen.length && need.required && top && top.exact && top.kind === "list" && top.score >= 0.85) {
        chosen = [top];
        source = "schema";
      }
    } else {
      chosen = need.hub ? need.candidates.filter((c) => c.kind === "list" || c.kind === "get").slice(0, 3) : selectHeuristic(need);
    }
    chosenFor.set(need, { chosen, source, verdict });
  }

  // Context inputs: one canonical producer per label across the whole toolkit, so `repo` always comes
  // from the same repository lister instead of a different one per consumer.
  const votes = new Map<string, Map<string, number>>();
  for (const [need, { chosen }] of chosenFor) {
    if (!need.hub) continue;
    if (!votes.has(need.param)) votes.set(need.param, new Map());
    chosen.forEach((c, i) => votes.get(need.param)!.set(c.producer, (votes.get(need.param)!.get(c.producer) ?? 0) + (i === 0 ? 2 : 1)));
  }
  const canonical = new Map([...votes].map(([label, m]) => [label, [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0]]));

  const picks: Pick[] = [];
  const spare = new Map<Need, Candidate[]>();
  for (const [need, entry] of chosenFor) {
    let { chosen } = entry;
    if (need.hub && chosen.length) {
      const preferred = chosen.find((c) => c.producer === canonical.get(need.param));
      chosen = [preferred ?? chosen[0]];
    }
    chosen.forEach((candidate, rank) => picks.push({ need, candidate, rank, source: entry.source }));

    // Creating the entity is a legitimate precursor too ("create an issue, then comment on it").
    // The LLM pass is asked for discovery steps, so creators are re-added here from the schema match.
    if (need.required && !need.hub && !chosen.some((c) => c.kind === "create")) {
      const creator = need.candidates.find(
        (c) => c.kind === "create" && c.exact && c.score >= CREATOR_MIN_SCORE && MAKES_NEW.has(catalog.bySlug.get(c.producer)?.verb ?? ""),
      );
      if (creator) picks.push({ need, candidate: creator, rank: 5, source: entry.verdict?.includes(creator.producer) ? "llm" : "schema" });
    }

    const used = new Set(chosen.map((c) => c.producer));
    // Fallbacks if every chosen producer has to be dropped to keep the graph acyclic.
    if (chosen.length) {
      const pool = entry.verdict ? entry.chosen : need.candidates;
      spare.set(need, pool.filter((c) => !used.has(c.producer) && c.score >= DEFAULT_OPTIONS.minScore && (c.kind === "list" || c.kind === "get")));
    }
  }
  return { picks, spare };
}

/**
 * Keep the graph a DAG so that it reads as an execution order: strongest edges first, and an edge
 * that would close a loop (A feeds B, B feeds A) is dropped in favour of the next-best producer.
 */
function buildAcyclic(picks: Pick[], spare: Map<Need, Candidate[]>, catalog: Catalog): { edges: Edge[]; dropped: number } {
  const out = new Map<string, Set<string>>();
  const reaches = (from: string, target: string): boolean => {
    const stack = [from];
    const seen = new Set<string>([from]);
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === target) return true;
      for (const nxt of out.get(cur) ?? []) if (!seen.has(nxt)) (seen.add(nxt), stack.push(nxt));
    }
    return false;
  };
  const edges: Edge[] = [];
  const seenEdge = new Set<string>();
  const satisfied = new Map<Need, number>();
  let dropped = 0;
  const tryAdd = (p: Pick): boolean => {
    const { producer } = p.candidate;
    const { consumer, param } = p.need;
    const key = `${producer}>${consumer}>${param}`;
    if (seenEdge.has(key)) return true;
    if (!out.get(producer)?.has(consumer) && reaches(consumer, producer)) return false;
    seenEdge.add(key);
    if (!out.has(producer)) out.set(producer, new Set());
    out.get(producer)!.add(consumer);
    const kind: Edge["kind"] = p.need.hub ? "context" : p.candidate.kind === "create" ? "create" : "lookup";
    const tool = catalog.bySlug.get(producer);
    const filters = kind !== "create" && tool?.isLister ? tool.filterParams : [];
    edges.push({
      from: producer,
      to: consumer,
      label: param,
      kind,
      via: p.candidate.via,
      ...(filters.length ? { filters } : {}),
      confidence: confidenceOf(p.candidate, p.source),
      source: p.source,
    });
    satisfied.set(p.need, (satisfied.get(p.need) ?? 0) + 1);
    return true;
  };

  const ordered = [...picks].sort(
    (a, b) => a.rank - b.rank || b.candidate.score - a.candidate.score || a.need.consumer.localeCompare(b.need.consumer) || a.need.param.localeCompare(b.need.param),
  );
  for (const p of ordered) if (!tryAdd(p)) dropped++;
  for (const [need, alternatives] of spare) {
    if (satisfied.get(need)) continue;
    for (const candidate of alternatives) if (tryAdd({ need, candidate, rank: 9, source: "schema" })) break;
  }
  return { edges, dropped };
}

function assemble(catalog: Catalog, edges: Edge[], toolkit: string): Graph {
  const supplied = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!supplied.has(e.to)) supplied.set(e.to, new Set());
    supplied.get(e.to)!.add(e.label);
  }
  const nodes: Node[] = catalog.tools.map((t) => ({
    id: t.slug,
    service: t.service,
    name: t.name,
    user_inputs: [...t.requiredNames].filter((n) => !supplied.get(t.slug)?.has(n)),
  }));
  edges.sort((a, b) => a.to.localeCompare(b.to) || a.label.localeCompare(b.label) || b.confidence - a.confidence || a.from.localeCompare(b.from));
  return { toolkit, nodes, edges };
}

async function main() {
  const raw = loadCatalog();
  const catalog = analyzeCatalog(raw);
  const toolkit = String(raw.find((t) => t?.toolkit?.slug)?.toolkit?.slug ?? catalog.tools[0]?.slug.split("_")[0]?.toLowerCase() ?? "toolkit");
  const needs = inferNeeds(catalog);

  let verdicts = new Map<string, string[]>();
  // DEPGRAPH_SCHEMA_ONLY=1 skips the LLM pass entirely (cache included), for comparisons.
  if (process.env.DEPGRAPH_SCHEMA_ONLY) console.error("llm: skipped (DEPGRAPH_SCHEMA_ONLY)");
  else try {
    const refined = await refineWithLLM(needs, catalog);
    verdicts = refined.bySignature;
    const s = refined.stats;
    console.error(`llm: ${s.groups} parameter groups, ${s.cached} from cache, ${s.asked} asked, ${s.failed} failed${s.enabled ? "" : " (no live calls)"}`);
  } catch (e) {
    console.error(`llm refinement skipped: ${(e as Error).message}`);
  }

  const { picks, spare } = choose(needs, verdicts, catalog);
  const { edges, dropped } = buildAcyclic(picks, spare, catalog);
  const graph = assemble(catalog, edges, toolkit);

  writeFileSync(OUT_PATH, JSON.stringify(graph, null, 2), "utf-8");
  try {
    writeFileSync(VIZ_PATH, renderHtml(graph), "utf-8");
  } catch (e) {
    console.error(`visualization not written: ${(e as Error).message}`);
  }
  const connected = new Set(edges.flatMap((e) => [e.from, e.to])).size;
  console.error(
    `wrote ${graph.nodes.length} nodes, ${graph.edges.length} edges to ${OUT_PATH} ` +
      `(${connected} connected tools, ${dropped} cyclic edges dropped); viewer: ${VIZ_PATH}`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
