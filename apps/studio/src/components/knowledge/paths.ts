/** Studio URL of a concept page. */
export function conceptHref(base: string, path: string): string {
  return `${base}/knowledge/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * Mirrors what the database accepts for a new concept path (concepts_path_check and private.reserved_concept_path):
 * letters, digits, _ . / -; no ".."; no empty or "." segments ("a//b", "a/./b", "a/."); at most 512 characters; and no
 * ending in ".md", "skill" or "index", in any case (normalization strips those, so they would alias another concept).
 * Returns an error message or null.
 */
export function validateConceptPath(path: string): string | null {
  if (!path) return "Path is required";
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(path)) return "Use letters, numbers, _, -, . and / only (start with a letter, number or _)";
  if (path.includes("..")) return "Path cannot contain “..”";
  if (/\.md$/i.test(path)) return "Leave off the .md extension";
  if (/(^|\/)(skill|index)$/i.test(path)) return "A path cannot end in “skill” or “index”: those names are reserved for skill and folder files";
  if (path.length > 512) return "Path can be at most 512 characters";
  if (path.endsWith("/")) return "Path cannot end with /";
  if (path.split("/").some((seg) => seg === "" || seg === ".")) return "Path segments cannot be empty or “.”";
  return null;
}
