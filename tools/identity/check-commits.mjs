// Checks every commit in a revision range: author and committer must be the
// TradeUp OS identity and the message must pass the check-message rules.
// Each commit is read on its own with NUL-separated fields, so nothing inside
// a message can shift a field or hide a trailer.
// Usage: node tools/identity/check-commits.mjs <range> [more rev-list arguments]
//   On a pull request pass the PR's own base and head shas (<base>..<head>); HEAD
//   on a pull_request event is GitHub's test merge commit, authored by GitHub.
//   The pre-push hook passes "<tip> --not --remotes [<remote tip>]", so only commits
//   new to the remote are checked; a merge of the production branch re-checks nothing.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { checkMessage, identity } = await import(pathToFileURL(join(here, "check-message.mjs")).href);
const revs = process.argv.slice(2);
if (!revs.length) {
  console.error("usage: check-commits.mjs <range> [more rev-list arguments]");
  process.exit(2);
}
const git = (args) => execFileSync("git", args, { encoding: "utf8" });
const shas = git(["rev-list", ...revs]).split("\n").filter(Boolean);
let bad = 0;
for (const sha of shas) {
  const fields = git(["show", "-s", "--format=%an%x00%ae%x00%cn%x00%ce%x00%B", sha]).split("\0");
  const problems = [];
  if (fields.length !== 5) problems.push("unreadable commit record");
  else {
    const [an, ae, cn, ce, message] = fields;
    if (an !== identity.name || ae !== identity.email) problems.push(`author is "${an} <${ae}>"`);
    if (cn !== identity.name || ce !== identity.email) problems.push(`committer is "${cn} <${ce}>"`);
    problems.push(...checkMessage(message, identity));
  }
  if (problems.length) {
    bad++;
    console.error(`${sha.slice(0, 10)} rejected:`);
    for (const p of problems) console.error(`  - ${p}`);
  }
}
if (bad) {
  console.error(`\n${bad} commit(s) violate the identity standard. Expected: ${identity.name} <${identity.email}>.`);
  process.exit(1);
}
console.log(`identity check: ${shas.length} commit(s) ok`);
