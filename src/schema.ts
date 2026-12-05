/** A small schema builder: one definition gives the TypeScript type, the JSON Schema sent to the API as the
 * structured output format, and the check of what came back. The API's constrained decoding makes a wrong shape
 * rare, not impossible (a reply cut at max_tokens, an older model, a proxy in between), and a value that type
 * checks still has to make sense: `refine` is where "at most 3 tags" or "end after start" goes. */

export interface Schema<T> {
  /** JSON Schema, in the subset structured outputs accept: every object closed, every property required. */
  readonly json: Record<string, unknown>;
  /** null when the value fits, else where and why it doesn't ("tags[2]: expected string"). */
  check(value: unknown, path?: string): string | null;
  /** Only carries the type; never set. */
  readonly _type?: T;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

const at = (path: string) => (path ? `${path}: ` : "");
const make = <T>(json: Record<string, unknown>, check: Schema<T>["check"]): Schema<T> => ({ json, check });

export const s = {
  string(o: { minLength?: number; maxLength?: number } = {}): Schema<string> {
    return make({ type: "string" }, (v, p = "") =>
      typeof v !== "string" ? `${at(p)}expected string`
        : o.minLength !== undefined && v.length < o.minLength ? `${at(p)}shorter than ${o.minLength}`
        : o.maxLength !== undefined && v.length > o.maxLength ? `${at(p)}longer than ${o.maxLength}`
        : null);
  },

  number(o: { min?: number; max?: number; integer?: boolean } = {}): Schema<number> {
    return make({ type: o.integer ? "integer" : "number" }, (v, p = "") =>
      typeof v !== "number" || !Number.isFinite(v) ? `${at(p)}expected number`
        : o.integer && !Number.isInteger(v) ? `${at(p)}expected integer`
        : o.min !== undefined && v < o.min ? `${at(p)}below ${o.min}`
        : o.max !== undefined && v > o.max ? `${at(p)}above ${o.max}`
        : null);
  },

  boolean(): Schema<boolean> {
    return make({ type: "boolean" }, (v, p = "") => (typeof v === "boolean" ? null : `${at(p)}expected boolean`));
  },

  enum<const V extends readonly string[]>(values: V): Schema<V[number]> {
    return make({ type: "string", enum: [...values] }, (v, p = "") =>
      typeof v === "string" && values.includes(v) ? null : `${at(p)}expected one of ${values.join(", ")}`);
  },

  array<T>(item: Schema<T>, o: { maxItems?: number } = {}): Schema<T[]> {
    return make({ type: "array", items: item.json }, (v, p = "") => {
      if (!Array.isArray(v)) return `${at(p)}expected array`;
      if (o.maxItems !== undefined && v.length > o.maxItems) return `${at(p)}more than ${o.maxItems} items`;
      for (let i = 0; i < v.length; i++) {
        const bad = item.check(v[i], `${p}[${i}]`);
        if (bad) return bad;
      }
      return null;
    });
  },

  object<P extends Record<string, Schema<unknown>>>(props: P): Schema<{ [K in keyof P]: Infer<P[K]> }> {
    const properties = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, v.json]));
    const json = { type: "object", properties, required: Object.keys(props), additionalProperties: false };
    return make(json, (v, p = "") => {
      if (typeof v !== "object" || v === null || Array.isArray(v)) return `${at(p)}expected object`;
      const record = v as Record<string, unknown>;
      for (const [k, schema] of Object.entries(props)) {
        const bad = schema.check(record[k], p ? `${p}.${k}` : k);
        if (bad) return bad;
      }
      const extra = Object.keys(record).find((k) => !(k in props));
      return extra ? `${at(p)}unexpected field ${extra}` : null;
    });
  },

  nullable<T>(inner: Schema<T>): Schema<T | null> {
    return make({ anyOf: [inner.json, { type: "null" }] }, (v, p = "") => (v === null ? null : inner.check(v, p)));
  },

  /** A rule the JSON Schema can't say. `rule` returns null when fine, else the reason. */
  refine<T>(inner: Schema<T>, rule: (value: T) => string | null): Schema<T> {
    return make(inner.json, (v, p = "") => {
      const inside = inner.check(v, p);
      if (inside !== null) return inside;
      const broken = rule(v as T);
      return broken === null ? null : `${at(p)}${broken}`;
    });
  },
};
