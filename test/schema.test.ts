import test from "node:test";
import assert from "node:assert/strict";
import { s, type Infer } from "../src/index.ts";

const Ticket = s.object({
  category: s.enum(["billing", "bug", "other"]),
  priority: s.number({ integer: true, min: 1, max: 3 }),
  summary: s.string({ maxLength: 80 }),
  tags: s.array(s.string(), { maxItems: 3 }),
  owner: s.nullable(s.string()),
});

test("one definition: the type, the JSON Schema the API gets, and the check", () => {
  const ok: Infer<typeof Ticket> = { category: "bug", priority: 2, summary: "Login fails", tags: ["auth"], owner: null };
  assert.equal(Ticket.check(ok), null);
  assert.deepEqual(Ticket.json.required, ["category", "priority", "summary", "tags", "owner"]);
  assert.equal(Ticket.json.additionalProperties, false, "structured outputs need closed objects");
  assert.deepEqual((Ticket.json.properties as Record<string, unknown>).category, { type: "string", enum: ["billing", "bug", "other"] });
});

test("a value that doesn't fit says where and why", () => {
  const base = { category: "bug", priority: 2, summary: "x", tags: [], owner: null };
  const cases: [unknown, string][] = [
    [{ ...base, category: "sales" }, "category: expected one of billing, bug, other"],
    [{ ...base, priority: 2.5 }, "priority: expected integer"],
    [{ ...base, priority: 9 }, "priority: above 3"],
    [{ ...base, summary: "y".repeat(81) }, "summary: longer than 80"],
    [{ ...base, tags: ["a", 1] }, "tags[1]: expected string"],
    [{ ...base, tags: ["a", "b", "c", "d"] }, "tags: more than 3 items"],
    [{ ...base, extra: 1 }, "unexpected field extra"],
    [{ ...base, owner: undefined }, "owner: expected string"],
    [[], "expected object"],
    [null, "expected object"],
  ];
  for (const [value, why] of cases) assert.equal(Ticket.check(value), why, JSON.stringify(value));
});

test("refine: a rule JSON Schema can't say", () => {
  const Range = s.refine(s.object({ from: s.number(), to: s.number() }), (r) => (r.to >= r.from ? null : "to before from"));
  assert.equal(Range.check({ from: 1, to: 2 }), null);
  assert.equal(Range.check({ from: 3, to: 2 }), "to before from");
  assert.equal(Range.check({ from: "3", to: 2 }), "from: expected number", "the shape is checked first");
  assert.equal(s.number().check(Number.NaN), "expected number");
});

test("refine runs its rule once per check", () => {
  let runs = 0;
  const Tags = s.refine(s.array(s.string()), (v) => (runs++, v.length > 2 ? "at most 2 tags" : null));
  assert.equal(Tags.check(["a", "b", "c"]), "at most 2 tags");
  assert.equal(runs, 1);
});
