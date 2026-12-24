import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  MIN_TESTS,
  MIN_PASS,
  FILES,
  PER_FILE,
  SKIP_ROOM,
  MUST_RUN,
  missingPackedImports,
  lastSummary,
  SUMMARY_PASS,
  passedOf,
  failedOf,
  skippedOf,
  testsOf,
  cancelledOf,
  probeRan,
  clockMarkers,
  fileVerdict,
  runnerMissing,
  bunSkipAllowance,
  suiteTotal,
  strayTestFiles,
  strayAtRoot,
} from "../tools/gate-logic.mjs"

// The publish gate is a safety net over the suite, and until this file it had
// no test of its own: every hole it has had (a per-file floor below the count,
// a skip allowance nobody spent, a summary parser that read one reporter's
// shape) was found by a reviewer reading the script, and would drift back in
// unnoticed. These are the pure readings, held against the exact rows each
// runner prints.

test("the summary parsers read every runner's own row", () => {
  // Node 24's spec reporter, Node 18/22's TAP reporter, and Bun
  assert.equal(passedOf("\nℹ tests 1005\nℹ pass 1003\nℹ fail 0\n"), 1003)
  assert.equal(passedOf("\n# tests 1005\n# pass 1003\n# fail 0\n"), 1003)
  assert.equal(passedOf("\n 1003 pass\n 0 fail\n"), 1003)
  assert.equal(failedOf("\nℹ pass 1\nℹ fail 2\n"), 2)
  assert.equal(failedOf("\n 0 fail\n"), 0)
  // a run with no fail row reads as zero failures, not as NaN
  assert.equal(failedOf("\nℹ pass 1\n"), 0)
  assert.equal(skippedOf("\nℹ skipped 2\n"), 2)
  assert.equal(skippedOf("\n# skip 2\n"), 2)
  assert.equal(skippedOf("\n 1 skip\n"), 1)
  assert.equal(skippedOf("\nℹ pass 1\n"), 0)
  assert.equal(testsOf("\nℹ tests 1024\nℹ pass 1003\n"), 1024)
  assert.equal(testsOf("\n# tests 1024\n# pass 1003\n"), 1024)
  assert.equal(cancelledOf("\nℹ cancelled 2\n"), 2)
  assert.equal(cancelledOf("\nℹ pass 1\n"), 0)
})

test("the summary is the last row of any form, in output order", () => {
  // a stray test file collected beside the suite prints before the runner's
  // summary; reading the first match let its numbers stand in for the run's
  assert.equal(passedOf("ℹ pass 999\nℹ pass 3\n"), 3)
  assert.equal(passedOf(" 999 pass\n# pass 3\n"), 3)
  assert.equal(passedOf("# pass 999\nℹ pass 3\n"), 3)
  // a line that merely looks like a count is not one
  assert.equal(Number.isNaN(passedOf("expected pass 3 rows\n")), true)
})

test("a probe is a reported result, not a log line that names it", () => {
  const name = "the ticking clock shim is in effect for test files"
  // the spec reporter's row, with and without a fractional duration
  assert.equal(probeRan(`\n✔ ${name} (0.3ms)\n`, name), true)
  assert.equal(probeRan(`\n✔ ${name} (12ms)\n`, name), true)
  // the TAP reporter's row
  assert.equal(probeRan(`\nok 831 - ${name}\n`, name), true)
  // a skipped row is not a run: the row carries the reason after the name
  assert.equal(probeRan(`\nok 831 - ${name} # SKIP no HOME here\n`, name), false)
  assert.equal(probeRan(`\n﹣ ${name} (0.1ms) # SKIP no HOME here\n`, name), false)
  // the shape a decoy test's console output would have
  assert.equal(probeRan(`\nok 1 ${name}\n`, name), false)
  assert.equal(probeRan(`ran: ${name}\n`, name), false)
})

const entry = (file) => PER_FILE.find((e) => e.file === file)
const ranAll = () => true

