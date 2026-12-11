// A clock that moves a second per read, for the test code only.
//
// Three countdown tests used to build their fixture with one Date.now() call
// and compute the expected value with a second one, each truncated to whole
// seconds (at() in test/plugin.test.mjs). A wall-clock second boundary
// between the two made the fixture and the expectation a second apart, and
// the test went red about once in a thousand runs — seen once under a
// mutation and logged as unreproduced before it was traced.
//
// Under this shim every Date.now() read *from a test file* advances the
// clock by a second, so that shape fails every time instead of one run in a
// thousand. Reads from index.mjs keep real time: drifting the plugin's own
// clock would move `todayCN()` across a Beijing midnight on a long run and
// redden unrelated tests for a reason that is not theirs. Every read is
// bounded to the Beijing day the shim loaded in (see the two bounds below),
// so the plugin's real time and the files' tick name the same day even when
// the run crosses midnight.
//
//   node --import ./tools/ticking-clock.mjs --test
//
// The stack check is what keeps it to the test files; it costs one Error per
// read, and the suite reads the clock a few hundred times in all. It takes the
// first frame outside this file — not a fixed depth: the shim's own frames
// move whenever a helper is added, and a fixed index silently went inert when
// one was. Looking at the whole stack instead would name a test file for
// every read the plugin makes too (the test called the plugin), and drifting
// the plugin's clock reddens unrelated tests.
const fromTest = () => {
  const lines = (new Error().stack ?? "").split("\n").slice(1)
  for (const line of lines) {
    if (line.includes("ticking-clock.mjs")) continue
    return /(?:^|[\\/])test[\\/][^\\/]+\.test\.mjs/.test(line)
  }
  return false
}
//
// Two bounds keep the shim from causing failures of its own:
//
//   - The offset wraps every 60 reads, so it never drifts more than 59s.
//     A test's fixture and expectation are read within a handful of reads of
//     each other, far inside one wrap, so they still always differ. Without
//     the wrap a full run would end ~800s ahead of real time.
//   - A read whose offset would land on another Beijing day stays in the
//     day: the tick goes backwards instead of forwards. Fixtures are stamped
//     with the Beijing date the suite computes at load, and the plugin
//     filters rows by the date *it* computes from real time; a run that
//     starts just before Beijing midnight would otherwise stamp fixtures with
//     tomorrow and fail a dozen tests for the shim's reason. Returning real
//     time there (the earlier trade) made two reads in the last minute before
//     midnight equal, and the counting tests — and the gate's own probe, which
//     reads the clock twice and asserts they differ — failed inside exactly
//     that minute. Backwards stays in the day and still moves. The day is
//     anchored at the shim's load, not re-derived per read: see below.

const RealDate = Date
let ticks = 0
const DAY_MS = 86_400_000
const DAY_START = Math.floor((RealDate.now() + 8 * 3600e3) / DAY_MS) * DAY_MS - 8 * 3600e3
const DAY_END = DAY_START + DAY_MS - 1

// Every read stays inside the Beijing day the shim loaded in. The tick is
// applied modulo that day: a tick that would land on another day wraps
// backwards instead of forwards, and the plugin's own reads — real time —
// are clamped at the day's last millisecond. Deriving the day from the
// *current* real time on every read meant a run crossing real Beijing
// midnight left the files ticking in the next day and index.mjs filtering
// rows by it too, against fixtures stamped with the day they loaded in.
// (Measured with a controlled clock: a read that crossed midnight answered
// the next day, and plan() called a 23:59 target not due, while the run's
// fixtures said the earlier day. With the anchor all three stay on the load
// day.) Past real midnight the plugin's reads stay clamped at the day's last
// millisecond for the rest of the run, and the budget clock stops descending
// with them — only a run that crosses midnight ever sees this, which is the
// case this bound exists for.
const ticked = () => {
  const real = Math.min(RealDate.now(), DAY_END)
  if (!fromTest()) return real
  const off = (++ticks % 60) * 1000
  if (off === 0) return real
  return DAY_START + ((real - DAY_START + off) % DAY_MS)
}

class TickingDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(ticked())
    else super(...args)
  }

  static now() {
    return ticked()
  }
}

globalThis.Date = TickingDate
