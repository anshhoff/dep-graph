/**
 * Dependency inference: for every entity-reference parameter a tool consumes, rank the tools
 * whose output schema actually contains that identifier on the right kind of object.
 */
import type { Catalog, Leaf, Param, ToolInfo } from "./catalog.ts";
import { NAME_FIELDS } from "./catalog.ts";
import { MODIFIERS, isSuffix, jaccard } from "./text.ts";

export interface Candidate {
  producer: string;
  score: number;
  /** Output path that supplies the value, e.g. `issues[].number`. */
  via: string;
  kind: "list" | "get" | "create" | "other";
  exact: boolean;
  /** What the match rests on; drives the reported confidence. */
  evidence: Evidence;
}

/**
 * own      the identifier is a field of the producer's main resource (issues[].number)
 * nested   it is a field of a matching object embedded in the output (repositories[].owner.login)
 * named    an output field is literally named like the input (head_sha), entity unconfirmed
 * inferred the output schema says nothing useful; the tool's name says it lists that entity
 */
export type Evidence = "own" | "nested" | "named" | "inferred";

export interface Need {
  consumer: string;
  param: string;
  required: boolean;
  entity: string[];
  field: string | null;
  /** Consumers sharing a signature have identical candidate pools. */
  signature: string;
  /** Needed by a large share of the toolkit (`owner`, `repo`, `workspace_id` ...). */
  hub: boolean;
  candidates: Candidate[];
}

interface LeafHit {
  quality: number;
  via: string;
  exact: boolean;
  qualifiers: string[];
  evidence: Evidence;
}

/** Expand `pull` -> `pull request` when the catalog only ever uses the compound. */
function expandCompound(entity: string[], compounds: Map<string, string>): string[] {
  if (!entity.length) return entity;
  const last = entity[entity.length - 1];
  const next = compounds.get(last);
  return next ? [...entity, next] : entity;
}

/** Entity phrases to try, most specific first: full phrase, then with leading modifiers removed. */
function entityVariants(entity: string[]): { tokens: string[]; weight: number }[] {
  const out = [{ tokens: entity, weight: 1 }];
  let i = 0;
  while (i < entity.length - 1 && MODIFIERS.has(entity[i])) {
    i++;
    out.push({ tokens: entity.slice(i), weight: 0.9 });
  }
  return out;
}

function fieldQuality(param: Param, leaf: Leaf): number {
  const f = leaf.field[leaf.field.length - 1];
  const scalarOk = !/object/.test(leaf.type);
  if (!scalarOk) return 0;
  if (param.field) {
    if (leaf.field.length !== 1) return 0;
    // A `username` is the account handle, not the display name.
    if (/user_?name|login|handle/i.test(param.name)) return f === "login" || f === "handle" ? 1 : f === "name" || f === "slug" ? 0.6 : 0;
    if (f === param.field) return 1;
    if (NAME_FIELDS.has(param.field) && NAME_FIELDS.has(f) && f !== "title" && f !== "path" && f !== "label") return 0.8;
    return 0;
  }
  // Bare reference (`repo`, `org`, `branch`): accept whichever identifier the description points at.
  if (leaf.field.length !== 1) return 0;
  const d = param.description.toLowerCase();
  const wantsNumber = /integer|number/.test(param.type) || /\bnumber\b/.test(d);
  const wantsId = /\b(id|identifier)\b/.test(d);
  if (f === "number") return wantsNumber ? 1 : 0.3;
  if (f === "id") return wantsId || (wantsNumber && !/\bnumber\b/.test(d)) ? 0.9 : 0.3;
  if (f === "name" || f === "login" || f === "slug" || f === "handle") return wantsNumber ? 0.2 : 1;
  if (f === "key") return 0.5;
  return 0;
}

interface ContainerHit {
  quality: number;
  /** Extra words the producer's object carries beyond the entity, e.g. `check` for check_runs vs `run`. */
  qualifiers: string[];
}

/** `hook` also names a `webhook`: accept a clear string-suffix on the head noun. */
function nounMatches(want: string, have: string): number {
  if (want === have) return 1;
  if (want.length >= 4 && have.length > want.length && have.endsWith(want)) return 0.8;
  if (have.length >= 4 && want.length > have.length && want.endsWith(have)) return 0.8;
  return 0;
}