test("a case-folding skip is spent only where the volume skips by design", () => {
  // Linux CI: the two case-folding checks skip, 515 of 517 pass — the exact
  // run that failed the old static `pass: 382` floor
  assert.deepEqual(fileVerdict({ passed: 515, skipped: 2, present: 517 }, entry("test/sync.test.mjs"), "linux", ranAll), [])
  // the same skips on macOS leave the file short of its passing floor
  const mac = fileVerdict({ passed: 515, skipped: 2, present: 517 }, entry("test/sync.test.mjs"), "darwin", ranAll)
  assert.equal(mac.length, 1)
  assert.match(mac[0], /2 tests skipped .* allowance of 0 on darwin/)
  // macOS runs all 517
  assert.deepEqual(fileVerdict({ passed: 517, skipped: 0, present: 517 }, entry("test/sync.test.mjs"), "darwin", ranAll), [])
  // one skip beyond the allowance fails even with the count intact
  const extra = fileVerdict({ passed: 514, skipped: 3, present: 517 }, entry("test/sync.test.mjs"), "linux", ranAll)
  assert.equal(extra.length, 1)
  assert.match(extra[0], /3 tests skipped .* allowance of 2/)
})

test("a file that skips its guards has no allowance to spend", () => {
  // the style file has no conditional skips: two skipped guards are exactly
  // the silent loss the per-file floor was added for
  const reasons = fileVerdict({ passed: 6, skipped: 2, present: 8 }, entry("test/style.test.mjs"), "darwin", ranAll)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0], /2 tests skipped/)
  // and a healthy run passes
  assert.deepEqual(fileVerdict({ passed: 8, skipped: 0, present: 8 }, entry("test/style.test.mjs"), "darwin", ranAll), [])
})

test("the clock markers read both reporters' shapes and require a real value", () => {
  const shift = "1893456000000"
  // Node 24's spec reporter prints the marker bare; 18/20/22's TAP prefixes it
  assert.equal(clockMarkers.shifted("\nMSMOLI-CLOCK-SHIFT 1893456000175\n", shift), true)
  assert.equal(clockMarkers.shifted("\n# MSMOLI-CLOCK-SHIFT 1893456000175\n", shift), true)
  // with the day required, the plugin's own reading has to be printed and agree
  assert.equal(
    clockMarkers.shifted("\nMSMOLI-CLOCK-SHIFT 1893456000175\nMSMOLI-CLOCK-DAY 2030-01-01\n", shift, "2030-01-01"),
    true,
  )
  assert.equal(
    clockMarkers.shifted("\nMSMOLI-CLOCK-SHIFT 1893456000175\n", shift, "2030-01-01"),
    false,
    "a run that never printed the reading proves the shim, not the mode",
  )
  assert.equal(
    clockMarkers.shifted("\nMSMOLI-CLOCK-SHIFT 1893456000175\nMSMOLI-CLOCK-DAY 2026-12-17\n", shift, "2030-01-01"),
    false,
    "a day the shifted clock does not imply means the reading is not the mode's",
  )
  // a constant that does not clear the shift is a dead shim
  // a marker printed twice is judged on its LAST occurrence: an early stale
  // value must neither pass the gate nor fail it when the final one is right
  assert.equal(clockMarkers.shifted("\nMSMOLI-CLOCK-SHIFT 1\nMSMOLI-CLOCK-SHIFT 1893456000175\n", shift), true)
  assert.equal(clockMarkers.shifted("\nMSMOLI-CLOCK-SHIFT 1893456000175\nMSMOLI-CLOCK-SHIFT 1\n", shift), false)
  assert.equal(
    clockMarkers.shifted("\nMSMOLI-CLOCK-SHIFT 1893456000175\nMSMOLI-CLOCK-DAY 2026-12-17\nMSMOLI-CLOCK-DAY 2030-01-01\n", shift, "2030-01-01"),
    true,
    "the last day reading is the run's answer",
  )
  assert.equal(clockMarkers.shifted("\nMSMOLI-CLOCK-SHIFT 1\n", shift), false)
  assert.equal(clockMarkers.shifted("\nMSMOLI-CLOCK-SHIFT 1893456000175\n", "1893456001000"), false)
  assert.equal(clockMarkers.shifted("\nno marker here\n", shift), false)
  // ticking: two different reads; one read printed twice is an inert shim
  assert.equal(clockMarkers.ticking("\nMSMOLI-CLOCK-TICK 1796174842829 1796174843830\n"), true)
  assert.equal(clockMarkers.ticking("\n# MSMOLI-CLOCK-TICK 1796174842829 1796174843830\n"), true)
  assert.equal(clockMarkers.ticking("\nMSMOLI-CLOCK-TICK 1796174842829 1796174842829\n"), false)
  assert.equal(clockMarkers.ticking("\nMSMOLI-CLOCK-TICK 1796174842829\n"), false)
  // the marker's last occurrence is the run's answer, as the shifted marker's
  // is: a probe that reports twice is judged on what it printed last, and the
  // first match passed a run on a stale value
  assert.equal(clockMarkers.ticking("\nMSMOLI-CLOCK-TICK 1 2\nMSMOLI-CLOCK-TICK 3 3\n"), false)
  assert.equal(clockMarkers.ticking("\nMSMOLI-CLOCK-TICK 1 1\nMSMOLI-CLOCK-TICK 3 4\n"), true)
})

