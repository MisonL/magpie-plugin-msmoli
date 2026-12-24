// The publish gate's rules and parsers, kept apart from the runner so they
// have tests of their own (test/gate.test.mjs). The gate around this file
// spawns every mode and reads its output; the reading is what this module
// does, and it is the part that fails silently when it drifts — the gate's
// first two holes (a per-file floor one below the count, a skip allowance
// nobody spent) were both here, and neither was covered by a test.

// Today's suite is 1352 tests: all of them run on a case-folding volume, and
// two case-folding checks skip by design on a case-sensitive one (Linux CI),
// so a full run there is 1350 passing and 2 skipped. The floor leaves room
// for a legitimate consolidation while still catching a vanished
// plugin or sync file.
// The count is what the runner reports present — passing plus skipped — because
// a conditional skip (bun's cached homedir, a platform without symlinks) is a
// test that exists and says why it declined, not one that went missing.
// (Keep this number current: a stale one reads as a suite that shrank. It sat
// at 600 while the comment said 726, so about 160 tests could have gone
// missing — most of one test file — with the gate still green.)
import { readFileSync } from "node:fs"
import { builtinModules } from "node:module"
import { posix } from "node:path"

export const MIN_TESTS = 1352
// Present is not the same as run. Counting skips as present is right for a
// conditional skip, and wrong for a file whose tests were all switched to
// `skip`: measured, three stub files of 580/359/7 skipped tests beside the two
// probes printed "every mode passed" with 0 passing on Node 24. So the floor
// has a second, passing-only bound: today's 1352 minus a margin wider than any
// one run's legitimate skips — a Windows node run spends 13 (9 in
// test/sync.test.mjs, 4 in test/plugin.test.mjs, the POSIX-only fixtures) and
// Bun on Windows 10, so a 9-test margin failed a green Windows suite.
export const MIN_PASS = 1338

// The count floor alone does not say which file a loss came from, and it
// stops naming the culprit once the other files grow: at today's floor a
// missing plugin or sync file drops the total below 1156 and fails, but the
// report reads "the suite did not run" — a truncated file that grew elsewhere
// can slide by, and removing one of the smaller two only trips that file's
// own floor below. The four files are named here so a publish cannot go out
// with one of them short, and the failure names it. (Measured at the old
// floor of 700: with test/style.test.mjs deleted the gate printed "every
// mode passed".)
export const FILES = ["test/plugin.test.mjs", "test/sync.test.mjs", "test/style.test.mjs", "test/gate.test.mjs"]

