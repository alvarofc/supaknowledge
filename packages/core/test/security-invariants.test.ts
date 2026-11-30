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
  for (const bad of ["{g: secret}", "42", "true", '"  "', '""', "[1, 2]", "[finance, {a: b}]", "", "~", "null", '","', '" , ,"']) {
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

// ---- the curator never edits or cites the normalized alias of a legacy exact path ----
import { buildProposal, type Evidence } from "../src/curator/engine.ts";
import { parseSettings } from "../src/settings.ts";
import type { Concept, Flag } from "../src/types.ts";

const mk = (path: string, audience: string[] = []): Concept => ({
  id: `c-${path}`, path, space_id: "s", kind: "domain", type: "T", title: path, description: "", body: "# x\n",
  frontmatter: {}, tags: [], status: "stable", audience, revision: 1, generated_by: null, generated_at: "", created_at: "", updated_at: "",
});
const fl = (id: string): Flag => ({
  id, space_id: "s", created_by: "agent", trace_id: null, kind: "incorrect", concept_id: "c-guides/skill", concept_path: "guides/skill", query: null,
  observation: "wrong", suggested_fix: null, evidence: {}, audience: ["fin"], status: "open", synthetic: false, created_at: "",
});
const op = (path: string) => ({
  op: "update" as const, path, new_path: null, kind: null, type: null, title: null, description: null, body: "# Fixed\n\nNow right.[^a]\n",
  tags: null, superseded_by: null, stale_after: null, citation_labels: ["a", "c"], rationale: "fix",
});
const draft = (path: string) => ({
  decision: "propose" as const, title: "t", rationale: "", risk: "low" as const, ops: [op(path)],
  citations: [{ label: "a", ref: "flag:f1", quote: "" }, { label: "c", ref: `concept:${path}`, quote: "" }], resolves_flags: [], dismiss_flags: [],
});

test("an op and a concept: citation on a legacy exact path stay on that concept", () => {
  const ev: Evidence = {
    flags: new Map([["f1", fl("f1")]]), traces: new Map(), documents: new Map(), sourceHits: [], related: [],
    targets: new Map([["guides", mk("guides")], ["guides/skill", mk("guides/skill", ["fin"])]]),
  };
  const { draft: proposal } = buildProposal(draft("guides/skill") as never, ev, new Map(), parseSettings({}), new Date());
  assert.equal(proposal.ops[0]!.path, "guides/skill");
  assert.equal(proposal.ops[0]!.concept_id, "c-guides/skill");
  assert.ok(proposal.citations.some((c) => c.ref_kind === "concept" && c.ref_id === "c-guides/skill"), JSON.stringify(proposal.citations));
  assert.ok(!proposal.citations.some((c) => c.ref_id === "c-guides"));
});

test("an op on a legacy exact path that was not loaded is dropped, never applied to the alias", () => {
  const ev: Evidence = {
    flags: new Map([["f1", fl("f1")]]), traces: new Map(), documents: new Map(), sourceHits: [], related: [],
    targets: new Map([["guides", mk("guides")]]),
  };
  const built = buildProposal(draft("guides/skill") as never, ev, new Map(), parseSettings({}), new Date(), new Set(["guides/skill"]));
  assert.equal(built.draft.ops.length, 0);
  assert.match(built.problems.join("\n"), /not read for this change/);
});

test("normalization sees a suffix behind a trailing slash", () => {
  assert.equal(normalizeConceptPath("guides/skill/"), "guides");
  assert.equal(normalizeConceptPath("a/b.md/"), "a/b");
});