test("a summary cut before its own total is no count", () => {
  // A summary whose own total disagrees with its rows was cut before it
  // finished: the counts on it are a partial run's. The bite was worst when
  // a file's floor equalled its count — style held seven once, and a killed
  // run that printed "tests 7" and "pass 7" but nothing else cleared the
  // gate on the rows printed so far. The guard reads the disagreement
  // itself, so the fixture below prints a total of 8 beside 3 rows and must
  // be refused whatever any floor says.
  const cut = fileVerdict({ passed: 3, skipped: 0, present: 3, tests: 8, failed: 0, cancelled: 0 }, entry("test/style.test.mjs"), "darwin", ranAll)
  assert.equal(cut.length, 1)
  assert.match(cut[0], /says 8 tests but its rows add up to 3/)
  // rows that agree pass; Bun prints no `tests` row and is not held to one
  assert.deepEqual(fileVerdict({ passed: 8, skipped: 0, present: 8, tests: 8, failed: 0, cancelled: 0 }, entry("test/style.test.mjs"), "darwin", ranAll), [])
  assert.deepEqual(fileVerdict({ passed: 8, skipped: 0, present: 8, tests: NaN, failed: 0, cancelled: 0 }, entry("test/style.test.mjs"), "darwin", ranAll), [])
})

test("a short or unreadable file names its floor", () => {
  const short = fileVerdict({ passed: 620, skipped: 0, present: 620 }, entry("test/plugin.test.mjs"), "darwin", ranAll)
  assert.equal(short.length, 1)
  assert.match(short[0], /620 tests .* floor of 808/)
  const unread = fileVerdict({ passed: NaN, skipped: 0, present: NaN }, entry("test/plugin.test.mjs"), "darwin", ranAll)
  assert.equal(unread.length, 1)
  assert.match(unread[0], /no test count/)
})

test("a critical test that did not run fails the file whatever the counts say", () => {
  // keyChainSpan's only test is named in the gate; a skip or a rename must
  // not be able to leave the arm unguarded behind a healthy count
  const name = MUST_RUN["test/sync.test.mjs"][0]
  const reasons = fileVerdict({ passed: 517, skipped: 0, present: 517 }, entry("test/sync.test.mjs"), "darwin", (n) => n !== name)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0], /critical test .* did not run/)
  // every listed name is one the file's own run reports (the healthy run
  // passes the gate; a renamed test would fail it)
  assert.deepEqual(fileVerdict({ passed: 517, skipped: 0, present: 517 }, entry("test/sync.test.mjs"), "darwin", ranAll), [])
})

test("the floors and the named files stay in step", () => {
  // a file added to FILES without a PER_FILE entry is never held to a floor,
  // and an entry without a file would spawn a missing path
  assert.deepEqual(FILES.slice().sort(), PER_FILE.map((e) => e.file).sort())
  // the per-file floors count what the suite's total is made of
  assert.equal(PER_FILE.reduce((n, e) => n + e.min, 0), 1355)
  assert.equal(MIN_TESTS <= PER_FILE.reduce((n, e) => n + e.min, 0), true)
  assert.equal(MIN_PASS < MIN_TESTS, true)
  // the passing floor's margin has to cover any one run's legitimate skips:
  // a Windows node run skips 10 in test/sync.test.mjs and 4 in
  // test/plugin.test.mjs (the POSIX-only fixtures), and Bun on Windows skips
  // 12 — a 9-test margin failed every one of them while the suite was green
  assert.equal(MIN_TESTS - MIN_PASS >= 14, true, `the passing floor's margin is ${MIN_TESTS - MIN_PASS}, under Windows' 14 skips`)
  // skip allowances and critical names only on files the gate runs
  for (const file of [...Object.keys(SKIP_ROOM), ...Object.keys(MUST_RUN)]) assert.equal(FILES.includes(file), true, file)
  // a lastSummary over an empty run is NaN, not a number
  assert.equal(Number.isNaN(lastSummary("", SUMMARY_PASS)), true)
})

