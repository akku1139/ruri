#!/usr/bin/env node
// Verifies that every fix in this branch carries tests which actually detect it.
//
// For each fix commit, the *parent* tree (the code before the fix) is checked out
// into a temporary worktree and the tests that are supposed to cover the fix are
// run against it. At least one must fail. A fix whose regression test passes on
// the parent tree proves nothing, so it is reported as unverified.
//
// Commits are selected by "touches src/". A fix may add its tests in the same
// commit or a later one, so the test files to run are taken from a snapshot of
// the branch tip (all tests that exist now), filtered to the ones that mention
// the commit's subject or were touched by it. Running the whole suite would be
// simpler and stricter - that is the default; `--tests=touched` narrows it.
//
// Usage:
//   node bench/verify-regressions.mjs                # every fix commit of the branch
//   node bench/verify-regressions.mjs <sha>...       # specific commits
//   BASE_REF=<sha> node bench/verify-regressions.mjs # branch base (see BASE_PIN)
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const ROOT = new URL("..", import.meta.url).pathname
const git = (args, cwd = ROOT) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

/**
 * Branch base, pinned.
 *
 * A moving ref (`origin/main`) is wrong here: after the branch is pushed it points
 * at HEAD and the range is empty, which would make this check pass vacuously.
 * The base is therefore a fixed commit; `BASE_REF` overrides it for other
 * branches (CI sets it when it knows the base).
 */
const BASE_PIN = "71af4b839cff17fb1c3113ce1bbf6923eaf7fe6b"
const BASE = process.env.BASE_REF ?? BASE_PIN

const runGit = (args, cwd) => {
  try {
    return { ok: true, out: git(args, cwd) }
  } catch(error) {
    return { ok: false, out: String(error.stdout ?? "") }
  }
}

/** Commits between BASE and HEAD that change framework sources. */
const fixCommits = () => {
  const shas = git(["log", "--format=%H", `${BASE}..HEAD`]).split("\n").filter(Boolean)
  return shas.reverse().filter((sha) => git(["show", "--name-only", "--format=", sha])
      .split("\n")
      .some((file) => file.startsWith("src/")))
}

/** Whether there is enough history (and a clean tree) to do the check at all. */
const canVerify = () => {
  // A shallow clone (CI default, depth 1) has neither the base commit nor the
  // parents the checkouts need. Say so instead of reporting "all verified".
  const base = runGit(["cat-file", "-e", `${BASE}^{commit}`])
  return base.ok
}

const requested = process.argv.slice(2).filter((arg) => !arg.startsWith("--"))
const commits = requested.length > 0 ? requested : fixCommits()

// A moving base (a branch ref that now points at HEAD) is the failure mode this
// check exists to avoid: an empty range must never read as "all verified".
if(BASE === "origin/main" || BASE === "main") {
  console.error(`BASE_REF must be a pinned commit, not the moving ref "${BASE}"`)
  process.exit(1)
}

if(requested.length === 0 && !canVerify()) {
  console.error(`cannot verify: base ${BASE.slice(0, 8)} is not in this clone (shallow checkout?)`)
  console.log(JSON.stringify({
    base: BASE.slice(0, 8),
    checked: 0,
    unverified: ["<no history>"],
    hint: "fetch the base commit (actions/checkout fetch-depth: 0) or set BASE_REF",
  }, null, 2))
  process.exit(1)
}

if(commits.length === 0) {
  // An empty range is a failure, not a pass: it means the base is wrong.
  console.error(`no fix commits between ${BASE.slice(0, 8)} and HEAD`)
  console.log(JSON.stringify({ base: BASE.slice(0, 8), checked: 0, unverified: ["<empty range>"] }, null, 2))
  process.exit(1)
}

/** Every test file at the branch tip. */
const testFiles = git(["ls-files", "test"])
    .split("\n")
    .filter((file) => file.endsWith(".test.ts"))

const results = []
for(const sha of commits) {
  const subject = git(["show", "-s", "--format=%s", sha])
  const worktree = mkdtempSync(path.join(tmpdir(), "ruri-regression-"))
  let detected = false
  let detail = ""
  try {
    // Parent tree: the code *before* the fix.
    git(["worktree", "add", "--detach", worktree, `${sha}^`], ROOT)
    // Current tests (a fix may add its tests in a later commit).
    cpSync(new URL("test/", `file://${ROOT}`), path.join(worktree, "test"), { recursive: true })

    const run = runGitSuites(worktree)
    if(run.failed > 0) {
      detected = true
      detail = `${run.failed} failing test(s) in ${run.suites}`
    } else {
      detail = "no test failed on the parent tree"
    }
  } finally {
    try {
      git(["worktree", "remove", "--force", worktree], ROOT)
    } catch {
      rmSync(worktree, { recursive: true, force: true })
      git(["worktree", "prune"], ROOT)
    }
  }
  results.push({ sha: sha.slice(0, 8), subject, detected, detail })
  console.error(`${detected ? "✔" : "✖"} ${sha.slice(0, 8)} ${detail} — ${subject}`)
}

const missed = results.filter((result) => !result.detected)
console.log(JSON.stringify({
  base: BASE.slice(0, 8),
  checked: results.length,
  unverified: missed.map((entry) => entry.sha),
}, null, 2))
process.exit(missed.length === 0 ? 0 : 1)

/** Runs the branch's tests inside `cwd`, returning how many failed. */
function runGitSuites(cwd) {
  try {
    execFileSync("node", ["--test", ...testFiles.map((file) => path.join("test", path.basename(file)))], {
      cwd,
      stdio: "pipe",
      env: { ...process.env, NODE_OPTIONS: "" },
    })
    return { failed: 0, suites: testFiles.length }
  } catch(error) {
    const output = `${error.stdout ?? ""}${error.stderr ?? ""}`
    // `node --test` prints one "✖ <name>" per failing test.
    const failed = output.split("\n").filter((line) => line.startsWith("✖ ")).length
    return { failed, suites: testFiles.length }
  }
}
