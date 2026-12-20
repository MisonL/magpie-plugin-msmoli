// Every test mode this repository runs, in the order CI runs them, so a
// publish from a machine that never saw CI cannot skip one. `npm test` alone
// leaves the ticking clock, the shifted clock and Bun unexercised; each has
// caught a real regression in this project's history.
//
// A mode's exit code is not the whole story. A runner that finds no tests (a
// test file deleted, a `test/` path renamed, a glob that stopped matching)
// exits 0 with a summary of zero, and this gate reported "every mode passed"
// for a suite that had not run: the release went out on nothing. So each
// mode's own summary is read and a floor is enforced, and the two clock modes
// have to report one more test than the plain run — the extra test is the
// mode's own proof that its shim is in effect (test/plugin.test.mjs adds it
// only under that mode). A shim that went inert leaves the counts equal and
// fails here instead of passing as a green mode that tested the plain clock.
//
// Bun is the runtime magpie actually runs plugins on. It is skipped only when
// the binary is missing, and the skip is printed loudly — never silently.

import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync, writeSync } from "node:fs"
import { join, relative } from "node:path"
// The gate's rules and output parsers live in tools/gate-logic.mjs so they
// have tests of their own (test/gate.test.mjs); this file runs the modes.
import {
  MIN_TESTS,
  MIN_PASS,
  FILES,
  PER_FILE,
  MUST_PACK,
  passedOf,
  failedOf,
  skippedOf,
  testsOf,
  cancelledOf,
  probeRan,
  clockMarkers,
  fileVerdict,
  runnerMissing,
  missingPackedImports,
  bunSkipAllowance,
  strayTestFiles,
  strayAtRoot,
  suiteTotal,
} from "./gate-logic.mjs"