// Present is not the same as intact: a file truncated by a bad merge to its
// first test still clears the global floor. Measured on the 768-test suite,
// with test/style.test.mjs trimmed from 7 tests to 1 the gate printed "every
// mode passed" at 762 — the line-ending, trailing-whitespace and indentation
// checks had silently gone, and the publish went out on a suite missing a
// file's worth of guards. So each file is also run on its own and held to a
// floor of its own. The numbers are today's counts (805 / 517 / 8 / 22); keep them
// current the way MIN_TESTS is. Each count is passing plus skipped, for the
// same reason the global floor is — but a blanket skip allowance is exactly
// the hole this gate had: a per-file `pass` floor one below the count let any
// single test skip on every platform, and measured, with `keyChainSpan`
// disabled and its only test switched to `test.skip`, every check still
// passed. So a file's skips are capped per platform where a conditional skip
// is legitimate (test/sync.test.mjs: the two case-folding checks, which need
// a case-folding volume), the passing floor is derived from what is left, and
// a short list of critical tests is required by name — a skipped or renamed
// one fails the gate no matter what the counts say.
export const SKIP_ROOM = {
  // win32: the named pipe, the four SIGTERM checks (a POSIX shell and signal),
  // the mode-000 folder (chmod is a no-op on NTFS, so the fixture stays
  // readable and the test declines), the two symlink checks (a symlinked
  // script and a second spelling of a path), which need a privilege the
  // runner may not have, and the two launcher-script checks (their fake
  // magpie is a shell script, which CreateProcess cannot run)
  "test/sync.test.mjs": { linux: 2, win32: 10 },
  // the two mkfifo checks and the mode-000 file (chmod is a no-op on NTFS, so
  // the fixture stays readable and the test declines), and the socket check
  // (a unix socket at a filesystem path does not exist there)
  "test/plugin.test.mjs": { win32: 4 },
  // gate.test.mjs has no conditional skips
  "test/gate.test.mjs": {},
}
export const MUST_RUN = {
  "test/sync.test.mjs": [
    // the only test that covers keyChainSpan, the round-10 cut arm
    "a front-led key cut by bare middots stays one mask on the terminal",
  ],
  "test/plugin.test.mjs": [
    // the sentence guard on the card, both readings
    "a CamelCase sentence is text, not a key cut by its spaces",
    // the budget clock is read off the high-water mark, not the wall clock
    "a request's budget is read off the high-water clock, not the wall clock",
  ],
  "test/style.test.mjs": [
    // the two format guards whose silent loss the per-file floor was added for
    "every JS, JSON and YAML file is LF, with no CR anywhere",
    "no JS, JSON or YAML file has trailing whitespace on a line",
  ],
}
export const PER_FILE = [
  { file: "test/plugin.test.mjs", min: 805 },
  { file: "test/sync.test.mjs", min: 517 },
  { file: "test/style.test.mjs", min: 8 },
  // the gate's own parsers are as load-bearing as the suite they guard: a
  // gate.test.mjs trimmed or switched to skips must not publish either
  { file: "test/gate.test.mjs", min: 22 },
]
// A floor below today's count lets a file lose tests on its way to a
// publish and still pass: the floors used to be 430/280/5 against
// 574/353/7, and 144 plugin tests, 73 sync tests and the style file's
// last two guards could have gone out unnoticed. Each floor is today's
// count; a legitimate consolidation updates the count and the floor
// together.
export const suiteTotal = (files = PER_FILE) => files.reduce((n, e) => n + e.min, 0)
// A test file the suite's folder holds but FILES does not name runs in the
// mode loop (and clears the global floor) while being held to no floor of its
// own: every test in it could be switched to skip and the gate would pass. The
// gate refuses to start when the folder and FILES disagree. `names` are paths
// RELATIVE to test/ — a recursive readdir — because node --test walks the
// folder recursively and collects .test.mjs, .js, .mjs and .cjs at every
// depth. Reading only direct .test.mjs names let a helpers/fixture.mjs or a
// sub/extra.test.mjs run with no floor of its own (measured: a .mjs with no
// `test` in its name is still collected and reported as its own test file).
export const strayTestFiles = (names, files = FILES) =>
  names.filter(
    (n) =>
      typeof n === "string" &&
      /\.(?:test\.)?(?:js|mjs|cjs|ts|mts|cts)$/.test(n) &&
      !files.includes(`test/${n.replace(/\\/g, "/")}`),
  )

// the names node --test collects by its own default discovery. Measured on
// Node 24 with eleven candidate names, ten were collected — "*.test.<ext>",
// "test-*.<ext>" and "*-test.<ext>" in every spelling the runtime can run
// (.js/.mjs/.cjs, and the TS ones a type-stripping runtime adds); only a plain
// "ii.mjs" was left. The walk starts at the repository root, so a stray
// "zz.test.mjs" beside the suite is collected and held to no floor: this scan
// is the root's own files, because a name under test/ has strayTestFiles.
export const NODE_TEST_FILE = /^(?:.+\.test|.+-test|test-.+)\.(?:js|mjs|cjs|ts|mts|cts)$/
export const strayAtRoot = (names) => names.filter((n) => typeof n === "string" && NODE_TEST_FILE.test(n))

