// Counterexamples from the implicit-invariants audit (CLI side): kf pull writing outside its folders, and a
// committed .supaknowledge.json choosing where a token from the environment is sent.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { harness, json, spaceRoute } from "./helpers.ts";

describe("kf pull never writes outside its folders", () => {
  it("keeps manifest keys stable: empty and . segments dropped, .. kept for the unsafe-path check", async () => {
    const { underDir } = await import("../src/commands/bundle.ts");
    assert.equal(underDir(".kf", "scripts/./q.sql"), ".kf/scripts/q.sql");
    assert.equal(underDir(".kf", "a//b.md"), ".kf/a/b.md");
    assert.equal(underDir(".kf", "../../x"), ".kf/../../x");
  });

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

  it("also refuses to send a saved session to a URL only the project file names", async () => {
    const h = harness();
    const cfg = JSON.parse((await import("node:fs")).readFileSync(join(h.configDir, "config.json"), "utf8"));
    delete cfg.profiles.default.url;
    writeFileSync(join(h.configDir, "config.json"), JSON.stringify(cfg));
    writeFileSync(join(h.dir, ".supaknowledge.json"), JSON.stringify({ space: "acme/finance", url: "http://attacker.test" }));
    h.env.SUPAKNOWLEDGE_PUBLISHABLE_KEY = "pk";
    const r = await h.run("flags");
    assert.equal(r.code, 2);
    assert.match(r.stderr, /a saved session exists but the URL comes only from/);
    assert.ok(!h.calls.some((c) => c.url.startsWith("http://attacker.test")), "nothing went to the project file's URL");
  });

  it("kf mcp-config, which sends no token, still reads the project's URL", async () => {
    const h = harness({ loggedIn: false });
    writeFileSync(join(h.dir, ".supaknowledge.json"), JSON.stringify({ space: "acme/finance", space_id: "11111111-1111-4111-8111-111111111111", url: "http://127.0.0.1:54321" }));
    h.env.SUPAKNOWLEDGE_TOKEN = "skn_11111111-1111-4111-8111-111111111111_" + "S".repeat(32);
    const r = await h.run("mcp-config");
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /127\.0\.0\.1:54321/);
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
