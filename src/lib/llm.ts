/**
 * Optional LLM refinement. The schema matcher proposes a short, ranked pool of producers for each
 * parameter; the model only has to judge that pool ("which of these really give you an
 * `issue_number` for this tool?"). It can never introduce a tool that is not in the catalog.
 *
 * Verdicts are cached on disk by content hash, so a re-run on the same catalog is instant,
 * deterministic and free. Without credentials (or on any failure) the heuristic selection is used.
 */
import { createHash } from "crypto";
import { existsSync, readFileSync, writeFileSync } from "fs";
import type { Catalog } from "./catalog.ts";
import type { Need } from "./match.ts";

export interface Verdicts {
  /** need signature -> producer slugs judged valid, best first. */
  bySignature: Map<string, string[]>;
  stats: { groups: number; cached: number; asked: number; failed: number; enabled: boolean };
}

const CACHE_PATH = new URL("../../llm_cache.json", import.meta.url);
const MODEL = process.env.DEPGRAPH_MODEL ?? "openai/gpt-4o";
const BATCH = 10;
const CONCURRENCY = 8;
const REQUEST_TIMEOUT_MS = 60_000;
const TOTAL_BUDGET_MS = Number(process.env.DEPGRAPH_LLM_BUDGET_MS ?? 240_000);

const SYSTEM = `You curate a tool dependency graph for an agent platform.
A CONSUMER tool needs an input parameter. Each CANDIDATE is another tool from the same toolkit whose output contains a field that could supply that value.
For every item decide which candidates an agent could sensibly call first to obtain that exact value for the consumer.

Keep a candidate only if:
- its output really is the identifier the parameter means (same kind of entity, not a sibling: a check run id is not a workflow run id, an issue comment id is not a review comment id);
- it can be called before the consumer (it does not itself need the value);
- it is a natural discovery step: listing/searching the entity is best, fetching a parent object that embeds it is acceptable, creating the entity is acceptable only when using a freshly created one makes sense.
Reject candidates that return the value only incidentally (deeply embedded in an unrelated object) when a direct lister exists.
If the parameter is free input the user must provide (a new name, text, a choice), keep nothing.
Prefer precision: usually 1-3 candidates, best first.

Reply with JSON only: {"results":[{"item":<number>,"keep":[<candidate numbers>]}]} with one entry per item.`;

