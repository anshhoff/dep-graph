/**
 * Correctness tests for the generator (not just output shape):
 *   - GitHub: hand-checked edges must appear, known-wrong look-alikes must not, user inputs stay with the user
 *   - invariants that must hold for any catalog (real slugs, labels are consumer inputs, acyclic, ...)
 *   - a small synthetic non-GitHub catalog, to show the generator reads its input rather than hardcoding
 * Run with `npm test`. Uses the committed LLM cache and never calls the API.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, it, before } from "node:test";
import { ROOT, edgeKey, loadGold, runGenerator, scoreAgainstGold, type Graph } from "./helpers.ts";

const catalog: any[] = JSON.parse(readFileSync(join(ROOT, "github_catalog.json"), "utf-8"));
const bySlug = new Map(catalog.map((t) => [t.slug, t]));

function checkInvariants(graph: Graph, tools: Map<string, any>) {
  const ids = new Set(graph.nodes.map((n) => n.id));
  assert.equal(ids.size, tools.size, "one node per catalog tool");
  for (const id of ids) assert.ok(tools.has(id), `node ${id} is a catalog slug`);

  const out = new Map<string, string[]>();
  for (const e of graph.edges) {
    assert.ok(ids.has(e.from) && ids.has(e.to), `edge endpoints exist: ${edgeKey(e)}`);
    assert.notEqual(e.from, e.to, `no self-loop: ${edgeKey(e)}`);
    const consumer = tools.get(e.to);
    const inputs = consumer.inputParameters?.properties ?? consumer.function?.parameters?.properties ?? {};
    assert.ok(e.label in inputs, `label is an input of the consumer: ${edgeKey(e)}`);
    assert.ok(["lookup", "create", "context"].includes(e.kind), `edge kind: ${edgeKey(e)}`);
    assert.ok(e.confidence > 0 && e.confidence <= 1, `confidence in (0,1]: ${edgeKey(e)}`);
    const tags: string[] = tools.get(e.from).tags ?? [];
    assert.ok(!tags.includes("destructiveHint") || /^\w+_(CREATE|ADD|UPDATE|SET)/.test(e.from), `producer is not destructive: ${edgeKey(e)}`);
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from)!.push(e.to);
  }

  // Acyclic: every node can be ordered before the tools it feeds.
  const state = new Map<string, number>();
  const visit = (n: string): void => {
    if (state.get(n) === 2) return;
    assert.notEqual(state.get(n), 1, `cycle through ${n}`);
    state.set(n, 1);
    for (const m of out.get(n) ?? []) visit(m);
    state.set(n, 2);
  };
  for (const id of ids) visit(id);
}

describe("GitHub catalog", () => {
  let graph: Graph;
  before(() => {
    graph = runGenerator("github_catalog.json");
  });

  it("satisfies graph invariants", () => checkInvariants(graph, bySlug));

  it("contains every hand-checked dependency", () => {
    const { missing } = scoreAgainstGold(graph, loadGold());
    assert.deepEqual(missing.map(edgeKey), []);
  });

  it("contains none of the known-wrong look-alike edges", () => {
    const { wrong } = scoreAgainstGold(graph, loadGold());
    assert.deepEqual(wrong.map((e) => `${edgeKey(e)}: ${e.why}`), []);
  });

  it("leaves free inputs (text, new names, queries) to the user", () => {
    const { stolen } = scoreAgainstGold(graph, loadGold());
    assert.deepEqual(stolen.map((u) => `${u.tool}.${u.input}`), []);
  });

  it("models the brief's branch example: list PRs narrowed by head, then merge", () => {
    const e = graph.edges.find((x) => edgeKey(x) === "GITHUB_LIST_PULL_REQUESTS -> GITHUB_MERGE_A_PULL_REQUEST [pull_number]");
    assert.ok(e, "edge exists");
    assert.ok(e.filters?.includes("head"), "lister can be narrowed by head branch");
    assert.equal(e.via, "pull_requests[].number");
  });

  it("marks creating the entity as its own kind of precursor", () => {
    const e = graph.edges.find((x) => edgeKey(x) === "GITHUB_CREATE_AN_ISSUE -> GITHUB_CREATE_AN_ISSUE_COMMENT [issue_number]");
    assert.equal(e?.kind, "create");
  });

  it("gives context inputs one canonical producer", () => {
    const repoProducers = new Set(graph.edges.filter((e) => e.label === "repo" && e.kind === "context").map((e) => e.from));
    assert.ok(repoProducers.size <= 3, `repo comes from ${repoProducers.size} producers`);
  });
});

describe("Non-GitHub catalog (synthetic Linear-style fixture)", () => {
  const fixture = "test/fixtures/linear_catalog.json";
  const raw = JSON.parse(readFileSync(join(ROOT, fixture), "utf-8"));
  const tools = new Map<string, any>(raw.tools.map((t: any) => [t.slug ?? t.function?.name, t]));

  it("satisfies graph invariants and finds the obvious dependencies", () => {
    const graph = runGenerator(fixture, "schema");
    checkInvariants(graph, tools);
    const keys = new Set(graph.edges.map(edgeKey));
    for (const k of [
      "LINEAR_LIST_LINEAR_ISSUES -> LINEAR_CREATE_LINEAR_COMMENT [issueId]",
      "LINEAR_CREATE_LINEAR_ISSUE -> LINEAR_CREATE_LINEAR_COMMENT [issueId]",
      "LINEAR_LIST_LINEAR_TEAMS -> LINEAR_CREATE_LINEAR_ISSUE [teamId]",
      "LINEAR_LIST_LINEAR_STATES -> LINEAR_CREATE_LINEAR_ISSUE [stateId]",
      "LINEAR_LIST_LINEAR_ISSUES -> LINEAR_GET_LINEAR_ISSUE [issue_id]",
      "LINEAR_LIST_ATTACHMENTS -> LINEAR_DOWNLOAD_ATTACHMENT [attachment_id]",
    ]) {
      assert.ok(keys.has(k), `missing ${k}`);
    }
    const comment = graph.nodes.find((n) => n.id === "LINEAR_CREATE_LINEAR_COMMENT");
    assert.deepEqual(comment?.user_inputs, ["body"]);
  });

  it("changes its output when the catalog changes", () => {
    const without = { tools: raw.tools.filter((t: any) => t.slug !== "LINEAR_LIST_LINEAR_TEAMS") };
    const path = join(mkdtempSync(join(tmpdir(), "depgraph-cat-")), "catalog.json");
    writeFileSync(path, JSON.stringify(without));
    const graph = runGenerator(path, "schema");
    assert.ok(!graph.nodes.some((n) => n.id === "LINEAR_LIST_LINEAR_TEAMS"));
    assert.ok(!graph.edges.some((e) => e.from === "LINEAR_LIST_LINEAR_TEAMS"));
    const cycles = graph.nodes.find((n) => n.id === "LINEAR_GET_CYCLES_BY_TEAM_ID");
    assert.ok(cycles?.user_inputs.includes("team_id"), "with no team lister, team_id must come from the user");
  });
});
