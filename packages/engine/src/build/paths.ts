// Matching the paths that a build plan and its roles name: owned files, test
// paths, and role permission paths.
import { globToRegExp } from "../policy/glob.js";

/**
 * True when a build path is a glob: it has `*`, `?`, or a `{a,b}` group.
 * Brackets don't make a glob, since frameworks name folders such as
 * `app/[slug]`.
 */
export function isPathGlob(path: string): boolean {
  return /[*?{]/.test(path);
}

/**
 * Returns a test for repository-relative paths that `entries` cover. A path
 * matches an entry with the same text, and a glob entry as a pattern in
 * which `[` and `]` stand for themselves.
 */
export function pathMatcher(entries: readonly string[]): (path: string) => boolean {
  const exact = new Set(entries);
  const patterns = entries
    .filter((entry) => isPathGlob(entry))
    .map((glob) => globToRegExp(glob, { classes: false }));
  return (path) => exact.has(path) || patterns.some((re) => re.test(path));
}

/** A relative path with a directory and an extension, such as `test/api/routes.test.ts`. */
const PATH_TOKEN = /(?:[\w.@[\]-]+\/)+[\w.@[\]-]*\.[A-Za-z]\w*/g;

/** The prefix of a line from a recursive workspace run, such as `packages/server test: `. */
const PACKAGE_PREFIX = /^([\w.@-]+(?:\/[\w.@-]+)*) [\w:.-]+: /;

/**
 * The repository paths that a line of command output can name, with the
 * worktree at `root`: each path-like token, and the token under the package
 * directory of a recursive run's line prefix.
 */
export function namedPaths(text: string, root: string): string[] {
  const plain = text.split(`${root}/`).join("");
  const dir = PACKAGE_PREFIX.exec(plain)?.[1];
  return [
    ...new Set(
      [...plain.matchAll(PATH_TOKEN)].flatMap(([token]) => {
        const path = token.replace(/^(?:\.\/)+/, "");
        return dir && !path.startsWith(`${dir}/`) ? [path, `${dir}/${path}`] : [path];
      }),
    ),
  ];
}
