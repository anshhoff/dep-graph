/**
 * Tool "cards" shown to the judge. Deliberately independent of the generator's own schema parsing
 * (src/lib/catalog.ts), so a bug there cannot hide itself from the evaluation.
 */

export type Tool = Record<string, any>;

const clip = (s: unknown, n: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

export const slugOf = (t: Tool): string => t.slug ?? t.name ?? t.function?.name;
export const inputSchemaOf = (t: Tool) => t.inputParameters ?? t.input_parameters ?? t.function?.parameters ?? t.parameters ?? {};
export const requiredOf = (t: Tool): string[] => (Array.isArray(inputSchemaOf(t).required) ? inputSchemaOf(t).required : []);

/** Flatten the output schema to "path: type" lines (arrays as [], $ref and nullable unions resolved). */
export function outputPaths(t: Tool, limit = 70): string[] {
  const out = t.outputParameters ?? t.output_parameters ?? t.outputSchema ?? {};
  const defs: Record<string, any> = out.$defs ?? out.definitions ?? {};
  const root = out.properties?.data ?? out;
  const paths: string[] = [];
  const resolve = (s: any, seen: Set<string>): any => {
    while (s && s.$ref) {
      const name = String(s.$ref).split("/").pop()!;
      if (seen.has(name)) return null;
      seen.add(name);
      s = defs[name];
    }
    return s;
  };
  const walk = (raw: any, path: string, depth: number, seen: Set<string>) => {
    if (paths.length >= limit) return;
    const s = resolve(raw, seen);
    if (!s) return;
    const alts = [...(s.anyOf ?? []), ...(s.oneOf ?? []), ...(s.allOf ?? [])].filter((a: any) => a?.type !== "null");
    if (alts.length && !s.properties && !s.items) {
      for (const a of alts) walk(a, path, depth, new Set(seen));
      return;
    }
    if (s.type === "array" || s.items) return walk(s.items, path + "[]", depth, seen);
    if (s.properties && depth < 4) {
      for (const [k, v] of Object.entries<any>(s.properties)) walk(v, path ? `${path}.${k}` : k, depth + 1, new Set(seen));
      return;
    }
    if (path && !/^(error|successful)$/.test(path)) paths.push(`${path}: ${Array.isArray(s.type) ? s.type.join("|") : (s.type ?? "any")}`);
  };
  walk(root, "", 0, new Set());
  return [...new Set(paths)];
}

export function consumerCard(t: Tool, input: string): string {
  const schema = inputSchemaOf(t).properties?.[input] ?? {};
  return [
    `CONSUMER ${slugOf(t)}: ${clip(t.description ?? t.function?.description, 320)}`,
    `  required inputs: ${requiredOf(t).join(", ") || "none"}`,
    `  NEEDS input "${input}" (${schema.type ?? "any"}): ${clip(schema.description, 260)}`,
  ].join("\n");
}

export function producerCard(t: Tool): string {
  const paths = outputPaths(t);
  return [
    `PRODUCER ${slugOf(t)}: ${clip(t.description ?? t.function?.description, 320)}`,
    `  required inputs: ${requiredOf(t).join(", ") || "none"}`,
    `  output fields: ${paths.length ? paths.join("; ") : "(no output schema)"}`,
  ].join("\n");
}
