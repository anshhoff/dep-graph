/**
 * Text normalisation shared by every stage: split identifiers into canonical word tokens so
 * that `pull_number`, `pullRequestId`, `PullRequest` and `LIST_PULL_REQUESTS` become comparable.
 * Nothing in here is specific to one toolkit.
 */

/** Common API abbreviations, expanded to the long form most schemas use. */
const ABBREVIATIONS: Record<string, string[]> = {
  repo: ["repository"],
  repos: ["repository"],
  org: ["organization"],
  orgs: ["organization"],
  organisation: ["organization"],
  env: ["environment"],
  envs: ["environment"],
  pr: ["pull", "request"],
  prs: ["pull", "request"],
  config: ["configuration"],
  configs: ["configuration"],
  msg: ["message"],
  msgs: ["message"],
  doc: ["document"],
  docs: ["document"],
  dir: ["directory"],
  acct: ["account"],
  img: ["image"],
  num: ["number"],
  no: ["number"],
  username: ["user", "name"],
  usernames: ["user", "name"],
  uid: ["user", "id"],
  identifier: ["id"],
  ids: ["id"],
  uuid: ["id"],
  guid: ["id"],
  gid: ["id"],
  ref: ["reference"],
  refs: ["reference"],
};

const IRREGULAR: Record<string, string> = {
  people: "person",
  children: "child",
  indices: "index",
  statuses: "status",
  aliases: "alias",
  analyses: "analysis",
  data: "data",
  media: "media",
};

export function singular(w: string): string {
  if (IRREGULAR[w]) return IRREGULAR[w];
  if (w.length <= 3) return w;
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (/(ss|us|is|ous)$/.test(w)) return w;
  if (/(ch|sh|x|z|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s")) return w.slice(0, -1);
  return w;
}

/** Split snake_case / kebab-case / camelCase / PascalCase into canonical singular tokens. */
export function words(s: string): string[] {
  const raw = String(s)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const out: string[] = [];
  for (const r of raw) {
    const expanded = ABBREVIATIONS[r] ?? ABBREVIATIONS[singular(r)];
    if (expanded) out.push(...expanded);
    else out.push(singular(r));
  }
  return out;
}

export const ARTICLES = new Set([
  "a", "an", "the", "all", "any", "some", "specific", "single", "given", "existing", "current", "my", "your",
]);

export const PREPOSITIONS = new Set([
  "for", "in", "of", "from", "to", "by", "on", "with", "at", "into", "within", "using", "via",
  "across", "under", "between", "as", "about", "per", "against", "through", "and", "or",
]);

/** Words that qualify an entity reference without changing which entity it is. */
export const MODIFIERS = new Set([
  "selected", "parent", "target", "source", "sub", "child", "new", "old", "original", "related",
  "linked", "primary", "secondary", "other", "base", "default", "destination", "dest", "src", "root",
  "associated", "requested", "specified", "upstream", "template",
]);

/** Schema-noise words that never identify an entity (wrapper / envelope names). */
export const GENERIC_CONTAINER = new Set([
  "response", "data", "item", "result", "list", "simple", "minimal", "full", "nullable", "short",
  "basic", "object", "info", "detail", "wrapper", "node", "edge", "entry", "record", "model",
  "schema", "dto", "summary", "output", "value", "collection", "payload", "page", "connection",
  "element", "resource", "body", "content", "row", "hit", "match", "private", "public", "partial",
  "base", "lite", "brief", "compact", "extended", "with", "optional", "type",
]);

export function jaccard(a: Iterable<string>, b: Iterable<string>): number {
  const A = new Set(a);
  const B = new Set(b);
  if (!A.size && !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/** True when `tail` equals the last tokens of `full`. */
export function isSuffix(tail: string[], full: string[]): boolean {
  if (!tail.length || tail.length > full.length) return false;
  const off = full.length - tail.length;
  for (let i = 0; i < tail.length; i++) if (full[off + i] !== tail[i]) return false;
  return true;
}