function suffixQuality(tail: string[], full: string[]): number {
  if (!tail.length || tail.length > full.length) return 0;
  const off = full.length - tail.length;
  let q = 1;
  for (let i = 0; i < tail.length; i++) {
    const m = i === tail.length - 1 ? nounMatches(tail[i], full[off + i]) : tail[i] === full[off + i] ? 1 : 0;
    if (!m) return 0;
    q *= m;
  }
  return q;
}

function containerQuality(entity: string[], lists: string[][]): ContainerHit | null {
  let best: ContainerHit | null = null;
  for (const v of entityVariants(entity)) {
    for (const c of lists) {
      const sq = suffixQuality(v.tokens, c);
      if (!sq) continue;
      const exact = c.length === v.tokens.length;
      const quality = sq * v.weight * (exact ? 1 : 0.9);
      if (!best || quality > best.quality) best = { quality, qualifiers: c.slice(0, c.length - v.tokens.length) };
    }
  }
  return best;
}

const depthWeight = (leaf: Leaf) => (leaf.primary ? 1 : leaf.depth <= 1 ? 0.65 : leaf.depth === 2 ? 0.5 : 0.35);

/** Best output leaf of `producer` that can supply (entity, field). */
function bestLeaf(producer: ToolInfo, param: Param, entity: string[]): LeafHit | null {
  let best: LeafHit | null = null;
  const consider = (quality: number, leaf: Leaf, exact: boolean, qualifiers: string[], evidence: Evidence) => {
    if (quality > 0 && (!best || quality > best.quality)) best = { quality, via: leaf.path, exact, qualifiers, evidence };
  };

  // (1) A field on an object that is the entity: issues[].number for `issue_number`.
  const fieldKeys = param.field ? (NAME_FIELDS.has(param.field) ? [...NAME_FIELDS] : [param.field]) : ["name", "login", "slug", "handle", "id", "number", "key"];
  for (const key of fieldKeys) {
    for (const leaf of producer.leavesByField.get(key) ?? []) {
      const fq = fieldQuality(param, leaf);
      if (!fq) continue;
      // Objects without a name of their own are the producer's resource.
      const own = !leaf.containers.length;
      const lists = own ? [producer.head, producer.fullHead] : leaf.containers;
      const ch = containerQuality(entity, lists);
      if (!ch) continue;
      // A shallow, plainly named list (`comments[]`) is still qualified by the tool that returns it.
      let qualifiers = ch.qualifiers;
      if (!own && !qualifiers.length && leaf.depth <= 1) {
        const viaHead = containerQuality(entity, [producer.head, producer.fullHead]);
        if (viaHead) qualifiers = viaHead.qualifiers;
      }
      consider(fq * ch.quality * depthWeight(leaf), leaf, ch.quality === 1 && fq === 1 && leaf.primary, qualifiers, leaf.primary && fq >= 0.8 ? "own" : "nested");
    }
  }

  // (2) A field literally named like the parameter: `repository_id`, `team_slug`, `head_sha`.
  if (param.form !== "self" && param.tokens.length > 1) {
    const last = param.tokens[param.tokens.length - 1];
    for (const leaf of producer.leavesByField.get(last) ?? []) {
      if (leaf.field.length !== param.tokens.length || /object/.test(leaf.type)) continue;
      if (leaf.field.every((t, i) => t === param.tokens[i])) consider(0.65 * depthWeight(leaf), leaf, false, [], "named");
    }
  }

  // (3) An entity whose identifying field carries its own name: refs[].ref for `ref`.
  if (param.form === "bare" && param.tokens.length === 1) {
    for (const leaf of producer.leavesByField.get(param.tokens[0]) ?? []) {
      if (leaf.field.length !== 1 || /object|boolean/.test(leaf.type)) continue;
      const ch = containerQuality(entity, leaf.containers.length ? [...leaf.containers, producer.head] : [producer.head, producer.fullHead]);
      if (ch) consider(0.9 * ch.quality * depthWeight(leaf), leaf, false, ch.qualifiers, leaf.primary ? "own" : "nested");
    }
  }
  return best;
}

