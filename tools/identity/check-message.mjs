// Checks one commit message, or a pull request's title and body, against tools/identity/identity.json.
// Usage: node tools/identity/check-message.mjs [--commit-msg] <message-file>
//   --commit-msg   the file is git's COMMIT_EDITMSG: lines starting with "#" are git's own comments and are skipped,
//                  and so is everything below git's scissors line (the staged diff that "git commit -v" shows).
//                  Without the flag every line counts (a "#" heading in a pull request body is still text).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const identity = JSON.parse(readFileSync(join(here, "identity.json"), "utf8"));

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function checkMessage(message, rules = identity, { commitEditor = false } = {}) {
  const problems = [];
  const body = commitEditor
    ? message
        .split(/^# -+ >8 -+$/m)[0]
        .split("\n")
        .filter((l) => !l.startsWith("#"))
        .join("\n")
    : message;
  for (const t of rules.bannedTrailers) {
    const re = new RegExp(`^${escapeRe(t)}:`, "im");
    if (re.test(body)) problems.push(`banned trailer "${t}:"`);
  }
  for (const term of rules.bannedTerms) {
    const re = new RegExp(`(^|[^a-z0-9])${escapeRe(term)}([^a-z0-9]|$)`, "i");
    if (re.test(body)) problems.push(`banned term "${term}"`);
  }
  return problems;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const commitEditor = args.includes("--commit-msg");
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) {
    console.error("usage: check-message.mjs [--commit-msg] <message-file>");
    process.exit(2);
  }
  const problems = checkMessage(readFileSync(file, "utf8"), identity, { commitEditor });
  if (problems.length) {
    console.error("commit message rejected (identity standard):");
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
}
