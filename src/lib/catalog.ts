/**
 * Catalog analysis: turn each raw tool into a structured description of
 *   - what it is (verb, role, resource noun phrase, scope),
 *   - what it needs (input parameters, classified as entity references or not),
 *   - what it yields (flattened output-schema leaves with the entity that owns each field).
 */
import { ARTICLES, GENERIC_CONTAINER, MODIFIERS, PREPOSITIONS, words } from "./text.ts";

export type RawTool = Record<string, any>;

export interface Param {
  name: string;
  tokens: string[];
  type: string;
  description: string;
  required: boolean;
  /** Entity noun phrase the parameter refers to (e.g. ["pull","request"]). */
  entity: string[];
  /** Identifier field on that entity (id / number / name / sha ...), or null for a bare reference. */
  field: string | null;
  /** suffix: `issue_number`; bare: `repo`; self: `id` (entity is the tool's own resource). */
  form: "suffix" | "bare" | "self";
  /** Alternative spelling of the entity, e.g. "code of conduct" for a tool whose head is just "code". */
  altEntity?: string[];
  /** False when the parameter can never be an entity reference (booleans, enums, free text ...). */
  referential: boolean;
}

export interface Leaf {
  path: string;
  field: string[];
  /** Candidate names for the object that owns this field, most specific first. */
  containers: string[][];
  depth: number;
  /** True when the owning object is the tool's own resource rather than a related, embedded one. */
  primary: boolean;
  type: string;
}

export interface ToolInfo {
  slug: string;
  name: string;
  description: string;
  service: string;
  verb: string;
  head: string[];
  /** Head including an "of" phrase (CODE_OF_CONDUCT -> code of conduct); equals head otherwise. */
  fullHead: string[];
  scope: string[];
  tokens: Set<string>;
  isReader: boolean;
  isLister: boolean;
  isCreator: boolean;
  isUpdater: boolean;
  isDestructive: boolean;
  deprecated: boolean;
  /** Composio marks its flagship tools with an `important` tag. */
  important: boolean;
  params: Param[];
  requiredNames: Set<string>;
  /** Head nouns of the entities this tool is scoped by (repository, organization, ...). */
  scopeNouns: Set<string>;
  leaves: Leaf[];
  leavesByField: Map<string, Leaf[]>;
  opaqueOutput: boolean;
  /** Optional inputs a lister can narrow its results by (head, base, state ...), for "list then pick" plans. */
  filterParams: string[];
}

const LIST_VERBS = new Set(["list", "search", "find", "query", "browse", "enumerate", "fetch", "scan", "discover"]);
const READ_VERBS = new Set([
  ...LIST_VERBS, "get", "retrieve", "read", "lookup", "look", "view", "show", "describe", "check",
  "download", "export", "count", "inspect", "resolve", "verify", "validate", "preview", "compare", "test",
]);
const CREATE_VERBS = new Set([
  "create", "add", "post", "new", "generate", "insert", "send", "upload", "start", "open", "fork",
  "register", "submit", "publish", "import", "invite", "schedule", "draft", "compose", "make", "launch",
  "provision", "issue", "duplicate", "copy", "clone", "initiate", "trigger", "request", "book", "upsert", "write",
]);
const UPDATE_VERBS = new Set([
  "update", "edit", "set", "patch", "modify", "rename", "move", "replace", "change", "enable", "disable",
  "merge", "close", "reopen", "lock", "unlock", "approve", "reject", "assign", "unassign", "mark", "sync",
  "transfer", "convert", "configure", "rerun", "re", "cancel", "dismiss", "restore", "archive", "unarchive",
  "pin", "unpin", "star", "unstar", "follow", "unfollow", "accept", "decline", "reply", "react", "complete",
]);
const DELETE_VERBS = new Set(["delete", "remove", "revoke", "destroy", "purge", "clear", "unlink", "erase", "drop", "trash", "block", "abort"]);
const ALL_VERBS = new Set([...READ_VERBS, ...CREATE_VERBS, ...UPDATE_VERBS, ...DELETE_VERBS]);

/** Identifier-like suffixes: `<entity>_<field>`. */
export const ID_FIELDS = new Set(["id", "number", "name", "slug", "sha", "login", "key", "handle", "digest", "hash", "code", "ts", "urn", "arn", "iid"]);
/** Fields that name an entity and are interchangeable when a schema uses a different word. */
export const NAME_FIELDS = new Set(["name", "login", "slug", "handle", "key", "title", "label", "path"]);

