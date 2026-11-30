// `kf deploy` outside a clone: the repository files it deploys (supabase/migrations, supabase/functions,
// supabase/config.jsonc) come from the GitHub release tarball of the matching tag, cached under
// $XDG_CACHE_HOME/supaknowledge/source/<tag>. The Supabase CLI then runs through npx, at the version range the
// repository pins, since a downloaded tree has no node_modules.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import type { Env } from "../config.ts";
import { CliError, type FetchFn } from "../context.ts";

export const SOURCE_REPO = "alvarofc/supaknowledge";
/** What `kf deploy` reads from the tree; a directory with all three is a usable source. */
export const SOURCE_PATHS = ["supabase/config.jsonc", "supabase/migrations", "supabase/functions"] as const;
const DEFAULT_SUPABASE_RANGE = "^3.4.0";
const TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const isSourceTree = (dir: string): boolean => SOURCE_PATHS.every((p) => existsSync(join(dir, p)));

/** The nearest directory at or above `start` that is a source tree (a clone's root), like git finds its repository. */
export function findSourceRoot(start: string): string | null {
  for (let d = start; ; d = dirname(d)) {
    if (isSourceTree(d)) return d;
    if (dirname(d) === d) return null;
  }
}

/**
 * The deploy payload build.mjs ships next to dist/kf.js (dist/payload): the supabase/ tree of the release this kf was
 * published from. Null when running from source, where there is none.
 */
export function bundledSource(moduleUrl: string = import.meta.url): string | null {
  const dir = join(dirname(fileURLToPath(moduleUrl)), "payload");
  return isSourceTree(dir) ? dir : null;
}

export function cacheDir(env: Env): string {
  const base = env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache");
  return join(base, "supaknowledge");
}

/** The release tag for this kf: v<version>; development builds have none. */
export function releaseTag(version: string, override?: string): string {
  if (override !== undefined && !override.trim()) throw new CliError("--source needs a release tag, e.g. v0.1.1", { exitCode: 2 });
  const tag = override !== undefined ? override.trim() : `v${version}`;
  if (override === undefined && /-dev$/.test(version)) {
    throw new CliError("this kf is a development build, so there is no release to download", {
      exitCode: 2,
      hint: "run kf deploy from a clone of the supaknowledge repository, pass --dir <clone>, or pick a release with --source v<version>",
    });
  }
  if (!TAG_RE.test(tag)) throw new CliError(`--source must be a release tag like v0.1.1, got "${tag}"`, { exitCode: 2 });
  return tag;
}

/**
 * Files of a .tar.gz, for the subset of tar that `git archive` (GitHub's tarballs) writes: ustar headers, a pax global
 * header, pax extended headers for long paths, and GNU long names. Directories come back with `dir: true`; symlinks
 * and other entry types are skipped.
 */
export interface TarEntry {
  path: string;
  data: Buffer;
  dir?: boolean;
}

export function untarGz(gz: Uint8Array): TarEntry[] {
  const buf = gunzipSync(gz);
  const files: TarEntry[] = [];
  const str = (b: Buffer) => b.toString("utf8").replace(/\0.*$/s, "");
  let off = 0;
  let longName: string | undefined;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    // the header checksum: the byte sum with the checksum field read as spaces
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    const stored = parseInt(str(h.subarray(148, 156)).trim(), 8);
    if (stored !== sum) throw new Error(`bad tar header checksum at byte ${off}`);
    const sizeField = str(h.subarray(124, 136)).trim();
    if (!/^[0-7]*$/.test(sizeField)) throw new Error(`unsupported tar size field at byte ${off}`);
    const size = parseInt(sizeField || "0", 8);
    // the entry's data and its padding to the next 512-byte block must both be present
    if (off + 512 + Math.ceil(size / 512) * 512 > buf.length) throw new Error(`truncated tar entry at byte ${off}`);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = str(h.subarray(345, 500));
    const name = str(h.subarray(0, 100));
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      // pax records: "<len> <key>=<value>\n"
      for (const m of data.toString("utf8").matchAll(/\d+ ([^=]+)=([^\n]*)\n/g)) if (m[1] === "path") longName = m[2];
      continue;
    }
    if (type === "L") {
      longName = str(data);
      continue;
    }
    if (type === "g") continue;
    const path = longName ?? (prefix ? `${prefix}/${name}` : name);
    longName = undefined;
    if (type === "0" || type === "\0" || type === "7") files.push({ path, data: Buffer.from(data) });
    else if (type === "5") files.push({ path: path.replace(/\/+$/, ""), data: Buffer.alloc(0), dir: true });
  }
  return files;
}

