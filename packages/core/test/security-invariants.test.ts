// Counterexamples from the implicit-invariants audit (core side): colliding concept paths and an import that
// read an audience it could not parse as public.
import { test } from "node:test";
import assert from "node:assert/strict";
import { importBundle } from "../src/formats.ts";
import { isValidConceptPath } from "../src/okf.ts";
import { cleanConceptPath, normalizeConceptPath, resolveConceptPath } from "../src/curator/engine.ts";

test("exhaustively: a valid concept path is a fixed point of normalization, so no two valid paths collide", () => {
  // every path of up to 3 segments over segments that exercise the stripped suffixes
  const segs = ["a", "skill", "SKILL", "Skill", "index", "Index", "x.md", "x.MD", "skills", "indexes", "b_c"];
  const paths: string[] = [];
  for (const a of segs) {
    paths.push(a);
    for (const b of segs) {
      paths.push(`${a}/${b}`);
      for (const c of segs) paths.push(`${a}/${b}/${c}`);
    }
  }
  const seen = new Map<string, string>();
  let valid = 0;
  for (const p of paths) {
    if (!isValidConceptPath(p)) continue;
    valid++;
    assert.equal(normalizeConceptPath(p), p, p);
    const n = normalizeConceptPath(p);
    assert.ok(!seen.has(n), `${p} collides with ${seen.get(n)}`);
    seen.set(n, p);
  }
  assert.equal(paths.length, 11 + 11 ** 2 + 11 ** 3);
  assert.ok(valid > 100);
});

test("the refused suffixes, in any case, and the 512 limit the database has", () => {
  for (const p of ["guides/skill", "guides/SKILL", "a/Index", "index", "notes.MD", "notes.md", "a/b.Md"]) assert.equal(isValidConceptPath(p), false, p);
  for (const p of ["guides", "skills/payroll", "a/indexes", "skill-guides/x", "notes.mdx"]) assert.equal(isValidConceptPath(p), true, p);
  assert.equal(isValidConceptPath("a".repeat(512)), true);
  assert.equal(isValidConceptPath("a".repeat(513)), false);
});

test("a written path resolves to the exact concept first (concepts created before the rule)", () => {
  const known = new Set(["guides", "guides/skill"]);
  assert.equal(resolveConceptPath("guides/skill", known), "guides/skill");
  assert.equal(resolveConceptPath("/guides/skill/", known), "guides/skill");
  assert.equal(resolveConceptPath("guides/SKILL.md", known), "guides");
  assert.equal(resolveConceptPath("guides.md", known), "guides");
  assert.equal(resolveConceptPath("guides/skill", new Set(["guides"])), "guides");
  assert.equal(cleanConceptPath("./a/b/"), "a/b");
});

test("import never reads an audience it cannot parse as public", () => {
  const doc = (audience: string) => `---\ntype: Metric\ntitle: T\ndescription: D\nx-supaknowledge-audience: ${audience}\n---\n\nBody.\n`;
  for (const bad of ["{g: secret}", "42", "true", '"  "', '""', "[1, 2]", "[finance, {a: b}]"]) {
    const r = importBundle([{ path: "metrics/x.md", content: doc(bad) }]);
    assert.equal(r.concepts.length, 0, `audience ${bad} must not import`);
    assert.match(r.warnings.join("\n"), /skipped/, bad);
  }
  // explicit public and a real group still work
  assert.deepEqual(importBundle([{ path: "metrics/x.md", content: doc("[]") }]).concepts[0]!.draft.audience, []);
  assert.deepEqual(importBundle([{ path: "metrics/x.md", content: doc("[finance]") }]).concepts[0]!.draft.audience, ["finance"]);
  const skill = `---\nname: s\ndescription: Does s.\nmetadata:\n  supaknowledge-audience: {finance: 1}\n---\n\n# S\n`;
  assert.equal(importBundle([{ path: "skills/s/SKILL.md", content: skill }]).concepts.length, 0, "a skill's unreadable audience fails closed too");
});