function kindOf(t: ToolInfo): Candidate["kind"] {
  if (t.isLister) return "list";
  if (t.isReader) return "get";
  if (t.isCreator) return "create";
  return "other";
}

const KIND_WEIGHT: Record<Candidate["kind"], number> = { list: 1, get: 0.75, create: 0.6, other: 0.2 };

/** The parameter names the thing this tool is about to create — the user supplies it. */
function namesNewResource(tool: ToolInfo, param: Param, entity: string[]): boolean {
  if (!tool.isCreator) return false;
  const isName = param.field ? NAME_FIELDS.has(param.field) : true;
  if (!isName) return false;
  if (param.form === "self") return true;
  return entityVariants(entity).some((v) => isSuffix(v.tokens, tool.head));
}

export interface MatchOptions {
  maxReaders: number;
  maxCreators: number;
  minScore: number;
  relativeCutoff: number;
  poolSize: number;
}

export const DEFAULT_OPTIONS: MatchOptions = {
  maxReaders: 3,
  maxCreators: 1,
  minScore: 0.3,
  relativeCutoff: 0.85,
  poolSize: 8,
};

export function inferNeeds(catalog: Catalog, opts: MatchOptions = DEFAULT_OPTIONS): Need[] {
  const { tools, compounds } = catalog;
  const producers = tools.filter((t) => !t.isDestructive);
  const leafCache = new Map<string, Map<string, LeafHit | null>>();
  const needs: Need[] = [];

  const usage = new Map<string, number>();
  for (const t of tools) for (const n of t.requiredNames) usage.set(n, (usage.get(n) ?? 0) + 1);
  const hubThreshold = Math.max(8, tools.length * 0.08);

  for (const consumer of tools) {
    const pending: { need: Need; scored: Candidate[]; sigKey: string }[] = [];
    const reqOthers = (skip: string) => [...consumer.requiredNames].filter((n) => n !== skip);

    for (const param of consumer.params) {
      if (!param.referential) continue;
      // Optional parameters only count when they are explicit identifiers (`milestone_number`).
      if (!param.required && !(param.form === "suffix" && param.field && ["id", "number", "sha", "slug"].includes(param.field))) continue;

      const entity = expandCompound(param.entity, compounds);
      if (!entity.length) continue;
      if (namesNewResource(consumer, param, entity)) continue;

      const sigKey = `${entity.join(" ")}${param.altEntity ? "/" + param.altEntity.join(" ") : ""}#${param.field ?? ""}#${param.form === "self" ? "" : param.name}#${param.field ? "" : param.type + (/\bnumber\b|\bid\b/i.test(param.description) ? "n" : "")}`;
      if (!leafCache.has(sigKey)) leafCache.set(sigKey, new Map());
      const cache = leafCache.get(sigKey)!;

      const others = reqOthers(param.name);
      const scored: Candidate[] = [];
      for (const p of producers) {
        if (p.slug === consumer.slug) continue;
        // A tool that itself needs this identifier cannot be where you first learn it.
        if (p.requiredNames.has(param.name)) continue;
        if (p.params.some((q) => q.required && q.referential && q.field === param.field && q.form !== "self" && q.entity.join(" ") === param.entity.join(" "))) continue;

        let hit = cache.get(p.slug);
        if (hit === undefined) {
          hit = bestLeaf(p, param, entity);
          if (param.altEntity) {
            const alt = bestLeaf(p, param, param.altEntity);
            if (alt && (!hit || alt.quality > hit.quality)) hit = alt;
          }
          if (!hit && (p.isLister || (p.isCreator && p.opaqueOutput))) {
            // Output schema is missing or untyped here: fall back to "lists/creates exactly this entity".
            const ch = containerQuality(entity, [p.head]);
            if (ch) hit = { quality: (p.opaqueOutput ? 0.55 : 0.42) * ch.quality, via: "(inferred from tool name)", exact: false, qualifiers: ch.qualifiers, evidence: "inferred" };
          }
          cache.set(p.slug, hit ?? null);
        }
        if (!hit) continue;

        const kind = kindOf(p);
        const pReq = [...p.requiredNames];
        const unmet = pReq.filter((n) => !consumer.requiredNames.has(n)).length;
        const compat = pReq.length ? 1 - unmet / pReq.length : 1;
        const coverage = others.length ? pReq.filter((n) => others.includes(n)).length / others.length : 1;
        const ctx = jaccard(p.tokens, consumer.tokens);
        const mention = param.description.includes(p.slug) ? 0.25 : consumer.description.includes(p.slug) ? 0.1 : 0;
        // Qualifiers the consumer never mentions point at a sibling entity (check run vs workflow run).
        const foreign = hit.qualifiers.filter((q) => !consumer.tokens.has(q) && !param.tokens.includes(q) && !consumer.scopeNouns.has(q)).length;
        const qualifier = hit.qualifiers.length ? (foreign ? 0.6 : 1.05) : 1;
        // Ties go to the flagship tool, then to the plainest one (LIST_REPOSITORIES over ..._STARRED_BY_...).
        const extras = [...p.tokens].filter((t) => !entity.includes(t) && !consumer.tokens.has(t) && !p.scopeNouns.has(t)).length;
        const flagship = (p.important ? 1.08 : 1) * (1 - 0.03 * Math.min(extras, 5)) * (p.deprecated && !consumer.deprecated ? 0.7 : 1);
        const score = hit.quality * KIND_WEIGHT[kind] * qualifier * flagship * (0.4 + 0.25 * ctx + 0.2 * compat + 0.15 * coverage) + mention;
        scored.push({ producer: p.slug, score: Number(score.toFixed(4)), via: hit.via, kind, exact: hit.exact, evidence: hit.evidence });
      }
      if (!scored.length) continue;
      pending.push({
        sigKey,
        scored,
        need: {
          consumer: consumer.slug,
          param: param.name,
          required: param.required,
          entity,
          field: param.field,
          signature: "",
          hub: (usage.get(param.name) ?? 0) >= hubThreshold,
          candidates: [],
        },
      });
    }

    // One call that yields several of the consumer's inputs at once (owner + repo) is the natural precursor.
    const supplies = new Map<string, number>();
    for (const { scored } of pending) for (const c of scored) if (c.score >= opts.minScore) supplies.set(c.producer, (supplies.get(c.producer) ?? 0) + 1);
    for (const { need, scored, sigKey } of pending) {
      for (const c of scored) {
        const extra = Math.min((supplies.get(c.producer) ?? 1) - 1, 2);
        if (extra > 0) c.score = Number((c.score * (1 + 0.1 * extra)).toFixed(4));
      }
      scored.sort((a, b) => b.score - a.score || a.producer.length - b.producer.length || a.producer.localeCompare(b.producer));
      need.candidates = scored.slice(0, opts.poolSize);
      need.signature = `${sigKey}|${need.candidates.map((c) => c.producer).join(",")}`;
      needs.push(need);
    }
  }
  return needs;
}