const missing = FILES.filter((f) => !existsSync(f))
// writeSync, not process.stdout.write: process.exit below drops whatever the
// pipe has not drained, and a FAILED line nobody sees is a gate that failed
// silently (the 2026-12-16 CI red lost its reason exactly this way).
if (missing.length) {
  writeSync(1, `FAILED: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing; the suite would run short and still pass its floor.\n`)
  process.exit(1)
}
// a test file the folder holds but FILES does not name is held to no floor.
// readdirSync is recursive with withFileTypes (Node 18.17+): node --test walks
// the folder the same way, so a nested file gets its own floor or a refusal.
const testFilesUnder = (dir, base = dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const path = join(dir, e.name)
  return e.isDirectory() ? testFilesUnder(path, base) : [relative(base, path)]
})
{
  // the root is walked too: node --test's discovery starts there, and a stray
  // "zz.test.mjs" beside the suite runs, prints its own rows into the summary
  // and is held to no floor. Only names the runner's own discovery collects
  // are refused at the root — readdirSync's everything would take index.mjs.
  const atRoot = readdirSync(".", { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
  const stray = [...strayTestFiles(testFilesUnder("test")).map((n) => `test/${n}`), ...strayAtRoot(atRoot)]
  if (stray.length) {
    writeSync(1, `FAILED: ${stray.join(", ")} ${stray.length === 1 ? "is" : "are"} not in the gate's FILES; a file outside the per-file floors can lose every test and still pass. Add it to FILES and PER_FILE.\n`)
    process.exit(1)
  }
}

const FAKE_NOW = "1893456000000"
// The clock markers' parsers live in gate-logic.mjs beside the other readings,
// so their two reporter shapes have tests of their own (test/gate.test.mjs).
const modes = [
  { name: "node --test", cmd: "node", args: ["--test"] },
  {
    name: "node --import ./tools/ticking-clock.mjs --test",
    cmd: "node",
    args: ["--import", "./tools/ticking-clock.mjs", "--test"],
    // the mode's own probe test must run: it is the only test that is not in
    // the plain run, and its absence is how an inert shim would hide. Its NAME
    // is what proves it — a count one higher is satisfied by any extra test a
    // stray file in the folder contributes (a decoy *.test.mjs beside the
    // suite was measured passing the gate with the shim inert).
    probe: "the ticking clock shim is in effect for test files",
    probeValue: (out) => clockMarkers.ticking(out),
    expectsExtraTest: true,
  },
  {
    name: "node --test (shifted clock)",
    cmd: "node",
    args: ["--test"],
    env: { MSMOLI_FAKE_NOW: FAKE_NOW },
    probe: "the shifted clock is in effect for this run",
    probeValue: (out) => clockMarkers.shifted(out, FAKE_NOW, new Date(Number(FAKE_NOW) + 8 * 3600e3).toISOString().slice(0, 10)),
    expectsExtraTest: true,
  },
  { name: "bun test", cmd: "bun", args: ["test"], optional: true },
]


let failed = false
let plain = null
// "node" in a mode means this Node, not whichever one PATH finds first: the
// gate is also how the engine floor is checked (a v18 binary running this
// file must run the suite on v18), and a PATH-resolved "node" silently ran
// whatever the PATH had first instead. Bun stays PATH-resolved — it has no
// execPath to inherit. (npm pack below stays PATH "npm": it only lists the
// tarball, and the npm that installs and packs this package is the one that
// runs it.)
const nodeCmd = (cmd) => (cmd === "node" ? process.execPath : cmd)
// The plain environment, with the shifted clock's variable removed: a
// developer shell that exported MSMOLI_FAKE_NOW would turn the plain mode
// into a shifted one (its extra probe then fails the shifted mode's "+1"
// check against a "plain" run that already had one). Modes that set the
// variable themselves put it back below.
const plainEnv = () => {
  if (!("MSMOLI_FAKE_NOW" in process.env)) return process.env
  const env = { ...process.env }
  delete env.MSMOLI_FAKE_NOW
  return env
}
for (const m of modes) {
  const cmd = nodeCmd(m.cmd)
  // Windows has no runnable image for a PATH-resolved "bun" installed as a
  // .cmd wrapper — spawnSync answers EINVAL before anything runs, the same
  // failure npm pack's spawn documents below and works around with a
  // shell. bun's args are plain flags, so a shell has nothing to quote;
  // the node modes stay shell-less (execPath is an absolute path a shell
  // would re-split). A shell also never reports ENOENT for a command it
  // cannot find, so "not installed" is read through runnerMissing
  // (gate-logic.mjs; its unit rows live in gate.test.mjs).
  const shellUsed = process.platform === "win32" && m.cmd === "bun"
  process.stdout.write(`\n$ ${[cmd, ...m.args].join(" ")}${m.env ? "  (env " + Object.keys(m.env).join(",") + ")" : ""}\n`)
  const r = spawnSync(cmd, m.args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    // the gate exists to catch hangs (a FIFO fixture, a lock); a runner that
    // hangs forever is a hang it cannot report
    timeout: 10 * 60 * 1000,
    shell: shellUsed,
    env: { ...plainEnv(), ...(m.env ?? {}) },
  })
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`
  process.stdout.write(out)
  if (m.optional && runnerMissing(r, shellUsed)) {
    process.stdout.write(`SKIPPED: ${m.name}: ${m.cmd} is not installed or not runnable; CI covers this mode.\n`)
    continue
  }
  // the summary is parsed before every failure branch below: the plain run's
  // count is the clock modes' "+1" base, and a plain run that failed — by
  // exit code, a spawn error, or anything else — still has one. Reading it
  // only after those gates left the base null on exactly the measured
  // failure (2026-12-09, load 245: one slow-page CPU assertion in the plain
  // mode; 2026-12-10: the spawn-error branch was still above this block),
  // and the next clock mode filled the base with its own count — failed "no
  // more than the plain run's 1153" against itself, with the message
  // claiming its probe might not have run. The count is evidence either
  // way: the checks below still turn a failed mode away on its own line,
  // and the "+1" check can only turn modes away, so an early base cannot
  // make a green gate. A spawn error leaves `out` empty, the count parsers
  // yield NaN, and every comparison downstream is then false — the mode has
  // already failed on its own line, so nothing can pass on that.
  // exit 0 is not enough: a run that found nothing is not a green suite
  const passed = passedOf(out)
  const skipped = skippedOf(out)
  const present = passed + skipped
  if (plain === null) plain = present
  if (r.error) {
    process.stdout.write(`FAILED: ${m.name}: ${r.error.message}\n`)
    failed = true
    continue
  }
  if (r.status !== 0) {
    process.stdout.write(`FAILED: ${m.name} exited ${r.status}\n`)
    failed = true
    continue
  }
  if (failedOf(out) > 0) {
    process.stdout.write(`FAILED: ${m.name}: the summary names ${failedOf(out)} failing tests.\n`)
    failed = true
    continue
  }
  // a cancelled test is not a passed one: the runner's exit code catches most
  // cancellations, but the summary carries the row and the per-file loop
  // already reads it (fileVerdict's row-total check) — this loop watched only
  // pass/fail/skip. The parser is asserted in test/gate.test.mjs; the loop
  // itself is exercised by every gate run.
  if (cancelledOf(out) > 0) {
    process.stdout.write(`FAILED: ${m.name}: the summary names ${cancelledOf(out)} cancelled tests; a cancelled run did not prove the suite.\n`)
    failed = true
    continue
  }
  if (!Number.isFinite(passed) || present < MIN_TESTS) {
    process.stdout.write(`FAILED: ${m.name}: the summary reports ${Number.isFinite(passed) ? `${present} tests (${passed} passing, ${skipped} skipped)` : "no test count"}, below the ${MIN_TESTS} floor; the suite did not run.\n`)
    failed = true
    continue
  }
  if (passed < MIN_PASS) {
    process.stdout.write(`FAILED: ${m.name}: ${passed} tests passed (${skipped} skipped) against a passing floor of ${MIN_PASS}; a suite whose tests were all switched to skip is not a suite that ran.\n`)
    failed = true
    continue
  }
  if (skipped > 0) {
    process.stdout.write(`${m.name}: ${skipped} test${skipped === 1 ? "" : "s"} skipped by the runner, counted as present; each row's reason is printed above.\n`)
  }
  // Bun runs the whole suite in one process and has its own runtime skips
  // (t.mock.timers missing, a timer spy not visible). The per-file rooms were
  // counted on Node; a Bun that lost those abilities would skip the budget
  // tests and still sit inside MIN_PASS's margin. Its legitimate skips are
  // shaped by the platform: Linux skips the two case-folding-volume tests
  // and the three HOME-rewriting tests (5); macOS runs the pair and skips
  // the three HOME checks (3); Windows skips its POSIX-only set (10). The
  // allowance is the count that platform's Bun actually reports (measured on
  // 1.4.4): one more means an ability was lost. A single number calibrated
  // on macOS failed every ubuntu CI job on 2026-12-16.
  // Bun runs the same four files in one process, so its present count is the
  // suite's own total: the global floor leaves a margin wider than both small
  // files, and the per-file floors are run on Node only. Exact is safe because
  // a skip is counted as present (the platform allowance above covers those).
  if (m.name === "bun test" && present !== suiteTotal()) {
    process.stdout.write(`FAILED: ${m.name}: ${present} tests against the suite's ${suiteTotal()} (${PER_FILE.map((e) => e.min).join("/")}); a file went missing, or the floors were not updated with an addition.\n`)
    failed = true
    continue
  }
  const bunSkips = bunSkipAllowance(process.platform)
  if (m.name === "bun test" && skipped > bunSkips) {
    process.stdout.write(`FAILED: ${m.name}: ${skipped} tests skipped against a Bun allowance of ${bunSkips} on ${process.platform}; a runtime skip the gate counted on Node is silently swallowed here.\n`)
    failed = true
    continue
  }
  if (m.expectsExtraTest && present <= plain) {
    process.stdout.write(`FAILED: ${m.name}: ${present} tests, no more than the plain run's ${plain}; the mode's own probe did not run, so its clock shim may be inert.\n`)
    failed = true
  }
  // the count is a weak proof on its own: a stray *.test.mjs in the folder is
  // collected by `node --test` and clears the "+1" without the probe running.
  // The probe test's own name has to appear in this mode's output.
  if (m.probe && !probeRan(out, m.probe)) {
    process.stdout.write(`FAILED: ${m.name}: the mode's probe test ${JSON.stringify(m.probe)} did not run; its clock shim may be inert.\n`)
    failed = true
  }
  if (m.probe && m.probeValue && !m.probeValue(out)) {
    process.stdout.write(`FAILED: ${m.name}: the mode's probe did not print the clock value only its shim produces; the probe's body or the shim was changed.\n`)
    failed = true
  }
}