test("the plain run's base is recorded before every failure branch", () => {
  // the clock modes' "+1" check compares against the plain run's count, and
  // the plain run failing (an exit code, a spawn error) still has one. The
  // recording has slipped below the failure branches twice (fb12c24 fixed
  // the exit-status order, 022e571 missed, 27aaaab finished it); nothing in
  // this process runs the mode loop, so the order itself is pinned by
  // reading the source, the way sync's stalePlan wiring is.
  const here = fileURLToPath(new URL(".", import.meta.url))
  const src = readFileSync(join(here, "..", "tools", "prepublish.mjs"), "utf8")
  const parse = src.indexOf("const present = passed + skipped")
  const record = src.indexOf("if (plain === null) plain = present")
  const spawnError = src.indexOf("if (r.error)")
  const status = src.indexOf("if (r.status !== 0)")
  for (const [name, at] of [["parse", parse], ["record", record], ["spawn-error", spawnError], ["status", status]]) {
    assert.ok(at > 0, `the ${name} line moved or was renamed; this pin needs updating with it`)
  }
  assert.ok(parse < record, "the count parses before it is recorded")
  assert.ok(record < spawnError, "a spawn error must not skip the base the clock modes compare against")
  assert.ok(record < status, "nor may a nonzero exit")
})

test("every critical name is a test title in the file the gate runs", { timeout: 30_000 }, () => {
  // MUST_RUN holds the exact names the runner reports. A typo in one is
  // invisible: the name simply never runs, and the healthy run's counts pass.
  // The sources are the ground truth — each name has to be a quoted title in
  // the file the gate spawns. (1.5 MB of sources; bun's 5 s default is not
  // enough on a slow volume — the style scans carry the same bound.)
  const here = fileURLToPath(new URL(".", import.meta.url))
  for (const [file, names] of Object.entries(MUST_RUN)) {
    const text = readFileSync(join(here, "..", file), "utf8")
    for (const name of names) {
      const quoted = text.includes(`test("${name}"`) || text.includes(`test('${name}'`)
      assert.ok(quoted, `${file} has no test titled ${JSON.stringify(name)}`)
    }
  }
})

test("a runner the shell could not find reads as missing, a failing one does not", () => {
  // without a shell, a missing binary is the spawn's own ENOENT
  assert.equal(runnerMissing({ error: { code: "ENOENT" } }, false), true)
  assert.equal(runnerMissing({ error: { code: "EACCES" } }, false), false)
  // with a shell the spawn never sees ENOENT: the shell itself starts, the
  // command inside it does not exist, and the shell reports that as its own
  // exit (9009 from cmd.exe, 127 from sh) — the Windows path a PATH-resolved
  // bun .cmd takes. Reading only r.error turned "bun is not installed" into a
  // publish-gate failure (measured on Node 24: shell=false → ENOENT/status
  // null; shell=true → no error, status 127, "not found" on stderr).
  assert.equal(runnerMissing({ status: 9009 }, true), true)
  assert.equal(runnerMissing({ status: 127 }, true), true)
  // a runner that exists and fails is not missing: bun exiting 1 on a red
  // test still fails the gate, and a run the gate's own timeout killed
  // (status null) is a failure, not an absence
  assert.equal(runnerMissing({ status: 1 }, true), false)
  assert.equal(runnerMissing({ status: null }, true), false)
  assert.equal(runnerMissing({ status: 0 }, true), false)
  // a 127 without a shell came from the runner itself, not from a shell
  assert.equal(runnerMissing({ status: 127 }, false), false)
})