/** Deterministic selection used when no LLM verdict is available for a need. */
export function selectHeuristic(need: Need, opts: MatchOptions = DEFAULT_OPTIONS): Candidate[] {
  const readers = need.candidates.filter((c) => c.kind === "list" || c.kind === "get");
  const top = readers[0]?.score ?? need.candidates[0]?.score ?? 0;
  const floor = Math.max(opts.minScore, top * opts.relativeCutoff);
  if (!need.required) {
    // Optional inputs only earn an edge when the match is unambiguous.
    const c = need.candidates[0];
    return c && c.exact && c.kind === "list" && c.score >= 0.6 ? [c] : [];
  }
  // Context inputs (owner, repo, org) get one canonical lookup; generate.ts picks the same one toolkit-wide.
  const limit = need.hub ? 1 : opts.maxReaders;
  const picked = readers.filter((c) => c.score >= floor).slice(0, limit);
  if (need.required && !need.hub) {
    const creators = need.candidates
      .filter((c) => c.kind === "create" && c.exact && c.score >= opts.minScore)
      .slice(0, opts.maxCreators);
    picked.push(...creators);
  }
  if (!picked.length && need.candidates[0] && need.candidates[0].score >= opts.minScore && need.candidates[0].kind !== "other") {
    picked.push(need.candidates[0]);
  }
  return picked;
}
