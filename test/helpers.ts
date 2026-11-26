/** Run the generator exactly as the grader does (catalog path as the last argument) in a scratch dir. */
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

export const ROOT = resolve(import.meta.dirname, "..");

export interface Edge {
  from: string;
  to: string;
  label: string;
  kind: string;
  via: string;
  filters?: string[];
  confidence: number;
  source: string;
}
export interface Graph {
  nodes: { id: string; service: string; user_inputs: string[] }[];
  edges: Edge[];
}

/**
 * mode "cached": use committed LLM verdicts, never call the API (deterministic, offline).
 * mode "schema": skip the LLM pass entirely.
 */
export function runGenerator(catalogPath: string, mode: "cached" | "schema" = "cached"): Graph {
  const cwd = mkdtempSync(join(tmpdir(), "depgraph-"));
  const env: NodeJS.ProcessEnv = { ...process.env, DEPGRAPH_NO_LLM: "1" };
  delete env.LITMUS_API_URL;
  delete env.LITMUS_ASSESSMENT_TOKEN;
  if (mode === "schema") env.DEPGRAPH_SCHEMA_ONLY = "1";
  const res = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(ROOT, "src/generate.ts"), resolve(ROOT, catalogPath)], {
    cwd,
    env,
    encoding: "utf-8",
  });
  if (res.status !== 0) throw new Error(`generator failed (${res.status}):\n${res.stderr}`);
  return JSON.parse(readFileSync(join(cwd, "dependency_graph.json"), "utf-8"));
}

export const edgeKey = (e: { from: string; to: string; label: string }) => `${e.from} -> ${e.to} [${e.label}]`;

export interface Gold {
  expected: { from: string; to: string; label: string; why: string }[];
  forbidden: { from: string; to: string; label: string; why: string }[];
  user_inputs: { tool: string; input: string; why: string }[];
}
export const loadGold = (): Gold => JSON.parse(readFileSync(join(ROOT, "test/gold/github.json"), "utf-8"));

export function scoreAgainstGold(graph: Graph, gold: Gold) {
  const keys = new Set(graph.edges.map(edgeKey));
  const missing = gold.expected.filter((e) => !keys.has(edgeKey(e)));
  const wrong = gold.forbidden.filter((e) => keys.has(edgeKey(e)));
  const userInputs = new Map(graph.nodes.map((n) => [n.id, new Set(n.user_inputs)]));
  const stolen = gold.user_inputs.filter((u) => !userInputs.get(u.tool)?.has(u.input));
  return { missing, wrong, stolen, found: gold.expected.length - missing.length };
}