/** Writes the tarball's entries under `dest`, dropping the top-level directory GitHub adds. Refuses paths that escape. Returns the number of files. */
export function extractTo(files: TarEntry[], dest: string): number {
  let n = 0;
  for (const f of files) {
    const rel = f.path.split("/").slice(1).join("/");
    if (!rel) continue;
    const target = normalize(join(dest, rel));
    if (!target.startsWith(dest + sep)) throw new CliError(`the release tarball has an unsafe path: ${f.path}`);
    if (f.dir) {
      mkdirSync(target, { recursive: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.data);
    n++;
  }
  return n;
}

/**
 * The supaknowledge tree for `tag`: the cached copy, or the GitHub tarball downloaded and unpacked into the cache.
 * Git does not store empty directories, so supabase/migrations always has files in a release.
 */
export async function releaseSource(opts: { tag: string; env: Env; fetch: FetchFn; note: (m: string) => void; random: () => string }): Promise<{ dir: string; cached: boolean }> {
  const root = join(cacheDir(opts.env), "source");
  const dir = join(root, opts.tag);
  if (isSourceTree(dir)) return { dir, cached: true };
  const url = `https://codeload.github.com/${SOURCE_REPO}/tar.gz/refs/tags/${opts.tag}`;
  opts.note(`Downloading supaknowledge ${opts.tag} from github.com/${SOURCE_REPO}...`);
  let res: Response;
  try {
    res = await opts.fetch(url, { signal: AbortSignal.timeout(120_000) });
  } catch (e) {
    throw new CliError(`could not download supaknowledge ${opts.tag}: ${(e as Error).message}`, { hint: "check the connection, or run kf deploy from a clone of the repository" });
  }
  if (res.status === 404) {
    throw new CliError(`supaknowledge has no release ${opts.tag} on GitHub`, { exitCode: 2, hint: "pick one with --source v<version>, or run kf deploy from a clone of the repository" });
  }
  if (!res.ok) throw new CliError(`could not download supaknowledge ${opts.tag}: HTTP ${res.status}`, { hint: "try again, or run kf deploy from a clone of the repository" });
  let files: TarEntry[];
  try {
    files = untarGz(new Uint8Array(await res.arrayBuffer()));
  } catch (e) {
    throw new CliError(`the download of supaknowledge ${opts.tag} is not a valid .tar.gz: ${(e as Error).message}`);
  }
  // unpack next to the final directory, then rename, so an interrupted download never looks complete
  const staging = join(root, `.${opts.tag}-${opts.random()}`);
  mkdirSync(staging, { recursive: true });
  try {
    extractTo(files, staging);
    if (!isSourceTree(staging)) throw new CliError(`the ${opts.tag} release has no ${SOURCE_PATHS.join(", ")}`, { hint: "pick another release with --source" });
    // publish without ever deleting a directory: a concurrent run that renamed first wins and we use its copy. Something
    // else at that path (not a source tree) is never removed here, since another run could be replacing it at the
    // same moment; the person removes it.
    if (!publish(staging, dir)) {
      if (isSourceTree(dir)) return { dir, cached: true };
      throw new CliError(`${dir} exists but is not a supaknowledge release`, { hint: `remove that directory, then run kf deploy again` });
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { dir, cached: false };
}

/** rename(2) a directory into place; false when the target exists (another process published it first). */
function publish(from: string, to: string): boolean {
  try {
    renameSync(from, to);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOTEMPTY" || code === "EEXIST") return false;
    // Windows reports an existing target as EPERM / EACCES; anywhere, a permission error with no target is real
    if ((code === "EPERM" || code === "EACCES") && existsSync(to)) return false;
    throw e;
  }
}

/** The Supabase CLI version range the tree's package.json pins (devDependencies.supabase). */
export function supabaseRange(dir: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { devDependencies?: Record<string, string> };
    const r = pkg.devDependencies?.supabase?.trim();
    if (r && /^[\^~]?\d+\.\d+\.\d+$/.test(r)) return r;
  } catch {
    /* default */
  }
  return DEFAULT_SUPABASE_RANGE;
}

/**
 * How to run `npx` without a shell (Windows cannot spawn npx.cmd without one): node running npm's npx-cli.js, found
 * next to node, else next to any `npx` on PATH (npm's two layouts: <dir>/node_modules/npm and <dir>/../lib/node_modules/npm).
 * Otherwise the bare `npx` on macOS and Linux, and `cmd.exe /d /c npx` on Windows (`cmdShell`: see cmdArg and rangeForCmd).
 */
export function npxCommand(
  execPath: string,
  exists: (p: string) => boolean = existsSync,
  pathEnv: string = process.env.PATH ?? "",
  platform: NodeJS.Platform = process.platform,
  comSpec: string = process.env.ComSpec || "cmd.exe",
): { cmd: string; args: string[]; cmdShell: boolean } {
  const pathSep = platform === "win32" ? ";" : ":";
  const dirs = [dirname(execPath), ...pathEnv.split(pathSep).filter(Boolean)];
  for (const bin of dirs) {
    for (const cli of [join(bin, "node_modules", "npm", "bin", "npx-cli.js"), join(bin, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js")]) {
      if (exists(cli)) return { cmd: execPath, args: [cli], cmdShell: false };
    }
  }
  // Windows cannot spawn npx.cmd without a shell: go through cmd.exe, whose arguments then need cmdArg / rangeForCmd
  if (platform === "win32") return { cmd: comSpec, args: ["/d", "/c", "npx"], cmdShell: true };
  return { cmd: "npx", args: [], cmdShell: false };
}

/**
 * An argument for `cmd.exe /c npx` (npx.cmd, a batch file that re-parses its arguments, so escaping cannot be done
 * reliably): an argument with spaces is wrapped in quotes by Node and passes through literally; one without spaces
 * must contain no cmd metacharacter, else this throws rather than guess.
 */
export function cmdArg(arg: string): string {
  if (/\s/.test(arg) && !arg.includes('"')) return arg;
  if (/[\^&|<>()%!"]/.test(arg)) {
    throw new CliError(`cannot pass ${JSON.stringify(arg)} through cmd.exe to npx`, {
      hint: "install Node.js with npm next to node.exe (the official installer does), or run kf deploy from a clone after npm install",
    });
  }
  return arg;
}

/** A version range without cmd metacharacters: ^a.b.c (a ≥ 1) as npm's equivalent hyphen range "a.b.c - a", ~a.b.c as "a.b.c - a.b". */
export function rangeForCmd(range: string): string {
  const caret = /^\^([1-9]\d*)\.(\d+)\.(\d+)$/.exec(range);
  if (caret) return `${caret[1]}.${caret[2]}.${caret[3]} - ${caret[1]}`;
  const tilde = /^~(\d+)\.(\d+)\.(\d+)$/.exec(range);
  if (tilde) return `${tilde[1]}.${tilde[2]}.${tilde[3]} - ${tilde[1]}.${tilde[2]}`;
  return range;
}
