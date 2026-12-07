// The tool rule that every read-only role's prompt shares.

/**
 * How a read-only role reads. Its call denies compound and program-running
 * shell forms (`claudeReadOnlyPolicy`), and review runs showed reviewers and
 * disprovers spending turns on them, so the rule sends every read to the
 * file tools and names the forms that are denied. A command that the prompt
 * names, such as a disprover's script run, is still allowed.
 */
export const READ_ONLY_TOOLS_RULE =
  "Use the Read, Grep, and Glob tools with absolute paths for every read: a file, a search, or a file list. In the shell, run only read-only Git and the commands this prompt names, one command at a time with absolute paths. The read-only policy denies `cd`, `$(...)` substitutions, loops, `xargs`, process substitutions, redirects such as `2>/dev/null`, `file`, package managers, build and test tools, and inline programs such as `node -e`; a denied command costs a turn and shows nothing.";
