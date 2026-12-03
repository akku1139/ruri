#!/usr/bin/env node
// Verifies that every fix in this branch carries a test which actually detects
// it: for each commit that touches src/, the parent tree is checked out into a
// temporary worktree, the *current* tests are run against it, and at least one
// test must fail. A fix whose regression test passes on the parent tree is a
// test that proves nothing.
//
// Usage:
//   node bench/verify-regressions.mjs            # every fix commit
//   node bench/verify-regressions.mjs <sha>...   # specific commits
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const ROOT = new URL("..", import.meta.url).pathname
const git = (args, cwd = ROOT) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

// Branch base: the commit the fixes start from. CI can pin it explicitly;
// locally the last merge-base with the upstream branch is the sane default.
const BASE = process.env.BASE_REF ?? "origin/main"

/** Commits on this branch that change framework sources. */
const fixCommits = () => {
  const shas = git(["log", "--format=%H", `${BASE}..HEAD`]).split("\n").filter(Boolean)
  return shas.reverse().filter((sha) => {
    const files = git(["show", "--name-only", "--format=", sha]).split("\n").filter(Boolean)
    // A "fix" is a commit that changes src/ and a test.
    return files.some((file) => file.startsWith("src/")) && files.some((file) => file.startsWith("test/"))
  })
}

const requested = process.argv.slice(2)
const commits = requested.length > 0 ? requested : fixCommits()
if(commits.length === 0) {
  // Nothing to verify (e.g. already-merged branch): this is not a failure.
  console.log(JSON.stringify({ checked: 0, unverified: [] }, null, 2))
  process.exit(0)
}

const results = []
for(const sha of commits) {
  const subject = git(["show", "-s", "--format=%s", sha])
  const worktree = mkdtempSync(path.join(tmpdir(), "ruri-regression-"))
  let detected = false
  let detail = ""
  try {
    // Parent tree (the code *before* the fix) plus the current tests.
    git(["worktree", "add", "--detach", worktree, `${sha}^`], ROOT)
    // Overlay the tests from the fix commit.
    const testFiles = git(["show", "--name-only", "--format=", sha]).split("\n")
        .filter((file) => file.startsWith("test/") && file.endsWith(".ts"))
    for(const file of testFiles) {
      const content = execFileSync("git", ["show", `${sha}:${file}`], { cwd: ROOT, encoding: "utf8" })
      execFileSync("bash", ["-c", `mkdir -p "$(dirname '${file}')" && cat > '${file}'`], {
        cwd: worktree,
        input: content,
      })
    }
    try {
      execFileSync("node", ["--test", ...testFiles], { cwd: worktree, stdio: "pipe" })
      detail = "no test failed on the parent tree"
    } catch(error) {
      detected = true
      const output = String(error.stdout ?? "")
      const failed = output.split("\n").filter((line) => line.startsWith("✖ ")).length
      detail = `${failed} failing test(s)`
    }
  } finally {
    // Remove the git metadata too, or every run leaves a prunable worktree.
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
console.log(JSON.stringify({ checked: results.length, unverified: missed.map((m) => m.sha) }, null, 2))
process.exitCode = missed.length === 0 ? 0 : 1
