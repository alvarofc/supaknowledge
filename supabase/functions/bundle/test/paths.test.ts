import assert from "node:assert/strict";
import { isSafeFilePath } from "../paths.ts";

Deno.test("skill file paths: relative, no traversal, no backslashes, no blanks", () => {
  for (const ok of ["SKILL.md", "scripts/run.py", "a/b/c.txt", "with space.md", ".hidden", "a.b/c"]) assert.ok(isSafeFilePath(ok), ok);
  for (
    const bad of [
      "", " ", "\t", " a.md", "a.md ", "/etc/passwd", "../x", "a/../b", "a/..", "a..b", "a\\b", "..\\x", "C:\\x",
      "a//b", "a/./b", "./a", "a/", "a/ b /c", "a\u0000b", "a\nb", 5, null, undefined, "x".repeat(513),
      ".%2e/x", "%2e./x", "%2e%2e/x", "a/%2E%2E/b", "a%2fb", "a?b", "a#b",
    ]
  ) assert.equal(isSafeFilePath(bad), false, JSON.stringify(bad));
});

Deno.test("exhaustively: an accepted path never leaves <space>/<concept>/ once it is a URL", () => {
  // every string of length 1..6 over the characters that build dot segments, encodings and URL delimiters
  const alphabet = ["a", ".", "/", "%", "2", "e", "?", "#"];
  let checked = 0;
  let accepted = 0;
  const walk = (s: string) => {
    if (s) {
      checked++;
      if (isSafeFilePath(s)) {
        accepted++;
        const u = new URL(`http://storage.test/object/concept-files/S/C/${s}`);
        assert.ok(u.pathname.startsWith("/object/concept-files/S/C/") && !u.search && !u.hash, `${s} -> ${u.pathname}${u.search}${u.hash}`);
      }
    }
    if (s.length < 6) for (const c of alphabet) walk(s + c);
  };
  walk("");
  assert.equal(checked, 299_592);
  assert.ok(accepted > 0);
});