test("the optional mode's skip reads the shell's own answer too", () => {
  // The skip branch used to read only r.error's ENOENT, which a shell never
  // produces; with the Windows bun spawn wrapped in a shell, a machine
  // without bun failed the release gate instead of skipping the optional
  // mode loudly. The decision lives in runnerMissing (asserted above); this
  // pin keeps the loop wired to it.
  const here = fileURLToPath(new URL(".", import.meta.url))
  const src = readFileSync(join(here, "..", "tools", "prepublish.mjs"), "utf8")
  assert.ok(/m\.optional && runnerMissing\(/.test(src), "the optional skip must go through runnerMissing")
  assert.ok(!/r\.error\?\.code === "ENOENT" && m\.optional/.test(src), "the ENOENT-only skip branch is back")
})

test("a file that grew past its floor fails until the floor follows", () => {
  // The floor only caught shrinkage: at 758 against 748 the gate passed, and
  // the ten-test margin stayed room for a deletion nobody would notice. A
  // legitimate addition raises the entry in the same change.
  const grown = fileVerdict({ passed: 809, skipped: 0, present: 809 }, entry("test/plugin.test.mjs"), "darwin", ranAll)
  assert.equal(grown.length, 1)
  assert.match(grown[0], /grew and PER_FILE was not updated/)
  assert.deepEqual(fileVerdict({ passed: 808, skipped: 0, present: 808 }, entry("test/plugin.test.mjs"), "darwin", ranAll), [])
})

test("a packed file that imports a module the tarball does not carry fails the pack", () => {
  // The exact-set check passes a tarball whose index imports a file left out
  // of `files`: the set still matches MUST_PACK, and the package fails on its
  // first import.
  const miss = missingPackedImports(["package.json", "index.mjs"], (f) =>
    f === "index.mjs" ? 'import { x } from "./lib.mjs"' : "{}",
  )
  assert.deepEqual(miss, [{ file: "index.mjs", spec: "./lib.mjs", target: "lib.mjs" }])
  assert.deepEqual(missingPackedImports(["index.mjs", "lib.mjs"], () => 'import "./lib.mjs"'), [])
  assert.deepEqual(
    missingPackedImports(["bin/sync.mjs"], () => 'import { a } from "../index.mjs"'),
    [{ file: "bin/sync.mjs", spec: "../index.mjs", target: "index.mjs" }],
  )
  assert.deepEqual(
    missingPackedImports(["index.mjs"], () => 'await import(`./lib.mjs`)'),
    [{ file: "index.mjs", spec: "./lib.mjs", target: "lib.mjs" }],
    "a static template specifier is a dependency too",
  )
  // a bare specifier is not in the tarball and is no builtin: the package has
  // no dependencies (package.json declares none), so a packed source that
  // imports one fails at the consumer's first run — the relative-only scan
  // never looked at it
  assert.deepEqual(missingPackedImports(["index.mjs"], () => 'import x from "left-pad"'), [{ file: "index.mjs", spec: "left-pad", target: "left-pad" }])
  // a declared dependency is the registry's to carry
  assert.deepEqual(missingPackedImports(["index.mjs"], () => 'import x from "left-pad"', new Set(["left-pad"])), [])
  // node: and the bare builtin spellings are the runtime's own
  assert.deepEqual(missingPackedImports(["index.mjs"], () => 'import { readFileSync } from "node:fs"'), [])
  assert.deepEqual(missingPackedImports(["index.mjs"], () => 'import assert from "assert"'), [])
  // a module loaded through createRequire or a computed import is a load this
  // gate cannot resolve: the tarball is an exact set, so it is refused rather
  // than discovered at the consumer's first run
  assert.deepEqual(missingPackedImports(["index.mjs"], () => 'const req = createRequire(import.meta.url)'), [
    { file: "index.mjs", spec: "createRequire", target: "a module loaded through createRequire" },
  ])
  assert.deepEqual(missingPackedImports(["index.mjs"], () => "const m = await import(name)"), [
    { file: "index.mjs", spec: "import(name)", target: "a module loaded through a computed import" },
  ])
  assert.deepEqual(
    missingPackedImports(["index.mjs"], () => 'await import(`./${name}.mjs`)'),
    [{ file: "index.mjs", spec: "./${name}.mjs", target: "./${name}.mjs" }],
    "a relative template specifier cannot be checked against the tarball, so it is refused",
  )
  // a package file that is not JS is not read for imports
  assert.deepEqual(missingPackedImports(["README.md"], () => 'import "./no.mjs"'), [])
})

test("the Bun skip allowance is the count each platform's own suite reports", () => {
  // Bun's skips are platform-shaped: Linux skips the two case-folding-volume
  // checks and the three HOME-rewriting checks (5); macOS runs the pair and
  // skips the three HOME checks (3); Windows skips its POSIX-only set (12).
  // A single macOS number failed every ubuntu prepublish job on 2026-12-16.
  assert.equal(bunSkipAllowance("linux"), 5)
  assert.equal(bunSkipAllowance("darwin"), 3)
  assert.equal(bunSkipAllowance("win32"), 12)
  // any other POSIX platform gets the Linux allowance, not the macOS one
  assert.equal(bunSkipAllowance("freebsd"), 5)
})


test("the Bun suite total includes every per-file floor", () => {
  assert.equal(suiteTotal(), PER_FILE.reduce((n, e) => n + e.min, 0))
  assert.equal(suiteTotal([{ min: 4 }, { min: 3 }]), 7)
})

test("a test file outside the named suite is rejected", () => {
  assert.deepEqual(strayTestFiles(["plugin.test.mjs", "sync.test.mjs", "style.test.mjs", "gate.test.mjs", "README.md"]), [])
  // a .mjs with no `test` in its name is collected by node --test too, so it
  // is held to a floor of its own like any other file the runner picks up
  assert.deepEqual(strayTestFiles(["extra.test.mjs", "helper.mjs"]), ["extra.test.mjs", "helper.mjs"])
})

test("a test file nested under test/, or named .js or .cjs, is rejected too", () => {
  // node --test walks test/ recursively and collects .test.mjs, .js, .mjs
  // and .cjs (measured with a fixture tree: a helpers/fixture.mjs with no
  // `test` in its name was still collected). The gate used to see only
  // direct .test.mjs names, so a nested or differently suffixed file ran
  // toward the global floor with no floor of its own.
  assert.deepEqual(strayTestFiles(["helpers/extra.test.mjs", "fixture.mjs", "plain.js", "old.cjs", "notes.txt", "README.md"]).sort(), [
    "fixture.mjs",
    "helpers/extra.test.mjs",
    "old.cjs",
    "plain.js",
  ])
  assert.deepEqual(strayTestFiles(["plugin.test.mjs", "helpers/fixture.mjs"]), ["helpers/fixture.mjs"])
})

test("the stray scan covers the names node --test collects, at the root too", () => {
  // node --test's default discovery is not "*.test.mjs": measured on Node 24
  // with eleven candidate names, ten were collected and only a plain "ii.mjs"
  // was left — "*.test.{mjs,cjs,js,ts,mts,cts}", "test-*" and "*-test". A
  // type-stripping runtime adds the TS spellings, and the walk starts at the
  // repository root, so "zz.test.mjs" beside the suite is collected and held
  // to no floor. The scan used to see only the test/ folder and only .test.mjs
  // spellings, so both shapes ran outside every floor.
  for (const n of ["zz.test.mjs", "bb.test.ts", "dd.test.cjs", "ff.test.mts", "gg.test.cts", "test-aa.mjs", "aa-test.mjs", "cc-test.ts"]) {
    assert.deepEqual(strayAtRoot([n]), [n], `${n} is a name node --test collects`)
    assert.deepEqual(strayTestFiles([n]), [n], `${n} is a stray under test/ too`)
  }
  // a root file the runner does not collect is not a stray: the scan refuses
  // on names, not on the folder's everything
  assert.deepEqual(strayAtRoot(["index.mjs", "README.md", "package.json", "notes.mjs", "abc.ts"]), [])
})
// the pure scans above prove the parsers; these two pins keep the runner
// wired to them — a scan nobody calls is a gate that still passes (the same
// shape as the optional-skip pin above).
test("the gate runner scans the root and hands the import scan the declared dependencies", () => {
  const here = fileURLToPath(new URL(".", import.meta.url))
  const src = readFileSync(join(here, "..", "tools", "prepublish.mjs"), "utf8")
  assert.ok(/strayAtRoot\(atRoot\)/.test(src), "the root's stray test files must be scanned")
  assert.ok(/missingPackedImports\(files, readFileSync, declared\)/.test(src), "the import scan must read the package's declared dependencies")
})