/** Bare parameter names that are free input, never an entity reference. */
const FREE_INPUT = new Set([
  "body", "content", "message", "text", "title", "description", "query", "q", "value", "data", "payload",
  "note", "file", "path", "url", "uri", "link", "state", "status", "type", "kind", "sort", "order",
  "direction", "filter", "page", "limit", "cursor", "offset", "since", "before", "after", "until", "date",
  "time", "start", "end", "format", "field", "permission", "visibility", "action", "reason", "language",
  "color", "colour", "position", "line", "side", "token", "secret", "password", "code", "key", "name",
  "first", "last", "count", "size", "per", "mode", "scope", "event", "subject", "summary", "comment",
  "input", "output", "option", "setting", "metadata", "header", "param", "variable", "property", "amount",
  "price", "currency", "locale", "timezone", "day", "month", "year", "email", "phone", "address", "location",
  "encoding", "accept", "version", "priority", "severity", "role", "privacy", "private", "public", "force",
  "expiry", "context", "geo", "machine", "model", "prompt", "task", "tree", "blob", "digest", "signature",
  "target", "source", "base", "head", "from", "to", "id", "number", "duration", "interval", "timeout",
  "width", "height", "level", "category", "topic", "homepage", "website", "bio", "company", "blog",
]);

/** API-flavour words in slugs that never name the resource (…_GRAPH_QL, …_REST, …_STUBBED). */
const TECHNICAL = new Set(["graph", "ql", "graphql", "rest", "api", "stubbed", "v1", "v2", "v3"]);

/** Verbs that always create something new. Weaker ones (start, open, request) defer to the catalog's hints. */
const STRONG_CREATE = new Set(["create", "add", "post", "new", "insert", "register", "upload", "generate", "fork", "duplicate", "copy", "clone", "draft", "compose", "make"]);

export const PAGINATION = /^(page|per_?page|page_?size|limit|offset|cursor|after|before|first|last|sort|order|direction|since|until|max_?results|page_?token|next_?token|start_?cursor)$/i;

function detectPrefix(tools: RawTool[]): string {
  const counts = new Map<string, number>();
  for (const t of tools) {
    const first = String(t.slug ?? "").split("_")[0];
    counts.set(first, (counts.get(first) ?? 0) + 1);
  }
  let best = "";
  let bestN = 0;
  for (const [k, n] of counts) if (n > bestN) [best, bestN] = [k, n];
  return bestN >= tools.length * 0.6 ? best : "";
}

function resolveRef(schema: any, defs: Record<string, any>, seen: Set<string>): any {
  let s = schema;
  let guard = 0;
  while (s && typeof s === "object" && s.$ref && guard++ < 8) {
    const name = String(s.$ref).split("/").pop()!;
    if (seen.has(name)) return null;
    seen.add(name);
    s = defs[name] ? { ...defs[name], __def: name } : null;
  }
  return s;
}

function cleanContainer(tokens: string[]): string[] {
  return tokens.filter((t) => !GENERIC_CONTAINER.has(t) && !ARTICLES.has(t));
}

const MAX_DEPTH = 3;
const MAX_LEAVES = 600;

