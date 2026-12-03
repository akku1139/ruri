#!/usr/bin/env node
// Proves that each fix in this branch is covered by a test that actually detects
// it - per fix, not "some test failed somewhere".
//
// For every commit between the branch base and HEAD that changes `src/`:
//   1. collect the tests whose *name* appears for the first time in that commit
//      (the regression test(s) the fix introduced);
//   2. check out the parent tree (the code before the fix) into a worktree and
//      run only those tests against it;
//   3. require at least one of them to fail.
//
// A fix that adds no test fails the check, and so does a fix whose test passes on
// the broken code - both mean the test proves nothing.
//
// Fixes whose test arrived in a later commit can be mapped explicitly with the
// FIX_TESTS manifest below (per-fix test names), which is checked, not assumed.
//
// Usage:
//   node bench/verify-regressions.mjs                # whole branch
//   node bench/verify-regressions.mjs <sha>...       # specific commits
//   BASE_REF=<sha> node ...                          # override the pinned base
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const ROOT = new URL("..", import.meta.url).pathname
const run = (args, cwd = ROOT) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
const tryRun = (cmd, args, cwd, input) => {
  try {
    return { ok: true, out: execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], input }) }
  } catch(error) {
    return { ok: false, out: `${error.stdout ?? ""}${error.stderr ?? ""}` }
  }
}

/**
 * Branch base, pinned.
 *
 * A moving ref (origin/main) is wrong here: after a push it points at HEAD, the
 * range is empty, and the check would report success without checking anything.
 */
const BASE_PIN = "71af4b839cff17fb1c3113ce1bbf6923eaf7fe6b"
const BASE = process.env.BASE_REF ?? BASE_PIN

if(BASE === "origin/main" || BASE === "main" || BASE === "HEAD") {
  console.error(`BASE_REF must be a pinned commit, not the moving ref "${BASE}"`)
  process.exit(1)
}
if(!tryRun("git", ["cat-file", "-e", `${BASE}^{commit}`], ROOT).ok) {
  console.error(`cannot verify: base ${BASE.slice(0, 8)} is not in this clone (shallow checkout?)`)
  console.log(JSON.stringify({ base: BASE.slice(0, 8), checked: 0, unverified: ["<no history>"] }, null, 2))
  process.exit(1)
}

/**
 * Fixes whose regression test landed in a later commit (the test name did not
 * exist yet when the fix was written). Keyed by commit subject prefix; the test
 * is still run against the parent tree, so this is a locator, not an excuse.
 */
const FIX_TESTS = {
  "fix(router): do not re-insert the node a route already mounted": [
    "the node a route already mounted is not re-inserted",
  ],
}

