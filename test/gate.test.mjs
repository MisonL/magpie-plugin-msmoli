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
  // Linux CI: the two case-folding checks skip, 443 of 445 pass — the exact
  // run that failed the old static `pass: 382` floor
  assert.deepEqual(fileVerdict({ passed: 443, skipped: 2, present: 445 }, entry("test/sync.test.mjs"), "linux", ranAll), [])
  // the same skips on macOS leave the file short of its passing floor
  const mac = fileVerdict({ passed: 443, skipped: 2, present: 445 }, entry("test/sync.test.mjs"), "darwin", ranAll)
  assert.equal(mac.length, 1)
  assert.match(mac[0], /2 tests skipped .* allowance of 0 on darwin/)
  // macOS runs all 445
  assert.deepEqual(fileVerdict({ passed: 445, skipped: 0, present: 445 }, entry("test/sync.test.mjs"), "darwin", ranAll), [])
  // one skip beyond the allowance fails even with the count intact
  const extra = fileVerdict({ passed: 442, skipped: 3, present: 445 }, entry("test/sync.test.mjs"), "linux", ranAll)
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
  // a constant that does not clear the shift is a dead shim
  assert.equal(clockMarkers.shifted("\nMSMOLI-CLOCK-SHIFT 1\n", shift), false)
  assert.equal(clockMarkers.shifted("\nMSMOLI-CLOCK-SHIFT 1893456000175\n", "1893456001000"), false)
  assert.equal(clockMarkers.shifted("\nno marker here\n", shift), false)
  // ticking: two different reads; one read printed twice is an inert shim
  assert.equal(clockMarkers.ticking("\nMSMOLI-CLOCK-TICK 1796174842829 1796174843830\n"), true)
  assert.equal(clockMarkers.ticking("\n# MSMOLI-CLOCK-TICK 1796174842829 1796174843830\n"), true)
  assert.equal(clockMarkers.ticking("\nMSMOLI-CLOCK-TICK 1796174842829 1796174842829\n"), false)
  assert.equal(clockMarkers.ticking("\nMSMOLI-CLOCK-TICK 1796174842829\n"), false)
})

test("a summary cut before its own total is no count", () => {
  // style's floor is exactly its seven: a run killed after "tests 7" and
  // "pass 7" but before the rest would have cleared it on a partial run
  const cut = fileVerdict({ passed: 3, skipped: 0, present: 3, tests: 8, failed: 0, cancelled: 0 }, entry("test/style.test.mjs"), "darwin", ranAll)
  assert.equal(cut.length, 1)
  assert.match(cut[0], /says 8 tests but its rows add up to 3/)
  // rows that agree pass; Bun prints no `tests` row and is not held to one
  assert.deepEqual(fileVerdict({ passed: 8, skipped: 0, present: 8, tests: 8, failed: 0, cancelled: 0 }, entry("test/style.test.mjs"), "darwin", ranAll), [])
  assert.deepEqual(fileVerdict({ passed: 8, skipped: 0, present: 8, tests: NaN, failed: 0, cancelled: 0 }, entry("test/style.test.mjs"), "darwin", ranAll), [])
})

test("a short or unreadable file names its floor", () => {
  const short = fileVerdict({ passed: 630, skipped: 0, present: 630 }, entry("test/plugin.test.mjs"), "darwin", ranAll)
  assert.equal(short.length, 1)
  assert.match(short[0], /630 tests .* floor of 669/)
  const unread = fileVerdict({ passed: NaN, skipped: 0, present: NaN }, entry("test/plugin.test.mjs"), "darwin", ranAll)
  assert.equal(unread.length, 1)
  assert.match(unread[0], /no test count/)
})

test("a critical test that did not run fails the file whatever the counts say", () => {
  // keyChainSpan's only test is named in the gate; a skip or a rename must
  // not be able to leave the arm unguarded behind a healthy count
  const name = MUST_RUN["test/sync.test.mjs"][0]
  const reasons = fileVerdict({ passed: 445, skipped: 0, present: 445 }, entry("test/sync.test.mjs"), "darwin", (n) => n !== name)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0], /critical test .* did not run/)
  // every listed name is one the file's own run reports (the healthy run
  // passes the gate; a renamed test would fail it)
  assert.deepEqual(fileVerdict({ passed: 445, skipped: 0, present: 445 }, entry("test/sync.test.mjs"), "darwin", ranAll), [])
})

test("the floors and the named files stay in step", () => {
  // a file added to FILES without a PER_FILE entry is never held to a floor,
  // and an entry without a file would spawn a missing path
  assert.deepEqual(FILES.slice().sort(), PER_FILE.map((e) => e.file).sort())
  // the per-file floors count what the suite's total is made of
  assert.equal(PER_FILE.reduce((n, e) => n + e.min, 0), 1133)
  assert.equal(MIN_TESTS <= PER_FILE.reduce((n, e) => n + e.min, 0), true)
  assert.equal(MIN_PASS < MIN_TESTS, true)
  // skip allowances and critical names only on files the gate runs
  for (const file of [...Object.keys(SKIP_ROOM), ...Object.keys(MUST_RUN)]) assert.equal(FILES.includes(file), true, file)
  // a lastSummary over an empty run is NaN, not a number
  assert.equal(Number.isNaN(lastSummary("", SUMMARY_PASS)), true)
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