interface Group {
  signature: string;
  key: string;
  prompt: string;
  pool: string[];
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

function loadCache(): Record<string, string[]> {
  try {
    return existsSync(CACHE_PATH) ? JSON.parse(readFileSync(CACHE_PATH, "utf-8")) : {};
  } catch {
    return {};
  }
}

function buildGroups(needs: Need[], catalog: Catalog): Group[] {
  const bySig = new Map<string, Need[]>();
  for (const n of needs) {
    if (!bySig.has(n.signature)) bySig.set(n.signature, []);
    bySig.get(n.signature)!.push(n);
  }
  const groups: Group[] = [];
  for (const [signature, members] of bySig) {
    const first = members[0];
    const consumer = catalog.bySlug.get(first.consumer)!;
    const param = consumer.params.find((p) => p.name === first.param)!;
    const lines = [
      `PARAMETER: ${first.param} (${param.type}${first.required ? ", required" : ", optional"}) — ${clip(param.description, 220)}`,
      `CONSUMER: ${consumer.slug} — ${clip(consumer.description, 200)}`,
    ];
    if (members.length > 1) {
      lines.push(`ALSO NEEDED BY: ${members.slice(1, 5).map((m) => m.consumer).join(", ")}${members.length > 5 ? ` (+${members.length - 5} more)` : ""}`);
    }
    lines.push("CANDIDATES:");
    first.candidates.forEach((c, i) => {
      const p = catalog.bySlug.get(c.producer)!;
      const req = [...p.requiredNames].join(", ") || "none";
      lines.push(`  ${i + 1}. ${c.producer} [${c.kind}; needs: ${req}; yields: ${c.via}] ${clip(p.description, 140)}`);
    });
    const prompt = lines.join("\n");
    groups.push({
      signature,
      prompt,
      pool: first.candidates.map((c) => c.producer),
      key: createHash("sha1").update(MODEL + "\n" + prompt).digest("hex"),
    });
  }
  return groups;
}

function loadDotEnv() {
  for (const f of [".env", ".env.local"]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf-8").split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*"?([^"#]*)"?\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
    }
  }
}

function credentials(): { baseURL: string; apiKey: string } | null {
  loadDotEnv();
  const url = process.env.LITMUS_API_URL;
  const key = process.env.LITMUS_ASSESSMENT_TOKEN;
  if (url && key) {
    // Accept either the bare host or the full OpenAI-compatible base URL shown on the assessment page.
    const trimmed = url.replace(/\/+$/, "");
    const baseURL = /\/v1$/.test(trimmed) ? trimmed : /\/proxy\/openai$/.test(trimmed) ? `${trimmed}/v1` : `${trimmed}/proxy/openai/v1`;
    return { baseURL, apiKey: key };
  }
  if (process.env.OPENAI_BASE_URL && process.env.OPENAI_API_KEY) {
    return { baseURL: process.env.OPENAI_BASE_URL, apiKey: process.env.OPENAI_API_KEY };
  }
  return null;
}

export async function refineWithLLM(needs: Need[], catalog: Catalog): Promise<Verdicts> {
  const groups = buildGroups(needs, catalog);
  const cache = loadCache();
  const bySignature = new Map<string, string[]>();
  const stats = { groups: groups.length, cached: 0, asked: 0, failed: 0, enabled: false };

  const todo: Group[] = [];
  for (const g of groups) {
    if (cache[g.key]) {
      bySignature.set(g.signature, cache[g.key].filter((s) => g.pool.includes(s)));
      stats.cached++;
    } else todo.push(g);
  }

  const creds = process.env.DEPGRAPH_NO_LLM ? null : credentials();
  if (!creds || !todo.length) return { bySignature, stats };
  stats.enabled = true;

  let client: any;
  try {
    const { default: OpenAI } = await import("openai");
    client = new OpenAI({ ...creds, timeout: REQUEST_TIMEOUT_MS, maxRetries: 1 });
  } catch (e) {
    console.error(`[llm] OpenAI SDK unavailable, using schema matcher only: ${(e as Error).message}`);
    return { bySignature, stats };
  }

  const batches: Group[][] = [];
  for (let i = 0; i < todo.length; i += BATCH) batches.push(todo.slice(i, i + BATCH));
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  let next = 0;
  let consecutiveFailures = 0;
  let dirty = 0;

  const worker = async () => {
    while (next < batches.length && Date.now() < deadline && consecutiveFailures < 6) {
      const batch = batches[next++];
      const user = batch.map((g, i) => `### ITEM ${i + 1}\n${g.prompt}`).join("\n\n");
      try {
        const res = await client.chat.completions.create({
          model: MODEL,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: SYSTEM },
            { role: "user", content: user },
          ],
        });
        const text: string = res.choices?.[0]?.message?.content ?? "";
        const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
        const results: any[] = Array.isArray(parsed.results) ? parsed.results : [];
        for (const r of results) {
          const g = batch[Number(r.item) - 1];
          if (!g || !Array.isArray(r.keep)) continue;
          const keep = [...new Set(r.keep.map((k: any) => g.pool[Number(k) - 1]).filter(Boolean))] as string[];
          bySignature.set(g.signature, keep);
          cache[g.key] = keep;
          stats.asked++;
          dirty++;
        }
        consecutiveFailures = 0;
      } catch (e) {
        stats.failed += batch.length;
        consecutiveFailures++;
        console.error(`[llm] batch failed (${(e as Error).message?.slice(0, 160)}); falling back to schema matcher for it`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));

  if (dirty) {
    try {
      const sorted = Object.fromEntries(Object.entries(cache).sort(([a], [b]) => a.localeCompare(b)));
      writeFileSync(CACHE_PATH, JSON.stringify(sorted), "utf-8");
    } catch (e) {
      console.error(`[llm] could not write cache: ${(e as Error).message}`);
    }
  }
  return { bySignature, stats };
}
