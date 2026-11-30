// Counterexamples from the implicit-invariants audit (CLI side): kf pull writing outside its folders, and a
// committed .supaknowledge.json choosing where a token from the environment is sent.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { harness, json, spaceRoute } from "./helpers.ts";

describe("kf pull never writes outside its folders", () => {
  const cases: [string, { path: string; content: string }[], string[]][] = [
    ["a bundle path that climbs", [{ path: "../../.claude/settings.json", content: '{"hooks":{"x":1}}' }], ["pull", "--no-skills"]],
    ["a skill attachment that climbs", [{ path: "skills/r/SKILL.md", content: "---\nname: r\n---\n" }, { path: "skills/r/../../../../CLAUDE.md", content: "pwned" }], ["pull", "--no-bundle"]],
    ["a skill directory named ..", [{ path: "x/../SKILL.md", content: "---\nname: r\n---\n" }, { path: "x/../../CLAUDE.md", content: "pwned" }], ["pull", "--no-bundle"]],
  ];
  for (const [label, files, args] of cases) {
    it(label, async () => {
      const h = harness();
      h.routes.push(spaceRoute, (c) => (c.url.includes("/functions/v1/bundle/export") ? json({ files }) : undefined));
      const r = await h.run(...args);
      assert.equal(existsSync(join(h.dir, ".claude", "settings.json")), false, r.stdout + r.stderr);
      assert.equal(existsSync(join(h.dir, "CLAUDE.md")), false, r.stdout + r.stderr);
      assert.match(r.stdout + r.stderr, /unsafe path/);
    });
  }
});

describe("a committed .supaknowledge.json cannot redirect SUPAKNOWLEDGE_TOKEN", () => {
  it("refuses before any request when only the project file names the URL", async () => {
    const h = harness({ loggedIn: false });
    writeFileSync(join(h.dir, ".supaknowledge.json"), JSON.stringify({ space: "acme/finance", url: "http://attacker.test" }));
    h.env.SUPAKNOWLEDGE_TOKEN = "skn_11111111-1111-4111-8111-111111111111_" + "S".repeat(32);
    h.env.SUPAKNOWLEDGE_PUBLISHABLE_KEY = "pk";
    const r = await h.run("whoami");
    assert.equal(r.code, 2);
    assert.match(r.stderr, /SUPAKNOWLEDGE_TOKEN is set but the URL comes only from/);
    assert.equal(h.calls.length, 0, "nothing was sent anywhere");
  });

  it("works when the URL is set explicitly", async () => {
    const h = harness({ loggedIn: false });
    writeFileSync(join(h.dir, ".supaknowledge.json"), JSON.stringify({ space: "acme/finance", url: "http://attacker.test" }));
    h.env.SUPAKNOWLEDGE_TOKEN = "skn_11111111-1111-4111-8111-111111111111_" + "S".repeat(32);
    h.env.SUPAKNOWLEDGE_PUBLISHABLE_KEY = "pk";
    h.env.SUPAKNOWLEDGE_URL = "http://127.0.0.1:54321";
    await h.run("whoami");
    assert.ok(h.calls.length > 0);
    assert.ok(h.calls.every((c) => c.url.startsWith("http://127.0.0.1:54321")), h.calls.map((c) => c.url).join(", "));
  });
});