// Each file, alone: a file that is there but truncated still clears the global
// floor, and the runner's summary does not say which file a count came from.
// The three files are independent (none imports another), so running one is
// the same suite CI runs for it, and the count is the file's own.
for (const entry of PER_FILE) {
  const { file, min } = entry
  process.stdout.write(`\n$ node --test ${file}\n`)
  const r = spawnSync(process.execPath, ["--test", file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60 * 1000, env: plainEnv() })
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`
  if (r.error) {
    process.stdout.write(`FAILED: ${file}: ${r.error.message}\n`)
    failed = true
    continue
  }
  const passed = passedOf(out)
  const skipped = skippedOf(out)
  const present = passed + skipped
  if (failedOf(out) > 0) {
    // the run's own output, so the failing test is named: this branch used to
    // answer with the count alone, and a one-off red left nothing to look at
    process.stdout.write(out)
    process.stdout.write(`FAILED: ${file}: the summary names ${failedOf(out)} failing tests.\n`)
    failed = true
    continue
  }
  if (r.status !== 0) {
    process.stdout.write(out)
    process.stdout.write(`FAILED: ${file} exited ${r.status}\n`)
    failed = true
    continue
  }
  // the counts and the critical names are one verdict (tools/gate-logic.mjs);
  // its boundary cases are asserted in test/gate.test.mjs
  const reasons = fileVerdict(
    { passed, skipped, present, tests: testsOf(out), failed: failedOf(out), cancelled: cancelledOf(out) },
    entry,
    process.platform,
    (name) => probeRan(out, name),
  )
  if (reasons.length) {
    for (const reason of reasons) process.stdout.write(`FAILED: ${file}: ${reason}\n`)
    failed = true
    continue
  }
  process.stdout.write(`${file}: ${passed} passing${skipped ? `, ${skipped} skipped` : ""}, floor ${min}.\n`)
}

// --ignore-scripts: this package's own "prepack" script runs this file, and
// `npm pack` runs prepack — without the flag the pack spawns a prepublish that
// spawns a pack, each level a full suite deep. (Measured by the reviewer: the
// lifecycle reproduced nested depths 0, 1 and 2 before the run was cut.)
process.stdout.write("\n$ npm pack --dry-run --json --ignore-scripts\n")
{
  // On Windows npm is a .cmd, and Node (18.20.2+ / 20.12+) refuses to spawn
  // one without a shell, so a local release from Windows failed here with
  // EINVAL. The args are plain flags; a shell has nothing to quote. CI runs
  // this file on ubuntu only, which is why the failure never showed there.
  const r = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 10 * 60 * 1000,
    shell: process.platform === "win32",
  })
  let files = null
  try {
    const parsed = JSON.parse(r.stdout ?? "")
    // npm's dry run answers an array on some versions and an object keyed by
    // the package name on others; both carry one entry with the file list
    const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed ?? {})[0]
    files = entry?.files?.map((f) => f.path) ?? null
  } catch {}
  if (r.error || r.status !== 0 || !Array.isArray(files)) {
    process.stdout.write(`FAILED: npm pack --dry-run: ${r.error?.message ?? `exit ${r.status}`}; the tarball's file list could not be read.\n`)
    failed = true
  } else {
    const missing = MUST_PACK.filter((f) => !files.includes(f))
    const stray = files.filter((f) => !MUST_PACK.includes(f))
    if (missing.length || stray.length) {
      process.stdout.write(`FAILED: the tarball would ${missing.length ? `miss ${missing.join(", ")}` : ""}${missing.length && stray.length ? " and " : ""}${stray.length ? `carry ${stray.join(", ")}` : ""}.\n`)
      failed = true
    } else {
      // the exact set says which files are there, not that they can be
      // loaded: a new internal module is absent from `files`, the set still
      // matches, and the published package fails on its first import.
      // the package's declared dependencies are the registry's to carry; the
      // scan refuses a bare specifier nothing declares (this package has none)
      const declared = (() => {
        try {
          const pkg = JSON.parse(readFileSync("package.json", "utf8"))
          return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})])
        } catch {
          return new Set()
        }
      })()
      const unclosed = missingPackedImports(files, readFileSync, declared)
      if (unclosed.length) {
        process.stdout.write(`FAILED: the tarball would miss ${unclosed.map((u) => u.target).join(", ")} (imported by ${[...new Set(unclosed.map((u) => u.file))].join(", ")}).\n`)
        failed = true
      } else {
        process.stdout.write(`tarball packs ${files.length} files: ${MUST_PACK.join(", ")} and no test or tooling file.\n`)
      }
    }
  }
}

if (failed) {
  process.stdout.write("\nprepublish: at least one mode failed; nothing was published.\n")
  // exitCode, not process.exit(1): the modes' output is buffered on a pipe
  // and process.exit discards whatever has not drained yet — the 2026-12-16
  // CI failure lost every FAILED line and the reason for the red job.
  process.exitCode = 1
} else {
  process.stdout.write("\nprepublish: every mode passed.\n")
}
