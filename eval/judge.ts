/**
 * LLM judges with an on-disk cache (eval/judgments.json, committed). With the cache present the
 * evaluation runs offline and gives identical numbers; delete it (or a model's entries) to re-judge.
 */
import { createHash } from "crypto";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

const CACHE = join(import.meta.dirname, "judgments.json");

export const VERIFY_SYSTEM = `You audit a tool-dependency graph for an AI agent platform. Each item proposes: call PRODUCER first, then take a value from its output and pass it as the named input of CONSUMER. Judge each claim strictly on the schemas shown.
Answer "yes" only if both hold:
1. PRODUCER's output contains a field that is a valid value for that input: the same kind of entity and the same kind of identifier (an issue number for issue_number; not a review-comment id where an issue-comment id is needed; not a display name where a login is needed).
2. PRODUCER can be called without already knowing that value (its own required inputs do not include it or an equivalent identifier).
It does not matter whether this is the most convenient route; any valid route counts. Creating a new entity and using the identifier it returns counts as valid.
Answer "no" if either condition fails. Answer "unsure" only if the schemas genuinely do not let you decide.
Reply with JSON only: {"results":[{"item":<n>,"verdict":"yes"|"no"|"unsure","reason":"<one short sentence>"}]}`;

export const PROPOSE_SYSTEM = `You see a toolkit only as the list of its tool slugs below. For each item, a CONSUMER tool needs an input value.
List the tools from the list that an agent could call first to obtain that value directly from their output, most useful first, at most 5.
If the value is something the user has to supply (free text, a name for something new, a secret, a choice among options), return an empty list and user_provided: true.
Use only slugs that appear in the list.
Reply with JSON only: {"results":[{"item":<n>,"producers":["SLUG", ...],"user_provided":true|false}]}`;

export interface Verdict {
  verdict: "yes" | "no" | "unsure";
  reason: string;
}
export interface Proposal {
  producers: string[];
  user_provided: boolean;
}

type CacheEntry = { model: string; kind: "verify" | "propose"; result: Verdict | Proposal };
let cache: Record<string, CacheEntry> = existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, "utf-8")) : {};
export const usage = { calls: 0, prompt: 0, completion: 0 };

const keyOf = (model: string, system: string, item: string) => createHash("sha1").update(`${model}\n${system}\n${item}`).digest("hex");

function client() {
  for (const f of [".env", ".env.local"]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf-8").split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*"?([^"#]*)"?\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
    }
  }
  const url = process.env.LITMUS_API_URL;
  const key = process.env.LITMUS_ASSESSMENT_TOKEN;
  if (!url || !key || process.env.EVAL_OFFLINE) return null;
  const t = url.replace(/\/+$/, "");
  return { baseURL: /\/v1$/.test(t) ? t : /\/proxy\/openai$/.test(t) ? `${t}/v1` : `${t}/proxy/openai/v1`, apiKey: key };
}

function parseJson(text: string): any {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return JSON.parse(text.slice(start, end + 1));
}

/**
 * Judge `items` (prompt texts) with `model`, batching uncached ones. Returns results aligned with items;
 * an item stays undefined if the model never answered it (reported as "not judged").
 */
export async function judge<T extends Verdict | Proposal>(
  kind: "verify" | "propose",
  model: string,
  items: string[],
  opts: { header?: string; batch?: number } = {},
): Promise<(T | undefined)[]> {
  const system = kind === "verify" ? VERIFY_SYSTEM : PROPOSE_SYSTEM + "\n\n" + (opts.header ?? "");
  const keys = items.map((it) => keyOf(model, system, it));
  const todo = items.map((_, i) => i).filter((i) => !cache[keys[i]]);
  const creds = todo.length ? client() : null;
  if (todo.length && !creds) console.error(`[eval] ${todo.length} ${kind} items for ${model} not in cache and no credentials; they will be reported as not judged`);

  if (creds && todo.length) {
    const { default: OpenAI } = await import("openai");
    const api = new OpenAI({ ...creds, timeout: 180_000, maxRetries: 2 });
    const size = opts.batch ?? 6;
    const batches: number[][] = [];
    for (let i = 0; i < todo.length; i += size) batches.push(todo.slice(i, i + size));
    let next = 0;
    const worker = async () => {
      while (next < batches.length) {
        const batch = batches[next++];
        const user = batch.map((idx, j) => `### ITEM ${j + 1}\n${items[idx]}`).join("\n\n");
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const res = await api.chat.completions.create({
              model,
              temperature: 0,
              max_tokens: 4000,
              messages: [
                { role: "system", content: system },
                { role: "user", content: user },
              ],
            });
            usage.calls++;
            usage.prompt += res.usage?.prompt_tokens ?? 0;
            usage.completion += res.usage?.completion_tokens ?? 0;
            const parsed = parseJson(res.choices?.[0]?.message?.content ?? "");
            for (const r of parsed.results ?? []) {
              const idx = batch[Number(r.item) - 1];
              if (idx === undefined) continue;
              const result =
                kind === "verify"
                  ? { verdict: (["yes", "no", "unsure"].includes(r.verdict) ? r.verdict : "unsure") as Verdict["verdict"], reason: String(r.reason ?? "") }
                  : { producers: Array.isArray(r.producers) ? r.producers.map(String) : [], user_provided: !!r.user_provided };
              cache[keys[idx]] = { model, kind, result };
            }
            break;
          } catch (e) {
            console.error(`[eval] ${model} batch failed (attempt ${attempt + 1}): ${(e as Error).message?.slice(0, 160)}`);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, batches.length) }, worker));
    const sorted = Object.fromEntries(Object.entries(cache).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(CACHE, JSON.stringify(sorted, null, 1) + "\n");
    cache = sorted;
  }
  return keys.map((k) => cache[k]?.result as T | undefined);
}