/** Flatten an output schema into leaves, remembering which named object owns each field. */
function collectLeaves(root: any, defs: Record<string, any>): Leaf[] {
  const leaves: Leaf[] = [];
  const walk = (schema: any, path: string, containers: string[][], depth: number, seen: Set<string>) => {
    if (!schema || leaves.length >= MAX_LEAVES) return;
    const s = resolveRef(schema, defs, seen);
    if (!s) return;
    const alts = [...(s.anyOf ?? []), ...(s.oneOf ?? []), ...(s.allOf ?? [])];
    if (alts.length && !s.properties && !s.items) {
      for (const a of alts) walk(a, path, containers, depth, new Set(seen));
      return;
    }
    if (s.type === "array" || s.items) {
      walk(s.items, path + "[]", containers, depth, seen);
      return;
    }
    if (s.properties && typeof s.properties === "object") {
      if (depth > MAX_DEPTH) return;
      for (const [key, raw] of Object.entries<any>(s.properties)) {
        const child = resolveRef(raw, defs, new Set(seen));
        if (!child) continue;
        // Unwrap nullable / union wrappers: anyOf [{...}, {type: "null"}] is just the non-null branch.
        const unwrap = (x: any): any => {
          let cur = x;
          for (let i = 0; cur && i < 4; i++) {
            const alts = [...(cur.anyOf ?? []), ...(cur.oneOf ?? []), ...(cur.allOf ?? [])].filter((a: any) => a && a.type !== "null");
            if (cur.properties || cur.items || cur.type === "array" || !alts.length) return cur;
            const objectAlt = alts.map((a: any) => resolveRef(a, defs, new Set(seen))).find((a: any) => a && (a.properties || a.items || a.anyOf || a.oneOf));
            cur = objectAlt ?? resolveRef(alts[0], defs, new Set(seen));
          }
          return cur;
        };
        const flat = unwrap(child) ?? child;
        const isArray = flat.type === "array" || !!flat.items;
        const inner = isArray ? unwrap(resolveRef(flat.items, defs, new Set(seen))) : flat;
        const isObject = !!(inner && inner.properties);
        const childPath = path ? `${path}.${key}` : key;
        if (isObject) {
          const names: string[][] = [];
          const propName = cleanContainer(words(key));
          if (propName.length) names.push(propName);
          const defName = inner.__def ? cleanContainer(words(inner.__def)) : [];
          if (defName.length && defName.join(" ") !== propName.join(" ")) names.push(defName);
          // A generically-named wrapper ("items", "data", "results") inherits its parent's identity.
          walk(inner, childPath + (isArray ? "[]" : ""), names.length ? names : containers, names.length ? depth + 1 : depth, new Set(seen));
        } else {
          const t = inner?.type ?? flat.type ?? child.type ?? "any";
          leaves.push({
            path: childPath + (isArray ? "[]" : ""),
            field: words(key),
            containers,
            depth,
            primary: depth === 0,
            type: Array.isArray(t) ? t.join("|") : String(t),
          });
        }
      }
    }
  };
  walk(root, "", [], 0, new Set());
  return leaves;
}

function classifyParam(name: string, schema: any, required: boolean, head: string[], fullHead: string[], destructive: boolean): Param {
  const tokens = words(name);
  const type = Array.isArray(schema?.type) ? schema.type.join("|") : String(schema?.type ?? schema?.items?.type ?? "any");
  const description = String(schema?.description ?? "");
  const base: Param = { name, tokens, type, description, required, entity: [], field: null, form: "bare", referential: true };

  if (!tokens.length || name.includes("__") || name.includes(".")) return { ...base, referential: false };
  if (type === "boolean" || type === "object" || schema?.enum || schema?.items?.enum) return { ...base, referential: false };
  if (PAGINATION.test(name)) return { ...base, referential: false };

  const last = tokens[tokens.length - 1];
  if (ID_FIELDS.has(last)) {
    if (tokens.length === 1) {
      // `id`, `name`, `number` on their own refer to the tool's own resource.
      return { ...base, entity: head, field: last, form: "self", referential: head.length > 0, altEntity: fullHead.length > head.length ? fullHead : undefined };
    }
    return { ...base, entity: tokens.slice(0, -1), field: last, form: "suffix" };
  }
  // Deleting `emails` / `account_urls` means deleting items that already exist on the tool's resource,
  // so a lister of that resource can supply them, even though such names are normally free input.
  const namesDeletedItems = destructive && required && /string|array/.test(type) && tokens.some((t) => head.includes(t));
  if (namesDeletedItems && FREE_INPUT.has(last)) {
    return { ...base, entity: head, field: last, form: "self", referential: true };
  }
  if (tokens.every((t) => FREE_INPUT.has(t)) || tokens.some((t) => PREPOSITIONS.has(t))) return { ...base, referential: false };
  if (FREE_INPUT.has(last) && tokens.length > 1) return { ...base, referential: false };
  if (/^(is|has|allow|enable|include|exclude|use|with|can|should|only|no|not|auto|min|max)$/.test(tokens[0])) {
    return { ...base, referential: false };
  }
  return { ...base, entity: tokens, field: null, form: "bare" };
}

function serviceOf(tool: RawTool, head: string[], simpleTags: Set<string>): string {
  const tags: string[] = (tool.tags ?? []).filter(
    (t: any) => typeof t === "string" && !/hint$/i.test(t) && !/^(important|mcpignore|deprecated|graphql|rest)$/i.test(t),
  );
  const simple = tags.find((t) => /^[a-z0-9-]+$/.test(t));
  if (simple) return simple;
  // Multi-word / title-case tag: prefer the resource noun when the catalog uses it as a service name.
  for (let i = head.length - 1; i >= 0; i--) {
    for (const cand of [head[i] + "s", head[i]]) if (simpleTags.has(cand)) return cand;
  }
  if (tags.length) return tags[0].toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return head.length ? head[head.length - 1] : String(tool.toolkit?.slug ?? "general");
}