// What npm would actually publish, not what the working tree holds. The suite
// runs from the checkout; the tarball is built from `files`, and a whitelist
// edited wrong publishes a package without the file the tests ran against (or
// with the tests and the tooling in it). npm's own dry run is the only thing
// that reads the same list the registry upload will.
// The tarball is an exact set, not a list of musts: package.json's `files`
// plus the file npm always adds is the whole package. A blacklist let a
// `files` entry added by a bad merge ship an internal note — measured, a
// sixth file passed every check and the tarball was called clean.
export const MUST_PACK = ["package.json", "index.mjs", "bin/sync.mjs", "README.md", "LICENSE"]

// missingPackedImports answers the relative imports a packed file makes that
// the tarball does not carry. The exact-set check only proves the five known
// files are the whole package: a new internal module imported by index.mjs
// is simply not in `files`, so the tarball matches MUST_PACK and fails the
// moment it is imported. The check reads the packed sources themselves.
// a module a packed source loads, as the spellings a JS source uses: an
// import/export statement's `from "…"`, a side-effect import's own
// `import "…"`, and a dynamic `import("…")`. The statement forms are
// anchored to a line start with `import`/`export` on it and stay on their
// line — a broad `from "…"` matched a comment's own words ("knows" from
// "there are no sign-ins yet"), and a cross-line window grabbed whatever
// string came next. (A statement written across lines is not read: every
// import in the packed sources is one line, and an addition here is meant to
// look like them.)
export const IMPORT_STATIC = /(?:^|\n)[ \t]*(?:import|export)\b[^"'`\n]*\bfrom\s*["'`]([^"'`]+)["'`]/g
export const IMPORT_SIDE = /(?:^|\n)[ \t]*import\s*["'`]([^"'`]+)["'`]/g
export const IMPORT_DYNAMIC = /\bimport\s*\(\s*["'`]([^"'`]+)["'`]/g
// a module loaded through a require created at runtime, or through an import
// with a computed specifier, is a load this scan cannot resolve: the tarball
// is an exact set, so it is refused rather than discovered at the consumer's
// first run. The patterns match the calls, not their arguments.
const CREATE_REQUIRE = /\bcreateRequire\s*\(/
const COMPUTED_IMPORT = /\bimport\s*\(\s*([^"'`\s][^)]*)\)/
export function missingPackedImports(files, read = readFileSync, declared = new Set(), builtins = builtinModules) {
  const set = new Set(files)
  const builtin = new Set(builtins)
  const missing = []
  for (const file of files.filter((f) => f.endsWith(".mjs"))) {
    let source
    try {
      source = String(read(file, "utf8"))
    } catch {
      continue
    }
    const specs = [...source.matchAll(IMPORT_STATIC), ...source.matchAll(IMPORT_SIDE), ...source.matchAll(IMPORT_DYNAMIC)]
      .sort((a, b) => a.index - b.index)
      .map((m) => m[1])
    for (const spec of specs) {
      // a relative template specifier ("import(`./${name}.mjs`)") names no
      // file this gate can check: the tarball is an exact set, so a packed
      // source that can load a module the set does not carry is refused here
      // rather than at the consumer's first run
      if (spec.startsWith(".")) {
        if (spec.includes("${")) {
          missing.push({ file, spec, target: spec })
          continue
        }
        const target = posix.normalize(posix.join(posix.dirname(file), spec))
        if (!set.has(target)) missing.push({ file, spec, target })
        continue
      }
      // a bare specifier is the runtime's builtin, the tarball's declared
      // dependency, or a module the tarball cannot carry (this package
      // declares none): the relative-only scan never looked at it
      if (spec.includes("${")) {
        missing.push({ file, spec, target: spec })
        continue
      }
      const bare = spec.replace(/^node:/, "")
      if (builtin.has(bare)) continue
      const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]
      if (!declared.has(pkg)) missing.push({ file, spec, target: pkg })
    }
    if (CREATE_REQUIRE.test(source)) missing.push({ file, spec: "createRequire", target: "a module loaded through createRequire" })
    const computed = source.match(COMPUTED_IMPORT)
    if (computed) missing.push({ file, spec: `import(${computed[1].trim()})`, target: "a module loaded through a computed import" })
  }
  return missing
}

// the runner's own summary, whichever one wrote it: Node 24's reporter prints
// "ℹ pass 676", Node 18 and 22 print the TAP form "# pass 676", and Bun prints
// " 676 pass". Node 18 is the engine floor in package.json, so a summary this
// could not read was a gate that passed on a count it never had.
// The LAST summary line, not the first: a stray test file beside the suite is
// collected by `node --test` too, and anything it prints — even a line that
// looks like the runner's own "ℹ pass 999" — arrives before the runner's
// summary. Reading the first match let that line stand in for the count
// (measured: a decoy *.test.mjs printing the summary cleared the floor).
// ...and the last summary line of ANY form in output order, not the last of
// each form: a decoy printing Bun's " 999 pass" ahead of the runner's own
// "ℹ pass 3" stood in for the count when the forms were collected per format
export const SUMMARY_PASS = [/^ℹ pass (\d+)$/, /^# pass (\d+)$/, /^\s*(\d+) pass$/]
export const SUMMARY_FAIL = [/^ℹ fail (\d+)$/, /^# fail (\d+)$/, /^\s*(\d+) fail$/]
export const lastSummary = (out, forms) => {
  let seen = NaN
  for (const line of out.split("\n")) {
    for (const form of forms) {
      const m = form.exec(line)
      if (m) seen = Number(m[1])
    }
  }
  return seen
}
export const passedOf = (out) => lastSummary(out, SUMMARY_PASS)
// and a zero-fail line beside it: exit 0 is the runner's word, but a summary
// that names a failure is the gate's own evidence either way. Bun writes
// " 1 fail", Node writes "ℹ fail 1" and the TAP form "# fail 1"
export const failedOf = (out) => lastSummary(out, SUMMARY_FAIL) || 0
// A skip is a test that is present and declines for this runtime, with its
// reason printed in the output — bun caches homedir(), so the test that points
// HOME at a temp folder skips there and the run reports one skip beside its
// passing count. A pass-only floor of exactly today's count failed that
// healthy run (it read one below the floor), so the floor counts what the
// runner reports present: passing plus skipped. Node writes "ℹ skipped 1" / "# skip 1", Bun " 1 skip", and a
// runner with none prints no such line (or prints 0, which reads as 0).
export const SUMMARY_SKIP = [/^ℹ skipped (\d+)$/, /^# skipped (\d+)$/, /^# skip (\d+)$/, /^\s*(\d+) skip$/]
export const skippedOf = (out) => lastSummary(out, SUMMARY_SKIP) || 0
// the runner's own totals, for the per-file consistency check: a per-file run
// killed between its summary rows (style's floor is exactly its count) printed
// "tests 7" and "pass 7" while the final rows had not been written, and the
// gate read it as a healthy file. The row count and the stated total have to
// agree before any of them is believed.
export const SUMMARY_TESTS = [/^ℹ tests (\d+)$/, /^# tests (\d+)$/]
export const testsOf = (out) => lastSummary(out, SUMMARY_TESTS)
export const SUMMARY_CANCELLED = [/^ℹ cancelled (\d+)$/, /^# cancelled (\d+)$/, /^\s*(\d+) cancelled$/]
export const cancelledOf = (out) => lastSummary(out, SUMMARY_CANCELLED) || 0
// the probe's own name has to be reported as a test result, not merely
// printed: a decoy's log line carrying the name stood in for the probe itself.
// A result row has a shape — the spec reporter writes "✔ name (0.3ms)", the
// TAP reporter "ok 1 - name" — and a log line has neither the timing nor the
// dash (measured: a test printing "ok 1 the ticking clock shim is in effect
// for test files" matched a gate that only asked for ok/✔ somewhere before
// the name). What output cannot prove is the probe's own body: a probe test
// edited down to no assertions — or a shim quietly replaced — still prints a
// passing row, and the count delta beside this check only shows an extra test
// is registered, not that its assertions or the clock mode are real (measured:
// a no-op ticking shim with assertion-free probes still printed 825/826/826).
// A gate that reads output cannot read the test it is reading the output of;
// a fully forged "✔ name (0.3ms)" line matches too. What it CAN read is the
// observed value, so the shifted probe prints todayCN's answer beside the raw
// clock (see clockMarkers.shifted) — the day the plugin's own reading makes of
// the shifted moment, which a broken reading gets wrong even when the shim
// works.
export const probeRan = (out, name) => {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const spec = new RegExp(`^\\s*[✔✓] ${esc} \\(\\d+(?:\\.\\d+)?\\s?ms\\)$`, "m")
  const tap = new RegExp(`^ok \\d+ - ${esc}$`, "m")
  return spec.test(out) || tap.test(out)
}

// The two clock modes' markers. A reported row and a count are still not the
// probe's value: a probe edited down to no assertions, or a shim replaced by a
// no-op class, prints both. Each mode's probe also prints a value only its
// working shim produces, and the gate holds it to that value — the shifted
// run's read must clear the shift prepublish set, and the ticking run's two
// reads must differ. The `#` prefix is Node 18/20/22's TAP reporter; the spec
// reporter (24) prints the marker bare, and an anchored ^ read only one of the
// two ("measured: `# MSMOLI-CLOCK-SHIFT 1893456000175` on 18.20.8 matched
// nothing, and the same run printed "every mode passed" on the strength of a
// count alone").
// The marker's LAST occurrence: a run that prints the marker twice (a probe
// that reports a value before and after the shift, a mode echoed twice) is
// judged on what it printed last, which is the run's answer. The first match
// passed a run on a stale value.
const lastMatch = (re, out) => {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")
  let m
  let last = null
  while ((m = g.exec(out)) !== null) last = m
  return last
}
export const clockMarkers = {
  shifted: (out, shift, day) => {
    const m = lastMatch(/^#? ?MSMOLI-CLOCK-SHIFT (\d+)\s*$/m, out)
    if (m === null || Number(m[1]) < Number(shift)) return false
    // With a day given, the run must also print the day the plugin's own
    // reading makes of that clock: a probe that only echoes Date.now proves
    // the shim moved, not that the reading the mode exists to exercise works.
    // What no output check can prove is the probe body itself (a forged line
    // is a forged line); this makes the honest body prove more.
    if (day === undefined) return true
    const d = lastMatch(/^#? ?MSMOLI-CLOCK-DAY (\d{4}-\d{2}-\d{2})\s*$/m, out)
    return d !== null && d[1] === day
  },
  // the marker's LAST occurrence, as the shifted marker's: a probe that
  // reports twice is judged on what it printed last, and the first match
  // passed a run on a stale value
  ticking: (out) => {
    const m = lastMatch(/^#? ?MSMOLI-CLOCK-TICK (\d+) (\d+)\s*$/m, out)
    return m !== null && m[1] !== m[2]
  },
}

// A mode whose runner is not installed is skipped, loudly — and "not
// installed" is not only the spawn's ENOENT. The optional bun mode spawns
// through a shell on Windows (a PATH-resolved .cmd wrapper is EINVAL
// otherwise), and a shell reports a missing command as its own exit: 9009
// from cmd.exe, 127 from a POSIX sh, with r.error empty. Reading only
// r.error's ENOENT turned "bun is not installed" into a publish-gate
// failure on exactly the platform the shell was added for (measured on
// Node 24: shell=false → error=ENOENT/status=null; shell=true → no error,
// status 127). A runner that exists and fails is not missing — bun's own
// exit 1 from a red test still fails the gate — and neither is a run the
// gate's timeout killed (status null).
export const runnerMissing = (r, usedShell) => {
  if (r.error) return r.error.code === "ENOENT"
  return usedShell === true && (r.status === 127 || r.status === 9009)
}

// Bun runs the suite in one process and reports its own skips, which are
// shaped by the platform: Linux skips the two case-folding-volume checks and
// the three HOME-rewriting checks (5); macOS runs the case-folding pair on
// its case-insensitive volume and skips the three HOME checks, since Bun
// caches homedir() there too (3); Windows skips its POSIX-only set — the
// chmod-based fixtures, the symlinks, the named pipe and the six SIGTERM
// checks (12, measured on Bun 1.4.4 in CI run 51532584290 on 2026-12-24; the
// allowance said 11 and the twelfth skip failed a green suite). A count above the
// platform's own means a runtime ability the suite relies on was lost to a
// skip. A single number calibrated on macOS failed every ubuntu CI job on
// 2026-12-16.
export const bunSkipAllowance = (platform) => (platform === "win32" ? 12 : platform === "darwin" ? 3 : 5)

// One file's verdict, as a list of reasons — pure, so the boundary cases
// (a short file, a skip past the platform's allowance, a critical test
// skipped away) can be asserted without spawning a suite. `ran` answers
// whether a test name was reported as a result in this run. Early returns
// mirror the gate's fail-fast order: a file that names failures or exits
// non-zero is not asked about its counts.
export const fileVerdict = ({ passed, skipped, present, tests, failed, cancelled }, entry, platform, ran) => {
  const { file, min } = entry
  const reasons = []
  // A summary whose own total disagrees with its rows was cut before it
  // finished: the counts on it are a partial run's, and a file whose floor is
  // exactly its count (style's eight) would clear the gate on the rows printed
  // so far. Treat it as no count at all. Bun prints no `tests` row, so the
  // check is skipped there (NaN is not finite).
  if (Number.isFinite(tests) && Number.isFinite(passed)) {
    const rows = passed + skipped + (failed ?? 0) + (cancelled ?? 0)
    if (tests !== rows) {
      reasons.push(
        `the summary says ${tests} tests but its rows add up to ${rows} (${passed} passing, ${skipped} skipped, ${failed ?? 0} failing, ${cancelled ?? 0} cancelled); the run stopped before it printed its own totals.`,
      )
      return reasons
    }
  }
  if (!Number.isFinite(passed) || present < min) {
    reasons.push(
      `${Number.isFinite(passed) ? `${present} tests (${passed} passing, ${skipped} skipped)` : "no test count"}, below its own floor of ${min}; the file is there but short.`,
    )
    return reasons
  }
  // A floor below today's count is a hole in both directions: it lets a file
  // lose tests (the deletion this gate exists for) and it hides the growth
  // that made the margin — a file at 758 against a floor of 748 passed with
  // ten tests' room, and nothing asked the floor to follow. The floors are
  // today's counts; a legitimate change updates the entry in the same commit.
  if (present > min) {
    reasons.push(
      `${present} tests against a floor of ${min}; the file grew and PER_FILE was not updated. Raise the entry to today's count in the same change (a floor left below the count is room for a deletion).`,
    )
    return reasons
  }
  const skipRoom = (SKIP_ROOM[file] ?? {})[platform] ?? 0
  if (skipped > skipRoom) {
    reasons.push(
      `${skipped} tests skipped (${passed} passed) against a skip allowance of ${skipRoom} on ${platform}; a conditional skip is legitimate only where the check says so, and this file's allowance is spent.`,
    )
    return reasons
  }
  const passFloor = min - skipRoom
  if (passed < passFloor) {
    reasons.push(`${passed} tests passed (${skipped} skipped) against a passing floor of ${passFloor}; the file's tests were skipped, not run.`)
    return reasons
  }
  for (const name of MUST_RUN[file] ?? []) {
    if (!ran(name)) reasons.push(`the critical test ${JSON.stringify(name)} did not run (skipped or renamed); the behaviour it guards is unchecked.`)
  }
  return reasons
}