/** Test names declared at the branch tip, with the commit that first added each. */
const testIndex = () => {
  const entries = []
  const files = run(["ls-files", "test"]).split("\n").filter((file) => file.endsWith(".test.ts"))
  for(const file of files) {
    const source = readFileSync(path.join(ROOT, file), "utf8")
    for(const match of source.matchAll(/^\s*test\(\s*(?:"([^"]+)"|'([^']+)'|`([^`]+)`)/gm)) {
      const name = match[1] ?? match[2] ?? match[3]
      // First commit that introduced this exact test declaration.
      const introduced = run(["log", "--format=%H", "--reverse", "-S", `test("${name}"`, "--", file])
          .split("\n")
          .filter(Boolean)[0]
      entries.push({ name, file, introduced })
    }
  }
  return entries
}

const entries = testIndex()
if(process.env.DEBUG_VERIFY === "1") {
  console.error("entries:", entries.length, "for be8d58f:", entries.filter((entry) => entry.introduced?.startsWith("be8d58f")).map((entry) => entry.name))
}
const shaOf = (subjectPrefix) => {
  const found = run(["log", "--format=%H", "--grep", subjectPrefix, `${BASE}..HEAD`]).split("\n").filter(Boolean)
  return found[0]
}
const testsFor = (sha) => {
  const subject = run(["show", "-s", "--format=%s", sha])
  const own = entries.filter((entry) => entry.introduced === sha)
  if(own.length > 0) {
    return own
  }
  for(const [prefix, names] of Object.entries(FIX_TESTS)) {
    if(subject.startsWith(prefix)) {
      const mappedSha = shaOf(prefix)
      if(mappedSha !== undefined && /^[0-9a-f]{40}$/.test(mappedSha)) {
        // Locate the test by name regardless of which commit declared it.
        return entries.filter((entry) => names.includes(entry.name))
      }
    }
  }
  return []
}

/** Accepts abbreviated shas the way git does. */
const resolveSha = (value) => run(["rev-parse", "--verify", `${value}^{commit}`])

const requested = process.argv.slice(2).filter((arg) => !arg.startsWith("--")).map(resolveSha)
const commits = requested.length > 0
    ? requested
    : run(["log", "--format=%H", `${BASE}..HEAD`]).split("\n").filter(Boolean).reverse()
        .filter((sha) => run(["show", "--name-only", "--format=", sha]).split("\n").some((file) => file.startsWith("src/")))

if(commits.length === 0) {
  console.error(`no fix commits between ${BASE.slice(0, 8)} and HEAD`)
  console.log(JSON.stringify({ base: BASE.slice(0, 8), checked: 0, unverified: ["<empty range>"] }, null, 2))
  process.exit(1)
}

const results = []
for(const sha of commits) {
  const subject = run(["show", "-s", "--format=%s", sha])
  const own = testsFor(sha)
  if(own.length === 0) {
    results.push({ sha: sha.slice(0, 8), subject, detected: false, detail: "no regression test" })
    console.error(`✖ ${sha.slice(0, 8)} no regression test — ${subject}`)
    continue
  }

  const worktree = mkdtempSync(path.join(tmpdir(), "ruri-regression-"))
  let detected = false
  let apiOnly = false
  let detail = ""
  try {
    run(["worktree", "add", "--detach", worktree, `${sha}^`])
    // The current test tree (the fix may share a file with later changes).
    cpSync(path.join(ROOT, "test"), path.join(worktree, "test"), {
      recursive: true,
      filter: (source) => !source.includes("node_modules"),
    })
    const files = [...new Set(own.map((entry) => entry.file))]
    // Run only the files that hold this fix's tests, and require one of *its own*
    // tests to fail - not merely "something in the suite failed".
    const executed = tryRun("node", ["--test", ...files], worktree)
    const failed = new Set([...executed.out.matchAll(/^✖ (.+?) \(/gm)].map((match) => match[1]))
    const ownFailed = own.filter((entry) => failed.has(entry.name))
    // A file that cannot even load on the parent tree proves *something* - the fix
    // introduced an API the test imports - but it does not prove the test detects
    // the bug. Reported separately (`apiOnly`) so a run cannot claim per-fix
    // regression coverage it does not have.
    const unloadableFiles = [...new Set(own.filter((entry) => failed.has(entry.file)).map((entry) => entry.file))]
    detected = ownFailed.length > 0
    detail = ownFailed.length > 0
        ? `own test(s) failed: ${ownFailed.map((entry) => entry.name).join(", ")}`
        : unloadableFiles.length > 0
            ? `only an API check (test file cannot load on the parent tree): ${unloadableFiles.join(", ")}`
            : `own test(s) passed on the parent tree: ${own.map((entry) => entry.name).join(", ")}`
    apiOnly = ownFailed.length === 0 && unloadableFiles.length > 0
  } finally {
    try {
      run(["worktree", "remove", "--force", worktree])
    } catch {
      rmSync(worktree, { recursive: true, force: true })
      run(["worktree", "prune"])
    }
  }
  results.push({ sha: sha.slice(0, 8), subject, detected, apiOnly, detail })
  console.error(`${detected ? "✔" : "✖"} ${sha.slice(0, 8)} ${detail}`)
}

const missed = results.filter((result) => !result.detected)
const apiOnlyResults = results.filter((result) => result.apiOnly)
console.log(JSON.stringify({
  base: BASE.slice(0, 8),
  checked: results.length,
  // Each fix's own test must FAIL on the parent tree.
  regressions: results.length - apiOnlyResults.length,
  // Proven only by "the test cannot load there": the API is new, the assertion
  // was never evaluated against the buggy code.
  apiOnly: apiOnlyResults.map((entry) => `${entry.sha} ${entry.subject}`),
  unverified: missed.map((entry) => `${entry.sha} ${entry.subject}`),
}, null, 2))
process.exit(missed.length === 0 ? 0 : 1)