export interface Catalog {
  tools: ToolInfo[];
  bySlug: Map<string, ToolInfo>;
  /** Tokens that are (almost) always followed by the same token, e.g. pull -> request. */
  compounds: Map<string, string>;
}

export function slugOf(tool: RawTool): string | undefined {
  return tool.slug ?? tool.name ?? tool.function?.name;
}

export function analyzeCatalog(raw: RawTool[]): Catalog {
  const prefix = detectPrefix(raw);
  const simpleTags = new Set<string>();
  for (const t of raw) for (const tag of t.tags ?? []) if (/^[a-z0-9-]+$/.test(tag)) simpleTags.add(tag);

  const tools: ToolInfo[] = [];
  const seen = new Set<string>();
  for (const t of raw) {
    const slug = slugOf(t);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const fn = t.function ?? {};
    const inputSchema = t.inputParameters ?? t.input_parameters ?? t.parameters ?? fn.parameters ?? t.inputSchema ?? {};
    const outputSchema = t.outputParameters ?? t.output_parameters ?? t.response ?? t.outputSchema ?? {};
    const tags: string[] = (t.tags ?? []).map(String);
    const hint = (h: string) => tags.some((x) => x.toLowerCase() === h.toLowerCase());

    let slugTokens = slug.split(/_+/).filter(Boolean);
    if (prefix && slugTokens[0] === prefix && slugTokens.length > 1) slugTokens = slugTokens.slice(1);
    const lower = slugTokens.map((x) => x.toLowerCase());
    let verbIdx = lower.findIndex((x) => ALL_VERBS.has(x));
    if (verbIdx < 0) verbIdx = 0;
    const verb = lower[verbIdx] ?? "";
    const rest = [...lower.slice(0, verbIdx), ...lower.slice(verbIdx + 1)];
    const cut = rest.findIndex((x) => PREPOSITIONS.has(x));
    const headRaw = cut < 0 ? rest : rest.slice(0, cut);
    const scopeRaw = cut < 0 ? [] : rest.slice(cut + 1);
    // Drop filler and the toolkit's own name (LINEAR_LIST_LINEAR_TEAMS is about teams).
    const norm = (xs: string[]) =>
      words(xs.filter((x) => !ARTICLES.has(x) && !PREPOSITIONS.has(x) && x !== prefix.toLowerCase()).join(" ")).filter((w) => !TECHNICAL.has(w));
    const head = norm(headRaw);
    const scope = norm(scopeRaw);
    // "code of conduct" is one noun; keep the "of" phrase as an alternative reading of the head.
    let fullHead = head;
    if (cut >= 0 && rest[cut] === "of" && head.length) {
      const ofTail = rest.slice(cut + 1);
      const next = ofTail.findIndex((x) => PREPOSITIONS.has(x));
      fullHead = [...head, "of", ...norm(next < 0 ? ofTail : ofTail.slice(0, next))];
    }

    const isDestructive = DELETE_VERBS.has(verb) || (hint("destructiveHint") && !READ_VERBS.has(verb) && !CREATE_VERBS.has(verb));
    const weakCreate = CREATE_VERBS.has(verb) && !STRONG_CREATE.has(verb) && hint("updateHint") && !hint("createHint");
    const isCreator = !isDestructive && !weakCreate && (CREATE_VERBS.has(verb) || (hint("createHint") && !READ_VERBS.has(verb)));
    const isReader = !isDestructive && !isCreator && (READ_VERBS.has(verb) || hint("readOnlyHint"));
    const isUpdater = !isDestructive && !isCreator && !isReader;

    const defs = outputSchema.$defs ?? outputSchema.definitions ?? {};
    const dataSchema = outputSchema.properties?.data ?? outputSchema;
    const leaves = collectLeaves(dataSchema, defs).filter((l) => !(l.depth === 0 && /^(error|successful|success)$/.test(l.path)));
    const leavesByField = new Map<string, Leaf[]>();
    for (const l of leaves) {
      const k = l.field[l.field.length - 1];
      if (!k) continue;
      if (!leavesByField.has(k)) leavesByField.set(k, []);
      leavesByField.get(k)!.push(l);
    }
    const tail = (a: string[], b: string[]) => a.length > 0 && a.length <= b.length && a.every((x, i) => x === b[b.length - a.length + i]);
    for (const l of leaves) {
      if (l.depth === 1) l.primary = l.containers.some((c) => tail(c, head) || tail(head, c) || (c.length > 0 && head.length > 0 && c[c.length - 1] === head[head.length - 1]));
    }
    const topArrays = leaves.filter((l) => l.depth <= 1 && l.path.includes("[]")).length;
    const lastHead = headRaw[headRaw.length - 1] ?? "";
    const pluralHead = lastHead.length > 3 && lastHead.endsWith("s") && !/(ss|us|is)$/.test(lastHead);
    const isLister = isReader && (LIST_VERBS.has(verb) || pluralHead || (leaves.length > 0 && topArrays / leaves.length > 0.5));

    const props: Record<string, any> = inputSchema.properties ?? {};
    const requiredList: string[] = Array.isArray(inputSchema.required) ? inputSchema.required : [];
    const params = Object.entries(props).map(([name, schema]) => classifyParam(name, schema, requiredList.includes(name), head, fullHead, isDestructive));

    tools.push({
      slug,
      name: String(t.name ?? fn.name ?? slug),
      description: String(t.description ?? fn.description ?? ""),
      service: serviceOf(t, head, simpleTags),
      verb,
      head,
      fullHead,
      scope,
      tokens: new Set([...head, ...scope]),
      isReader,
      isLister,
      isCreator,
      isUpdater,
      isDestructive,
      deprecated: !!t.isDeprecated || /^\s*deprecated\b/i.test(String(t.description ?? "")) || hint("deprecated"),
      important: hint("important"),
      params,
      requiredNames: new Set(requiredList),
      scopeNouns: new Set(params.filter((p) => p.required && p.referential && p.form !== "self" && p.entity.length).map((p) => p.entity[p.entity.length - 1])),
      leaves,
      leavesByField,
      opaqueOutput: leaves.length === 0,
      filterParams: Object.entries(props)
        .filter(([name, schema]) => !requiredList.includes(name) && !PAGINATION.test(name) && !/object/.test(String(schema?.type)) && !name.includes("__"))
        .filter(([name, schema]) => {
          const d = String(schema?.description ?? "");
          // Trust the description when there is one; otherwise fall back to "looks like an entity reference".
          if (d) return /\b(filter|filters|limit results|only (show|return|include|list)|returns? only|restrict|narrow)/i.test(d);
          return params.find((p) => p.name === name)?.referential ?? false;
        })
        .map(([name]) => name)
        .slice(0, 8),
    });
  }

  // Catalogs tag the same area several ways ("repos", "Repositories", "Repository Management"): merge them.
  const serviceKey = (x: string) => words(x).filter((w) => w !== "management" && w !== "and").join(" ") || x;
  const spellings = new Map<string, Map<string, number>>();
  for (const t of tools) {
    const k = serviceKey(t.service);
    if (!spellings.has(k)) spellings.set(k, new Map());
    spellings.get(k)!.set(t.service, (spellings.get(k)!.get(t.service) ?? 0) + 1);
  }
  for (const t of tools) {
    const options = [...spellings.get(serviceKey(t.service))!].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length);
    t.service = options[0][0];
  }

  // Learn compound nouns from the catalog itself: if `pull` is nearly always followed by `request`,
  // a parameter called `pull_number` is talking about a "pull request".
  const follow = new Map<string, Map<string, number>>();
  const total = new Map<string, number>();
  for (const t of tools) {
    const seq = [...t.head, "|", ...t.scope];
    for (let i = 0; i < seq.length; i++) {
      const a = seq[i];
      if (a === "|") continue;
      total.set(a, (total.get(a) ?? 0) + 1);
      const b = seq[i + 1];
      if (!b || b === "|") continue;
      if (!follow.has(a)) follow.set(a, new Map());
      follow.get(a)!.set(b, (follow.get(a)!.get(b) ?? 0) + 1);
    }
  }
  const compounds = new Map<string, string>();
  for (const [a, m] of follow) {
    const n = total.get(a) ?? 0;
    if (n < 3 || MODIFIERS.has(a)) continue;
    for (const [b, c] of m) if (c / n >= 0.85) compounds.set(a, b);
  }

  return { tools, bySlug: new Map(tools.map((t) => [t.slug, t])), compounds };
}
