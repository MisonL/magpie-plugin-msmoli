// The plugin's pure logic, tested without the network: what each endpoint's
// answer means, how a day's ledger is read, and how ModelScope's times are
// parsed. Run with: node --test test/

import assert from "node:assert/strict"
import { after, test } from "node:test"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import net from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { MsmoliPlugin, testables } from "../index.mjs"
import { MAX_CONFIG, arg, scrub } from "../bin/sync.mjs"

const { windowOf, streakOf, plan, json } = testables

// The check-in window reads its own config file, which the host would keep at
// ~/.config/magpie/msmoli.json. Tests point it at a temp file so the suite
// doesn't depend on (or touch) a real one, and start with the window off, the
// way a user would have it who wants the claim as soon as magpie asks.
// MSMOLI_FAKE_NOW moves the whole suite's clock, for checking that no test
// depends on the day it runs: the check-in target is a hash of the day, so a
// fixed-clock assertion would pass today and fail on some other date.
// The clock advances (tests and the plugin measure with it) but never leaves
// the Beijing day it started in. A shifted run whose clock crossed a Beijing
// midnight after today/tomorrow were read below stamped its fixtures with one
// day while the plugin counted rows on the next: measured with an offset
// 200 ms before midnight, 1-4 of the 27 date-sensitive tests failed on every
// try, the count depending on how long the machine took to get there.
// Clamping at the day's last millisecond leaves the offset the gate ships
// (08:00, sixteen hours from either edge) bit-identical, and covers a plain
// run that starts inside the last moment of a Beijing day the same way. (The
// ticking clock shim is left unwrapped: it reads this file's stack frames to
// decide what to tick, and a wrapper here would make the plugin's own reads
// tick with it.)
const SHIFT = Number(process.env.MSMOLI_FAKE_NOW ?? NaN)
const DAY_MS = 86_400_000
const nativeNow = Date.now
const LOAD = nativeNow()
const ANCHOR = Number.isFinite(SHIFT) ? SHIFT : LOAD
if (Date.name !== "TickingDate") {
  const dayCap = Math.floor((ANCHOR + 8 * 3600e3) / DAY_MS) * DAY_MS - 8 * 3600e3 + DAY_MS - 1
  Date.now = () => Math.min(dayCap, ANCHOR + (nativeNow() - LOAD))
}

// The two clock modes prepublish and CI run are only worth their name if the
// shim is actually in effect: an env read renamed, the shift dropped, or the
// --import path inert would leave the mode green while testing the plain clock
// it was meant to move. Each mode carries a test that only runs inside it, so
// prepublish can require the mode's count to exceed the plain run's by one —
// a cheap proof the mode did something.
if (Number.isFinite(SHIFT)) {
  test("the shifted clock is in effect for this run", () => {
    // SHIFT is 2030-01-01; the real clock is below it until then, so a read
    // that clears it can only be the shift. (After 2030 this proves less, and
    // the mode's own fixtures — built from the shifted clock — do the work.)
    assert.ok(Date.now() >= SHIFT, `MSMOLI_FAKE_NOW=${SHIFT} must move Date.now(), got ${Date.now()}`)
    // prepublish reads this line and holds the number to the shift it set: a
    // probe edited down to no assertions still leaves the gate a value only a
    // working shift produces, not merely a passing row and a count
    console.log(`MSMOLI-CLOCK-SHIFT ${Date.now()}`)
  })
}
if (Date.name === "TickingDate") {
  test("the ticking clock shim is in effect for test files", () => {
    // reads from a test file advance a second each; two reads in a row differ
    // unless the shim is inert (the plain clock returns the same millisecond)
    const a = Date.now()
    const b = Date.now()
    assert.notEqual(a, b, "the shim must tick between two reads from a test file")
    // prepublish reads this line and requires the two reads to differ: a no-op
    // shim cannot print them apart, whatever the assertions around it say
    console.log(`MSMOLI-CLOCK-TICK ${a} ${b}`)
  })
}

const TEST_CONFIG = join(tmpdir(), `msmoli-test-${process.pid}.json`)
process.env.MAGPIE_MSMOLI_CONFIG = TEST_CONFIG
writeFileSync(TEST_CONFIG, JSON.stringify({ checkinWindow: false }))

// Every test that needs a temp folder makes it through tmpDir so the whole
// run's scratch space is recorded and removed once at the end. Tests that
// already rmSync their own dir simply leave nothing behind for the hook; the
// ones that never did (a dir per test, and the proto-key test one per loop
// turn) used to pile up in $TMPDIR across CI and dev runs — 200k+ folders — so
// the cleanup lives here in one place instead of trusting every test to have a
// finally. The base config file is removed alongside them.
const scratchDirs = []
const tmpDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

after(() => {
  clearInterval(keepAlive)
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true })
  rmSync(TEST_CONFIG, { force: true })
})

// withDirectory runs fn with the plugin reading its own config from dir, and
// puts MAGPIE_MSMOLI_CONFIG back afterwards whatever happens. Deleting the
// variable without restoring it leaves every later test on the default
// 08:30-10:00 window — which is how a morning test run started failing, and
// how a config test came to assert nothing.
const withDirectory = async (dir, fn) => {
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    return await fn()
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
}

// withWindow sets the window for a test and puts the clock where it says, so
// "before the window" and "after it" don't depend on when the suite runs.
const withWindow = async (window, cn, fn) => {
  writeFileSync(TEST_CONFIG, JSON.stringify({ checkinWindow: window }))
  const at = Date.parse(cn.replace(" ", "T") + "+08:00")
  const realNow = Date.now
  Date.now = () => at
  try {
    return await fn()
  } finally {
    Date.now = realNow
    writeFileSync(TEST_CONFIG, JSON.stringify({ checkinWindow: false }))
  }
}

// laterClock runs fn with Date.now moved past its current reading. withWindow
// pins the clock, so this is how the promised half hour is waited without a
// real sleep — the deferral is bound to that moment.
const laterClock = async (ms, fn) => {
  const saved = Date.now
  const base = saved()
  Date.now = () => base + ms
  try {
    return await fn()
  } finally {
    Date.now = saved
  }
}

// targetOf asks at a clock before any window and reads back the moment the
// plugin will claim at. The moment is a hash of the day and the account, so a
// test that assumed a fixed clock would fail on some days of the year. The
// card leads with that moment instead of naming the configured window, so
// tests that care which window was read assert the target lands inside it.
const targetFrom = (message) => {
  const m = /^(\d{2}):(\d{2}) 后自动领取/.exec(message)
  assert.ok(m, `the message should lead with the target: ${message}`)
  return { minute: +m[1] * 60 + +m[2], text: `${m[1]}:${m[2]}` }
}
const targetOf = async (checkin) =>
  targetFrom((await checkin(async () => ({ type: "api", key: "ms-test" }))).message)

const hooks = await MsmoliPlugin({})
const auth = hooks.auth

// The Beijing day the plugin reads, as it computes it: fixtures follow the
// clock so these tests don't expire.
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
const tomorrow = new Date(Date.now() + 32 * 3600e3).toISOString().slice(0, 10)
const yesterday = new Date(Date.now() + 8 * 3600e3 - 24 * 3600e3).toISOString().slice(0, 10)

// A day of ModelScope's ledger, as /openapi/v1/magicubes/transactions gives it.
const day = (over = {}) => ({
  gmt_created: today,
  type: "EARN",
  rule_key: "daily_active",
  title: "注册并登录",
  total_amount: 200,
  count: 1,
  expire_days: 1,
  expire_at: `${tomorrow} 00:00:24`,
  ...over,
})

const spend = (amount, count = 1, on = today) => ({
  gmt_created: on,
  type: "SPEND_CONFIRM",
  rule_key: "api_inference",
  model_tier: "ultra",
  total_amount: amount,
  count,
})

// reply is what fetch gives back: the plugin reads the body as a stream, so
// a fake answers in kind. `raw` stands in for a body that isn't JSON, and
// `bytes` for one that is too large to read. `noLength` drops the
// content-length header, so the size cap has to be enforced while reading;
// `noBody` drops the stream, leaving only text() — the other branch of
// readBounded.
const reply = (hit) => {
  const text = hit.raw !== undefined ? hit.raw : JSON.stringify(hit.body ?? {})
  const bytes = hit.bytes !== undefined ? hit.bytes : new TextEncoder().encode(text)
  // `chunkBytes` hands the body over in pieces of at most that many bytes, the
  // way a socket does — a piece can end in the middle of a multi-byte
  // character. The default is one piece, which is what most tests want.
  const step = Math.max(1, hit.chunkBytes ?? bytes.length)
  const pieces = []
  for (let at = 0; at < bytes.length; at += step) pieces.push(bytes.subarray(at, at + step))
  return {
    status: hit.status ?? 200,
    headers: {
      get: (name) =>
        name.toLowerCase() !== "content-length" || hit.noLength ? null : String(bytes.length),
    },
    body: hit.noBody
      ? undefined
      : {
          getReader() {
            let at = 0
            return {
              async read() {
                if (at >= pieces.length) return { done: true, value: undefined }
                return { done: false, value: pieces[at++] }
              },
              async cancel() {},
              releaseLock() {},
            }
          },
        },
    text: async () => text,
  }
}

// fakeFetch answers each path with the given body.
function fakeFetch(responses) {
  const calls = []
  const fn = async (url) => {
    const path = new URL(url).pathname + new URL(url).search
    calls.push(path)
    const hit = responses[path]
    if (!hit) return reply({ status: 404, raw: "404 page not found" })
    return reply(hit)
  }
  fn.calls = calls
  return fn
}

// pinClock holds Date.now still for the duration of fn. json() reads the
// clock to turn a deadline into a budget, and the ticking-clock run moves
// every read a second on: a 60 ms deadline computed across two reads became
// the whole 8 s cap, and the test read as a hook held for ten seconds.
const pinClock = async (fn) => {
  const real = Date.now
  const at = Date.now()
  Date.now = () => at
  try {
    return await fn()
  } finally {
    Date.now = real
  }
}

const withFetch = async (responses, fn) => {
  const real = globalThis.fetch
  globalThis.fetch = fakeFetch(responses)
  try {
    return await fn(globalThis.fetch)
  } finally {
    globalThis.fetch = real
  }
}

test("the plugin declares its provider and one api sign-in method", () => {
  assert.equal(auth.provider, "msmoli")
  assert.equal(auth.methods.length, 1)
  assert.equal(auth.methods[0].type, "api")
  // prompts would put the token into metadata as well (host.js's save())
  assert.equal(auth.methods[0].prompts, undefined)
  assert.equal(auth.methods[0].authorize, undefined)
})

test("the config hook names the provider and registers no model", async () => {
  const config = {}
  await hooks.config(config)
  assert.equal(config.provider.msmoli.name, "ModelScope 魔粒")
  assert.equal(config.provider.msmoli.models, undefined)
})

test("the config hook keeps a provider name the user set", async () => {
  // magpie keeps a provider's name in providers.json and runs every config
  // hook on each start: writing ours over it would undo a rename made in its
  // UI, with no sign of why. Everything else the entry carries stays too.
  const config = { provider: { msmoli: { name: "我的魔搭", options: { note: "kept" } } } }
  await hooks.config(config)
  assert.equal(config.provider.msmoli.name, "我的魔搭")
  assert.deepEqual(config.provider.msmoli.options, { note: "kept" })
})

test("a provider entry that is not an object is no entry, and a name that is not a name is the default", async () => {
  // providers.json is another program's file and can arrive half-written or
  // hand-edited: the entry a string, the name blank or a number. Both guards
  // are `&&` — read as `||`, spreading a string writes its characters back
  // as index keys, and "" or 42 becomes the provider's only visible label.
  const past = { provider: { msmoli: "旧条目" } }
  await hooks.config(past)
  assert.deepEqual(past.provider.msmoli, { name: "ModelScope 魔粒" }, "a string is not an entry to spread")
  for (const name of ["", 42]) {
    const config = { provider: { msmoli: { name } } }
    await hooks.config(config)
    assert.equal(config.provider.msmoli.name, "ModelScope 魔粒", `${JSON.stringify(name)} is not a name to keep`)
  }
})

// ── Two sites, one provider ────────────────────────────────────────────────
// modelscope.cn and modelscope.ai are one backend — same paths, same grant
// rules, same 24-hour expiry — but separate accounts: an ms- token answers 401
// on the site it did not come from. So the card is one (`msmoli`) and each
// account's site is found from the token itself, on the first read the hook
// makes: the read goes to the domestic site and only a 401 sends it to the
// international one. The tests below pin each piece of that — the origin a
// read lands on, the plan line, the 401 wording, and that a known site is
// remembered instead of being probed on every poll.

const BALANCE_PATH = "/openapi/v1/magicubes/balance"
const TX_PATH = "/openapi/v1/magicubes/transactions?page=1&page_size=50"
const CN_ORIGIN = "https://modelscope.cn"
const INTL_ORIGIN = "https://modelscope.ai"

// withUrlFetch is withFetch that remembers the whole URL, not only the path:
// the two sites answer on identical paths, so the path-keyed fake cannot tell
// which origin was asked. A hit may be a function, called per request with the
// origin and the 1-based count for that path, for the reads that change
// between calls.
const withUrlFetch = async (responses, fn) => {
  const real = globalThis.fetch
  const urls = []
  const counts = new Map()
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    const u = new URL(url)
    const key = u.pathname + u.search
    const n = (counts.get(key) ?? 0) + 1
    counts.set(key, n)
    const hit = responses[key]
    if (!hit) return reply({ status: 404, raw: "404 page not found" })
    return reply(typeof hit === "function" ? hit(u.origin, n) : hit)
  }
  try {
    return await fn(urls)
  } finally {
    globalThis.fetch = real
  }
}

// bySite answers differently on the two origins of the same path.
const bySite = (cn, intl) => (origin) => (origin === CN_ORIGIN ? cn : intl)

// ledgerFailure reads the card usage answers when the balance was read but the
// ledger was not: the plan, the balance, and one window carrying the failure's
// own words. Today's numbers are "not said" (null / 0), never guessed, and the
// next poll reads the ledger again. A 401 is the sign-in's and still fails the
// whole card, so it never reaches here.
const ledgerFailure = (u) => {
  assert.equal(u.error, undefined, `the balance was read and must stand: ${u.error}`)
  const w = u.windows?.[0]
  assert.ok(w, `a card with the balance and the reason: ${JSON.stringify(u)}`)
  assert.equal(w.used, null, "today's numbers are not said")
  assert.equal(w.amount, 0, "nor is today's spend")
  assert.equal(w.limit, 0, "nor today's claim")
  return w.display
}

test("one provider serves both sites, and it is the only entry", () => {
  // A second provider would be a second card the user has to tell apart; the
  // token already says which site it is from.
  assert.equal(auth.provider, "msmoli")
  assert.equal(testables.CN.site, CN_ORIGIN)
  assert.equal(testables.INTL.site, INTL_ORIGIN)
})

test("a domestic token reads modelscope.cn and never .ai", async () => {
  const responses = {
    [BALANCE_PATH]: { body: { success: true, data: { available_balance: 5 } } },
    [TX_PATH]: { body: { success: true, data: { records: [] } } },
  }
  const { out, origins } = await withUrlFetch(responses, async (urls) => {
    const out = await auth.usage(async () => ({ type: "api", key: "ms-cn-site" }))
    return { out, origins: [...new Set(urls.map((u) => new URL(u).origin))] }
  })
  assert.ok(!out.error, out.error)
  assert.equal(out.plan, "魔搭社区")
  assert.deepEqual(origins, [CN_ORIGIN], `a domestic token must not reach .ai: ${origins}`)
})

test("an international token is found by its first 401 and then reads modelscope.ai", async () => {
  testables.sites.clear()
  const responses = {
    [BALANCE_PATH]: bySite({ status: 401, body: { message: "unauthorized" } }, { body: { success: true, data: { available_balance: 7 } } }),
    [TX_PATH]: bySite({ status: 401, body: { message: "unauthorized" } }, { body: { success: true, data: { records: [] } } }),
  }
  const token = "ms-intl-0000-0000-0000-000000000002"
  const { out, urls } = await withUrlFetch(responses, async (urls) => {
    const out = await auth.usage(async () => ({ type: "api", key: token }))
    return { out, urls: urls.slice() }
  })
  assert.ok(!out.error, out.error)
  assert.equal(out.plan, "魔搭社区（国际版）")
  assert.equal(new URL(urls[0]).origin, CN_ORIGIN, "the first read tries the domestic site")
  assert.equal(new URL(urls[1]).origin, INTL_ORIGIN, "the 401 sends it to the international one")
  assert.deepEqual(
    [...new Set(urls.slice(2).map((u) => new URL(u).origin))],
    [INTL_ORIGIN],
    `once the site is known every read stays there: ${urls.join(", ")}`,
  )
})

test("the site is remembered, so a later poll does not ask the other site", async () => {
  testables.sites.clear()
  const responses = {
    [BALANCE_PATH]: bySite({ status: 401, body: {} }, { body: { success: true, data: { available_balance: 1 } } }),
    [TX_PATH]: bySite({ status: 401, body: {} }, { body: { success: true, data: { records: [] } } }),
  }
  const token = "ms-intl-0000-0000-0000-000000000003"
  await withUrlFetch(responses, async () => auth.usage(async () => ({ type: "api", key: token })))
  const origins = await withUrlFetch(responses, async (urls) => {
    const out = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(!out.error, out.error)
    return [...new Set(urls.map((u) => new URL(u).origin))]
  })
  assert.deepEqual(origins, [INTL_ORIGIN], "the second poll must not probe .cn again")
})

test("the check-in reads the kept site directly too, with no domestic probe", async () => {
  // the check-in seeds the same cache the usage read does. Without it, the
  // first thing a restarted host does for an international account — the
  // check-in round — pays the domestic-site 401 even though the sign-in says
  // which site it is.
  testables.sites.clear()
  const dir = tmpDir("msmoli-checkseedsite-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const token = "ms-intl-0000-0000-0000-000000000025"
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async () => {} } } })
    const responses = {
      [TX_PATH]: bySite(
        { status: 401, body: {} },
        { body: { success: true, data: { records: [day()] } } },
      ),
      "/api/v1/users/login/info": bySite(
        { status: 401, body: {} },
        { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      ),
    }
    const { r, origins } = await withUrlFetch(responses, async (urls) => {
      const r = await p.auth.checkin(async () => ({ type: "api", key: token, site: INTL_ORIGIN }))
      return { r, origins: [...new Set(urls.map((u) => new URL(u).origin))] }
    })
    assert.equal(r.outcome, "done", r.message)
    assert.deepEqual(origins, [INTL_ORIGIN], `a kept site is read directly: ${origins}`)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("the site is written onto the sign-in, so a restarted host skips the 401", async () => {
  // The in-memory cache above dies with the process. What survives is the
  // sign-in in plugin-auth.json, and the host round-trips fields it does not
  // know (parseAuth is plain JSON.parse, writeAuth serializes the whole
  // object), so `site` is written there once instead of being re-probed after
  // every restart.
  testables.sites.clear()
  const dir = tmpDir("msmoli-sitesave-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const token = "ms-intl-0000-0000-0000-000000000021"
    const writes = []
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
    const responses = {
      [TX_PATH]: bySite(
        { status: 401, body: { message: "unauthorized" } },
        { body: { success: true, data: { records: [] } } },
      ),
      "/api/v1/users/login/info": bySite(
        { status: 401, body: { message: "unauthorized" } },
        { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      ),
    }
    await withUrlFetch(responses, async () => {
      await p.auth.checkin(async () => ({ type: "api", key: token }))
    })
    assert.equal(writes.length, 1, `the name and the site share one write: ${JSON.stringify(writes)}`)
    assert.equal(writes[0].body.site, INTL_ORIGIN, "the site the token was found on is kept")
    assert.equal(writes[0].body.accountId, "alice", "the name is written in the same write, not a second one")
    assert.equal(writes[0].body.key, token)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a sign-in carrying the site is read there directly, with no domestic probe", async () => {
  // What the write above is for: after a restart, the memory is empty and only
  // the sign-in remembers. The domestic site is not asked at all — the kept
  // value is authoritative, not a hint that saves nothing.
  testables.sites.clear()
  const token = "ms-intl-0000-0000-0000-000000000022"
  const responses = {
    [BALANCE_PATH]: bySite(
      { status: 401, body: {} },
      { body: { success: true, data: { available_balance: 3 } } },
    ),
    [TX_PATH]: bySite({ status: 401, body: {} }, { body: { success: true, data: { records: [] } } }),
  }
  const { out, origins } = await withUrlFetch(responses, async (urls) => {
    const out = await auth.usage(async () => ({ type: "api", key: token, site: INTL_ORIGIN }))
    return { out, origins: [...new Set(urls.map((u) => new URL(u).origin))] }
  })
  assert.ok(!out.error, out.error)
  assert.equal(out.plan, "魔搭社区（国际版）")
  assert.deepEqual(origins, [INTL_ORIGIN], `a kept site must not be probed again: ${origins}`)
})

test("a site value the plugin does not know is ignored, not trusted", async () => {
  // A hand-edited file, or a field a future host writes for its own reasons.
  // Only the two sites the plugin serves are taken, and anything else falls
  // back to the probe — a value read as a site would send the token, and
  // through it the session, to an origin this plugin never chose.
  testables.sites.clear()
  const token = "ms-intl-0000-0000-0000-000000000023"
  const responses = {
    [BALANCE_PATH]: bySite(
      { status: 401, body: {} },
      { body: { success: true, data: { available_balance: 3 } } },
    ),
    [TX_PATH]: bySite({ status: 401, body: {} }, { body: { success: true, data: { records: [] } } }),
  }
  const { out, origins } = await withUrlFetch(responses, async (urls) => {
    const out = await auth.usage(async () => ({ type: "api", key: token, site: "https://modelscope.evil.example" }))
    return { out, origins: [...new Set(urls.map((u) => new URL(u).origin))] }
  })
  assert.ok(!out.error, out.error)
  assert.deepEqual(origins, [CN_ORIGIN, INTL_ORIGIN], `an unknown site is not a site: ${origins}`)
})

test("a 200 that is not JSON is not remembered as the token's site", async () => {
  // A proxy's interstitial page answers 200 with HTML. That says nothing about
  // which site holds the session, and remembering it would hide the real site
  // for the rest of the process: the next read would go to .cn, meet a 401,
  // and report a valid international token as expired.
  testables.sites.clear()
  const token = "ms-intl-0000-0000-0000-000000000026"
  const real = globalThis.fetch
  let poisoned = true
  let first = true
  let seen = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    // only the balance is poisoned: the site is learned on the first read,
    // and that has to be the read that does not parse
    if (poisoned && first && u.origin === CN_ORIGIN && u.pathname === BALANCE_PATH) {
      first = false
      return reply({ raw: "<html>proxy interstitial</html>" })
    }
    if (u.origin === CN_ORIGIN) return reply({ status: 401, body: { message: "unauthorized" } })
    return reply({ body: { success: true, data: { records: [], available_balance: 4 } } })
  }
  try {
    // the same call now carries on to the other site, so the account works
    // even while the proxy is in the way
    const first = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(!first.error, `the other site answers: ${JSON.stringify(first)}`)
    assert.equal(first.plan, "魔搭社区（国际版）")
    assert.equal(testables.sites.get(token)?.site, INTL_ORIGIN, "the site that answered is the one kept")
    poisoned = false
    const out = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(!out.error, `the real site is still found: ${JSON.stringify(out)}`)
    assert.equal(out.plan, "魔搭社区（国际版）")
  } finally {
    globalThis.fetch = real
  }
})

test("a transient 500 from one site does not choose it either", async () => {
  // a 500 is the server failing, not the token being accepted there
  testables.sites.clear()
  const token = "ms-intl-0000-0000-0000-000000000028"
  const real = globalThis.fetch
  let first = true
  let seen = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (first && u.origin === CN_ORIGIN && u.pathname === BALANCE_PATH) {
      first = false
      return reply({ status: 500, body: { message: "internal" } })
    }
    if (u.origin === CN_ORIGIN) return reply({ status: 401, body: { message: "unauthorized" } })
    return reply({ body: { success: true, data: { records: [], available_balance: 4 } } })
  }
  try {
    const out = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(!out.error, `the other site answers: ${JSON.stringify(out)}`)
    assert.equal(out.plan, "魔搭社区（国际版）", `the international site is found: ${JSON.stringify(out)}`)
    assert.equal(testables.sites.get(token)?.site, INTL_ORIGIN, "a 500 is not an answer about the site")
  } finally {
    globalThis.fetch = real
  }
})

test("a 200 whose body denies the token does not choose the site either", async () => {
  // ModelScope can answer 200 with an envelope that says the request failed.
  // That is the API saying "not here", not accepting the token: remembering
  // the site would hide the other one for the rest of the process.
  testables.sites.clear()
  const token = "ms-intl-0000-0000-0000-000000000030"
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.origin === CN_ORIGIN) return reply({ body: { success: false, message: "unauthorized user" } })
    return reply({ body: { success: true, data: { records: [], available_balance: 8 } } })
  }
  try {
    const out = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(!out.error, `the international site answers: ${JSON.stringify(out)}`)
    assert.equal(out.plan, "魔搭社区（国际版）")
    assert.equal(testables.sites.get(token)?.site, INTL_ORIGIN, "the denying 200 did not choose the domestic site")
  } finally {
    globalThis.fetch = real
  }
})

test("when neither site gives an answer, the first site's failure is the one shown", async () => {
  // the domestic site answers 500 and the international one is unreachable:
  // there is no usable answer anywhere, and the card says what the first site
  // said rather than inventing one.
  testables.sites.clear()
  const token = "ms-nowhere-0000-0000-0000-000000000031"
  const real = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    seen.push(u.origin)
    if (u.origin === CN_ORIGIN) return reply({ status: 500, body: { message: "上游错误" } })
    throw new TypeError("fetch failed")
  }
  try {
    const out = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(out.error, `a failure is reported: ${JSON.stringify(out)}`)
    assert.match(out.error, /上游错误/, `the first site's failure is the one kept: ${out.error}`)
    assert.notEqual(out.signIn, "expired", "a 500 is not a dead token")
    assert.deepEqual([...new Set(seen)], [CN_ORIGIN, INTL_ORIGIN], `both sites are tried: ${seen}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a remembered site that answers 401 is forgotten and the token probed again", async () => {
  // A sign-in re-keyed with a token of the other site keeps the old `site`
  // until the next write. Trusting it would expire a valid account — so a 401
  // from the remembered site drops it and lets the probe decide.
  testables.sites.clear()
  const token = "ms-cn-rekeyed-0000-0000-0000-00000027"
  const real = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    seen.push(u.origin)
    if (u.origin === INTL_ORIGIN) return reply({ status: 401, body: {} })
    return reply({ body: { success: true, data: { records: [], available_balance: 6 } } })
  }
  try {
    const out = await auth.usage(async () => ({ type: "api", key: token, site: INTL_ORIGIN }))
    assert.ok(!out.error, `the domestic site serves it: ${JSON.stringify(out)}`)
    assert.equal(out.plan, "魔搭社区")
    assert.deepEqual([...new Set(seen)], [INTL_ORIGIN, CN_ORIGIN], `the probe runs after the 401: ${seen}`)
  } finally {
    globalThis.fetch = real
  }
})

test("the site that answered 401 is not asked again in the same probe", async () => {
  // A 401 is an answer about the token, not a fluke to retry: once the
  // remembered site has refused it, only the other site's answer can change
  // the verdict. Probing in the fixed order asks the refusing site a second
  // time on every poll of a dead token. Pinned on the raw request list — a
  // set comparison cannot tell the duplicate from the two distinct sites.
  testables.sites.clear()
  const token = "ms-cn-rekeyed-0000-0000-0000-000000000028"
  const seen = []
  await withUrlFetch(
    {
      [BALANCE_PATH]: { status: 401, body: { message: "unauthorized" } },
    },
    async (urls) => {
      const out = await auth.usage(async () => ({ type: "api", key: token, site: INTL_ORIGIN }))
      assert.equal(out.signIn, "expired")
      seen.push(...urls.filter((u) => u.includes(BALANCE_PATH)).map((u) => new URL(u).origin))
    },
  )
  assert.deepEqual(seen, [INTL_ORIGIN, CN_ORIGIN], `the refused site is asked once: ${seen}`)
})

test("a stale site on the sign-in is removed once the probe finds the domestic one", async () => {
  // The memory drop above only fixes the process it happened in. The sign-in
  // still names the old site, so without this every restart pays the same 401
  // again — and the write-back is the only place that can remove it.
  testables.sites.clear()
  const dir = tmpDir("msmoli-stalesite-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const token = "ms-cn-stale-0000-0000-0000-000000029"
    const writes = []
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
    const real = globalThis.fetch
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.origin === INTL_ORIGIN) return reply({ status: 401, body: {} })
      return reply({ body: { success: true, data: { records: [day()], available_balance: 5, total: 1 } } })
    }
    try {
      await withUrlFetch(
        {
          [TX_PATH]: bySite(
            { body: { success: true, data: { records: [day()], total: 1 } } },
            { status: 401, body: {} },
          ),
          "/api/v1/users/login/info": bySite(
            { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
            { status: 401, body: {} },
          ),
        },
        async () => {
          await p.auth.checkin(async () => ({ type: "api", key: token, site: INTL_ORIGIN }))
        },
      )
    } finally {
      globalThis.fetch = real
    }
    assert.equal(writes.length, 1, `one write carries the name and the removal: ${JSON.stringify(writes)}`)
    assert.equal("site" in writes[0].body, false, `the stale site is gone: ${JSON.stringify(writes[0].body)}`)
    assert.equal(writes[0].body.accountId, "alice", "the name still lands in the same write")
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a domestic sign-in carries no site field, because the probe tries it first", async () => {
  // Writing the domestic site would cost a locked auth.set on every account
  // and save no request: a probe already goes there first.
  testables.sites.clear()
  const dir = tmpDir("msmoli-cnsite-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
    await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
          body: { success: true, data: { records: [day()] } },
        },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      async () => {
        await p.auth.checkin(async () => ({ type: "api", key: "ms-cnsite-0000-0000-0000-000000000024" }))
      },
    )
    assert.equal(writes.length, 1, "the name alone is worth a write")
    // absent, not present-as-undefined: a key with an undefined value is still
    // a key to JSON.stringify's replacer chains and to `in` checks, and the
    // host store writes what it is handed
    assert.equal("site" in writes[0].body, false, `the domestic site is not written: ${JSON.stringify(writes[0].body)}`)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a domestic site that cannot be reached still lets an international token be found", async () => {
  // The domestic site can be unreachable on a network where the international
  // one answers — and the token is a fact, not a guess made from whichever
  // request happened to work. A transport error must therefore move on to the
  // other site, not end the read.
  testables.sites.clear()
  const token = "ms-intl-0000-0000-0000-000000000007"
  const real = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    seen.push(u.origin)
    if (u.origin === CN_ORIGIN) throw new TypeError("fetch failed")
    const hit = {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 2 } } },
      [TX_PATH]: { body: { success: true, data: { records: [] } } },
    }[u.pathname + u.search]
    return reply(hit)
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(!u.error, u.error)
    assert.equal(u.plan, "魔搭社区（国际版）")
    assert.deepEqual([...new Set(seen)], [CN_ORIGIN, INTL_ORIGIN])
  } finally {
    globalThis.fetch = real
  }
})

test("when both sites cannot be reached, the card says so instead of expiring the account", async () => {
  // A transport failure says nothing about the token: reporting it as a dead
  // token would sign the account out over a proxy problem. Both sites are
  // tried, and what comes back is the network wording.
  testables.sites.clear()
  const real = globalThis.fetch
  let n = 0
  globalThis.fetch = async () => {
    n += 1
    throw new TypeError("fetch failed")
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-nowhere-0000-0000-0000-000000000008" }))
    assert.equal(n, 2, "both sites are tried before giving up")
    assert.match(u.error, /请求失败/, u.error)
    assert.notEqual(u.signIn, "expired", "a network failure is not a revoked token")
  } finally {
    globalThis.fetch = real
  }
})

test("when both sites fail differently, the first site's failure is the one reported", async () => {
  // siteRead keeps the *first* failure (`firstError ??= e`) because the
  // domestic site is the one the token most often belongs to: its failure is
  // the one the user was closest to. A fixture that fails both sites the same
  // way cannot see the difference — `firstError = e` kept the suite green —
  // so the two sites fail differently here: whichever wording the card shows
  // says which failure was kept.
  testables.sites.clear()
  const token = "ms-first-err-0000-0000-0000-000000000011"
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.origin === CN_ORIGIN) throw new Error("proxyconnect tcp: dial tcp 127.0.0.1:7890: i/o timeout")
    throw new Error("The operation timed out")
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: token }))
    assert.match(u.error, /代理连不上/, `the domestic site's failure is the one kept, got: ${u.error}`)
    assert.doesNotMatch(u.error, /请求超时/, `the second site's timeout must not replace it: ${u.error}`)
    assert.notEqual(u.signIn, "expired", "a transport failure is not a revoked token")
  } finally {
    globalThis.fetch = real
  }
})

test("two accounts of one provider, each on its own site, keep their own plan line", async () => {
  // The single card holds both sites at once: a domestic account and an
  // international one must not be shown as the same site just because they
  // share a provider id.
  testables.sites.clear()
  const responses = {
    [BALANCE_PATH]: (origin) =>
      origin === CN_ORIGIN ? { body: { success: true, data: { available_balance: 5 } } } : { body: { success: true, data: { available_balance: 9 } } },
    [TX_PATH]: { body: { success: true, data: { records: [] } } },
  }
  // the international token meets a 401 on .cn; the domestic one does not
  const cn = await withUrlFetch(
    { ...responses, [BALANCE_PATH]: (origin) => (origin === CN_ORIGIN ? { body: { success: true, data: { available_balance: 5 } } } : { status: 401, body: {} }) },
    async () => auth.usage(async () => ({ type: "api", key: "ms-cn-two-0000-0000-0000-000000000009" })),
  )
  const intl = await withUrlFetch(
    { ...responses, [BALANCE_PATH]: (origin) => (origin === CN_ORIGIN ? { status: 401, body: {} } : { body: { success: true, data: { available_balance: 9 } } }) },
    async () => auth.usage(async () => ({ type: "api", key: "ms-intl-two-0000-0000-0000-000000000010" })),
  )
  assert.equal(cn.plan, "魔搭社区")
  assert.equal(intl.plan, "魔搭社区（国际版）")
  assert.equal(cn.balance, "5 魔粒可用")
  assert.equal(intl.balance, "9 魔粒可用")
})

test("the remembered sites are bounded, and the oldest goes first", async () => {
  // A long-lived host sees tokens come and go; an unbounded map would keep
  // every one of them for the life of the process. Same shape as `names`.
  testables.sites.clear()
  const response = {
    [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
    [TX_PATH]: { body: { success: true, data: { records: [] } } },
  }
  const tokens = Array.from({ length: 65 }, (_, i) => `ms-bound-${String(i).padStart(4, "0")}-0000-0000-000000000011`)
  await withUrlFetch(response, async () => {
    for (const key of tokens) await auth.usage(async () => ({ type: "api", key }))
  })
  assert.equal(testables.sites.size, 64, "the cache is capped at 64 tokens")
  assert.equal(testables.sites.has(tokens[0]), false, "the oldest token is the one evicted")
  assert.equal(testables.sites.has(tokens[64]), true, "the newest is kept")
})

test("a deferred day is bounded like the remembered sites", async () => {
  // An `inactive` after noon buys one half-hour re-read, remembered per token
  // for the day. The map is pruned of other days, but a single day of tokens
  // (a deleted account's included) would still grow for the life of a
  // long-lived host; the bound is the same 64 the site cache uses.
  testables.deferred.clear()
  const token = (i) => `ms-defer-${String(i).padStart(4, "0")}-0000-0000-000000000029`
  await withWindow(false, `${today} 14:30:00`, async () => {
    for (let i = 0; i < 65; i += 1) {
      await withFetch(
        {
          [TX_PATH]: { body: { success: true, data: { records: [] } } },
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        },
        async () => auth.checkin(async () => ({ type: "api", key: token(i) })),
      )
    }
  })
  assert.equal(testables.deferred.size, 64, "the deferral map is capped at 64 tokens")
  assert.equal(testables.deferred.has(token(0)), false, "the oldest is the one evicted")
  assert.equal(testables.deferred.has(token(64)), true, "the newest is kept")
  testables.deferred.clear()
})

test("a day written with a tail the contract does not name still reads as that day", () => {
  // onDay compares the date PART of the stamp, and that looseness is the
  // point: ModelScope writes Beijing local time with no zone ("2026-11-07"
  // or "2026-11-07 09:13:40"). If the column ever grew a zone or a tail we
  // do not name, the row still stands for the day it says. The other
  // reading — "a shape I do not parse is not today" — empties the ledger,
  // the check-in answers inactive, and inactive SETTLES the day: the
  // comment at onDay says exactly this, and a row silently dropped is worse
  // for the user than a day off by the shift. Pinned so a future tightening
  // has to be a decision, not a refactor.
  const { onDay } = testables
  assert.equal(onDay("2026-11-07T16:00:00Z", "2026-11-07"), true, "a zone marker is read by its day part, not refused")
  assert.equal(onDay("2026-11-07T23:59:59+08:00", "2026-11-07"), true, "an offset likewise")
  assert.equal(onDay("2026-11-07 09:13:40.123", "2026-11-07"), true, "so is a fraction of seconds")
  // what IS refused is a stamp that does not START with the day, or whose
  // ten characters are not a date, or that runs straight on into a digit:
  // those are the shapes where the day part is a lie
  assert.equal(onDay("2026-11-0709:13:40", "2026-11-07"), false, "the day running into a digit is not a stamp")
  assert.equal(onDay("更新于 2026-11-07", "2026-11-07"), false, "a mention is not a stamp")
  assert.equal(onDay("2026-13-07", "2026-13-07"), true, "onDay does not calendar-check the month")
})
test("a malformed stamp is not read as today", () => {
  // The comparison is the date's first ten characters, so a stamp that runs
  // straight on into a digit ("2026-10-2609:13:40") has the same prefix as a
  // real one. Nothing writes that today; reading it as today's row would
  // count a malformed row as this run's claim.
  const { onDay } = testables
  assert.equal(onDay(today, today), true, "a bare date is the day")
  assert.equal(onDay(`${today} 09:13:40`, today), true, "a time after a space is the day")
  assert.equal(onDay(`${today}T09:13:40`, today), true, "so is an ISO T")
  assert.equal(onDay(`${today}09:13:40`, today), false, "a stamp running into a digit is not")
  // the T is the zone marker, and a real one is followed by a time — not by
  // anything at all (measured: a row stamped "2026-11-29Tgarbage" was read as
  // today's row, and the check-in answered done on it)
  assert.equal(onDay(`${today}Tgarbage`, today), false, "a T with no time after it is no zone marker")
  assert.equal(onDay(`${today}T`, today), false, "nor is a bare T")
  // ...and the digits have to be a time: "T24:99" is the next day's hour on a
  // clock that has none, and a row stamped with it settled the day's claim
  // (round 14). The same for the site's space spelling, which skipped the
  // time entirely.
  assert.equal(onDay(`${today}T24:99`, today), false, "an hour past 23 is no time")
  assert.equal(onDay(`${today}T99:99`, today), false, "nor is a minute past 59")
  assert.equal(onDay(`${today}T12:60`, today), false, "nor a minute of 60")
  assert.equal(onDay(`${today}T12:30:60`, today), false, "nor a second of 60")
  assert.equal(onDay(`${today}T23:59`, today), true, "the last minute of the day is the day")
  assert.equal(onDay(`${today} 9garbage`, today), false, "a digit behind a space is a time, not prose")
  assert.equal(onDay(`${today} 15:61:00`, today), false, "the space spelling's minutes are checked too")
  assert.equal(onDay(`${today} 15:35:35`, today), true, "the site's own spelling is the day")
  assert.equal(onDay(`${today} expired`, today), true, "prose after the date is still the date")
  assert.equal(onDay(yesterday, today), false, "and another day is another day")
})

test("a FIFO where the config file should be does not hang the check-in", async (t) => {
  // readFileSync on a named pipe waits for a writer that may never come, and
  // the read sits inside the hook: the 25-second budget cannot fire because
  // the thread never reaches its timers. Measured: a FIFO at the config path
  // answered a 3 s and a 28 s probe with a timeout and no object at all.
  const dir = tmpDir("msmoli-fifo-")
  const fifo = join(dir, "msmoli.json")
  const made = spawnSync("mkfifo", [fifo])
  if (made.status !== 0) {
    return t.skip("mkfifo is not available on this platform")
  }
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  process.env.MAGPIE_MSMOLI_CONFIG = fifo
  // the clock is pinned past the default window (08:30-10:00 Beijing). Where
  // the fifo does not reach the guard's EISDIR answer (windows-latest's msys
  // mkfifo does not stat as non-regular), the config reads back as "no
  // overrides" and the default window applies — measured by the CI outcome,
  // which was the default window's: a run before the window answers
  // "09:25 后自动领取" instead of claiming. The assertion is about the pipe
  // not hanging the claim, not about the wall clock the suite ran at:
  // measured red on windows CI at 01:01 Beijing with the same tree that was
  // green at 18:42 Beijing.
  const realNow = Date.now
  Date.now = () => Date.parse(`${today} 10:30:00`.replace(" ", "T") + "+08:00")
  try {
    const r = await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        [TX_PATH]: { body: { success: true, data: { records: [day()] } } },
      },
      async () => auth.checkin(async () => ({ type: "api", key: "ms-fifo-0000-0000-0000-000000000040" })),
    )
    assert.equal(r.outcome, "done", `a pipe is not a config file: ${JSON.stringify(r)}`)
  } finally {
    Date.now = realNow
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a FIFO where providers.json should be is not read either", async (t) => {
  // the same synchronous read sits on the write-back path (aliasOf); a pipe
  // there hung the check-in the same way, just one file later
  const dir = tmpDir("msmoli-fifo-p-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const made = spawnSync("mkfifo", [join(dir, "providers.json")])
  if (made.status !== 0) {
    return t.skip("mkfifo is not available on this platform")
  }
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async () => {} } } })
    const r = await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        [TX_PATH]: { body: { success: true, data: { records: [day()] } } },
      },
      async () => p.auth.checkin(async () => ({ type: "api", key: "ms-fifo-p-0000-0000-0000-000000000041" })),
    )
    assert.equal(r.outcome, "done", `a pipe is not a provider file: ${JSON.stringify(r)}`)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a socket where the config file should be keeps the window off", async (t) => {
  // a unix socket is there and never going to be JSON — the same answer a
  // directory and a pipe get: the window is off, not the default one. The
  // fd-first reader reports the open's own errno (a socket's is
  // platform-specific), and a denylist of codes let that errno through as
  // "no overrides" — measured 2026-12-10: the default window came back where
  // the stat-first reader had answered off.
  const dir = tmpDir("msmoli-sockcfg-")
  const sock = join(dir, "msmoli.json")
  const server = net.createServer()
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(sock, resolve)
    })
  } catch {
    return t.skip("a unix socket at a filesystem path is not available on this platform")
  }
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const realNow = Date.now
  // pinned before the default window: the default window defers there, the
  // off window claims now — the two answers differ
  Date.now = () => Date.parse(`${today} 07:00:00`.replace(" ", "T") + "+08:00")
  try {
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async () => {} } } })
    const r = await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        [TX_PATH]: { body: { success: true, data: { records: [] } } },
      },
      async () => p.auth.checkin(async () => ({ type: "api", key: "ms-sockcfg-0000-0000-000000000043" })),
    )
    assert.doesNotMatch(r.message, /后自动领取/, `a socket is not a config file; the window must stay off: ${JSON.stringify(r)}`)
  } finally {
    Date.now = realNow
    server.close()
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a config file past the reader's ceiling keeps the window off", async () => {
  // the host-side reader took the CLI reader's ceiling: a bigger file is
  // "there and unreadable", the same answer as a pipe. Read as "no
  // overrides" it would apply the default window — here an in-window pair
  // the big file names, which the ceiling must ignore.
  assert.equal(testables.stateMax, MAX_CONFIG, "the host reader's ceiling and the CLI reader's are one number")
  const dir = tmpDir("msmoli-bigcfg-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: ["08:30", "10:00"], pad: "x".repeat(testables.stateMax) }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const realNow = Date.now
  Date.now = () => Date.parse(`${today} 07:00:00`.replace(" ", "T") + "+08:00")
  try {
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async () => {} } } })
    const r = await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        [TX_PATH]: { body: { success: true, data: { records: [] } } },
      },
      async () => p.auth.checkin(async () => ({ type: "api", key: "ms-bigcfg-0000-0000-000000000044" })),
    )
    assert.doesNotMatch(r.message, /后自动领取/, `an over-ceiling config must read as unreadable, not as the window it names: ${JSON.stringify(r)}`)
  } finally {
    Date.now = realNow
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a relative MAGPIE_MSMOLI_CONFIG is not resolved against the host's cwd", async () => {
  // The env var is a path the user sets; a relative one is resolved against
  // whatever folder magpie was started in, so the file read is not the one the
  // user meant — and with none there the window falls back to the default
  // 08:30-10:00, silently ignoring the `checkinWindow: false` the user wrote.
  // The XDG variable is refused for exactly this reason; the override is now
  // too, and the host's own folder is used instead. The clock is pinned
  // before the default window so the two readings answer differently.
  const dir = tmpDir("msmoli-relcfg-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  process.env.MAGPIE_MSMOLI_CONFIG = "msmoli-relative.json"
  const realNow = Date.now
  Date.now = () => Date.parse(`${today} 07:00:00`.replace(" ", "T") + "+08:00")
  try {
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async () => {} } } })
    let reads = 0
    let pasted = false
    const real = globalThis.fetch
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      const path = u.pathname + u.search
      if (path === "/api/v1/users/login/info") return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
      reads += 1
      const records = reads === 1 ? [] : [day()]
      return reply({ body: { success: true, data: { records } } })
    }
    try {
      const r = await p.auth.checkin(async () => ({ type: "api", key: "ms-relcfg-0000-0000-000000000030" }))
      assert.equal(r.outcome, "claimed", `the folder's own file must be read: ${r.message}`)
    } finally {
      globalThis.fetch = real
    }
  } finally {
    Date.now = realNow
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a token both sites refuse is expired, and says so", async () => {
  testables.sites.clear()
  const refused = { status: 401, body: { success: false, message: "Invalid authentication" } }
  const u = await withFetch({ [BALANCE_PATH]: refused, [TX_PATH]: refused }, async () =>
    auth.usage(async () => ({ type: "api", key: "ms-dead-0000-0000-0000-000000000004" })),
  )
  assert.equal(u.signIn, "expired")
  assert.match(u.error, /令牌失效/, u.error)
  assert.match(u.error, /401/, u.error)
  // and it must not blame one site for a token neither accepted
  assert.match(u.error, /任一站点/, u.error)
})

test("both sites refusing in different shapes still name neither site", async () => {
  // measured: CN answers HTTP 401, INT answers HTTP 200 with Code 401 in the
  // envelope. Both are the site refusing the token in ModelScope's own words
  // (scope.md reads a 200/Code401 body as a refusal), but only the 401 status
  // reached the "every site refused" verdict — the mixed shapes named the
  // domestic site, telling the user the token was fine on the other one.
  testables.sites.clear()
  const responses = {
    [BALANCE_PATH]: bySite(
      { status: 401, body: { message: "unauthorized" } },
      { body: { Code: 401, Success: false, Message: "Unauthorized" } },
    ),
    [TX_PATH]: bySite(
      { status: 401, body: { message: "unauthorized" } },
      { body: { Code: 401, Success: false, Message: "Unauthorized" } },
    ),
  }
  const u = await withUrlFetch(responses, async () =>
    auth.usage(async () => ({ type: "api", key: "ms-dead-0000-0000-0000-000000000032" })),
  )
  assert.equal(u.signIn, "expired")
  assert.match(u.error, /任一站点/, u.error)
})

test("the international check-in claims on modelscope.ai and never touches .cn", async () => {
  testables.sites.clear()
  const records = [day(), day({ rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 })]
  const responses = {
    [TX_PATH]: (origin, n) =>
      origin === CN_ORIGIN ? { status: 401, body: { message: "unauthorized" } } : { body: { success: true, data: { records: n <= 2 ? [] : records } } },
    "/api/v1/users/login/info": bySite(() => ({ status: 401, body: {} }), { body: { Code: 200, Success: true, Data: { NickName: "alice" } } }),
  }
  const token = "ms-intl-0000-0000-0000-000000000005"
  const { r, urls } = await withUrlFetch(responses, async (urls) => {
    const r = await auth.checkin(async () => ({ type: "api", key: token }))
    return { r, urls: urls.slice() }
  })
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 250)
  assert.ok(urls.some((u) => u.startsWith(INTL_ORIGIN) && u.includes("/api/v1/users/login/info")), `the touch must reach .ai: ${urls.join(", ")}`)
  assert.ok(!urls.some((u) => u.startsWith(CN_ORIGIN) && u.includes("/api/v1/users/login/info")), `the touch must not reach .cn: ${urls.join(", ")}`)
})

test("a 401 after the site is known names that site", async () => {
  testables.sites.clear()
  const token = "ms-intl-0000-0000-0000-000000000006"
  const ok = {
    [BALANCE_PATH]: bySite({ status: 401, body: {} }, { body: { success: true, data: { available_balance: 1 } } }),
    [TX_PATH]: bySite({ status: 401, body: {} }, { body: { success: true, data: { records: [] } } }),
  }
  // first, find the site with a successful read
  await withUrlFetch(ok, async () => {
    const u = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(!u.error, u.error)
  })
  // then the ledger refuses: the card must name the site that refused
  const u = await withFetch(
    { [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } }, [TX_PATH]: { status: 401, body: { message: "unauthorized" } } },
    async () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.equal(u.signIn, "expired")
  assert.match(u.error, /令牌失效或不属于国际站（HTTP 401）/, u.error)
})

test("a 200 whose envelope names a proxy is not read as the token being refused", async () => {
  // The login layer answers some refusals with HTTP 200 and the code inside
  // the envelope, and that code is read as the sign-in being dead. A proxy in
  // front of the site answers 200 with an envelope of its own, and its
  // "proxy": "upstream" field or "proxy authentication required" message said
  // the path was refusing, not the token — the card told the user to sign in
  // again and a re-login would not have changed it. The 200 path asks the same
  // question the HTTP 401 path asks (awaitsSignIn) before it says "expired".
  const token = "ms-test-200proxy-0001"
  const u = await withFetch(
    {
      [BALANCE_PATH]: { status: 200, body: { success: false, code: 401, message: "proxy authentication required", proxy: "upstream" } },
      [TX_PATH]: { status: 200, body: { success: false, code: 401, message: "proxy authentication required", proxy: "upstream" } },
    },
    async () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.notEqual(u.signIn, "expired", `a proxy's refusal was read as a dead token: ${JSON.stringify(u)}`)
  assert.ok(!/令牌失效/.test(u.error ?? ""), `the card said the token died: ${JSON.stringify(u.error)}`)

  // the site's own 200 + 401 code is still the sign-in: the field is absent
  // and the words are ModelScope's
  const dead = await withFetch(
    {
      [BALANCE_PATH]: { status: 200, body: { Code: 401, Success: false, Message: "Unauthorized" } },
      [TX_PATH]: { status: 200, body: { Code: 401, Success: false, Message: "Unauthorized" } },
    },
    async () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.equal(dead.signIn, "expired", `the site's own refusal stopped being read: ${JSON.stringify(dead)}`)
})

test("a 403 that names a proxy challenge is the path's, not the site's risk control", async () => {
  // riskShaped decides whether a 403 is ModelScope refusing by policy, and it
  // excused a body naming a proxy, a gateway or a re-authentication. A proxy
  // that answers "WWW-Authenticate: Basic realm=corp" names none of those
  // three, so the card told the user ModelScope's risk control had blocked
  // them — and waiting for it to lift would never have helped.
  const token = "ms-test-403challenge-01"
  const u = await withFetch(
    {
      [BALANCE_PATH]: { status: 403, body: { success: false, message: "WWW-Authenticate: Basic realm=corp" } },
      [TX_PATH]: { status: 403, body: { success: false, message: "WWW-Authenticate: Basic realm=corp" } },
    },
    async () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.ok(!/风控/.test(u.error ?? ""), `a proxy challenge was read as the site's risk control: ${JSON.stringify(u.error)}`)
  assert.ok(/不是魔搭的/.test(u.error ?? ""), `the path's own words were not used: ${JSON.stringify(u.error)}`)

  // the site's own 403 is still risk control
  const risk = await withFetch(
    {
      [BALANCE_PATH]: { status: 403, body: { success: false, Code: 403, Message: "blocked" } },
      [TX_PATH]: { status: 403, body: { success: false, Code: 403, Message: "blocked" } },
    },
    async () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.match(risk.error ?? "", /风控/, `the site's own 403 stopped being read as risk control: ${JSON.stringify(risk.error)}`)
})

test("a 403 body too deep to stringify is no risk control, and the other site still answers", async () => {
  // riskShaped reads the body's text through JSON.stringify; the loader's own
  // parse is iterative, so a body nested ten thousand levels arrives fine and
  // the stringify then overflowed the stack. The throw left the site walk
  // before the second site was ever asked, and the card carried the ledger's
  // "账单格式不认识：嵌套过深" for what was a path's 403. A body this reading
  // cannot flatten is no evidence of risk control either: the other site's
  // answer must stand.
  const token = "ms-test-403deep-001"
  const deep = `{"success":false,"pad":${"[".repeat(10000)}${"]".repeat(10000)}}`
  testables.sites.set(token, testables.CN)
  try {
    const responses = {
      [BALANCE_PATH]: bySite({ status: 403, raw: deep }, { body: { success: true, data: { available_balance: 5 } } }),
      [TX_PATH]: bySite({ status: 403, raw: deep }, { body: { success: true, data: { records: [] } } }),
    }
    const u = await withUrlFetch(responses, async () => auth.usage(async () => ({ type: "api", key: token })))
    assert.equal(u.error, undefined, `the other site's answer must stand: ${JSON.stringify(u)}`)
    assert.match(String(u.balance), /5 魔粒可用/, `the balance from the answering site is the card's: ${JSON.stringify(u)}`)
  } finally {
    testables.sites.clear()
  }
})

test("what the two sites say is ranked by what it says, not by which was asked first", async () => {
  // Both sites fail. The order they are asked in depends on which site the
  // token was remembered on, so a priority decided by arrival makes the card's
  // message depend on history: the first 4xx won. A ModelScope-shaped 403 is
  // the one failure that says the site knows this token and refused it by
  // policy, so it outranks every other failure; among the rest the first is
  // still the one reported (it is the one the user was closest to).
  //
  // The refusal a stale remembered site gives is deliberately NOT ranked
  // above a 4xx: every token meets a 401 on the site it does not belong to, so
  // reading it as proof would sign a live login out (see "a stale remembered
  // site's 401 does not take a live sign-in down with it").
  const cases = [
    { name: "remembered on the domestic site", token: "ms-rank-0000-0000-0000-000000000031", known: "cn" },
    { name: "remembered on the international site", token: "ms-rank-0000-0000-0000-000000000032", known: "intl" },
  ]
  for (const c of cases) {
    testables.sites.clear()
    testables.sites.set(c.token, c.known === "cn" ? testables.CN : testables.INTL)
    // the site asked first answers a plain 4xx (a path answer), the other a
    // ModelScope 403; whichever comes first, the 403 is the report
    const responses = {
      [BALANCE_PATH]: bySite({ status: 404, body: { message: "not found" } }, { status: 403, body: { success: false, code: "RiskControl" } }),
      [TX_PATH]: bySite({ status: 404, body: { message: "not found" } }, { status: 403, body: { success: false, code: "RiskControl" } }),
    }
    const u = await withUrlFetch(responses, async () => auth.usage(async () => ({ type: "api", key: c.token })))
    assert.match(u.error, /风控/, `${c.name}: the 403 is the answer that names the token: ${u.error}`)
    assert.match(u.error, /HTTP 403/, `${c.name}: and the status code troubleshooting.md promises: ${u.error}`)
    assert.equal(u.signIn, "", `${c.name}: a 403 is not a bad token`)
  }
  testables.sites.clear()
})

test("checkin claims when the day had no daily_active", async () => {
  const before = { "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } } }
  const after = {
    "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
      body: { success: true, data: { records: [day(), day({ rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 })] } },
    },
    "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
  }
  // the first read is empty, the second has the grants
  let reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    const path = u.pathname + u.search
    if (path === "/api/v1/users/login/info") return reply(after[path])
    reads += 1
    return reply(reads === 1 ? before[path] : after[path])
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "claimed")
    assert.equal(r.credit, 250)
    assert.match(r.message, /250/)
  } finally {
    globalThis.fetch = real
  }
})

test("checkin reports done when the day already had daily_active", async () => {
  const body = { success: true, data: { records: [day()] } }
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "done")
      assert.equal(r.credit, 200)
    },
  )
})

// ── The streak ──────────────────────────────────────────────────────────────
// The host prints "{n}-day streak" beside a done/claimed answer only when the
// result carries a streak (host.js: r.streak ? … : "" — num() reads anything
// but a finite number as 0), so the plugin's whole job is to count the run
// the ledger shows, and to say nothing when it cannot see the whole run.

// daysBack is the Beijing date label `n` days before today, the shape
// streakOf walks over.
const daysBack = (n) =>
  new Date(Date.parse(`${today}T00:00:00Z`) - n * 86400e3).toISOString().slice(0, 10)

test("the check-in reports the run of daily grants ending today", async () => {
  const records = [day(), day({ gmt_created: daysBack(1) }), day({ gmt_created: daysBack(2) })]
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000031" }))
      assert.equal(r.outcome, "done")
      assert.equal(r.streak, 3, `three days in a row: ${JSON.stringify(r)}`)
    },
  )
})

test("a day without a grant ends the run, and what came before it is not counted", async () => {
  // today, no grant yesterday, grants on the two days before: the run is 1,
  // not 3 — a streak counts consecutive days, not days.
  const records = [day(), day({ gmt_created: daysBack(2) }), day({ gmt_created: daysBack(3) })]
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000032" }))
      assert.equal(r.streak, 1, `a gap yesterday restarts the count: ${JSON.stringify(r)}`)
    },
  )
})

test("no run is reported for a ledger holding yesterday's grant but not today's", async () => {
  // The hooks only ask for a streak on done/claimed, where today's grant is
  // in hand. Called with a page that stops yesterday, the answer is "not
  // known" — counting from yesterday would print a run that is not today's.
  assert.equal(
    await streakOf([day({ gmt_created: daysBack(1) })], today, 1, null, Date.now() + 1000),
    undefined,
  )
  assert.equal(await streakOf([day()], today, 1, null, Date.now() + 1000), 1, "today alone is a 1-day run")
})

test("a claim that just landed reports the streak from the page it landed on", async () => {
  // the claimed path reads the ledger again after the touch; the run has to
  // come from that read, not from the empty one before it.
  const real = globalThis.fetch
  let reads = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname !== "/openapi/v1/magicubes/transactions") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    reads += 1
    const records = reads === 1 ? [] : [day(), day({ gmt_created: daysBack(1) })]
    return reply({ body: { success: true, data: { records } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000033" }))
    assert.equal(r.outcome, "claimed", r.message)
    assert.equal(r.streak, 2, `today and yesterday: ${JSON.stringify(r)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a run that continues past page 1 is followed onto page 2", async () => {
  // The live account this was written for: page 1 is full (50 rows, 16 days)
  // and its oldest row is still a daily grant, with one more row on page 2.
  // `total` is what says page 2 exists; the run's end is only there.
  const first = Array.from({ length: 50 }, (_, i) => day({ gmt_created: daysBack(i) }))
  const second = Array.from({ length: 10 }, (_, i) => day({ gmt_created: daysBack(50 + i) }))
  const real = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname !== "/openapi/v1/magicubes/transactions") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    seen.push(u.searchParams.get("page"))
    const page = Number(u.searchParams.get("page"))
    return reply({
      body: { success: true, data: { page, page_size: 50, total: 60, records: page === 1 ? first : second } },
    })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000034" }))
    assert.equal(r.outcome, "done")
    assert.equal(r.streak, 60, `the run runs onto page 2: ${JSON.stringify(r)}`)
    // the first ask also touched login/info (the name was unknown), so the
    // ledger was read once before and once after, then walked for the streak
    assert.deepEqual(seen, ["1", "1", "2"], `page 2 is read once, not once per walk step: ${seen}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a page whose total is its own row count is the whole ledger, and no second page is asked for", async () => {
  // 50 rows in the ledger, 50 on the page: the run really does end at the
  // oldest row, and the streak is exact — no extra request to prove it.
  const records = Array.from({ length: 50 }, (_, i) => day({ gmt_created: daysBack(i) }))
  const real = globalThis.fetch
  let ledgerReads = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname !== "/openapi/v1/magicubes/transactions") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    ledgerReads += 1
    return reply({ body: { success: true, data: { page: 1, page_size: 50, total: 50, records } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000035" }))
    assert.equal(r.streak, 50, `a complete ledger gives an exact run: ${JSON.stringify(r)}`)
    // the baseline and the read after the touch on the first ask: the touch ran
    // for the name, and a grant can land with it
    assert.equal(ledgerReads, 2, "a complete page needs no second page")
  } finally {
    globalThis.fetch = real
  }
})

test("an exactly full page with no total reads one more page to learn it was whole", async () => {
  // 50 rows is the page size: a missing total there cannot say whether the
  // ledger goes on. Dropping the run would be a number the plugin never
  // needed to lose — the next page is empty, the ledger ended, and the run is
  // told.
  const records = Array.from({ length: 50 }, (_, i) => day({ gmt_created: daysBack(i) }))
  const real = globalThis.fetch
  let ledgerReads = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname !== "/openapi/v1/magicubes/transactions") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    ledgerReads += 1
    if (u.searchParams.get("page") === "2") return reply({ body: { success: true, data: { records: [] } } })
    return reply({ body: { success: true, data: { records } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000047" }))
    assert.equal(r.streak, 50, `an empty second page says the first was whole: ${JSON.stringify(r)}`)
    // one baseline, one after the touch, one more to prove the end
    assert.equal(ledgerReads, 3, "one page more to prove the end")
  } finally {
    globalThis.fetch = real
  }
})

test("a later page whose shape is unreadable stops the walk, it does not fail the hook", async () => {
  // records() throwing on page 2 (no data, records not a list) escaped dayRows
  // and failed the whole check-in with its sentence, throwing away the first
  // page's rows — where the same page answering 500 stops the walk with the
  // rows in hand and "未读完". The two have to read the same way.
  const token = "ms-badpage-0000-0000-0000-0000000abcd"
  const first = Array.from({ length: 50 }, (_, i) => spend(1, i + 1))
  for (const bad of [{ success: true }, { success: true, data: { records: 5 } }, { success: true, data: null }]) {
    const u = await withFetch(
      {
        [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        [TX_PATH]: { body: { success: true, data: { records: first } } },
        "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: bad },
      },
      () => auth.usage(async () => ({ type: "api", key: token })),
    )
    const shown = u.windows?.[0]?.display ?? JSON.stringify(u)
    assert.match(shown, /今日用 50 .*账单未读完/, `${JSON.stringify(bad)}: ${shown}`)
  }
  // the check-in sees the same: a floor, retried, not a hard failure with the
  // parser's sentence
  const c = await withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      [TX_PATH]: { body: { success: true, data: { records: first } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: 5 } } },
    },
    () => auth.checkin(async () => ({ type: "api", key: token })),
  )
  assert.equal(c.outcome, "failed", JSON.stringify(c))
  assert.match(c.message, /账单读取不完整/, `the parser's sentence reached the card: ${c.message}`)
})

test("a refused page after today's rows keeps the answer the day had", async () => {
  // The day's rows were not read to their end when page 2 came back 401, and
  // dayRows threw the dead-token to say so — out through todayEarn into the
  // hook's own catch, which turned a day that WAS claimed into `failed`. The
  // host retries `failed` every half hour, so the card showed a failed
  // check-in for the rest of the day on an account whose claim had landed.
  // The refusal still has to reach the host: `signIn` carries the expiry, and
  // the rows in hand are a floor the answer says is low.
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname !== "/openapi/v1/magicubes/transactions") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    const page = u.searchParams.get("page")
    if (page === "2") {
      return reply({ status: 401, body: { success: false, Code: 401, Message: "invalid token" } })
    }
    // a full page of today's rows with a total that promises more
    const records = Array.from({ length: 50 }, () => day())
    return reply({ body: { success: true, data: { page: 1, page_size: 50, total: 51, records } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000048" }))
    assert.notEqual(r.outcome, "failed", `a claimed day was answered as failed: ${JSON.stringify(r)}`)
    assert.equal(r.signIn, "expired", `the refusal did not reach the host: ${JSON.stringify(r)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a page that cannot be read leaves the streak unsaid, and the check-in still answers", async () => {
  // A 403 on page 2 says nothing about the claim that already landed. The
  // streak is dropped; the answer keeps its outcome and credit, and the host
  // must not be handed a failure for a day that was claimed.
  const first = Array.from({ length: 50 }, (_, i) => day({ gmt_created: daysBack(i) }))
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname !== "/openapi/v1/magicubes/transactions") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    if (u.searchParams.get("page") === "2") return reply({ status: 403, body: { message: "forbidden" } })
    return reply({ body: { success: true, data: { page: 1, page_size: 50, total: 90, records: first } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000036" }))
    assert.equal(r.outcome, "done", `the claim stands: ${JSON.stringify(r)}`)
    assert.equal(r.streak, undefined, `a run it could not see the end of is not a streak: ${JSON.stringify(r)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a run longer than the pages the walk may read is left unsaid", async () => {
  // STREAK_PAGES stops the walk; what it saw by then is a floor, not the run.
  // 50 grants a page, a thousand rows in the ledger: the walk stops at page 8.
  const real = globalThis.fetch
  let ledgerReads = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname !== "/openapi/v1/magicubes/transactions") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    ledgerReads += 1
    const page = Number(u.searchParams.get("page"))
    const records = Array.from({ length: 50 }, (_, i) => day({ gmt_created: daysBack((page - 1) * 50 + i) }))
    return reply({ body: { success: true, data: { page, page_size: 50, total: 1000, records } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000037" }))
    assert.equal(r.streak, undefined, `a run past the page cap is not a streak: ${JSON.stringify(r)}`)
    // the post-touch read plus the capped walk: the cap still stops it
    assert.equal(ledgerReads, 9, `the walk stops at STREAK_PAGES: ${ledgerReads}`)
  } finally {
    globalThis.fetch = real
  }
})

test("an empty page while total still counts rows leaves the run unsaid", async () => {
  // `total` said 60 rows, 50 came back, and page 2 answers with nothing: the
  // ledger contradicts itself. Cutting the run at the page boundary would
  // print a number the plugin has no reason to believe; the streak is dropped.
  const first = Array.from({ length: 50 }, (_, i) => day({ gmt_created: daysBack(i) }))
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname !== "/openapi/v1/magicubes/transactions") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    const page = Number(u.searchParams.get("page"))
    return reply({
      body: { success: true, data: { page, page_size: 50, total: 60, records: page === 1 ? first : [] } },
    })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000039" }))
    assert.equal(r.outcome, "done", `the claim stands: ${JSON.stringify(r)}`)
    assert.equal(r.streak, undefined, `an empty page is not the end of the run: ${JSON.stringify(r)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a gap inside a full page still ends the run, and the count is kept", async () => {
  // the truncation cases above must not swallow the ordinary one: with a real
  // gap in view — rows older than the gap are on the page — the run is known,
  // and a page with more behind it does not change that. No second page is
  // read to prove it.
  const records = [
    day(),
    day({ gmt_created: daysBack(1) }),
    ...Array.from({ length: 48 }, (_, i) => day({ gmt_created: daysBack(i + 3) })),
  ]
  const real = globalThis.fetch
  let ledgerReads = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname !== "/openapi/v1/magicubes/transactions") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    ledgerReads += 1
    return reply({ body: { success: true, data: { page: 1, page_size: 50, total: 100, records } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000038" }))
    assert.equal(r.streak, 2, `today and yesterday, then a gap: ${JSON.stringify(r)}`)
    // the baseline, and the one read after the touch: no streak read needed
    assert.equal(ledgerReads, 2, "a gap in view needs no streak read")
  } finally {
    globalThis.fetch = real
  }
})

test("a full page that does not say how many rows the ledger holds leaves the run unsaid", async () => {
  // `total` is what makes a full page's ending knowable. Without it, the page
  // may be the whole ledger or its first 50 rows, and counting the rows seen
  // would print a run that is shorter than the real one.
  const records = Array.from({ length: 50 }, (_, i) => day({ gmt_created: daysBack(i) }))
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000041" }))
      assert.equal(r.streak, undefined, `a full page with no total is not a complete ledger: ${JSON.stringify(r)}`)
    },
  )
})

test("a short page with no total is the whole ledger, and its run is counted", async () => {
  // the other half of the rule: a page with room to spare cannot have been cut
  // off, so a missing total costs nothing there
  const records = [day(), day({ gmt_created: daysBack(1) })]
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000042" }))
      assert.equal(r.streak, 2, `two rows in a page with room: ${JSON.stringify(r)}`)
    },
  )
})

test("only the daily rules count towards the run", async () => {
  // a promotion EARN on the day the daily grant is missing must not bridge the
  // gap: the run is about the daily check-in, not every credit the day brought
  const records = [
    day(),
    day({ rule_key: "infocomplement_profile_experience", title: "完善资料", total_amount: 100, gmt_created: daysBack(1) }),
    day({ gmt_created: daysBack(2) }),
  ]
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records, total: 3 } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000043" }))
      assert.equal(r.streak, 1, `a promotion is not a check-in: ${JSON.stringify(r)}`)
    },
  )
})

test("a row whose stamp is not a date label cannot extend the run", async () => {
  // The stamps are date labels ("2026-11-05" / "2026-11-05 09:13:40"). A row
  // carrying anything else contributes a key the walk never asks for, so it
  // neither adds a day nor breaks the count — this pins that the walk is
  // driven by the labels it computes, not by whatever the page wrote.
  const rows = [
    day(),
    day({ gmt_created: "昨天", rule_key: "daily_active" }),
    day({ gmt_created: 20261104 }),
    day({ gmt_created: daysBack(1) }),
  ]
  assert.equal(await streakOf(rows, today, 4, null, Date.now() + 60000), 2, "only the dated rows count")
})

test("a blank amount on a row that is not a daily rule does not fail the check-in", async () => {
  // the ledger can hold EARN rows of other rules; one without an amount would
  // throw inside the comparison and turn a day that was just claimed into
  // `failed`. Only the daily rules are compared.
  const before = []
  const after = [
    day({ total_amount: 200 }),
    day({ rule_key: "infocomplement_email_verification", title: "邮箱验证", total_amount: undefined }),
  ]
  const real = globalThis.fetch
  let reads = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname !== "/openapi/v1/magicubes/transactions") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    reads += 1
    const records = reads === 1 ? before : after
    return reply({ body: { success: true, data: { records, total: records.length } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000044" }))
    assert.equal(r.outcome, "claimed", `a foreign row without an amount is not a failure: ${JSON.stringify(r)}`)
    assert.equal(r.credit, 200, "only the daily grant is counted")
    assert.equal(r.streak, 1, "and the run counts the daily day")
  } finally {
    globalThis.fetch = real
  }
})

test("a full page whose total is smaller than the rows it shows leaves the run unsaid", async () => {
  // the ledger contradicting itself (50 rows under a total of 10) is not a
  // complete page by any reading; treating the total as authoritative would
  // cut the run at the page edge and print a number that is too small.
  const records = Array.from({ length: 50 }, (_, i) => day({ gmt_created: daysBack(i) }))
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records, total: 10 } },
      },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000045" }))
      assert.equal(r.streak, undefined, `a total under the rows cannot be trusted: ${JSON.stringify(r)}`)
    },
  )
})

test("a total under the rows it is printed beside is not trusted on a short page either", async () => {
  // On a short page the missing-total fallback would call the page whole and
  // count three days under a total of two — a number the ledger itself says
  // cannot be right. The contradiction costs the run, not a wrong run.
  const records = [day(), day({ gmt_created: daysBack(1) }), day({ gmt_created: daysBack(2) })]
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records, total: 2 } },
      },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-streak-0000-0000-0000-000000000046" }))
      assert.equal(r.streak, undefined, `a total under the rows is not a complete page: ${JSON.stringify(r)}`)
    },
  )
})

test("a run still going when the hook's budget runs out is left unsaid", async () => {
  // reading the next page would start a request the hook has no time for; the
  // streak is dropped instead of being cut at the page edge. The rows go back
  // a day each rather than 40 a page: the ticking clock carries the run across
  // Beijing midnight, and only then is every row on the page still in it.
  const records = Array.from({ length: 400 }, (_, i) => day({ gmt_created: daysBack(i) }))
  let asked = 0
  const readPage = async () => {
    asked += 1
    return records
  }
  // the clock the walk reads moved in the ticks above; this is how the
  // context's clock sees that
  assert.equal(await streakOf(records, today, 500, readPage, Date.now() - 60000), undefined)
  assert.equal(asked, 0, "no page is read with the budget gone")
})

test("checkin reports inactive when nothing is granted", async () => {
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: {} } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "inactive")
    },
  )
})

test("a refused token fails the check-in as expired", async () => {
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { status: 401, body: { message: "unauthorized" } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-bad" }))
      assert.equal(r.outcome, "failed")
      assert.equal(r.signIn, "expired")
    },
  )
})

test("a token refused at login/info expires the check-in too", async () => {
  // the ledger read comes first; when it succeeds the login/info read is the
  // one that finds the token dead, and its 401 has to expire the account the
  // same way — otherwise magpie keeps re-asking with a dead token
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { status: 401, body: { message: "unauthorized" } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-bad" }))
      assert.equal(r.outcome, "failed")
      assert.equal(r.signIn, "expired")
    },
  )
})

test("a check-in that cannot read the ledger fails rather than settling the day", async () => {
  // a proxy's error page or a changed API is not an empty ledger. Read as
  // empty it would answer inactive, which magpie takes as the day being
  // settled — the day's claim would be lost with no retry.
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { raw: "<html>proxy error</html>" },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "failed", "an unreadable ledger must not read as inactive")
    },
  )
})

test("a check-in envelope that is not a success fails, not settles", async () => {
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: false, message: "bad request" } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "failed")
      assert.match(r.message, /bad request/)
    },
  )
})

test("a check-in 403 is risk control too, and does not sign the account out", async () => {
  // the check-in touches login/info, whose 403 is also risk control: marking
  // it expired would sign out an account that is perfectly fine. The touch's
  // wording also carries the retry it can promise (the host asks again in
  // 30 minutes) — usage's two reads do not, since nothing there is retried
  // by this hook; that suffix is the one difference between the two 403
  // messages, and it has its own assertion below.
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { status: 403, body: { success: false, code: "RiskControl" } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "failed")
      assert.match(r.message, /风控/)
      assert.match(r.message, /HTTP 403/, `the card names the status code: ${r.message}`)
      assert.match(r.message, /稍后会自动重试/, `the touch names the retry it can promise: ${r.message}`)
      assert.notEqual(r.signIn, "expired", "a 403 is not a bad token")
    },
  )
})

test("checkin without a sign-in fails instead of asking", async () => {
  const r = await auth.checkin(async () => ({}))
  assert.equal(r.outcome, "failed")})

test("usage reads the balance and the day's ledger, and never the sign-in endpoint", async () => {
  const body = {
    success: true,
    data: {
      records: [
        day(),
        day({ rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 }),
        spend(330, 165),
      ],
    },
  }
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 0, total_balance: 0, frozen_amount: 0 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
    },
    async (fetch) => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      const w = u.windows[0]
      assert.equal(w.name, "魔粒")
      assert.equal(w.amount, 330)
      assert.equal(w.limit, 250)
      // 330 spent of 250 granted with nothing left: over 100 means overspent,
      // not capped
      assert.ok(w.used > 100, `used should exceed 100, got ${w.used}`)
      // and the exact number is the ratio to two decimals — 33000/250, the
      // scale written `* 10001` reads 132.01 next to the same 330 and 250
      assert.equal(w.used, Math.round((330 / 250) * 10000) / 100)
      // the window runs a day; span written 86401 drifts a second a day
      assert.equal(w.span, 86400, "the window's span is the day it runs")
      assert.match(w.display, /余额 0/)
      assert.equal(fetch.calls.some((c) => c.includes("login/info")), false)
    },
  )
})

test("usage reports the daily grant as used up when nothing is left", async () => {
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 0 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.windows[0].used, 100)
    },
  )
})

test("a ModelScope time is parsed as Beijing time, whatever the host's zone", async () => {
  const body = { success: true, data: { records: [day({ expire_at: `${tomorrow} 00:00:24` })] } }
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 250 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      // <tomorrow> 00:00:24 +08:00 is the day before at 16:00:24Z
      const want = new Date(`${tomorrow}T00:00:24+08:00`).toISOString()
      assert.equal(u.windows[0].runsOutAt, want)
    },
  )
})

test("usage without a sign-in says so, as an error and not a rejection", async () => {
  // the host reads usage for the card and has nothing to catch a throw with:
  // the hook answers {error} even when the hand-over itself is broken
  const u = await auth.usage(async () => ({}))
  assert.ok(u.error, "an object with an error, not a rejection")
  const r = await auth.usage(async () => {
    throw new Error("gone")
  })
  assert.match(r.error, /gone/)
  assert.equal(r.signIn, "", "a plain failure does not mark the sign-in expired")
})

// withMockTimers guards the four tests that move the clock. t.mock.timers
// exists from node 18.19 and 20.4; the shipped code does not need it, but a
// user on an older patch would see these four go red on a tree that works,
// which reads as a broken plugin. Skipped out loud, the way sync.test.mjs
// skips a platform without symlinks — the reason shows in the run.
// The plugin's own timers are unref'd on purpose: a hook must never hold the
// host open. Node 18 and 22's test runner reads an event loop with nothing
// ref'd but such a timer — an async test awaiting it, which is exactly what
// the budget tests do — as finished: it cancels the test with "Promise
// resolution is still pending but the event loop has already resolved", and
// cancel() of a parent takes every test after it in the file with it. One
// ref'd interval for the run keeps the loop alive; the after() hook clears it
// so the process still ends. (Measured: without it Node 18 cancelled 340
// tests and Node 22 ninety; with it both finish the suite.)
const keepAlive = setInterval(() => {}, 60_000)
const withMockTimers = (t) => {
  if (t.mock?.timers?.enable) return true
  t.skip("t.mock.timers needs node 18.19+ or 20.4+")
  return false
}

test("a whole check-in gives up at its own budget, not per request", { timeout: 8000 }, async (t) => {
  // magpie runs every provider's check-ins under one two-minute context, one
  // account at a time: four 8-second requests inside one hook would take 32s
  // and starve the accounts after it. The hook's own 25s budget is what keeps
  // one slow account from doing that.
  if (!withMockTimers(t)) return
  const real = globalThis.fetch
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] })
  } catch {
    t.mock.timers.enable(["setTimeout"])
  }
  // each request answers after 7s — under the per-request cap, over the budget
  // (the budget reads Date.now(), which the mock timer does not move: advance
  // both together, as a slower clock would)
  const realNow = Date.now
  let at = realNow()
  Date.now = () => at
  globalThis.fetch = (url, init) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve(reply({ body: { success: true, data: { records: [] } } })), 7000)
      init.signal.addEventListener("abort", () => {
        clearTimeout(t)
        reject(init.signal.reason ?? new Error("aborted"))
      }, { once: true })
    })
  try {
    const pending = auth.checkin(async () => ({ type: "api", key: "ms-budget" }))
    await new Promise((resolve) => setImmediate(resolve))
    // step past the 25s budget; whatever requests were left are cut
    for (let i = 0; i < 4; i++) {
      at += 7000
      t.mock.timers.tick(7000)
      await new Promise((resolve) => setImmediate(resolve))
    }
    const r = await pending
    assert.equal(r.outcome, "failed", "a hook over its budget answers failed")
  } finally {
    Date.now = realNow
    globalThis.fetch = real
  }
})

// The two tests below pin the countdown itself. An end-to-end fixture cannot
// tell the peak reading from Date.now: every read that could refuse a request
// is a read the previous check already passed, so the request count comes out
// the same either way (this was tried; four reads went out on both
// implementations). The invariant is "the remainder is read off the largest
// clock value seen", and these are its two arms: the value a checkin's
// deadline arithmetic uses (monoNow), and the moment its high-water mark
// restarts (a hook entry, but only when no other hook is in flight).
test("a wall-clock rollback does not rewind the countdown", async () => {
  const realDateNow = Date.now
  const at = realDateNow()
  let failed = null
  try {
    // the run's clock moves a run forward, then a step back: the countdown is
    // the largest reading, so the rollback does not rewind it
    Date.now = () => at + 3_600_000
    assert.equal(testables.monoNow(), at + 3_600_000, "a reading sets the high-water mark")
    Date.now = () => at - 3_600_000
    assert.equal(testables.monoNow(), at + 3_600_000, "a rollback cannot hand the run its time back")
    Date.now = () => at + 3_600_001
    assert.equal(testables.monoNow(), at + 3_600_001, "a later reading still moves it forward")
  } catch (e) {
    failed = e
  } finally {
    Date.now = realDateNow
  }
  // a hook entry with no other in flight restarts the peak at the real clock;
  // without this the hour of mock time above would stand until the wall clock
  // caught up (and a failed assertion must not swallow this: an awaited
  // cleanup, not a return from finally, which would discard the failure)
  await testables.withMono(async () => {})()
  if (failed) throw failed
})

// The countdown's reads are the gate itself: json() hands a request only the
// remainder the high-water mark leaves, and a wall clock below the mark must
// not hand it more. This is the arm an arithmetic bug ("deadline -
// Date.now()") would pass unnoticed — the fixtures above move the mark and
// the wall clock together, so they cannot tell the two apart.
test("a request's budget is read off the high-water clock, not the wall clock", async () => {
  const realDateNow = Date.now
  const realFetch = globalThis.fetch
  const at = realDateNow()
  let sent = 0
  globalThis.fetch = async () => {
    sent += 1
    return { status: 500, headers: { get: () => null }, text: async () => "" }
  }
  let failed = null
  try {
    await testables.withMono(async () => {
      Date.now = () => at + 200_000
      testables.monoNow() // the mark, once set, stays past the deadline below
      Date.now = () => at // a rollback well below the mark
      await assert.rejects(
        testables.json("https://modelscope.cn", "ms-synth", "/p", at + 120_000),
        /预算已用完/,
        "a request past the high-water deadline was not refused",
      )
    })()
  } catch (e) {
    failed = e
  } finally {
    Date.now = realDateNow
    globalThis.fetch = realFetch
  }
  // the hour of mock time must not stand for the tests after this one
  await testables.withMono(async () => {})()
  if (failed) throw failed
  assert.equal(sent, 0, "a request was sent past its budget")
})

test("a hook that starts while another is in flight does not restart the countdown", { timeout: 10000 }, async () => {
  // monoPeak is one module-level value. Restarting it at every hook entry
  // meant a usage ask that arrived between two of a check-in's reads reset the
  // peak to the wall clock, and the running check-in then measured its
  // remainder against that: a rolled-back clock handed it its time back
  // (measured: a check-in sent a read its countdown had refused). The peak
  // restarts only when no other hook is in flight.
  const realDateNow = Date.now
  const at = realDateNow()
  let now = at
  let open
  const gate = new Promise((resolve) => (open = resolve))
  Date.now = () => now
  try {
    const first = testables.withMono(async () => {
      now = at + 30_000
      assert.equal(testables.monoNow(), at + 30_000, "the running hook's reading")
      await gate
    })()
    // a second hook enters while the first is still awaiting, after the
    // clock rolled back an hour
    now = at - 3_600_000
    const second = await testables.withMono(async () => testables.monoNow())()
    assert.equal(second, at + 30_000, "the countdown restarted under the running hook")
    open()
    await first
  } finally {
    Date.now = realDateNow
    open()
    await testables.withMono(async () => {})()
  }
})

test("a request that hangs gives up instead of holding the host", { timeout: 20000 }, async () => {
  // json races the fetch against an abort timer capped at the request budget
  // and at what the hook has left. Handed a deadline 60 ms out, a fetch that
  // never answers still gives up at that deadline — the whole point of the
  // race is that the hook answers whether or not the transport does. (The
  // test used to move mocked timers; on Node 18 the runner cancelled the
  // test — and with it the rest of the file — the moment that wait left the
  // event loop with nothing ref'd, which is exactly the state the plugin's
  // unref'd timers create on purpose. A short real budget exercises the same
  // race without any timer mocks.)
  const real = globalThis.fetch
  globalThis.fetch = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")), { once: true })
    })
  try {
    // (performance.now: the ticking-clock run moves Date.now on every read)
    const started = performance.now()
    // the budget's own words ("请求超时（1 秒）"), not the transport's: the abort
    // reason is what saidFailure reads as a timeout
    await pinClock(() =>
      assert.rejects(json("https://modelscope.cn", "ms-test", "/openapi/v1/probe", Date.now() + 60), (e) => {
        assert.match(e.message, /超时/, `the budget's own error, not the transport's: ${e.message}`)
        return true
      }),
    )
    const ms = performance.now() - started
    assert.ok(ms >= 40, `gave up before its budget: ${ms}ms`)
    assert.ok(ms < 5000, `the fetch held the hook: ${ms}ms`)
  } finally {
    globalThis.fetch = real
  }
})
test("a 200 that isn't ModelScope's answer is a failure, not an empty balance", async () => {
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { raw: "<html>proxy error</html>" },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { raw: "<html>proxy error</html>" },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.ok(u.error, "usage should report the failure")
      assert.equal(u.windows, undefined, "no window: a zero balance would read as used up")
    },
  )
})

test("a JSON body without ModelScope's envelope is a failure too", async () => {
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { data: { available_balance: 0 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.ok(u.error, "usage should report the failure")
    },
  )
})


test("an account whose grant has not landed yet is asked again, not written off", async () => {
  // the ledger answers empty twice, then has the grant: the grant was late
  let reads = 0
  const grants = { success: true, data: { records: [day(), day({ rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 })] } }
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    const path = u.pathname + u.search
    if (path === "/api/v1/users/login/info") return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    reads += 1
    return reply({ body: reads >= 3 ? grants : { success: true, data: { records: [] } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "claimed")
    assert.equal(r.credit, 250)
  } finally {
    globalThis.fetch = real
  }
})

test("a remote message cannot forge a log line or drive the terminal", async () => {
  // the server's own strings end up in magpie's log and on a terminal; a
  // newline or an escape sequence from there is not ours to trust
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: false, message: "bad\u001b[31mred\n2026-10-23 00:00:00 FAKE LOG LINE" } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.ok(u.error, "still a failure")
      assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(u.error), false, `control characters survived: ${JSON.stringify(u.error)}`)
      assert.match(u.error, /red/, "the visible text is kept")
    },
  )
})

test("a grant's title from the ledger is sanitized before it reaches the card", async () => {
  const nasty = day({ title: "注册并登录\u001b]0;pwned\u0007\nFAKE" })
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [nasty] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "ali\nc e" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "done")
      assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(r.message), false, `control characters survived: ${JSON.stringify(r.message)}`)
      assert.match(r.message, /注册并登录/, "the title's visible text is kept after the fold, not dropped with the controls")
    },
  )
})

test("a bidi override and a forged amount from the ledger are sanitized too", async () => {
  // a nickname that reads one way and another under an RLO, and a grant whose
  // amount is not a number but a string carrying its own log line: both reach
  // the card through fields the plugin renders, so both must be neutralized
  const nasty = day({ title: "注册并登录", total_amount: "1\u001b]0;pwned\u0007\nFAKE" })
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [nasty] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "ali\u202ecec\nFAKE" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      // the amount is not a number, so nothing sums it: it is dropped rather
      // than echoed, and no control byte or bidi override survives anywhere
      assert.equal(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(r.message), false,
        `invisible characters survived: ${JSON.stringify(r.message)}`)

      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(/[\u202e]/.test(JSON.stringify(u)), false, "the nickname reached the card with its override intact")
    },
  )
})

test("a ledger whose records is not a list is a failure, not a crash", async () => {
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 1 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: { nope: true } } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      const said = ledgerFailure(u)
      assert.doesNotMatch(said, /is not a function/, "an internal error must not reach the card")
    },
  )
})

test("a token with a line break in it is refused before it can be echoed", async () => {
  const real = globalThis.fetch
  let asked = 0
  globalThis.fetch = async () => {
    asked += 1
    return reply({ body: { success: true, data: { available_balance: 1 } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-abc\nINJECTED" }))
    assert.equal(r.outcome, "failed")
    assert.equal(asked, 0, "no request should have been made with an unusable token")
    assert.equal(r.message.includes("INJECTED"), false, "the token must not reach the message")
  } finally {
    globalThis.fetch = real
  }
})

test("a 403 is risk control, not a token that expired", async () => {
  // both 403 sites have to be reached: the balance read first, then the
  // ledger. A fixture that only refuses the ledger never gets past the
  // balance, so the ledger's own 403 was never exercised.
  for (const at of ["balance", "transactions"]) {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance":
          at === "balance"
            ? { status: 403, body: { success: false, code: "RiskControl" } }
            : { body: { success: true, data: { available_balance: 5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50":
          at === "transactions"
            ? { status: 403, body: { success: false, code: "RiskControl" } }
            : { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
        let said = u.error
        if (at === "balance") assert.ok(said, `usage should report the refusal at ${at}`)
        else said = ledgerFailure(u)
        assert.match(said, /风控/, `${at}: the message should name the refusal`)
        assert.match(said, /HTTP 403/, `${at}: and the status code troubleshooting.md promises: ${said}`)
        assert.notEqual(u.signIn, "expired", `${at}: a 403 must not mark the sign-in expired`)
      },
    )
  }
})

test("a response too large to read is refused", async () => {
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { bytes: new Uint8Array(300 * 1024) },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.ok(u.error, "usage should report the refusal")
      assert.match(u.error, /过大/)
    },
  )
})

test("a body over the cap is cut off while it is read, with no length to check first", async () => {
  // a chunked answer has no content-length, so the only guard left is the
  // running byte count: without it the whole body is buffered
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { noLength: true, bytes: new Uint8Array(300 * 1024) },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.match(u.error ?? "", /过大/, "the running count has to stop it")
    },
  )
})

test("the cap counts bytes, whichever way the body arrives", async () => {
  // 100k Chinese characters are 300KB on the wire but only 100k UTF-16 units:
  // a cap compared against text.length lets three times the limit through.
  // Both branches of readBounded have to agree on the unit.
  const big = "中".repeat(100_000)
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { noBody: true, raw: big, noLength: true },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.match(u.error ?? "", /过大/, "300KB of text must not pass a 256KiB cap")
    },
  )
})

test("the body cap is 256 KiB: one byte over is refused, the cap itself is not", async () => {
  // scope.md states the number ("read to at most 256 KiB"), so the boundary
  // is a promise, not an implementation detail. A cap written 257 KiB lets a
  // 256 KiB + 1 body through; one written `>=` refuses the cap itself. Both
  // are one-character edits no other test distinguishes — 300KB fixtures pass
  // under every one of them.
  const CAP = 256 * 1024
  const real = globalThis.fetch
  // the declared-length branch, then the streaming one with no length to
  // check first — the same boundary, one byte apart, on each
  for (const streamed of [false, true]) {
    for (const [bytes, refused] of [
      [CAP, false],
      [CAP + 1, true],
    ]) {
      globalThis.fetch = async (url) => {
        if (!String(url).includes("balance")) return reply({ body: { success: true, data: { records: [] } } })
        if (streamed) return reply({ noLength: true, bytes: new Uint8Array(bytes) })
        return {
          status: 200,
          headers: { get: (n) => (n.toLowerCase() === "content-length" ? String(bytes) : null) },
          body: null,
          text: async () => "x".repeat(bytes),
        }
      }
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      const why = `${streamed ? "streamed " : ""}${bytes} bytes`
      if (refused) assert.match(u.error ?? "", /过大/, `${why} is over the cap: ${u.error}`)
      // the body is not JSON, so it fails either way — what matters is which
      // way: a size refusal names the size, the parse failure does not
      else assert.doesNotMatch(u.error ?? "", /过大/, `${why} is the cap itself, not over it: ${u.error}`)
    }
  }
  globalThis.fetch = real
})

// ── The check-in window ───────────────────────────────────────────────
// failed is the only outcome the host retries: an answer before the target
// must be failed — anything else and the day is never asked again. That
// before-target pass must not send any request.
test("before the window the check-in asks for nothing and answers failed", async () => {
  await withWindow(["08:30", "10:00"], `${today} 07:00:00`, async () => {
    let asked = 0
    const real = globalThis.fetch
    globalThis.fetch = async () => {
      asked += 1
      return reply({ body: { success: true, data: { records: [] } } })
    }
    try {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "failed")
      assert.match(r.message, /后自动领取/)
      // the minute is Beijing's; a host in another zone must be told so
      assert.match(r.message, /（北京时间，/, `the wait line names its zone: ${r.message}`)
      const m = /^(\d{2}):(\d{2}) 后自动领取/.exec(r.message)
      assert.ok(m, `the message says when today's claim will run: ${r.message}`)
      const at = +m[1] * 60 + +m[2]
      assert.ok(at >= 8 * 60 + 30 && at < 10 * 60, `the target ${m[1]}:${m[2]} is inside 08:30-10:00`)
      assert.equal(asked, 0, "nothing may be sent before the window")
    } finally {
      globalThis.fetch = real
    }
  })
})

test("after the window opens the check-in claims as usual", async () => {
  // 10:00 is past every target in [08:30, 10:00), whatever the day's hash
  await withWindow(["08:30", "10:00"], `${today} 10:00:00`, async () => {
    // the claim's own target falls anywhere in the window; 09:59 is after
    // every one of them only if the window ends at 10:00 — assert the gate
    // passes by driving a full claim.
    const body = { success: true, data: { records: [day(), day({ rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 })] } }
    await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      async () => {
        const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
        // today already has daily_active, so past the gate it settles as done
        assert.equal(r.outcome, "done")
        assert.match(r.message, /已领取/)
      },
    )
  })
})

test('checkinWindow written as "off" turns the window off too', async () => {
  // false and "off" are the same intent; read as a string of two clock times
  // the latter would silently fall back to the default window instead
  await withWindow("off", `${today} 02:00:00`, async () => {
    const body = { success: true, data: { records: [day()] } }
    await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      async () => {
        const r = await auth.checkin(async () => ({ type: "api", key: "ms-off" }))
        assert.equal(r.outcome, "done", `a string "off" must turn the window off, got ${r.message}`)
      },
    )
  })
})

test("checkinWindow off claims at once, as if there were no window", async () => {
  await withWindow(false, `${today} 02:00:00`, async () => {
    const body = { success: true, data: { records: [day()] } }
    await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      async () => {
        const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
        assert.equal(r.outcome, "done", "off means the claim runs whenever magpie asks")
      },
    )
  })
})

test("the window is read from the folder magpie reports, not a guessed one", async () => {
  // a portable magpie keeps its files in its data folder, not ~/.config/magpie;
  // a config read from the guessed path would be ignored without a word
  const dir = tmpDir("msmoli-portable-")
  const file = join(dir, "msmoli.json")
  writeFileSync(file, JSON.stringify({ checkinWindow: ["13:00", "14:00"] }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const portable = await MsmoliPlugin({ directory: dir })
    const at = Date.parse(`${today} 12:00:00`.replace(" ", "T") + "+08:00")
    const realNow = Date.now
    Date.now = () => at
    let asked = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => {
      asked += 1
      return reply({ body: { success: true, data: { records: [] } } })
    }
    try {
      const r = await portable.auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      const t = targetFrom(r.message)
      assert.ok(
        t.minute >= 13 * 60 && t.minute < 14 * 60,
        `the target ${t.text} came from input.directory, not a guessed one`,
      )
      assert.equal(asked, 0)
    } finally {
      Date.now = realNow
      globalThis.fetch = realFetch
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a config that is there but cannot be read claims now, not on a made-up window", async (t) => {
  // `checkinWindow: false` is the user saying "claim whenever". The read
  // failure path was a catch-all `{}`, so a file whose permission was wrong
  // read as "no setting", and the claim moved to the default 08:30-10:00 —
  // a time the user never wrote, said to them on every ask, for as long as
  // the permission stayed wrong. `EACCES` is not "no file".
  const dir = tmpDir("msmoli-unreadable-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const cfg = join(dir, "msmoli.json")
  writeFileSync(cfg, JSON.stringify({ checkinWindow: false }))
  chmodSync(cfg, 0o000)
  try {
    // a privileged runner can read it anyway; the test says so rather than
    // passing for the wrong reason
    let readable = false
    try {
      readFileSync(cfg, "utf8")
      readable = true
    } catch {}
    if (readable) return t.skip("running with permission to read the file: chmod 000 was not enforced")
    const p = await MsmoliPlugin({ directory: dir })
    // frozen at 00:30 Beijing: inside a default 08:30-10:00 window's day but
    // before its start, so an invented window answers "后自动领取" and this
    // assertion sees it whatever hour the suite runs at
    const realNow = Date.now
    Date.now = () => Date.parse("2026-11-07T00:30:00+08:00")
    // the window is off, so this ask goes out: it must not leave the machine.
    // Without the stub the check-in really called modelscope, and on a runner
    // whose network hangs the test timed out — and a timed-out test never runs
    // its finally, so MAGPIE_MSMOLI_CONFIG stayed deleted and the four window
    // tests after it read the default 08:30-10:00 and failed too.
    const real = globalThis.fetch
    globalThis.fetch = async () => reply({ body: { success: true, data: { records: [] } } })
    let r
    try {
      r = await p.auth.checkin(async () => ({ type: "api", key: "ms-unreadable" }))
    } finally {
      globalThis.fetch = real
      Date.now = realNow
    }
    // the window is off, so the ask goes out now instead of being deferred to
    // a default the user never named — whatever the answer, it is not the
    // countdown line
    assert.ok(
      !/后自动领取/.test(r.message ?? ""),
      `an unreadable config invented a window: ${JSON.stringify(r.message)}`,
    )
  } finally {
    chmodSync(cfg, 0o600)
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a config file that is not JSON, or not an object, is the default window", async () => {
  // the file is hand-edited by users; a stray comma or a JSON array must not
  // make the plugin stop claiming — it reads as "no overrides at all"
  const dir = tmpDir("msmoli-bad-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const realNow = Date.now
  try {
    for (const junk of ['{"checkinWindow": ["13:00",', "[1,2,3]", "null", "", "false", '"08:30-10:00"']) {
      writeFileSync(join(dir, "msmoli.json"), junk)
      const p = await MsmoliPlugin({ directory: dir })
      Date.now = () => Date.parse(`${today} 02:00:00`.replace(" ", "T") + "+08:00")
      const r = await p.auth.checkin(async () => ({ type: "api", key: "ms-bad" }))
      // 02:00 is before any default window; all of these must still answer
      // with the default window rather than claiming or throwing
      assert.equal(r.outcome, "failed", `junk config ${JSON.stringify(junk)} must not crash or claim`)
      const t = targetFrom(r.message)
      assert.ok(
        t.minute >= 8 * 60 + 30 && t.minute < 10 * 60,
        `junk config ${JSON.stringify(junk)} must read as the default, not ${t.text}`,
      )
    }
  } finally {
    Date.now = realNow
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("an unusable window falls back to the default instead of never claiming", async () => {
  // start after end: honored, the account would never be due — so the default
  await withWindow(["10:00", "08:30"], `${today} 02:00:00`, async () => {
    let asked = 0
    const real = globalThis.fetch
    globalThis.fetch = async () => {
      asked += 1
      return reply({ body: { success: true, data: { records: [] } } })
    }
    try {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "failed")
      // 02:00 is before the default window's earliest moment (08:30)
      const t = targetFrom(r.message)
      assert.ok(
        t.minute >= 8 * 60 + 30 && t.minute < 10 * 60,
        `the target ${t.text} came from the default window, not the broken one`,
      )
      assert.equal(asked, 0)
    } finally {
      globalThis.fetch = real
    }
  })
})

test("the window written as one string is honored, not ignored", async () => {
  // "13:00-14:00" is a different window from the default, so this tells the
  // string form apart from "unreadable value": 12:00 is outside it but inside
  // 08:30-10:00, and 13:30 is inside it.
  const count = async (cn) => {
    let asked = 0
    const real = globalThis.fetch
    globalThis.fetch = async () => {
      asked += 1
      return reply({ body: { success: true, data: { records: [] } } })
    }
    try {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      return { asked, r }
    } finally {
      globalThis.fetch = real
    }
  }

  await withWindow("13:00-14:00", `${today} 12:00:00`, async () => {
    const { asked, r } = await count()
    assert.equal(r.outcome, "failed")
    const t = targetFrom(r.message)
    assert.ok(
      t.minute >= 13 * 60 && t.minute < 14 * 60,
      `the target ${t.text} came from the window written as one string`,
    )
    assert.equal(asked, 0)
  })

  // 14:30 is past every target in 13:00-14:00, so the claim must run there.
  await withWindow("13:00-14:00", `${today} 14:30:00`, async () => {
    const { asked } = await count()
    assert.ok(asked > 0, "once the window has passed the claim runs")
  })
})

test("a window reaching into the late evening is capped, so a failed ask still has a retry", async () => {
  // the host asks again 30 minutes after a failure; a target in the last half
  // hour of the day has no ask left before the day (and the target) resets, so
  // the claim would be lost and the card would read failed until midnight
  const dir = tmpDir("msmoli-late-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: ["22:00", "23:59"] }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const late = await MsmoliPlugin({ directory: dir })
    const realNow = Date.now
    const realFetch = globalThis.fetch
    // ask from the first minute of the day: before any target in the window
    Date.now = () => Date.parse(`${today} 00:01:00`.replace(" ", "T") + "+08:00")
    globalThis.fetch = async () => reply({ body: { success: true, data: { records: [] } } })
    let target
    try {
      const r = await late.auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      target = await targetOf(late.auth.checkin)
      assert.ok(target.minute <= 23 * 60, `target ${target.text} must leave a retry ask before midnight`)
      assert.ok(target.minute >= 22 * 60, `target ${target.text} must stay inside the configured start`)
    } finally {
      Date.now = realNow
      globalThis.fetch = realFetch
    }
    // one minute past that target the claim is due, on the same day
    const late2 = Date.parse(`${today} ${target.text}:00`.replace(" ", "T") + "+08:00") + 60e3
    Date.now = () => late2
    let asked = 0
    globalThis.fetch = async () => {
      asked += 1
      return reply({ body: { success: true, data: { records: [] } } })
    }
    try {
      await late.auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.ok(asked > 0, "a capped window must still claim on its own day")
    } finally {
      Date.now = realNow
      globalThis.fetch = realFetch
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("two tokens are two accounts: own target, own name, no bleed", async () => {
  // magpie keeps the first sign-in as `msmoli` and later ones as
  // `msmoli#xxxxxx`, and asks the check-in once per account, handing each
  // its own token. The hash is over the day and the token, so two accounts
  // must not land on the same minute, and one's name must not show on the
  // other's row.
  const dir = tmpDir("msmoli-two-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: ["08:30", "10:00"] }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const two = await MsmoliPlugin({ directory: dir })
    const A = "ms-aaaa1111-0000-0000-0000-000000000001"
    const B = "ms-bbbb2222-0000-0000-0000-000000000002"
    const at = Date.parse(`${today} 07:00:00`.replace(" ", "T") + "+08:00")
    const realNow = Date.now
    Date.now = () => at
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => reply({ body: { success: true, data: { records: [] } } })
    try {
      const ask = async (tok) => {
        const r = await two.auth.checkin(async () => ({ type: "api", key: tok }))
        const m = /^(\d{2}):(\d{2}) 后自动领取/.exec(r.message)
        return m ? `${m[1]}:${m[2]}` : null
      }
      const ta = await ask(A)
      const tb = await ask(B)
      assert.ok(ta && tb, `both accounts should report a target: ${ta} / ${tb}`)
      assert.notEqual(ta, tb, `two accounts must not share a target (both ${ta})`)
    } finally {
      Date.now = realNow
      globalThis.fetch = realFetch
    }

    // the name read at check-in is keyed by token, so B never sees A's
    // A clock past the window is required here: before its target the
    // check-in answers failed without ever reaching login/info, so the name
    // would never be read — a test run in the morning would fail on that
    // alone (the suite did, at 08:24 Beijing).
    const past = Date.parse(`${today} 10:30:00`.replace(" ", "T") + "+08:00")
    Date.now = () => past
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
      if (u.includes("balance")) return reply({ body: { success: true, data: { available_balance: 5 } } })
      return reply({ body: { success: true, data: { records: [] } } })
    }
    try {
      await two.auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      const ua = await two.auth.usage(async () => ({ type: "api", key: "ms-test" }))
      const ub = await two.auth.usage(async () => ({ type: "api", key: B }))
      assert.equal(ua.user, "alice", "the account that checked in has its name")
      assert.equal(ub.user, "", "the other account must not borrow it")
    } finally {
      Date.now = realNow
      globalThis.fetch = realFetch
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("the name read at check-in is written back so the card can show it", async () => {
  // magpie labels an account by its accountId; an api-type sign-in has none,
  // so the card would read "API key …a1b2". The check-in is the one place the
  // name is known, so it writes it back — the same sign-in, the token once.
  const dir = tmpDir("msmoli-nm-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const token = "ms-nametest-0000-0000-0000-000000000009"
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        // an auth the host might hand over with fields of its own
        await withClient.auth.checkin(async () => ({ type: "api", key: token, metadata: { kept: "yes" } }))
        assert.equal(writes.length, 1, "the name is written back once")
        const body = writes[0].body
        assert.equal(body.accountId, "Mison")
        assert.equal(body.key, token)
        // auth.set replaces the whole sign-in, so the kind has to be restated
        // here: dropped or mis-typed, the account comes back as a sign-in of a
        // type magpie has no renderer for.
        assert.equal(body.type, "api", "the write-back is still an api sign-in")
        assert.equal(JSON.stringify(body).split(token).length - 1, 1, "the token appears once, not twice")
        assert.equal(body.metadata?.kept, "yes", "fields the host already had are kept")

        // a second ask does not write again, and one already named is left alone
        await withClient.auth.checkin(async () => ({ type: "api", key: token, accountId: "Mison" }))
        assert.equal(writes.length, 1, "nothing new to write")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a sign-in that is not an object is not spread into the write-back", async () => {
  // auth.set replaces the whole sign-in, so the host's own fields are kept —
  // but only when what the host handed over is an object. `typeof` is what
  // draws that line: a callable carrying auth fields is not a sign-in, and
  // spreading one would copy whatever it carries onto the account's sign-in.
  const dir = tmpDir("msmoli-fnauth-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const token = "ms-fn-0000-0000-0000-000000000026"
    const handOver = () => {}
    handOver.type = "api"
    handOver.key = token
    handOver.stray = "not a field of the sign-in"
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => handOver)
        assert.equal(writes.length, 1, "the nickname is still written back")
        assert.equal(writes[0].body.accountId, "Mison")
        assert.equal(writes[0].body.stray, undefined, "a callable is not a sign-in to spread")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an account the user already named is not renamed under them", async () => {
  // magpie keeps an alias under the account's label of the moment. Writing the
  // nickname over an account whose label the user has aliased would leave the
  // alias keyed to a label nothing carries: the name would silently vanish
  // from the card.
  const dir = tmpDir("msmoli-al-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const token = "ms-nametest-0000-0000-0000-000000000010"
  const label = "API key …0010"
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify({ providers: [{ id: "msmoli", accountNames: { [label.toLowerCase()]: "主号" } }] }),
  )
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(writes.length, 0, "the user's own name is left alone")

        // once the alias is gone, the nickname is written as usual
        writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "msmoli" }] }))
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(writes.length, 1, "with no alias, the nickname is written")
        assert.equal(writes[0].body.accountId, "Mison")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a providers.json with a BOM is read, not kept from being written back", async () => {
  // Notepad and PowerShell's Out-File write a BOM into JSON on Windows, and
  // magpie's own #1821 is about that. aliasOf reads providers.json with its
  // own BOM strip — the same rule configOf has — and losing it makes a file
  // that parses look unreadable: aliasOf answers "could not look", the
  // nickname is never written back, and nothing says why.
  const dir = tmpDir("msmoli-aliasbom-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  writeFileSync(join(dir, "providers.json"), "﻿" + JSON.stringify({ providers: [{ id: "msmoli" }] }))
  const token = "ms-aliasbom-0000-0000-0000-000000000027"
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(writes.length, 1, "a BOM must not read as an unreadable file: the name is written back")
        assert.equal(writes[0].body.accountId, "Mison")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the usage card says when the day's claim will run", async () => {
  await withWindow(["08:30", "10:00"], `${today} 07:30:00`, async () => {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 0 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
        // the card's own reset time is the machine's zone; this one is Beijing's
        assert.match(u.windows[0].display, /· 0[89]:\d\d 领取（北京时间）/)
      },
    )
  })
})

test("a day whose only credit is a bind bonus still says when the check-in will run", async () => {
  // the hint is about the check-in's own daily grant; a bind bonus is a daily
  // rule in the ledger aggregation (it counts toward 领), but it is not the
  // claim's grant, and a day whose only credit is one still has its claim
  // ahead — checkin.md says only the check-in's own grant counts
  const bind = { gmt_created: today, type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 }
  await withWindow(["08:30", "10:00"], `${today} 07:30:00`, async () => {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 0 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { total: 1, records: [bind] } } },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-bindhint" }))
        assert.equal(u.windows[0].limit, 50, `the bind bonus is still counted: ${u.windows[0].display}`)
        assert.match(u.windows[0].display, /· 0[89]:\d\d 领取（北京时间）/, `the claim target was hidden: ${u.windows[0].display}`)
      },
    )
  })
})

test("a day whose only credit is a promotion still says when the claim will run", async () => {
  // the hint was suppressed by any EARN today, so a promotion (a rule the
  // check-in does not count) hid the target even though the daily grant had
  // not landed — the card showed 领 50 with no word on when the claim runs
  const promo = { gmt_created: today, type: "EARN", rule_key: "public_model_aigc", title: "AIGC 推广活动", total_amount: 50 }
  await withWindow(["08:30", "10:00"], `${today} 07:30:00`, async () => {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 0 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { total: 1, records: [promo] } } },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-promohint" }))
        assert.equal(u.windows[0].limit, 50, `the promotion is still counted: ${u.windows[0].display}`)
        assert.match(u.windows[0].display, /· 0[89]:\d\d 领取（北京时间）/, `the claim target was hidden: ${u.windows[0].display}`)
      },
    )
  })
})

test("the same account's target minute is stable within a day", async () => {
  // the host re-asks every 30 minutes; a target that moved between asks would
  // make the window meaningless
  await withWindow(["08:30", "10:00"], `${today} 06:00:00`, async () => {
    const seen = new Set()
    const real = globalThis.fetch
    globalThis.fetch = async () => reply({ body: { success: true, data: { records: [] } } })
    try {
      for (let i = 0; i < 6; i++) {
        const r = await auth.checkin(async () => ({ type: "api", key: "ms-stable" }))
        const m = /^(\d{2}:\d{2}) 后自动领取/.exec(r.message)
        assert.ok(m, `message should carry the target: ${r.message}`)
        seen.add(m[1])
      }
      assert.equal(seen.size, 1, `one target per day per account, saw ${[...seen]}`)
    } finally {
      globalThis.fetch = real
    }
  })
})

// ── Review round two: invisible characters, a token posing as a nickname,
// non-finite numbers ─────────────────────────────────────────────
test("invisible characters in a nickname never reach the written-back name", async () => {
  // U+200B/200D (zero-width), U+2060 (word joiner), U+061C (ALM) and the tag
  // characters U+E0000–E007F all survived the earlier sanitizer: two accounts
  // could be made to look identical on the card, and tags can carry hidden data
  const dir = tmpDir("msmoli-zw-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const token = "ms-zwtest-0000-0000-0000-000000000011"
    const nasty = "Mi​so⁠n؜\u{E0041}"
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nasty } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(writes.length, 1)
        const id = writes[0].body.accountId
        assert.equal(/\p{Cf}/u.test(id), false, `invisible characters survived: ${JSON.stringify(id)}`)
        assert.match(id, /Mi/)
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a nickname that is the token itself is not written back", async () => {
  const dir = tmpDir("msmoli-tokname-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const token = "ms-tokname-0000-0000-0000-000000000012"
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: token } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(writes.length, 0, "a server that echoes the token back must not get it stored as a name")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a token spaced apart is still the token, not a nickname", async () => {
  // An echo can come back with a space slipped into it — the same trick a
  // message body uses — and then `token.includes(name)` is false while every
  // character of the name is still the token's. Written back, the sign-in
  // would carry the key twice, spaced out, where the card's mask (which
  // judges the exact string) does not reach it.
  const dir = tmpDir("msmoli-spacedname-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const token = "ms-spaced-0000-0000-0000-000000000013"
    const spaced = `${token.slice(0, 10)} ${token.slice(10)}`
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: spaced } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(writes.length, 0, `a spaced echo is still the token: ${JSON.stringify(spaced)}`)
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a non-finite amount from the server never reaches the card", async () => {
  // Number("1e400") is Infinity: a balance we cannot read is not a balance,
  // and it must not show as an Infinity balance or as zero either
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: "1e400" } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.match(u.error ?? "", /不是数字|没有 available_balance/, `should refuse the balance: ${u.error}`)
      assert.ok(!u.windows, "no card is built from a balance we did not understand")
    },
  )
  // a ledger row's amount is summed, and an unreadable one is a body we do
  // not understand: read as 0 it would say it claimed 0 beside a balance
  // that moved
  const body = { success: true, data: { records: [day({ total_amount: "1e400" }), spend("1e400")] } }
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.match(ledgerFailure(u), /total_amount 不是数字/, "should refuse the row's amount")
    },
  )
})

test("a ledger with a refund in it never shows a negative day", async () => {
  // a refund is recorded as a negative SPEND_CONFIRM. Summed as it comes, the
  // card would read today's spend as -50 against a claim of 200, with a
  // negative percentage.
  const body = { success: true, data: { records: [day(), spend(200), spend(-250)] } }
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 300 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      const w = u.windows[0]
      assert.equal(w.amount, 0, `spend must not go negative, got ${w.amount}`)
      assert.equal(w.used, 0)
      assert.doesNotMatch(u.windows[0].display, /-/, "no minus sign in the day's line")
    },
  )
})

test("a non-Error rejection says something, not [object Object]", async () => {
  // getAuth can reject with anything the host hands over; String() of a bare
  // object reads as "[object Object]" on the card, which looks like the
  // plugin broke rather than the sign-in being unusable
  const u = await auth.usage(async () => {
    throw { code: 42 }
  })
  assert.ok(u.error, "it must report an error")
  assert.doesNotMatch(u.error, /\[object/, `the message was ${JSON.stringify(u.error)}`)

  const plain = await auth.usage(async () => {
    throw "no hand-over"
  })
  assert.equal(plain.error, "no hand-over", "a string rejection is its own message")
})

test("a spent budget sends no request at all", async () => {
  // a request that is not sent cannot be recorded upstream; one sent with no
  // budget left is answered after the hook the host already gave up on. Both
  // the whole budget gone and exactly zero left must send nothing: `left <= 0`
  // written `< 0` sends the ledger read with a 0 ms budget, and a budget of
  // 19 seconds (or 18.018) leaves 1 s (18 ms) for a read that then goes out.
  for (const spent of [18_000, 60_000]) {
    const realFetch = globalThis.fetch
    const realNow = Date.now
    let clock = Date.parse(`${today} 10:30:00`.replace(" ", "T") + "+08:00")
    Date.now = () => clock
    const asked = []
    globalThis.fetch = async (url) => {
      asked.push(new URL(url).pathname)
      clock += spent // this one answer outlasts the hook's whole budget
      return reply({ body: { success: true, data: { available_balance: 300 } } })
    }
    try {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      // the balance answered before the budget ran out; the ledger never went
      assert.equal(u.balance, "300 魔粒可用", `the balance must survive (spent ${spent} ms)`)
      assert.match(ledgerFailure(u), /预算/, `the day line says why the numbers are missing (spent ${spent} ms)`)
    } finally {
      globalThis.fetch = realFetch
      Date.now = realNow
    }
    assert.deepEqual(asked, ["/openapi/v1/magicubes/balance"], `no request may go out with the budget gone (spent ${spent} ms)`)
  }
})

test("a check-in whose first read spends the whole budget sends no touch", async () => {
  // the check-in's own 25-second budget, to the millisecond: the ledger read
  // is answered at exactly deadline, so the touch has nothing left. A budget
  // of 26 seconds leaves 1 s and the touch goes out; 25.025 leaves 25 ms.
  const realFetch = globalThis.fetch
  const realNow = Date.now
  let clock = Date.parse(`${today} 10:30:00`.replace(" ", "T") + "+08:00")
  Date.now = () => clock
  const asked = []
  globalThis.fetch = async (url) => {
    asked.push(new URL(url).pathname)
    clock += 25_000 // this one answer spends the whole check-in budget
    return reply({ body: { success: true, data: { records: [] } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "failed", "a check-in that never reached the touch has failed")
    assert.match(r.message, /预算已用完/, `the card should say the budget ran out: ${r.message}`)
  } finally {
    globalThis.fetch = realFetch
    Date.now = realNow
  }
  assert.deepEqual(asked, ["/openapi/v1/magicubes/transactions"], "the touch must not go out with the budget gone")
})

test("the check-in budget is 25 seconds: one fewer still has a millisecond left", async () => {
  // The test above answers at *exactly* the deadline, so a 24-second budget
  // refuses the touch there just as 25 does — and so would 24.999. Only a
  // spend just short of 25 s tells them apart: at 24_999 ms there is 1 ms
  // left, `left <= 0` is false, and the touch goes out. The constant is
  // documented as 25 seconds, and scope.md says so.
  for (const [spend, wantTouch] of [
    [24_999, true],
    [25_000, false],
  ]) {
    const realFetch = globalThis.fetch
    const realNow = Date.now
    let clock = Date.parse(`${today} 10:30:00`.replace(" ", "T") + "+08:00")
    Date.now = () => clock
    const asked = []
    globalThis.fetch = async (url) => {
      asked.push(new URL(url).pathname)
      clock += spend
      return reply({ body: { success: true, data: { records: [] } } })
    }
    try {
      await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    } finally {
      globalThis.fetch = realFetch
      Date.now = realNow
    }
    const touched = asked.length > 1
    assert.equal(touched, wantTouch, `spending ${spend}ms of a 25s budget: touch sent = ${touched}`)
  }
})

// ── Window parsing: read windowOf directly, not the day's hash ────────
// The target instant is the hash of "day + account"; an end-to-end test of
// the LAST truncation only bites on days whose hash lands past 23:00
// (measured: about half the dates let the regression through). The
// truncation itself is a pure function — assert it directly.
test("the module exports no bare function the host would take for a plugin", async () => {
  // magpie's servers() takes every exported function as a plugin entry when
  // `default` is a function (which it is here), calls it with the plugin input
  // and reads hooks off the answer. A helper exported for the tests runs as a
  // second plugin that way; today it answers an object with no hooks and
  // nothing happens, but a throw from it is caught by the loader's per-plugin
  // try/catch and the whole package is reported as failed to load. Helpers
  // live on `testables`, which the loader skips because it is an object.
  //
  // One entry is intended: `MsmoliPlugin`, the same function `default` is, and
  // the Set keeps it from running twice. Anything else appearing here is an
  // accident.
  const mod = await import("../index.mjs")
  // exactly as servers() builds its list, de-dup included: the named export
  // `MsmoliPlugin` is the same function `default` is, and the Set keeps it
  // from running twice
  const seen = new Set()
  const entries = []
  for (const v of Object.values(mod)) {
    if (seen.has(v)) continue
    seen.add(v)
    if (typeof v === "function") entries.push(v)
  }
  assert.deepEqual(
    entries.map((f) => f.name).sort(),
    ["MsmoliPlugin"],
    `every exported function is run as a plugin entry; found ${entries.map((f) => f.name).join(", ")}`,
  )
  // and the one helper the tests need is still reachable
  assert.equal(typeof testables.windowOf, "function")
})

test("windowOf caps the end at 23:00, whatever the configured end", () => {
  for (const end of ["23:59", "23:30", "23:01"]) {
    const w = windowOf({ checkinWindow: ["22:00", end] })
    assert.equal(w?.end, 23 * 60, `end ${end} must be capped`)
  }
  // a start at or past the cap is not a window: the default applies
  assert.deepEqual(windowOf({ checkinWindow: ["23:10", "23:59"] }), { start: 8 * 60 + 30, end: 10 * 60 })
  // an ordinary window is left alone
  assert.deepEqual(windowOf({ checkinWindow: ["08:30", "10:00"] }), { start: 8 * 60 + 30, end: 10 * 60 })
  assert.deepEqual(windowOf({ checkinWindow: ["22:00", "23:00"] }), { start: 22 * 60, end: 23 * 60 })
  // and the default itself is the documented 08:30-10:00, not merely
  // somewhere near it: the window a config-less install gets is the one the
  // checkin.md names, and its end written one minute late is invisible to every
  // test that only says "inside the window"
  assert.deepEqual(windowOf({}), { start: 8 * 60 + 30, end: 10 * 60 }, "no setting at all is the documented default")
})

test("a one-ended window claims at that minute, not at the default one", () => {
  // ["09:00"] is one bound, not two that happen to match, and it used to be
  // read as a bad pair: the window fell back to 08:30–10:00, and the claim
  // went out up to an hour before the minute the user named.
  const at = 9 * 60
  for (const v of [["09:00"], "09:00", ["09:00", ""], ["09:00", null]]) {
    assert.deepEqual(windowOf({ checkinWindow: v }), { start: at, end: at }, `${JSON.stringify(v)} names 09:00`)
  }
  // two ends that are both there and equal stay a bad window: width zero is
  // plan()'s modulo by zero (pinned by its own test)
  // an end before the start is still not a window
  assert.deepEqual(windowOf({ checkinWindow: ["10:00", "08:30"] }), { start: 8 * 60 + 30, end: 10 * 60 })
  // and the window has to be one plan() can use: the bounds above are what it
  // reads, and { start: 09:00, end: 09:00 } is a modulo by zero whatever the
  // shape of windowOf's answer looks like
  for (const v of [["09:00"], "09:00", ["09:00", ""], ["09:00", null]]) {
    const win = windowOf({ checkinWindow: v })
    assert.ok(Number.isInteger(plan(win, "ms-test", "2026-11-13").target), `${JSON.stringify(v)} leaves plan() a whole minute`)
  }
  // an inner pair is the window: a third value is not read
  assert.deepEqual(windowOf({ checkinWindow: ["09:00", "10:00", "11:00"] }), { start: 9 * 60, end: 10 * 60 })
})

test("windowOf reads the shapes a user writes, and refuses the ones it cannot", () => {
  // every separator below is tried on a window that is *not* the default, so
  // a separator the split misses falls back to 08:30-10:00 and shows up here
  for (const sep of ["-", "~", "～", "–", "—", " 至 "]) {
    assert.deepEqual(
      windowOf({ checkinWindow: `13:00${sep}14:00` }),
      { start: 13 * 60, end: 14 * 60 },
      `"${sep}" must separate the two times`,
    )
  }
  assert.deepEqual(windowOf({ checkinWindow: "08:30-10:00" }), { start: 8 * 60 + 30, end: 10 * 60 })
  for (const off of [false, "off", "OFF", "false", "no"]) {
    assert.equal(windowOf({ checkinWindow: off }), null, `${JSON.stringify(off)} turns the window off`)
  }
  // each of these must come back as the default — and each must *not* be a
  // window of its own. ["8:30","10:00"] used to sit in this list, but one-digit
  // hours are read (minuteOf takes \d{1,2}), so it parses to exactly the
  // default and the assertion could not fail either way.
  // ["09:00","24:30"]: the end's hour is out of range but the start's is not,
  // so an hour bound widened from `> 23` to `> 24` honours 24:30 as a real
  // end (capped to 23:00) instead of falling back — a window the user never
  // named. The ["24:00","25:00"] pair above cannot see it: both ends fail,
  // and the fallback is reached through the other one.
  for (const bad of [["10:00", "08:30"], ["24:00", "25:00"], ["09:00", "24:30"], ["009:30", "10:00"], ["08:60", "10:00"], ["nope", "10:00"], [], null, 7]) {
    assert.deepEqual(windowOf({ checkinWindow: bad }), { start: 8 * 60 + 30, end: 10 * 60 }, `${JSON.stringify(bad)} falls back to the default`)
    assert.notDeepEqual(windowOf({ checkinWindow: bad }), { start: 13 * 60, end: 14 * 60 }, `${JSON.stringify(bad)} is not a window of its own`)
  }
  // a one-digit hour is a clock time, and reads as one
  assert.deepEqual(windowOf({ checkinWindow: ["8:30", "10:00"] }), { start: 8 * 60 + 30, end: 10 * 60 })
  // the minute is two digits, the hour is not: a one-digit minute is a shape
  // the parser does not read, so the window falls back rather than guessing
  // "09:5" means 09:05
  for (const bad of [["09:5", "10:00"], ["09:00", "10:5"]]) {
    assert.deepEqual(windowOf({ checkinWindow: bad }), { start: 8 * 60 + 30, end: 10 * 60 }, `${JSON.stringify(bad)} is not a clock time`)
  }
  // a bound with something after the seconds is not a clock time either: the
  // regex's `$` is what keeps "13:30x" from reading as 13:30, and a dropped
  // `$` honours a window the user never wrote
  for (const bad of [["13:30x", "14:00"], ["13:30", "14:00x"], ["13:30x", "14:00x"]]) {
    assert.deepEqual(windowOf({ checkinWindow: bad }), { start: 8 * 60 + 30, end: 10 * 60 }, `${JSON.stringify(bad)} is not a window of its own`)
  }
  // "off" written with anything around it is a value the parser does not read,
  // so it falls back to the default — turning the window OFF would end the
  // check-ins silently. Both anchors are what keep "off" exact: dropped, the
  // regex matches a prefix ("offx") or a suffix ("xoff") of the word.
  for (const notOff of ["xoff", "offx", "falsey", "noo", "onno", "nox"]) {
    assert.deepEqual(windowOf({ checkinWindow: notOff }), { start: 8 * 60 + 30, end: 10 * 60 }, `${JSON.stringify(notOff)} is not an off-intent value`)
  }
  // a full-width colon is what a Chinese IME produces for that key: read as a
  // bad value it silently fell back to the default window, and the claim went
  // out at a time the user never named
  assert.deepEqual(windowOf({ checkinWindow: "13：00-14：00" }), { start: 13 * 60, end: 14 * 60 })
  assert.deepEqual(windowOf({ checkinWindow: ["09：15", "11：45"] }), { start: 9 * 60 + 15, end: 11 * 60 + 45 })
})

test("a single bound names a minute the claim comes due at", async () => {
  // The card is what a user with ["09:00"] reads. windowOf answers with the
  // minute itself (start === end), and plan() used to take `hash % (end -
  // start)` on it: NaN, `minuteCN() >= NaN` false forever, and the card read
  // "NaN:NaN 后自动领取" while the account never claimed — while the shape
  // test above stayed green because it never asked plan().
  for (const v of [["09:00"], "09:00"]) {
    const r = await withWindow(v, `${today} 08:00:00`, async () =>
      auth.checkin(async () => ({ type: "api", key: "ms-oneend-0000-0000-0000-000001" })),
    )
    const target = targetFrom(r.message)
    assert.equal(target.minute, 9 * 60, `${JSON.stringify(v)} claims at 09:00: ${r.message}`)
  }
  // a minute after the 23:00 cap is a bad value, not a window that never
  // comes: the documented default applies
  assert.deepEqual(windowOf({ checkinWindow: ["23:30"] }), { start: 8 * 60 + 30, end: 10 * 60 })
})

test("a window whose ends meet is not a window of width zero", () => {
  // The first "start before end" guard is `>=`, and equality there is the
  // whole of what it buys: a pair the user writes with equal ends is a
  // degenerate value and the documented default applies. plan() also carries
  // a width guard of its own (`span > 0`, else the start minute), so a zero
  // width no longer reaches the modulo: without that, `hash % (end - start)`
  // is NaN, `minuteCN() >= NaN` false forever, the account never claims and
  // the card reads "NaN:NaN 后自动领取". The guard is worth keeping: widening
  // it to `>` survives every other test in this file, so the equality case
  // needs its own.
  const dflt = { start: 8 * 60 + 30, end: 10 * 60 }
  assert.deepEqual(windowOf({ checkinWindow: ["09:00", "09:00"] }), dflt, "equal ends are not a window")
  assert.deepEqual(windowOf({ checkinWindow: "09:00-09:00" }), dflt, "the same, written as one string")
  // The 23:00 cap is the other kind of equality: the user wrote a real window
  // (23:00–23:30) and only the cap truncates it onto its own start. Falling
  // back to the default there claims at a time the user never named — the one
  // thing this reader exists to avoid — while a single 23:00 already claims
  // at 23:00. The capped pair claims at 23:00 too.
  assert.deepEqual(windowOf({ checkinWindow: ["23:00", "23:30"] }), { start: 23 * 60, end: 23 * 60 }, "a cap that lands on the start claims at the cap")
  // A window entirely past the cap is still the default, not a midnight claim.
  assert.deepEqual(windowOf({ checkinWindow: ["23:10", "23:59"] }), dflt, "a window entirely past 23:00 falls back")
})

test("a window capped onto 23:00 claims at 23:00", async () => {
  // the pair reaches plan() as a zero-width window; the claim is deferred to
  // its single minute like any other target, and the deferral says so
  await withWindow(["23:00", "23:30"], `${today} 22:40:00`, async () => {
    const r = await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        [TX_PATH]: { body: { success: true, data: { records: [] } } },
      },
      async () => auth.checkin(async () => ({ type: "api", key: "ms-cap2300-0000-0000-000000000001" })),
    )
    assert.match(r.message, /23:00 后自动领取/, `a 23:00-23:30 window claims at 23:00, not the morning default: ${r.message}`)
  })
})

test("a window capped onto 23:00 claims once that minute arrives", async () => {
  // the other half of the pair: at exactly 23:00 the zero-width target must
  // be due (host asks at the top of the hour). A `>` regression in plan()'s
  // due test — or any future one that defers at the target minute itself —
  // shows up here as the deferral line coming back instead of the touch.
  await withWindow(["23:00", "23:30"], `${today} 23:00:00`, async () => {
    const r = await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        [TX_PATH]: { body: { success: true, data: { records: [] } } },
      },
      async () => auth.checkin(async () => ({ type: "api", key: "ms-cap2300-0000-0000-000000000002" })),
    )
    assert.doesNotMatch(r.message, /后自动领取/, `23:00 is the target minute, not a deferral: ${r.message}`)
    assert.match(r.message, /登录已触达/, `the claim ran at 23:00: ${r.message}`)
  })
})

test("a one-minute window pins the target to that minute", async () => {
  // With the window one minute wide the hash has nothing to choose, so the
  // target is the start whatever the day and the account. That is the only
  // way to read the target back exactly: every other window is a range, and
  // a wrong minute arithmetic still lands inside a wide one. It pins plan()
  // and the clock() the card prints together.
  await withWindow(["09:28", "09:29"], `${today} 07:00:00`, async () => {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-pin" }))
    assert.match(r.message, /^09:28 后自动领取/, `the card must name the target minute: ${r.message}`)
  })
})

test("the target minute itself is due, not one minute short", async () => {
  // plan() is `minuteCN() >= target`. Written `>`, an ask landing on the
  // target's own minute answers that it will auto-claim after 09:28 while the
  // clock reads
  // 09:28 — the card contradicting itself — and the claim slips to the next
  // ask, half an hour later. The host asks on its own schedule, so an ask
  // landing exactly on the target is one in thirty.
  const t = await withWindow(["08:30", "10:00"], `${today} 07:00:00`, () => targetOf(auth.checkin))
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
    },
    async () => {
      await withWindow(["08:30", "10:00"], `${today} ${t.text}:00`, async () => {
        const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
        assert.match(r.message, /登录已触达/, `at ${t.text} sharp the plugin must claim, not defer: ${JSON.stringify(r)}`)
        assert.doesNotMatch(r.message, /后自动领取/, `at ${t.text} sharp the plugin must claim, not defer: ${r.message}`)
      })
    },
  )
})

test("a minute before the target it still waits, not claims early", async () => {
  // plan() compares minuteCN() — the Beijing clock as minutes after midnight —
  // with the target. The hour term read as `* 61` adds a minute for every
  // hour of the day: at 09:27 a 09:28 target already reads as due, and the
  // claim goes out a minute early (later in the day, half an hour early).
  // The one-minute window pins the target to 09:28, so the clock is the only
  // variable left in the comparison.
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
    },
    async () => {
      await withWindow(["09:28", "09:29"], `${today} 09:27:00`, async () => {
        const r = await auth.checkin(async () => ({ type: "api", key: "ms-pin" }))
        assert.match(r.message, /^09:28 后自动领取/, `one minute early must still wait: ${r.message}`)
      })
    },
  )
})

test("the Beijing day is +8 hours, at the hour it matters", async () => {
  // 23:30 Beijing is 15:30 UTC. A shift one hour off (or the host's own zone)
  // reads that as the next day, and two things break at once: todayCN() stops
  // matching a ledger row stamped today — the card would say it claimed 0
  // next to a
  // balance that had just moved, and the check-in would answer `inactive`,
  // which settles the day — and minuteCN() falls back to 00:30, so a window
  // that should be long due answers that it will auto-claim after … again.
  // Every other test
  // computes its fixtures with the same +8, so they move with the constant;
  // this one pins it to a known instant instead.
  await withWindow(["22:00", "23:30"], `${today} 23:30:00`, async () => {
    const [r, u] = await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 181.5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
      },
      async () => [
        await auth.checkin(async () => ({ type: "api", key: "ms-test" })),
        await auth.usage(async () => ({ type: "api", key: "ms-test" })),
      ],
    )
    assert.doesNotMatch(r.message, /后自动领取/, `23:30 Beijing is past a 22:00-23:30 target: ${r.message}`)
    assert.match(u.windows[0].display, /领 200/, `a row stamped today must count at 23:30 Beijing: ${u.windows[0].display}`)
  })
})

test("a write-back failure is retried later, and never logs the token", async () => {
  // the host can refuse the write (a locked file, a daemon restarting). The
  // name has to be tried again on the next ask, and the log line must not
  // carry the token even if the host's error message echoes it.
  const dir = tmpDir("msmoli-wbfail-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const token = "ms-wbfail-0000-0000-0000-000000000013"
    let attempts = 0
    const logs = []
    const withClient = await MsmoliPlugin({
      directory: dir,
      client: {
        auth: {
          set: async () => {
            attempts += 1
            throw new Error(`auth store busy (key ${token})`)
          },
        },
        app: { log: (entry) => logs.push(entry) },
      },
    })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(attempts, 1)
        const logged = logs.map((l) => l.body?.message ?? "").join("\n")
        assert.ok(logged.includes("account facts not written back"), "the failure is logged")
        // the two fields that decide where the line lands in magpie's log: a
        // wrong level buries it, a wrong service hides it from the filter
        assert.equal(logs[0].body.level, "warn", "it is a warning, not a debug line")
        assert.equal(logs[0].body.service, "msmoli", "and it is filed under this plugin")
        assert.ok(!logged.includes(token), `the token leaked into the log: ${logged}`)
        assert.match(logged, /ms-w…0013/, "the masked tail still identifies the account")

        // the next ask tries again — the name is not remembered as written
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(attempts, 2, "a failed write must be retried on the next ask")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a sign-in whose getter throws reports the skipped write-back instead of vanishing", async () => {
  // the sign-in is the host's own object, and a getter on it can throw —
  // keptSiteOf documents the same hazard on `site`. The write-back's own
  // field reads were bare (`base?.site`, `base?.accountId`, labelOf), so a
  // throw escaped into the hooks' empty catch: no auth.set, no warn line,
  // while onWriteFailed exists to leave one for every failed write. The
  // throw now reads as a failed write: one report, nothing written.
  const dir = tmpDir("msmoli-getter-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const token = "ms-getter-0000-0000-0000-000000000014"
    const logs = []
    let writes = 0
    const withClient = await MsmoliPlugin({
      directory: dir,
      client: {
        auth: { set: async () => { writes += 1 } },
        app: { log: (entry) => logs.push(entry) },
      },
    })
    const hostileStore = () => ({
      type: "api",
      key: token,
      get site() {
        throw new TypeError("sign-in site getter is hostile")
      },
    })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const r = await withClient.auth.checkin(async () => hostileStore())
        assert.match(r.message, /登录已触达/, `a hostile store must not fail the check-in: ${JSON.stringify(r)}`)
      },
    )
    const logged = logs.map((l) => l.body?.message ?? "").join("\n")
    assert.match(logged, /account facts not written back/, `the vanished write-back is reported: ${JSON.stringify(logs)}`)
    assert.equal(writes, 0, "nothing may be written over a store whose fields cannot be read")
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a hostile fresh read reports too, and nothing is written over it", async () => {
  // the write-back reads the sign-in twice: once at its start and once more
  // just before the write (readBase, the freshest copy). The first read's
  // guard has its own test above; this one covers the second — the first two
  // reads are clean and carry a stale international site on a token the probe
  // found on the domestic one, so the re-decision on the fresh copy has to
  // read `site`, and the hostile getter fires inside the second guard: one
  // report, nothing written. (Without the guard the throw escapes into the
  // checkin hook's catch and the write vanishes with no line — this test goes
  // red on that, measured by removing the second try/catch.)
  testables.sites.clear()
  const dir = tmpDir("msmoli-freshgetter-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const token = "ms-getter-0000-0000-0000-000000000015"
    const logs = []
    const writes = []
    const p = await MsmoliPlugin({
      directory: dir,
      client: {
        auth: { set: async (o) => writes.push(o) },
        app: { log: (entry) => logs.push(entry) },
      },
    })
    // call 1 is the hook's own first read, call 2 the write-back's first
    // read; the fresh read before the write is call 3 and later
    let reads = 0
    const signIn = async () => {
      reads += 1
      if (reads <= 2) return { type: "api", key: token, site: INTL_ORIGIN }
      return {
        type: "api",
        key: token,
        get site() {
          throw new TypeError("fresh sign-in site getter is hostile")
        },
      }
    }
    await withUrlFetch(
      {
        [TX_PATH]: bySite(
          { body: { success: true, data: { records: [], total: 0 } } },
          { status: 401, body: {} },
        ),
        "/api/v1/users/login/info": bySite(
          { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
          { status: 401, body: {} },
        ),
      },
      async () => {
        const r = await p.auth.checkin(signIn)
        assert.match(r.message, /登录已触达/, `a hostile fresh read must not fail the check-in: ${JSON.stringify(r)}`)
      },
    )
    assert.ok(reads >= 3, `the fresh read must have happened: reads=${reads}`)
    const warned = logs.map((l) => l.body?.message ?? "").filter((m) => m.includes("account facts not written back"))
    assert.equal(warned.length, 1, `the skipped write-back is reported once: ${JSON.stringify(logs)}`)
    assert.equal(writes.length, 0, "nothing may be written when the fresh copy cannot be read")
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a write that outlasts its cap is reported as a failed write, and retried", { timeout: 30_000 }, async () => {
  // auth.set can block on plugin-auth.json's lock; the hook waits
  // WRITE_WAIT_MS (3 s) at most, and a write still pending when the cap
  // passes is reported exactly like a rejection — nothing was proven, the
  // name stays un-remembered, and the next ask tries again. The pending
  // promise never settles: the cap is the only thing that ends the wait.
  const dir = tmpDir("msmoli-wbcap-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const token = "ms-wbcap-0000-0000-0000-000000000017"
    let attempts = 0
    let hang = true
    const logs = []
    const withClient = await MsmoliPlugin({
      directory: dir,
      client: {
        auth: {
          set: () => {
            attempts += 1
            return hang ? new Promise(() => {}) : Promise.resolve()
          },
        },
        app: { log: (entry) => logs.push(entry) },
      },
    })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(attempts, 1)
        const logged = logs.map((l) => l.body?.message ?? "").join("\n")
        assert.match(logged, /account facts not written back: .*写入未在时限内完成/, `the cap carries its own reason: ${logged}`)
        assert.ok(!logged.includes(token), `the token leaked into the log: ${logged}`)
        // the next ask writes again — a capped write does not remember the name
        hang = false
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(attempts, 2, "a capped write must be retried on the next ask")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a host whose hand-over objects throw on property reads still gets an answer", async () => {
  // The value the host resolves getAuth with is the host's own object, and so
  // is the opts it passes usage. Reading `site` off the first, or `signal` off
  // the second, sat outside every try: a getter that throws there escaped the
  // hooks and rejected them — the one thing the usage comment promises cannot
  // happen ("it must come back as {error}, never as a rejection out of the
  // hook").
  const withFetchGuard = async (fn) => {
    const real = globalThis.fetch
    globalThis.fetch = async () => reply({ body: { success: true, data: { records: [], available_balance: 1 } } })
    try {
      return await fn()
    } finally {
      globalThis.fetch = real
    }
  }
  const siteTrap = () => ({ type: "api", key: "ms-review-11112222333344445555", get site() { throw new Error("site trap") } })
  await withFetchGuard(async () => {
    const plugin = await MsmoliPlugin({ directory: "", client: { auth: { set: async () => {} } } })
    const c = await plugin.auth.checkin(async () => siteTrap()).catch((e) => ({ rejected: String(e?.message).slice(0, 60) }))
    assert.ok(c && typeof c.outcome === "string", `checkin rejected on a site getter: ${JSON.stringify(c)}`)
    const u = await plugin.auth.usage(async () => siteTrap()).catch((e) => ({ rejected: String(e?.message).slice(0, 60) }))
    // the contract is an answer, not a rejection; which answer it is — the
    // balance the reads already got, or an {error} — is the card's business
    // (the balance surviving an unreadable sign-in field is pinned by
    // "a sign-in whose site getter throws does not cost the usage card its
    // balance")
    assert.ok(u && typeof u === "object" && !("rejected" in u), `usage rejected on a site getter: ${JSON.stringify(u)}`)
    const s = await plugin.auth.usage(async () => ({ type: "api", key: "ms-review-11112222333344445555" }), {}, { get signal() { throw new Error("signal trap") } }).catch((e) => ({ rejected: String(e?.message).slice(0, 60) }))
    // an unreadable signal is a poll that was not cancelled: the ordinary
    // answer, not an {error} — what matters is that the hook did not reject
    assert.ok(s && typeof s === "object" && !("rejected" in s), `usage rejected on a signal getter: ${JSON.stringify(s)}`)
  })
})

test("a host that rejects the hand-over with an unreadable value still gets an answer, not a rejection", async () => {
  // whyOf reads e?.message and signedOut reads e?.signIn / e?.expired, both
  // outside any try at the two hooks' catch sites. A rejection value whose
  // getters throw (a Proxy, a host's own wrapper) made the read throw, and the
  // throw escaped the catch: checkin and usage rejected instead of answering
  // the object magpie's round expects. Whatever the host hands over, the hook
  // answers.
  const hostile = [
    ["message", Object.defineProperty({}, "message", { get() { throw new RangeError("message") }, enumerable: true })],
    ["signIn", Object.defineProperty({}, "signIn", { get() { throw new RangeError("signIn") }, enumerable: true })],
    ["expired", Object.defineProperty({}, "expired", { get() { throw new RangeError("expired") }, enumerable: true })],
    ["proxy", new Proxy({}, { get() { throw new RangeError("trap") }, has() { throw new RangeError("trap") } })],
  ]
  for (const [tag, value] of hostile) {
    const fail = async () => {
      throw value
    }
    for (const directory of ["", tmpDir("msmoli-hostile-")]) {
      const plugin = await MsmoliPlugin({ directory, client: { auth: { set: async () => {} } } })
      const c = await plugin.auth.checkin(fail).catch((e) => ({ rejected: String(e?.message).slice(0, 60) }))
      assert.ok(c && typeof c === "object" && typeof c.outcome === "string", `checkin rejected on a ${tag} getter: ${JSON.stringify(c)}`)
      const u = await plugin.auth.usage(fail).catch((e) => ({ rejected: String(e?.message).slice(0, 60) }))
      assert.ok(u && typeof u === "object" && typeof u.error === "string", `usage rejected on a ${tag} getter: ${JSON.stringify(u)}`)
    }
  }
})

test("a rejection whose message cannot be read still leaves the hook answering", async () => {
  // onWriteFailed scrubs the host's message before logging it. The message can
  // be a value the host constructed — a getter that throws, a Proxy — and
  // reading it inside the mask used to sit outside the try: the throw escaped
  // onWriteFailed and turned a successful check-in into a rejection. The log
  // line may be lost; the answer may not.
  const dir = tmpDir("msmoli-wfhostile-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const token = "ms-hostsile-0000-0000-0000-000000000014"
    const hostile = Object.defineProperty({}, "message", {
      get() {
        throw new RangeError("message getter blew up")
      },
      enumerable: true,
    })
    const logs = []
    const withClient = await MsmoliPlugin({
      directory: dir,
      client: {
        auth: { set: async () => { throw hostile } },
        app: { log: (entry) => logs.push(entry) },
      },
    })
    const loose = []
    const onLoose = (r) => loose.push(String(r?.message ?? r))
    process.on("unhandledRejection", onLoose)
    try {
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        },
        async () => {
          const r = await withClient.auth.checkin(async () => ({ type: "api", key: token }))
          assert.ok(r && typeof r === "object", `checkin rejected: ${JSON.stringify(r)}`)
          assert.ok(["failed", "done", "claimed", "inactive"].includes(r.outcome), `checkin answered ${JSON.stringify(r.outcome)}`)
          // the write was attempted, failed, and still reported — the report
          // must survive the unreadable message, saying only that the reason
          // could not be read
          assert.equal(logs.length, 1, `the failed write went unreported: ${logs.length} log lines; outcome=${JSON.stringify(r)}`)
          assert.match(logs[0].body.message, /account facts not written back/)
          assert.match(logs[0].body.message, /原因无法读取/)
          // the racing handler below settles on its own turn; give it one
          await new Promise((res) => setTimeout(res, 50))
        },
      )
    } finally {
      process.off("unhandledRejection", onLoose)
    }
    assert.deepEqual(loose, [], `the mask's throw escaped as an unhandled rejection: ${loose.join("; ")}`)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a token echoed in pieces is masked, not left on the card", async () => {
  // A server (or a proxy in front of it) that echoes the session split into
  // chunks — each under the 12-character floor on its own — is still echoing
  // the token: the pieces rejoin into it. The card must show the mask.
  const token = "ms-chunk-0123456789abcdef0123456789"
  const chunked = `${token.slice(0, 8)} ${token.slice(8, 19)} ${token.slice(19, 30)} ${token.slice(30)}`
  const real = globalThis.fetch
  globalThis.fetch = async () => reply({ status: 400, body: { message: `echo: ${chunked}` } })
  try {
    const u = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(u.error, "the refusal still reaches the card")
    assert.ok(!u.error.includes(token.slice(0, 8) + " "), `the pieces must not rejoin on the card: ${u.error}`)
    assert.match(u.error, /ms-c….{4}/, `the mask stands in for the echo: ${u.error}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a logged rejection that is not an Error does not print [object Object]", async () => {
  const dir = tmpDir("msmoli-wbobj-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const logs = []
    const withClient = await MsmoliPlugin({
      directory: dir,
      client: {
        auth: { set: async () => { throw { code: "EBUSY" } } },
        app: { log: (entry) => logs.push(entry) },
      },
    })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: "ms-wbobj-0000-0000-0000-000000000014" }))
        const logged = logs.map((l) => l.body?.message ?? "").join("\n")
        assert.equal(logs.length, 1, `the failed write went unreported: ${logs.length} log lines`)
        assert.doesNotMatch(logged, /\[object Object\]/)
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a nickname that is a prototype key is not written back", async () => {
  // the host looks names up in an object; "__proto__"/"constructor" would be
  // inherited properties rather than a name
  for (const name of ["__proto__", "constructor", "prototype"]) {
    const dir = tmpDir("msmoli-proto-")
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const saved = process.env.MAGPIE_MSMOLI_CONFIG
    delete process.env.MAGPIE_MSMOLI_CONFIG
    try {
      const writes = []
      const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
      const token = `ms-proto-0000-0000-0000-0000000000${name.length}`
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: name } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        },
        async () => {
          await withClient.auth.checkin(async () => ({ type: "api", key: token }))
          assert.equal(writes.length, 0, `${name} must not be stored as an account name`)
        },
      )
    } finally {
      if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
      else process.env.MAGPIE_MSMOLI_CONFIG = saved
    }
  }
})

test("an alias kept on a plugin-left provider still counts as the user's name", async () => {
  // magpie keeps removed plugins' providers under pluginLeft, each record
  // {package, provider: {…one Provider…}} (plugin_left.go's LeftRecord) — the
  // provider is a single object, not a list. Read as a list the record was
  // skipped and the user's alias went unseen, so the nickname was written
  // over it.
  const dir = tmpDir("msmoli-left-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const token = "ms-left-0000-0000-0000-000000000015"
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify({
      providers: [{ id: "openai" }],
      pluginLeft: [
        {
          package: "github:MisonL/magpie-plugin-msmoli",
          provider: { id: "msmoli", accountNames: { "api key …0015": "主号" } },
        },
      ],
    }),
  )
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(writes.length, 0, "the user's name lives in pluginLeft, and must not be overwritten")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a pluginLeft entry that is not a record is skipped, not tripped over", async () => {
  // providers.json is magpie's own, but it is also user state that can be mid-
  // write or hand-edited: the file's reader already treats anything it cannot
  // understand as "don't write". A null entry is exactly that — and the record
  // walk must not let one take the whole check-in down with it.
  const dir = tmpDir("msmoli-leftjunk-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const token = "ms-left-0000-0000-0000-000000000025"
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify({
      providers: [{ id: "msmoli" }],
      pluginLeft: [null, "junk", { package: "p" }, { package: "p", provider: null }],
    }),
  )
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const r = await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.notEqual(r.outcome, "failed", `a junk pluginLeft entry is not a failed check-in: ${r.message}`)
        assert.equal(writes.length, 1, "the nickname is still written back")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the countdown reads the daily grants only, not every EARN row", async () => {
  // A promo credit (infocomplement_*) carries its own expiry and can be gone
  // before the daily batch is. runsOutAt is the daily batches' soonest loss —
  // the comment on that loop says so — so a promo must not move it: the card
  // would count down to a grant that is not the one the user claims every
  // day. Both `&&`s of that condition can be widened to `||` without any
  // other test noticing, so the row has to be here.
  const promo = day({
    rule_key: "infocomplement_profile_experience",
    title: "资料完善",
    total_amount: 50,
    expire_at: `${tomorrow} 00:00:24`,
  })
  const daily = day({ expire_at: `${tomorrow} 09:46:41` })
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 200 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [promo, daily] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.windows[0].runsOutAt, `${tomorrow}T01:46:41.000Z`, `the daily grant is the countdown, not the promo: ${u.windows[0].runsOutAt}`)
    },
  )
})

test("an expiry the plugin cannot parse resets nothing, rather than 1970", async () => {
  const body = { success: true, data: { records: [day({ expire_at: "not a date" })] } }
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 10 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.windows[0].runsOutAt, "", "an unparseable expiry is no reset time")
    },
  )
})

test("the pre-window line outlives the card's 30-minute cache", async () => {
  // magpie renders a check-in answer verbatim until its next ask, half an
  // hour later. A relative wait of about eight minutes is false for most of
  // that time;
  // seen on a real card at 09:47, still promising the 09:28 claim was eight
  // minutes away while the day's credits had already landed. Both facts in
  // the line are absolute — the target and the host's own cadence. The
  // cadence also explains why the claim is not at the target sharp: a plugin
  // has no timer, so it runs on the host's next ask.
  await withWindow(["08:30", "10:00"], `${today} 07:00:00`, async () => {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-words" }))
    assert.doesNotMatch(
      r.message,
      /约\s*\d/,
      `a relative wait goes stale while the card shows it: ${r.message}`,
    )
    assert.match(r.message, /^(\d{2}):(\d{2}) 后自动领取/)
    assert.match(r.message, /每半小时问一次/, `the line should say when the host asks again: ${r.message}`)
  })
})

test("a success flag that is not a boolean is not read as success", async () => {
  // the server (or a proxy) could answer "success": "false" as a string;
  // `!== undefined` would read that as a success, and a refused answer would
  // pass for an empty balance
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: "false", data: { available_balance: 999 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.ok(u.error, `a string "false" must not pass for success: ${JSON.stringify(u)}`)
      assert.equal(u.windows, undefined)
    },
  )
})

test("a login/info that is not JSON fails the check-in rather than settling the day", async () => {
  // reaching login/info is the claim; a proxy's error page in its place must
  // not read as "no nickname" and slide on into the inactive path
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { raw: "<html>proxy error</html>" },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "failed", "an unreadable login/info must not settle the day")
      // The parse branch's own words, not just the login endpoint: the next
      // line down also says the login endpoint failed (with `HTTP 200` for a
      // body that did not
      // parse, since saidOf of it is empty), so matching the shared prefix
      // left `if (res.status !== 200 || !parsed)` on index.mjs free to be
      // turned into `if (false)` with the suite still green.
      assert.match(r.message, /登录接口失败：响应不是 JSON（HTTP 200）/, `the parse branch's own words: ${r.message}`)
    },
  )
})

test("a login/info that refuses in its own words, or in none at all", async () => {
  // The envelope branch (index.mjs): a 200 that parses but says no. Its two
  // arms answer differently on purpose — the server's message when there is
  // one, the status when there is not — and both were unpinned: the only
  // test on this path asserted just the shared login-endpoint prefix, which
  // the server's own message (asking the user to bind a phone number first)
  // satisfies, so `|| `HTTP ${res.status}`` could be deleted and an empty
  // login-failure message shipped unnoticed.
  for (const { bad, want } of [
    { bad: { body: { success: false, message: "请先绑定手机号" } }, want: /登录接口失败：请先绑定手机号$/ },
    { bad: { body: { success: false } }, want: /登录接口失败：HTTP 200$/ },
  ]) {
    const r = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        "/api/v1/users/login/info": bad,
      },
      async () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    assert.equal(r.outcome, "failed", `${JSON.stringify(bad)} must fail the check-in`)
    assert.match(r.message, want, `the envelope branch's own words: ${r.message}`)
    assert.doesNotMatch(r.message, /不是 JSON/, "a body that parsed is not the parse branch")
    assert.notEqual(r.signIn, "expired", "a refused answer is not a bad token")
  }
})

test("the name cache holds exactly 64 accounts: the 64th stays, the 65th evicts the first", async () => {
  // login/info is the claim, so the name is only ever read at check-in; the
  // cache is capped so a long-lived host does not grow one entry per account
  // seen forever. The cap is 64, not 8: at 8 a ninth signed-in account pushed
  // the first one's name out and its card went back to the key's tail. 64 in,
  // none out; the 65th takes the oldest and leaves the rest.
  // the fake below is installed by helpers; put the environment back
  const realFetch = globalThis.fetch
  try {
    const tokens = Array.from({ length: 65 }, (_, i) => `ms-lru-0000-0000-0000-000000000${String(i).padStart(2, "0")}`)
    const checkin = async (i) => {
      globalThis.fetch = fakeFetch({
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: `user${i}` } } },
      })
      await auth.checkin(async () => ({ type: "api", key: tokens[i] }))
    }
    const nameOf = async (i) => {
      globalThis.fetch = fakeFetch({
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      })
      return (await auth.usage(async () => ({ type: "api", key: tokens[i] }))).user
    }
    for (let i = 0; i < 64; i++) await checkin(i)
    for (let i = 0; i < 64; i++) assert.equal(await nameOf(i), `user${i}`, `the 64th check-in evicts nothing: ${i}`)
    await checkin(64)
    assert.equal(await nameOf(0), "", "the 65th check-in takes the oldest")
    assert.equal(await nameOf(1), "user1", "and only the oldest")
    assert.equal(await nameOf(64), "user64", "the newest is kept")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("the write-back cooldown map holds exactly 64 tokens: the 65th write evicts the first", async () => {
  // named keeps one cooldown per token written this process (the hourly
  // no-rewrite window); unbounded, a long-lived host grows one entry per
  // account ever written. The cap is enforced only in the write-back's own
  // set, so a map seeded to 64 plus one real write proves it: the first
  // seeded token goes, the rest stay, and nothing throws.
  const dir = tmpDir("msmoli-namedcap-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const seeded = Array.from({ length: 64 }, (_, i) => `ms-cap-0000-0000-0000-00000000${String(i).padStart(4, "0")}`)
  try {
    testables.named.clear()
    for (const t of seeded) testables.named.set(t, Date.now())
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async () => {} } } })
    const token = "ms-cap-0000-0000-0000-000000009999"
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "cap" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const r = await p.auth.checkin(async () => ({ type: "api", key: token }))
        assert.match(r.message, /登录已触达/, `the check-in writes the name: ${JSON.stringify(r)}`)
      },
    )
    assert.equal(testables.named.size, 64, "the cooldown map stays capped")
    assert.equal(testables.named.has(seeded[0]), false, "the oldest seeded cooldown is evicted")
    assert.equal(testables.named.has(seeded[1]), true, "and only the oldest")
    assert.equal(testables.named.has(token), true, "the new write's cooldown is kept")
  } finally {
    testables.named.clear()
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a usage read that meets a dead token marks the sign-in expired, at either step", async () => {
  // usage touches balance first, then the ledger; a 401 at either one means
  // the token is no good, and magpie only signs the account out if the hook
  // says so. The card's wording is the same at both steps and says the status
  // code, which is what troubleshooting.md's 401 row promises — the
  // ledger path used to answer a bare "HTTP 401" while the check-in said
  // the token was invalid or not from the CN site (HTTP 401), so the one
  // condition had two texts.
  for (const at of ["balance", "transactions"]) {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance":
          at === "balance"
            ? { status: 401, body: { message: "unauthorized" } }
            : { body: { success: true, data: { available_balance: 5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50":
          at === "transactions"
            ? { status: 401, body: { message: "unauthorized" } }
            : { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-bad" }))
        assert.ok(u.error, `${at}: a 401 is an error`)
        assert.equal(u.signIn, "expired", `${at}: a 401 must expire the sign-in`)
        assert.match(u.error, /401/, `${at}: the card names the status code: ${u.error}`)
        assert.match(u.error, /令牌失效/, `${at}: and says what it means: ${u.error}`)
      },
    )
  }
})

test("a declared oversize is refused before the body is read at all", async () => {
  // the precheck exists so a hostile or broken endpoint cannot make the host
  // buffer 300KB before the cap is noticed: the reader must never be pulled
  const real = globalThis.fetch
  let pulled = false
  globalThis.fetch = async () => ({
    status: 200,
    headers: { get: (n) => (n.toLowerCase() === "content-length" ? String(400 * 1024) : null) },
    body: {
      getReader() {
        pulled = true
        return {
          async read() {
            return { done: false, value: new Uint8Array(1024) }
          },
          async cancel() {},
          releaseLock() {},
        }
      },
    },
    text: async () => "x",
  })
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
    assert.match(u.error ?? "", /过大/)
  } finally {
    globalThis.fetch = real
  }
  assert.equal(pulled, false, "a declared oversize must be refused without reading it")
})

test("the name cache keeps the most recently seen, not the first seen", async () => {
  // it is an LRU so the account that just checked in is the one still named;
  // a plain FIFO would evict it right after its own check-in
  const tokens = Array.from({ length: 10 }, (_, i) => `ms-lru2-0000-0000-0000-0000000000${String(i).padStart(2, "0")}`)
  const feed = (i) => {
    globalThis.fetch = fakeFetch({
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: `u${i}` } } },
    })
  }
  const real = globalThis.fetch
  try {
    for (let i = 0; i < 7; i++) {
      feed(i)
      await auth.checkin(async () => ({ type: "api", key: tokens[i] }))
    }
    // touch the oldest again, then add four more to push it past the bound
    feed(0)
    await auth.checkin(async () => ({ type: "api", key: tokens[0] }))
    for (let i = 7; i < 10; i++) {
      feed(i)
      await auth.checkin(async () => ({ type: "api", key: tokens[i] }))
    }
    globalThis.fetch = fakeFetch({
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    })
    const touched = await auth.usage(async () => ({ type: "api", key: tokens[0] }))
    assert.equal(touched.user, "u0", "the account that checked in most recently after its last use is kept")
  } finally {
    globalThis.fetch = real
  }
})

test("a providers.json that cannot be read is not written over", async () => {
  // Three states, and the third is the one that matters here: a missing file
  // is a fresh install (write the name), an alias means the user named the
  // account (leave it), and a file that is there but unreadable is state we
  // cannot see — writing the nickname would re-key an alias we could not
  // read, dropping the user's name from the card with no sign of why.
  // "5", "true" and "[1,2,3]" are the other half of the same rule: they parse
  // as valid JSON and are still not a providers.json. A shape guard written
  // `raw === null || typeof raw !== "object" || Array.isArray(raw)` with its
  // middle arm joined by `&&` lets every one of them through, and the
  // nickname is written over state the user could not have meant to lose.
  for (const [i, broken] of ["{ not json", "", "null", "[1,2,3", "5", "true", "[1,2,3]"].entries()) {
    const dir = tmpDir("msmoli-badalias-")
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    writeFileSync(join(dir, "providers.json"), broken)
    const saved = process.env.MAGPIE_MSMOLI_CONFIG
    delete process.env.MAGPIE_MSMOLI_CONFIG
    try {
      const writes = []
      const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
      const token = `ms-badalias-0000-0000-0000-0000000000${String(i).padStart(2, "0")}`
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        },
        async () => {
          await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        },
      )
      assert.equal(writes.length, 0, `an unreadable providers.json (${JSON.stringify(broken)}) must not be written over`)
    } finally {
      if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
      else process.env.MAGPIE_MSMOLI_CONFIG = saved
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("a providers.json that is missing is a fresh install, and gets the name", async () => {
  // the other side of the same distinction: nothing to clobber
  const dir = tmpDir("msmoli-noalias-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const token = "ms-noalias-0000-0000-0000-000000000016"
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
      },
    )
    assert.equal(writes.length, 1, "a missing providers.json must not stop the write")
    assert.equal(writes[0].body.accountId, "Mison")
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("usage counts only today's rows, not yesterday's grants", async () => {
  // the ledger is a rolling history, so the day filter is what keeps the card
  // from reporting a grant that has already expired. Every other fixture gives
  // its rows gmt_created: today, which leaves the filter itself unpinned —
  // removing it changed nothing the suite could see.
  const yesterday = new Date(Date.parse(`${today}T00:00:00+08:00`) - 86400e3).toISOString().slice(0, 10)
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: {
          success: true,
          data: {
            records: [
              day({ gmt_created: yesterday, total_amount: 200 }),
              day({ gmt_created: yesterday, rule_key: "aliyun_bindlogin", total_amount: 50 }),
              spend(4, 2, yesterday),
            ],
          },
        },
      },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      // limit is what the day granted, amount what it spent: yesterday's 250
      // must show up in neither
      assert.equal(u.windows[0].limit, 0, "yesterday's grant is not today's")
      assert.equal(u.windows[0].amount, 0, "nor is yesterday counted as spend")
    },
  )
})

test("usage resets at the earliest grant that is still running", async () => {
  // the card's countdown has to end when the first of the day's grants
  // expires, not the last: a grant that runs out unnoticed is credits the
  // user believes they still have. The stamps are offsets from now, not fixed
  // clock times: a fixture pinned to "today 13:05" reads as already expired
  // whenever the suite runs in the afternoon, and the test then asserts a
  // different answer depending on the hour.
  //
  // `now` is read once, not by every at(): at() truncates to whole seconds,
  // so two calls with a second boundary in between produce stamps a second
  // apart, and the assertion compared the fixture's stamp with a later one.
  // That is a one-in-a-thousand flake per run — seen once in round 11 under a
  // mutation and logged as unreproduced. tools/ticking-clock.mjs makes it
  // deterministic: a clock that advances a second per read turns all three
  // countdown tests red on the old shape (npm run test:clock).
  const now = Date.now()
  const at = (ms) => new Date(now + 8 * 3600e3 + ms).toISOString().slice(0, 19).replace("T", " ")
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: {
          success: true,
          data: {
            records: [
              // the one that runs out first is listed first, so a "keep the
              // last one seen" reading of the ledger would answer tomorrow
              day({ rule_key: "aliyun_bindlogin", total_amount: 50, expire_at: at(2 * 3600e3) }),
              day({ rule_key: "daily_active", total_amount: 200, expire_at: at(20 * 3600e3) }),
            ],
          },
        },
      },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      const want = new Date(Date.parse(`${at(2 * 3600e3).replace(" ", "T")}+08:00`)).toISOString()
      assert.equal(u.windows[0].runsOutAt, want, `the soonest still-running grant: ${u.windows[0].runsOutAt}`)
    },
  )
})

test("the countdown follows a grant from yesterday that has not run out yet", async () => {
  // daily credits run 24 hours from when they land, so yesterday's grant is
  // still being spent today and can expire before today's own. Reading only
  // today's rows pointed the countdown past a batch that disappears sooner.
  // `now` read once for the reason above.
  const now = Date.now()
  const at = (ms) => new Date(now + 8 * 3600e3 + ms).toISOString().slice(0, 19).replace("T", " ")
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: {
          success: true,
          data: {
            records: [
              day({ total_amount: 200, expire_at: at(20 * 3600e3) }),
              day({ gmt_created: yesterday, rule_key: "daily_active", total_amount: 150, expire_at: at(3 * 3600e3) }),
            ],
          },
        },
      },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      const want = new Date(Date.parse(`${at(3 * 3600e3).replace(" ", "T")}+08:00`)).toISOString()
      assert.equal(u.windows[0].runsOutAt, want, `yesterday's grant expires first: ${u.windows[0].runsOutAt}`)
      // and it is not counted as today's grant
      assert.equal(u.windows[0].limit, 200, "yesterday's amount is not today's")
    },
  )
})

test("a grant that already expired is not the moment the credits run out", async () => {
  // a countdown that has already passed tells the user nothing; the next
  // expiry is the answer. `now` read once for the reason above.
  const now = Date.now()
  const at = (ms) => new Date(now + 8 * 3600e3 + ms).toISOString().slice(0, 19).replace("T", " ")
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: {
          success: true,
          data: {
            records: [
              day({ rule_key: "aliyun_bindlogin", total_amount: 50, expire_at: at(-3 * 3600e3) }),
              day({ rule_key: "daily_active", total_amount: 200, expire_at: at(20 * 3600e3) }),
            ],
          },
        },
      },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      const want = new Date(Date.parse(`${at(20 * 3600e3).replace(" ", "T")}+08:00`)).toISOString()
      assert.equal(u.windows[0].runsOutAt, want, `an expired grant is behind us, not ahead: ${u.windows[0].runsOutAt}`)
    },
  )
})

test("a check-in whose ledger read is refused by risk control says so", async () => {
  // the first read of the day is the ledger, and it can be refused before
  // login/info is ever reached. Reporting that as "not JSON" would send the
  // user to look at the wrong thing.
  await withFetch(
    { "/openapi/v1/magicubes/transactions?page=1&page_size=50": { status: 403, body: { success: false, code: "RiskControl" } } },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "failed")
      assert.match(r.message, /风控/, `should name risk control, got: ${r.message}`)
      assert.doesNotMatch(r.message, /不是 JSON/)
      assert.notEqual(r.signIn, "expired")
    },
  )
})

test("a usage read refused by risk control names it, without 'not JSON' in the message", async () => {
  // the earlier assertion accepted /403/, and the generic refusal for any
  // non-200 carries "HTTP 403" too — so the branch that says risk control
  // was never
  // actually exercised.
  for (const at of ["balance", "transactions"]) {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance":
          at === "balance"
            ? { status: 403, body: { success: false } }
            : { body: { success: true, data: { available_balance: 5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50":
          at === "transactions" ? { status: 403, body: { success: false } } : { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
        const said = at === "balance" ? u.error : ledgerFailure(u)
        assert.match(said, /风控/, `${at}: should name risk control, got: ${said}`)
        assert.doesNotMatch(said, /不是 JSON/, `${at}: a 403 is not a parse failure`)
        assert.notEqual(u.signIn, "expired", `${at}: a 403 is not a bad token`)
      },
    )
  }
})

test("a non-200 that answers JSON repeats what it said, not 'not JSON'", async () => {
  // The status gate said `res.status !== 200 || !parsed` in one line and its
  // message called the body "not JSON" for both. A 429 or a 500 from the
  // vendor, or from a proxy that explains itself in JSON, parses perfectly
  // well: reporting it as a parse failure throws away the server's own words
  // (too many requests, system busy) and sends the reader to look at the
  // network.
  // Splitting the two conditions is what this pins — the suite was fully
  // green with the gate widened to `>= 400`, because nothing sent a 2xx other
  // than 200 and no test ever put JSON in a non-200.
  const okBalance = { body: { success: true, data: { available_balance: 5 } } }
  const okLedger = { body: { success: true, data: { records: [] } } }
  for (const [at, want] of [
    ["balance", /余额查询失败：请求过于频繁/],
    ["transactions", /账单查询失败：请求过于频繁/],
  ]) {
    const u = await withFetch(
      {
        "/openapi/v1/magicubes/balance":
          at === "balance" ? { status: 429, body: { success: false, message: "请求过于频繁" } } : okBalance,
        "/openapi/v1/magicubes/transactions?page=1&page_size=50":
          at === "transactions" ? { status: 429, body: { success: false, message: "请求过于频繁" } } : okLedger,
      },
      async () => auth.usage(async () => ({ type: "api", key: "ms-test" })),
    )
    let said = u.error
    if (at === "balance") assert.ok(said, `${at}: a 429 is an error`)
    else said = ledgerFailure(u)
    assert.match(said, want, `${at}: the server's own words: ${said}`)
    assert.doesNotMatch(said, /不是 JSON/, `${at}: a body that parsed is not a parse failure`)
    assert.notEqual(u.signIn, "expired", `${at}: a rate limit is not a bad token`)
  }
  // and the same at the check-in's own ledger read, which has a copy of the line
  const r = await withFetch(
    { "/openapi/v1/magicubes/transactions?page=1&page_size=50": { status: 500, body: { success: false, message: "系统繁忙" } } },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
  )
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /账单查询失败：系统繁忙/, `check-in: the server's own words: ${r.message}`)
  assert.doesNotMatch(r.message, /不是 JSON/, "check-in: a body that parsed is not a parse failure")
})

test("a login/info that answers JSON on a non-200 says what it said", async () => {
  // same split at the check-in's login step, where a 429 with the vendor's
  // own words was reported as not-JSON and those words thrown away.
  const r = await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { status: 429, body: { success: false, message: "请求过于频繁" } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
  )
  assert.equal(r.outcome, "failed", "a 429 must not settle the day")
  assert.match(r.message, /登录接口失败：请求过于频繁/, `the server's own words: ${r.message}`)
  assert.doesNotMatch(r.message, /不是 JSON/, "a body that parsed is not a parse failure")
  assert.notEqual(r.signIn, "expired", "a rate limit is not a bad token")
})

test("a login/info on a 2xx that is not 200 does not settle the day", async () => {
  // The gate is `res.status !== 200`, not "no error": a 202 or a 206 is a
  // proxy or a half-finished answer, not the reply login/info gives. The
  // fixture carries a *well-formed* success envelope on the odd status, or
  // the check is masked — an empty body fails `okOf` on its own, so the day
  // would not settle whichever way the gate is written. With the gate widened
  // to `>= 400`, and with the status check dropped in favour of `!okOf`
  // alone, the suite stayed green: the well-formed 202 then walked on into
  // the inactive path and settled the day as an account perhaps outside the
  // active range — a
  // conclusion drawn from an answer the vendor never finished sending.
  for (const status of [202, 206]) {
    const r = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        "/api/v1/users/login/info": { status, body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      async () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    assert.equal(r.outcome, "failed", `a ${status} must not settle the day`)
    assert.notEqual(r.outcome, "inactive", `a ${status} is not "not in the campaign"`)
    assert.match(r.message, /登录接口/, `a ${status} names the step: ${r.message}`)
  }
})

test("a 2xx that is not 200 is a refusal on the usage reads too", async () => {
  // The same widened gate survived on all three usage reads: a 202 carrying a
  // perfectly well-formed success body was read as a real answer, and the
  // card showed a claim of 200 from a request the vendor never completed. A 202
  // means accepted-and-not-done; only 200 is the answer.
  const goodLedger = {
    body: {
      success: true,
      data: {
        records: [day({ rule_key: "daily_active", total_amount: 200, expire_at: "" })],
      },
    },
  }
  const goodBalance = { body: { success: true, data: { available_balance: 251.5 } } }
  for (const at of ["balance", "transactions"]) {
    const u = await withFetch(
      {
        "/openapi/v1/magicubes/balance": at === "balance" ? { status: 202, ...goodBalance } : goodBalance,
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": at === "transactions" ? { status: 202, ...goodLedger } : goodLedger,
      },
      async () => auth.usage(async () => ({ type: "api", key: "ms-test" })),
    )
    if (at === "balance") {
      assert.ok(u.error, `${at}: a 202 is not an answer`)
      assert.equal(u.windows, undefined, `${at}: no card from a balance we could not read`)
      assert.match(u.error, /HTTP 202/, `${at}: names the status: ${u.error}`)
      assert.doesNotMatch(u.error, /不是 JSON/, `${at}: a body that parsed is not a parse failure`)
    } else {
      // the balance was read; the ledger's 202 leaves the day's numbers unsaid
      const said = ledgerFailure(u)
      assert.match(said, /HTTP 202/, `${at}: names the status: ${said}`)
      assert.doesNotMatch(said, /不是 JSON/, `${at}: a body that parsed is not a parse failure`)
    }
  }
  // and the check-in's ledger read has its own copy of the gate
  const r = await withFetch(
    { "/openapi/v1/magicubes/transactions?page=1&page_size=50": { status: 202, ...goodLedger } },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
  )
  assert.equal(r.outcome, "failed", "a 202 must not settle the day")
  assert.match(r.message, /HTTP 202/, `check-in names the status: ${r.message}`)
})

test("an envelope that says Code 200 is an answer, not a failure", async () => {
  // login/info answers {Code: 200, Data} with no success flag at all; the
  // ledger and balance always carry `success`, so that branch of okOf is only
  // reached if this test reaches it.
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { Code: 200, Data: { available_balance: 7 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { Code: 200, Data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.error, undefined, `Code 200 should read as success: ${u.error}`)
      assert.match(u.windows[0].display, /余额 7/)
    },
  )
  // and a Code that is not 200 is still a refusal
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { Code: 500, Message: "boom" } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { Code: 200, Data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.match(u.error, /boom/)
    },
  )
})

test("a grant title that would be cut mid-pair keeps its whole characters", async () => {
  // text() counts code points so a truncation cannot leave half an emoji
  // behind; the earlier fixtures all had short titles, so the cut never ran.
  // The title is cut at 40, so 39 letters plus two emoji has to give back one.
  const title = `${"a".repeat(39)}😀😀`
  // the first ledger read is the "before" one and has to be empty, or the
  // check-in reads as already done and never reports the grant's title
  let reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname + new URL(url).search
    if (path === "/api/v1/users/login/info") return reply({ body: { Code: 200, Data: { NickName: "alice" } } })
    reads += 1
    return reply({ body: { success: true, data: { records: reads === 1 ? [] : [day({ title })] } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "claimed")
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(r.message), `a lone surrogate survived: ${JSON.stringify(r.message)}`)
    assert.ok(r.message.includes("😀"), "the emoji that fit are whole")
  } finally {
    globalThis.fetch = real
  }
})

test("a server string that would fill the card is cut, not passed through", async () => {
  // text() caps every string that reaches the card, magpie's log and
  // plugin-checkin.json. The cap itself was never asserted: the emoji test
  // above depends on the cut at 40 but still passes with truncation removed
  // entirely, so nothing noticed a few hundred characters of a server's
  // title landing whole in the line the host stores.
  const title = "长".repeat(500)
  let reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname + new URL(url).search
    if (path === "/api/v1/users/login/info") return reply({ body: { Code: 200, Data: { NickName: "alice" } } })
    reads += 1
    return reply({ body: { success: true, data: { records: reads === 1 ? [] : [day({ title })] } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "claimed")
    const points = Array.from(r.message).length
    assert.ok(points < 100, `the title reached the card whole: ${points} code points`)
  } finally {
    globalThis.fetch = real
  }
})

test("a second check-in in the same process does not write the name again", async () => {
  // `named` is the once-per-token guard. The earlier test's second ask carried
  // accountId the host had already saved, so the "already named" condition
  // short-circuited first and the guard itself was never reached.
  const dir = tmpDir("msmoli-once-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const token = "ms-nametest-0000-0000-0000-000000000011"
    let reads = 0
    let pasted = false
    const real = globalThis.fetch
    globalThis.fetch = async (url) => {
      const path = new URL(url).pathname
      if (path === "/api/v1/users/login/info") return reply({ body: { Code: 200, Data: { NickName: "Mison" } } })
      reads += 1
      return reply({ body: { success: true, data: { records: [] } } })
    }
    try {
      // both asks hand over a bare api sign-in, as a host that has not saved
      // the name yet would: only `named` can stop the second write
      await withClient.auth.checkin(async () => ({ type: "api", key: token }))
      await withClient.auth.checkin(async () => ({ type: "api", key: token }))
      assert.equal(writes.length, 1, "the name is written once, not once per ask")
      assert.equal(writes[0].body.accountId, "Mison")
      void reads
    } finally {
      globalThis.fetch = real
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a check-in whose sign-in hand-over rejects with a non-Error says nothing odd", async () => {
  // the host can reject with a bare object. whyOf is what keeps that from
  // reaching the card as "[object Object]" — only the usage path was pinned.
  // A message that is not a string at all is the same bug one step over:
  // `typeof e?.message === "string" || e.message` returns an object message
  // unchanged, and String() then prints it as exactly that.
  for (const thrown of [{ code: 42 }, "gone", { message: {} }, { message: 42 }]) {
    const r = await auth.checkin(async () => {
      throw thrown
    })
    assert.equal(r.outcome, "failed")
    assert.doesNotMatch(r.message, /object Object/, `a non-Error leaked through: ${r.message}`)
    assert.match(r.message, /签到失败|gone/, `should give a usable message, got: ${r.message}`)
  }
})

test("a host error that carries the token is masked on the two getAuth exits too", async () => {
  // These two exits run before the key is in hand — getAuth itself failed —
  // so there is no token to split on, and they used to pass the host's text
  // through unmasked. magpie's own wording for a missing key names it
  // ("no key <key> for provider"), so the text can carry one.
  const token = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const dir = tmpDir("msmoli-getauth-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const real = globalThis.fetch
  let asked = 0
  globalThis.fetch = async () => {
    asked += 1
    throw new Error("should not have been asked")
  }
  try {
    const p = await MsmoliPlugin({ directory: dir, client: {} })
    const fail = async () => {
      throw new Error(`no key ${token} for provider`)
    }
    const u = await p.auth.usage(fail)
    const c = await p.auth.checkin(fail)
    for (const [what, said] of [["usage", u.error], ["checkin", c.message]]) {
      assert.ok(said, `${what}: there should be a message`)
      assert.ok(!said.includes(token), `${what}: the token reached the card: ${JSON.stringify(said)}`)
      assert.match(said, /ms-a…5555/, `${what}: it should be shown masked: ${JSON.stringify(said)}`)
    }
    assert.equal(asked, 0, "a failed getAuth must not send a request")
  } finally {
    globalThis.fetch = real
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the card doors mask a token-shaped run whatever its first character and length", async () => {
  // hostText's tokenShaped has to accept a digit right after "ms-": every real
  // ModelScope token is ms-<hex>, so a third of them open with 2-9. Narrowed
  // to [A-Za-z0-10] the run stops matching and the whole key is printed by the
  // two exits that have no token to split on. The 10 is the shortest tail the
  // pattern takes; 11 lets a 14-character key through, which maskToken would
  // still have shown by its ends. sync.mjs's show() has the same test; this
  // side had none.
  const dir = tmpDir("msmoli-hostsahpe-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  try {
    const p = await MsmoliPlugin({ directory: dir, client: {} })
    for (const tok of ["ms-5abc1234-dead-beef-0000-123456789abc", "ms-a1234567890"]) {
      const fail = async () => {
        throw new Error(`no key ${tok} for provider`)
      }
      const u = await p.auth.usage(fail)
      const c = await p.auth.checkin(fail)
      for (const [what, said] of [["usage", u.error], ["checkin", c.message]]) {
        assert.ok(!said.includes(tok), `${what}: the token reached the card whole: ${JSON.stringify(said)}`)
        assert.match(said, /…/, `${what}: it should be shown masked: ${JSON.stringify(said)}`)
      }
    }
    // the other side of the boundary: ms- plus one plus ten is the pattern's
    // minimum, so a 13-character run is below it and is not a token. Pinned so
    // the boundary cannot drift: one character wider and a real token of that
    // length would be printed whole.
    const short = "ms-abcdefghij" // 13 characters
    const u13 = await p.auth.usage(async () => {
      throw new Error(`no key ${short} for provider`)
    })
    assert.ok(u13.error.includes(short), `a 13-character run is below the pattern and is shown whole: ${JSON.stringify(u13.error)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an error from the host reaches the card scrubbed, like the log's does", async () => {
  // magpie's own CLI scrubs tokens out of "no key ms-… for provider", so the
  // host demonstrably does put them in error text. The four card exits used to
  // pass that text through untouched — only the nickname log did not.
  const token = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const dir = tmpDir("msmoli-card-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const real = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error(`invalid header value: ${token}\r\n\u001b[2J‮tail`)
  }
  try {
    const u = await hooks.auth.usage(async () => ({ type: "api", key: token }))
    const c = await hooks.auth.checkin(async () => ({ type: "api", key: token }))
    for (const [what, said] of [["usage", u.error], ["checkin", c.message]]) {
      assert.ok(said, `${what}: there should be a message`)
      assert.ok(!said.includes(token), `${what}: the token reached the card: ${JSON.stringify(said)}`)
      const bad = Array.from(said).filter((ch) => {
        const c = ch.codePointAt(0)
        return c < 9 || (c > 10 && c < 32) || c === 127 || c === 0x2028 || c === 0x2029 || (c >= 0x202a && c <= 0x202e)
      })
      assert.deepEqual(bad, [], `${what}: control characters survived: ${JSON.stringify(said)}`)
    }
  } finally {
    globalThis.fetch = real
  }
})

test("a host log that throws synchronously does not reject the usage hook", async () => {
  // usage promises an {error}, never a rejection — and the nickname write-back
  // sits on its path. `?.catch?.()` only catches a rejected promise, not a
  // throw made while the call itself is being made.
  const dir = tmpDir("msmoli-logthrow-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const token = "ms-nametest-0000-0000-0000-000000000012"
  const real = globalThis.fetch
  globalThis.fetch = async (url) => ({
    status: 200,
    headers: { get: () => null },
    body: null,
    text: async () => {
      const at = String(url)
      if (at.includes("login/info")) return JSON.stringify({ Code: 200, Data: { NickName: "Mison" } })
      if (at.includes("balance")) return JSON.stringify({ success: true, data: { available_balance: 5 } })
      return JSON.stringify({ success: true, data: { records: [] } })
    },
  })
  try {
    const client = {
      auth: { set: async () => { throw new Error("write refused") } },
      app: { log: () => { throw new Error("log threw") } },
    }
    const hooks = await MsmoliPlugin({ directory: dir, client })
    // the check-in puts the name in the process cache; usage then writes it back
    await hooks.auth.checkin(async () => ({ type: "api", key: token }))
    const u = await hooks.auth.usage(async () => ({ type: "api", key: token }))
    assert.equal(u.error, undefined, `usage should have read fine, got: ${u.error}`)
    assert.ok(u.windows?.[0], "the card is still filled in")
  } finally {
    globalThis.fetch = real
  }
})

test("a host log whose promise rejects leaves no unhandled rejection behind", async () => {
  // The write-back's log is best-effort: a host's log returning a promise that
  // rejects must be swallowed, or Node prints an unhandled rejection and — on
  // a host that treats one as fatal — the whole check-in dies after its work
  // is done. `typeof r.catch === "function"` flipped to !== attaches nothing
  // and does exactly that; no other test observes the difference, because the
  // card and the state are unchanged either way.
  const dir = tmpDir("msmoli-logreject-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const token = "ms-nametest-0000-0000-0000-000000000077"
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(e)
  process.on("unhandledRejection", onUnhandled)
  const real = globalThis.fetch
  globalThis.fetch = async (url) => ({
    status: 200,
    headers: { get: () => null },
    body: null,
    text: async () =>
      String(url).includes("login/info")
        ? JSON.stringify({ Code: 200, Data: { NickName: "Mison" } })
        : JSON.stringify({ success: true, data: { records: [] } }),
  })
  try {
    const hooks = await MsmoliPlugin({
      directory: dir,
      client: {
        auth: { set: async () => { throw new Error("write refused") } },
        app: { log: () => Promise.reject(new Error("log channel down")) },
      },
    })
    await hooks.auth.checkin(async () => ({ type: "api", key: token }))
    // the rejection settles a few microtasks after the hook returns
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(unhandled.map((e) => e?.message), [], "a best-effort log must not reject unhandled")
  } finally {
    process.off("unhandledRejection", onUnhandled)
    globalThis.fetch = real
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the write-back log masks the token before truncating, not after", async () => {
  // The other order cuts a token in half; half a token is not a token to
  // split() on, so the front of it reaches the log. Padding puts the token
  // across the 200-code-point cut.
  const dir = tmpDir("msmoli-cut-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const token = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const logged = []
  const real = globalThis.fetch
  globalThis.fetch = async (url) => ({
    status: 200,
    headers: { get: () => null },
    body: null,
    text: async () =>
      String(url).includes("login/info")
        ? JSON.stringify({ Code: 200, Data: { NickName: "Mison" } })
        : JSON.stringify({ success: true, data: { records: [] } }),
  })
  try {
    const hooks = await MsmoliPlugin({
      directory: dir,
      client: {
        auth: { set: async () => { throw new Error(`${"x".repeat(190)}${token} trailing`) } },
        app: { log: async (o) => logged.push(o.body.message) },
      },
    })
    await hooks.auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(logged.length, 1, "the failure is logged")
    assert.ok(!logged[0].includes(token.slice(0, 8)), `the front of the token survived: ${JSON.stringify(logged[0].slice(180))}`)
    assert.ok(logged[0].includes("ms-a…5555"), "the masked token is what got logged")
  } finally {
    globalThis.fetch = real
  }
})

test("a config file with a BOM is read, not quietly replaced by the default window", async () => {
  // Notepad and PowerShell's Out-File write a BOM. JSON.parse rejects it, and
  // a user who wrote checkinWindow: false would get the default window back
  // with nothing said. The file has to be the one the plugin reads: the env
  // variable wins over the directory, so it is cleared for this test.
  const dir = tmpDir("msmoli-bom-")
  writeFileSync(join(dir, "msmoli.json"), "\uFEFF" + JSON.stringify({ checkinWindow: false }))
  await withDirectory(dir, async () => {
    const hooks = await MsmoliPlugin({ directory: dir })
    const realNow = Date.now
    Date.now = () => Date.parse("2026-10-25T00:30:00+08:00") // before any window
    const real = globalThis.fetch
    let asked = 0
    globalThis.fetch = async () => {
      asked += 1
      return { status: 200, headers: { get: () => null }, body: null, text: async () => JSON.stringify({ success: true, data: { records: [] } }) }
    }
    try {
      const r = await hooks.auth.checkin(async () => ({ type: "api", key: "ms-bomtest" }))
      assert.doesNotMatch(r.message, /后自动领取/, `the window was applied despite checkinWindow: false: ${r.message}`)
      assert.ok(asked > 0, "with the window off, the check-in goes ahead")
    } finally {
      globalThis.fetch = real
      Date.now = realNow
    }
  })
})

test("a time that is not a time is refused instead of rolled over", async () => {
  // Date.UTC normalizes: month 13 is January next year, "99:99:99" rolls two
  // days on. The card would count down to a moment that reads fine and is not
  // when the grant expires.
  //
  // Each part is tried on its own. The single composite fixture this test
  // used to carry ("2026-13-45 99:99:99") is refused by the month check
  // whatever happens to the rest, so deleting the minute and second limits
  // kept the suite green — and those two are the only parts the round-trip
  // check below cannot see: 09:99:99 rolls to 10:41 on the *same* Beijing
  // calendar day, so the date that comes back matches. Month, day and hour
  // all roll the date and are caught twice over; minute and second are the
  // load-bearing half of that line.
  //
  // The stamps sit a year out, as in the February test: rolled onto a moment
  // in the past, the "still running" filter would drop them and the test
  // would pass even if cnTime accepted the date.
  const nextYear = new Date(Date.now() + 8 * 3600e3 + 365 * 86400e3).getUTCFullYear()
  for (const [stamp, why] of [
    [`${nextYear}-13-05 09:13:40`, "month 13"],
    [`${nextYear}-10-45 09:13:40`, "day 45"],
    [`${nextYear}-10-05 25:13:40`, "hour 25"],
    [`${nextYear}-10-05 09:99:40`, "minute 99"],
    [`${nextYear}-10-05 09:13:99`, "second 99"],
    // the boundary itself, not one past it: 60 is the first value the limit
    // refuses, and `> 59` widened to `> 60` leaves 99 refused and 60 accepted.
    // A minute of 60 rolls into the next hour on the same day, so the
    // round-trip check below cannot see it either.
    [`${nextYear}-10-05 09:60:40`, "minute 60"],
    [`${nextYear}-10-05 09:13:60`, "second 60"],
  ]) {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
          body: { success: true, data: { records: [day({ expire_at: stamp })] } },
        },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
        assert.equal(u.windows[0].runsOutAt, "", `${why} is no time at all: ${JSON.stringify(u.windows[0])}`)
      },
    )
  }
  // and the control: the same stamp with every part in range is a time, so
  // the loop above is not passing because the fixture stopped reaching cnTime
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day({ expire_at: `${nextYear}-10-05 09:13:40` })] } },
      },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.windows[0].runsOutAt, `${nextYear}-10-05T01:13:40.000Z`, "the control stamp is a time")
    },
  )
  // a late-evening stamp, for the round-trip check's own +8: taken with 9
  // hours the check asks for 00:30 of the next day, and a real 23:30 expiry —
  // the shape the ledger writes every day — would come back as "not a time"
  // and drop off the countdown.
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day({ expire_at: `${nextYear}-10-05 23:30:00` })] } },
      },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.windows[0].runsOutAt, `${nextYear}-10-05T15:30:00.000Z`, "a 23:30 expiry is a time")
    },
  )
  // the year is four digits, not "three or more": a stamp whose year lost a
  // digit still round-trips through Date.UTC and reads as a real moment, and
  // the countdown would point at it.
  for (const stamp of ["999-10-05 09:13:40", `${nextYear}1-10-05 09:13:40`]) {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
          body: { success: true, data: { records: [day({ expire_at: stamp })] } },
        },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
        assert.equal(u.windows[0].runsOutAt, "", `a ${stamp.split("-")[0].length}-digit year is no time: ${JSON.stringify(u.windows[0])}`)
      },
    )
  }
})

test("a time at the edge of every range is still a time", async () => {
  // The rejection test above tries values one past each limit; the limits
  // themselves have to pass. Tighten any of them by one — `+mo > 12` to
  // `> 11`, `+d < 1` to `< 2`, `> 59` to `> 58` — and not one rejection
  // breaks, so the suite stayed green while a real New Year's Eve expiry
  // (month 12, 23:59:59) or the first of a month read back as "no time" and
  // fell off the countdown. Each stamp sits a year out so the "still
  // running" filter keeps it.
  const nextYear = new Date(Date.now() + 8 * 3600e3 + 365 * 86400e3).getUTCFullYear()
  for (const [stamp, want, why] of [
    // month 12, hour 23, minute 59, second 59 in one stamp
    [`${nextYear}-12-31 23:59:59`, `${nextYear}-12-31T15:59:59.000Z`, "month 12, 23:59:59"],
    // month 1 and day 1, at the day's first second: the -8h shift lands on
    // the previous UTC date, which is the day the round-trip check compares
    [`${nextYear}-01-01 00:00:00`, `${nextYear - 1}-12-31T16:00:00.000Z`, "month 1, day 1, midnight"],
    // Beijing midnight mid-month: exactly 8 hours back is the previous UTC
    // day, so the round-trip check's own +8h has to be 8h to the second —
    // at 8h less 8s it asks for 23:59:52 of the day before and refuses a
    // stamp that is a perfectly real moment
    [`${nextYear}-10-05 00:00:00`, `${nextYear}-10-04T16:00:00.000Z`, "midnight mid-month"],
  ]) {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
          body: { success: true, data: { records: [day({ expire_at: stamp })] } },
        },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
        assert.equal(u.windows[0].runsOutAt, want, `${why} is a time: ${JSON.stringify(u.windows[0])}`)
      },
    )
  }
})

test("a ledger with no data at all is a failure, not an empty day", async () => {
  // `inactive` ends the day. A body whose data went missing (a proxy rewrite,
  // a renamed field) is one we did not understand, and has to be retried.
  await withFetch(
    { "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true } } },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "failed", `a shapeless body must not settle the day: ${r.outcome}`)
      assert.match(r.message, /账单格式/)
    },
  )
})

test("a Data that is null is a body we do not understand, not an internal error", async () => {
  // `body.data ?? body.Data` hands a capitalised Data through when the
  // lowercase one is absent, so a Data that is null reaches the guard as
  // null — and typeof null is "object", the one value the type check alone
  // cannot catch. Left to fall through, `data.records` throws a TypeError
  // whose text ("Cannot read properties of null") is what the card would
  // show: the user is told about a JavaScript fault instead of an answer
  // the plugin could not read. Both readers of `data` get the same shape.
  const fine = { body: { success: true, data: { available_balance: 5 } } }
  const fineTx = { body: { success: true, data: { records: [] } } }
  const nullData = { body: { success: true, Data: null } }
  await withFetch(
    { "/openapi/v1/magicubes/balance": fine, "/openapi/v1/magicubes/transactions?page=1&page_size=50": nullData },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "failed", `a null ledger must not settle the day: ${r.outcome}`)
      assert.match(r.message, /账单格式/, `the card should say what we could not read: ${r.message}`)
      assert.doesNotMatch(r.message, /Cannot read propert/, "an internal error must not reach the card")
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      const said = ledgerFailure(u)
      assert.match(said, /账单格式/, `usage reads the same ledger: ${said}`)
      assert.doesNotMatch(said, /Cannot read propert/, "an internal error must not reach the card")
    },
  )
  await withFetch(
    { "/openapi/v1/magicubes/balance": nullData, "/openapi/v1/magicubes/transactions?page=1&page_size=50": fineTx },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.match(u.error, /没有 data/, `the balance's own guard answers too: ${u.error}`)
      assert.doesNotMatch(u.error, /Cannot read propert/, "an internal error must not reach the card")
    },
  )
})

test("the window reads the other separators an IME or an editor substitutes", () => {
  const at = (v) => {
    const w = windowOf({ checkinWindow: v })
    return w && `${String(w.start / 60 | 0).padStart(2, "0")}:${String(w.start % 60).padStart(2, "0")}`
  }
  for (const sep of ["-", "–", "—", "−", "~", "～", "〜", "至", "到"]) {
    assert.equal(at(`09:15${sep}11:45`), "09:15", `separator ${JSON.stringify(sep)} was not read`)
  }
})

test("a failed read after the touch does not turn a claimed day into failed", async () => {
  // The touch ran (the name was unknown) and the ledger read after it failed.
  // The day's claim had already landed: answering `failed` there makes the
  // host ask again every half hour for a claim that is done. The baseline
  // already proves the day, so the answer is `done` with the baseline's number.
  const token = "ms-afterfail-0000-000-000000000051"
  const real = globalThis.fetch
  let reads = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    const reply = (body) => new Response(JSON.stringify(body), { status: 200 })
    if (u.pathname.endsWith("/login/info")) return reply({ Code: 200, Success: true, Data: { NickName: "alice" } })
    reads += 1
    if (reads === 1) return reply({ success: true, data: { records: [day()], total: 1 } })
    return new Response("bad gateway", { status: 502 })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(r.outcome, "done", `the claim already landed: ${JSON.stringify(r)}`)
    assert.equal(r.credit, 200, `the baseline's number: ${JSON.stringify(r)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a grant that landed between the baseline and the touch is not left off the card", async () => {
  // The day was already in the ledger when the baseline was read, so the
  // answer is `done` — but the name was not known yet, so this ask also
  // touched login/info, and the touch is when a grant can land. Reporting the
  // pre-touch total then hides whatever that touch granted: measured on the
  // old code, a baseline of 50 with a post-touch ledger of 250 answered
  // "今日已领取 50" and the host, seeing `done`, did not ask again that day.
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  let reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    const reply = (body) => new Response(JSON.stringify(body), { status: 200 })
    if (u.pathname.endsWith("/login/info")) return reply({ Code: 200, Success: true, Data: { NickName: "alice" } })
    reads += 1
    const rows =
      reads === 1
        ? [{ gmt_created: today, type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 50, count: 1 }]
        : [
            { gmt_created: today, type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 250, count: 1 },
            { gmt_created: today, type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50, count: 1 },
          ]
    return reply({ success: true, data: { records: rows, total: rows.length } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-touch-growth-000-000-000000000049" }))
    assert.equal(r.outcome, "claimed", `the touch's grant is this run's: ${JSON.stringify(r)}`)
    assert.equal(r.credit, 250, `the growth, not the pre-touch total: ${r.message}`)
  } finally {
    globalThis.fetch = real
  }
})

test("an ask that touched nothing does not read the ledger twice", async () => {
  // The post-touch read is for the ask that touched; once the name is known,
  // a claimed day answers from the baseline alone — reading again would be a
  // request spent on an answer the previous ask already gave.
  const token = "ms-notouch-0000-0000-0000-000000000050"
  const real = globalThis.fetch
  let ledgerReads = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    ledgerReads += 1
    return reply({ body: { success: true, data: { records: [day()], total: 1 } } })
  }
  try {
    // the first ask learns the name and touches
    const first = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(first.outcome, "done")
    const before = ledgerReads
    // the second ask has the name: no touch, and no second read
    const again = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(again.outcome, "done")
    assert.equal(ledgerReads - before, 1, `an untouching ask reads the ledger once: ${ledgerReads - before}`)
  } finally {
    globalThis.fetch = real
  }
})

test("done reports the day's grant from before the trigger, not from a page that changed", async () => {
  // the account was already in today: the credit is what the ledger said
  // before login/info was touched. Reading it again after the trigger lets a
  // page that changed between the two reads answer a claim of 0 credits for
  // today.
  let reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname
    if (path === "/api/v1/users/login/info") return reply({ body: { Code: 200, Data: { NickName: "alice" } } })
    reads += 1
    // the first (pre-trigger) read has the grant; every later one is empty
    return reply({
      body: {
        success: true,
        data: { records: reads === 1 ? [day(), day({ rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 })] : [] },
      },
    })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "done")
    assert.equal(r.credit, 250, `the day's own grant, not a later empty page: ${r.message}`)
    // the day's rows are named on the card, joined by " + ". The separator is
    // the only thing between two titles, so a wrong one runs them together
    // into a name the user never had a grant for.
    assert.match(
      r.message,
      /今日已领取 250 魔粒（注册并登录 \+ 绑定阿里云账号）/,
      `both rows must be named, joined by " + ": ${r.message}`,
    )
  } finally {
    globalThis.fetch = real
  }
})

test("a row stamped with a time is still today's row", async () => {
  // The column answers "2026-10-26" today, but the same API writes other
  // fields of the same row as "2026-10-26 09:13:40". An exact-string compare
  // would turn every row into "not today": the ledger reads as empty, the
  // check-in answers `inactive`, and `inactive` settles the day with "the
  // account may not be in the campaign" — a false answer that is never asked
  // again that day.
  for (const stamp of [`${today} 09:13:40`, `${today}T09:13:40`, `${today} 00:00:00`]) {
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Data: { NickName: "alice" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
          body: { success: true, data: { records: [day({ gmt_created: stamp })] } },
        },
      },
      async () => {
        const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
        assert.equal(r.outcome, "done", `${stamp} is today's row: ${r.message}`)
        assert.equal(r.credit, 200)
      },
    )
  }
  // and a row from another day is still another day's
  await withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Data: { NickName: "alice" } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day({ gmt_created: `${yesterday} 23:59:59` })] } },
      },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "inactive", `yesterday's row is not today's: ${r.message}`)
    },
  )
})

test("a stamp that merely mentions the date is not today's row", async () => {
  // onDay reads the date *part* of the stamp: the spellings ModelScope writes
  // both begin with the day, and a stamp carrying the date somewhere else is
  // a shape we do not understand. Read as `includes(day)`, a row whose text
  // happens to mention today would be summed into today's numbers — a grant
  // the ledger never recorded that day, on the card next to a balance that
  // did not move. (Measured by mutation: `s.includes(day)` survived the whole
  // suite before this test.)
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day({ gmt_created: `更新于 ${today}` })] } },
      },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.windows[0].limit, 0, `a stamp not starting with the day is not today's: ${u.windows[0].display}`)
    },
  )
})

test("a day whose grants were reversed does not claim a negative credit", async () => {
  // An EARN row can be a reversal (a correcting entry), and a day netting
  // below zero is a
  // real state. magpie clamps `credit` itself (host.js's num: Math.max(0, v))
  // but passes `message` through verbatim (checkin.go renders it under the
  // card's row), so the card read that -50 credits were claimed today: a
  // claim of a negative
  // amount is not a thing. The rows are still named; the amount stops at zero.
  await withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Data: { NickName: "alice" } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: {
          success: true,
          data: {
            records: [
              day({ rule_key: "daily_active", title: "注册并登录", total_amount: 200 }),
              day({ rule_key: "daily_active", title: "冲正", total_amount: -250 }),
            ],
          },
        },
      },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "done")
      assert.doesNotMatch(r.message, /-\d/, `the card must not say 今日已领取 -50: ${r.message}`)
      assert.match(r.message, /冲正/, `the reversal is still named: ${r.message}`)
      assert.equal(r.credit, 0, `a negative claim is not a claim: ${r.message}`)
    },
  )
})

test("a day that nets to a positive grant still reports it", async () => {
  // the clamp must not swallow a partial reversal: 200 + (-50) is 150
  await withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Data: { NickName: "alice" } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: {
          success: true,
          data: {
            records: [
              day({ rule_key: "daily_active", title: "注册并登录", total_amount: 200 }),
              day({ rule_key: "daily_active", title: "冲正", total_amount: -50 }),
            ],
          },
        },
      },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "done")
      assert.equal(r.credit, 150, `the day's net grant: ${r.message}`)
    },
  )
})

test("a spent day with no grant today shows a bar that matches the numbers", async () => {
  // before the day's grant, spending comes out of what is left. used=0 next to
  // a line saying used 348.5 today against 0 claimed says the bar did not
  // move while the text says it did.
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 100 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [spend(348.5, 1)] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      const w = u.windows[0]
      assert.equal(w.limit, 0)
      assert.equal(w.amount, 348.5)
      assert.ok(w.used > 0 && w.used < 100, `the bar should be part-way, got ${w.used}`)
      // 348.5 of the 448.5 it had
      assert.equal(w.used, Math.round((348.5 / 448.5) * 10000) / 100)
    },
  )
})

test("a summed credit has no floating-point tail", async () => {
  // 0.1 + 0.2 is 0.30000000000000004, and it goes straight into the card
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day({ total_amount: 0.1 }), day({ rule_key: "aliyun_bindlogin", total_amount: 0.2 })] } },
      },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.windows[0].limit, 0.3, `a tail survived: ${u.windows[0].display}`)
      assert.ok(!/0\.30000000000000004/.test(u.windows[0].display), u.windows[0].display)
    },
  )
})

test("a key that is there but cannot be sent is not reported as a missing sign-in", async () => {
  // the key is present, just unusable (a newline from a paste). A message
  // about missing login information
  // sends the user to sign in again, which is not what is wrong.
  const withBadKey = async () => ({ type: "api", key: "ms-aaaa1111\nbbbb-2222" })
  const r = await auth.checkin(withBadKey)
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /无法识别/, `should name the key, got: ${r.message}`)
  assert.doesNotMatch(r.message, /没有登录信息/)
  const u = await auth.usage(withBadKey)
  assert.match(u.error, /无法识别/, `usage should name it too, got: ${u.error}`)
  // and an empty sign-in still says to sign in
  const none = await auth.checkin(async () => ({}))
  assert.match(none.message, /没有登录信息/)
})

test("the one unusable-key test covers a space, not just a newline", async () => {
  // The rule is "visible ASCII and nothing else" (0x21-0x7e). A newline is
  // below the range, but so is the space — and a key with a space in it is
  // what a paste from a wrapped terminal actually produces. Widened to
  // [\x20-\x7e] the guard passes it through, the Cookie header carries it,
  // and fetch answers with its own English about an invalid header value.
  const withSpace = async () => ({ type: "api", key: "ms-aaaa1111 bbbb-2222" })
  const r = await auth.checkin(withSpace)
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /无法识别/, `a space is not sendable either: ${r.message}`)
  const u = await auth.usage(withSpace)
  assert.match(u.error, /无法识别/, `usage should name it too: ${u.error}`)
})

test("a key pasted with whitespace around it is the same key", async () => {
  // The other side of the same rule: a token copied by hand or out of a
  // wrapped terminal often arrives with a newline or spaces around it. The
  // plugin trims before testing and before sending (rawKey), and so does the
  // sync tool (presetCandidates), so the two halves agree about the same
  // credential. Without the trim the key fails the visible-ASCII test and the
  // user is told their key is unusable — for a key that works everywhere else.
  const padded = " \tms-test-0000000000\n"
  const seen = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    seen.push(init?.headers?.Cookie ?? "")
    return reply({ body: { success: true, data: { records: [] } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: padded }))
    assert.notEqual(r.outcome, "failed", `a padded key is a usable key: ${r.message}`)
    assert.ok(seen.length > 0, "the request must have gone out")
    for (const cookie of seen) {
      assert.equal(cookie, "m_session_id=ms-test-0000000000", `the Cookie carries the trimmed key: ${cookie}`)
    }
  } finally {
    globalThis.fetch = real
  }
})

test("every request is made as the browser checkin.md says it is", async () => {
  // checkin.md: "a browser UA and a Referer are enough". The plugin's sign-in is
  // the site's own web session, and the endpoints were measured answering
  // exactly this shape; a bare fetch UA is the one thing known to get a
  // different answer. Nothing asserted either header — dropping one, or
  // writing "Mozilla/6.0" (a prefix no browser has ever sent), was invisible
  // to the suite.
  const seen = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    seen.push(init?.headers ?? {})
    return reply({ body: { success: true, data: { records: [] } } })
  }
  try {
    await auth.checkin(async () => ({ type: "api", key: "ms-test-0000000000" }))
    assert.ok(seen.length > 0, "a request must have gone out")
    for (const headers of seen) {
      assert.match(headers["User-Agent"] ?? "", /^Mozilla\/5\.0 .*Chrome\//, `not a browser UA: ${JSON.stringify(headers["User-Agent"])}`)
      assert.match(headers["User-Agent"] ?? "", /Safari\/537\.36$/, `a Chrome UA ends the way Chrome's does: ${JSON.stringify(headers["User-Agent"])}`)
      // and the whole string, not just its ends: the middle is a browser's
      // own tokens (AppleWebKit/537.36, KHTML, like Gecko), and a typo there
      // is a UA no browser has ever sent while the shape assertions above
      // still pass
      assert.equal(
        headers["User-Agent"],
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
        "the UA is one browser's, whole",
      )
      assert.equal(headers.Referer, "https://modelscope.cn/", "the Referer is the site root")
      assert.equal(headers.Accept, "application/json")
    }
  } finally {
    globalThis.fetch = real
  }
})

test("a network failure says what happened instead of the bare English", async () => {
  const real = globalThis.fetch
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed")
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "failed")
    assert.doesNotMatch(r.message, /^fetch failed$/, `the raw English reached the card: ${r.message}`)
    assert.match(r.message, /网络|代理|重定向/, `should say what it may be, got: ${r.message}`)
  } finally {
    globalThis.fetch = real
  }
  // the name is not the only way a runtime says it: an Error that is not a
  // TypeError but says "fetch failed" is the same failure, and the message
  // test is what catches it.
  globalThis.fetch = async () => {
    throw new Error("fetch failed")
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "failed")
    assert.doesNotMatch(r.message, /^fetch failed$/, `a plain Error with the same words reached the card: ${r.message}`)
    assert.match(r.message, /网络|代理|重定向/, `should say what it may be, got: ${r.message}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a TypeError from the plugin's own code is not told as the network", async () => {
  // saidFailure answered every TypeError with the network line, so a bug in
  // this plugin — a property read on nothing inside the walk — reported "网络
  // 不通、被代理拦截" to the user and pointed the investigation at the router.
  // A transport TypeError carries its cause (or the runtime's wording); this
  // one carries neither, and its message is the one that says where.
  const real = globalThis.fetch
  globalThis.fetch = async () => {
    throw new TypeError("Cannot read properties of undefined (reading 'body')")
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "failed")
    assert.match(r.message, /Cannot read properties/, `a bug's own words were replaced: ${r.message}`)
    assert.doesNotMatch(r.message, /网络|代理|重定向/, `a bug was told as the network: ${r.message}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a body that dies half-read is told in the user's words, not the runtime's", async () => {
  // The fetch itself answered — headers and a start of a body — so the
  // request did not fail where the translation lives. A captive-portal proxy
  // or a server that drops the socket mid-reply raises from the read instead,
  // and each runtime words that its own way: Node gives "terminated", Bun a
  // whole sentence about verbose: true and fetch(). Measured against a real
  // socket on both.
  const real = globalThis.fetch
  globalThis.fetch = async () => ({
    status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: async () => {
          throw new TypeError("terminated")
        },
        releaseLock() {},
        cancel: async () => {},
      }),
    },
    text: async () => {
      throw new TypeError("terminated")
    },
  })
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
    assert.doesNotMatch(u.error, /^terminated$/, `the raw runtime string reached the card: ${u.error}`)
    assert.doesNotMatch(u.error, /verbose: true/, `a runtime's own advice reached the card: ${u.error}`)
    assert.match(u.error, /网络|代理|重定向/, `should say what it may be, got: ${u.error}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a body that hangs half-read gives up at its own timeout, and says so", { timeout: 20000 }, async () => {
  // The request's timer is armed for the whole call, but the translation that
  // reads it sat around fetch alone: a reply that stops after the headers is
  // cut by that same timer, from the read, and would reach the card as the
  // bare word the abort was given ("timeout"). Handed a deadline 60 ms out,
  // the same race runs on real timers — the mocked-clock form of this test
  // cancelled on Node 18 with the rest of its file (see the hang test above).
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => ({
    status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: () =>
          new Promise((_, reject) => {
            init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })
          }),
        releaseLock() {},
        cancel: async () => {},
      }),
    },
  })
  try {
    await pinClock(() =>
      assert.rejects(json("https://modelscope.cn", "ms-test", "/openapi/v1/probe", Date.now() + 60), (e) => {
        assert.match(e.message, /请求超时/, `a hung body should name the timeout: ${e.message}`)
        assert.match(e.message, /1 秒/, `and the budget it gave up at: ${e.message}`)
        return true
      }),
    )
  } finally {
    globalThis.fetch = real
  }
})
test("a request cut short by the hook's own deadline does not say 0 seconds", async () => {
  // The per-request cap is what is left of the hook's budget, so the last
  // request can have a few hundred milliseconds. Rounded, that printed
  // a request-timed-out line of 0 seconds, which says neither which limit
  // was hit nor anything
  // the user could act on.
  //
  // The number is the ceiling of the budget in seconds — 300ms is reported
  // as 1 second,
  // 1001ms as 2. A divisor written 1001 instead of 1000 rounds the same
  // 1001ms down to one second, and every other boundary with it; 300ms alone
  // cannot
  // see that, because both divisors call it one second.
  for (const [left, said] of [
    [300, "1 秒"],
    [1001, "2 秒"],
    [2002, "3 秒"],
  ]) {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const realNow = Date.now
        // the first read eats almost the whole 18s budget, leaving `left` ms.
        // The clock is pinned to a fixed base, not left tracking real time: a
        // clock that keeps advancing spends this test's margin on whatever the
        // machine takes between the hook's deadline and the second request, and
        // a loaded run starts that request with nothing left — it is never
        // sent, and the hook answers budget exhausted instead of the timeout
        // under
        // test (measured on Node 18: 2 failures in 20 runs, at 350ms and
        // 364ms, the length of the margin). Pinned, the hook's deadline is
        // base + 18_000 and the second read sees base + 18_000 - left whatever
        // the scheduler does: exactly `left` ms, every run.
        const base = realNow()
        Date.now = () => base
        let first = true
  let seen = 0
        const real = globalThis.fetch
        globalThis.fetch = async (url, init) => {
          if (first) {
            first = false
            Date.now = () => base + 18_000 - left
            return new Response(JSON.stringify({ success: true, data: { available_balance: 5 } }), { status: 200 })
          }
          // the second request's own timer is `left` ms; let it fire
          await new Promise((_, reject) => {
            init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })
            setTimeout(() => init.signal.dispatchEvent?.(new Event("abort")), 0)
          })
          return new Response("{}", { status: 200 })
        }
        try {
          const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
          // the balance read answered; the ledger's timeout is the day line's
          const where = ledgerFailure(u)
          assert.match(where, /请求超时/, `should name the timeout: ${where}`)
          assert.doesNotMatch(where, /0 秒/, `a zero-second timeout says nothing: ${where}`)
          assert.ok(where.includes(`请求超时（${said}）`), `${left}ms is ${said}, the ceiling of the budget: ${where}`)
        } finally {
          globalThis.fetch = real
          Date.now = realNow
        }
      },
    )
  }
})

test("a server that echoes the token back does not put it on the card", async () => {
  // the login answer's own message and the ledger's titles go into the
  // check-in's line verbatim, and plugin-checkin.json keeps that line. A
  // server (or a proxy in front of it) that echoes the session must not have
  // it land there whole — the token is masked like every other place it could
  // appear.
  const token = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { body: { success: false, message: `bad session ${token}, sign in again` } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: token }))
      assert.equal(r.outcome, "failed")
      assert.ok(!r.message.includes(token), `the login message echoed the token: ${r.message}`)
      assert.ok(r.message.includes("ms-a…5555"), `the masked token should stand in: ${r.message}`)
    },
  )
  // a ledger row's title is interpolated the same way, on the done and the
  // claimed paths alike
  const row = { gmt_created: today, type: "EARN", rule_key: "daily_active", title: token, total_amount: 200 }
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [row] } } },
      "/api/v1/users/login/info": { body: { success: true, data: { NickName: "Mison" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: token }))
      assert.equal(r.outcome, "done")
      assert.ok(!r.message.includes(token), `the row title echoed the token: ${r.message}`)
      assert.ok(r.message.includes("ms-a…5555"), `the masked token should stand in: ${r.message}`)
    },
  )
})

test("a nickname longer than the cut is not a token's front", async () => {
  // the nickname is cut to 40 before it is compared with the token, so a
  // 44-character token returned as the nickname slipped past `name === token`
  // and its first 40 characters were written to plugin-auth.json as the
  // account's name
  const token = "ms-0123456789abcdef0123456789abcdef012345678"
  assert.ok(token.length > 40)
  const dir = tmpDir("msmoli-longtok-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const hooks = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { success: true, data: { NickName: token } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await hooks.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(writes.length, 0, `the front of the token was written back: ${JSON.stringify(writes[0]?.body?.accountId)}`)
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a balance field that is missing or not a number is a failure, not 0", async () => {
  // data present, available_balance absent/null/renamed/formatted: reading it
  // as 0 is the definite-and-wrong conclusion the data guard above exists to
  // prevent, one field further in.
  //
  // The two wordings are two different causes, and troubleshooting.md names both: the
  // field is not there (absent, null, blank) versus the field is there and is
  // not a number. `v === undefined || v === null` closed to `&&` is never
  // true, so a null or an absent field drops to the second wording — a
  // failure that sends the user looking for a value that was never sent.
  for (const [data, why] of [
    [{ available: 1234 }, "absent"],
    [{ available_balance: null }, "null"],
    // Blank, in every spelling. `rawAvailable === ""` was the only one the
    // guard named, and `Number("   ")` is 0 like `Number("")`, so a field of
    // spaces answered with a zero balance — the same definite wrong 0,
    // wearing
    // whitespace. A tab and a newline are the same field read by an editor
    // that put nothing in it.
    [{ available_balance: "" }, "empty"],
    [{ available_balance: "   " }, "spaces"],
    [{ available_balance: "\t\n" }, "tab and newline"],
    // Number([]) is 0 and Number(true) is 1: both finite, both a definite
    // answer that is wrong. The empty list is the zero-balance answer this
    // guard is for; the boolean is one credit nobody granted.
    [{ available_balance: "1,234" }, "not a number"],
    [{ available_balance: [] }, "not a number"],
    [{ available_balance: true }, "not a number"],
    [{ available_balance: {} }, "not a number"],
  ]) {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
        assert.ok(u.error, `a balance we cannot read must fail: ${JSON.stringify(data)}`)
        if (why === "not a number") assert.match(u.error, /不是数字/, `${JSON.stringify(data)} is there and is not: ${u.error}`)
        else assert.match(u.error, /没有 available_balance/, `${why}: the field is not there, and the message should say so: ${u.error}`)
        assert.ok(!u.windows, "no card is built from a balance we did not understand")
      },
    )
  }
  // The other side of blankOf: a number with room around it is still the
  // number it says. Refusing every string with a space in it would answer
  // "no card" to a balance magpie can read, and the guard would have traded
  // one wrong answer for a missing one.
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: " 251.5 " } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.error, undefined, `a padded number is readable: ${u.error}`)
      assert.equal(u.balance, "251.5 魔粒可用")
    },
  )
})

test("a sibling rule's unreadable amount does not keep an unclaimed day from claiming", async () => {
  // The throw in byRule is for the row that carries the claim: a body we
  // cannot read there says nothing about whether the day is open, and `failed`
  // keeps the day open. It was the whole daily page, so an account whose one
  // aliyun_bindlogin row had lost its amount answered `failed` before the
  // touch — measured, zero login/info requests, every ask, forever, and the
  // day never claimed at all.
  const bad = { gmt_created: today, type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定登录", count: 1 }
  let touched = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/v1/users/login/info")) touched += 1
    const { reply: r } = {}
    return new Response(
      JSON.stringify(
        String(url).includes("login/info")
          ? { success: true, data: { name: "alice" } }
          : { success: true, data: { records: [bad], total: 1 } },
      ),
      { status: 200 },
    )
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(touched, 1, `the touch never happened: ${JSON.stringify(r)}`)
    assert.notEqual(r.outcome, "failed", `a sibling row's amount failed the day: ${JSON.stringify(r)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a ledger amount we cannot read fails the read, it does not become 0", async () => {
  // A localized "1,200" (or a format change, or a null) is a body we do not
  // understand. Read as 0 it says it claimed 0 beside a balance that
  // clearly moved,
  // and the check-in answers `inactive` — which settles the day.
  const bad = ["1,200", "１２３", null, {}, true, "", "   ", "\t\n"]
  for (const amount of bad) {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 100 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
          body: { success: true, data: { records: [day({ total_amount: amount })] } },
        },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
        const said = ledgerFailure(u)
        assert.match(said, /total_amount/, `amount ${JSON.stringify(amount)} must fail the read: ${JSON.stringify(u)}`)
      },
    )
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Data: { NickName: "alice" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
          body: { success: true, data: { records: [day({ total_amount: amount })] } },
        },
      },
      async () => {
        const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
        // the row IS today's claim: the claim is the fact and the amount is
        // not, so the day answers done with the amount left unsaid. (It
        // answered failed while byRule threw for this row before the claimed
        // branch could run, and the host retried a claim that had landed,
        // every half hour, all morning.) An unclaimed day keeps failing
        // below, and the usage card keeps refusing the row above.
        assert.equal(r.outcome, "done", `amount ${JSON.stringify(amount)}: a claimed day stands: ${JSON.stringify(r)}`)
        assert.match(r.message, /到账金额读不出来/)
      },
    )
  }
  // and the growth comparison reads the ledger *after* the touch: a bad
  // amount appearing only there must fail too, not read as "nothing arrived"
  let reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("login/info")) return new Response(JSON.stringify({ Code: 200, Success: true, Data: { NickName: "alice" } }), { status: 200 })
    reads += 1
    const records = reads === 1 ? [] : [day({ total_amount: "1,200" })]
    return new Response(JSON.stringify({ success: true, data: { records } }), { status: 200 })
  }
  try {
    const p = await MsmoliPlugin({ directory: "/tmp", client: { auth: { set: async () => ({ data: true }) } } })
    const r = await p.auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "failed", `a bad amount after the touch must not settle the day: ${JSON.stringify(r)}`)
    assert.match(r.message, /total_amount/)
  } finally {
    globalThis.fetch = real
  }
  // a numeric string is a number, and is read as one — padded too, because
  // blankOf only refuses what holds nothing, not what holds a number with
  // room around it
  await withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Data: { NickName: "alice" } } },
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 9 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day({ total_amount: "200" }), spend(" 50.5 ")] } },
      },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "done")
      assert.equal(r.credit, 200)
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.error, undefined, `a padded number is readable: ${u.error}`)
      assert.equal(u.windows[0].amount, 50.5, "the padded spend is counted")
    },
  )
})

test("a row of a kind the card does not count does not need an amount", async () => {
  // The rule is that an amount we cannot read fails the read — for the rows
  // whose amounts go into the card. A row of another kind (a ledger that
  // grew an expiry row, say) is counted neither way, and failing the whole
  // card over its amount would hide numbers that are fine.
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 100 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: {
          success: true,
          data: { records: [day({ total_amount: 200 }), { gmt_created: today, type: "EXPIRE" }] },
        },
      },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.error, undefined, `an uncounted kind must not fail the card: ${JSON.stringify(u)}`)
      assert.equal(u.windows[0].limit, 200)
    },
  )
})

test("a nickname that is not a string is not written back", async () => {
  // text() would make "12345" or "[object Object]" of it, and that string
  // was written to plugin-auth.json as the account's name: the card then
  // shows it instead of the key's tail, and an alias keyed by the label
  // stops matching. A directory with no providers.json is a fresh install,
  // where the write is allowed — so a missing write is this guard, not the
  // alias one.
  const dir = tmpDir("msmoli-nick-")
  try {
    // Each case gets its own token: a name (even the empty one) is cached per
    // token for the life of the process, so one token shared across the loop
    // lets an early "no usable name" answer keep the later "alice" from being
    // read at all.
    let n = 0
    for (const nick of [{ weird: 1 }, [1, 2], 12345, true]) {
      const writes = []
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Data: { NickName: nick } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
            body: { success: true, data: { records: [day()] } },
          },
        },
        async () => {
          const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (b) => (writes.push(b.body), { data: true }) } } })
          const r = await p.auth.checkin(async () => ({ type: "api", key: `ms-nickname-only-00${n++}` }))
          assert.equal(r.outcome, "done", JSON.stringify(nick))
          assert.deepEqual(writes, [], `nickname ${JSON.stringify(nick)} must not be written back`)
        },
      )
    }
    // a string still is
    const writes = []
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Data: { NickName: "alice" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
          body: { success: true, data: { records: [day()] } },
        },
      },
      async () => {
        const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (b) => (writes.push(b.body), { data: true }) } } })
        await p.auth.checkin(async () => ({ type: "api", key: "ms-nickname-only-0099" }))
        assert.equal(writes.length, 1)
        assert.equal(writes[0].accountId, "alice")
      },
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a ledger whose data is a list of rows is refused, not read as empty", async () => {
  // `data: [...]` — the rows without their wrapper — parsed as an object and
  // then found no `records`, so it read as an empty day and the check-in
  // answered inactive, which ends the day
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: [{ gmt_created: today, type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 200 }] },
      },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "failed", `a list under data must not settle the day: ${r.outcome}`)
      assert.match(r.message, /账单格式/)
    },
  )
})

test("a day of other credits and no check-in reward is settled, not promised a re-check", async () => {
  // before noon, today's page carries a daily-rule row that is not
  // daily_active: the touch granted nothing and there is no daily_active to
  // wait for. The old wording said "half an hour later" while the branch
  // returns no `until` — the host settles the day on it — so the line promised
  // a re-check that never comes and the user waited for a claim that was never
  // going to appear.
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  const ledger = {
    "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
      body: {
        success: true,
        data: {
          records: [{ gmt_created: today, type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 }],
        },
      },
    },
    "/api/v1/users/login/info": { body: { success: true, data: { NickName: "Mison" } } },
  }
  await withWindow(false, `${today} 09:00:00`, async () => {
    const r = await withFetch(ledger, () => auth.checkin(async () => ({ type: "api", key: "ms-noreward-0001" })))
    assert.equal(r.outcome, "inactive", JSON.stringify(r))
    assert.equal(r.until, undefined, "this answer settles the day and must not promise a re-check")
    assert.ok(!/半小时后再核对/.test(r.message), `the line promises a re-check that will not happen: ${r.message}`)
    assert.match(r.message, /账号可能不在活动范围/)
  })
})

test("a settled day says whether it holds other credit or nothing at all", async () => {
  // the branch used to choose its words by the baseline's daily rows; the same
  // words then described a day whose only row was a promotion ("今天没有到账
  // 记录" over a ledger that had one). The final read decides. Changing the
  // condition to a constant left every test green, so the two lines are pinned
  // apart here — one on `again.rows`, one on a genuinely empty ledger.
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  const promo = { gmt_created: today, type: "EARN", rule_key: "public_model_aigc", title: "AIGC 推广", total_amount: 50 }
  await withWindow(false, `${today} 14:00:00`, async () => {
    const withCredit = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { total: 1, records: [promo] } } },
        "/api/v1/users/login/info": { body: { success: true, data: { NickName: "Mison" } } },
      },
      async () => auth.checkin(async () => ({ type: "api", key: "ms-wording-a-0001" })),
    )
    // first ask from noon on carries `until`; the settle is the second
    const settled = await laterClock(31 * 60e3, () =>
      withFetch(
        {
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { total: 1, records: [promo] } } },
          "/api/v1/users/login/info": { body: { success: true, data: { NickName: "Mison" } } },
        },
        async () => auth.checkin(async () => ({ type: "api", key: "ms-wording-a-0001" })),
      ),
    )
    assert.equal(withCredit.outcome, "inactive", JSON.stringify(withCredit))
    assert.match(withCredit.message, /还没有今天的签到奖励/, `the until line: ${withCredit.message}`)
    assert.equal(settled.until, undefined, "second ask settles")
    assert.match(settled.message, /今天有到账但没有签到奖励/, `a ledger with a promotion was called empty: ${settled.message}`)
  })
  await withWindow(false, `${today} 14:00:00`, async () => {
    const empty = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { total: 0, records: [] } } },
        "/api/v1/users/login/info": { body: { success: true, data: { NickName: "Mison" } } },
      },
      async () => {
        await auth.checkin(async () => ({ type: "api", key: "ms-wording-b-0001" }))
        return laterClock(31 * 60e3, () => auth.checkin(async () => ({ type: "api", key: "ms-wording-b-0001" })))
      },
    )
    assert.equal(empty.outcome, "inactive", JSON.stringify(empty))
    assert.match(empty.message, /今天没有到账记录/, `an empty ledger was described otherwise: ${empty.message}`)
  })
})

test("a grant that was already there is not reported as this run's claim", async () => {
  // today's aliyun_bindlogin granted by the website, daily_active not yet:
  // the touch grants nothing new, and the old reading counted the pre-existing
  // row as claimed — a claim the host then settles the day on
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: {
          success: true,
          data: {
            records: [{ gmt_created: today, type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 }],
          },
        },
      },
      "/api/v1/users/login/info": { body: { success: true, data: { NickName: "Mison" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "inactive", `nothing new was granted, so nothing was claimed: ${JSON.stringify(r)}`)
    },
  )
})

test("the same day's credit is this run's grant first, then the day's total", async () => {
  // the touch grants daily_active 200 beside a bind bonus 50 that was already
  // on the page. The first answer is this run's claim (200: "a row that was
  // there before the touch is never counted as this run's"); the next ask
  // settles on the day's daily total (250). The `credit` field changes
  // meaning between the two by contract — this pins the sequence so neither
  // answer drifts to the other's number.
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  const bind = { gmt_created: today, type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 }
  let granted = false
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname + new URL(url).search
    const reply = (body) => ({ status: 200, headers: { get: () => null }, body: null, text: async () => JSON.stringify(body) })
    if (path === "/api/v1/users/login/info") {
      granted = true
      return reply({ success: true, data: { NickName: "Mison" } })
    }
    return reply({ success: true, data: { records: granted ? [day(), bind] : [bind] } })
  }
  try {
    const first = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(first.outcome, "claimed")
    assert.equal(first.credit, 200, `this run's grant only: ${JSON.stringify(first)}`)
    const second = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(second.outcome, "done")
    assert.equal(second.credit, 250, `the day's daily total: ${JSON.stringify(second)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a rule that grows during the touch is this run's claim, with the growth", async () => {
  // rows are aggregated per (day, type, rule_key): a second grant of a rule
  // already on today's page grows its amount instead of adding a row. The
  // claim is that growth, not the row's total — reporting the total would
  // count credits granted before this run.
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  let reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname + new URL(url).search
    const reply = (body) => ({ status: 200, headers: { get: () => null }, body: null, text: async () => JSON.stringify(body) })
    if (path === "/api/v1/users/login/info") return reply({ success: true, data: { NickName: "Mison" } })
    reads += 1
    // aliyun_bindlogin, not daily_active: a daily_active already on the page
    // short-circuits to done before the touch
    const row = (amount) => ({ gmt_created: today, type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: amount })
    return reply({ success: true, data: { records: [reads === 1 ? row(50) : row(100)] } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "claimed", `the growth is a claim: ${JSON.stringify(r)}`)
    assert.equal(r.credit, 50, `the growth, not the row total: ${r.credit}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a growth of one 魔粒 is still this run's claim", async () => {
  // `gain > 0` decides that a rule's growth counts as the claim. As `> 1` a
  // growth of exactly one credit — the smallest grant there is — stops
  // being one: the check-in answers with a no-credit-record message for a
  // grant that landed. The
  // growth test above moves by 50, so the switch's own boundary was untested.
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  let reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname + new URL(url).search
    const reply = (body) => ({ status: 200, headers: { get: () => null }, body: null, text: async () => JSON.stringify(body) })
    if (path === "/api/v1/users/login/info") return reply({ success: true, data: { NickName: "Mison" } })
    reads += 1
    const row = (amount) => ({ gmt_created: today, type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: amount })
    return reply({ success: true, data: { records: [reads === 1 ? row(0) : row(1)] } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(r.outcome, "claimed", `one 魔粒 is a grant: ${JSON.stringify(r)}`)
    assert.equal(r.credit, 1, `the smallest grant there is: ${r.credit}`)
    assert.match(r.message, /领取 1 魔粒/, `the card names it: ${r.message}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a negative grant or a negative balance is not written onto the card as one", async () => {
  // EARN can carry a reversal. Summed as it comes the card reads
  // claimed -50 and the limit is negative; a negative balance must not turn
  // the
  // percentage into NaN.
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 300 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: {
          success: true,
          data: { records: [{ gmt_created: today, type: "EARN", rule_key: "daily_active", title: "冲正", total_amount: -50 }] },
        },
      },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      const w = u.windows[0]
      assert.equal(w.limit, 0, `limit must not be negative: ${w.limit}`)
      assert.ok(!w.display.includes("-"), `the card must not say 领 -50: ${w.display}`)
    },
  )
  // and the balance itself: the reversal direction can put it below zero, and
  // a balance of -5 credits is not a thing the card can show. The clamp
  // stopped at 0 for
  // the grant, but nothing had ever handed it a negative balance to clamp.
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: -5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.balance, "0 魔粒可用", `a balance is not a debt: ${u.balance}`)
      assert.ok(!u.windows[0].display.includes("-"), `the card must not say 余额 -5: ${u.windows[0].display}`)
    },
  )
})

test("a balance with a floating-point tail is rounded like every other sum", async () => {
  // earned/spent were rounded; the balance was not, and 0.1 + 0.2 came out
  // as 0.30000000000000004 credits available
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 0.1 + 0.2 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.balance, "0.3 魔粒可用")
    },
  )
})

test("a time that carries a zone is not read as Beijing time", async () => {
  // The whole string has to be "2026-10-26 09:13:40": no zone, exactly what
  // ModelScope writes. A reply that grew a zone would match the first 19
  // characters, have its zone ignored and the Beijing shift applied anyway —
  // a countdown 8 hours off, stated with full confidence.
  //
  // The stamps sit a year out, as the range and February tests do: dropped
  // onto a moment in the past, the "still running" filter would take them out
  // before cnTime's answer could show, and the test would pass with the
  // trailing anchor deleted. It carried fixed 2026-10-27 stamps until now and
  // had quietly stopped proving anything the day the clock passed them.
  const nextYear = new Date(Date.now() + 8 * 3600e3 + 365 * 86400e3).getUTCFullYear()
  const F = `${nextYear}-10-05`
  for (const stamp of [
    `${F}T09:13:40Z`, // a zone after a T
    `${F}T09:13:40+00:00`,
    `${F} 09:13:40Z`, // a zone after a space
    `${F} 09:13:40.123`, // fractional seconds: also not the whole string
    `${F} 09:13:40x`, // any trailing junk at all
    ` ${F} 09:13:40`, // and leading junk: the string is anchored at the front too
    `x${F} 09:13:40`,
  ]) {
    const body = { success: true, data: { records: [day({ expire_at: stamp })] } }
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
        assert.equal(u.windows[0].runsOutAt, "", `${stamp} carries a zone or junk we do not read`)
      },
    )
  }
  // the control: the same stamp with nothing around the seconds is a time, so
  // the loop above is not passing because the fixtures stopped reaching cnTime
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day({ expire_at: `${F} 09:13:40` })] } },
      },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.windows[0].runsOutAt, `${F}T01:13:40.000Z`, "the bare stamp is a time")
    },
  )
})

test("a February that has no 30th is no time at all", async () => {
  // Date.UTC rolls Feb 30 to March 2. The range check catches month 13 and
  // 99:99:99, but not a day the month does not have. The year is next year so
  // the rolled-over date would still be in the future — otherwise the
  // "still running" filter would drop it for the wrong reason and the test
  // would pass even if cnTime accepted the date.
  const nextYear = new Date(Date.now() + 8 * 3600e3 + 365 * 86400e3).getUTCFullYear()
  const body = { success: true, data: { records: [day({ expire_at: `${nextYear}-02-30 10:00:00` })] } }
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.windows[0].runsOutAt, "", "an impossible date is no date at all")
    },
  )
})

test("a balance with no data at all is a failure, not a card that says 0 left", async () => {
  // Reading the balance as 0 is a definite and wrong conclusion: the card's
  // bar fills up and the gateway takes the account for used up. A response
  // with no data is an unreadable answer, so it has to be retried.
  await withFetch(
    { "/openapi/v1/magicubes/balance": { body: { success: true } } },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.match(u.error, /没有 data/, `should refuse the shapeless body: ${u.error}`)
      assert.ok(!u.windows, "no card is built from a body we did not understand")
    },
  )
})

test("a relative XDG_CONFIG_HOME is ignored, as magpie itself ignores it", async () => {
  // magpie's appdir only honours a rooted XDG_CONFIG_HOME (env.go's rooted()).
  // Joining a relative one read "./magpie/msmoli.json" against whatever folder
  // the process happened to start in — a file magpie never keeps. The user's
  // real window then did nothing, because the plugin read a different file.
  const cwd = process.cwd()
  const scratch = tmpDir("msmoli-relxdg-")
  const home = tmpDir("msmoli-relhome-")
  const saved = { env: process.env.MAGPIE_MSMOLI_CONFIG, xdg: process.env.XDG_CONFIG_HOME, home: process.env.HOME }
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    // a config file that would turn the window off, at the relative path
    mkdirSync(join(scratch, "relative", "path", "magpie"), { recursive: true })
    writeFileSync(join(scratch, "relative", "path", "magpie", "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    // and magpie's real folder, with the default window
    mkdirSync(join(home, ".config", "magpie"), { recursive: true })
    process.chdir(scratch)
    process.env.XDG_CONFIG_HOME = join("relative", "path")
    process.env.HOME = home
    const hooks = await MsmoliPlugin({})
    const realNow = Date.now
    Date.now = () => Date.parse("2026-10-26T02:00:00+08:00") // 02:00, before any window
    try {
      const r = await hooks.auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      // the default window's deferral, not the relative file's "off" (which
      // would have gone on to send a request)
      assert.match(r.message, /后自动领取/, `a relative XDG must not be joined: ${r.message}`)
    } finally {
      Date.now = realNow
    }
  } finally {
    process.chdir(cwd)
    if (saved.env === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved.env
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved.xdg
    if (saved.home === undefined) delete process.env.HOME
    else process.env.HOME = saved.home
    rmSync(scratch, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("with no directory, the config comes from XDG_CONFIG_HOME, else the home folder", async () => {
  // the host hands over input.directory, so this path only runs for a plugin
  // loaded without one (a bare import, a test harness): it must still look in
  // magpie's own folder rather than the process's working directory.
  const dir = tmpDir("msmoli-xdg-")
  const saved = { env: process.env.MAGPIE_MSMOLI_CONFIG, xdg: process.env.XDG_CONFIG_HOME }
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    mkdirSync(join(dir, "magpie"), { recursive: true })
    writeFileSync(join(dir, "magpie", "msmoli.json"), JSON.stringify({ checkinWindow: ["09:15", "11:45"] }))
    process.env.XDG_CONFIG_HOME = dir
    const hooks = await MsmoliPlugin({})
    const realNow = Date.now
    Date.now = () => Date.parse("2026-10-25T00:30:00+08:00") // before the window
    try {
      const r = await hooks.auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      const m = /^(\d{2}):(\d{2}) 后自动领取/.exec(r.message)
      assert.ok(m, `should be before a window: ${r.message}`)
      const at = +m[1] * 60 + +m[2]
      assert.ok(at >= 9 * 60 + 15 && at < 11 * 60 + 45, `the window should be the one XDG names, got ${m[0]}`)
    } finally {
      Date.now = realNow
    }
  } finally {
    if (saved.env === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved.env
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved.xdg
    rmSync(dir, { recursive: true, force: true })
  }
})

test("once the claim is due, the card stops pointing at the moment it was due", async () => {
  // The hint exists for the hours before the window: a bare claim of 0 alone
  // reads like
  // something went wrong. Past the target it is a promise about the past —
  // the claim has already been asked for — so it has to go. The hash decides
  // the target, so the clock goes to the window's own end, past any target it
  // could have picked (the modulo never reaches the end minute).
  const target = await (async () => {
    // read the target this account gets, at a clock before the window opens
    return withWindow(["08:30", "10:00"], `${today} 00:00:00`, () => targetOf(auth.checkin))
  })()
  assert.ok(target.minute >= 8 * 60 + 30 && target.minute < 10 * 60, `target inside the window: ${target.text}`)
  await withWindow(["08:30", "10:00"], `${today} 10:00:00`, async () => {
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 0 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-due" }))
        assert.doesNotMatch(u.windows[0].display, /领取/, `past the target, the card must not promise it: ${u.windows[0].display}`)
      },
    )
  })
})

test("a key too short for magpie to hint goes by magpie's label, not one of our own", async () => {
  // magpie builds the label "API key …tail" only when the key is 12 characters
  // or more (host.js's hintOf); anything shorter is shown as plain "API key",
  // which is the string a user's alias is kept under. Reading a shorter key
  // with our own tail would look the alias up under a name nothing carries,
  // find nothing, and write the nickname over the user's own name.
  const dir = tmpDir("msmoli-short-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify({ providers: [{ id: "msmoli", accountNames: { "api key": "主号" } }] }),
  )
  const token = "ms-short-11"
  assert.equal(token.length, 11, "a key one character under magpie's hint threshold")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(writes.length, 0, "the user's alias is keyed to magpie's own label, and must be honoured")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a token under magpie's hint length is masked whole, never by its ends", async () => {
  // maskToken shows the first and last four characters — that is a hint, and
  // only from 12 characters up, the same threshold as magpie's own hintOf
  // (host.js). An 11-character key shown by its ends is eight of its eleven
  // characters on the card and in magpie's log, which is not a mask at all.
  const token = "ms-short-11"
  assert.equal(token.length, 11, "one character under magpie's hint threshold")
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { body: { success: false, message: `bad session ${token}, sign in again` } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: token }))
      assert.equal(r.outcome, "failed")
      assert.ok(!r.message.includes(token), `the short key reached the card: ${r.message}`)
      assert.ok(!r.message.includes("ms-s"), `its ends are most of it: ${r.message}`)
      assert.ok(r.message.includes("…"), `the whole key is the mask: ${r.message}`)
    },
  )
})

test("a key of exactly magpie's hint length is labelled and masked by its tail", async () => {
  // The other side of the two tests above, and the boundary itself: 12 is the
  // first length magpie's hintOf gives a tail to (host.js), so it is the first
  // length labelOf may call "API key …tail" and the first maskToken may show
  // by its ends. A threshold written `> 12` — or 13 — moves both one key too
  // far: the alias kept under magpie's own label is looked up under the bare
  // "API key", nothing is found, and the nickname is written over the user's
  // name; the echo of the same key is printed whole, since maskToken falls
  // back to the bare "…" only below its threshold.
  const token = "ms-abcdefghi"
  assert.equal(token.length, 12, "the first length magpie hints at")
  const dir = tmpDir("msmoli-hint12-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify({ providers: [{ id: "msmoli", accountNames: { "api key …fghi": "主号" } }] }),
  )
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(writes.length, 0, "an alias under magpie's own label must be honoured at the threshold too")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { body: { success: false, message: `bad session ${token}, sign in again` } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: token }))
      assert.equal(r.outcome, "failed")
      assert.ok(!r.message.includes(token), `the key reached the card whole: ${r.message}`)
      assert.match(r.message, /ms-a…fghi/, `its ends are the mask at this length: ${r.message}`)
    },
  )
})

test("an empty accountId is no accountId, and the key's own label is used", async () => {
  // labelOf takes the accountId only when it is a string that carries
  // something: `typeof x === "string" && x` widened to `||` makes "" a label
  // of its own. An empty label is not a name an alias could ever be kept
  // under, so aliasOf answers "could not look" instead of "no alias" and the
  // nickname is never written — on a fresh install the card would show the
  // key's tail for good instead of the account's own name.
  const dir = tmpDir("msmoli-emptyid-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const token = "ms-emptyid-0000-0000-0000-000000000019"
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token, accountId: "" }))
        assert.equal(writes.length, 1, "an empty accountId is no accountId, so the nickname is written")
        assert.equal(writes[0].body.accountId, "Mison")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an accountId on the sign-in is the label its alias is kept under", async () => {
  // labelOf takes the accountId when the sign-in already carries one: magpie
  // shows the account by that name, so that is the string a rename in its UI
  // is kept under. Read as `!==` ("a non-string is the label"), the branch
  // never runs for a real accountId, the lookup goes to the key's tail
  // instead, misses the alias, and the nickname is written over it.
  const dir = tmpDir("msmoli-accid-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify({ providers: [{ id: "msmoli", accountNames: { oldname: "主号" } }] }),
  )
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const token = "ms-accid-0000-0000-0000-000000000023"
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token, accountId: "OldName" }))
        assert.equal(writes.length, 0, "the alias lives under the accountId magpie shows, and must be honoured")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("with no directory there is nowhere to look, so the nickname is not written", async () => {
  // aliasOf's `!dir` half: the host's folder is the only place a user's
  // aliases are known to live. Without one, `!dir && !label` stops guarding
  // (a label always exists) and the lookup reads "providers.json" relative to
  // the process's cwd — a file that is not magpie's, whose absence reads as
  // "fresh install, safe to write". The name is written over a state nobody
  // looked at.
  const cwd = process.cwd()
  const scratch = tmpDir("msmoli-nodir-")
  try {
    writeFileSync(join(scratch, "providers.json"), JSON.stringify({ providers: [{ id: "msmoli" }] }))
    process.chdir(scratch)
    const writes = []
    const p = await MsmoliPlugin({ client: { auth: { set: async (o) => { writes.push(o) } } } })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await p.auth.checkin(async () => ({ type: "api", key: "ms-nodir-0000-0000-0000-000000000024" }))
        assert.equal(writes.length, 0, "no directory is having nowhere to look, not 'no alias'")
      },
    )
  } finally {
    process.chdir(cwd)
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("an accountNames value that is not a string is not a name to keep", async () => {
  // providers.json is another program's file. `typeof mine === "string" && mine`
  // keeps a name only when it is a non-empty string; read as `||`, a number
  // under the label is returned as the user's name, `!== ""` is true, and the
  // nickname is never written — the card keeps the key's tail for good.
  const dir = tmpDir("msmoli-nonstr-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify({ providers: [{ id: "msmoli", accountNames: { "api key …0016": 42 } }] }),
  )
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const token = "ms-nonstr-0000-0000-0000-000000000016"
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(writes.length, 1, "a number is not a name, so the nickname is written")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an accountNames that is not a map does not take the check-in down with it", async () => {
  // magpie's providers.json is written by another program, and a map with
  // nothing in it can arrive as null (Go marshals a nil map that way). The
  // guard that skips such an entry is `!names || typeof names !== "object"`;
  // narrowed to `&&` it stops guarding null — typeof null is "object" — and
  // `names[key]` then throws out of the check-in, which answers failed and
  // retries forever over a name it was never going to write.
  const dir = tmpDir("msmoli-nullnames-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "msmoli", accountNames: null }] }))
  const token = "ms-null-0000-0000-0000-000000000017"
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const r = await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(r.outcome, "inactive", `a null accountNames is no names, not a broken file: ${r.message}`)
        assert.equal(writes.length, 1, "with no names to honour, the nickname is written")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a nickname a token could hold is refused at 12 characters, and a shorter one is not", async () => {
  // unusableName refuses a name of MIN_ECHO (12) or more characters that sits
  // inside the token: a piece that long is the token being echoed, not a
  // person's name — and the card's `user` line printed a 19-character front of
  // the token whole, because the mask's floor and the name's floor disagreed.
  // Both halves of the rule are load-bearing: `>= 12` widened to `>= 13`
  // writes a 12-character slice of the token into plugin-auth.json, and `&&`
  // widened to `||` refuses every nickname of 12+ characters, however
  // unrelated. The threshold is the token's own front: a piece of it must be
  // refused at 12 and a name the token does not contain must go through.
  const dir = tmpDir("msmoli-longname-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    // Each case gets its own token: a name is written back once per token
    // (`named`), so one token shared across the loop lets an early passing
    // case consume the write a later one asserts on. The pieces are sliced
    // from the token the case actually signs in with.
    const stranger = "MisonLiangWithALongName"
    for (const [i, slice, want, why] of [
      [0, 12, 0, "a 12-character slice of the token is the token"],
      [1, null, 1, "a long name the token does not hold is a name"],
      // 9 is one short of the rule (MIN_ECHO, 10 — the mask's floor with the
      // scan starting one past a shorter run): that slice is not looked for,
      // and a nickname of a few characters that happens to sit inside a token
      // is a nickname. Tightening `>= 10` to `>= 9` refuses it.
      [2, 9, 1, "a 9-character slice is not met by the rule"],
    ]) {
      const tok = `ms-0123456789abcdef0123456789abcdef012345${i}${i}`
      const nick = slice === null ? stranger : tok.slice(0, slice)
      const writes = []
      const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        },
        async () => {
          await withClient.auth.checkin(async () => ({ type: "api", key: tok }))
          assert.equal(writes.length, want, why)
        },
      )
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("usage names an answer it cannot read, at either step and in its own words", async () => {
  // The 401 and 403 tests loop over both steps because the balance read runs
  // first and a fixture that only breaks the ledger never gets past it. The
  // same trap hid the four check lines this test now walks: before it existed,
  // `if (false)` on the ledger step's two (index.mjs) left the whole suite
  // green — those lines never executed at all — and the balance step's and
  // todayEarn's parse branches stayed green because the next line's fallback
  // says almost the same thing (a ledger query failure with HTTP 404 vs a
  // not-JSON response with HTTP 404) and the fixtures only ever matched the
  // status code.
  //
  // Each case keeps its own words — the step's name (balance / ledger) and
  // either
  // the parse failure (which names the HTTP status) or the server's own message
  // — and the assertion cannot pass on the wrong line's fallback. `saidOf` of a
  // body that did not parse is empty, so the *next* line down prints the status
  // too: matching only /HTTP 200/ would stay green under `if (false)`. Requiring
  // the not-JSON wording pins the parse branch; requiring the server's words
  // pins the
  // envelope branch; a body with no message at all pins the `|| HTTP …` arm.
  const okBalance = { body: { success: true, data: { available_balance: 5 } } }
  const okLedger = { body: { success: true, data: { records: [] } } }
  const cases = [
    { at: "balance", bad: { raw: "<html>proxy error</html>" }, want: /余额查询失败：响应不是 JSON.*HTTP 200/ },
    { at: "balance", bad: { body: { success: false, message: "系统繁忙" } }, want: /余额查询失败：系统繁忙/ },
    { at: "balance", bad: { body: { success: false } }, want: /余额查询失败：HTTP 200/ },
    { at: "transactions", bad: { raw: "<html>proxy error</html>" }, want: /账单查询失败：响应不是 JSON.*HTTP 200/ },
    { at: "transactions", bad: { body: { success: false, message: "系统繁忙" } }, want: /账单查询失败：系统繁忙/ },
    { at: "transactions", bad: { body: { success: false } }, want: /账单查询失败：HTTP 200/ },
  ]
  for (const { at, bad, want } of cases) {
    const u = await withFetch(
      {
        "/openapi/v1/magicubes/balance": at === "balance" ? bad : okBalance,
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": at === "transactions" ? bad : okLedger,
      },
      async () => auth.usage(async () => ({ type: "api", key: "ms-test" })),
    )
    if (at === "balance") {
      assert.ok(u.error, `${at} with ${JSON.stringify(bad)} must fail`)
      assert.match(u.error, want, `the failure should be this step's own: ${u.error}`)
      assert.equal(u.windows, undefined, `no window from a balance we could not read (${at})`)
    } else {
      // the balance was read; the ledger failing must not take it off the card
      // with it. The step's own wording still reaches the card (the day line
      // carries it), so this still pins the gate call, and the numbers that
      // would have come from the ledger are "not said" rather than zero.
      assert.equal(u.error, undefined, `the balance stands on its own (${at}): ${u.error}`)
      assert.equal(u.balance, "5 魔粒可用", `the balance must survive a failed ledger read (${at})`)
      const w = u.windows?.[0]
      assert.ok(w, `a card with the balance, no day numbers (${at})`)
      assert.match(w.display, want, `the failure should be this step's own: ${w.display}`)
      assert.equal(w.used, null, `today's numbers are not said (${at})`)
      assert.equal(w.amount, 0, `nor is today's spend (${at})`)
      assert.equal(w.limit, 0, `nor today's claim (${at})`)
    }
  }
  // The check-in path reads the same ledger through todayEarn, which has its
  // own copy of the two lines — mutating either of *those* stayed green while
  // only usage was covered, because usage never calls todayEarn.
  for (const { bad, want } of [
    { bad: { raw: "<html>proxy error</html>" }, want: /账单查询失败：响应不是 JSON.*HTTP 200/ },
    { bad: { body: { success: false, message: "系统繁忙" } }, want: /账单查询失败：系统繁忙/ },
    { bad: { body: { success: false } }, want: /账单查询失败：HTTP 200/ },
  ]) {
    const r = await withFetch({ "/openapi/v1/magicubes/transactions?page=1&page_size=50": bad }, async () =>
      auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    assert.equal(r.outcome, "failed", `check-in with ${JSON.stringify(bad)} must fail`)
    assert.match(r.message, want, `the failure should be the ledger's own: ${r.message}`)
    assert.notEqual(r.signIn, "expired", "a bad answer is not a bad token")
  }
})

test("a data object without a records key is an empty ledger, not an error", async () => {
  // recordsOf's decision (index.mjs): the keys are optional in ModelScope's
  // answers, so a data object with no records is an empty day — while no data
  // at all, or records of the wrong shape, is a failure. Live evidence today:
  // even page 99 of a real ledger answers `records: []` with the key present,
  // so this branch is a mercy for a shape we have not observed, kept because
  // the alternative (throwing) would settle nothing and error every ask. The
  // test pins the decision either way a future edit might flip it.
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: {} } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.error, undefined, "an empty ledger is not a failure")
      assert.match(u.windows[0].display, /今日用 0 \/ 领 0/)
    },
  )
  const r = await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: {} } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
  )
  assert.equal(r.outcome, "inactive", "the day is answered on what the empty ledger says")
  // records that is there and null is the same mercy: the null half of the
  // check, dropped, turns it into a records-not-a-list failure — a failure
  // over a shape
  // that carries exactly as much as a missing key does.
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: null } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.error, undefined, "a null records is an empty ledger too")
      assert.match(u.windows[0].display, /今日用 0 \/ 领 0/)
    },
  )
})

// ---- Round twenty-three: the spots left by the wide sweep over string
// literals (the six rounds before swept booleans, comparisons and integers).
// Each is a "change this one letter to another and the whole suite stays
// green" case.

test("no request may follow a redirect away from modelscope.cn", async () => {
  // The session cookie is a request header, not a cookie jar: a redirect that
  // is followed asks whatever host the Location names, with the header in
  // hand. Measured against a real two-port loopback pair — the first answering
  // 302 to the second — with "error" the second listener is never asked at
  // all, and with "follow" it is asked twice (the balance and the ledger).
  // Every test here stubs fetch, so nothing had ever looked at the mode: a
  // typo fails closed (the request never goes out) and a stray "follow" fails
  // open, and the suite reads the same either way.
  const inits = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    inits.push(init)
    return reply({ body: { success: true, data: { records: [] } } })
  }
  try {
    await auth.checkin(async () => ({ type: "api", key: "ms-test-0000000000" }))
    await auth.usage(async () => ({ type: "api", key: "ms-test-0000000000" }))
    assert.ok(inits.length >= 2, "requests must have gone out")
    for (const init of inits) {
      assert.equal(init.redirect, "error", "a followed redirect would carry the session cookie off-site")
    }
  } finally {
    globalThis.fetch = real
  }
})

test("an answer in the capital-S envelope counts, with no Code to fall back on", async () => {
  // okOf reads three shapes: {success}, {Success}, {Code:"200"}. Every fixture
  // that carries Success also carries Code, so the second branch has never
  // decided anything on its own: mis-read it, and a ModelScope answer that
  // comes in that envelope is refused as if it were a proxy's error page.
  const u = await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { Success: true, Data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { Success: true, Data: { records: [] } } },
    },
    async () => auth.usage(async () => ({ type: "api", key: "ms-test" })),
  )
  assert.equal(u.error, undefined, `a Success envelope is an answer: ${u.error}`)
  assert.equal(u.balance, "5 魔粒可用")
})

test("a getAuth that rejects as expired marks the sign-in expired, on both hooks", async () => {
  // magpie's own authCopy answers undefined rather than throwing, so these two
  // exits run only for a host that does throw. When it throws and says the
  // session is gone, that has to reach the card: without it magpie sends the
  // user to sign in again for a token it already knows is dead. Both spellings
  // of "gone" are what signedOut reads (signIn:"expired" and a bare .expired).
  const dir = tmpDir("msmoli-getexp-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const real = globalThis.fetch
  let asked = 0
  globalThis.fetch = async () => {
    asked += 1
    throw new Error("should not have been asked")
  }
  try {
    const p = await MsmoliPlugin({ directory: dir, client: {} })
    for (const shape of [
      Object.assign(new Error("session gone"), { expired: true }),
      Object.assign(new Error("session gone"), { signIn: "expired" }),
    ]) {
      const fail = async () => {
        throw shape
      }
      const u = await p.auth.usage(fail)
      const c = await p.auth.checkin(fail)
      assert.equal(u.signIn, "expired", `usage must say so: ${JSON.stringify(u)}`)
      assert.equal(c.signIn, "expired", `check-in must say so: ${JSON.stringify(c)}`)
      // checkinOf drops signIn, so the check-in's message is the only place
      // the expired state can reach the card — the ask has to be in its words
      // (and the host's own word carries no HTTP status, so none is invented)
      assert.match(c.message ?? "", /重新登录/, `the check-in must ask for the re-login: ${JSON.stringify(c.message)}`)
      assert.ok(!/HTTP 401/.test(c.message ?? ""), `the host's word carries no status code: ${JSON.stringify(c.message)}`)
    }
    assert.equal(asked, 0, "a failed getAuth must not send a request")
  } finally {
    globalThis.fetch = real
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a runtime that words its own abort still reads as a timeout", { timeout: 20000 }, async (t) => {
  // saidFailure recognises our own abort by identity first (e === signal.reason).
  // Two other shapes reach it only through the word the reason carries: a
  // runtime that raises an error of its own when the abort lands, and one that
  // copies the reason's message into a fresh error. There identity fails and
  // the word in `new Error("timeout")` is all that is left — lose it and the
  // card shows that runtime's English (or a bare "timeout") to the user.
  const real = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error("The operation was aborted due to timeout")
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
    assert.match(u.error ?? "", /请求超时（8 秒）/, `should be our wording, got: ${u.error}`)
  } finally {
    globalThis.fetch = real
  }
  // and the reason's own word, in a fresh error that is not the reason
  // object. A real deadline 60 ms out, and the abort reason copied from it —
  // the race is the same one the mocked clock would tick, without leaving the
  // loop empty for the runner to read as the end of the test on Node 18.
  globalThis.fetch = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error(init.signal.reason?.message ?? "aborted")), { once: true })
    })
  const budget = 60
  try {
    await pinClock(() =>
      assert.rejects(json("https://modelscope.cn", "ms-test", "/openapi/v1/probe", Date.now() + budget), (e) => {
        assert.match(e.message, /请求超时（1 秒）/, `a copied reason must still read as a timeout: ${e.message}`)
        return true
      }),
    )
  } finally {
    globalThis.fetch = real
  }
})

test("with no directory and no XDG_CONFIG_HOME, the config comes from ~/.config/magpie", async (t) => {
  // The other half of the sentence the XDG test finishes: an installed magpie
  // keeps its files in ~/.config/magpie when XDG says nothing, and that is the
  // folder checkin.md tells a user to write msmoli.json into. Nothing asserted
  // the name of that folder — read the wrong one, the user's window is
  // silently the default, with their file sitting where they were told.
  // Both spellings of "home" are set because the runtimes read different ones:
  // HOME on POSIX, USERPROFILE on Windows.
  const home = tmpDir("msmoli-homewin-")
  mkdirSync(join(home, ".config", "magpie"), { recursive: true })
  // a window that does not overlap the default 08:30-10:00, so a fall-through
  // to the default is not mistaken for having read the file
  writeFileSync(join(home, ".config", "magpie", "msmoli.json"), JSON.stringify({ checkinWindow: ["02:00", "03:00"] }))
  const saved = { env: process.env.MAGPIE_MSMOLI_CONFIG, xdg: process.env.XDG_CONFIG_HOME, home: process.env.HOME, up: process.env.USERPROFILE }
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    process.env.XDG_CONFIG_HOME = ""
    process.env.HOME = home
    process.env.USERPROFILE = home
    // Bun resolves homedir() once at startup and ignores HOME set afterwards,
    // so on that runtime the plugin would read the real user's home whatever
    // this test does. Skipped with the reason, not silently passed.
    if (homedir() !== home) {
      t.skip(`this runtime does not read HOME at call time (homedir() is ${homedir()})`)
      return
    }
    const hooks = await MsmoliPlugin({})
    const realNow = Date.now
    Date.now = () => Date.parse("2026-10-25T00:30:00+08:00")
    try {
      const r = await hooks.auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      const t = targetFrom(r.message)
      assert.ok(
        t.minute >= 2 * 60 && t.minute < 3 * 60,
        `the window should be the one ~/.config/magpie names, got ${t.text}`,
      )
    } finally {
      Date.now = realNow
    }
  } finally {
    if (saved.env === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved.env
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved.xdg
    if (saved.home === undefined) delete process.env.HOME
    else process.env.HOME = saved.home
    if (saved.up === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = saved.up
    rmSync(home, { recursive: true, force: true })
  }
})

// ── Round twenty-four: operators and set predicates ────────────────────
// The earlier rounds changed booleans, comparisons, integers and string /
// regex constants; `??`↔`||`, `.some`↔`.every`, `+=`↔`-=`, the presence of
// `?.` and of `await` were never touched. Every mutation was run against
// the real module: the cases below are the only places where those mutations
// show.

test("a body that arrives in pieces is put back together byte for byte", async () => {
  // fetch hands the body over in whatever pieces the socket delivered, and a
  // piece boundary lands wherever it lands — inside a multi-byte character as
  // often as not. The pieces are joined by byte offset and decoded once:
  // joined with a decreasing offset (`at -=`) the second piece lands before
  // the first and the read throws "offset is out of bounds"; decoded piece by
  // piece, a multi-byte character becomes two replacement marks and the
  // card's title is rubble.
  const body = { success: true, data: { records: [day({ title: "注册并登录" })] } }
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body, chunkBytes: 3 },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "小明" } }, chunkBytes: 5 },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(r.outcome, "done", `a chunked body is still a body: ${r.message}`)
      assert.match(r.message, /注册并登录/, `the title must survive the split: ${r.message}`)
    },
  )
})

test("a getAuth that hands back nothing is a missing sign-in, not a crash", async () => {
  // magpie's authCopy answers undefined for a key that was never stored — the
  // ordinary state of a provider that was added but not signed in. `auth?.type`
  // read as `auth.type` puts "Cannot read properties of undefined" on the card,
  // which reads as the plugin being broken rather than the account being new.
  for (const nothing of [undefined, null]) {
    const u = await auth.usage(async () => nothing)
    assert.equal(u.error, "没有登录信息", `usage: ${u.error}`)
    assert.equal(u.signIn, "")
    const c = await auth.checkin(async () => nothing)
    assert.equal(c.outcome, "failed")
    assert.match(c.message, /没有登录信息/, `checkin: ${c.message}`)
  }
})

test("a getAuth that rejects with null still gets a card, not a TypeError", async () => {
  // `throw null` is a legal rejection, and the host's rejection value is its
  // own to choose. whyOf and signedOut read e?.message / e?.signIn; without the
  // `?.` the catch block itself throws, and the hook rejects where it promised
  // an answer.
  const u = await auth.usage(async () => {
    throw null
  })
  assert.equal(u.error, "用量查询失败")
  assert.equal(u.signIn, "")
  const c = await auth.checkin(async () => {
    throw null
  })
  assert.equal(c.outcome, "failed")
  assert.equal(c.message, "签到失败")
})

test("a null row in the ledger is skipped, not read from", async () => {
  // records is a list the server fills; a null among the rows is not a row.
  // The card and the check-in both walk it with `r?.field`; read as `r.field`
  // one null takes the whole answer down with "Cannot read properties of null"
  // — a card that looks broken because the server sent junk.
  const body = { success: true, data: { records: [null, day()] } }
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body },
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 300 } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "" } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(u.error, undefined, `usage must skip the null row: ${u.error}`)
      assert.equal(u.balance, "300 魔粒可用")
      const c = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(c.outcome, "done", `the check-in must skip it too: ${c.message}`)
    },
  )
})

test("a null entry in providers.json does not stop the name being written back", async () => {
  // providers.json is another program's file and can arrive half-written: a
  // null in the providers list is a row that is not a provider. aliasOf walks
  // every list looking for our id; read as `p.id` the null throws, and the
  // check-in reports "Cannot read properties of null" with the nickname never
  // written back.
  const dir = tmpDir("msmoli-nullprov-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [null, { id: "msmoli", accountNames: {} }] }))
  const token = "ms-null-0000-0000-0000-000000000024"
  const writes = []
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "小明" } } },
      },
      async () => {
        const c = await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(c.outcome, "done", `a junk row is not a failed check-in: ${c.message}`)
        assert.equal(writes.length, 1, "the nickname should still be written back")
        assert.equal(writes[0].body.accountId, "小明")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a config whose provider field is not an object gets a fresh one", async () => {
  // magpie builds config as `{ provider: {}, ...userConfig }`, so a user's own
  // provider field wins — and one that is not an object (a string left by an
  // older version, a number, a boolean) made `provider[ID] = …` a TypeError.
  // The host logs a config hook's error and carries on, so the plugin showed
  // up unnamed with nothing on screen to say why. `??=` replaces null and
  // undefined only.
  for (const junk of ["", 0, false, "旧条目"]) {
    const config = { provider: junk }
    await hooks.config(config)
    assert.deepEqual(config.provider, { msmoli: { name: "ModelScope 魔粒" } }, `provider was ${JSON.stringify(junk)}`)
  }
})

test("a size refusal survives a cancel that fails", async () => {
  // Over the cap the read is abandoned; cancel() closes the socket, and a
  // socket already gone can make it reject. Awaiting it unguarded lets that
  // rejection replace the refusal with the runtime's own words; dropping the
  // await leaves it unobserved, which Node treats as a process-level failure.
  const real = globalThis.fetch
  const unhandled = []
  const watch = (e) => unhandled.push(e)
  process.on("unhandledRejection", watch)
  globalThis.fetch = async (url) => {
    if (!String(url).includes("balance")) return reply({ body: { success: true, data: { records: [] } } })
    return {
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => {
          let sent = 0
          return {
            async read() {
              sent += 1
              return sent > 300 ? { done: true, value: undefined } : { done: false, value: new Uint8Array(1024) }
            },
            async cancel() {
              throw new Error("socket already gone")
            },
            releaseLock() {},
          }
        },
      },
      text: async () => "",
    }
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
    assert.match(u.error ?? "", /过大/, `the refusal is ours to word: ${u.error}`)
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(unhandled, [], "the abandoned cancel must not reject unobserved")
  } finally {
    process.off("unhandledRejection", watch)
    globalThis.fetch = real
  }
})

test("a fetch that rejects with nothing is still a sentence, not a TypeError", async () => {
  // the same rule as getAuth one step later: the runtime's rejection value is
  // its own to choose, and `throw null` from fetch is legal. saidFailure reads
  // e?.message and e?.name; without the `?.` the handler throws where the card
  // promised a failure to read.
  const real = globalThis.fetch
  globalThis.fetch = async () => {
    throw null
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(u.error, "用量查询失败", `usage: ${u.error}`)
    assert.equal(u.signIn, "")
    const c = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(c.outcome, "failed")
    assert.equal(c.message, "签到失败")
  } finally {
    globalThis.fetch = real
  }
})

test("a host with no auth.set still gets its check-in, with the name simply not written", async () => {
  // `!client?.auth?.set` is the guard for a client that cannot write: the
  // host passes a client, not necessarily one with every method. Read as
  // `client?.auth.set`, a client without auth throws on `.set`, and the
  // check-in reports a TypeError instead of claiming. The fixtures that pin
  // the guard's own edges are `{ auth: {} }` (auth there, set not) and
  // `{ auth: { set: 1 } }` (set not callable): both must count as "cannot
  // write" and be walked past — read as `!client?.auth`, the first one calls
  // a non-function and the check-in fails.
  const dir = tmpDir("msmoli-noset-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    for (const client of [{}, { app: {} }, { app: { log: () => {} } }, { auth: {} }, { auth: { set: 1 } }]) {
      const p = await MsmoliPlugin({ directory: dir, client })
      await withFetch(
        {
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "小明" } } },
        },
        async () => {
          const c = await p.auth.checkin(async () => ({ type: "api", key: "ms-noset-0000-0000-000000000009" }))
          assert.equal(c.outcome, "done", `a client without auth.set is not a failed check-in: ${c.message}`)
        },
      )
      // and no doomed write is attempted: the guard returns before the call,
      // so the catch's warn log never fires. Dropped, every check-in on such a
      // host writes a spurious "account name not written back: … is not a
      // function" into magpie's log — a failure report for a client that
      // simply was never able to write.
      const logs = []
      const withLog = await MsmoliPlugin({ directory: dir, client: { ...client, app: { log: (o) => logs.push(o) } } })
      await withFetch(
        {
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "小红" } } },
        },
        async () => {
          await withLog.auth.checkin(async () => ({ type: "api", key: "ms-noset-0000-0000-000000000009" }))
        },
      )
      assert.equal(logs.length, 0, `no write was attempted, so nothing may be logged: ${JSON.stringify(logs)}`)
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a write that never lands does not hold the answer", { timeout: 10000 }, async (t) => {
  // the host's auth.set takes plugin-auth.json's lock and can wait ~20s for
  // it (host.js's lockAuth). The answer is already computed by then, and a
  // check-in round serves every provider under one two-minute budget, so the
  // wait is capped: past WRITE_WAIT_MS the hook answers and the write is left
  // behind.
  if (!withMockTimers(t)) return
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] })
  } catch {
    t.mock.timers.enable(["setTimeout"])
  }
  const dir = tmpDir("msmoli-writecap-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const real = globalThis.fetch
  // a token nothing else in the suite uses: the name cooldown (named) is
  // keyed by token and survives between runs, and a token it still holds
  // would skip the write this test is about
  const token = `ms-writecap-${process.pid}-${Date.now()}`
  const key = async () => ({ type: "api", key: token })
  let reached
  const blocked = new Promise((r) => {
    reached = r
  })
  try {
    const p = await MsmoliPlugin({
      directory: dir,
      client: {
        auth: {
          set: () => {
            reached()
            return new Promise(() => {})
          },
        },
        app: { log: () => {} },
      },
    })
    globalThis.fetch = fakeFetch({
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day()], total: 1 } },
      },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "小明" } } },
    })
    const run = p.auth.checkin(key)
    await blocked
    // let the hook reach its wait on that never-settling write
    await new Promise((r) => setImmediate(r))
    t.mock.timers.tick(3000)
    const r = await run
    assert.equal(r.outcome, "done", `the answer does not wait on a locked store: ${JSON.stringify(r)}`)
  } finally {
    globalThis.fetch = real
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a write that fails after the cap is still reported and retried", { timeout: 10000 }, async (t) => {
  // The cap must not turn a failed write into a silent one: the name is put
  // back so the next ask tries again, and the reason reaches the log. Left
  // unhandled, the one-hour name cooldown would swallow the retry and the card
  // would keep the key's tail with nothing said.
  if (!withMockTimers(t)) return
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] })
  } catch {
    t.mock.timers.enable(["setTimeout"])
  }
  const dir = tmpDir("msmoli-latefail-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const real = globalThis.fetch
  const token = `ms-latefail-${process.pid}-${Date.now()}`
  const logs = []
  let attempts = 0
  let rejectIt
  let reached
  let waiter = null
  const blocked = new Promise((r) => {
    reached = r
  })
  const nextAttempt = () => new Promise((r) => (waiter = r))
  try {
    const p = await MsmoliPlugin({
      directory: dir,
      client: {
        auth: {
          set: () => {
            attempts += 1
            reached()
            if (waiter) waiter()
            return new Promise((_, reject) => {
              rejectIt = reject
            })
          },
        },
        app: { log: (o) => logs.push(o.body.message) },
      },
    })
    globalThis.fetch = fakeFetch({
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day()], total: 1 } },
      },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "小明" } } },
    })
    const run = p.auth.checkin(async () => ({ type: "api", key: token }))
    await blocked
    await new Promise((r) => setImmediate(r))
    t.mock.timers.tick(3000)
    assert.equal((await run).outcome, "done")
    rejectIt(new Error("lock timed out"))
    for (let i = 0; i < 20; i++) await Promise.resolve()
    assert.equal(logs.length, 1, `the late failure is logged exactly once: ${JSON.stringify(logs)}`)
    assert.match(logs[0], /account facts not written back/)

    // and the cooldown was released, so a second ask tries again
    const again = nextAttempt()
    const second = p.auth.checkin(async () => ({ type: "api", key: token }))
    await Promise.race([again, new Promise((r) => setTimeout(r, 0))])
    await new Promise((r) => setImmediate(r))
    assert.equal(attempts, 2, "the next ask tried the write again")
    t.mock.timers.tick(3000)
    await second
  } finally {
    globalThis.fetch = real
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a write that rejects after the cap is not an unhandled rejection", { timeout: 10000 }, async (t) => {
  // once the hook stops waiting, the write's own rejection has no awaiter;
  // without the handler attached before the race it surfaces as an unhandled
  // rejection — which magpie's host turns into a crash report for a plugin
  // that did nothing wrong.
  if (!withMockTimers(t)) return
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] })
  } catch {
    t.mock.timers.enable(["setTimeout"])
  }
  const dir = tmpDir("msmoli-writecapreject-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const real = globalThis.fetch
  const token = `ms-writecaprej-${process.pid}-${Date.now()}`
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(e)
  process.on("unhandledRejection", onUnhandled)
  let rejectIt
  let reached
  const blocked = new Promise((r) => {
    reached = r
  })
  try {
    const p = await MsmoliPlugin({
      directory: dir,
      client: {
        auth: {
          set: () => {
            reached()
            return new Promise((_, reject) => {
              rejectIt = reject
            })
          },
        },
        app: { log: () => {} },
      },
    })
    globalThis.fetch = fakeFetch({
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day()], total: 1 } },
      },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "小明" } } },
    })
    const run = p.auth.checkin(async () => ({ type: "api", key: token }))
    await blocked
    await new Promise((r) => setImmediate(r))
    t.mock.timers.tick(3000)
    const r = await run
    assert.equal(r.outcome, "done")
    // the write fails after the hook has answered
    rejectIt(new Error("lock timed out"))
    for (let i = 0; i < 20; i++) await Promise.resolve()
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(unhandled, [], "a late write failure is handled, not thrown into the host")
  } finally {
    process.off("unhandledRejection", onUnhandled)
    globalThis.fetch = real
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("an alias set while the hook ran is not written over", async () => {
  // The write decides `wantName` from a read taken at the start, then re-reads
  // the sign-in (readBase) as the last thing before writing. `providers.json`
  // is hot, so a user aliasing the account between those reads had the alias
  // ignored: the nickname went over it and the card lost the user's name.
  // getAuth is called three times on this path — the hook's own read, the one
  // rememberAccountFields opens with, and readBase's last look — so the alias
  // is written on the third, which only the re-decision can see.
  const dir = tmpDir("msmoli-alias-race-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "msmoli" }] }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const token = "ms-rename-0000-0000-000000000001"
    const label = "API key …0001"
    let reads = 0
    const getAuth = async () => {
      reads += 1
      if (reads === 3) {
        writeFileSync(
          join(dir, "providers.json"),
          JSON.stringify({ providers: [{ id: "msmoli", accountNames: { [label.toLowerCase()]: "用户自己起的名字" } }] }),
        )
      }
      return { type: "api", key: token }
    }
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: (o) => (writes.push(o), Promise.resolve()) }, app: { log: () => {} } } })
    await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "server-nickname" } } },
      },
      async () => {
        const c = await p.auth.checkin(getAuth)
        assert.equal(c.outcome, "done", JSON.stringify(c))
      },
    )
    assert.equal(reads >= 3, true, `readBase did not run: ${reads} reads`)
    for (const w of writes) {
      assert.notEqual(w.body?.accountId, "server-nickname", `the alias was written over: ${JSON.stringify(w.body)}`)
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the nickname is written back before the hook answers", async () => {
  // rememberAccountFields is awaited on both paths: the host labels the account
  // by the accountId, and a write that is still in flight when the card is
  // answered has not landed anywhere yet. Dropped, the check-in answers first
  // and the write races it — on a host that closes the plugin the moment the
  // answer is in, it never lands at all.
  const dir = tmpDir("msmoli-awaitset-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const client = {
      auth: {
        set: (o) =>
          new Promise((resolve) => {
            setTimeout(() => {
              writes.push(o)
              resolve()
            }, 5)
          }),
      },
      app: { log: () => {} },
    }
    const p = await MsmoliPlugin({ directory: dir, client })
    await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 300 } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "小明" } } },
      },
      async () => {
        const c = await p.auth.checkin(async () => ({ type: "api", key: "ms-await-0000-0000-000000000001" }))
        assert.equal(c.outcome, "done")
        assert.equal(writes.length, 1, "the write must have landed by the time the hook answers")

        // the other path: a check-in whose write failed leaves the name known
        // and the token unwritten, and the next usage retries it. That retry
        // is awaited too — the card must not be answered ahead of it.
        let failNext = true
        client.auth.set = (o) =>
          new Promise((resolve, reject) => {
            setTimeout(() => {
              if (failNext) {
                failNext = false
                reject(new Error("host busy"))
              } else {
                writes.push(o)
                resolve()
              }
            }, 5)
          })
        const p2 = await MsmoliPlugin({ directory: dir, client })
        const c2 = await p2.auth.checkin(async () => ({ type: "api", key: "ms-await-0000-0000-000000000002" }))
        assert.equal(c2.outcome, "done", `the failed write is not a failed check-in: ${c2.message}`)
        assert.equal(writes.length, 1, "the failed write left nothing behind")
        const before = writes.length
        const u = await p2.auth.usage(async () => ({ type: "api", key: "ms-await-0000-0000-000000000002" }))
        assert.equal(u.error, undefined, `usage should read: ${u.error}`)
        assert.equal(writes.length, before + 1, "the retried write must have landed by the time usage answers")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a write-back that never settles does not cool the retry for an hour", { timeout: 20000 }, async () => {
  // The host's auth.set can hang on its store lock. The hook caps that wait,
  // and the cap's own comment says a locked store must not cost an hour of
  // the nickname's cooldown. It did: the capped wait ended as a RESOLVE, so
  // the failure path never ran, the cooldown stayed set, and the next ask in
  // the same process skipped the write it had promised to retry.
  const dir = tmpDir("msmoli-pendwrite-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  process.env.MAGPIE_MSMOLI_CONFIG = join(dir, "msmoli.json")
  const token = "ms-pendwrite-0000-0000-0000-000000000101"
  let calls = 0
  const client = {
    auth: { get: () => Promise.resolve({ type: "api", key: token }), set: () => { calls += 1; return new Promise(() => {}) } },
    app: { log: () => {} },
  }
  try {
    const p = await MsmoliPlugin({ directory: dir, client })
    await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 300 } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "小明" } } },
      },
      async () => {
        const c1 = await p.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(c1.outcome, "done", c1.message)
        assert.equal(calls, 1, "the first ask handed the name write to the host")
        const c2 = await p.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(c2.outcome, "done", c2.message)
        assert.equal(calls, 2, `a hung write proved nothing and must be tried again: ${calls} set() call(s)`)
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a slow name write cannot spend the usage read's budget", async () => {
  // The check-in's write waits until after its answer because the host's
  // auth.set can spend ~20s of its 25s on a lock (see the test above). The
  // usage hook retries a write the check-in failed, and that retry ran before
  // the two reads: a lock held for 30s turned a card whose numbers were one
  // request away into budget exhausted. The write belongs before the answer
  // — the
  // test above pins that — and after the reads.
  const real = Date.now
  let skew = 0
  Date.now = () => real() + skew
  const dir = tmpDir("msmoli-usagelock-")
  // the config lives in this test's own folder (window off, as the suite's
  // neighbors) rather than behind the shared MAGPIE_MSMOLI_CONFIG: a leak that
  // left the variable unset would otherwise put this test on the default
  // 08:30–10:00 window and turn the check-in's answer from inactive to failed
  // for a reason that is not its own.
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const token = "ms-usagelock-0000-0000-0000-000000000003"
  const writes = []
  let failNext = true
  const client = {
    auth: {
      set: async (o) => {
        if (failNext) {
          failNext = false
          throw new Error("host busy")
        }
        writes.push(o)
        skew += 30_000 // a lock held by another process, waited out synchronously
      },
    },
  }
  try {
    const p = await MsmoliPlugin({ directory: dir, client })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Data: { NickName: "Lock" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      },
      async () => {
        const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(c.outcome, "inactive", c.message)
        assert.equal(writes.length, 0, "the failed write left nothing behind")
        const u = await p.auth.usage(async () => ({ type: "api", key: token }))
        assert.equal(u.error, undefined, `the reads must not pay for the write: ${u.error}`)
        assert.equal(u.balance, "5 魔粒可用")
        assert.equal(writes.length, 1, "the retried write still lands before the answer")
      },
    )
  } finally {
    Date.now = real
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a body carrying both envelope spellings is read by the one ModelScope owns", async () => {
  // okOf reads `body.Code ?? body.code`: the capital-Code field is
  // ModelScope's own, and a body that carries both is read by it even when
  // its value is falsy. Read as `||`, a Code of 0 falls through to a
  // lowercase code of "200" and a contradictory answer passes for a success —
  // one field saying "no", the other "yes", and the plugin believing the one
  // the API does not use.
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { Code: 0, code: "200", data: { available_balance: 300 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.ok(u.error, `Code 0 is not a success: ${JSON.stringify(u)}`)
      assert.match(u.error, /余额查询失败/)
      assert.equal(u.balance, undefined, "a body whose Code says 0 is not a balance to show")
    },
  )
})

test("a timeout or a dead network is recognised however the runtime capitalises it", { timeout: 8000 }, async () => {
  // Both branches of saidFailure match a runtime's own wording with /i:
  // "Timeout" from a runtime that capitalises its sentences, and "Fetch
  // failed" from one that does the same with fetch's own error. The /i is the
  // only thing between the user and that runtime's English on the card, and
  // neither spelling was ever fed to it — every fixture words it in lower case.
  const real = globalThis.fetch
  try {
    for (const [text, want, why] of [
      ["Timeout", /请求超时（8 秒）/, "a capitalised timeout is still a timeout"],
      ["Fetch failed", /请求失败：网络不通、被代理拦截，或遇到了重定向/, "capitalised fetch wording is still the network"],
    ]) {
      globalThis.fetch = async () => {
        throw new Error(text)
      }
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.match(u.error ?? "", want, `${why}: ${JSON.stringify(u.error)}`)
    }
  } finally {
    globalThis.fetch = real
  }
})

test("a title and a nickname lose the padding around them before the card sees them", async () => {
  // text() trims after the control-character fold: a title the server padded,
  // or a nickname whose answer carried a stray space, otherwise lands on the
  // card still wearing it inside the parentheses and gets written back to
  // plugin-auth.json with the
  // padding still on — the account then reads "  alice  " in magpie's own UI.
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day({ title: "  首次  " })] } },
      },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "  alice  " } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.match(r.message, /（首次）/, `the title must arrive trimmed, not dropped: ${JSON.stringify(r.message)}`)
      assert.doesNotMatch(r.message, /（\s+首次\s+）/, `the title must arrive trimmed: ${JSON.stringify(r.message)}`)
    },
  )
})

test("a padded nickname is written back trimmed", async () => {
  // the same trim, on the other exit: what goes to auth.set is the account's
  // name in magpie's UI, and "  alice  " is not how a person writes it
  const dir = tmpDir("msmoli-padname-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const writes = []
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
    await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "  alice  " } } },
      },
      async () => {
        await p.auth.checkin(async () => ({ type: "api", key: "ms-padname-0000000" }))
      },
    )
    assert.deepEqual(writes.map((w) => w.body.accountId), ["alice"], "the name is written as a person writes it")
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test('"OFF" written with spaces around it is still off, not the default window', async () => {
  // a hand-edited config is exactly where padding turns up, and a value that
  // misses the off-test falls through to the window parser, which cannot read
  // it either — so it silently becomes 08:30-10:00 and claims at a time the
  // user did not name, from a setting that says "off".
  for (const off of ["  OFF  ", " off ", "\toff\n"]) {
    assert.equal(windowOf({ checkinWindow: off }), null, `${JSON.stringify(off)} turns the window off`)
  }
})

test("an account label with padding around it still finds the alias kept under it", async () => {
  // aliasOf keyed the lookup on `label.trim().toLowerCase()`: the label is the
  // accountId the host hands over, and a padded one that misses the trim finds
  // no alias — so the nickname is written over the name the user chose.
  const dir = tmpDir("msmoli-padalias-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({ providers: [{ id: "msmoli", accountNames: { "my label": "kept" } }] }),
    )
    const writes = []
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
    await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      async () => {
        await p.auth.checkin(async () => ({ type: "api", key: "ms-padalias-000000", accountId: "  my label  " }))
      },
    )
    assert.deepEqual(writes, [], "the user's alias was found, so nothing is written over it")
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a message naming two tokens has both of them masked", async () => {
  // tokenShaped carries /g because the mask is a replace: without it only the
  // first run is rewritten and the second is printed whole — the one promise
  // this tool makes about a token, broken by the message that names two.
  const dir = tmpDir("msmoli-twotok-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const t1 = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
    const t2 = "ms-zzzz9999-yyyy-8888-xxxx-777766665555"
    const p = await MsmoliPlugin({ directory: dir, client: {} })
    const fail = async () => {
      throw new Error(`no key ${t1} for provider; also saw ${t2}`)
    }
    for (const [what, said] of [
      ["usage", (await p.auth.usage(fail)).error],
      ["checkin", (await p.auth.checkin(fail)).message],
    ]) {
      assert.ok(!said.includes(t1), `${what}: the first token reached the card whole: ${JSON.stringify(said)}`)
      assert.ok(!said.includes(t2), `${what}: the second token reached the card whole: ${JSON.stringify(said)}`)
      assert.match(said, /ms-z…5555/, `${what}: the second token should be shown masked: ${JSON.stringify(said)}`)
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the card folds a kept seam against the next mask too", () => {
  // the same pair walk as the terminal's (see the terminal's test for the
  // shape): the card's fold pass matched a whole mask pair, so a kept bridge
  // carried its right mask away and the seam to a third mask stayed in the
  // clear
  const f = testables.seamMerge
  assert.equal(f("AbCd…1111 Wxyz…2222\nQqqq…3333"), "AbCd…1111 Wxyz…3333")
  assert.equal(f("AbCd…1111\nWxyz…2222\nQqqq…3333"), "AbCd…3333")
  assert.equal(f("ms-a…5555 ms-z…5555"), "ms-a…5555 ms-z…5555")
  // a mask whose head starts inside the previous mask's tail is still a
  // pair (see the terminal's test for the shape)
  assert.equal(f("RIc4…VEeJ…qwZX !\n GKVm…6b9z"), "RIc4…VEeJ…6b9z")
  assert.equal(f("AbCd…EfGh…IjKl !\n MnOp…QrSt"), "AbCd…EfGh…QrSt")
})

test("a nickname that is a middle slice of the token, or that carries it, is refused", async () => {
  // unusableName's piece test is `token.includes(name)` and its whole-token
  // test is `name.includes(token)`: both are contains, not prefixes. Read as
  // startsWith, a 24-character slice from the middle of the token is written
  // back as the account name, and so is a name with the token inside it — the
  // server is handed its own session back, once removed.
  const dir = tmpDir("msmoli-midname-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    // Two shapes, and each needs a token of its own length: the piece must be
    // under text()'s cut to 40 (a 39-character token leaves no room for a
    // carrying name), and a name that carries the token must fit in 40 too.
    // Each case also gets its own token, so the write-back is not skipped by
    // the module's own "named once" set.
    const long = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
    const middle = long.slice(6, 30)
    assert.ok(middle.length >= 20 && long.includes(middle), "a 24-character piece from the middle of the token")
    assert.ok(!long.startsWith(middle), "and not its front, so a prefix test cannot see it")
    const short = "ms-abcdefgh" // 11 characters: "key " + it still fits under 40
    for (const [token, nick, why] of [
      [long, middle, "a middle slice of the token is the token"],
      [short, "key " + short, "a name carrying the whole token is the token too"],
    ]) {
      assert.ok(nick.length <= 40, `${why}: the fixture must survive text()'s cut`)
      const writes = []
      const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
      await withFetch(
        {
          // unclaimed, so the touch runs and its nickname is what is judged:
          // a claimed day with a name already cached skips the touch
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
        },
        async () => {
          await p.auth.checkin(async () => ({ type: "api", key: token }))
        },
      )
      assert.deepEqual(writes, [], `${why}, so nothing is written back`)
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a nickname of only whitespace falls through to the Name behind it", async () => {
  // `named` tests `v.trim()`: a NickName of spaces is not a name, so the
  // `||` moves on to Name. Read as the bare string, "   " is truthy, wins the
  // `||`, and text() then trims it to "" — the account is left without the
  // name the server did send.
  const dir = tmpDir("msmoli-wsnick-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const writes = []
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
    await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "   ", Name: "alice" } } },
      },
      async () => {
        await p.auth.checkin(async () => ({ type: "api", key: "ms-wsnick-00000000" }))
      },
    )
    assert.deepEqual(writes.map((w) => w.body.accountId), ["alice"], "the name behind the blank nickname is the name")
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an amount with a third decimal rounds to two, it does not truncate", async () => {
  // yin exists because a sum in binary floating point lands on
  // 0.30000000000000004, and the card must read "0.3". Its Math.round is what
  // makes 0.125 into 0.13: as Math.floor it truncates every amount with a
  // third decimal — 0.125 reads 0.12, 0.335 reads 0.33, and the totals on the
  // card disagree with the ledger they came from.
  const dir = tmpDir("msmoli-yin-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const p = await MsmoliPlugin({ directory: dir, client: {} })
    for (const [amount, want] of [
      [0.125, "0.13"],
      [0.335, "0.34"],
    ]) {
      await withFetch(
        {
          "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 0 } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
            body: {
              success: true,
              data: {
                records: [{ gmt_created: today, type: "SPEND_CONFIRM", rule_key: "api_inference", model_tier: "a", total_amount: amount, count: 1 }],
              },
            },
          },
        },
        async () => {
          const r = await p.auth.usage(async () => ({ type: "api", key: "ms-test" }))
          assert.match(r.windows?.[0]?.display ?? "", new RegExp(`今日用 ${want.replace(".", "\\.")} `), `${amount} reads as ${want}: ${r.windows?.[0]?.display}`)
        },
      )
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the usage percentage rounds to two decimals on both denominators", async () => {
  // `used` is a percentage the card draws a bar from. Both branches round
  // (`Math.round(x * 10000) / 100`); as Math.floor they truncate: 2 of 3 spends
  // reads 66.66 instead of 66.67, and 2 used out of 201 earned reads 0.99
  // instead of a full 1. The two branches take different inputs, so each needs
  // its own arithmetic.
  const dir = tmpDir("msmoli-pct-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const p = await MsmoliPlugin({ directory: dir, client: {} })
    const cases = [
      // earned > 0: 2 used of 200 + 1 earned
      {
        claim: [day(), day({ rule_key: "aliyun_bindlogin", total_amount: 1 })],
        spends: [0, 2],
        available: 1,
        want: 1,
        why: "2 of 201 is a whole percent",
      },
      // earned == 0: the denominator is used + available
      {
        claim: [],
        spends: [2],
        available: 1,
        want: 66.67,
        why: "2 of 3 rounds up at the second decimal",
      },
      // the switch into that branch is `usedToday + available > 0`; as `> 1`
      // a fractional pair summing to exactly one credit falls through to 100%,
      // so half of a whole spent reads as everything spent
      {
        claim: [],
        spends: [0.5],
        available: 0.5,
        want: 50,
        why: "half of one 魔粒 is half, not all of it",
      },
    ]
    for (const c of cases) {
      const rows = [
        ...c.claim,
        ...c.spends.map((n, i) => ({ gmt_created: today, type: "SPEND_CONFIRM", rule_key: "api_inference", model_tier: `t${i}`, total_amount: n, count: 1 })),
      ]
      await withFetch(
        {
          "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: c.available } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: rows } } },
        },
        async () => {
          const r = await p.auth.usage(async () => ({ type: "api", key: "ms-test" }))
          assert.equal(r.windows?.[0]?.used, c.want, `${c.why}, not ${r.windows?.[0]?.used}`)
        },
      )
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a grant of one 魔粒 is today's grant, not a fall-back to the balance", async () => {
  // The denominator switches on `earnedToday > 0`. As `> 1` an exactly-one
  // grant falls through to the balance denominator, and one credit earned
  // and
  // one spent reads "used 0.4" — a rounding test whose smallest grant is 201
  // never reaches the switch's own boundary.
  const dir = tmpDir("msmoli-one-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const p = await MsmoliPlugin({ directory: dir, client: {} })
    const rows = [day({ total_amount: 1 }), spend(1)]
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 251.5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: rows } } },
      },
      async () => {
        const r = await p.auth.usage(async () => ({ type: "api", key: "ms-test" }))
        assert.equal(r.windows?.[0]?.used, 100, `one of one is all of it, not ${r.windows?.[0]?.used}`)
        assert.equal(r.windows?.[0]?.limit, 1, "the grant is the limit")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round twenty-six: the statement-level sweep ────────────────────────
// After a round that changed only expressions (operators, literals, method
// names, regex flags), this round changes whole statements: hollow out a
// one-line guard, drop a return's value, delete a bare call statement. Pinned
// below are the spots where the probes measured a real behaviour difference;
// the few judged equivalent are recorded in each case's comments.

test("a providers.json that parses to an empty object still takes the nickname", async () => {
  // aliasOf puts raw.providers into the candidate list; {} has no providers
  // key, so the list element is undefined. With `if (!Array.isArray(list))
  // continue` hollowed out, for...of over undefined immediately throws "list
  // is not iterable" and the whole check-in answers failed — the user did
  // nothing wrong and the network is fine, yet just because providers.json
  // happens to be an empty object the nickname can never be written back.
  const dir = tmpDir("msmoli-emptyobj-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  writeFileSync(join(dir, "providers.json"), "{}")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const token = "ms-emptyobj-0000-0000-0000-000000000028"
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
      },
      async () => {
        const r = await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(r.outcome, "done", `an empty object is a readable file with no alias: ${r.message}`)
        assert.equal(writes.length, 1, "the nickname is still written back")
        assert.equal(writes[0].body.accountId, "Mison")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a claim that landed is answered before the ledger is read a third time", async () => {
  // The second ledger read finds the grant and the answer is claimed. With
  // `if (daily) return …` hollowed out, the code reads a third time — the
  // grant has been written out and the check-in really did succeed, yet the
  // third read's failure flips this card from a claim of 200 credits to
  // failed. The host retries on failed, but what the user sees this round is
  // a false failure; the fact that the ledger has already been written does
  // not change because a re-read failed.
  let reads = 0
  const real = globalThis.fetch
  const grant = { gmt_created: today, type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 200, count: 1 }
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname + new URL(url).search
    if (path === "/api/v1/users/login/info") return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    reads += 1
    if (reads === 1) return reply({ body: { success: true, data: { records: [] } } })
    if (reads === 2) return reply({ body: { success: true, data: { records: [grant] } } })
    throw new Error("the third read fails")
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-thirdread" }))
    assert.equal(reads, 2, `two ledger reads decide the answer; the third buys nothing: reads=${reads}`)
    assert.equal(r.outcome, "claimed")
    assert.equal(r.credit, 200)
  } finally {
    globalThis.fetch = real
  }
})

test("a finished request leaves no timer armed behind it", async (t) => {
  // json() arms a limit on the whole request (the fetch and reading the
  // body) with setTimeout, and clears it with clearTimeout in finally. Delete
  // that statement and the timer is still pending after the request ends:
  // polling account by account, every timer holds the plugin's process for
  // the full TIMEOUT_MS before it is released. Counting with a timer probe is
  // steadier than counting getActiveResourcesInfo: node 24 works on this
  // machine and bun 1.4.3 reports an empty array; the probe first self-checks
  // that an armed timer is visible and skips when it is not, never passing
  // silently.
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const armed = new Set()
  const cleared = new Set()
  globalThis.setTimeout = (fn, ms, ...a) => {
    const h = realSet(fn, ms, ...a)
    armed.add(h)
    return h
  }
  globalThis.clearTimeout = (h) => {
    cleared.add(h)
    return realClear(h)
  }
  try {
    // self-check: only a timer the probe can see counts
    const probe = setTimeout(() => {}, 60000)
    const visible = armed.has(probe)
    clearTimeout(probe)
    armed.clear()
    cleared.clear()
    // a runtime where timers are invisible is skipped out loud: a silent
    // return looks just like a pass in CI
    if (!visible) return t.skip("this runtime's timers are not visible to the spy")

    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-timerleft" }))
        assert.ok(u.windows?.length, "the read succeeded, so the timeout was not the answer")
      },
    )
    assert.ok(armed.size > 0, "the request arms its own timeout; without one the answer would hang forever")
    const left = [...armed].filter((h) => !cleared.has(h))
    assert.equal(left.length, 0, `${left.length} of ${armed.size} timers left armed after the work is done`)
  } finally {
    globalThis.setTimeout = realSet
    globalThis.clearTimeout = realClear
  }
})

// cnDay is the Beijing date i days after the one the suite loaded on. The
// check-in target is a hash of the day, so a test about the day has to walk
// real dates rather than assume one.
const cnDay = (i) =>
  new Date(Date.parse(`${today}T00:00:00+08:00`) + i * 86400e3 + 8 * 3600e3).toISOString().slice(0, 10)

test("the request timer is armed with the request's whole budget", async (t) => {
  // json() arms a limit on the whole request (the fetch and reading the
  // body): setTimeout(…, budget). Miss the budget argument and the delay
  // becomes 0 — every request is cut off the moment it is sent, and the card
  // says it timed out after 1 second. The probe records the delay and fires
  // it for real at 0 ms, so the timeout wording is still exercised without
  // waiting the full 8 seconds.
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const realFetch = globalThis.fetch
  const delays = []
  globalThis.setTimeout = (fn, ms, ...a) => {
    delays.push(ms)
    return realSet(fn, 0, ...a)
  }
  try {
    // self-check: a runtime where the probe cannot see timers is skipped out
    // loud; a silent return looks like a pass in CI
    let seen = false
    const probe = setTimeout(() => {
      seen = true
    }, 60000)
    await new Promise((r) => realSet(r, 5))
    realClear(probe)
    if (!seen) return t.skip("this runtime's timers are not visible to the spy")
    delays.length = 0

    // a request that never answers on its own: only the timer ends it, the
    // way a real socket does when the signal aborts
    globalThis.fetch = (url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true })
      })
    const r = await withWindow(["08:30", "10:00"], `${today} 10:00:00`, () =>
      auth.checkin(async () => ({ type: "api", key: "ms-armedbudget-0000-0000-0000-0001" })),
    )
    assert.equal(r.outcome, "failed", "the request never answered")
    assert.match(r.message, /请求超时（8 秒）/, `the timeout says the budget it used: ${r.message}`)
    assert.ok(delays.length > 0, "a timer was armed at all")
    // The hook's own budget is armed too (25s): the first getAuth waits on the
    // host's lock, and that wait is this hook's time. Every other timer is a
    // request's 8s.
    assert.equal(delays.filter((ms) => ms === 25_000).length, 1, `the hook's budget is one timer: ${JSON.stringify(delays)}`)
    assert.ok(
      delays.filter((ms) => ms !== 25_000).every((ms) => ms === 8000),
      `every request is armed with the budget, not with no delay at all: ${JSON.stringify(delays)}`,
    )
  } finally {
    globalThis.setTimeout = realSet
    globalThis.clearTimeout = realClear
    globalThis.fetch = realFetch
  }
})

test("a control character in a name becomes a space, not the word undefined", async () => {
  // text() replaces a control character with a single space. Miss the
  // replacement string and String.replace writes the replacement result as
  // the literal "undefined" — the nickname is written back as
  // "Miundefinedson", and that is what shows on the card and in
  // plugin-auth.json alike.
  const dir = tmpDir("msmoli-cc-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mi\u0007son" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: "ms-ctrlchar-0000-0000-0000-000001" }))
        assert.equal(writes.length, 1, "the name is still a name worth writing back")
        assert.equal(writes[0].body.accountId, "Mi son")
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a server's own words are cut at the card's 120 characters", async () => {
  // saidOf truncates the server's message to 120: the card line cannot hold
  // more, and magpie renders the message verbatim. Drop this argument and the
  // cut-off falls back to cardText's default of 200, so a proxy error page of
  // two hundred characters is crammed whole into the card.
  const long = "x".repeat(200)
  const r = await withFetch(
    { "/openapi/v1/magicubes/transactions?page=1&page_size=50": { status: 500, body: { Message: long } } },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-longmsg-0000-0000-0000-0000001" })),
  )
  assert.equal(r.outcome, "failed")
  assert.ok(r.message.includes("x".repeat(120)), "the server's words survive up to 120 characters")
  assert.ok(!r.message.includes("x".repeat(121)), `the line stops at 120, not at the next cap: ${r.message.length}`)
})

test("the day's claim target moves with the date", async () => {
  // plan()'s target is the hash of "date + account": fixed for the same
  // account on the same day (the half-hourly re-ask has to line up),
  // different across days. Drop the day argument and the hash holds only the
  // account, so it claims at the same minute all year round.
  const seen = new Set()
  for (let i = 0; i < 12; i++) {
    await withWindow(["08:30", "10:00"], `${cnDay(i)} 00:00:00`, async () => {
      seen.add((await targetOf(auth.checkin)).text)
    })
  }
  assert.ok(seen.size > 1, `twelve days, one target minute: ${[...seen].join(", ")}`)
})

test("a nickname longer than 40 is cut before it is written back", async () => {
  // What is written back is the account name on magpie's card: anything past
  // forty characters does not fit on one line. Drop this argument and the
  // cut-off falls back to text's default of 120, and a long nickname
  // stretches the card to two lines.
  const dir = tmpDir("msmoli-nm40-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "n".repeat(60) } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      async () => {
        await withClient.auth.checkin(async () => ({ type: "api", key: "ms-nick40-0000-0000-0000-00000001" }))
        assert.equal(writes.length, 1)
        assert.equal(writes[0].body.accountId, "n".repeat(40))
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a ledger title in the day's list is cut at 40 characters", async () => {
  // Both paths put ledger titles on the card: when the day is already
  // claimed they list the page from before the trigger (beforeDaily), and
  // when the claim has just landed they list the rows the ledger grew
  // (gained). Titles in both places take a card line and are cut to 40; with
  // the cut-off back at 200, a long title squeezes the amount out.
  const claimed = await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day({ title: "t".repeat(60), total_amount: 200 })] } },
      },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-which40a-0000-0000-0000-00001" })),
  )
  assert.equal(claimed.outcome, "done", `the day was already claimed: ${claimed.message}`)
  assert.ok(claimed.message.includes("t".repeat(40)), "the title survives up to 40 characters")
  assert.ok(!claimed.message.includes("t".repeat(41)), `the title stops at 40: ${claimed.message.length}`)

  const realFetch = globalThis.fetch
  let reads = 0
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname
    if (path !== "/openapi/v1/magicubes/transactions") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "Mison" } } })
    }
    reads += 1
    // the first is the ledger before the trigger (empty), the third is after
    // the credit landed
    const records =
      reads === 1 ? [] : [day({ rule_key: "aliyun_bindlogin", title: "u".repeat(60), total_amount: 5 })]
    return reply({ body: { success: true, data: { records } } })
  }
  try {
    const gained = await auth.checkin(async () => ({ type: "api", key: "ms-which40b-0000-0000-0000-00001" }))
    assert.equal(gained.outcome, "claimed", `the grant landed: ${gained.message}`)
    assert.ok(gained.message.includes("u".repeat(40)), "the title survives up to 40 characters")
    assert.ok(!gained.message.includes("u".repeat(41)), `the title stops at 40: ${gained.message.length}`)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("once the budget is spent, the re-read is not sent", async () => {
  // Each request eats 13 seconds, so the 25-second budget runs out after the
  // second: the third ledger read (the confirmation that the credit landed)
  // must not be sent. Drop the deadline argument and it counts as Infinity,
  // so it goes out even with the budget spent — a request still hanging
  // after the hook has timed out.
  const realNow = Date.now
  const realFetch = globalThis.fetch
  let at = Date.parse(`${today}T10:00:00+08:00`)
  let calls = 0
  Date.now = () => at
  globalThis.fetch = async (url) => {
    calls += 1
    at += 13000
    const path = new URL(url).pathname
    if (path === "/api/v1/users/login/info") {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "Mison" } } })
    }
    return reply({ body: { success: true, data: { records: [] } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-budget-0000-0000-0000-000000001" }))
    assert.equal(r.outcome, "failed")
    assert.match(r.message, /预算已用完/, `the answer names the budget, not the network: ${r.message}`)
    assert.equal(calls, 2, "the third read is past the deadline and must not be sent")
  } finally {
    Date.now = realNow
    globalThis.fetch = realFetch
  }
})

test("the usage card's target moves with the date", async () => {
  // The claim time on the usage card (the "· HH:MM" line) uses the same
  // plan() as the check-in card. Drop day, and an account that did not claim
  // that day keeps showing the same instant on the card forever.
  const seen = new Set()
  for (let i = 0; i < 12; i++) {
    await withWindow(["08:30", "10:00"], `${cnDay(i)} 00:00:00`, async () => {
      await withFetch(
        {
          "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 0 } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        },
        async () => {
          const u = await auth.usage(async () => ({ type: "api", key: "ms-hintday" }))
          const m = /· (\d\d:\d\d) 领取/.exec(u.windows[0].display)
          assert.ok(m, `the hint is on the card: ${u.windows[0].display}`)
          seen.add(m[1])
        },
      )
    })
  }
  assert.ok(seen.size > 1, `twelve days, one target minute: ${[...seen].join(", ")}`)
})

test("a key that is not a string is no key, not the token 'null'", async () => {
  // rawKey once stringified whatever the store held: null / undefined fell
  // through `??` to "", but an array or a number was sent as a Cookie —
  // measured, `key: [token]` put the token on the wire and `key: 1234…` sent
  // the number. The host writes a string; anything else is a store this plugin
  // cannot read, and it is reported as such rather than sent.
  for (const [key, want] of [
    [null, /没有登录信息/],
    [undefined, /没有登录信息/],
    [0, /无法识别/],
    [false, /无法识别/],
    [[`ms-arrayheld-0000-0000-0000-000000abcd`], /无法识别/],
    [1234567890123456, /无法识别/],
  ]) {
    const calls = []
    const realFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      calls.push(String(url))
      return reply({ body: { success: true, data: { records: [] } } })
    }
    try {
      const r = await auth.checkin(async () => ({ type: "api", key }))
      assert.equal(r.outcome, "failed", `${JSON.stringify(key)} must not check in: ${r.message}`)
      assert.match(r.message, want, `the message names the reason for ${JSON.stringify(key)}: ${r.message}`)
      // the reason is the one that is true: a number or a list is not text at
      // all, so it cannot be "containing a space, a newline or a non-ASCII
      // character" — that copy is about a string the plugin cannot send
      if (typeof key !== "string" && key !== null && key !== undefined) {
        assert.doesNotMatch(r.message, /含空格、换行或非 ASCII/, `the wrong reason is named for ${JSON.stringify(key)}: ${r.message}`)
      }
      assert.equal(calls.length, 0, `nothing may be sent with ${JSON.stringify(key)}`)
    } finally {
      globalThis.fetch = realFetch
    }
  }
})

test("a response with no headers object is a length we do not know, not a crash", async () => {
  // readBounded reads the length with `res.headers?.get?.(...)`. A response
  // rewritten by a proxy, or built by the host's fetch implementation itself,
  // may have no headers object at all: `?.` reads undefined, the length lands
  // on NaN, and the body is still read to the end. Read as `res.headers.get`
  // it throws a TypeError, which saidFailure catches as a network failure
  // blocked by a proxy — a request that got an answer is reported as a
  // network fault.
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    status: 200,
    headers: undefined,
    body: {
      getReader() {
        let done = false
        return {
          async read() {
            if (done) return { done: true, value: undefined }
            done = true
            return { done: false, value: new TextEncoder().encode(JSON.stringify({ success: true, data: { records: [] } })) }
          },
          async cancel() {},
          releaseLock() {},
        }
      },
    },
    text: async () => JSON.stringify({ success: true, data: { records: [] } }),
  })
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-noheaders-0000-0000-0000-0000001" }))
    assert.equal(r.outcome, "inactive", `the body was read, not a network failure: ${r.message}`)
    assert.doesNotMatch(r.message, /网络不通|Cannot read/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("a login answer with no data still finishes the check-in", async () => {
  // dataOf's `?? {}`: login/info may return only a { Code: 200 }. Without
  // this default dataOf gives undefined, and `me.NickName` throws "Cannot
  // read properties of undefined" — a claim that already landed is caught as
  // failed. An empty object reads as no nickname, which is a normal
  // completion, not an unreadable answer.
  const r = await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-nodata-0000-0000-0000-00000001" })),
  )
  assert.equal(r.outcome, "done", `the claim landed despite the empty login: ${r.message}`)
  assert.equal(r.credit, 200)
})

test("a page one row the server counted twice does not make the page look short", async () => {
  // The dedupe keeps a repeated aggregate once — right — but the page's `total`
  // was printed beside the page as the server sent it, duplicates included.
  // Comparing the deduped length against it made the page short of its own
  // total: the walk never proved the end, and an unclaimed day answered
  // `failed / 账单读取不完整` before the touch — measured, zero login/info
  // requests, every ask, forever — while a claimed one printed "账单未读完，
  // 数字偏低" over a ledger it had finished.
  const dup = { id: 9, gmt_created: today, type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定登录", total_amount: 50, count: 1 }
  let touched = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("login/info")) touched += 1
    const body = u.includes("login/info")
      ? { success: true, data: { name: "alice" } }
      : { success: true, data: { records: [dup, dup], total: 2 } }
    return new Response(JSON.stringify(body), { status: 200 })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(touched, 1, `the touch never happened: ${JSON.stringify(r)}`)
    assert.notEqual(r.outcome, "failed", `a repeated row failed the day: ${JSON.stringify(r)}`)
    // the count is exact, not approximate: with one row more on the page's
    // total the deduped page does not account for it. A walk that counted the
    // duplicate twice (the mutation `firstDupes + 1`) calls this page
    // complete and settles the day — the fixture above could not tell, because
    // both counts cleared a total of 2.
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes("login/info")) touched += 1
      const body = u.includes("login/info")
        ? { success: true, data: { name: "alice" } }
        : { success: true, data: { records: [dup, dup], total: 3 } }
      return new Response(JSON.stringify(body), { status: 200 })
    }
    const short = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
    assert.equal(short.outcome, "failed", `a page short of its total must not settle: ${JSON.stringify(short)}`)
    assert.match(short.message, /账单/)
    assert.equal(touched, 1, "the short page must not reach the touch")
  } finally {
    globalThis.fetch = real
  }
})

test("a grant the first page carries twice is summed once", async () => {
  // The walk merges an aggregate that comes back on a LATER page with the copy
  // it already has, by the server's own id. The first page went in as it came,
  // so a page that repeated an id inside itself had both copies summed: one
  // 200 grant read as "今日已领取 400" on the card and doubled the usage
  // window's denominator.
  const row = { ...day({ total_amount: 200 }), id: "grant-a" }
  for (const fn of ["checkin", "usage"]) {
    const seen = await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 100 } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
          body: { success: true, data: { records: [row, row], total: 1 } },
        },
      },
      async () => auth[fn](async () => ({ type: "api", key: "ms-dupid-0000-0000-0000-0000001" })),
    )
    if (fn === "checkin") {
      assert.equal(seen.outcome, "done", JSON.stringify(seen))
      assert.equal(seen.credit, 200, `the same grant was counted twice: ${JSON.stringify(seen)}`)
      assert.doesNotMatch(seen.message, /每日签到 \+ 每日签到|注册并登录 \+ 注册并登录/, `the row was named twice: ${seen.message}`)
    } else {
      const shown = JSON.stringify(seen)
      assert.ok(!shown.includes('"limit":400'), `the window counted the row twice: ${shown}`)
    }
  }
})

test("an amount the ledger will not read does not un-claim a day already claimed", async () => {
  // The claimed branch sums today's daily rows, and one row whose amount
  // cannot be read made that sum throw — out into the hook's catch, which
  // answered `failed` for a day whose claim was sitting right there in the
  // same page. The host retries `failed` every half hour, so the card read
  // "check-in failed" all day. The claim is the fact; the amount is not.
  const good = day({ total_amount: 200 })
  const broken = day({ rule_key: "aliyun_bindlogin", total_amount: null, title: "绑定阿里云账号" })
  const r = await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [good, broken] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-badamt-0000-0000-0000-00000001" })),
  )
  assert.equal(r.outcome, "done", `an unreadable row took the claim with it: ${JSON.stringify(r)}`)
  assert.doesNotMatch(r.message, /账单格式不认识/, `the parser's sentence reached the card: ${r.message}`)
})

test("a ledger row with no title is not named on the card", async () => {
  // cardText's `String(value ?? "")`: a missing or null title reads as the
  // empty string and the card writes only the amount, listing no
  // "(undefined)". A title of 0 / false is listed as it is — "(0)" is that
  // row's real title, not absence; `||` would swallow them into a bare amount.
  for (const [title, want] of [
    [undefined, "今日已领取 200 魔粒"],
    [null, "今日已领取 200 魔粒"],
    [0, "今日已领取 200 魔粒（0）"],
    [false, "今日已领取 200 魔粒（false）"],
  ]) {
    const row = day()
    if (title === undefined) delete row.title
    else row.title = title
    const r = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [row] } } },
        // the already-claimed branch still has to read login/info for the
        // nickname: without it this would be a 404, and the assertion would
        // pin on a login-endpoint failure, nothing to do with title
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
      },
      async () => auth.checkin(async () => ({ type: "api", key: "ms-notitle-0000-0000-0000-00000042" })),
    )
    assert.equal(r.outcome, "done")
    assert.equal(r.message, want, `title=${JSON.stringify(title)}`)
  }
})

test("a data field that is an empty string is not shifted to the other spelling", async () => {
  // dataObjectOf's `body?.data ?? body?.Data`: `??` only looks at the second
  // spelling when data is nullish, while `||` switches over even on an empty
  // data. ModelScope has both spellings (the ledger uses data, login uses
  // Data); with `||` an empty-string data switches over to Data.records — a
  // genuine no-data answer read as not in the active range.
  const r = await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: "", Data: { records: [] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-dblspell-0000-0000-0000-000000001" })),
  )
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /账单格式不认识：没有 data/, r.message)
})

test("a ledger page with no readable row is refused, not read as an empty day", async () => {
  // recordsOf's third shape: records is a list, but nothing in it is a row
  // (a number, an object with neither gmt_created nor type). Read as an
  // empty ledger it would settle the day as inactive beside rows it could
  // not read; the answer is a failure the host retries.
  await withWindow(false, `${today} 09:00:00`, async () => {
    const r = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [17, {}] } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      async () => auth.checkin(async () => ({ type: "api", key: "ms-norow-0000-0000-0000-000000000001" })),
    )
    assert.equal(r.outcome, "failed", JSON.stringify(r))
    assert.match(r.message, /账单格式不认识：records 里没有可读的行/, r.message)
  })
})

test("the plugin builds without an input object", async () => {
  // MsmoliPlugin's `input?.directory` / `input?.client`: a call with no
  // argument (an older host, or a shell that calls it right after import)
  // should build a plugin with no directory and no client, each field taking
  // its default. Read as `input.directory` it throws a TypeError in the
  // factory and the whole plugin fails to load — the host logs one line and
  // nothing appears on the card.
  for (const arg of [undefined, {}, null]) {
    const hooks = await MsmoliPlugin(arg)
    assert.equal(typeof hooks.auth.checkin, "function", `input=${JSON.stringify(arg)}`)
    assert.equal(hooks.auth.provider, "msmoli")
  }
})

// ── Round thirty: the fix batch after the full-dimension review (finite but
// huge numbers, truncated echoes, titles across several rows under one key,
// whether the client can write) ─────────────────────────────────────

test("a finite amount too large to render is refused, not turned into Infinity", async () => {
  // Number.isFinite lets 1e307 through: it is finite, but yin's ×100
  // overflows to Infinity and the card would write an Infinity balance — an
  // unreadable response drawn as a definite number. The rule that unreadable
  // means failure has to cover finite but beyond the displayable range.
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: "1e307" } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-huge-bal" }))
      assert.match(u.error ?? "", /不是数字|没有 available_balance/, `a finite overflow is still unreadable: ${u.error}`)
      assert.ok(!u.windows, "no card is built from a balance we cannot render")
    },
  )
  // the same door over a ledger row
  const row = day({ total_amount: "1e307" })
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [row] } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-huge-row" }))
      assert.match(ledgerFailure(u), /total_amount 不是数字/)
    },
  )
  // and the check-in, whose credit is summed the same way
  const r = await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [row] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-huge-chk" })),
  )
  // the row is a claim already on the page: done with the amount unsaid, not
  // failed (see the test above for why)
  assert.equal(r.outcome, "done", `an unreadable amount on a claimed day: ${r.message}`)
  assert.match(r.message, /到账金额读不出来/)
})

test("a sum that overflows only after adding is refused too", async () => {
  // Each row on its own is readable (1e306 times 100 is still finite), but
  // the two together cross the threshold and yin overflows at the summing
  // step. The guard has to sit on yin (the sum) as well as on amountOf (one
  // row).
  const rows = [
    day({ total_amount: 1e306 }),
    day({ rule_key: "aliyun_bindlogin", title: "绑定", total_amount: 1e306 }),
  ]
  await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 0 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: rows } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-sum-over" }))
      assert.match(ledgerFailure(u), /金额超出可显示范围|不是数字/, `a sum we cannot render is a failure: ${JSON.stringify(u.windows)}`)
    },
  )
})

test("a percentage that overflows is left unsaid, not shown as not-started", async () => {
  // Both quantities are readable, but their ratio can be large enough to
  // overflow at ×10000. The host reads a non-finite used as 0 (num only
  // accepts finite numbers), so almost-all-used-up is drawn as untouched.
  // When it cannot be computed, omit used (the host reads that as not
  // stated); the text line still writes the real quantities.
  const rows = [day({ total_amount: 0.5 }), spend(1e305)]
  const u = await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 0 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: rows } } },
    },
    async () => auth.usage(async () => ({ type: "api", key: "ms-pct-over" })),
  )
  assert.equal(u.error, undefined, "the numbers themselves are readable")
  const w = u.windows[0]
  assert.equal(w.used, null, `an unrenderable share is omitted, not 0: ${w.used}`)
  assert.match(w.display, /今日用 1e\+305 \/ 领 0\.5/, "the amounts are still shown")
})

test("a rule whose first row has no title is still named by a later row", async () => {
  // The ledger aggregates by (day, type, rule_key, model_tier), so one key
  // can have several rows. Taking the first row's title, if that row happens
  // to be the one the server left untitled, writes the claim's information
  // as "+50" and drops the name entirely — while another row plainly carries
  // the name.
  const gained = [
    day({ rule_key: "aliyun_bindlogin", title: "", total_amount: 50 }),
    day({ rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 }),
  ]
  let reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    const p = u.pathname + u.search
    if (p === "/api/v1/users/login/info") return reply({ body: { Code: 200, Success: true, Data: { NickName: "Mison" } } })
    reads += 1
    return reply({ body: { success: true, data: { records: reads === 1 ? [] : gained } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-title-later" }))
    assert.equal(r.outcome, "claimed")
    assert.match(r.message, /绑定阿里云账号/, `the name must come from the row that has one: ${r.message}`)
    assert.doesNotMatch(r.message, /^领取 \d+ 魔粒：\+/, `no nameless entry: ${r.message}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a rule with no title on any row is shown by its amount alone", async () => {
  // When no row has a name, the information reads "+100" and not " +100" —
  // no blank slot in front.
  const gained = [day({ rule_key: "aliyun_bindlogin", title: "", total_amount: 100 })]
  let reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const p = new URL(url).pathname + new URL(url).search
    if (p === "/api/v1/users/login/info") return reply({ body: { Code: 200, Success: true, Data: { NickName: "Mison" } } })
    reads += 1
    return reply({ body: { success: true, data: { records: reads === 1 ? [] : gained } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-title-none" }))
    assert.equal(r.outcome, "claimed")
    assert.match(r.message, /领取 100 魔粒：\+100/, `no leading space where the name would be: ${JSON.stringify(r.message)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a fragment of the token echoed back is masked, not just the whole one", async () => {
  // When the server (or the proxy in front of it) echoes the session it may
  // expose only the first half, the middle, or a prefixed fragment; that no
  // longer equals the token itself, and split() walks past it. cardText's
  // maskEchoes masks the fragment too, by "contiguous substring, length ≥
  // MIN_ECHO".
  const token = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  for (const [what, frag] of [
    ["中段", token.slice(6, 30)],
    ["尾段", token.slice(-16)],
    ["前段", token.slice(0, 18)],
  ]) {
    const r = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        "/api/v1/users/login/info": { body: { success: false, message: `bad session ${frag}, sign in again` } },
      },
      async () => auth.checkin(async () => ({ type: "api", key: token })),
    )
    assert.equal(r.outcome, "failed")
    assert.ok(!r.message.includes(frag), `${what}的片段回到了卡片上: ${r.message}`)
    assert.match(r.message, /ms-a…5555/, `${what}应被整串掩码替代: ${r.message}`)
  }
  // the same holds on the ledger-title path
  const frag = token.slice(6, 30)
  const row = { gmt_created: today, type: "EARN", rule_key: "daily_active", title: frag, total_amount: 200 }
  const r = await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [row] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: token })),
  )
  assert.ok(!r.message.includes(frag), `标题里的片段回到了卡片上: ${r.message}`)
})

test("a token-shaped run with a character outside the id alphabet is masked", async () => {
  // The old form /ms-[A-Za-z0-9][A-Za-z0-9-]{10,}/ missed characters such
  // as underscores, dots and tildes, while the plugin's SENDABLE allows them
  // (any printable ASCII will do). When a token that really carries an
  // underscore is echoed elsewhere, the shape rule cannot recognise it and
  // lets it through verbatim. The character set has to line up with SENDABLE.
  const foreign = "ms-other_key-1234-5678-9012"
  const r = await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      "/api/v1/users/login/info": { body: { success: false, message: `no key ${foreign} for provider` } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-session-0000-0000-0000-0000000001" })),
  )
  assert.ok(!r.message.includes(foreign), `带下划线的令牌形状没被认出来: ${r.message}`)
  assert.match(r.message, /ms-o…9012/, `它该按形状被掩码: ${r.message}`)
})

// ── Round thirty-one: the review batch (the proxy's errors, a fetch that
// does not listen to signal, echoes cut by invisible characters, the
// afternoon's inactive, the touch when already claimed, write-back timing
// and cooldown, the usage denominator) ───────────────────────────────

// withNameDir runs fn with a plugin that reads its config from a fresh folder
// (window off, no providers.json: aliasOf answers "no alias") and records what
// it writes back.
const withNameDir = async (prefix, fn) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  try {
    return await withDirectory(dir, async () => {
      const writes = []
      const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
      return await fn(p, writes, dir)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("a proxy that will not connect is named as the proxy, not as a timeout", async () => {
  // With a proxy configured magpie uses its own fetch; a proxy failure throws
  // an ordinary Error (Go's own words "proxyconnect tcp: …"), not a
  // TypeError: the card carries one plain English sentence; the i/o timeout
  // kind is taken by /timeout/ as a request timed out after 8 seconds, sending
  // the user to check the network.
  const real = globalThis.fetch
  try {
    for (const why of ["dial tcp 127.0.0.1:7890: i/o timeout", "dial tcp 127.0.0.1:7890: connect: connection refused"]) {
      globalThis.fetch = async () => {
        throw new Error(`proxyconnect tcp: ${why}`)
      }
      const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
      assert.match(u.error, /代理连不上/, `usage: ${u.error}`)
      assert.doesNotMatch(u.error, /超时|proxyconnect/, `usage: ${u.error}`)
      const c = await auth.checkin(async () => ({ type: "api", key: "ms-test" }))
      assert.equal(c.outcome, "failed")
      assert.match(c.message, /代理连不上/, `checkin: ${c.message}`)
    }
  } finally {
    globalThis.fetch = real
  }
})

test("a fetch that never listens to its signal still gives up at the cap", { timeout: 20000 }, async () => {
  // The host's proxy fetch dials CONNECT on its own timer and ignores the
  // signal the plugin passes in. On signal alone the hook waits on it forever:
  // the cap raced against the abort is what holds, whatever the fetch does.
  // A 60 ms deadline runs that same race on real timers (the mocked clock
  // cancelled on Node 18 — see the hang test).
  const real = globalThis.fetch
  globalThis.fetch = () => new Promise(() => {})
  try {
    const started = performance.now()
    await pinClock(() =>
      assert.rejects(json("https://modelscope.cn", "ms-test", "/openapi/v1/probe", Date.now() + 60), (e) => {
        assert.match(e.message, /请求超时/, JSON.stringify(e.message))
        return true
      }),
    )
    assert.ok(performance.now() - started < 5000, "the cap held")
  } finally {
    globalThis.fetch = real
  }
})
test("an echoed token cut by an invisible character is masked whole on the card", async () => {
  // maskEchoes finds fragments as contiguous substrings; a zero-width space
  // or \x01 cuts the echoed token into two pieces, the front piece under
  // MIN_ECHO; text() then turns that character into a space, and the front
  // piece of the token lands on the card. The exit with no token in hand
  // (hostText) is the same: once the shape is cut apart it is not recognised.
  const token = "ms-cut00000-1111-2222-3333-444455556666"
  for (const cut of ["​", "\x01", "﻿"]) {
    const echoed = `${token.slice(0, 11)}${cut}${token.slice(11)}`
    const u = await withFetch(
      { "/openapi/v1/magicubes/balance": { status: 500, body: { success: false, message: `bad session ${echoed}` } } },
      () => auth.usage(async () => ({ type: "api", key: token })),
    )
    assert.ok(!u.error.includes(token.slice(0, 11)), `${JSON.stringify(cut)}: ${u.error}`)
    assert.match(u.error, /bad session ms-c…6666/, `${JSON.stringify(cut)}: ${u.error}`)
    const h = await auth.usage(async () => {
      throw new Error(`no key ${echoed} for provider`)
    })
    assert.ok(!h.error.includes(token.slice(0, 11)), `hostText ${JSON.stringify(cut)}: ${h.error}`)
    assert.match(h.error, /no key ms-c…6666 for provider/, `hostText: ${h.error}`)
  }
  // a line break still ends a token: the line after it is not swallowed
  const two = await withFetch(
    { "/openapi/v1/magicubes/balance": { status: 500, body: { success: false, message: `${token}\nms-notatoken` } } },
    () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.match(two.error, /ms-c…6666 ms-notatoken/, two.error)
})

test("an afternoon inactive asks once more in half an hour, then settles", async () => {
  // From 12 o'clock the host settles an inactive as the day's outcome and
  // stops the tentative re-ask: in an afternoon window a ledger written a few
  // seconds late gets the day recorded as an account perhaps outside the
  // active range. The plugin asks for one re-ask half an hour later itself
  // via until; only one — an account really outside the range still has to be
  // settled that day.
  const empty = {
    "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
    "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: {} } },
  }
  await withWindow(false, `${today} 14:00:00`, async () => {
    const at = Date.now()
    const first = await withFetch(empty, () => auth.checkin(async () => ({ type: "api", key: "ms-afternoon-0001" })))
    assert.equal(first.outcome, "inactive")
    assert.equal(Date.parse(first.until), at + 30 * 60 * 1000, `until is half an hour on: ${first.until}`)
    assert.match(first.message, /半小时后再核对/)
    // an ask before the promised half hour — a manual "Check in now" — gets
    // the same promise, not the day's settlement: after noon the host stops
    // re-asking, and settling early would spend the only re-check
    const second = await withFetch(empty, () => auth.checkin(async () => ({ type: "api", key: "ms-afternoon-0001" })))
    assert.equal(second.outcome, "inactive")
    assert.equal(second.until, first.until, "an early ask repeats the promise")
    assert.match(second.message, /半小时后再核对/)
    const real = Date.now
    Date.now = () => real() + 31 * 60 * 1000
    try {
      const third = await withFetch(empty, () => auth.checkin(async () => ({ type: "api", key: "ms-afternoon-0001" })))
      assert.equal(third.outcome, "inactive")
      assert.equal(third.until, undefined, "past the promised moment the day settles")
      assert.match(third.message, /账号可能不在活动范围/)
    } finally {
      Date.now = real
    }
    // ...and once the grant is there, the same ask claims it
    const granted = {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: {} } },
    }
    const fourth = await withFetch(granted, () => auth.checkin(async () => ({ type: "api", key: "ms-afternoon-0001" })))
    assert.equal(fourth.outcome, "done")
  })
  // before noon the host's own provisional asks again: no until is said
  await withWindow(false, `${today} 11:59:00`, async () => {
    const r = await withFetch(empty, () => auth.checkin(async () => ({ type: "api", key: "ms-afternoon-0002" })))
    assert.equal(r.outcome, "inactive")
    assert.equal(r.until, undefined, "the host's provisional covers the morning")
  })
})

test("a day already claimed does not touch login/info again once the name is known", async () => {
  // Before 12 o'clock the host re-asks every half hour a done that never saw
  // a claim; with the touch ahead of the already-claimed check, every ask
  // records another login — an account claimed on the website picks up a
  // dozen extra logins in one morning.
  const token = "ms-claimedskip-0000-0000-000000000001"
  const responses = {
    "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
    "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Alice" } } },
  }
  const first = await withFetch(responses, async (fetch) => {
    const r = await auth.checkin(async () => ({ type: "api", key: token }))
    return { r, touched: fetch.calls.some((c) => c.includes("login/info")) }
  })
  assert.equal(first.r.outcome, "done")
  assert.ok(first.touched, "the first ask touches: the name is not known yet")
  const again = await withFetch(responses, async (fetch) => {
    const r = await auth.checkin(async () => ({ type: "api", key: token }))
    return { r, touched: fetch.calls.some((c) => c.includes("login/info")) }
  })
  assert.equal(again.r.outcome, "done")
  assert.equal(again.r.credit, 200)
  assert.equal(again.touched, false, "claimed and named: nothing left for the touch to do")
})

test("the name write-back waits for the answer, so its lock cannot spend the budget", async () => {
  // The host's auth.set takes the plugin-auth.json lock synchronously
  // (lockAuth, up to about 20 seconds while held). When the write-back is
  // wedged between the touch and the reconciliation, that wait counts against
  // the 25-second budget, and a check-in that already landed is answered
  // budget exhausted.
  const real = Date.now
  let skew = 0
  Date.now = () => real() + skew
  try {
    await withNameDir("msmoli-lockwait-", async (_, writes, dir) => {
      const order = []
      let txns = 0
      const real2 = globalThis.fetch
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname
        order.push(path)
        if (path.endsWith("login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "Lock" } } })
        txns++
        return reply({ body: { success: true, data: { records: txns === 1 ? [] : [day()] } } })
      }
      const client = await MsmoliPlugin({
        directory: dir,
        client: {
          auth: {
            set: async (o) => {
              order.push("auth.set")
              writes.push(o)
              skew += 30_000 // a lock held by another process, waited out synchronously
            },
          },
        },
      })
      try {
        const r = await client.auth.checkin(async () => ({ type: "api", key: "ms-lockwait-0000-0000-000000000001" }))
        assert.equal(r.outcome, "claimed", `the claim landed and is answered: ${r.message}`)
        assert.equal(writes.length, 1, "the name is still written back")
        assert.equal(order.at(-1), "auth.set", `the write comes after every read: ${order.join(" → ")}`)
      } finally {
        globalThis.fetch = real2
      }
    })
  } finally {
    Date.now = real
  }
})

test("a sign-in that lost its accountId gets the name again, after a cool-down", async () => {
  // The write-back record is a process-wide already-written flag: sign out
  // and back in with the same token and the new login has no accountId, yet
  // the plugin never writes again and the card keeps showing "API key …"
  // until magpie restarts. Changed to time-based: no rewrite within an hour,
  // then write again after that.
  const real = Date.now
  let skew = 0
  Date.now = () => real() + skew
  try {
    await withNameDir("msmoli-cooldown-", async (p, writes) => {
      const token = "ms-cooldown-0000-0000-000000000001"
      const responses = {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Bob" } } },
      }
      const ask = () => withFetch(responses, () => p.auth.checkin(async () => ({ type: "api", key: token })))
      await ask()
      assert.equal(writes.length, 1)
      await ask()
      assert.equal(writes.length, 1, "within the hour nothing is written again")
      skew += 61 * 60 * 1000
      await ask()
      assert.equal(writes.length, 2, "an hour on, a sign-in still without the name gets it again")
      assert.equal(writes[1].body.accountId, "Bob")
    })
  } finally {
    Date.now = real
  }
})

test("spending yesterday's leftover is not drawn as overspent while the balance holds", async () => {
  // The daily grant expires after 24 hours: one claimed yesterday at 15:00
  // only lapses today at 15:00. The denominator counts only today's claims,
  // so yesterday's 250 plus today's 250 with 300 used this morning is drawn
  // as a 120% overage with a balance of 200 beside it.
  const u = await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 200 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day(), day({ rule_key: "aliyun_bindlogin", total_amount: 50 }), spend(300)] } },
      },
    },
    () => auth.usage(async () => ({ type: "api", key: "ms-test" })),
  )
  const w = u.windows[0]
  assert.equal(w.amount, 300)
  assert.equal(w.limit, 250)
  assert.equal(w.used, 60, `300 of the 500 at hand today: ${w.used}`)
})

test("a body that never arrives and ignores the signal still gives up at the cap", { timeout: 20000 }, async () => {
  // the read is raced against the abort as the request is: a response whose
  // stream neither delivers nor listens held the hook past its cap. On real
  // timers at 60 ms (the mocked clock cancelled on Node 18 — see the hang test).
  const real = globalThis.fetch
  globalThis.fetch = async () => ({
    status: 200,
    headers: { get: () => null },
    body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {}, releaseLock() {} }) },
  })
  try {
    await pinClock(() =>
      assert.rejects(json("https://modelscope.cn", "ms-test", "/openapi/v1/probe", Date.now() + 60), (e) => {
        assert.match(e.message, /请求超时/, JSON.stringify(e.message))
        return true
      }),
    )
  } finally {
    globalThis.fetch = real
  }
})
test("a key echoed across a line break is still the key, and a shape does not run on past one", async () => {
  // maskEchoes recognises fragments of the real token: an echo cut in two by
  // a newline, neither half reaching MIN_ECHO, is still that token. The shape
  // test only recognises shapes and does not cross lines — crossing lines
  // would swallow the next line's characters into the mask.
  const token = "ms-split000-1111-2222-3333-444455556666"
  const u = await withFetch(
    { "/openapi/v1/magicubes/balance": { status: 500, body: { success: false, message: `a ${token.slice(0, 11)}\n${token.slice(11, 22)} b` } } },
    () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.ok(!u.error.includes(token.slice(0, 11)) && !u.error.includes(token.slice(11, 22)), `split echo leaked: ${u.error}`)
  const h = await auth.usage(async () => {
    throw new Error("ms-shortone\nabcdefghijklmnop end")
  })
  assert.match(h.error, /ms-shortone abcdefghijklmnop end/, `a short ms- word and the next line are not a token: ${h.error}`)
})

test("a body full of control characters is masked in one pass, not one pass per character", async () => {
  // Round thirty-one's code-point scan, on an invisible character, advanced
  // only the end and not the start; when no match could be assembled the
  // start moved only one step, so every position in a run of invisible
  // characters rescanned itself. 256 KiB of newlines (a proxy error page, a
  // server echo) takes minutes, and inside a 25-second-budget hook the host's
  // event loop stalls with it.
  const token = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  for (const ch of ["\n", "​", "\x01"]) {
    // cpu time, not wall: another process on the machine must not fail this
    const at = process.cpuUsage()
    const u = await withFetch(
      { "/openapi/v1/magicubes/balance": { status: 500, body: { success: false, message: `${ch.repeat(100_000)}${token}` } } },
      () => auth.usage(async () => ({ type: "api", key: token })),
    )
    const spent = process.cpuUsage(at)
    const ms = (spent.user + spent.system) / 1000
    assert.ok(ms < 5000, `${JSON.stringify(ch)}×100000 用了 ${Math.round(ms)}ms CPU：扫描又变成按位置重扫了`)
    assert.doesNotMatch(u.error, /ms-aaaa/, `${JSON.stringify(ch)}: 令牌没被掩掉`)
  }
})

test("masking a long echo keeps every character in place, invisible ones included", async () => {
  // Rebuilding character by character (rather than joining slices) is where
  // this goes wrong most easily: dropped invisible characters, merged line
  // structure, text one character short before or after the token — all of
  // them show up here.
  const token = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const cases = [
    ["all", `${token}`],
    ["framed", `a ${token} b`],
    ["zwsp", `a ${token.slice(0, 11)}​${token.slice(11)} b`],
    ["ctrl", `a ${token.slice(0, 11)}\x01${token.slice(11)} b`],
    ["lines", `x ${token.slice(0, 20)}\n${token.slice(20)} y`],
    ["three", `x ${token.slice(0, 11)}\n${token.slice(11, 22)}\x01${token.slice(22)} y`],
    ["twice", `${token} and ${token}`],
    ["space inside", `x ${token.slice(0, 11)} ${token.slice(11)} y`],
    ["short-run kept", `ms-dos and ${token.slice(0, 5)} tail`],
  ]
  for (const [name, msg] of cases) {
    const u = await withFetch(
      { "/openapi/v1/magicubes/balance": { status: 500, body: { success: false, message: msg } } },
      () => auth.usage(async () => ({ type: "api", key: token })),
    )
    const out = u.error
    assert.ok(!/ms-aaaa1111/.test(out), `${name}: 令牌前段漏了 ${out}`)
    // the text around it survives, read as one line by the card
    for (const keep of msg.replace(/[\p{Cc}\p{Cf}]/gu, " ").match(/[a-z]+/g) ?? []) {
      if (["ms", "aaaa", "bbbb", "cccc", "msdos"].includes(keep)) continue
      assert.ok(out.includes(keep), `${name}: 周围文字 ${keep} 丢了：${JSON.stringify(out)}`)
    }
  }
  // The space an echo was broken at is put back before the mask. Dropped, the
  // word before the echo joins the mask's front ("xms-a…5555 y").
  const broken = await withFetch(
    { "/openapi/v1/magicubes/balance": { status: 500, body: { success: false, message: `x ${token.slice(0, 11)} ${token.slice(11)} y` } } },
    () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.match(broken.error, /x ms-a…5555 y/, `回显前的空格被吞了: ${broken.error}`)
  const two = await withFetch(
    { "/openapi/v1/magicubes/balance": { status: 500, body: { success: false, message: `${token} and ${token}` } } },
    () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.match(two.error, /ms-a…5555 and ms-a…5555/, `两处各掩一次: ${two.error}`)
})

// ── Round thirty-four: other vendors' keys on the card ────────────────

// the longest contiguous substring that appears verbatim in the text; the 12
// shares mask's threshold
test("a full-width base64 key glued to a word is masked on the card", () => {
  // The b64 reading is ASCII's; a full-width key pasted beside a word stayed
  // one word to every wide reading and printed whole (measured 2026-12-05,
  // also on the card before the b64 reading existed). The run folds to the
  // same characters one-for-one and is read as its ASCII form.
  const key = "ＡｂＣｄ１２３４＋／ＥｆＧｈ５６７８＋／ＩｊＫｌ９０１２＝＝"
  for (const v of [key + "aaaa", "aaaa" + key]) {
    const out = testables.maskAll(v, true)
    assert.ok(out.includes("…"), `${JSON.stringify(v.slice(0, 20))} masked nothing: ${JSON.stringify(out.slice(0, 50))}`)
    assert.ok(!out.normalize("NFKC").toLowerCase().includes("abcd1234efgh"), `the body was left: ${JSON.stringify(out.slice(0, 50))}`)
  }
})

test("a base64 key with one '=' of padding and a plus seam is masked on the card", () => {
  // 23 data characters and a single "=" is valid base64 (24 is not always a
  // multiple of 4 with "=="; the last group can carry one). The b64 reading
  // asked every body for "==" as its padding evidence, so this padding shape
  // was read as text and the key printed whole on all four doors (measured
  // 2026-12-05; the released 0.3.0 card leaks the same text). The terminal
  // masks it. A "+" seam and the body ending at its "=" run are the
  // evidence instead — the same questions the terminal asks.
  const keys = ["AbCd1234+/EfGh5678+/IjKl9012=", "ＡｂＣｄ１２３４＋／ＥｆＧｈ５６７８＋／ＩｊＫｌ９０１２＝"]
  for (const key of keys) {
    for (const v of [key + "aaaa", "aaaa" + key]) {
      const out = testables.maskAll(v, true)
      assert.ok(out.includes("…"), `${JSON.stringify(v.slice(0, 24))} masked nothing: ${JSON.stringify(out.slice(0, 60))}`)
      assert.ok(!out.normalize("NFKC").toLowerCase().includes("abcd1234efgh"), `the body was left: ${JSON.stringify(out.slice(0, 60))}`)
    }
  }
})

test("a page whose plus marks sit at its head is read in bounded time on the card", { timeout: 120_000 }, () => {
  // The b64 reading walked from every mark to the run's end (and back to its
  // start): 4 000 marks at the head of a 200 KB run walked 800 million
  // characters and took 45 s of cpu (measured 2026-12-05). Every walk is
  // bounded by the body's own 256 characters, which the length check always
  // said it was.
  const cases = [
    "1" + "+".repeat(4096) + "a".repeat(200_000),
    "a1+".repeat(4096) + "a".repeat(200_000),
    "a".repeat(200_000) + "1" + "+".repeat(4096),
  ]
  for (const v of cases) {
    const started = process.cpuUsage()
    testables.maskAll(v, true)
    const spent = process.cpuUsage(started)
    const ms = (spent.user + spent.system) / 1000
    assert.ok(ms < 4000, `${JSON.stringify(v.slice(0, 8))}… took ${ms.toFixed(0)} ms of cpu`)
  }
})

test("ordinary text with a plus or an equals is not a base64 key on the card", () => {
  for (const v of [
    "foo+bar+baz+qux is a phrase",
    "the sum is 1+2+3+4+5",
    "call +1-555-123-4567 for help",
    "retry=true and debug=enabled",
    "https://h/v1?token=abc&x=1",
    // a character class's "/=" pairs are the class's idiom, not a key's
    // padding: the single-pad reading masked "[A-Za-z…9+/=_.-]" (measured on
    // this repository's own lines, 2026-12-05)
    "[A-Za-z0-9+/=_.-]",
    "[A-Za-z0-9+/=_-]",
    "if (!/^[A-Za-z0-9+/=_.-]+$/.test(cell)) break",
  ]) {
    assert.equal(testables.maskAll(v, true), v, `${JSON.stringify(v)} was masked: ${JSON.stringify(testables.maskAll(v, true))}`)
  }
  const path = "/keys/AbCd1234/+/EfGh56/78+/IjKl/9012=="
  assert.ok(testables.maskAll(path, true).startsWith("/keys/"), "the folder was taken")
  assert.equal((testables.maskAll(path, true).match(/…/g) ?? []).length, 1, "the path was masked twice")
})

test("a base64 key followed by a word or a page is masked on the card", () => {
  // maskKeys judges one word: "AbCd1234+/EfGh5678+/IjKl9012==aaaa" is one
  // word to it and no arm took it, so the card printed 30 characters of the
  // key while the terminal's b64 reading masked it whole. The same hole
  // appeared when a long word or page followed the key with a space.
  const key = "AbCd1234+/EfGh5678+/IjKl9012=="
  // the mask keeps the key's first and last four characters by design: what
  // must be gone is the body between them (longestKeptIn would read the
  // mask's own four plus the text after it as one untouched run)
  for (const tail of ["aaaa", " word", " word word", " word ".repeat(100), "a/1/".repeat(100)]) {
    for (const [where, v] of [["after", key + tail], ["before", tail + key]]) {
      const out = testables.maskAll(v, true)
      assert.ok(out.includes("…"), `${where} ${JSON.stringify(tail.slice(0, 20))} masked nothing`)
      assert.ok(!out.includes(key.slice(4, -4)), `${where} ${JSON.stringify(tail.slice(0, 20))} left the body: ${JSON.stringify(out.slice(0, 60))}`)
    }
  }
})

test("a base64 key cut by slashes with one '=' of padding is masked on the card", () => {
  // The path reading's frame guard turned away any "=" inside the span and
  // its b64 arm asked the body for "+" as well, so a valid single-padded
  // body cut into slash segments printed whole on the card while the
  // terminal masked it ("AbCd1234/EfGh5678/IjKl9012=aaaa", measured
  // 2026-12-05; the full-width spelling needed the fold reader too). A pad
  // between key characters is now the arm's evidence, and isKeyWord still
  // turns "name=value" chains away.
  for (const key of ["AbCd1234/EfGh5678/IjKl9012=", "ＡｂＣｄ１２３４／ＥｆＧｈ５６７８／ＩｊＫｌ９０１２＝"]) {
    for (const v of [key + "aaaa", "aaaa" + key]) {
      const out = testables.maskAll(v, true)
      assert.ok(out.includes("…"), `${JSON.stringify(v.slice(0, 24))} masked nothing: ${JSON.stringify(out.slice(0, 60))}`)
      assert.ok(!out.normalize("NFKC").toLowerCase().includes("abcd1234efgh"), `the body was left: ${JSON.stringify(out.slice(0, 60))}`)
    }
  }
})

test("a long full-width base64 body glued to a word is masked on the card", () => {
  // The fold reading's body window is the shape readers' 256 characters, and
  // a body past it is the long-base64 reading's own on the ASCII side — the
  // full-width spelling of the same body had no long reading and printed
  // whole beside a word (measured 2026-12-05). Past the window the run is
  // masked whole, as the terminal's long-base64 reading does.
  const fw = (s) => s.replace(/[A-Za-z0-9+/=_-]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xFEE0))
  const body = "AbCd1234+/".repeat(30) + "QrSt=="
  for (const v of ["aaaa" + fw(body), fw(body) + "bbbb", fw(body)]) {
    const out = testables.maskAll(v, true)
    assert.ok(out.includes("…"), `masked nothing: ${JSON.stringify(out.slice(0, 60))}`)
    assert.equal(leakOfKey(out, body), "", `the body was left: ${JSON.stringify(out.slice(0, 60))}`)
  }
})

test("a key pasted with an invisible character at its head or beside its pad is masked on the card", () => {
  // The card's GLUE and the terminal's are the same rule, and they shared its
  // two holes: an invisible character in FRONT of the copied key had nothing
  // key-shaped before it and the key printed whole behind it, and the Hangul
  // fillers (U+3164 and its three siblings, Unicode letters) were not in the
  // invisible class at all (measured 2026-12-05, maskAll and every door).
  const invis = [0x200b, 0xfeff, 0x00ad, 0x2060, 0x3164, 0x115f, 0x1160, 0xffa0].map((c) => String.fromCharCode(c))
  const body = "AbCd1234EfGh5678IjKl9012"
  const keys = ["AbCd1234+/EfGh5678+/IjKl9012==", "AbCd1234+/EfGh5678+/IjKl9012=aaaa", "AbCd1234/EfGh5678/IjKl9012=aaaa"]
  for (const inv of invis) {
    const hex = inv.codePointAt(0).toString(16)
    for (const key of keys) {
      for (const [tag, v] of [
        ["head", inv + key],
        ["head after a space", "value " + inv + key],
        ["head behind a frame", "(" + inv + key + ")"],
        ["inside the body", key.slice(0, 9) + inv + key.slice(9)],
        ["before the pad", key.replace("=", inv + "=")],
        ["after the pad", key.replace("=", "=" + inv)],
      ]) {
        const out = testables.maskAll(v, true)
        assert.equal(leakOfKey(out, body), "", `${tag} U+${hex} left key material: ${JSON.stringify(out.slice(0, 90))}`)
        assert.ok(out.includes("…"), `${tag} U+${hex} masked nothing: ${JSON.stringify(out.slice(0, 90))}`)
      }
    }
  }
})

test("a key cut by inline markup is masked piece by piece on the card", () => {
  // A value split by inline markup is one word to the word reading, and the
  // tags' own letters broke every shape question: the halves printed beside a
  // mask on every door (measured 2026-12-06). The tags are markup around one
  // key — the pieces joined answer the card's own b64 and path questions, and
  // each piece is masked where it stands, tags and their order kept.
  const body = "AbCd1234EfGh5678IjKl9012"
  const keys = ["AbCd1234+/EfGh5678+/IjKl9012==", "AbCd1234+/EfGh5678+/IjKl9012=aaaa", "AbCd1234/EfGh5678/IjKl9012=aaaa"]
  for (const key of keys) {
    for (const v of [
      "<b>" + key.slice(0, 12) + "</b><span>" + key.slice(12) + "</span>",
      "<code>" + key.slice(0, 8) + "</code><code>" + key.slice(8) + "</code>",
      "<em>" + key.slice(0, 14) + "</em> " + key.slice(14),
      "<tr><td>" + key.slice(0, 12) + "</td><td>" + key.slice(12) + "</td></tr>",
    ]) {
      for (const [door, out] of [
        ["maskAll", testables.maskAll(v, true)],
        ["cardText", testables.cardText(v)],
        ["hostText", testables.hostText(v)],
      ]) {
        assert.equal(leakOfKey(out, body), "", `${door} left key material: ${JSON.stringify(out.slice(0, 100))}`)
        assert.ok(out.includes("…"), `${door} masked nothing: ${JSON.stringify(out.slice(0, 100))}`)
      }
    }
  }
  // rich text around ordinary words keeps its markup and its words
  for (const v of ["<b>hello</b><i>world</i>", "<b>something</b> interesting", "<code>release</code> notes for everyone"])
    assert.equal(testables.maskAll(v, true), v, `ordinary markup was rewritten: ${JSON.stringify(v)} -> ${JSON.stringify(testables.maskAll(v, true))}`)
})

test("a key cut by a line break or a space is masked whole on the card", () => {
  // The join readings mask a "==" body across blanks (maskSpaced reads the
  // run), and the uncut single "=" families are maskB64Run's and pathKey's —
  // but a cut single "=" body is two words to every joiner and two pieces to
  // both readers, so the first half printed beside a mask over the second
  // (measured 2026-12-05: "AbCd1234+/Ef\nGh56…aaaa" on every door). The
  // chain of pieces is joined and handed to the two readers that own the
  // uncut form; only a body either of them masks is masked.
  const LF = String.fromCharCode(10)
  const body = "AbCd1234EfGh5678IjKl9012"
  const keys = ["AbCd1234+/EfGh5678+/IjKl9012==", "AbCd1234+/EfGh5678+/IjKl9012=aaaa", "AbCd1234/EfGh5678/IjKl9012=aaaa"]
  for (const key of keys) {
    for (const at of [8, 12, 16]) {
      for (const gap of [" ", LF, "  "]) {
        const v = key.slice(0, at) + gap + key.slice(at)
        for (const [door, out] of [
          ["maskAll", testables.maskAll(v, true)],
          ["cardText", testables.cardText(v)],
          ["hostText", testables.hostText(v)],
        ]) {
          assert.equal(leakOfKey(out, body), "", `${door} cut@${at} ${JSON.stringify(gap)} left key material: ${JSON.stringify(out.slice(0, 90))}`)
          assert.ok(out.includes("…"), `${door} cut@${at} ${JSON.stringify(gap)} masked nothing: ${JSON.stringify(out.slice(0, 90))}`)
        }
      }
    }
    // a body wrapped twice is the same key
    const triple = key.slice(0, 9) + " " + key.slice(9, 18) + " " + key.slice(18)
    for (const [door, out] of [
      ["maskAll", testables.maskAll(triple, true)],
      ["cardText", testables.cardText(triple)],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${door} triple-cut left key material: ${JSON.stringify(out.slice(0, 90))}`)
      assert.ok(out.includes("…"), `${door} triple-cut masked nothing: ${JSON.stringify(out.slice(0, 90))}`)
    }
  }
  // a frame in front of the value stays as written; the mask is the value's
  const framed = "token=AbCd1234+/Ef Gh5678+/IjKl9012=aaaa"
  const fout = testables.maskAll(framed, true)
  assert.ok(fout.includes("token="), `the frame was swallowed into the mask: ${JSON.stringify(fout)}`)
  assert.equal(leakOfKey(fout, body), "", `a framed cut left key material: ${JSON.stringify(fout)}`)
  // ordinary words around one blank are not a key, and stay as written
  for (const v of ["Documents Images", "the documentation covers everything", "src/components utils", "release notes for everyone"])
    assert.ok(!testables.maskAll(v, true).includes("…"), `an ordinary phrase was masked: ${JSON.stringify(v)} -> ${JSON.stringify(testables.maskAll(v, true))}`)
})

test("a bare key wrapped past two lines is one mask on the card", () => {
  // The card's run walk stopped at 96 characters ("a front-led run is the
  // exception"), so a wrapped key's pieces past the bound were read again on
  // their own: at 130 columns the tail printed thirteen characters whole, at
  // 139 and 33 eight or more folded ones, and the dotted JWT reading masked
  // the first line as a whole value before the line join could see the pair
  // (measured 2026-12-07 on 16ac80c). The bound is the CLI framed join's own
  // now — a key's length, 4096 — and a dotted prefix with key material on the
  // next line is left to the join.
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmaXh0dXJlIiwiZXhwIjoxNTE2MjM5MDIyfQ.c3ludGhldGljLWZpeHR1cmUtc2lnbmF0dXJlLW5vdC1hLWNyZWRlbnRpYWw"
  const bare = "AbCd1234EfGh5678IjKl9012MnOp3456".repeat(3)
  for (const [key, widths] of [
    [jwt, [30, 33, 40, 48, 60, 80, 92, 100, 120, 130, 139]],
    [bare, [24, 32, 48, 60, 72, 80]],
  ]) {
    for (const width of widths) {
      const v = key.match(new RegExp(`.{1,${width}}`, "g")).join("\n")
      for (const [door, out] of [
        ["maskAll", testables.maskAll(v, true)],
        ["cardText", testables.cardText(v)],
      ])
        assert.equal(leakOfKey(out, key), "", `${door} left a wrapped seam (width ${width}): ${JSON.stringify(out).slice(0, 120)}`)
    }
  }
  // prose wrapped the same way keeps its words
  const lines = ["the quick brown fox jumps over the lazy dog", "and runs away into the forest", "where it sleeps tonight"]
  assert.equal(testables.maskAll(lines.join("\n"), true), lines.join("\n"), "a wrapped sentence was rewritten")
  // a capitalised word on the line behind a masked key is the sentence's,
  // not the key's: the cross-line pairing joined it into the mask's own last
  // four until the round-2 review (measured 2026-12-07)
  const prose = "AbCd1234".repeat(12) + "AB+=\nFailed"
  const pout = testables.maskAll(prose, true)
  assert.ok(pout.includes("Failed"), `the sentence's word went into the mask: ${JSON.stringify(pout.slice(-30))}`)
  assert.ok(pout.includes("…"), `the key on the first line masked nothing: ${JSON.stringify(pout.slice(0, 20))}`)
  // the line's own punctuation and spacing before the break are read across
  // ("eyJ…hLW,\nNyZW…", "eyJ…hLW  \n  NyZW…"): the sep reading took the
  // first line as a whole value and the tail printed beside the mask — eight
  // characters of the signature at the seam (found by the round-2 review,
  // measured 2026-12-07)
  for (const gapKey of [jwt, "5f3a9c1e8b7d2460af12cd34ef56ab78".repeat(2), "AbCd1234+/EfGh5678/IjKl9012=="]) {
    for (const [gap1, gap2] of [[",", ""], ["  ", "  "], [",", "  "], [" ,", ""], [" .", ""], [" ;", "  "], ["!", ""], [" !", ""]]) {
      for (const width of [19, 30, 33, 48, 60, 92, 100, 120, 130, 139]) {
        const v = gapKey.match(new RegExp(`.{1,${width}}`, "g")).join(`${gap1}\n${gap2}`)
        for (const [door, out] of [
          ["maskAll", testables.maskAll(v, true)],
          ["cardText", testables.cardText(v)],
        ])
          assert.equal(leakOfKey(out, gapKey), "", `${door} left a seam across the line's own gap (${JSON.stringify(gap1 + "\n" + gap2)}, width ${width}): ${JSON.stringify(out).slice(0, 120)}`)
      }
    }
  }
  // a short head whose line's mark stands apart is still the key's first
  // piece: the cluster's material count measured to the mark's own end and
  // turned the whole wrap away, printing the head whole with ten folded
  // characters at its edge (found by the round-3 review, measured 2026-12-08)
  for (const head of ["AbCd1234Ef", "Xy9Zw8Vu7T"]) {
    for (const width of [20, 24, 28, 33]) {
      const v = head + " ,\n" + jwt.slice(0, 120).match(new RegExp(`.{1,${width}}`, "g")).join(" ,\n")
      const key = head + jwt.slice(0, 120)
      for (const [door, out] of [
        ["maskAll", testables.maskAll(v, true)],
        ["cardText", testables.cardText(v)],
      ])
        assert.equal(leakOfKey(out, key), "", `${door} left a short head at the seam (${head}, width ${width}): ${JSON.stringify(out).slice(0, 120)}`)
    }
  }
  // a plain word on the line behind a key is the sentence's: the dotted
  // reading's defer must ask the continuation for a digit or a capital, or
  // the line join reads the word into the mask's own last four ("value",
  // "unauthorized" — found by the round-2 review, measured 2026-12-07)
  const withText = testables.maskAll(`${jwt}\nvalue of the field`, true)
  assert.ok(withText.includes("value of the field"), `the sentence's word went into the mask: ${JSON.stringify(withText.slice(-40))}`)
  assert.ok(withText.includes("…"), `the key on the first line masked nothing: ${JSON.stringify(withText.slice(0, 20))}`)
  const wordFirst = testables.maskAll(`token: ${jwt.slice(0, 130)}\nunauthorized.`, true)
  assert.ok(wordFirst.includes("unauthorized."), `the sentence's word went into the mask: ${JSON.stringify(wordFirst.slice(-40))}`)
  // a short fragment past the break continues the key when the join still
  // reads as one key: "Qrstuv" and "Failed" have the same written shape, and
  // the prose break caught both — the first line was masked alone and the
  // seam kept ten contiguous characters ("5678Qrstuv", found by the round-3
  // review, measured 2026-12-08; the card had masked this whole until the
  // same round's cluster rewrite, and the lower-case piece was the same leak)
  for (const frag of ["Qrstuv", "qrstuv"]) {
    for (const v of [`AbCd1234EfGh5678\n${frag}`, `AbCd1234EfGh5678 ${frag}`]) {
      const key = `AbCd1234EfGh5678${frag}`
      for (const [door, out] of [
        ["maskAll", testables.maskAll(v, true)],
        ["cardText", testables.cardText(v)],
      ])
        assert.equal(leakOfKey(out, key), "", `${door} kept a fragment at the seam (${JSON.stringify(v)}): ${JSON.stringify(out)}`)
    }
  }
  // a short word past a chained key is prose: the chain up to it still has to
  // be read — leaving it whole printed thirteen characters of the key
  // (found by the round-2 review, measured 2026-12-07)
  const chained = testables.maskAll("AbCd1234+/EfGh5678 IjKl9012== the", true)
  assert.ok(chained.includes("the"), `the sentence's word went into the mask: ${JSON.stringify(chained)}`)
  assert.equal(leakOfKey(chained, "AbCd1234+/EfGh5678IjKl9012=="), "", `a chained key printed beside its prose tail: ${JSON.stringify(chained)}`)
})

test("a walk under the system temp folder is not read as a cut key on the card", () => {
  // The card's path reading joins a run of keyish segments the same way the
  // terminal's did: /var/folders/<xx>/<random>_…/T/ plus a mkdtemp name with
  // two case flips in it read as a display's cut and printed masked whole
  // (measured 2026-12-05). A cut inserts its separator at a fixed width, so
  // its interior pieces are that width; the one-character T is a path's own.
  for (const v of [
    "/var/folders/hq/q19jry150l16mrrbkh7wm0_m0000gn/T/msmoli-misdir-aAbSuN",
    "/var/folders/hq/q19jry150l16mrrbkh7wm0_m0000gn/T/msmoli-misdir-bSuN",
    "/var/folders/hq/q19jry150l16mrrbkh7wm0_m0000gn/T/",
    // a Windows profile folder is the same walk: no one-character segment,
    // so the CI runner's "RUNNER~1" spelling proves nothing, and the folder
    // chain printed masked until the folder gate — measured on 16ac80c,
    // 2026-12-07
    "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\msmoli-hdr-M6xLcI",
    "C:\\Users\\mison\\AppData\\Local\\Temp\\msmoli-hdr-M6xLcI",
    "C:\\Users\\alice\\AppData\\Local\\Temp\\msmoli-okid-4UPW",
    "magpie 配置目录：C:\\Users\\mison\\AppData\\Local\\Temp\\msmoli-hdr-M6xLcI",
  ])
    assert.equal(testables.maskAll(v, true), v, `masked a walk: ${JSON.stringify(testables.maskAll(v, true))}`)
  // a Windows app's package folder is the profile walk's own (see the
  // terminal's test for the family name's shape)
  for (const v of [
    "C:\\Users\\mison\\AppData\\Local\\Packages\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\LocalState\\settings.json",
    "magpie 读：C:\\Users\\mison\\AppData\\Local\\Packages\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\LocalState\\settings.json",
  ])
    assert.equal(testables.maskAll(v, true), v, `a package folder was masked: ${JSON.stringify(testables.maskAll(v, true))}`)
  // the card's path window yields on the same terms as the CLI's: only to a
  // vendor front it would read in a path and never with key material before
  // the front (see the terminal's test for the shapes)
  for (const v of [
    "/keys/aB3dE9fG/hI2jK8lM/sk-/nO4pQ6rS",
    "/keys/aB3dE9fG/hI2jK8lM/ghp_abcdefghijklmnopqrstuvwx",
    "/keys/aB3dE9fG/hI2jK8lM/ms-aBcD1234eFgH5678",
  ]) {
    const out = testables.maskAll(v, true)
    assert.ok(!out.includes("nO4pQ6rS"), `exposed the short front's body: ${JSON.stringify(out)}`)
    assert.ok(!out.includes("abcdefghijklmnopqrstuvwx"), `exposed the ghp_ body: ${JSON.stringify(out)}`)
    assert.ok(!out.includes("aBcD1234eFgH5678"), `exposed the ms- body: ${JSON.stringify(out)}`)
  }
  // a token an earlier reading already masked keeps its folders out of the
  // window, as on the CLI: the kept head is short, and re-reading the window
  // folded the path into a second mask (found by the round-6 review,
  // measured 2026-12-08)
  const kept = "C:\\Users\\mison\\AppData\\Local\\Temp\\msmoli-two-line-Al59bN\\ghs_abcd…wxyz"
  assert.equal(testables.maskAll(kept, true), kept, `the folders went into the mask: ${JSON.stringify(testables.maskAll(kept, true))}`)
  const tok = "ms-AbCd1234EfGh5678IjKl9012"
  const said = testables.cardText("无法写入 C:\\Users\\mison\\AppData\\Local\\Temp\\msmoli-two-line-Al59bN\\" + tok, tok)
  assert.ok(said.includes("\\AppData\\Local\\Temp\\msmoli-two-line-Al59bN\\"), `cardText folded the folders in: ${JSON.stringify(said)}`)
  assert.ok(!said.includes(tok), `cardText exposed the token: ${JSON.stringify(said)}`)
  // the display-cut keys the reading exists for keep their masks
  assert.ok(!testables.maskAll("/keys/wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", true).includes("wJalrXUtnFEMI/K7MDENG"), "the cut key went out")
  // ...including one whose only evidence is the seam flips of the cut
  for (const [v, key] of [["/keys/qHinlVuE/xd0AUVSy/JWn", "qHinlVuExd0AUVSyJWn"]]) {
    const out = testables.maskAll(v, true)
    assert.equal(leakOfKey(out, key), "", `a seam-flip cut key printed: ${JSON.stringify(out)}`)
    assert.ok(out.includes("…"), `a seam-flip cut key masked nothing: ${JSON.stringify(out)}`)
  }
  // ...and a vendor key at the end of the walk is the vendor reader's, not
  // the run's: the one-material gate let the run reading start at AppData and
  // take the folders into the mask with the token — the CI runner's
  // "RUNNER~1" spelling hid it behind "~", and a plain "mison" profile went
  // through on both doors (found by the round-3 review, measured 2026-12-08;
  // the pypi- and AKIA- families went the same way)
  for (const temp of ["C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\", "C:\\Users\\mison\\AppData\\Local\\Temp\\", "/var/folders/q3/k2j4r8/T/"]) {
    const sep = temp.endsWith("\\") ? "\\" : "/"
    for (const suffix of ["Al59bN", "iR5Sfv"]) {
      for (const tok of ["ghs_abcdefghijklmnopqrstuvwxyz012345", "AKIAABCD1234ABCD1234", "pypi-AgEIcHlwaS5vcmcabc123456789"]) {
        const keyed = `${temp}msmoli-two-line-${suffix}${sep}${tok}`
        const out = testables.maskAll(keyed, true)
        assert.ok(out.includes(`msmoli-two-line-${suffix}`), `the folders went into the card mask (${suffix}, ${tok.slice(0, 5)}): ${JSON.stringify(out)}`)
        assert.ok(!out.includes(tok), `the key printed whole on the card (${suffix}, ${tok.slice(0, 5)}): ${JSON.stringify(out)}`)
      }
    }
  }
})

test("a framed key wrapped past its prefix is folded across its wraps on the card", () => {
  // F1, round-47: the cluster walk skipped a covered cluster whole — the
  // frame's prefix ("token: ") had been masked by the cluster in front, and
  // the wrapped key's last short line ("JV_adQssw5c") printed whole (at
  // b980080 every width left an eight-character run in the clear).
  const JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
  for (const w of [19, 24, 30, 48]) {
    const v = "token: " + JWT.match(new RegExp(`.{1,${w}}`, "g")).join(" !\n")
    const out = testables.maskAll(v, true)
    assert.equal(leakOfKey(out, JWT), "", `card width ${w}: ${JSON.stringify(out)}`)
    // the continuation is masked, not dropped: the mask keeps the value's
    // last four characters (a covered cluster that emitted only its slice
    // deleted the wrapped tail from the card instead of masking it)
    assert.ok(out.includes("…sw5c"), `card width ${w} lost the key's tail: ${JSON.stringify(out)}`)
  }
})

test("a covered continuation extends the mask in front instead of starting its own", () => {
  // round-48: the covered cluster masked its continuation as a second mask,
  // and the two masks' kept ends sat four and four across the wrap's indent
  // (seamMerge's bridge bound is eight, the indent is nine) — eight
  // contiguous characters of the value in the clear. The continuation now
  // extends the mask in front (its head and tail are the value's own).
  const cases = [
    // the continuation walk swallowed "next" on the old tree too: the mask's
    // tail is that word, the prose behind it stays as written
    ["token: 9f8e7d6c5b4a39281706\n        f5e4d3c2b1a0\nnext line", "9f8e7d6c5b4a39281706f5e4d3c2b1a0", "…next"],
    ["token: release/v1.2/9f8e7d6c5b4a3928170\n        6f5e4d3c2b1a0 end", "9f8e7d6c5b4a39281706f5e4d3c2b1a0", "…b1a0"],
    ["token: 9f8e7d6c5b4a39281  \n        706f5e4d3c2b1a0 end", "9f8e7d6c5b4a39281706f5e4d3c2b1a0", "…b1a0"],
  ]
  for (const [v, secret, tail] of cases) {
    const out = testables.maskAll(v, true)
    assert.equal(leakOfKey(out, secret), "", `${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    assert.ok(out.includes(tail), `the value's tail is not kept: ${JSON.stringify(out)}`)
  }
})

test("a vendor key cut by its own slashes is masked to its end on the card", () => {
  // vendorSpanOf stops its span at the first "/" — VSPAN's alphabet has no
  // slash — so the key's tail stood printed: "ms-AbCdEf12GhIjKl34/RgjNpwI"
  // came out "ms-AbCd…Kl34/RgjNpwI" on the card while the CLI masked it whole.
  // The slash arm under the span only takes a body of 3+ pieces, so a key cut
  // once or twice fell through to the run reading, and one written all in
  // lower case was not read at all.
  const cases = [
    ["ms-AbCdEf12GhIjKl34/RgjNpwI", "ms-AbCdEf12GhIjKl34/RgjNpwIxyz"],
    ["ghp_04ae1b2a74bb/d1a9a6faa5", "ms-abcdefgh4jklmnopqrstuvwxyz/ab7890"],
    ["ms-xEHc1gIAuf9/eGK5rkxEj/m44VwZ4C/r4WtAW", "ms-44r9p40d2s3corn62fl7dn/81t60uaabysumsog"],
  ].flat()
  for (const v of cases) {
    const out = testables.maskAll(v, true)
    const kept = longestKeptIn(out, v)
    assert.ok(kept.length < 12, `${JSON.stringify(v)} kept ${JSON.stringify(kept)}: ${JSON.stringify(out)}`)
  }
})

test("a slashed key of lower-case pieces is masked on the card, and a path is not", () => {
  // isKeyWord's slash arm gives up at the first piece with two lower-case
  // letters in a row (`wordy`), which is right for a path's folder names and
  // wrong for a key whose pieces are generated lower-case runs. Measured on
  // the card against the CLI: "9e2kd5vvkku3fiz9a1qbmx/tkx5y0cs2vrn4bpsktexha/
  // kz353ed/8nq6rpz707" went out whole while the CLI masked it, and the same
  // key behind "key=" went out whole the same way. A path's pieces carry a
  // word's vowels (Documents, components, typescript) and a key's do not
  // (tkx5y0cs2vrn4bpsktexha is one vowel in twenty-two).
  const keys = [
    "9e2kd5vvkku3fiz9a1qbmx/tkx5y0cs2vrn4bpsktexha/kz353ed/8nq6rpz707",
    "key=9e2kd5vvkku3fiz9a1qbmx/tkx5y0cs2vrn4bpsktexha/kz353ed/8nq6rpz707",
    "the key is 9e2kd5vvkku3fiz9a1qbmx/tkx5y0cs2vrn4bpsktexha",
    // two pieces, both of them long runs with no word's vowels in them
    "395564d0b4a/90568cf0dc87a2a4cfa25",
    "92686d7539/dd89f2bd8395a07a66f",
  ]
  // the two-piece arm is what takes them: three or more pieces are the other
  // arm's, and a single piece is not this arm's at all
  for (const v of ["395564d0b4a/90568cf0dc87a2a4cfa25", "92686d7539/dd89f2bd8395a07a66f"]) {
    const out = testables.maskAll(v, true)
    assert.ok(out.length < v.length, `${JSON.stringify(v)} was not masked: ${JSON.stringify(out)}`)
    assert.ok(!out.includes(v.split("/")[0]), `the first piece stayed whole: ${JSON.stringify(out)}`)
  }
  for (const v of keys) {
    const out = testables.maskAll(v, true)
    const secret = v.match(/[A-Za-z0-9]+(?:\/[A-Za-z0-9]+)+/)?.[0] ?? v
    const kept = longestKeptIn(out, secret)
    assert.ok(kept.length < 12, `${JSON.stringify(v)} kept ${JSON.stringify(kept)}: ${JSON.stringify(out)}`)
  }
  // a path keeps its folders: the word pieces are not read as key material,
  // and the path's shape (its slashes and its words) is still on the card
  for (const [v, keep] of [
    ["Documents/Projects/SomeFolderName2024/report", "Documents/Projects/"],
    ["/Users/mison/Documents/SomeLongDirectoryName", "/Users/mison/Documents/"],
    ["src/components/SomeLongComponentName2024/File", "src/components/"],
    ["node_modules/typescript/lib/typescript.js", "node_modules/typescript/"],
    // a two-piece path whose first piece is long and carries a numeral is the
    // two-piece arm's nearest neighbour: its words have a word's vowels, so the
    // arm has to turn it down (it read the file name as part of the path)
    ["SomeFolderName2024/report", "/report"],
  ]) {
    assert.ok(testables.maskAll(v, true).includes(keep), `${JSON.stringify(v)} lost its path: ${JSON.stringify(testables.maskAll(v, true))}`)
  }
})

test("a key right after an ellipsis the text wrote is masked, not read as a mask", () => {
  // The second-pass guard waved through any word carrying an ellipsis, on the
  // reading that the ellipsis was one of this tool's own masks. A message that
  // carries a "…" of its own — a truncation marker in front of a key,
  // "余额查询失败：x…<key>" — then took the whole key with it: a 40-character
  // ghp_ token came out on the card, in the name and in the log line. A mask
  // this tool writes is one to four key characters either side of the
  // ellipsis; anything else carrying one is the text's own and the word is
  // read as any other.
  const key = "ghp_" + "abcdefghijklmnopqrstuvwxyzabcdefghij"
  for (const v of [`x…${key}`, `余额查询失败：x…${key}`]) {
    const out = testables.maskAll(v, true)
    assert.ok(!out.includes(key.slice(8)), `${JSON.stringify(v)} kept the key: ${JSON.stringify(out)}`)
    assert.ok(out.includes("…"), `the mask went missing: ${JSON.stringify(out)}`)
  }
  // a mask this tool wrote is still left alone, its frames and fragments with it
  for (const m of ["ms-a…5555", "[sk-a…g4/M]", "AKIA…XDKO/L3,", "not foundNickName=[sk-a…g4/M]not found", "ghp_…EmhW"]) {
    const once = testables.maskAll(m, true)
    assert.ok(once.includes(m.match(/…[A-Za-z0-9]{1,4}/)[0]), `${JSON.stringify(m)} lost its mask: ${JSON.stringify(once)}`)
  }
})

test("a long run of punctuation behind a key front is read in linear time", { timeout: 30_000 }, () => {
  // keyBody's second arm was a greedy [\x21-\x7e]*\d with a lookahead: at
  // every candidate start it ate to the end of the run and backtracked for a
  // digit, which is quadratic in the run. Measured before the fix on a 32 KB
  // "ms-" + "a!" page: 2.7 s. The run ends and the digit count are carried in
  // two linear passes now, and the question each start asks is a lookup.
  const page = "ms-" + "a!".repeat(16383)
  // cpu time, not wall: the bound is the work, and a loaded machine inflated
  // this page's wall clock past it while its CPU stayed under a third.
  // 2000, not 1000: inside the full four-file suite on node 18 this page
  // measures ~600-950 ms of cpu, and a 1000 ceiling sat ~6% above what the
  // parallel load can add; the pre-fix shape measured 2.7 s here, so 2000
  // still tells the quadratic walk from the linear one.
  const started = process.cpuUsage()
  testables.cardText(page, "")
  const spent = process.cpuUsage(started)
  const ms = (spent.user + spent.system) / 1000
  assert.ok(ms < 2000, `a 32 KB punctuation page took ${Math.round(ms)} ms of CPU`)

  // the arm still answers the same way it did: a front followed by a run of
  // punctuation with a numeral in it is a key; the same run without one is not
  assert.ok(testables.maskAll("ms-aaaaaaaaaaa1aaaaaaaaaa", true).includes("…"), "a key body with a digit stopped being read")
  assert.ok(!testables.maskAll("ms-aaaaaaaaaaaaaaaaaaaaaaa", true).includes("…"), "a body with no digit was masked")
})

test("a word with a key cut in it is read in linear time", { timeout: 30_000 }, () => {
  // two walks inside the 32 KiB guard re-read a long word from every
  // position: the span scan's first segment (now bounded like the CLI's) and
  // tailOf's unanchored /[A-Za-z0-9]+$/, which on a word ending in
  // punctuation scanned to the punctuation and back at every start. Measured
  // before the fix on a 32 KB "a1…a1!/x…y" word: 1.3-2.3 s of cpu; after,
  // ~55 ms (measured 2026-12-08). 1000, not 500: a slow engine runs the
  // fixed walk a few times longer, and the pre-fix shape was 20x over.
  const page = "a1".repeat(16000) + "!" + "/x…y"
  const started = process.cpuUsage()
  testables.maskAll(page)
  const spent = process.cpuUsage(started)
  const ms = (spent.user + spent.system) / 1000
  assert.ok(ms < 1000, `a 32 KB word with a cut in it took ${Math.round(ms)} ms of CPU`)
  // above the 32 KiB guards the space walk is skipped and the span scan is
  // what is left of the same word: 50 KB took 2.4 s before its first
  // segment was bounded (measured 2026-12-08), so this arm is the bound's
  // own
  const big = "a1".repeat(25000) + "!" + "/x…y"
  const bigStarted = process.cpuUsage()
  testables.maskAll(big)
  const bigSpent = process.cpuUsage(bigStarted)
  const bigMs = (bigSpent.user + bigSpent.system) / 1000
  assert.ok(bigMs < 1000, `a 50 KB word with a cut in it took ${Math.round(bigMs)} ms of CPU`)
  // the readings behind both still answer: a framed tail is still read, and
  // the sentence around a cut word stays as written
  assert.equal(testables.maskAll("key=AKIAIOSFODNN7EXAMPLE", true), "key=AKIA…MPLE")
  assert.equal(testables.maskAll("see /usr/local/bin/python3 for details", true), "see /usr/local/bin/python3 for details")
})

test("a page of capitals is read in linear time, not cubic", { timeout: 60_000 }, () => {
  // maskCaps joined a run of capitals-and-digits by re-testing the whole grown
  // body with ^[A-Z0-9]+$ at every step and rebuilding it with +=: a page of
  // "ABCD EFGH " cost O(W²·L). Measured before the fix, a 20 KB page took 71 s
  // and the hook's budget is 25, so one such message spent the whole budget;
  // an ordinary 8 KB HTTP-header echo ("CONTENT TYPE TEXT PLAIN " repeated)
  // took 9.4 s. The join now carries its answer as a boolean and stops at the
  // longest a key written without its spaces can be (4*RUNCUT).
  const page = "ABCD EFGH ".repeat(4096)
  // measured on this machine: 222 ms of CPU (node) / 308 ms (bun) while the
  // wall clock read 1054 ms under concurrent load — the bound is the work.
  // 2000 for the calibration the punctuation page above explains; the pre-fix
  // page measured 71 s, so the discriminant here is 35x.
  const started = process.cpuUsage()
  testables.cardText(page, "")
  const spent = process.cpuUsage(started)
  const ms = (spent.user + spent.system) / 1000
  assert.ok(ms < 2000, `a 40 KB capitals page took ${Math.round(ms)} ms of CPU`)

  // a body a key could actually be still joins: "AKIAIOSFODNN 7EXAMPLE" is one
  // key, and the cap must not have taken that away
  const key = "AKIAIOSFODNN7EXAMPLE"
  const joined = testables.maskAll(`AKIAIOSFODNN${" ".repeat(1)}7EXAMPLE`, true)
  assert.ok(!joined.includes(key), `the upper-cased key stopped being read: ${JSON.stringify(joined)}`)
})

test("a long line of caption cells is read in linear time", { timeout: 60_000 }, () => {
  // maskSepStretch's chain and sepSpacedCut's walked up to 512 cells from every
  // mark before asking whether the run was a list: on "Qwen3-Max · " repeated,
  // every seed passed the cell question through its digit arm and the walk
  // never stopped, so a 12 KB card took about 4 s of wall clock (HEAD: 281 ms).
  // Both walks now stop where the answer is already a rejection — a second
  // caption, or a caption without a digit — which is exactly the guard's own
  // verdict, so the output is unchanged.
  const page = "Qwen3-Max · ".repeat(1024)
  // cpu time, not wall: the bound is the work, not the scheduler — same
  // 2000 calibration as the punctuation page above; the pre-fix card read
  // 4 s here, so the quadratic walk is still told from the linear one.
  const started = process.cpuUsage()
  const out = testables.maskAll(page)
  const spent = process.cpuUsage(started)
  const ms = (spent.user + spent.system) / 1000
  assert.equal(out, page, "a caption list is not a key")
  assert.ok(ms < 2000, `a 12 KB caption list took ${Math.round(ms)} ms of CPU`)

  // the early stop is the guard's own answer, not a new reading: a
  // key-material chain is still one mask
  const cut = "9f8e7d6c5b • 4a39281706 • f5e4d3c2b1 • a0"
  const masked = testables.maskAll(cut, true)
  assert.ok(!masked.includes("9f8e7d6c5b"), `a key chain printed whole: ${JSON.stringify(masked)}`)
  assert.ok(masked.includes("…"), `the chain's mask went missing: ${JSON.stringify(masked)}`)
})

test("a mask on the card is not read as a key again", () => {
  // A second pass over masked text must not put key material back on the card,
  // and must not take the words around a mask with it. Reading the run twice
  // found what the word-level guard could not cover: the ellipsis was outside
  // the word class, so the run readings saw the two sides of a mask as two
  // words and joined them across it.
  //
  // It is not a strict fixed point and cannot be made one: the words around a
  // mask are ordinary prose, and the run around them is read again on a second
  // pass (that is the pass that finds a key there at all). What is owed is
  // that the second pass masks no less of the key than the first, and that the
  // mask itself survives.
  const cases = [
    "hereghp_BSr1uKULc5mw32pX:mTQKEUu09r7U here",
    "no key --token=sk-ant-api03-n32hdtobb4mmvdkcf:g3wl3qgtxietxlt412b7the key is",
    'no key "sk-ant-api03-9H0269ydUCMF:NbBI28bsSZ"the key is',
    "not foundNickName=[sk-a…g4/M]not found",
    "ghp_…EmhW",
    "x ms-a…5555 y",
  ]
  for (const v of cases) {
    const once = testables.maskAll(v, true)
    // the mask itself is never re-read as key material
    assert.ok(once.includes("…"), `a key went unmasked: ${JSON.stringify(once)}`)
    const twice = testables.maskAll(once, true)
    for (const mask of once.match(/[A-Za-z0-9]{0,4}…[A-Za-z0-9]{0,4}/g) ?? [])
      assert.ok(twice.includes(mask), `the second pass changed the mask ${JSON.stringify(mask)}: ${JSON.stringify(twice)}`)
  }
})

test("a vendor key cut by a colon is masked whole on the card", () => {
  // VSPAN has no colon — it frames a value more often than it joins one — and
  // the span stopped at it, printing the key's tail: "sk-2OHPYFCORWVX0:MR0MACVP0D7Z"
  // came out whole on the card while the CLI masked it. A scheme and a time
  // behind the colon are not key tails.
  const cases = [
    ["sk-2OHPYFCORWVX0:MR0MACVP0D7Z", "ms-jr5cd8:q4x0a65dbyo1m1hwvyjvm66"],
  ].flat()
  for (const v of cases) {
    const out = testables.maskAll(v, true)
    assert.ok(longestKeptIn(out, v).length < 12, `${JSON.stringify(v)}: ${JSON.stringify(out)}`)
  }
  for (const prose of ["https://example.com:8080/path", "ssh://git@h:22/repo", "time 12:30:45", "server:port is 8080"])
    assert.equal(testables.maskAll(prose, true), prose)
})

test("a key passed as a variable's value is masked, and the name stays", () => {
  // The card judged the whole word: "key=<body>" is not a key by shape — the
  // body's randomish arm needs the word to be letters and digits alone — so a
  // key handed as a variable's value went out whole while the CLI masked it
  // ("key=mnezicjmv7l0l4rgno", "NickName=[<body>]", "k:<body>"). The value is
  // the secret and the name in front of it is not.
  const body = "mnezicjmv7l0l4rgno"
  // (a colon is read as a key's own half, not a name's, so the card matches the
  // CLI there and neither masks "k:<18 alphanumerics>")
  const frames = [`key=${body}`, `NickName=[${body}]`, `token=[${body}]`, `id=${body}`]
  for (const v of frames) {
    const out = testables.maskAll(v, true)
    assert.ok(!out.includes(body), `${JSON.stringify(v)}: ${JSON.stringify(out)}`)
  }
  // a name in front keeps its name, and prose is still prose
  for (const prose of ["key=hello", "NickName=[MisonLiang]", "code=ENOENT", "retry=true", "id=1234567890"])
    assert.equal(testables.maskAll(prose, true), prose)
  // a colon works the same way, and the card reads no colon as a key's own
  // half: the whole word is judged first, so "ZlibmV9ovZJYMm:pT3b7KKn…" is one
  // key and is masked whole, while "id:<18 alphanumerics>" is a name and its
  // value and only the value goes. (A guard that skipped the name:value
  // reading for a colon was tried and removed: the whole-word reading above
  // already answers the key's own colon, so the guard only stopped the card
  // from masking "id:<value>" at all — a leak the CLI has and the card does
  // not need to keep.)
  assert.equal(testables.maskAll("ZlibmV9ovZJYMm:pT3b7KKnQw2glZ443XcrFnhPYi", true), "Zlib…hPYi")
  assert.ok(!testables.maskAll("id:mnezicjmv7l0l4rgno", true).includes("mnezicjmv7l0l4rgno"))
  // a header's own name is not promised: the card has masked "Authorization:
  // Bearer xoxb-1234567890" whole ("Auth…7890") since before this round,
  // because that token is under every vendor floor and the word reads as one
  // key. What is owed is that the token does not survive.
  assert.ok(!testables.maskAll("Authorization: Bearer xoxb-1234567890", true).includes("xoxb-1234567890"))
})

test("a colon inside a key's frame is read to the key's end, not from the word's start", () => {
  // The colon extension sliced by the span's *length*, not its end, so a front
  // that starts inside a larger word took the wrong tail and kept the colon:
  // "key=sk-2OHPYFCORWVX0:MR0MACVP0D7Z" went out whole — the same key masked
  // whole when it stood alone. A URL and a time are still not key tails.
  const cases = ["key=sk-2OHPYFCORWVX0:MR0MACVP0D7Z", "key=ghp_abcdefgh1234:1234567890abcdef"]
  // a key whose own body carries several colons is still one key: the tail has
  // to run over them, or the span covers only the first piece and the rest
  // ("…:PF3S3E67WA85:9E2BJ8KAS7") is printed as written
  const many = "AKIAL6R2JW0QL:E5OOD6IIHD6KN2P5Z2W2:PF3S3E67WA85:9E2BJ8KAS7"
  for (const v of [many, `--token=${many}`, `not found--token=${many}for provider`]) {
    const out = testables.maskAll(v, true)
    assert.ok(longestKeptIn(out, many).length < 12, `${JSON.stringify(v)}: ${JSON.stringify(out)}`)
  }
  for (const v of cases) {
    const out = testables.maskAll(v, true)
    assert.ok(longestKeptIn(out, v.slice(v.indexOf("=") + 1)).length < 12, `${JSON.stringify(v)}: ${JSON.stringify(out)}`)
  }
  for (const prose of ["https://example.com:8080/path", "time 12:30:45", "v1.2.3:2024-01-01T12:00:00Z"])
    assert.equal(testables.maskAll(prose, true), prose)
})

test("a value's own quote and trailing mark do not hide the key", () => {
  // The variable reading judged the value with its punctuation on, so
  // 'key="<body>"' and "key=<body>." went out whole while "key=<body>" was
  // masked. The key is the value's leading key-alphabet run.
  //
  // (What this does not cover is "id=<body>:x". The card and the CLI both read
  // the word's separators right to left, so a colon after the value makes the
  // name "id=<body>" and neither reads the assignment — older than this round,
  // and left alone. A key whose own body carries colons is the span's to mask,
  // and that is covered above.)
  const key = "mnezicjmv7l0l4rgno"
  for (const v of [`key="${key}"`, `key=${key}.`, `key=${key},`, `key=${key};`, `key==${key}`]) {
    const out = testables.maskAll(v, true)
    assert.ok(!out.includes(key), `${JSON.stringify(v)}: ${JSON.stringify(out)}`)
  }
  for (const prose of ["key=hello", "a==b", "retry=true", "code=ENOENT"])
    assert.equal(testables.maskAll(prose, true), prose)
})

const longestKeptIn = (text, secret) => {
  let best = ""
  for (let i = 0; i < secret.length; i++)
    for (let j = i + 1; j <= secret.length; j++) {
      const piece = secret.slice(i, j)
      if (text.includes(piece) && piece.length > best.length) best = piece
    }
  return best
}

test("a key cut into pieces by spaces or line breaks is masked on the card too", async () => {
  // A card's text is read three ways since round 10: the run reading, the
  // harder cut (a front itself cut, or pieces cut in two), and word by word.
  // Measured without them, a ghp_ token cut into four went out whole, and so
  // did a foreign ms- key and an sk-ant key cut the same way — each piece
  // cleared the word floors on its own, and the masked ends were the ends of
  // a piece. The prose cases are here too: the masking must not swallow a
  // server's ordinary sentence.
  const creds = [
    "ghp_1234AbCd5678EfGh9012IjKl3456MnOp7890",
    "sk-ant-api03-Eyai1pkJrF_Kbwt",
    "ms-foreign-0123456789abcdef0123456789abcdef",
    // a body of pure lower-case letters and digits, the shape the run
    // readings' piece-versus-prose rule sits on: the others carry hyphens,
    // which a line break does not cut the same way
    "ms-abcd1234efgh5678ijkl9012mnop3456",
    // a four-letter piece right after the front, before any digit: the run
    // readings must read past a four-letter piece for a key's front
    "ms-vqmjh75qa651ittg5gli9zadx8zg9jez",
    "AKIAIOSFODNN7EXAMPLE",
  ]
  const cuts = {
    plain: (x) => x,
    three: (x) => x.match(/.{1,3}/g).join(" "),
    four: (x) => x.match(/.{1,4}/g).join(" "),
    line: (x) => x.match(/.{1,4}/g).join("\n"),
    // a key wrapped one piece to a line: the run reading joins across a line
    // break, or every piece is under a floor and the key goes out whole
    line3: (x) => x.match(/.{1,3}/g).join("\n"),
    line2: (x) => x.match(/.{1,2}/g).join("\n"),
    line1: (x) => x.match(/.{1,1}/g).join("\n"),
    two: (x) => x.match(/.{1,2}/g).join(" "),
    eight: (x) => x.match(/.{1,8}/g).join(" "),
    twelve: (x) => x.match(/.{1,12}/g).join(" "),
    one: (x) => x.match(/.{1,1}/g).join(" "),
    // a cut's other spelling: a no-break space or an ideographic one (a copy
    // out of a web page or a Chinese IME) is still the whitespace the run
    // reading joins across
    nbsp: (x) => x.match(/.{1,4}/g).join("\u00a0"),
    ideographic: (x) => x.match(/.{1,4}/g).join("\u3000"),
    // a middot between the pieces, from a key's front only
    middot: (x) => x.match(/.{1,4}/g).join("\u00b7"),
  }
  for (const c of creds) {
    for (const [how, f] of Object.entries(cuts)) {
      if (how === "plain" && c === "AKIAIOSFODNN7EXAMPLE") continue
      const shown = await withFetch({ "/openapi/v1/magicubes/balance": { status: 500, body: { success: false, message: f(c) } } }, async () => {
        const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }))
        return u.error
      })
      assert.ok(!String(shown).replace(/[^A-Za-z0-9]/g, "").includes(c.replace(/[^A-Za-z0-9]/g, "")), `${c.slice(0, 12)} cut ${how}: the key reached the card whole: ${shown}`)
    }
  }
  for (const t of ["see ms-dos and ms-word now", "the package manager told us to check", "Rebecca Deborah Bradford", "Unusual activity detected, please try again later", "sk-preset-20261031 is a provider id"]) {
    const shown = await withFetch({ "/openapi/v1/magicubes/balance": { status: 500, body: { success: false, message: t } } }, async () => (await auth.usage(async () => ({ type: "api", key: "ms-test" }))).error)
    assert.ok(String(shown).includes(t), `ordinary text was masked: ${JSON.stringify(t)} → ${JSON.stringify(shown)}`)
  }
  // the readings themselves, on the text as a server wrote it: the card's
  // error path turns line breaks into spaces before the mask (text()), so the
  // pass that has to read a line break is exercised here directly rather than
  // through a message that no longer carries one
  for (const c of creds) {
    for (const how of ["line", "line2", "line3", "line1"]) {
      const masked = testables.maskAll(cuts[how](c), true)
      assert.ok(!masked.replace(/\s+/g, "").includes(c), `${c.slice(0, 12)} cut ${how}: maskAll left the key whole: ${JSON.stringify(masked)}`)
    }
  }
  // a key wrapped two characters to a line: the word pass's lower-case-piece
  // exemption was inverted, so a lowercase piece ("fi", "cy") ended the run
  // and eighteen characters of the tail printed whole
  {
    const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
    const wrapped = "token " + key.match(/.{1,2}/g).join("\n") + " rejected"
    const out = testables.maskAll(wrapped, true)
    const flat = (x) => String(x).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
    const o = flat(out)
    const k = flat(key)
    for (let i = 0; i + 8 <= k.length; i += 1) {
      assert.ok(!o.includes(k.slice(i, i + 8)), `cut line2: ${JSON.stringify(out)} kept ${k.slice(i, i + 8)}`)
    }
  }
})

test("a key cut after its own front keeps its pieces on the card and in the CLI", () => {
  // The matrix above cuts the whole key, so its first piece is "ms-a" and the
  // run's head carries a character of the body. A display that keeps the front
  // whole and groups what follows ("ms-0123 4567 89ab …") reaches the run
  // readings with a head that is entirely front: every later piece made of
  // lower-case letters only was then read as a word of the text and the run
  // stopped there. Measured on the bodies below, the card left 8 to 20
  // characters of the body in the clear and the CLI up to 26 — a key cut at
  // widths 1, 2, 3, 4, 5, 7 and 9, and the body of the fours shape printed
  // whole when the cut left no key-shaped head at all.
  const bodies = [
    "0123456789abcdef0123456789abcdef",
    "abcd1234efgh5678ijkl9012mnop3456",
    "vqmjh75qa651ittg5gli9zadx8zg9jez",
  ]
  // the invariant is the body's own run, not the whole key: a mask keeps four
  // characters at each end by design, and eight in the clear is a leak
  const leaked = (out, body) => {
    const flat = (x) => String(x).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
    const o = flat(out)
    const b = flat(body)
    for (let i = 0; i + 8 <= b.length; i += 1) if (o.includes(b.slice(i, i + 8))) return b.slice(i, i + 8)
    return ""
  }
  for (const body of bodies) {
    for (let w = 1; w <= 12; w += 1) {
      const cut = `ms-${body.match(new RegExp(`.{1,${w}}`, "g")).join(" ")}`
      for (const [tag, out] of [
        ["card", testables.maskAll(cut, true)],
        ["arg", arg(cut)],
      ]) {
        const leak = leaked(out, body)
        assert.equal(leak, "", `${body.slice(0, 8)} cut ${w} by spaces leaked ${leak} in ${tag}: ${out}`)
      }
    }
  }
  // the frame after a key cut the same way is still the text's, and the mask
  // still keeps four characters of the key at each end
  const own = "ms-zzzz0000zzzz0000zzzz0000"
  const cut = "ms-0123 4567 89ab cdef 0123 4567 89ab cdef"
  for (const [tag, fn] of [
    ["card", (x) => testables.cardText(x, own, 400)],
    ["host message", (x) => testables.hostText(x)],
  ]) {
    assert.equal(fn(`no key ${cut} for provider`), "no key ms-0…cdef for provider", `${tag}: ${fn(`no key ${cut} for provider`)}`)
  }
  // and the prose the run must not swallow
  for (const t of ["no key ms-0123 for provider", "see ms-dos and ms-word now", "ms-2024 demo here"]) {
    assert.equal(testables.maskAll(t, true), t, `ordinary text was masked: ${JSON.stringify(testables.maskAll(t, true))}`)
  }
})

test("a key the plugin does not hold is masked on the card too", async () => {
  // Of cardText's three gates, the first two revolve around this account's
  // token and the third only recognises the ms- shape. So when the ledger
  // title (server-controlled) carries another vendor's key, all of it goes
  // on the card: measured, ghp kept 34/40, AWS 34/40, AKIA 20/20, hex 32/32.
  // The card's promise is that keys do not go on the card, and another
  // vendor's key is a key too.
  const foreign = {
    ghp: "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
    aws: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    // assembled from pieces: GitHub's push protection would take the whole
    // string for a real Slack token and block the push.
    xoxb: "xoxb-" + "123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx",
    akia: "AKIAIOSFODNN7EXAMPLE",
    hex: "9f8e7d6c5b4a39281706f5e4d3c2b1a0",
    uuid: "550e8400-e29b-41d4-a716-446655440000",
    // 16 characters is exactly where the mixed-case rule starts: one shorter
    // and it is a word, one longer and the floor proves nothing
    sixteen: "AbCdEfGhIjKlMnOp",
  }
  for (const [name, key] of Object.entries(foreign)) {
    const ledger = { success: true, data: { records: [day({ title: `bonus ${key}` })], total: 1 } }
    const r = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: ledger },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    const msg = r.message ?? r.error ?? ""
    const kept = longestKeptIn(msg, key)
    assert.ok(kept.length < 12, `${name}：卡片上原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}：${msg}`)
    assert.match(msg, /bonus /, `${name}：卡片该只剩标题，别把整条吞了：${msg}`)
  }
})

test("a key cut across a ledger title's line breaks is masked too", async () => {
  // The error card's text has its line breaks turned into spaces before the
  // mask (text()), so an error is covered either way. A ledger title is not
  // sanitized first: its newlines reach the readings, and a key wrapped one
  // piece to a line has every piece under a floor on its own.
  for (const key of ["ghp_1234AbCd5678EfGh9012IjKl3456MnOp7890", "ms-abcd1234efgh5678ijkl9012mnop3456"]) {
    for (const how of [3, 4, 1]) {
      // two rows, one key split between them: the row is masked on its own
      // and the two are joined after, so a card that sanitizes its text
      // before masking still hides each row's own cut
      const pieces = key.match(new RegExp(`.{1,${how}}`, "g"))
      const half = Math.ceil(pieces.length / 2)
      const rows = [pieces.slice(0, half).join("\n"), pieces.slice(half).join("\n")]
      const ledger = { success: true, data: { records: rows.map((title) => day({ title: `bonus ${title}` })), total: 2 } }
      const r = await withFetch(
        {
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: ledger },
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        },
        () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
      )
      const msg = `${r.message ?? r.error ?? ""}`
      assert.ok(!msg.replace(/\s+/g, "").includes(key), `cut ${how}: the key reached the card whole: ${JSON.stringify(msg)}`)
    }
  }
})

test("a real ledger title is not mistaken for a key", async () => {
  // The reverse: a criterion wide enough to mask an AWS secret must not be so
  // narrow that it masks ordinary titles too. These are shapes that really
  // occur in ModelScope ledgers (Chinese titles, rule_key, model names,
  // dates).
  const titles = [
    "每日签到",
    "社区任务奖励",
    "daily_active",
    "api_inference",
    "Qwen3-Max 调用返还",
    "限时活动：ModelScope 周年庆",
    "gift_infocomplement_daily",
    "退款：重复扣费 12.5 魔粒",
    "bonus for uid 12345678",
  ]
  for (const title of titles) {
    const ledger = { success: true, data: { records: [day({ title })], total: 1 } }
    const r = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: ledger },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    assert.ok((r.message ?? "").includes(title), `真实标题被误掩：${title} → ${r.message}`)
  }
  // A value starting with / is a path, not a key, even carrying two 12+
  // mixed-case components: the end of the path stays readable as before (when
  // the whole string is taken for a key, all that is left is "/Use…Name").
  // The card cuts titles to 40 code points, so use a short path that fits
  // whole
  const pathy = "/SomeLongDirName/AnotherLongNm"
  const ledger = { success: true, data: { records: [day({ title: pathy })], total: 1 } }
  const r = await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: ledger },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
  )
  assert.ok((r.message ?? "").includes("/AnotherLongNm"), `以 / 起头的值不该整串被掩：${r.message}`)
  // drive letters and UNC count as path starts too (PATHY's other two arms)
  for (const [v, keep] of [["C:\\SomeLongDirName\\AnotherLongNm", "AnotherLongNm"], ["\\\\srv\\SomeLongDirName\\AnotherLongNm", "AnotherLongNm"]]) {
    const led = { success: true, data: { records: [day({ title: v })], total: 1 } }
    const r2 = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: led },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    assert.ok((r2.message ?? "").includes(keep), `${v} 是路径起头，不该整串被掩：${r2.message}`)
  }
  // The server's own error wording goes through the same gate: these are
  // phrasings magpie carries onto the card verbatim, none of them is key
  // shaped, and not one character should be masked
  for (const said of [
    "系统繁忙，请稍后重试",
    "请求过于频繁",
    "invalid token",
    "user not found: mison",
    "daily limit exceeded for account 12345678",
    "Unusual activity detected, please try again later",
  ]) {
    const r3 = await withFetch({ "/openapi/v1/magicubes/transactions?page=1&page_size=50": { status: 500, body: { message: said } } }, () =>
      auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    assert.ok((r3.message ?? "").includes(said), `服务端原话被误掩：${said} → ${r3.message}`)
  }
})

// ── Round thirty-five: keys split into short pieces by separators, and keys
// framed inside text ───────────────────────────────────────────────

test("a key split into short pieces is masked on the card too", async () => {
  // keyShaped judges by contiguous runs of letters and digits: a key split
  // by - _ . into pieces each under 16 characters has no qualifying piece and
  // the whole key goes on the card (measured 42/42, 35/35). Judge it as a
  // whole: after stripping the separators the whole is long enough and mixes
  // case, or it is a hex digest carrying separators.
  const keys = [
    "nUJqxrpd9Bc7-GvG7J--onUJqxrpd9Bc7-GvG7J--o",
    "AbCdEfGh.IjKlMnOp.QrStUvWx.Yz012345",
    "deadbeef-cafebabe-0123456789abcdef",
    "9f8e7d6c5b4a3928-1706f5e4d3c2b1a0",
    "56b3f97586dedd63",
    "a1b2c3d4e5f6g7h8i9j0k1l2-o3p4q5r6s7t8u9v0w1",
  ]
  // A 16-character lowercase alphanumeric string that is not all hex (the
  // modelscope20261031 kind) is not among them: indistinguishable from a
  // provider id's date shape, since round thirty-two it is treated as a name,
  // and the reverse test pins that
  for (const key of keys) {
    for (const title of [`bonus ${key}`, `bonus: ${key}.`, key]) {
      const ledger = { success: true, data: { records: [day({ title })], total: 1 } }
      const r = await withFetch(
        {
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: ledger },
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        },
        () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
      )
      const msg = r.message ?? r.error ?? ""
      const kept = longestKeptIn(msg, key)
      assert.ok(kept.length < 12, `${JSON.stringify(title.slice(0, 24))}…：卡片上原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}：${msg}`)
    }
  }
})

test("a UUID inside a larger word is masked by the run and UUID pass, not left whole", async () => {
  // maskKeys has a third gate for words that are not a key: a key-like run
  // inside a word and an embedded UUID are each masked on their own. The two
  // earlier tests give standalone UUID words, which take the whole-word
  // isKeyWord path, and the third gate was never reached. Wrap the UUID in a
  // word with /: / is not in the identity alphabet, the whole word does not
  // count as a key, and so the UUID_ANY pass actually runs (measured: that
  // branch hit once).
  const U = "550e8400-e29b-41d4-a716-446655440000"
  for (const title of [`path/${U}`, `ref/${U}.json`, `${U}/${U}`]) {
    const ledger = { success: true, data: { records: [day({ title })], total: 1 } }
    const r = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: ledger },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    const msg = r.message ?? r.error ?? ""
    assert.ok(!msg.includes(U), `${JSON.stringify(title)}：UUID 整串留在了卡片上：${msg}`)
    assert.match(msg, /550e…0000/, `${JSON.stringify(title)}：UUID 该被掩成 550e…0000：${msg}`)
  }
})

test("a server's key=value words are not masked on the card", async () => {
  // Same rule as bin/sync.mjs: "contains +/= so the whole word counts as a
  // key" would mask whole words like retry=true and id=12345, leaving only a
  // "…" on the card. A key's base64 body carries a 16+ character run and is
  // unaffected.
  for (const said of [
    "request failed: retry=true, id=12345, host=https://www.modelscope.cn",
    "bonus: retry=true.",
    "quota for id=88888 used up",
    "bonus for id=1234567890 today",
  ]) {
    const r3 = await withFetch({ "/openapi/v1/magicubes/transactions?page=1&page_size=50": { status: 500, body: { message: said } } }, () =>
      auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    assert.ok((r3.message ?? "").includes(said), `服务端原话被误掩：${r3.message}`)
  }
})

test("a short base64 key is masked on the card, a query's = is not", async () => {
  // Same rule as base64y in bin/sync.mjs: short keys under 16 characters
  // that show themselves by + or = (AbCdEfGh+IjKlMnOp, dGhpc2lzYQ==) must not
  // stay verbatim on the card either; and retry=true / id=1234567890 in the
  // server's wording carry a bare =, and must not be masked whole into a
  // "…".
  const masks = ["AbCdEfGh+IjKlMnOp", "AbCdEf+GhIjKl=", "abcdefghij0123456789=", "dGhpc2lzYQ=="]
  for (const key of masks) {
    for (const title of [`bonus ${key}`, `bonus: ${key}.`, `优惠码 ${key}，谢谢`]) {
      const ledger = { success: true, data: { records: [day({ title })], total: 1 } }
      const r = await withFetch(
        {
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: ledger },
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        },
        () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
      )
      const msg = r.message ?? r.error ?? ""
      const kept = longestKeptIn(msg, key)
      assert.ok(kept.length < 12, `${JSON.stringify(title.slice(0, 24))}…：卡片上原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}：${msg}`)
    }
  }
  for (const said of ["bonus: retry=true.", "id=1234567890 used", "code=ENOENT today", "foo+bar+baz+qux+quux+corge", "key=value+with+plus", "tel:+1-555-123-4567", "1+2+3+4+5+6+7+8+9"]) {
    const r3 = await withFetch({ "/openapi/v1/magicubes/transactions?page=1&page_size=50": { status: 500, body: { message: said } } }, () =>
      auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    assert.ok((r3.message ?? "").includes(said), `服务端原话被误掩：${r3.message}`)
  }
})

test("a hyphenated provider name survives the card's glued arm", async () => {
  // The combined arm changed from has-both-cases-after-stripping-separators
  // to at-least-two-segments-alternating-case-within-the-segment: a name
  // capitalises each segment and does not flip inside one, so at most one
  // segment qualifies. Provider ids / model names like
  // Qwen3-Coder-480B-A35B-Instruct or MyProvider-Prod-Edition-2026 must not
  // be masked.
  const names = [
    "Qwen3-Coder-480B-A35B-Instruct",
    "MyProvider-Prod-Edition-2026",
    "DeepSeek-V3-2-Chat-Preview",
    "some-long-file-name-WithCaps",
  ]
  for (const name of names) {
    const ledger = { success: true, data: { records: [day({ title: `签到奖励：${name}` })], total: 1 } }
    const r = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: ledger },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    const msg = r.message ?? r.error ?? ""
    assert.ok(msg.includes(name), `${name} 被误掩：${msg}`)
  }
})

test("a card title of nothing but punctuation does not stall maskKeys", async () => {
  // maskKeys used to strip trailing punctuation with
  // `word.slice(lead).match(/[^…]*$/)`: the anchored-star backtracking on a
  // word that starts with a letter, ends with a letter and is all punctuation
  // in between retried from every start until exhausted — 200,000 characters
  // in one match measured 117 seconds, and the ledger's title is
  // server-controlled. Changed to one linear inward move at each end, it is
  // 0.3ms. An all-punctuation word does not blow up: it matches at the first
  // start, where the old implementation got through in 0.6ms
  const bomb = "a" + "!".repeat(200_000) + "a"
  const ledger = { success: true, data: { records: [day({ title: bomb })], total: 1 } }
  // cpu time, not wall: the work is the masker's, not the machine's
  const t0 = process.cpuUsage()
  await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: ledger },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
  )
  const spent = process.cpuUsage(t0)
  const ms = (spent.user + spent.system) / 1000
  assert.ok(ms < 3000, `病态标点标题耗时 ${Math.round(ms)}ms CPU，判定为二次回溯未修`)
})

test("a nickname that is another vendor's key is not written back as the account name", async () => {
  // The server's NickName is written verbatim into plugin-auth.json's
  // accountId (plain text on disk, where the card's masking cannot reach):
  // measured, writing ghp_16C7… as the account name, and an sk-ant body cut
  // to 40 characters still gets written. Once unusableName applies the card's
  // own criterion (per-word isKeyWord), a key-shaped nickname is not written
  // back; an ordinary nickname (including the mixed-case Qwen3-Coder) still
  // is.
  const dir = tmpDir("msmoli-nickkey-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    // one token per case: a name is written back only once per token (the
    // named cooldown), and a shared token would let the case that passes
    // first eat the write a later case asserts
    let n = 0
    const run = async (nick) => {
      n += 1
      const token = `ms-nickkey-0000-0000-0000-00000000${String(n).padStart(4, "0")}`
      const writes = []
      const withClient = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        },
        () => withClient.auth.checkin(async () => ({ type: "api", key: token })),
      )
      return writes
    }
    for (const nick of [
      "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
      "sk-ant-api03-Eyai1pkJrF_KbwtQm3Z8Vd2Nc7Rt5Hs",
      "AbCdEfGh.IjKlMnOp.QrStUvWx.Yz012345",
      "9f8e7d6c5b4a3928-1706f5e4d3c2b1a0",
      "AbCdEf0123456789+/xYzAbCdEf0123456789==",
    ]) {
      const w = await run(nick)
      assert.equal(w.length, 0, `论键形状的昵称不该写回：${JSON.stringify(nick)} → accountId=${JSON.stringify(w[0]?.body?.accountId)}`)
    }
    for (const nick of ["Mison", "alice", "魔搭用户", "Qwen3-Coder", "my_name"]) {
      const w = await run(nick)
      assert.equal(w.length, 1, `普通昵称该写回：${JSON.stringify(nick)}`)
      assert.equal(w[0].body.accountId, nick)
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a vendor key with one case flip is masked on the card", async () => {
  // After the combined criterion changed from at-least-two alternating
  // segments to a total count of [a-z][A-Z] in the whole word of at least
  // two, sk-ant-api03-Eyai1pkJrF_Kbwt (Ey and Kw, two places) is masked on
  // the card too — it had slipped through after 9aa0bcd. Names are as
  // before: a capitalised segment start with no inner flip counts one place
  // each.
  const keys = [
    "sk-ant-api03-Eyai1pkJrF_Kbwt",
    "sk-ant-api03-Eyai1pkJrF_KbwtQm3Z8Vd2Nc7Rt5Hs",
    "AbCdEfGh.IjKlMnOp.QrStUvWx.Yz012345",
  ]
  for (const key of keys) {
    for (const title of [`bonus ${key}`, `bonus: ${key}.`, key]) {
      const ledger = { success: true, data: { records: [day({ title })], total: 1 } }
      const r = await withFetch(
        {
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: ledger },
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        },
        () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
      )
      const msg = r.message ?? r.error ?? ""
      const kept = longestKeptIn(msg, key)
      assert.ok(kept.length < 12, `${JSON.stringify(title.slice(0, 30))}…：卡片上原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}：${msg}`)
    }
  }
  for (const name of ["MyProvider-Prod-Edition-2026", "DeepSeek-V3-2-Chat-Preview", "some-long-file-name-WithCaps"]) {
    const ledger = { success: true, data: { records: [day({ title: `签到：${name}` })], total: 1 } }
    const r = await withFetch(
      {
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: ledger },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      },
      () => auth.checkin(async () => ({ type: "api", key: "ms-test" })),
    )
    assert.ok((r.message ?? "").includes(name), `${name} 被误掩：${r.message}`)
  }
})

test("a non-ms key cut by an invisible character is masked whole on the card", async () => {
  // Same rule as GLUE in bin/sync.mjs: a secret not shaped like ms- split
  // down the middle by a zero-width space or \x01, each half below the
  // word-level threshold, leaves the later piece on the card (measured: a
  // 14-character ghp_ and a 12-character sk-ant).
  for (const key of ["ghp_16C7e42F292c6912E7710c8", "sk-ant-api03-Eyai1pkJrF_Kbwt", "abcdefghij0123456789="]) {
    for (const cut of ["​", "\x01", "﻿"]) {
      const at = Math.floor(key.length / 2)
      const said = `request failed for ${key.slice(0, at)}${cut}${key.slice(at)}`
      const r = await withFetch({ "/openapi/v1/magicubes/transactions?page=1&page_size=50": { status: 500, body: { message: said } } }, () =>
        auth.checkin(async () => ({ type: "api", key: "ms-test" })),
      )
      const msg = r.message ?? ""
      const kept = longestKeptIn(msg, key)
      assert.ok(kept.length < 12, `${JSON.stringify(key)} 夹 ${JSON.stringify(cut)}：卡片上原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}：${msg}`)
    }
  }
})

// ── Round thirty-six: the third review round (an echo split by any character,
// the day spilling past a page, a 2xx that is not 200) ──────────────────

test("an echo split by any character a token cannot hold is still masked", async () => {
  // maskEchoes matched over "everything not invisible", so any other character
  // between two pieces — a space (handled), a comma, a middle dot, an em-dash,
  // an arrow, an accented letter, an emoji — was a hard break in the run, and
  // every piece under MIN_ECHO survived. The server picks the separator, so a
  // list of them can never cover it: the fix keeps the token's own characters
  // and skips the rest. Measured before the fix: the whole 37-character token
  // reached the card through a comma, a "·", a "—", "→", "é" and an emoji.
  const T = "ms-aaaa1111-bbbb-2222-cccc-3333444455"
  const flats = (s) => s.replace(/[^A-Za-z0-9]/g, "")
  for (const sep of [" ", ",", "、", "。", "·", "—", "→", "é", "🙂", "​", "\n"]) {
    const said = `会话 ${T.slice(0, 11)}${sep}${T.slice(11, 22)}${sep}${T.slice(22, 33)}${sep}${T.slice(33)} 异常`
    const u = await withFetch({ "/openapi/v1/magicubes/balance": { status: 500, body: { message: said } } }, () =>
      auth.usage(async () => ({ type: "api", key: T })),
    )
    assert.ok(!flats(u.error).includes(flats(T)), `${JSON.stringify(sep)} 分块的回显漏到卡片上了：${u.error}`)
  }
})

test("a short front of the token echoed as a nickname is not written back", async () => {
  // The card's `user` line prints the stored name whole and never goes through
  // cardText, so a 12–19 character front of the token, accepted as a name,
  // showed that many characters of the key on the card and in any screenshot.
  // echoesToken's floor is the mask's own (MIN_ECHO) now.
  const dir = tmpDir("msmoli-shortfront-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    for (const [n, want, why] of [
      [19, 0, "a 19-character front is longer than the mask's floor"],
      [12, 0, "12 is over the floor"],
      [10, 0, "10 is the floor itself"],
      [9, 1, "9 is one short of the floor"],
    ]) {
      const token = `ms-front-0000-0000-0000-000000000${n}`
      const writes = []
      const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: token.slice(0, n) } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        },
        async () => {
          await p.auth.checkin(async () => ({ type: "api", key: token }))
          assert.equal(writes.length, want, `${n}: ${why}`)
        },
      )
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a nickname that is the token with separators in it is not written back", async () => {
  // The same echo trick in the nickname field: "ms-01234567·89abcdefghi·…" is
  // the token with a middle dot in it. tightName strips only whitespace, so
  // insideToken missed it and the name went into plugin-auth.json and onto the
  // card's `user` line. flatName keeps the token's own characters and finds it.
  const dir = tmpDir("msmoli-sepname-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const token = "ms-aaaa1111-bbbb-2222-cccc-3333444455"
    for (const sep of ["·", ",", "、", "—", " ", "🙂"]) {
      const nick = `${token.slice(0, 11)}${sep}${token.slice(11, 22)}${sep}${token.slice(22, 33)}${sep}${token.slice(33)}`
      const writes = []
      const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        },
        async () => {
          await p.auth.checkin(async () => ({ type: "api", key: token }))
          assert.equal(writes.length, 0, `${JSON.stringify(sep)} 分块的昵称被写回了：${JSON.stringify(nick)}`)
        },
      )
    }
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a 2xx that is not 200 does not choose a site, and the other site is tried", async () => {
  // siteRead remembered any parsed 2xx as the token's site, but gate() accepts
  // only 200: a proxy's 201 with a good body made siteRead pick the domestic
  // site and stop, and the read then failed with "HTTP 201" while the
  // international site would have answered. A 202 is accepted-and-not-done and
  // counts the same. Only the 200 the gate accepts chooses the site now.
  for (const status of [201, 202, 206]) {
    testables.sites.clear()
    const seen = []
    const u = await withUrlFetch(
      {
        [BALANCE_PATH]: bySite(
          { status, body: { success: true, data: { available_balance: 7 } } },
          { body: { success: true, data: { available_balance: 1 } } },
        ),
        [TX_PATH]: { body: { success: true, data: { records: [] } } },
      },
      async (urls) => {
        const out = await auth.usage(async () => ({ type: "api", key: `ms-2xx-0000-0000-0000-00000000${status}` }))
        seen.push(...urls.map((x) => new URL(x).origin))
        return out
      },
    )
    assert.ok(!u.error, `${status}: the international site should have served it, got ${u.error}`)
    assert.equal(u.plan, "魔搭社区（国际版）", `${status}: the answer is the international card`)
    assert.ok(seen.includes(INTL_ORIGIN), `${status}: the probe must go on: ${seen}`)
  }
})

test("today's rows spilling onto the next page are read, in both the check-in and the card", async () => {
  // Rows come newest first, so today's rows are at the top; today alone holding
  // more rows than a page (a busy account, or a ledger that does not coalesce)
  // used to hide everything past page 1 behind wrong numbers: the check-in read
  // page 1 only and answered "inactive" for a day whose grant was on page 2,
  // and the usage card summed today's spend from page 1 only (measured: 149
  // shown as 49).
  const many = Array.from({ length: 49 }, () => spend(0, 1, today))
  const page1 = [spend(49), ...many]
  const page2 = [day({ gmt_created: today }), spend(100)]
  const real = globalThis.fetch
  const ledger = (u) =>
    reply({
      body: {
        success: true,
        data: { total: page1.length + page2.length, records: Number(u.searchParams.get("page")) === 1 ? page1 : page2 },
      },
    })
  // the card: today's spend is 49 + 100, summed across both pages
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 0 } } })
    return ledger(u)
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-pageday-0000-0000-0000-000000000001" }))
    assert.ok(!u.error, u.error)
    assert.match(u.windows[0].display, /今日用 149 /, `今日消费是两页之和：${u.windows[0].display}`)
  } finally {
    globalThis.fetch = real
  }
  // the check-in: the grant sits on page 2, so the day is claimed, not inactive
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    return ledger(u)
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-pageday-0000-0000-0000-000000000002" }))
    // the grant is already in the ledger (on page 2), so the answer is `done`:
    // what matters is that it was found at all — page-1-only read answered
    // `inactive` and went on to touch login/info
    assert.equal(r.outcome, "done", `第 2 页的当日发放要被看到：${JSON.stringify(r)}`)
    assert.equal(r.credit, 200, "发放金额来自第 2 页")
  } finally {
    globalThis.fetch = real
  }
})

test("a page is followed only while it is full and holds nothing older than today", async () => {
  // The walk must not fetch page 2 for a ledger whose page 1 already shows an
  // older day: that page is where today's rows end. It must not fetch it for a
  // short page either. Both pins are request counts, not just the numbers.
  const older = [spend(10), day({ gmt_created: daysBack(3) })]
  const urls = []
  await withUrlFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 5 } } },
      [TX_PATH]: { body: { success: true, data: { total: 60, records: older } } },
    },
    async (seen) => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-nowalk-0000-0000-0000-000000000003" }))
      assert.ok(!u.error, u.error)
      urls.push(...seen.filter((x) => x.includes(TX_PATH)))
    },
  )
  assert.equal(urls.length, 1, `一天的行已经到头，不该再翻页：${urls.join(" | ")}`)
})

test("a second page that fails leaves the numbers from the first, not an error", async () => {
  // A 403 on the page the walk follows must not turn a good page-1 answer into
  // a failed card: the extra read only sharpens the numbers, and its failure
  // leaves them where they were.
  const full = Array.from({ length: 50 }, (_, i) => spend(i === 0 ? 49 : 0))
  await withUrlFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 3 } } },
      [TX_PATH]: (origin, n) =>
        n === 2 ? { status: 403, body: { message: "forbidden" } } : { body: { success: true, data: { total: 51, records: full } } },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-pagefail-0000-0000-0000-000000000004" }))
      assert.ok(!u.error, `第二页失败不该让卡片失败：${u.error}`)
      assert.match(u.windows[0].display, /今日用 49 /, `第一页的数字还在：${u.windows[0].display}`)
    },
  )
})

test("no test creates a temp folder outside the tracked helper", async () => {
  // Every test's temp directory has to be registered through tmpDir, and the
  // after hook deletes them all. A batch of tests used to create temp
  // directories without rmSync, and $TMPDIR accumulated 200,000+ msmoli-*
  // directories. This guard reads this file's own source: any directory-
  // creating call with a literal prefix that bypasses tmpDir registration is
  // a shape that would leak again; only helper definitions with a variable
  // prefix are allowed (tmpDir and withNameDir, the latter cleans up after
  // itself).
  const self = readFileSync(fileURLToPath(import.meta.url), "utf8")
  const raw = self.match(/mkdtempSync\(join\(tmpdir\(\), ["'`]/g) ?? []
  assert.equal(raw.length, 0, `有 ${raw.length} 处直接用字面量前缀建临时目录，未经 tmpDir 登记，会泄漏`)
  // the same question for every test file in this folder, by scanning it: a
  // hard-coded list went stale on both sides — a newly added file was never
  // checked, and a file that arrives in a later commit (gate.test.mjs did)
  // made this read throw ENOENT on every commit before it. A prefix built
  // from a variable is still fine here — it sits under tmpdir — the check is
  // where the folder is made, which is static.
  const here = fileURLToPath(new URL(".", import.meta.url))
  for (const rel of readdirSync(here).filter((f) => f.endsWith(".test.mjs")).sort()) {
    const src = readFileSync(join(here, rel), "utf8")
    const total = (src.match(/mkdtempSync\(/g) ?? []).length
    const under = (src.match(/mkdtempSync\(join\(tmpdir\(\)/g) ?? []).length
    assert.equal(total, under, `${rel} 有 ${total - under} 处 mkdtempSync 不建在系统临时目录下`)
  }
})

// ── Round thirty-seven: the third review round's second batch ─────────

test("a risk-control refusal on the only reachable site is not reported as a network failure", async () => {
  // siteRead's early return for an API-level refusal (a parsed 4xx that is not
  // 401) is what tells the user "risk control" instead of "check your proxy".
  // Removing it stays green on a fixture that answers the same 403 on both
  // sites — the fallback keeps the same answer — so the pin needs one site
  // unreachable and the other refusing: the refusal must be the report.
  testables.sites.clear()
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (new URL(url).origin === CN_ORIGIN) throw new TypeError("fetch failed")
    return reply({ status: 403, body: { success: false, message: "blocked" } })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-riskonly-0000-0000-0000-00000001" }))
    assert.match(u.error ?? "", /风控/, `reachable site's refusal must be reported: ${u.error}`)
    assert.doesNotMatch(u.error ?? "", /网络不通|代理/, `a 403 is not a network failure: ${u.error}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a host whose auth.set throws synchronously is reported, and the name is retried", async () => {
  // `client.auth.set(...)` is called before Promise.resolve, so a synchronous
  // throw never reaches the attached rejection handler. The outer catch is the
  // only reporter — and it also puts the name back, so the next ask tries
  // again. Dropped, a host that throws synchronously loses both: no line in
  // magpie's log, and the nickname waits out its hour-long cooldown.
  const dir = tmpDir("msmoli-syncthrow-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const logs = []
    let calls = 0
    const client = {
      auth: { set: () => { calls += 1; throw new Error("sync refusal") } },
      app: { log: (o) => logs.push(o.body.message) },
    }
    const p = await MsmoliPlugin({ directory: dir, client })
    const token = "ms-syncthrow-0000-0000-0000-000000000021"
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
      },
      async () => {
        const r = await p.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(r.outcome, "done", `a failed write is not a failed check-in: ${JSON.stringify(r)}`)
      },
    )
    assert.equal(calls, 1, "the write was attempted")
    assert.equal(logs.length, 1, `one report, not zero and not two: ${JSON.stringify(logs)}`)
    assert.match(logs[0], /account facts not written back/)
    // the retry state was restored: a second ask writes again
    await withFetch(
      {
        [BALANCE_PATH]: { body: { success: true, data: { available_balance: 5 } } },
        [TX_PATH]: { body: { success: true, data: { records: [day()] } } },
      },
      async () => {
        await p.auth.usage(async () => ({ type: "api", key: token }))
      },
    )
    assert.equal(calls, 2, "the name goes back and the next ask tries the write again")
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a forgotten site is dropped from memory when the other site refuses too", async () => {
  // The remembered-site 401 path forgets the site; the pin must distinguish
  // "asked the other site only" from "forgot the site". With the delete
  // dropped, a dead token keeps the site that just refused it, and every later
  // ask pays a wasted 401 before the probe.
  testables.sites.clear()
  const token = "ms-forget-0000-0000-0000-000000000022"
  const ok = {
    [BALANCE_PATH]: bySite({ status: 401, body: {} }, { body: { success: true, data: { available_balance: 1 } } }),
    [TX_PATH]: bySite({ status: 401, body: {} }, { body: { success: true, data: { records: [] } } }),
  }
  await withUrlFetch(ok, async () => {
    const u = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(!u.error, u.error)
  })
  assert.equal(testables.sites.get(token)?.site, INTL_ORIGIN, "the site was remembered")
  await withUrlFetch(
    {
      [BALANCE_PATH]: { status: 401, body: {} },
      [TX_PATH]: { status: 401, body: {} },
    },
    async () => {
      const u = await auth.usage(async () => ({ type: "api", key: token }))
      assert.equal(u.signIn, "expired")
    },
  )
  assert.equal(testables.sites.get(token), undefined, "the refused site must be forgotten")
})

test("a claimed day whose name read fails is still done, not failed", async () => {
  // The touch is only for the card's name once the grant is in the ledger. A
  // 403 or a 500 on login/info must not turn a claimed day into `failed` — the
  // host retries a failed day every half hour, touching login/info each time,
  // for a claim that already landed.
  for (const bad of [{ status: 403, body: { success: false } }, { status: 500, body: { message: "busy" } }]) {
    const r = await withFetch(
      {
        [TX_PATH]: { body: { success: true, data: { records: [day()] } } },
        "/api/v1/users/login/info": bad,
      },
      async () => auth.checkin(async () => ({ type: "api", key: "ms-namefail-0000-0000-0000-000000023" })),
    )
    assert.equal(r.outcome, "done", `${bad.status}: the claim stands: ${JSON.stringify(r)}`)
    assert.equal(r.credit, 200, `${bad.status}: the credit is the ledger's`)
  }
})

test("a failed first read does not clear the site kept on the sign-in", async () => {
  // `learned.profile` is null until a read succeeds; treating that null as
  // "the probe found the domestic site" deleted a known `site` on every blip,
  // costing the next cold start its saved 401 — and taking the auth lock at it.
  const dir = tmpDir("msmoli-noclear-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const writes = []
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const real = globalThis.fetch
    globalThis.fetch = async () => { throw new TypeError("fetch failed") }
    try {
      const r = await p.auth.checkin(async () => ({ type: "api", key: "ms-noclear-0000-0000-0000-000000000024", site: INTL_ORIGIN }))
      assert.equal(r.outcome, "failed")
    } finally {
      globalThis.fetch = real
    }
    assert.deepEqual(writes, [], `a failed read must not rewrite the sign-in: ${JSON.stringify(writes)}`)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an account with no usable nickname is not touched again on every provisional re-ask", async () => {
  // "claimed and the name is known" skipped the touch; a nickname the server
  // does not give (or gives unusably) was never remembered, so the shortcut
  // never took and each of the morning's re-asks touched login/info — the
  // dozen extra sign-ins the shortcut exists to prevent. The empty answer is a
  // fact worth remembering.
  const dir = tmpDir("msmoli-noname-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    let touches = 0
    const real = globalThis.fetch
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.pathname.endsWith("/login/info")) {
        touches += 1
        return reply({ body: { Code: 200, Success: true, Data: {} } })
      }
      return reply({ body: { success: true, data: { records: [day()] } } })
    }
    try {
      const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async () => {} } } })
      for (let i = 0; i < 3; i++) await p.auth.checkin(async () => ({ type: "api", key: "ms-noname-0000-0000-0000-000000000025" }))
    } finally {
      globalThis.fetch = real
    }
    assert.equal(touches, 1, `the empty answer is remembered; touches: ${touches}`)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round thirty-nine: the final whole-project review (R51) ────────────

test("a nickname framed with words and cut at 40 cannot leak a piece of the token", async () => {
  // A server that echoes the token under its own label ("Account display
  // name: ms-…") leaves a 40-character cut that neither contains the whole
  // token nor sits wholly inside it. Both the raw string and its cut have to
  // be vetted: the card's user line and plugin-auth.json printed the front of
  // the key whole.
  const dir = tmpDir("msmoli-prefixname-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const token = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
  await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 5 } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: `Account display name: ${token}` } } },
      [TX_PATH]: { body: { success: true, data: { records: [] } } },
    },
    async () => {
      const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
      assert.notEqual(c.outcome, "failed", c.message)
      assert.deepEqual(writes, [], "no usable name may be written back")
      const u = await p.auth.usage(async () => ({ type: "api", key: token }))
      assert.equal(u.user, "", `a cut echo reached the card's user line: ${u.user}`)
    },
  )
  if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
  else process.env.MAGPIE_MSMOLI_CONFIG = saved
  rmSync(dir, { recursive: true, force: true })
})

test("a token split by its own hyphen every 11 characters is masked whole", async () => {
  // The mask used to collect "the characters the token is made of": the hyphen
  // is one of them (every ms- key carries several), and inserting one every
  // 11 characters produced runs each under MIN_ECHO. Punctuation must be a
  // separator whether the key holds it or not.
  const token = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const echo = "aaaa1111-bb-bb-2222-ccc-c-333344445-555"
  await withFetch(
    {
      [TX_PATH]: { body: { success: true, data: { records: [day({ title: echo })] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    },
    async () => {
      const c = await auth.checkin(async () => ({ type: "api", key: token }))
      assert.ok(!c.message.includes(echo), `the dash-cut echo reached the card: ${c.message}`)
      assert.ok(!c.message.includes("aaaa1111"), "not even the first piece may survive")
      assert.match(c.message, /ms-a…5555/, "the whole echo is one masked key")
    },
  )
})

test("a nickname that spaces the token out with throwaway words is refused", async () => {
  const dir = tmpDir("msmoli-chunknick-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  // A token no other test uses: `names` caches per token, and a shared one
  // would answer from a previous test's empty name without reading this one.
  const token = "ms-chunk9999-bbbb-2222-cccc-333344445555"
  // The key's characters in order, spaced out with throwaway words. Each word
  // is under 12 characters, so the name is not key-shaped (nameIsKey passes),
  // and the filler letters keep the folded form from being a substring of the
  // token (echoesToken passes). Only runsThrough — the in-order count — sees
  // the key underneath, which is what this test is for.
  const nick = "chunk9999 and then bbbb 2222 cccc"
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
  await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 5 } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
      [TX_PATH]: { body: { success: true, data: { records: [day()] } } },
    },
    async (fetch) => {
      const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
      assert.equal(c.outcome, "done", c.message)
      assert.ok(fetch.calls.includes("/api/v1/users/login/info"), "the fixture's nickname was never read")
      assert.deepEqual(writes, [], `the chopped-up key became the account name: ${JSON.stringify(writes)}`)
      const u = await p.auth.usage(async () => ({ type: "api", key: token }))
      assert.equal(u.user, "", `the chopped-up key reached the card: ${u.user}`)
    },
  )
  if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
  else process.env.MAGPIE_MSMOLI_CONFIG = saved
  rmSync(dir, { recursive: true, force: true })
})

test("an edit made while the hook runs is not overwritten by the name write-back", async () => {
  // auth.set replaces the whole sign-in, and the host only checks that the
  // account still exists. Without a fresh read, a new key pasted while the
  // ledger was being read was replaced with the old one, and a field added
  // meanwhile was dropped.
  const dir = tmpDir("msmoli-race-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const oldToken = "ms-race-1111-2222-3333-444444444444"
  const newToken = "ms-race-5555-6666-7777-888888888888"
  let current = { type: "api", key: oldToken }
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o); current = o.body } } } })
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (new URL(url).pathname.endsWith("/login/info")) {
      current = { type: "api", key: newToken, editedWhileRequestPending: true }
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    return reply({ body: { success: true, data: { records: [] } } })
  }
  try {
    const c = await p.auth.checkin(async () => ({ ...current }))
    assert.notEqual(c.outcome, "failed", c.message)
    assert.equal(current.key, newToken, "the new key was overwritten")
    assert.equal(current.editedWhileRequestPending, true, "a field added meanwhile was dropped")
    assert.deepEqual(writes, [], "a write about the old token must not happen at all")
  } finally {
    globalThis.fetch = real
  }
  if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
  else process.env.MAGPIE_MSMOLI_CONFIG = saved
  rmSync(dir, { recursive: true, force: true })
})

test("a full day's rows on page 2 do not make the streak read that page twice", async () => {
  // dayRows already read page 2 for today's spill; ledgerReader used to start
  // at page 1 again, counted page 2's rows a second time and concluded from
  // `total` that the whole ledger had been seen — one day short.
  const token = "ms-streakpage-1111-2222-3333-444444444444"
  const first = [day(), ...Array.from({ length: 49 }, (_, i) => spend(0, 1, today, `t${i}`))]
  const second = [day({ gmt_created: daysBack(1) }), ...Array.from({ length: 49 }, (_, i) => spend(0, 1, daysBack(1), `u${i}`))]
  const third = [day({ gmt_created: daysBack(2) })]
  const pages = []
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    const n = Number(u.searchParams.get("page"))
    pages.push(n)
    return reply({ body: { success: true, data: { total: 101, records: n === 1 ? first : n === 2 ? second : n === 3 ? third : [] } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.streak, 3, `the three-day run was cut short: ${JSON.stringify(c)}`)
    assert.deepEqual(pages, [1, 2, 1, 2, 3], `the ledger was read as ${pages.join(", ")}`)
  } finally {
    globalThis.fetch = real
  }
})

test("an invalid date stamp cannot end the streak walk", async () => {
  // "" sorts before every real date and used to be read as a row older than
  // the gap, ending a run that continued on the next page.
  const token = "ms-badstamp-1111-2222-3333-444444444444"
  const first = [day(), day({ gmt_created: daysBack(1) }), spend(0, 1, "")]
  const more = [day({ gmt_created: daysBack(2) })]
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    const n = Number(u.searchParams.get("page"))
    return reply({ body: { success: true, data: { total: 4, records: n === 1 ? first : more } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.streak, 3, `a blank stamp ended the run: ${JSON.stringify(c)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a short first page whose total still promises rows is followed, not trusted", async () => {
  const token = "ms-totalgap-1111-2222-3333-444444444444"
  const rest = [day(), spend(100)]
  const pages = []
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 3 } } })
    const n = Number(u.searchParams.get("page"))
    pages.push(n)
    return reply({ body: { success: true, data: { total: 52, records: n === 1 ? [spend(49)] : rest } } })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: token }))
    assert.equal(u.windows[0].amount, 149, `the day's spend on page 2 was lost: ${u.windows[0].display}`)
    assert.equal(u.windows[0].limit, 200, `the grant on page 2 was lost: ${u.windows[0].display}`)
    assert.equal(pages.includes(2), true, "the short page was trusted")
    // the server keeps repeating itself; the walk must stop rather than sum it twice
    assert.ok(pages.length <= 4, `a repeating page was followed forever: ${pages.join(", ")}`)
    assert.equal(u.windows[0].amount, 149, `the repeated page was summed again: ${u.windows[0].display}`)
  } finally {
    globalThis.fetch = real
  }
})

test("an unreadable extra ledger page is marked partial and does not settle the day", async () => {
  const full = Array.from({ length: 50 }, (_, i) => spend(i === 0 ? 49 : 0, 1, today, `tier${i}`))
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 3 } } })
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    const n = Number(u.searchParams.get("page"))
    if (n > 1) return reply({ status: 403, body: { message: "forbidden" } })
    return reply({ body: { success: true, data: { total: 51, records: full } } })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-partialcard-1111-2222-3333-444444444444" }))
    assert.match(u.windows[0].display, /账单未读完，数字偏低/, `the card claimed the floor was the whole day: ${u.windows[0].display}`)
    const c = await auth.checkin(async () => ({ type: "api", key: "ms-partialday-1111-2222-3333-444444444444" }))
    assert.equal(c.outcome, "failed", `an unfinished ledger settled the day: ${JSON.stringify(c)}`)
    assert.equal(c.until, undefined)
    assert.match(c.message, /账单读取不完整/)
  } finally {
    globalThis.fetch = real
  }
})

test("an unfinished ledger on a day already granted is answered with its floor, not failed", async () => {
  // the baseline's own `complete` is what the failed answer protects: with
  // daily_active already on the page, the claim is the fact the day turns on,
  // and a page that would not read only makes the amount a floor. The card
  // says so in its own words; the host is not sent to retry a landed day.
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    const n = Number(u.searchParams.get("page"))
    if (n > 1) return reply({ status: 403, body: { message: "forbidden" } })
    return reply({ body: { success: true, data: { total: 51, records: [day()] } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: "ms-claimedpartial-1111-2222-3333-4444" }))
    assert.equal(c.outcome, "done", `a landed day was sent back for retry: ${JSON.stringify(c)}`)
    assert.equal(c.credit, 200, `the page's granted rows were not summed: ${JSON.stringify(c)}`)
    assert.match(c.message, /账单未读完，数字偏低/, `the floor was not named: ${c.message}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a row the missed page held is not reported as this run's claim", async () => {
  // baseline page 1 ended at total 51 with page 2 refused; the touch ran (the
  // name was read for the first time), and the after-read found page 2 — with
  // a bind grant that had been there before the touch. Diffing against an
  // incomplete baseline called it this run's "领取 50 魔粒". Only a complete
  // baseline may diff; otherwise the floor is the answer.
  const token = "ms-claimedgap-1111-2222-3333-44444444"
  const first = [day(), ...Array.from({ length: 49 }, (_, i) => spend(0, 1, today, `t${i}`))]
  const bind = day({ rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 })
  const r = await withUrlFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { total: 51, records: first } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": (_o, n) =>
        n === 1
          ? { status: 403, body: { success: false, message: "forbidden" } }
          : { body: { success: true, data: { total: 51, records: [bind] } } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: token })),
  )
  assert.equal(r.outcome, "done", `an unread baseline claimed growth: ${JSON.stringify(r)}`)
  assert.equal(r.credit, 200, `the floor is the page's own sum: ${JSON.stringify(r)}`)
  assert.match(r.message, /账单未读完/, `the floor was not named: ${r.message}`)
  assert.doesNotMatch(r.message, /领取 50/, `a pre-existing row was claimed: ${r.message}`)
})

test("a remembered site that stops giving usable answers is retried on the other site", async () => {
  testables.sites.clear()
  const token = "ms-sitefallback-1111-2222-3333-444444444444"
  const seen = []
  let balances = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    seen.push(`${u.origin}${u.pathname}`)
    if (u.pathname.endsWith("/balance")) {
      balances += 1
      // the first balance read sets the remembered site; the next one makes
      // the remembered site answer with a proxy page
      if (balances > 1 && u.origin === CN_ORIGIN) return reply({ raw: "<html>proxy error</html>" })
      return reply({ body: { success: true, data: { available_balance: 42 } } })
    }
    return reply({ body: { success: true, data: { records: [] } } })
  }
  try {
    const first = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(!first.error, first.error)
    const u = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(!u.error, `the account was stranded on the remembered site: ${u.error}`)
    assert.equal(u.balance, "42 魔粒可用")
    assert.ok(seen.includes(`${INTL_ORIGIN}/openapi/v1/magicubes/balance`), `the other site was never asked: ${seen.join(", ")}`)
  } finally {
    globalThis.fetch = real
    testables.sites.clear()
  }
})

test("a JSON 429 on the domestic site does not stop the international probe", async () => {
  testables.sites.clear()
  await withUrlFetch(
    {
      [BALANCE_PATH]: (origin) =>
        origin === CN_ORIGIN
          ? { status: 429, body: { success: false, message: "too many requests" } }
          : { body: { success: true, data: { available_balance: 7 } } },
      [TX_PATH]: { body: { success: true, data: { records: [] } } },
    },
    async (urls) => {
      const u = await auth.usage(async () => ({ type: "api", key: "ms-429site-1111-2222-3333-444444444444" }))
      assert.ok(!u.error, `a site-level rate limit was taken for the token's own answer: ${u.error}`)
      assert.equal(u.balance, "7 魔粒可用")
      assert.equal(urls.some((x) => x.startsWith(INTL_ORIGIN)), true, "the international site was never asked")
    },
  )
  testables.sites.clear()
})

test("a claim that lands on the touch still counts past page 1", async () => {
  // The `claimed` answer computed after the touch is a second place the
  // ledger walk is handed out; a null reader there dropped the streak while
  // every other exit kept it.
  const token = "ms-claimednow-1111-2222-3333-444444444444"
  const p1 = [day(), ...Array.from({ length: 49 }, (_, i) => spend(0, 1, today, `a${i}`))]
  const p2 = [day({ gmt_created: daysBack(1) }), ...Array.from({ length: 49 }, (_, i) => spend(0, 1, daysBack(1), `b${i}`))]
  const p3 = [day({ gmt_created: daysBack(2) })]
  let touched = false
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) {
      touched = true
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    const n = Number(u.searchParams.get("page"))
    if (!touched) return reply({ body: { success: true, data: { total: 0, records: [] } } })
    return reply({ body: { success: true, data: { total: 101, records: n === 1 ? p1 : n === 2 ? p2 : n === 3 ? p3 : [] } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.outcome, "claimed", c.message)
    assert.equal(c.credit, 200)
    assert.equal(c.streak, 3, `the streak was dropped on the claimed exit: ${JSON.stringify(c)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a transport failure on the extra page leaves the card answering, not failing", async () => {
  // The catch around the extra read is what keeps a page-2 timeout from
  // turning a good page-1 answer into a failed card; the 403 fixture does not
  // reach that catch (the status check stops first).
  const full = Array.from({ length: 50 }, (_, i) => spend(i === 0 ? 49 : 0, 1, today, `tier${i}`))
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 3 } } })
    const n = Number(u.searchParams.get("page"))
    if (n > 1) throw new TypeError("fetch failed")
    return reply({ body: { success: true, data: { total: 51, records: full } } })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-pagedrop-1111-2222-3333-444444444444" }))
    assert.ok(!u.error, `a page-2 network failure failed the whole card: ${u.error}`)
    assert.match(u.windows[0].display, /今日用 49 /)
    assert.match(u.windows[0].display, /账单未读完/)
  } finally {
    globalThis.fetch = real
  }
})

test("a nickname that is the flattened token's 22-character prefix is refused", async () => {
  // insideToken's flat arm is the one the whole-token fixtures never reach:
  // a name with separators inside it is neither the token nor inside it as a
  // string, and only the flat comparison sees it.
  const dir = tmpDir("msmoli-flatpref-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  // its own token: `names` is process-wide, and a shared one would answer from
  // an earlier test's cached empty name without reading this fixture at all
  const token = "ms-flatpref-1111-2222-3333-444455556666"
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
  await withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "ms.flatpref.1111.2222.3333" } } },
      [TX_PATH]: { body: { success: true, data: { records: [day()] } } },
    },
    async (fetch) => {
      const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
      assert.equal(c.outcome, "done", c.message)
      // the fixture must have been read: `names` answers a second sight of a
      // token from its cache, and then this test would prove nothing
      assert.ok(fetch.calls.includes("/api/v1/users/login/info"), "the fixture's nickname was never read")
      assert.deepEqual(writes, [], `a flat prefix of the token became the account name: ${JSON.stringify(writes)}`)
    },
  )
  if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
  else process.env.MAGPIE_MSMOLI_CONFIG = saved
  rmSync(dir, { recursive: true, force: true })
})

test("a spaced-out nickname of 17 characters, a piece of the token, is refused", async () => {
  // The tight arm catches a name whose own characters are the token's with a
  // space inserted; its flat length (14) is under the flat arm's floor, so
  // only tightName sees it.
  const dir = tmpDir("msmoli-tightname-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const token = "ms-tightok-1111-2222-3333-444455556666"
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
  await withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "ms-tightok -1111-bbbb" } } },
      [TX_PATH]: { body: { success: true, data: { records: [day()] } } },
    },
    async (fetch) => {
      const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
      assert.equal(c.outcome, "done", c.message)
      assert.ok(fetch.calls.includes("/api/v1/users/login/info"), "the fixture's nickname was never read")
      assert.deepEqual(writes, [], `a spaced piece of the token became the account name: ${JSON.stringify(writes)}`)
    },
  )
  if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
  else process.env.MAGPIE_MSMOLI_CONFIG = saved
  rmSync(dir, { recursive: true, force: true })
})

test("a name read that fails is not remembered as 'no name'", async () => {
  // rememberName inside the try only on success: a 403 on the name read must
  // not cache "" and short-circuit every later ask, or the account shows the
  // key tail for the rest of the process.
  const token = "ms-namereadfail-1111-2222-3333-444444444444"
  let reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) {
      reads += 1
      return reply({ status: 403, body: { success: false, message: "blocked" } })
    }
    return reply({ body: { success: true, data: { records: [day()] } } })
  }
  try {
    const a = await auth.checkin(async () => ({ type: "api", key: token }))
    const b = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(a.outcome, "done", a.message)
    assert.equal(b.outcome, "done", b.message)
    assert.equal(reads, 2, "the second ask must try the name read again")
  } finally {
    globalThis.fetch = real
  }
})

test("a budget already spent caps the wait for the write-back", async () => {
  // The cap is min(WRITE_WAIT_MS, what is left of the hook budget). A test
  // that lets the whole 3s go by cannot tell the two apart; this one leaves
  // the hook a few hundred milliseconds and pins that the answer comes back
  // in about that.
  // anchored on the clock the suite runs under (the shifted mode moves it to
  // 2030) and advanced by performance.now() — real, monotonic elapsed time.
  // The ticking-clock run moves every Date.now() read from a test by a second
  // and wraps every 60 reads; a wrap between arming the budget and spending
  // it flipped the expected 500ms into a full 3s.
  const realNow = Date.now
  const t0 = performance.now()
  const at0 = Date.now()
  let skew = 0
  Date.now = () => at0 + (performance.now() - t0) + skew
  try {
    await withNameDir("msmoli-shortbudget-", async (_, writes, dir) => {
      const real2 = globalThis.fetch
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname
        if (path.endsWith("login/info")) {
          skew += 24_500 // the reads themselves ate the budget
          return reply({ body: { Code: 200, Success: true, Data: { NickName: "Cap" } } })
        }
        return reply({ body: { success: true, data: { records: [day()] } } })
      }
      const client = await MsmoliPlugin({
        directory: dir,
        client: {
          auth: {
            set: () => new Promise(() => {}), // a lock held by another process
          },
        },
      })
      try {
        // performance.now, not Date.now: the ticking-clock run patches
        // Date.now to jump a second per read, and an elapsed time measured
        // with it counted the shim's own offsets as waiting.
        const started = performance.now()
        const r = await client.auth.checkin(async () => ({ type: "api", key: "ms-shortbudget-0000-0000-000000000001" }))
        const ms = performance.now() - started
        assert.equal(r.outcome, "done", `the claim landed and is answered: ${r.message}`)
        assert.ok(ms < 2000, `the write held the hook past its budget: ${ms}ms`)
      } finally {
        globalThis.fetch = real2
      }
    })
  } finally {
    Date.now = realNow
  }
})

test("a hanging fresh read is capped by the budget, not by the fixed wait", async () => {
  // The write-back re-reads the sign-in before writing; that read takes the
  // host's store lock and can hang. Its cap is min(WRITE_WAIT_MS, what is left
  // of the hook budget) — the same rule as the write's. A cap that ignored the
  // budget (a fixed 3s) would hold a hook with 500ms left for 3 more seconds,
  // past the number scope.md promises. Measured on the wall clock, because
  // the injected skew is what makes the budget small and would also distort a
  // Date.now-based measurement.
  // same anchor-and-advance as the write-cap test above: the ticking-clock
  // shim drifts every Date.now() read from a test, and the shifted mode moves
  // the clock to another year — neither may sit between arming the budget and
  // spending it
  const realNow = Date.now
  const t0 = performance.now()
  const at0 = Date.now()
  let skew = 0
  Date.now = () => at0 + (performance.now() - t0) + skew
  try {
    await withNameDir("msmoli-readcap-", async (client, writes) => {
      const real2 = globalThis.fetch
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname
        if (path.endsWith("login/info")) {
          skew += 24_500 // the reads ate the budget; ~500ms is left
          return reply({ body: { Code: 200, Success: true, Data: { NickName: "Cap" } } })
        }
        return reply({ body: { success: true, data: { records: [day()] } } })
      }
      let calls = 0
      try {
        const started = performance.now()
        const r = await client.auth.checkin(async () => {
          calls += 1
          if (calls === 1) return { type: "api", key: "ms-readcap-0000-0000-000000000001" }
          return new Promise(() => {}) // the store lock, held elsewhere
        })
        const ms = performance.now() - started
        assert.equal(r.outcome, "done", `the claim landed and is answered: ${r.message}`)
        assert.ok(ms < 1500, `a hanging fresh read held the hook ${ms}ms with 500ms of budget left`)
        assert.deepEqual(writes, [], `a read that never answered was written over: ${JSON.stringify(writes)}`)
      } finally {
        globalThis.fetch = real2
      }
    })
  } finally {
    Date.now = realNow
  }
})

test("a field added while the hook runs survives a write-back under the same key", async () => {
  // The fresh read is not only for a key that changed: the host's sign-in can
  // gain a field while the ledger is being read, and auth.set replaces the
  // whole object. With the stale copy as the base, that field was dropped and
  // the name write-back still looked like a success.
  const dir = tmpDir("msmoli-racefield-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const token = "ms-racefield-1111-2222-3333-444444444444"
  let current = { type: "api", key: token }
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (new URL(url).pathname.endsWith("/login/info")) {
      current = { type: "api", key: token, addedWhileRequestPending: "keep" }
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    return reply({ body: { success: true, data: { records: [] } } })
  }
  try {
    const c = await p.auth.checkin(async () => ({ ...current }))
    assert.notEqual(c.outcome, "failed", c.message)
    assert.equal(writes.length, 1, `expected the name written back once: ${JSON.stringify(writes)}`)
    assert.equal(writes[0].body.accountId, "alice")
    assert.equal(writes[0].body.addedWhileRequestPending, "keep", "a field added meanwhile was dropped")
  } finally {
    globalThis.fetch = real
  }
  if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
  else process.env.MAGPIE_MSMOLI_CONFIG = saved
  rmSync(dir, { recursive: true, force: true })
})

test("a row with a blank stamp does not make today's ledger look finished", async () => {
  // `"" < today` is true, so an unparsed stamp read as an old row and ended
  // dayRows on page 1. The grant on page 2 was then never read, and a day
  // that did land was reported as no grant.
  const token = "ms-blankstamp-1111-2222-3333-444444444444"
  const first = [...Array.from({ length: 49 }, (_, i) => spend(0, 1, today, `b${i}`)), spend(0, 1, "")]
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    const n = Number(u.searchParams.get("page"))
    return reply({ body: { success: true, data: { total: 60, records: n === 1 ? first : n === 2 ? [day()] : [] } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.outcome, "done", `a grant on page 2 was missed: ${JSON.stringify(c)}`)
    assert.equal(c.credit, 200, `the grant was not counted: ${JSON.stringify(c)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a name that frames a 16-character piece of the token is refused", async () => {
  // The piece is short enough that neither "the name is the token" nor "the
  // name sits inside the token" answers for it (insideToken needs 20 flat
  // characters), and framing keeps it out of both. Only the mask's own run
  // test sees it — and the mask would print that run masked on the card while
  // plugin-auth.json held it whole on disk.
  const dir = tmpDir("msmoli-framed16-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const token = "ms-aabb1111ccdd-2222-3333-444444444444"
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
  await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 5 } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "玩家 aabb1111ccdd" } } },
      [TX_PATH]: { body: { success: true, data: { records: [day()] } } },
    },
    async () => {
      const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
      assert.equal(c.outcome, "done", c.message)
      assert.deepEqual(writes, [], `a framed piece of the key became the account name: ${JSON.stringify(writes)}`)
      const u = await p.auth.usage(async () => ({ type: "api", key: token }))
      assert.equal(u.user, "", `a framed piece of the key reached the card: ${u.user}`)
    },
  )
  if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
  else process.env.MAGPIE_MSMOLI_CONFIG = saved
  rmSync(dir, { recursive: true, force: true })
})

// ---- Round forty: the final review's findings, each pinned -----------------

test("an upper-cased or full-width echo of the key is masked on the card", async () => {
  // The mask compared bytes: a server that upper-cases its log or answers in
  // full-width characters was echoing the same key in another spelling, and
  // the whole key reached the card.
  const token = "ms-casetest-1111-2222-3333-444455556666"
  const upper = token.toUpperCase()
  const wide = token.replace(/[0-9a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).replace(/-/g, "－")
  for (const [name, echo] of [["upper", upper], ["wide", wide]]) {
    assert.equal(echo.normalize("NFKC").toLowerCase(), token, `${name}: the fixture is the same key`)
    const u = await withFetch(
      { "/openapi/v1/magicubes/balance": { status: 500, body: { success: false, message: `bad session ${echo} end` } } },
      () => auth.usage(async () => ({ type: "api", key: token })),
    )
    assert.ok(!u.error.includes(echo), `${name}: the whole echo reached the card: ${u.error}`)
    assert.match(u.error, /ms-\w…\w{4}/, `${name}: it is masked as the key: ${u.error}`)
    assert.ok(!u.error.includes(echo.slice(0, 20)), `${name}: a long front survived: ${u.error}`)
  }
})


test("an upper-cased piece of the key is masked on the card", async () => {
  // The whole key upper-cased is caught by its shape even without folding, so
  // this fixture is a piece of it, no "ms-" prefix, cut into short upper-case
  // words. No word is long enough to read as a key on its own, and the shape
  // test has nothing to match: only folding the message character by character
  // lines it up with the key.
  const token = "ms-casetest-1111-2222-3333-444455556666"
  const echo = "CASE-TEST-1111-2222-3333-4444"
  const u = await withFetch(
    { "/openapi/v1/magicubes/balance": { status: 500, body: { success: false, message: `bad session ${echo} end` } } },
    () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.ok(!u.error.includes("CASE-TEST"), `the upper-cased piece reached the card: ${u.error}`)
  assert.ok(!u.error.includes("3333-4444"), `the tail of the piece reached the card: ${u.error}`)
  assert.match(u.error, /ms-c…6666/, `it is masked as the key: ${u.error}`)
})

test("an upper-cased, full-width or chunked nickname is refused and masked", async () => {
  // Same spellings through the nickname door: it is written to
  // plugin-auth.json as accountId, where the card's mask does not reach — and
  // the chunked form ("ms-0123abcd4567x 89ef…") leaves pieces each under the
  // mask's floor while spelling the key once the filler is dropped.
  //
  // One token per spelling, and the login/info read is counted: `names` is
  // keyed by token, so reusing one token made every case after the first ride
  // the cache and never read its own nickname — the loop passed on whichever
  // fixture came first. The usage read needs its balance answer too, or a 404
  // leaves `u.user` undefined and "the card stayed empty" passes for the wrong
  // reason.
  for (const [name, make] of [
    ["upper", (t) => t.toUpperCase()],
    ["wide", (t) => t.replace(/[0-9a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).replace(/-/g, "－")],
    ["chunked", (t) => t.slice(3).match(/.{1,11}/g).join("x ")],
  ]) {
    const token = `ms-nickform-${name}-2222-3333-444455556666`.slice(0, 44)
    const nick = make(token)
    const dir = tmpDir("msmoli-nickform-")
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const saved = process.env.MAGPIE_MSMOLI_CONFIG
    delete process.env.MAGPIE_MSMOLI_CONFIG
    const writes = []
    let reads = 0
    let pasted = false
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    try {
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
          [BALANCE_PATH]: { body: { success: true, data: { available_balance: 0 } } },
        },
        async () => {
          const real = globalThis.fetch
          globalThis.fetch = async (url, init) => {
            if (new URL(url).pathname.endsWith("login/info")) reads += 1
            return real(url, init)
          }
          try {
            const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
            assert.equal(c.outcome, "done", c.message)
            assert.ok(reads >= 1, `${name}: the nickname fixture was never read`)
            const u = await p.auth.usage(async () => ({ type: "api", key: token }))
            assert.ok(!u.error, `${name}: the card read failed before it could be judged: ${JSON.stringify(u)}`)
            assert.equal(u.user, "", `${name}: the echo reached the card: ${JSON.stringify(u.user)}`)
          } finally {
            globalThis.fetch = real
          }
        },
      )
      assert.deepEqual(writes, [], `${name}: the echo became the accountId: ${JSON.stringify(writes)}`)
    } finally {
      if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
      else process.env.MAGPIE_MSMOLI_CONFIG = saved
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("a remembered site that times out or answers 4xx still tries the other one", async () => {
  testables.sites.clear()
  const token = "ms-stalesite-0000-0000-0000-000000000077"
  try {
    // learn the domestic site
    await withFetch(
      {
        "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
      },
      () => auth.usage(async () => ({ type: "api", key: token })),
    )
    assert.equal(testables.sites.get(token).site, CN_ORIGIN)
    const real = globalThis.fetch
    try {
      for (const [name, fail] of [
        // a real timeout, not a transport error: saidFailure words anything
        // matching /timeout/i as one, and it is the error siteRead's catch was
        // widened for. A TypeError answered "network", which is a different
        // path and let a "stop on timeout" regression pass this fixture.
        ["timeout", () => { throw new Error("timeout") }],
        ["transport", () => { throw new TypeError("fetch failed") }],
        ["4xx", () => reply({ status: 404, body: { success: false, message: "not found" } })],
      ]) {
        testables.sites.set(token, testables.CN) // the phase under test starts on the domestic site
        const origins = []
        globalThis.fetch = async (url) => {
          const u = new URL(url)
          origins.push(u.origin)
          if (u.origin === CN_ORIGIN) return fail()
          if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 7 } } })
          return reply({ body: { success: true, data: { records: [] } } })
        }
        const u = await auth.usage(async () => ({ type: "api", key: token }))
        assert.equal(u.balance, "7 魔粒可用", `${name}: the other site's answer was lost: ${JSON.stringify(u)}`)
        assert.ok(origins.includes(INTL_ORIGIN), `${name}: the other site was never asked`)
      }
    } finally {
      globalThis.fetch = real
    }
  } finally {
    testables.sites.clear()
  }
})

// node:test's own timeout runs on setTimeout, so a mock timer freezes it too and
// a hanging fixture cannot be caught by a { timeout }. Real timers cannot drive
// the hook past its 3s cap in a test. This fake patches only globalThis.setTimeout
// — the lookup the plugin's bare `setTimeout` resolves — so everything else in
// the process (including node:test) keeps its real timers, and it can be
// advanced by hand: tick(ms) runs the callbacks now due. Timer objects carry an
// unref() because waitFor calls it.
function fakeClock() {
  const real = globalThis.setTimeout
  let now = 0
  const due = []
  return {
    real,
    install() {
      globalThis.setTimeout = (fn, ms, ...args) => {
        const timer = { when: now + Math.max(0, Number(ms) || 0), fn, args, done: false, unref() {} }
        due.push(timer)
        return timer
      }
    },
    restore() {
      globalThis.setTimeout = real
    },
    tick(ms) {
      now += ms
      for (;;) {
        const ready = due.filter((t) => !t.done && t.when <= now)
        if (!ready.length) return
        for (const t of ready) {
          t.done = true
          t.fn(...t.args)
        }
      }
    },
  }
}

test("a write-back whose fresh read fails or hangs writes nothing", { timeout: 15000 }, async () => {
  // auth.set replaces the whole sign-in: writing on the copy from the start of
  // the hook undoes an edit made meanwhile. An unreadable store means the
  // freshest state is unknown, and an unknown state is not written over.
  for (const [name, second] of [
    ["rejects", async () => { throw new Error("store temporarily unreadable") }],
    ["hangs", () => new Promise(() => {})],
  ]) {
    const dir = tmpDir("msmoli-reread-")
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const saved = process.env.MAGPIE_MSMOLI_CONFIG
    delete process.env.MAGPIE_MSMOLI_CONFIG
    const writes = []
    const token = `ms-reread-${name}-0000-0000-0000-000000000001`
    let calls = 0
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    const clock = name === "hangs" ? fakeClock() : null
    try {
      if (clock) clock.install()
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
        },
        async () => {
          const pending = p.auth.checkin(async () => {
            calls += 1
            return calls === 1 ? { type: "api", key: token } : second()
          })
          if (clock) {
            // let the hook reach the waiting read on its own microtasks, then move
            // the fake clock past WRITE_WAIT_MS so the cap fires while the read
            // is still pending. The race against a real timer turns a hook that
            // ignores the cap into a failed assertion here, not a silent hang.
            await new Promise((resolve) => setImmediate(resolve))
            clock.tick(3001)
          }
          const c = await Promise.race([
            pending,
            new Promise((_, reject) => (clock ?? { real: setTimeout }).real(() => reject(new Error("the check-in did not return once the read hung")), 8000)),
          ])
          assert.equal(c.outcome, "done", `${name}: ${c.message}`)
        },
      )
      assert.deepEqual(writes, [], `${name}: a write was made on a state the hook could not read`)
    } finally {
      if (clock) clock.restore()
      if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
      else process.env.MAGPIE_MSMOLI_CONFIG = saved
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("a before-ledger that could not be finished is a failed day, not an absent grant", async () => {
  const token = "ms-partialbefore-0000-0000-0000-000000000123"
  let secondReads = 0
  const real = globalThis.fetch
  const first = [...Array.from({ length: 50 }, (_, i) => spend(0, 1, today, `p${i}`))]
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    const page = Number(u.searchParams.get("page"))
    if (page === 1) return reply({ body: { success: true, data: { total: 51, records: first } } })
    // only the baseline read fails; the reads after the touch are whole and
    // still show nothing new
    secondReads += 1
    if (secondReads === 1) return reply({ status: 503, body: { success: false, message: "busy" } })
    return reply({ body: { success: true, data: { total: 51, records: [...first, spend(0, 1, daysBack(1))] } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.outcome, "failed", `a partial baseline must not settle the day: ${JSON.stringify(c)}`)
    assert.match(c.message, /账单读取不完整/)
  } finally {
    globalThis.fetch = real
  }
})

test("a cycle of pages is not summed twice, and the card says the walk fell short", async () => {
  const token = "ms-cyclepage-0000-0000-0000-000000000555"
  const a = Array.from({ length: 50 }, (_, i) => ({ ...spend(1, 1, today), model_tier: `a${i}` }))
  const b = Array.from({ length: 50 }, (_, i) => ({ ...spend(1, 1, today), model_tier: `b${i}` }))
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 5 } } })
    const page = Number(u.searchParams.get("page"))
    const records = page % 2 === 1 ? a : b
    return reply({ body: { success: true, data: { total: 200, records } } })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: token }))
    const line = u.windows?.[0]?.display ?? ""
    assert.match(line, /账单未读完，数字偏低/, `a cycling ledger must not read as complete: ${JSON.stringify(u)}`)
    assert.match(line, /今日用 100 /, `pages a and b, each counted once: ${line}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a streak walk cannot be filled out by a page the day walk already read", async () => {
  // F2: page 2 repeats page 2's own rows when the walk goes on. The day walk
  // has counted today's and yesterday's grants (100 distinct rows against a
  // total of 150); the streak walk then asks for page 3, gets that same page
  // again, and — without sharing what the day walk saw — counts it as the
  // missing 50 rows, calling the ledger whole and the run two days long off a
  // page that carries nothing new.
  const token = "ms-streakshared-0000-0000-0000-000000000667"
  const P = [day(), ...Array.from({ length: 49 }, (_, i) => spend(1, 1, today, `p${i}`))]
  const Y = (rows) => rows.map((r) => ({ ...r, gmt_created: yesterday }))
  const Q = Y([day({ rule_key: "daily_active" }), ...Array.from({ length: 49 }, (_, i) => spend(1, 1, today, `q${i}`))])
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    const page = Number(u.searchParams.get("page"))
    return reply({ body: { success: true, data: { total: 150, records: page === 1 ? P : Q } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.streak, undefined, `a repeated page completed the run: ${JSON.stringify(c)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a page repeated in the streak walk leaves the streak unsaid", async () => {
  const token = "ms-streakcycle-0000-0000-0000-000000000666"
  const first = [day(), ...Array.from({ length: 49 }, (_, i) => spend(1, 1, today, `c${i}`))]
  const second = [...Array.from({ length: 50 }, (_, i) => spend(1, 1, today, `d${i}`))]
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    const page = Number(u.searchParams.get("page"))
    const records = page === 1 ? first : second
    return reply({ body: { success: true, data: { total: 150, records } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.streak, undefined, `a repeated page was counted as the ledger's end: ${JSON.stringify(c)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a total below the rows it sits beside does not confirm a short page", async () => {
  const token = "ms-badtotal-0000-0000-0000-000000000777"
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 0 } } })
    const page = Number(u.searchParams.get("page"))
    const records = page === 1 ? [spend(100, 1, today)] : [day()]
    return reply({ body: { success: true, data: { total: page === 1 ? 0 : 2, records } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.outcome, "done", `the contradicted page ended the walk before the grant: ${JSON.stringify(c)}`)
    assert.equal(c.credit, 200, JSON.stringify(c))
  } finally {
    globalThis.fetch = real
  }
})

test("an extra page whose total is below its rows is not the end of the ledger", async () => {
  // The first page prints total 51 above its 50 rows; page 2 carries today's
  // grant and prints total 0 beside it — the server contradicting itself on
  // the page it is asked to trust. The walk used to add those rows and call
  // the ledger whole, answering done 200 for a day whose page was refuted by
  // its own number. A contradicted page proves nothing, so the walk cannot
  // finish and the answer is failed, not a claim.
  const token = "ms-contraextra-0000-0000-0000-000000000303"
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 0 } } })
    const page = Number(u.searchParams.get("page") ?? 1)
    if (page === 1)
      return reply({ body: { success: true, data: { total: 51, records: Array.from({ length: 50 }, (_, i) => spend(1, i + 1, today)) } } })
    return reply({ body: { success: true, data: { total: 0, records: [day()] } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.outcome, "failed", `a contradicted extra page was read as the end: ${JSON.stringify(c)}`)
    assert.equal(c.credit, undefined, `the refuted page's grant was reported as claimed: ${JSON.stringify(c)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("an extra page answered 202 is not the end of the ledger", async () => {
  const token = "ms-extra202-0000-0000-0000-000000000888"
  const first = [...Array.from({ length: 50 }, (_, i) => spend(0, 1, today, `e${i}`))]
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    const page = Number(u.searchParams.get("page"))
    if (page === 1) return reply({ body: { success: true, data: { total: 51, records: first } } })
    return reply({ status: 202, body: { success: true, data: { total: 51, records: [day()] } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.outcome, "failed", `a 202 is not an answer, let alone the end: ${JSON.stringify(c)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("an extra page answered 401 reports the confirmed expiry", async () => {
  // The first page's gate turns a 401 into the dead-token signal, and the card
  // and the check-in both report "expired" from it. An extra page's read went
  // around that gate: the 401 was swallowed, the walk was marked incomplete,
  // and a token the site had just refused was reported as fine.
  const token = "ms-extra401-0000-0000-0000-000000000777"
  const first = [...Array.from({ length: 50 }, (_, i) => spend(0, 1, today, `x${i}`))]
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    const page = Number(u.searchParams.get("page"))
    if (page === 1) return reply({ body: { success: true, data: { total: 51, records: first } } })
    return reply({ status: 401, body: { success: false, message: "expired" } })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: token }))
    assert.equal(u.signIn, "expired", `the refused page is an expiry: ${JSON.stringify(u)}`)
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.signIn, "expired", `the check-in must report it too: ${JSON.stringify(c)}`)
    assert.equal(c.outcome, "failed", "a day that could not be read is not a day without a grant")
  } finally {
    globalThis.fetch = real
  }
})

test("a claim that lands after midnight is the new day's grant", async () => {
  // The touch can cross Beijing midnight. Diffing the new day's rows against
  // the old day's baseline netted yesterday's Aliyun grant to zero and
  // reported 200 instead of the 250 that landed.
  const token = "ms-midnight-0000-0000-0000-000000000999"
  const realNow = Date.now
  const base = Date.parse("2026-11-06T15:59:59.800Z") // 23:59:59.800 +08
  let crossed = false
  Date.now = () => base + (crossed ? 2500 : 0)
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) {
      crossed = true
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    const rows = crossed
      ? [
          { gmt_created: "2026-11-07", type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 200 },
          { gmt_created: "2026-11-07", type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 },
          { gmt_created: "2026-11-06", type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 },
        ]
      : [{ gmt_created: "2026-11-06", type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 }]
    return reply({ body: { success: true, data: { total: rows.length, records: rows } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.outcome, "claimed", JSON.stringify(c))
    assert.equal(c.credit, 250, `yesterday's grant was netted against today's: ${JSON.stringify(c)}`)
    assert.equal(c.streak, 2, `the streak was anchored on yesterday: ${JSON.stringify(c)}`)
  } finally {
    Date.now = realNow
    globalThis.fetch = realFetch
  }
})

// tickDay is the Beijing date (YYYY-MM-DD) of the clock tick the mock is on
const tickDay = (tick) => new Date(Date.parse("2026-11-20T00:00:00.000Z") - tick * 86_400_000 + 8 * 3600_000).toISOString().slice(0, 10)

test("a day that keeps turning past the re-read cap is asked again, not answered for the old day", async () => {
  // The midnight re-read is capped at two rolls so a clock that keeps moving
  // cannot loop the hook. Past the cap the old code fell through to the
  // claimed/done branches with yesterday's baseline: the card said "今日已领取"
  // for a day the ledger had never been read on, and the host, seeing `done`,
  // settled the day without a claim. Past the cap the answer now says the day
  // turned and asks to be asked again.
  const token = "ms-midnightloop-0000-0000-000000000888"
  const realNow = Date.now
  // the hostile clock: every read of it lands on an earlier Beijing day, so
  // every baseline and every check "today" disagrees with the one before. The
  // hook's own budget is a deadline, and a deadline only moves further away —
  // the loop this test is about is the day one, not the clock one.
  let ticks = 0
  const start = Date.parse("2026-11-20T00:00:00.000Z")
  Date.now = () => start - ticks++ * 86_400_000
  const realFetch = globalThis.fetch
  let reads = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) {
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    reads += 1
    const rows = [{ gmt_created: tickDay(reads), type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 0 }]
    return reply({ body: { success: true, data: { total: rows.length, records: rows } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.outcome, "failed", `the old day's answer was settled as done: ${JSON.stringify(c)}`)
    assert.match(c.message, /零点/)
    assert.ok(reads <= 12, `the hook looped on a moving clock: ${reads} ledger reads`)
  } finally {
    Date.now = realNow
    globalThis.fetch = realFetch
  }
})

test("a baseline whose own read crosses midnight does not claim outside the new day's window", async () => {
  // Only under the plain clock: the ticking mode moves the plugin's own
  // Date.now reads forward every call, so an override that lets the read
  // through is not the instant this fixture describes — and one that froze
  // every read would turn the mode's own probe (two reads must differ) red.
  // The mode still runs the rest of the suite on this tree.
  if (Date.name !== "Date") {
    // said as a check, not a silent pass: a test that returns before its first
    // assertion is green in every mode, and this one guards the baseline
    // crossing midnight in the plain clock's terms. The premise that keeps the
    // fixture out of this mode is the shim's own — two reads advance.
    assert.notEqual(Date.now(), Date.now(), "the ticking clock shim is not ticking")
    return
  }
  // The gate judged the day the hook started on (23:59:59.5, its 08:30 target
  // long past); the baseline's first response landed after midnight, so its
  // rows belong to the new day — whose window has not opened. The midnight
  // re-check compares "now" with the baseline's day and sees them equal, so
  // the claim went out at 00:00:02 for the new day. The window is judged
  // again on the day the baseline actually read.
  await withWindow(["08:30", "10:00"], "2026-11-06 23:59:59", async () => {
    const realNow = Date.now
    const base = Date.parse("2026-11-06T23:59:59.5+08:00")
    let crossed = false
    Date.now = () => base + (crossed ? 2500 : 0)
    const realFetch = globalThis.fetch
    let reads = 0
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.pathname.endsWith("/login/info")) {
        crossed = true
        return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
      }
      reads += 1
      if (reads === 1) crossed = true
      const rows = crossed ? [{ gmt_created: "2026-11-07", type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 200 }] : []
      return reply({ body: { success: true, data: { total: rows.length, records: rows } } })
    }
    try {
      const c = await auth.checkin(async () => ({ type: "api", key: "ms-midbase-0000-0000-0000-000000000777" }))
      assert.equal(c.outcome, "failed", `a claim outside the new day's window: ${JSON.stringify(c)}`)
      assert.match(c.message, /后自动领取/)
    } finally {
      Date.now = realNow
      globalThis.fetch = realFetch
    }
  })
})

test("a midnight ask that crosses the day does not claim outside the configured window", async () => {
  // the window was read once, for the day the hook started on; the touch
  // pushed the clock past midnight, the baseline was re-read for the new day,
  // and the claim went out at 00:00:10 (measured) — the very thing a window
  // configured at 08:30 exists to say no to. The window is read again for the
  // day the baseline now belongs to, and an ask that is not due answers failed
  await withWindow(["08:30", "10:00"], "2026-11-06 23:59:59", async () => {
    const realNow = Date.now
    const base = Date.parse("2026-11-06T23:59:59+08:00")
    let crossed = false
    Date.now = () => base + (crossed ? 11_000 : 0)
    const realFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.pathname.endsWith("/login/info")) {
        crossed = true
        return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
      }
      const rows = crossed ? [{ gmt_created: "2026-11-07", type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 200 }] : []
      return reply({ body: { success: true, data: { total: rows.length, records: rows } } })
    }
    try {
      const c = await auth.checkin(async () => ({ type: "api", key: "ms-midwin-0000-0000-0000-000000000777" }))
      assert.equal(c.outcome, "failed", `a claim outside the window: ${JSON.stringify(c)}`)
      assert.match(c.message, /后自动领取/)
    } finally {
      Date.now = realNow
      globalThis.fetch = realFetch
    }
  })
})

test("a day already claimed before midnight answers the new day's grant", async () => {
  // The other half of the midnight case: the day's grant was already on the
  // ledger when the hook started (claimed), and the touch into login/info
  // crosses midnight. The old code used the pre-midnight baseline and the
  // pre-midnight day, so the new day's 250 read as "today 250" with the old
  // day's streak — the new day was settled without being claimed.
  const token = "ms-midnightclaimed-0000-0000-000000000777"
  const realNow = Date.now
  const base = Date.parse("2026-11-06T15:59:59.800Z") // 23:59:59.800 +08
  let crossed = false
  Date.now = () => base + (crossed ? 2500 : 0)
  const row = (on, amount) => ({ gmt_created: on, type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: amount })
  const realFetch = globalThis.fetch
  let reads = 0
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) {
      crossed = true
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    }
    reads += 1
    // the first read is the pre-midnight baseline: today (the 6th) already has
    // its grant plus a bind bonus. Every later read is the new day: its own
    // daily 200, its bind bonus, and the old day's grant is still on page 1.
    const rows = reads === 1
      ? [day({ gmt_created: "2026-11-06" }), row("2026-11-06", 50)]
      : [
          { gmt_created: "2026-11-07", type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 200 },
          row("2026-11-07", 50),
          day({ gmt_created: "2026-11-06" }),
          row("2026-11-06", 50),
        ]
    return reply({ body: { success: true, data: { total: rows.length, records: rows } } })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.ok(reads >= 2, `the day walk was not redone for the new day: ${reads} read(s)`)
    assert.equal(c.outcome, "claimed", JSON.stringify(c))
    // both of the new day's daily grants (the check-in 200 and a bind bonus
    // 50) are this run's: the baseline was the old day's, so nothing in the
    // new day can be an older grant
    assert.equal(c.credit, 250, `the new day's grant was not reported as this run's: ${JSON.stringify(c)}`)
    // and the same ledger WITHOUT the window configured still claims: the
    // midnight gate is the window's, not a blanket "never at midnight"
    {
      const realNow2 = Date.now
      let crossed2 = false
      const base2 = Date.parse("2026-11-06T23:59:59.800+08:00")
      Date.now = () => base2 + (crossed2 ? 2500 : 0)
      const rf = globalThis.fetch
      globalThis.fetch = async (url) => {
        const u = new URL(url)
        if (u.pathname.endsWith("/login/info")) {
          crossed2 = true
          return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
        }
        const rows = crossed2
          ? [{ gmt_created: "2026-11-07", type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 200 }]
          : []
        return reply({ body: { success: true, data: { total: rows.length, records: rows } } })
      }
      try {
        const c2 = await auth.checkin(async () => ({ type: "api", key: "ms-midnight-nw-0000-0000-0000-000000000aaa" }))
        assert.equal(c2.outcome, "claimed", `no window configured, so midnight is claimable: ${JSON.stringify(c2)}`)
      } finally {
        Date.now = realNow2
        globalThis.fetch = rf
      }
    }
    assert.equal(c.streak, 2, `the streak was anchored on the old day: ${JSON.stringify(c)}`)
  } finally {
    Date.now = realNow
    globalThis.fetch = realFetch
  }
})

test("a day whose only grant is the Aliyun one is not described as no grant", async () => {
  const token = "ms-aliyunonly-0000-0000-0000-000000001010"
  const row = { gmt_created: today, type: "EARN", rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 }
  await withWindow(false, `${today} 14:00:00`, () => withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { total: 1, records: [row] } } },
    },
    async () => {
      // twice: after noon the first ask buys a half-hour re-check (`until`),
      // and the wording this test is about is the one after that moment
      await auth.checkin(async () => ({ type: "api", key: token }))
      const c = await laterClock(31 * 60e3, () => auth.checkin(async () => ({ type: "api", key: token })))
      assert.equal(c.outcome, "inactive", JSON.stringify(c))
      assert.doesNotMatch(c.message, /没有到账记录/, `the ledger had a grant: ${c.message}`)
      assert.match(c.message, /有到账/)
    },
  ))
})

test("a day whose only grant is a promotion is not described as no grant either", async () => {
  // the pinned case above is the Aliyun rule, which is a daily rule; a
  // promotion (any other rule_key) is still a grant the card counts in 今日领取,
  // so the check-in must not tell the user the ledger has nothing for the day
  // while the card shows the credit that landed
  const token = "ms-promoonly-0000-0000-0000-000000001011"
  const row = { gmt_created: today, type: "EARN", rule_key: "public_model_aigc", title: "AIGC 推广活动", total_amount: 50 }
  await withWindow(false, `${today} 14:00:00`, () => withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { total: 1, records: [row] } } },
    },
    async () => {
      await auth.checkin(async () => ({ type: "api", key: token }))
      const c = await laterClock(31 * 60e3, () => auth.checkin(async () => ({ type: "api", key: token })))
      assert.equal(c.outcome, "inactive", JSON.stringify(c))
      assert.doesNotMatch(c.message, /没有到账记录/, `the ledger had a grant: ${c.message}`)
      assert.match(c.message, /有到账/)
    },
  ))
})

test("an impossible calendar date does not end the ledger or streak walk", async () => {
  // "2026-00-00" has the right shape and sorts before every real day, so a
  // shape-only check read it as an old row and stopped the walk on page 1.
  const token = "ms-badcal-0000-0000-0000-000000000202"
  const first = [...Array.from({ length: 49 }, (_, i) => spend(1, 1, today, `x${i}`)), spend(1, 1, "2026-00-00")]
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 0 } } })
    const page = Number(u.searchParams.get("page"))
    return reply({ body: { success: true, data: { total: 51, records: page === 1 ? first : [day()] } } })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: token }))
    assert.match(u.windows?.[0]?.display ?? "", /领 200/, `the grant on page 2 was skipped: ${JSON.stringify(u)}`)
    const c = await auth.checkin(async () => ({ type: "api", key: token }))
    assert.equal(c.outcome, "done", JSON.stringify(c))
  } finally {
    globalThis.fetch = real
  }
})

test("a streak walk over an impossible stamp keeps going", () => {
  // "2026-02-30" has the day shape but names a date that does not exist; a
  // shape-only check read it as older than the gap and ended the run on the
  // spot. The rows in hand are fewer than `total`, so a real break can only
  // come from a row the walk can see — and this row is not one. The correct
  // walk reads the next page and finds yesterday-2, for a run of 3; the
  // shape-only check answers 2 without reading anything.
  const rows = [
    { gmt_created: today, type: "EARN", rule_key: "daily_active" },
    { gmt_created: daysBack(1), type: "EARN", rule_key: "daily_active" },
    { gmt_created: "2026-02-30", type: "SPEND_CONFIRM" },
  ]
  let reads = 0
  const readPage = async () => {
    reads += 1
    return [{ gmt_created: daysBack(2), type: "EARN", rule_key: "daily_active" }]
  }
  return streakOf(rows, today, 4, readPage, Infinity).then((n) => {
    assert.equal(reads, 1, `the impossible stamp ended the walk early (reads ${reads})`)
    assert.equal(n, 3, `streak ${n}`)
  })
})

// ── Round forty-one: the sixth review's findings, each pinned ───────────────
// The final review's leak was a key cut into pieces the mask's floor did not
// reach; its correctness findings were a ledger summed around a moving window,
// a 401 absorbed by the walks that run after a claim, and a budget that did
// not cover the first getAuth. Each has a fixture here that fails without the
// guard.

test("a key broken into eight-character pieces and joined by a letter is masked", async () => {
  const token = "ms-eighthchunk-0000-0000-0000-000000abcd"
  const body = token.slice(3)
  const echo = body.match(/.{1,8}/g).join("x ")
  for (const where of ["title", "error"]) {
    const responses =
      where === "title"
        ? {
            "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
            [TX_PATH]: { body: { success: true, data: { records: [day({ title: echo })], total: 1 } } },
          }
        : { [BALANCE_PATH]: { status: 500, body: { success: false, message: `bad ${echo} end` } } }
    const out = await withFetch(responses, async () => {
      if (where === "title") return (await auth.checkin(async () => ({ type: "api", key: token }))).message
      return (await auth.usage(async () => ({ type: "api", key: token }))).error
    })
    assert.ok(!out.includes(echo), `${where}: the joined pieces reached the text: ${out}`)
    // each piece of it too. The literal "01234567x" that used to be asserted
    // on belongs to another fixture's token, so it passed without looking at
    // anything this test writes.
    for (const piece of body.match(/.{1,8}/g)) {
      assert.ok(!out.includes(piece), `${where}: the piece ${piece} survived: ${out}`)
    }
      assert.match(out, /ms-e…abcd/, `${where}: it is masked as the key: ${out}`)
  }
})

test("a nickname that hides the key behind a leading stray letter is refused", async () => {
  // The forward greedy walk takes the leading f at the token's last position
  // and the rest of the body has nowhere to go after it; the backward walk
  // reads the same letters and finds the body.
  const H = "0123456789abcde0".repeat(2).slice(0, 31) + "f"
  const token = "ms-" + H
  const nick = "f " + H.match(/.{1,8}/g).join("x ")
  const dir = tmpDir("msmoli-trapped-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
  try {
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
        [TX_PATH]: { body: { success: true, data: { records: [day()], total: 1 } } },
      },
      async () => {
        const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(c.outcome, "done", c.message)
        assert.deepEqual(writes, [], `the trapped echo became the account name: ${JSON.stringify(writes)}`)
        const u = await p.auth.usage(async () => ({ type: "api", key: token }))
        assert.equal(u.user ?? "", "", `the trapped echo reached the card: ${u.user}`)
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a nickname that is another key in full width is refused", async () => {
  const token = "ms-wideforeign-0000-0000-0000-000000abcd"
  // the double hyphen and underscore survive NFKC unchanged: a nameShape that
  // tightens the folded name before testing it has to mask this one, and the
  // spelling of the key is what makes that test possible
  const other = "ms--fedcba98_7654-3210-fedcba98_7654-3210"
  const wide = other.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))
  const dir = tmpDir("msmoli-wideforeign-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
  try {
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: wide } } },
        [TX_PATH]: { body: { success: true, data: { records: [day()], total: 1 } } },
      },
      async () => {
        const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(c.outcome, "done", c.message)
        assert.deepEqual(writes, [], `another key in full width became the account name: ${JSON.stringify(writes)}`)
      },
    )
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a nickname written as another key with an underscore in it is refused too", async () => {
  // nameShape's ms- arm listed the characters a hyphenated key is written in
  // and stopped there: ms-foreign_key-1234-5678-9012 carries an underscore, the
  // card's own mask recognises the shape, and the narrow arm passed it through
  // to be stored as accountId — the one field the card's mask does not reach.
  // The shape every header can carry is the key's, not one spelling of it.
  const token = "ms-underscore-0000-0000-0000-0000abcd"
  for (const nick of ["ms-foreign_key-1234-5678-9012", "ms-foreign+key=1234-5678-9012"]) {
    const dir = tmpDir("msmoli-underscore-nick-")
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const saved = process.env.MAGPIE_MSMOLI_CONFIG
    delete process.env.MAGPIE_MSMOLI_CONFIG
    const writes = []
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    try {
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
          [TX_PATH]: { body: { success: true, data: { records: [day()], total: 1 } } },
        },
        async () => {
          const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
          assert.equal(c.outcome, "done", c.message)
          assert.deepEqual(writes, [], `${nick} became the account name: ${JSON.stringify(writes)}`)
        },
      )
    } finally {
      if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
      else process.env.MAGPIE_MSMOLI_CONFIG = saved
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("a nickname too long for the run test is refused without spending the hook's budget", async () => {
  // runsThrough measures the longest run a name shares with the key by a DP
  // over their two folded strings. Both are server/host-controlled and the DP
  // is synchronous: before the cap, a 128 KiB nickname against a 128 KiB
  // response spent ~19 s of CPU inside a 25 s hook. A name cut to 40 for the
  // write-back is never that long; refusing it costs nothing a user needs.
  const token = "ms-" + "0123456789abcdef".repeat(16)
  const nick = "z" + "0123456789abcdef".repeat(8192)
  const dir = tmpDir("msmoli-lcs-bound-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
  // cpu time, not wall: the work is the LCS bound's, not the machine's
  const t0 = process.cpuUsage()
  try {
    await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
        [TX_PATH]: { body: { success: true, data: { records: [day()], total: 1 } } },
      },
      async () => {
        const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(c.outcome, "done", c.message)
      },
    )
    const spent = process.cpuUsage(t0)
    const ms = (spent.user + spent.system) / 1000
    assert.ok(ms < 3000, `病理昵称耗时 ${Math.round(ms)}ms CPU，判定为 LCS 未设上界`)
    assert.deepEqual(writes, [], `一个不可能由用户选择的昵称被写回：${JSON.stringify(writes[0]?.body?.accountId?.slice(0, 60))}`)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ordinary names still reach the card and are written back", async () => {
  // The guards above must not eat the names users actually pick; the review
  // measured "MisonLiangWithALongName" being masked on the card and
  // "WangXiaoming2026" being refused as an account name.
  const cases = [
    ["ms-namecamel-0000-0000-0000-000000abcd", "MisonLiangWithALongName"],
    ["ms-namepinyin-0000-0000-0000-000000ab", "WangXiaoming2026"],
    ["ms-namewords-0000-0000-0000-000000abc", "Rebecca Deborah Bradford"],
  ]
  for (const [token, nick] of cases) {
    const dir = tmpDir("msmoli-nameok-")
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const saved = process.env.MAGPIE_MSMOLI_CONFIG
    delete process.env.MAGPIE_MSMOLI_CONFIG
    const writes = []
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => { writes.push(o) } } } })
    try {
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
          [TX_PATH]: { body: { success: true, data: { records: [day()], total: 1 } } },
          [BALANCE_PATH]: { body: { success: true, data: { available_balance: 0 } } },
        },
        async () => {
          const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
          assert.equal(c.outcome, "done", c.message)
          assert.equal(writes[0]?.body?.accountId, nick, `${nick} was not written back`)
          const u = await p.auth.usage(async () => ({ type: "api", key: token }))
          assert.equal(u.user, nick, `${nick} was masked on the card: ${JSON.stringify(u)}`)
        },
      )
    } finally {
      if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
      else process.env.MAGPIE_MSMOLI_CONFIG = saved
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("a page the server repeats does not settle the countdown", async () => {
  // A repeated page means the server is ignoring the page number, not that the
  // ledger ends there: the day's numbers the walk already has are the honest
  // answer, but a grant older than the repeat — which runs 24 hours and can
  // expire sooner — may sit on a page the walk never reached. Claiming the scan
  // done there named a later expiry as settled.
  const token = "ms-repxscan-0000-0000-0000-00000000ab"
  const rows = [day(), ...Array.from({ length: 49 }, (_, i) => ({ ...spend(1, i + 1, today), rule_key: `fill_${i}` }))]
  const pages = []
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 4 } } })
    const n = Number(u.searchParams.get("page"))
    pages.push(n)
    // page 2 and beyond repeat page 1: the server ignores the page number
    return reply({ body: { success: true, data: { records: rows } } })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: token }))
    assert.ok(!u.error, u.error)
    assert.match(u.windows[0].display, /到期时间可能更早/, `a repeated page settled the countdown: ${u.windows[0].display}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a page repeated with its fields in another order is the same page", async () => {
  // JSON.stringify keeps insertion order, so a server that serialises the same
  // rows with the keys in a different order made them read as new pages and
  // new rows: 49 spends were summed to 98. Identity has to sort the keys, not
  // trust the wire format. The server here prints total 100 while every page
  // after the first repeats the first — the honest answer is the 49 spends it
  // could see, with the ledger marked as not fully read.
  const token = "ms-fieldorder-0000-0000-0000-000000abcd"
  const rows = [day(), ...Array.from({ length: 49 }, (_, i) => spend(1, i + 1, today))]
  const reversed = rows.map((r) => Object.fromEntries(Object.entries(r).reverse()))
  const u = await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 0 } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      [TX_PATH]: { body: { success: true, data: { records: rows, total: 100 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: reversed, total: 100 } } },
    },
    () => auth.usage(async () => ({ type: "api", key: token })),
  )
  const shown = u.windows?.[0]?.display ?? ""
  assert.match(shown, /今日用 49 /, `the same rows in another field order were summed again: ${shown}`)
})

test("a page shifted between reads is not summed twice", async () => {
  // The server moving its window: the same grant sits at the bottom of one
  // page and the top of the next. The pages are not identical (a whole-page
  // stamp would not fire), so only per-row identity can see the repeat — and
  // without it the day's grant is counted twice and the card reads 领 400.
  // The rows on each page are distinct — spend() takes (amount, count, day),
  // so the earlier fixture's fourth argument was discarded and both pages were
  // one repeated row: the walk then saw "every row already counted", a branch
  // that fires without any shifting at all. The overlap is explicit here: the
  // tail row closes page 1 and opens page 2, and page 2 also carries a new
  // row, so the walk must dedupe one and count the other.
  const token = "ms-shiftedpg-0000-0000-0000-000000abcd"
  const spendId = (id) => ({ ...spend(0, 1, today), rule_key: "api_inference_" + id, id })
  const p1 = [day(), ...Array.from({ length: 48 }, (_, i) => spendId(`s${i}`)), spendId("tail")]
  const p2 = [day(), spendId("tail"), spendId("n50")]
  const u = await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 0 } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      [TX_PATH]: { body: { success: true, data: { records: p1, total: 52 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: p2, total: 52 } } },
    },
    () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.match(u.windows?.[0]?.display ?? "", /领 200/, `the same grant was counted twice: ${JSON.stringify(u)}`)
  assert.match(u.windows?.[0]?.display ?? "", /今日用 0 /, "the fixture's rows carry no spend")
})

test("a full page whose total is reached needs no next page", async () => {
  const token = "ms-fulltotal-0000-0000-0000-000000abcd"
  const rows = [day(), ...Array.from({ length: 49 }, (_, i) => spend(0, 1, today))]
  const c = await withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      [TX_PATH]: { body: { success: true, data: { records: rows, total: 50 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { status: 500, body: { success: false } },
    },
    () => auth.checkin(async () => ({ type: "api", key: token })),
  )
  assert.equal(c.outcome, "done", JSON.stringify(c))
  assert.ok(!String(c.message).includes("未读完"), `a complete ledger was called incomplete: ${c.message}`)
})

test("an unparseable 401 is the path, not the sign-in", async () => {
  // A proxy's HTML 401 is not ModelScope refusing the token; signing the
  // account out over it would tell the user to re-authenticate for a network
  // problem.
  const token = "ms-html401-0000-0000-0000-0000000abcd"
  const p = await withFetch({ [BALANCE_PATH]: { status: 401, raw: "<html>proxy auth required</html>" } }, () =>
    auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.ok(p.error, "the refusal still reaches the card")
  assert.notEqual(p.signIn, "expired", `a proxy challenge signed the account out: ${JSON.stringify(p)}`)
})

test("a 401 on the name lookup after the claim is reported too", async () => {
  // The name lookup runs after the day's answer was computed; its 401 was
  // swallowed by the catch, so a re-keyed sign-in was announced only on the
  // next ask. The claim stands — but the host must hear the token was refused.
  const token = "ms-name401-0000-0000-0000-0000000abcd"
  const c = await withFetch(
    {
      "/api/v1/users/login/info": { status: 401, body: { success: false, message: "expired" } },
      [TX_PATH]: { body: { success: true, data: { records: [day()], total: 1 } } },
    },
    () => auth.checkin(async () => ({ type: "api", key: token })),
  )
  assert.equal(c.outcome, "done", JSON.stringify(c))
  assert.equal(c.signIn, "expired", `the confirmed expiry was swallowed: ${JSON.stringify(c)}`)
})

test("a 401 met after the claim is reported without undoing it", async () => {
  // The streak walk and the name lookup run after the credit landed; a 401
  // there is still the token refused, and the host must hear it — but the
  // day's answer stands.
  const token = "ms-late401-0000-0000-0000-0000000abcd"
  const first = [day(), ...Array.from({ length: 49 }, (_, i) => spend(0, 1, today))]
  const second = [day({ gmt_created: yesterday }), ...Array.from({ length: 49 }, (_, i) => spend(0, 1, yesterday))]
  const c = await withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      [TX_PATH]: { body: { success: true, data: { records: first, total: 150 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: second, total: 150 } } },
      "/openapi/v1/magicubes/transactions?page=3&page_size=50": { status: 401, body: { success: false, message: "expired" } },
    },
    () => auth.checkin(async () => ({ type: "api", key: token })),
  )
  assert.equal(c.outcome, "done", JSON.stringify(c))
  assert.equal(c.signIn, "expired", `the confirmed expiry was swallowed: ${JSON.stringify(c)}`)
})

test("a sign-in that never answers is cut at the hook's own budget", { timeout: 15000 }, async () => {
  // The budget starts when the hook does, so the first getAuth is inside it:
  // a store lock held by another process could otherwise hold the sign-in
  // for longer than the whole hook is allowed to run, and the host's answer
  // would arrive after the number scope.md promises. A clock shift is not
  // enough to show this — the bound is armed with what is left at the moment
  // getAuth is called — so a hand-advanced timer stands in for the 25s.
  const clock = fakeClock()
  let fetches = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    fetches += 1
    return reply({ body: { success: true } })
  }
  clock.install()
  try {
    const pending = auth.checkin(() => new Promise(() => {}))
    await new Promise((resolve) => setImmediate(resolve))
    clock.tick(25_001)
    const c = await Promise.race([
      pending,
      new Promise((resolve) => clock.real(() => resolve("still waiting"), 200)),
    ])
    assert.notEqual(c, "still waiting", "the sign-in was never cut short")
    assert.equal(c.outcome, "failed", JSON.stringify(c))
    assert.match(c.message, /读取登录信息超时/, `the sign-in was not the thing cut short: ${c.message}`)
    assert.equal(fetches, 0, "the hook touched the network before it had a sign-in")
  } finally {
    clock.restore()
    globalThis.fetch = realFetch
  }
})

test("a budget already gone writes nothing back", async () => {
  const token = "ms-nowrite0-0000-0000-0000-0000000abcd"
  const realNow = Date.now
  const realFetch = globalThis.fetch
  const base = realNow()
  const writes = []
  Date.now = () => base
  try {
    const p = await MsmoliPlugin({ directory: tmpDir("msmoli-nowrite-"), client: { auth: { set: async (o) => writes.push(o) } } })
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.pathname.endsWith("/login/info")) {
        Date.now = () => base + 30_000
        return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
      }
      return reply({ body: { success: true, data: { records: [day()], total: 1 } } })
    }
    await p.auth.checkin(async () => ({ type: "api", key: token }))
  } finally {
    Date.now = realNow
    globalThis.fetch = realFetch
  }
  assert.deepEqual(writes, [], `a spent budget still took the store lock: ${JSON.stringify(writes)}`)
})

test("an echo whose pieces carry two filler characters is masked as one key", async () => {
  // maskEchoes steps over one character between two pieces of the key; two in
  // a row ("01234567xx 89abcdefxx …") was prose to it and the whole body
  // reached the card. Up to as many as the run has already matched are stepped
  // over now, and the pieces under MIN_ECHO are one echo.
  const token = "ms-0123456789abcdef0123456789abcdef"
  const echo = token.slice(3).match(/.{1,8}/g).join("xx ")
  for (const where of ["title", "error", "nickname"]) {
    const out = await withFetch(
      where === "title"
        ? {
            "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
            [TX_PATH]: { body: { success: true, data: { records: [day({ title: echo })], total: 1 } } },
          }
        : where === "error"
          ? { [BALANCE_PATH]: { status: 500, body: { success: false, message: `bad ${echo} end` } } }
          : {
              [BALANCE_PATH]: { body: { success: true, data: { available_balance: 5 } } },
              "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: echo } } },
              [TX_PATH]: { body: { success: true, data: { records: [day()], total: 1 } } },
            },
      async () => {
        const p = await MsmoliPlugin({ directory: tmpDir("msmoli-twofill-"), client: { auth: { set: async () => {} }, app: { log() {} } } })
        if (where === "title") return (await p.auth.checkin(async () => ({ type: "api", key: token }))).message
        if (where === "error") return (await p.auth.usage(async () => ({ type: "api", key: token }))).error
        const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
        return `${c.message}\n${(await p.auth.usage(async () => ({ type: "api", key: token }))).user ?? ""}`
      },
    )
    const flat = out.normalize("NFKC").replace(/\s/g, "")
    assert.ok(!flat.includes(token.slice(3)), `${where}: the joined pieces reached the text: ${out}`)
  }
})

test("a nickname that spells the key out and hides the run behind a stray letter is refused", async () => {
  // runsThrough counted one greedy pass in each direction, and a stray f (the
  // token's last character) at the front, and an m at the back, put the run
  // out of reach of both. The longest run the name shares with the key is what
  // is counted now, so a stray character at either end cannot hide it. An
  // ordinary name shares a few characters with any key and is still written.
  const dir = tmpDir("msmoli-runsthru-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const writeNick = async (token, nick) => {
    // a fresh plugin and a fresh state directory per case: the first run of a
    // key records that it has been seen, and a second run on the same key is a
    // different question than the one this test asks
    const one = tmpDir("msmoli-runsthru-case-")
    writeFileSync(join(one, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const writes = []
    const withClient = await MsmoliPlugin({ directory: one, client: { auth: { set: async (o) => writes.push(o) }, app: { log() {} } } })
    await withFetch(
      {
        [BALANCE_PATH]: { body: { success: true, data: { available_balance: 5 } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
        [TX_PATH]: { body: { success: true, data: { records: [day()], total: 1 } } },
      },
      async () => {
        const c = await withClient.auth.checkin(async () => ({ type: "api", key: token }))
        assert.equal(c.outcome, "done", c.message)
      },
    )
    rmSync(one, { recursive: true, force: true })
    return writes
  }
  try {
    for (const [token, nick, why] of [
      ["ms-0123456789abcde0123456789abcdef", "f 01234567x 89abcde0x 12345678x m", "a stray letter on both ends"],
      ["ms-aaaa1111-bbbb-2222-cccc-333344445555", "x aaaa1111-bbbb-2222 y", "a piece of a repeating key"],
      ["ms-aaaa1111-bbbb-2222-cccc-333344445555", "1 aaaa1111-bbbb-2222 z", "the same piece behind stray characters"],
    ]) {
      const writes = await writeNick(token, nick)
      assert.deepEqual(writes, [], `${why}: ${JSON.stringify(writes)}`)
    }
    // the control: a name is still written, so the refusals above are about the
    // name and not about every name. Its own token: the names map remembers a
    // refused name as "" for its token, and a fresh state directory does not
    // clear it.
    const writes = await writeNick("ms-cccc3333-dddd-4444-eeee-555566667777", "leep 2026")
    assert.equal(writes.length, 1, "an ordinary name is still written back")
    assert.equal(writes[0].body.accountId, "leep 2026")
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a full-width token in a host error is masked where no key is in hand", async () => {
  // hostText (getAuth itself failed) reaches cardText with no token at all, so
  // the exact split cannot run; the shape passes saw a word of full-width
  // characters, and NFKC put the whole key back together. The folded copy is
  // judged now, and the word as written is masked.
  const token = "ms-0123456789abcdef0123456789abcdef"
  const wide = token.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))
  for (const where of ["checkin", "usage"]) {
    const p = await MsmoliPlugin({ directory: tmpDir("msmoli-widehost-"), client: { auth: { set: async () => {} }, app: { log() {} } } })
    const bad = async () => {
      throw new Error("no key " + wide + " for provider")
    }
    const got = where === "checkin" ? await p.auth.checkin(bad) : await p.auth.usage(bad)
    const said = (got.message ?? got.error ?? "").normalize("NFKC")
    assert.ok(!said.includes(token), `${where}: the full-width key survived: ${said}`)
    assert.match(got.message ?? got.error, /for provider/, `${where}: the frame went too: ${said}`)
  }
})

test("a day whose total grew is not complete when the next page fails", async () => {
  // Codex round 13: page 1 printed 50 rows and a total of 50 (the day looked
  // whole), page 2 printed 10 more and a total of 60 (the first number was
  // refuted), and page 3 failed. The failure branch said "day done" because
  // dayDone had been set on page 1, and the day was reported whole with rows
  // still promised by the total. A failure behind a refuted total leaves the
  // day's numbers open.
  const token = "ms-growt-0000-0000-0000-0000000000ab"
  const rows = Array.from({ length: 60 }, (_, i) =>
    day({ gmt_created: today, type: "SPEND_CONFIRM", rule_key: "api_inference" + i, total_amount: 1, count: 1 }),
  )
  const u = await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 100 } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      [TX_PATH]: { body: { success: true, data: { records: rows.slice(0, 50), total: 50 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: rows.slice(50, 60), total: 60 } } },
      "/openapi/v1/magicubes/transactions?page=3&page_size=50": { status: 500, body: { success: false, message: "system busy" } },
    },
    () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.match(u.windows[0].display, /数字偏低|账单未读完|账单读取不完整/, `a refuted total was reported whole: ${JSON.stringify(u.windows[0])}`)
})

test("a ledger read to the page cap is a floor, not the end of the ledger", async () => {
  // dayRows read a full page with no `total` at the page cap as complete, and
  // a day of 300 rows answered 250 with no "未读完" and nothing on the
  // check-in's side to retry. Only a page older than the day, a page with room
  // to spare, or a total the rows account for proves the end.
  const token = "ms-pagecap-0000-0000-0000-00000000abcd"
  const rows = Array.from({ length: 300 }, (_, i) => day({ gmt_created: today, type: "SPEND_CONFIRM", rule_key: "api_inference" + i, total_amount: 1, count: 1 }))
  const u = await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 100 } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      [TX_PATH]: { body: { success: true, data: { records: rows.slice(0, 50), count: 50 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: rows.slice(50, 100), count: 50 } } },
    },
    () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.match(u.windows[0].display, /今日用 100 \/ 领 0 .*账单未读完，数字偏低/, JSON.stringify(u.windows[0]))
})

test("the day's walk reads four extra pages and no more", async () => {
  // DAY_PAGES had no test that could see its value: the cap case above hands
  // back only two pages, so 4→3 stayed green. Here the ledger is six full pages
  // of today's rows with no total, so only the cap ends the walk: pages 1–5 is
  // five reads of today's rows, and not one may be skipped (3) or one more
  // taken (5).
  const token = "ms-daypages-0000-0000-0000-0000000abcd"
  const rows = Array.from({ length: 300 }, (_, i) => day({ gmt_created: today, type: "SPEND_CONFIRM", rule_key: "api_inference" + i, total_amount: 1, count: 1 }))
  const responses = {
    [BALANCE_PATH]: { body: { success: true, data: { available_balance: 100 } } },
    "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
    [TX_PATH]: { body: { success: true, data: { records: rows.slice(0, 50) } } },
  }
  for (let page = 2; page <= 8; page += 1) {
    responses[`/openapi/v1/magicubes/transactions?page=${page}&page_size=50`] = {
      body: { success: true, data: { records: rows.slice((page - 1) * 50, page * 50) } },
    }
  }
  let calls = null
  const u = await withFetch(responses, () => {
    const before = globalThis.fetch
    const spy = (url) => {
      calls ??= []
      const q = new URL(url).searchParams.get("page")
      if (q) calls.push(Number(q))
      return before(url)
    }
    globalThis.fetch = spy
    return auth.usage(async () => ({ type: "api", key: token })).finally(() => {
      globalThis.fetch = before
    })
  })
  const shown = u.windows?.[0]?.display ?? JSON.stringify(u)
  assert.match(shown, /今日用 250 \/ .*账单未读完/, `five pages of 50, the cap one row short of the end: ${shown}`)
  assert.deepEqual(calls, [1, 2, 3, 4, 5], `the walk read the wrong pages: ${JSON.stringify(calls)}`)
})

test("a page that prints a grown total keeps the walk going", async () => {
  // The walk's stop test read the first page's `total`: a ledger that grew
  // between the reads printed 51 on page 1 and 52 on page 2, so the walk ended
  // on the old number with one row unread and the card said 51. The latest
  // number wins now.
  const token = "ms-grewtotal-0000-0000-0000-00000000abcd"
  const first = Array.from({ length: 50 }, (_, i) => day({ gmt_created: today, type: "SPEND_CONFIRM", rule_key: "api_inference" + i, total_amount: 1, count: 1 }))
  const u = await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 100 } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      [TX_PATH]: { body: { success: true, data: { records: first, total: 51 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: [day({ type: "SPEND_CONFIRM", rule_key: "api_inference_50", total_amount: 1, count: 1 })], total: 52 } } },
    },
    () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.match(u.windows?.[0]?.display ?? "", /今日用 51 /, `the row the second page promised was dropped: ${JSON.stringify(u)}`)
})

test("a short page that omits its total does not shrink the one page 1 printed", async () => {
  // totalOf answers "that is the whole ledger" for a short page with no
  // `total`, which is right for the page it was asked about and wrong as a
  // replacement for a number an earlier page printed: page 1 said 52, page 2
  // carried 5 rows and no total, the known 52 was replaced by 51 seen, the
  // walk stopped, and the 300 credits on page 3 were never read. Only a
  // number the server printed may move the total.
  const token = "ms-shortpage-0000-0000-0000-0000000abcd"
  const first = [day(), ...Array.from({ length: 49 }, (_, i) => spend(1, i + 1))]
  const second = Array.from({ length: 5 }, (_, i) => spend(1, 100 + i))
  const third = Array.from({ length: 5 }, (_, i) => spend(2, 200 + i))
  const u = await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 100 } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      [TX_PATH]: { body: { success: true, data: { records: first, total: 60 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: second } } },
      "/openapi/v1/magicubes/transactions?page=3&page_size=50": { body: { success: true, data: { records: third } } },
    },
    () => auth.usage(async () => ({ type: "api", key: token })),
  )
  const shown = u.windows?.[0]?.display ?? ""
  assert.match(shown, /今日用 64 /, `the page behind a short page's missing total was dropped: ${shown}`)
})

test("a bodyless 401 is a proxy's challenge, not the token being refused", async () => {
  // A bare 401 with no body (nginx's auth_request, a proxy's challenge) parsed
  // as {} — an object, so parsed — and expired the sign-in: the one 401 the
  // host cannot take back. An empty body is not an answer at all now.
  const token = "ms-empty401-0000-0000-0000-0000000abcd"
  const u = await withFetch({ [BALANCE_PATH]: { status: 401, raw: "" } }, () =>
    auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.equal(u.signIn, "", "a bodyless 401 signed the account out")
  assert.match(u.error ?? "", /401/, `the failure should still say which status it met: ${u.error}`)
  const c = await withFetch({ [TX_PATH]: { status: 401, raw: "" }, [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } } }, () =>
    auth.checkin(async () => ({ type: "api", key: token })),
  )
  assert.equal(c.signIn, undefined, "a bodyless 401 signed the account out on the check-in too")
})

test("a streak the walk could not see the end of is left out, not sent as 0", async () => {
  // The answer used to carry `streak: undefined`, which is not "said nothing":
  // the host reads it with num() and renders 0, so a card said "0 天" for a run
  // the plugin could not see the end of. The key must be absent instead.
  const token = "ms-nostreak-0000-0000-0000-0000000abcd"
  const first = [day(), ...Array.from({ length: 49 }, (_, i) => spend(0, 1, today))]
  const c = await withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      [TX_PATH]: { body: { success: true, data: { records: first } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { status: 500, raw: "boom" },
    },
    () => auth.checkin(async () => ({ type: "api", key: token })),
  )
  assert.equal(c.outcome, "done", JSON.stringify(c))
  assert.equal(Object.hasOwn(c, "streak"), false, `an unreadable run reached the host as a number: ${JSON.stringify(c)}`)
})

test("a slice of a key in a host error is masked even with no key in hand", async () => {
  // getAuth failed, so the mask has no key to compare against; the host's
  // message can still carry a 12–15-character slice of one. A slice like that
  // has no case mix and no length floor to catch it, so it is judged by its
  // shape: a run with no vowels, letters and digits alternating, or mostly
  // digits. A word — a provider name, a rule id — keeps its vowels.
  const cases = ["5gli9zadx8zg9jez", "d8e3a6f0b5c9"]
  for (const frag of cases) {
    const c = await withFetch({}, () => auth.checkin(async () => { throw new Error(`no key ${frag} for provider`) }))
    assert.equal(c.outcome, "failed", JSON.stringify(c))
    assert.ok(!c.message.includes(frag), `a key slice reached the card: ${c.message}`)
    assert.match(c.message, /no key .* for provider/, `the frame was lost: ${c.message}`)
  }
  // and the words this must not eat, in the same no-key path
  for (const w of ["modelscope", "workbuddy", "trae-global", "daily_active"]) {
    const u = await withFetch({}, () => auth.usage(async () => { throw new Error(`cannot reach ${w} right now`) }))
    assert.ok(u.error.includes(w), `${w} was masked as a key: ${u.error}`)
  }
})

// ── Round eleven: middot cuts, a name that reads as a key, a proxy's 401 ──

test("a key cut by middots or bullets is masked on the card too", async () => {
  // Codex's round-ten finding: the middot rule read a run only from a key's
  // front, so a foreign key cut one character per middot — the shape
  // NickName=[...].join("·") produces — went out whole, and a bare digest cut
  // the same way went out in pieces. The card's own "·" separator sits between
  // words and stays.
  const creds = ["AKIAIOSFODNN7EXAMPLE", "9f8e7d6c5b4a39281706f5e4d3c2b1a0", "ms-foreign-0123456789abcdef0123456789abcdef"]
  for (const c of creds) {
    for (const sep of ["·", "•", "··"]) {
      for (const n of [1, 2, 4]) {
        const cut = c.match(new RegExp(`.{1,${n}}`, "g")).join(sep)
        const shown = await withFetch({ [BALANCE_PATH]: { status: 500, body: { success: false, message: `NickName=[${cut}]` } } }, async () =>
          (await auth.usage(async () => ({ type: "api", key: "ms-middot-0000-0000-0000-000000000001" }))).error,
        )
        assert.ok(!String(shown).replace(/[^A-Za-z0-9]/g, "").includes(c.replace(/[^A-Za-z0-9]/g, "")), `${c.slice(0, 8)} cut ${n} by ${JSON.stringify(sep)}: the key reached the card whole: ${shown}`)
      }
    }
  }
  for (const t of ["Qwen3-Max · 调用返还", "today · 42 · points", "café · crème · brûlée", "version 1.2.3 · build 45"]) {
    const shown = await withFetch({ [BALANCE_PATH]: { status: 500, body: { success: false, message: t } } }, async () =>
      (await auth.usage(async () => ({ type: "api", key: "ms-middot-0000-0000-0000-000000000001" }))).error,
    )
    assert.ok(String(shown).includes(t), `ordinary text was masked: ${JSON.stringify(t)} → ${JSON.stringify(shown)}`)
  }
})

test("a nickname that is a name to the card is written back", async () => {
  // "ms-office 2016" was refused because nameShape asked the card's ms- body
  // question of the whole space-folded name; "CHRISTOPHER LEE 2026" was masked
  // to "CHRI…2026" on the card because the capitals reading does not know a
  // name from a key. Both are names the card shows untouched, write-back too.
  const nicks = ["ms-office 2016", "ms-cli 2026.11.9", "ms-interviewing", "CHRISTOPHER LEE 2026", "MisonLiangWithALongName"]
  for (const [q, nick] of nicks.entries()) {
    const dir = tmpDir("msmoli-name-")
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    await withDirectory(dir, async () => {
      const writes = []
      const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
      const token = `ms-nameok-0000-0000-0000-00000000001${q}`
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
          "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 5 } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        },
        async () => {
          const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
          // the card's own text is what auth.usage returns (checkin has no
          // user field, and an assertion on its absence proved nothing); the
          // meter is stubbed empty so the name is the only thing shown
          const u = await p.auth.usage(async () => ({ type: "api", key: token }))
          assert.equal(u.user, nick, `the card masked or changed a name: ${u.user}`)
          void c
        },
      )
      assert.equal(writes.length, 1, `a name was refused its write-back: ${JSON.stringify(nick)}`)
      assert.equal(writes[0].body.accountId, nick)
    })
  }
  // and the shapes that are keys stay refused
  for (const nick of ["ms-foreign-0123456789abcdef0123456789abcdef", "sk-ant-api03-Eyai1pkJrF_Kbwt"]) {
    const dir = tmpDir("msmoli-namebad-")
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    await withDirectory(dir, async () => {
      const writes = []
      const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
      await withFetch(
        {
          "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: nick } } },
          "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [] } } },
        },
        async () => {
          await p.auth.checkin(async () => ({ type: "api", key: "ms-namebad-0000-0000-0000-000000000015" }))
        },
      )
      assert.equal(writes.length, 0, `a key shape was written back as a name: ${JSON.stringify(nick)}`)
    })
  }
})

test("a proxy's 401 is not the sign-in expiring, and a site's own 401 still is", async () => {
  // Round nine: any parseable 401 expired the sign-in, so a proxy's JSON
  // challenge told the user to log in again. The refusal is now ModelScope's
  // when its wording does not name a challenge; a bare 401 body is nobody's
  // answer; and a site that says "unauthorized" is still a dead token.
  const token = "ms-proxy401-0000-0000-0000-000000000016"
  testables.sites.clear()
  for (const body of [{ error: "proxy authentication required" }, { message: "WWW-Authenticate: Basic", title: "Gateway" }]) {
    const u = await withFetch({ [BALANCE_PATH]: { status: 401, body } }, () => auth.usage(async () => ({ type: "api", key: token })))
    assert.equal(u.signIn, "", `a proxy's 401 expired the sign-in: ${JSON.stringify(body)} → ${JSON.stringify(u)}`)
    assert.match(u.error ?? "", /401/, `the status is still reported: ${u.error}`)
  }
  testables.sites.clear()
  const dead = await withFetch({ [BALANCE_PATH]: { status: 401, body: { message: "unauthorized" } } }, () => auth.usage(async () => ({ type: "api", key: token })))
  assert.equal(dead.signIn, "expired", `a site's own 401 no longer expired the sign-in: ${JSON.stringify(dead)}`)
})

// ── Round twelve: the Codex review's cases, and the middot matrix ──
test("a 401 behind a frame's punctuation, a proxy's 403, and a key behind a colon", async () => {
  // The review's round eleven found three shapes the card leaked or
  // misattributed: an all-caps vendor key behind a colon, a proxy's empty-
  // object 401 read as the sign-in expiring, and a proxy's 403 reported as
  // ModelScope risk control. All three come from the shape being judged with
  // the frame stripped and the status alone.
  const plain = testables.maskAll("余额查询失败：SK-ANT-API03-EYAI1PKJRF_KBWT", true)
  assert.ok(!plain.replace(/[^A-Za-z0-9]/g, "").includes("SKANTAPI03EYAI1PKJRFKBWT"), `the key reached the card: ${plain}`)
  assert.ok(plain.startsWith("余额查询失败："), `the frame is kept: ${plain}`)
  const token = "ms-shape401-0000-0000-0000-000000000017"
  testables.sites.clear()
  // a bodyless 401 is a proxy's challenge, not the site's refusal
  const empty = await withFetch({ [BALANCE_PATH]: { status: 401, raw: "" } }, () => auth.usage(async () => ({ type: "api", key: token })))
  assert.equal(empty.signIn, "", `an empty 401 signed the account out: ${JSON.stringify(empty)}`)
  // and the site's own refusal is read in either casing and either language:
  // the login layer answers in Pascal case, some messages are Chinese
  for (const body of [{ Code: 401, Success: false, Message: "Unauthorized" }, { Code: 401, Success: false, Message: "登录状态已失效" }, { success: false, code: 10010101001, message: "请先登录" }]) {
    testables.sites.clear()
    const u = await withFetch({ [BALANCE_PATH]: { status: 401, body } }, () => auth.usage(async () => ({ type: "api", key: token })))
    assert.equal(u.signIn, "expired", `a site's own 401 was not read as one: ${JSON.stringify(body)} → ${JSON.stringify(u)}`)
  }
  // a proxy that says "re-authenticate" is still the path
  testables.sites.clear()
  const reauth = await withFetch({ [BALANCE_PATH]: { status: 401, body: { error: "session expired, please re-authenticate" } } }, () => auth.usage(async () => ({ type: "api", key: token })))
  assert.equal(reauth.signIn, "", `a proxy's re-authenticate expired the sign-in: ${JSON.stringify(reauth)}`)
  testables.sites.clear()
  const proxied = await withFetch({ [BALANCE_PATH]: { status: 403, body: { error: "proxy authentication required" } } }, () => auth.usage(async () => ({ type: "api", key: token })))
  assert.equal(proxied.signIn, "", "a proxy's 403 is not risk control")
  assert.ok(!String(proxied.error).includes("风控"), `a proxy's 403 was called ModelScope's risk control: ${proxied.error}`)
  assert.match(proxied.error, /403/, `the status is still reported: ${proxied.error}`)
  testables.sites.clear()
  const risk = await withFetch({ [BALANCE_PATH]: { status: 403, body: { success: false, message: "forbidden" } } }, () => auth.usage(async () => ({ type: "api", key: token })))
  assert.ok(String(risk.error).includes("风控"), `a site's own 403 is still risk control: ${risk.error}`)
})

// (the timeout is the test's own: six keys × eight separators × twelve widths
// × four frames × two readings is 4 608 calls, about 6 s on this machine and
// more on a loaded runner, and bun's default 5 s turned that into a random red
// that blocks a release while the suite itself is fine — measured here)
test("the middot matrix: a key cut by any middot, in any frame, is masked whole", { timeout: 120_000 }, () => {
  // The matrix CONTRIBUTING names: four frames × widths one to twelve × six
  // key shapes × eight separators, card and CLI. What is measured is the
  // compact key absent from the output, not the mask's own width: the second
  // review found masks that left "ghp_1234" of the front beside them, and that
  // reading — no more than four characters of the key at each end — is pinned
  // in "a 401 reads the path's own field names…" below.
  // (all of the twelve widths leak nothing of the whole key as of 2026-11-10;
  // before this round every width leaked in every frame)
  const keys = ["AKIAIOSFODNN7EXAMPLE", "9f8e7d6c5b4a39281706f5e4d3c2b1a0", "ms-foreign-0123456789abcdef0123456789abcdef", "ghp_1234AbCd5678EfGh9012IjKl3456MnOp7890", "sk-ant-api03-Eyai1pkJrF_Kbwt", "123e4567-e89b-12d3-a456-426614174000"]
  const seps = ["·", "•", "∙", "‧", "・", "··", "· ", " · "]
  const frames = ["%", "NickName=[%]", "(% )", "key=%."]
  const flat = (x) => String(x).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  for (const key of keys) {
    for (const sep of seps) {
      for (const w of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
        const cut = key.match(new RegExp(`.{1,${w}}`, "g")).join(sep)
        for (const fr of frames) {
          const v = fr.replace("%", cut)
          for (const [tag, out] of [["card", testables.maskAll(v, true)], ["arg", arg(v)]]) {
            assert.ok(!flat(out).includes(flat(key)), `${key.slice(0, 12)} cut ${w} by ${JSON.stringify(sep)} in ${fr} leaked in ${tag}: ${out}`)
          }
        }
      }
    }
  }
})

test("a separated key in a sentence is masked up to its own end, and the sentence stays", () => {
  // The review's regression: the head word was cut at its last letters-and-
  // digits, so a UUID, an ms- key or a slashed secret left most of itself in
  // the frame ("ledger entry 123e4567-e89b-…" → "123e4567-e89b-12d3-a456-4266…").
  // And the other way: the word after a key, or a list of model captions, was
  // swallowed into the mask ("see AKIA… here" → "see AKIA…here").
  const masked = [
    ["ledger entry 123e4567-e89b-12d3-a456-426614174000 not found", /^ledger entry 123e…4000 not found$/],
    ["trace wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY done", /^trace wJal…EKEY done$/],
    ["see ms-foreign-0123456789abcdef0123456789abcdef here", /^see ms-f…cdef here$/],
    // the name in front of a value is the user's and the value is the secret:
    // a UUID behind "key=" is the value, so the card masks it as the CLI does
    ["key=123e4567-e89b-12d3-a456-426614174000", /^key=123e…4000$/],
  ]
  for (const [v, want] of masked) {
    const out = testables.maskAll(v, true)
    assert.match(out, want, `masked at the wrong place: ${v} → ${out}`)
  }
  assert.equal(testables.maskAll("see AKIAIOSFODNN7EXAMPLE here", true), "see AKIA…MPLE here")
  const kept = ["Qwen3-Max · Qwen3-Coder · Qwen2.5-72B", "Claude-Sonnet-4 · Claude-Opus-4", "release · notes"]
  for (const v of kept) assert.equal(testables.maskAll(v, true), v, `ordinary text was masked: ${v} → ${testables.maskAll(v, true)}`)
  // the list's captions used to read as one key once a caption carried a digit
  assert.equal(testables.maskAll("AKIAIOSFODNN7EXAMPLE · 4 次", true), "AKIA…MPLE · 4 次")
})

test("a 401 reads the path's own field names, and a middot mask keeps four characters of key", () => {
  // The second review's findings, each a regression this round's changes made:
  // a proxy 401 that names itself only in a field name ({"proxy":"upstream"})
  // was read as the site refusing the token, and a key cut by middots every 4
  // characters showed "ghp_1234" of its front where the mask's own form allows
  // four characters of the whole key ("ghp_…7890").
  assert.equal(testables.awaitsSignIn({ message: "unauthorized", proxy: "upstream" }), false)
  assert.equal(testables.awaitsSignIn({ error: "invalid token", gateway: "edge" }), false)
  // an upstream's own words are not a path naming itself: the site reads the
  // body above it, and what a proxy puts there is the proxy's words
  assert.equal(testables.awaitsSignIn({ message: "Upstream returned status 401" }), true)
  // ModelScope's Pascal-case login envelope is the site's
  assert.equal(testables.awaitsSignIn({ Code: 401, Success: false, Message: "请先登录" }), true)
  // the mask's own form is four characters at each end; the review's repro
  // showed "ghp_1234AbC·d5678EfGh90·12IjKl3456M·nOp7890" as
  // "(ghp_1234AbC·d567…890)" — fourteen of the key's characters on the card
  assert.equal(testables.maskAll("(ghp_1234AbC·d5678EfGh90·12IjKl3456M·nOp7890)", true), "(ghp_…7890)")
  for (const w of [2, 4, 9, 12]) {
    const cut = "ghp_1234AbCd5678EfGh9012IjKl3456MnOp7890".match(new RegExp(`.{1,${w}}`, "g")).join("·")
    assert.equal(testables.maskAll(`(${cut})`, true), "(ghp_…7890)", `cut ${w}: the mask showed more than its four characters`)
  }
})

test("a 403 is ModelScope's only when the body is its own envelope", () => {
  // The review's second round: a proxy's {"code":"proxy_denied"} and its
  // {"success":false,"message":"proxy authentication required"} were reported
  // as ModelScope's risk control, while the login layer's own Pascal envelope
  // ({"Code":403,"Success":false,"Message":"RiskControl"}) read as "not
  // ModelScope's". The envelope is the site's in either case; a body that
  // names a path is the path's.
  const say = (body, status = 403) => {
    try {
      testables.gate(testables.CN, { status }, body, typeof body === "object", "ms-test", "余额查询失败")
      return "no error"
    } catch (e) {
      return e.message
    }
  }
  const risk = "被魔搭风控拒绝（HTTP 403）"
  for (const body of [{ Code: 403, Success: false, Message: "RiskControl" }, { success: false, message: "forbidden" }, { data: null, code: 403 }]) {
    assert.equal(say(body), risk, `ModelScope's own envelope is risk control: ${JSON.stringify(body)}`)
  }
  for (const body of [{ code: "proxy_denied" }, { success: false, message: "proxy authentication required" }, { error: "gateway refused" }]) {
    assert.notEqual(say(body), risk, `a path's refusal is not ModelScope's risk control: ${JSON.stringify(body)}`)
  }
})

test("a middot written with a space behind it is the same cut on the card", () => {
  // The middot is stretch material (11-24), so a stretch that ran up to one
  // stopped with the middot already inside it — and the cut-extension's check
  // for " · " then looked one character past the space it had stopped at and
  // never found the cut. "ghp_…MnOp· 3456" masked the piece before the middot
  // and printed the rest as written: "ghp_…MnOp 3456", eight contiguous
  // characters of the key beside the mask's own tail, on every card door.
  const key = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456"
  for (const cut of ["· ", "·· "]) {
    for (const at of [8, 12, 20, 24, 28]) {
      for (const [pre, post] of [["", ""], ["token=", ""], ["token=&#34;", "&#34;"], ["token=&quot;", "&quot;"], ["token=%22", "%22"], ["&#34;", "&#34;"], ["token='", "'"]]) {
        const v = pre + key.slice(0, at) + cut + key.slice(at) + post
        for (const [tag, out] of [["maskAll", testables.maskAll(v, true)], ["card", testables.cardText(v, "", 4000)], ["name", testables.nameText(v, "", 4000)], ["host", testables.hostText(v)]]) {
          assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
        }
      }
    }
  }
  // the card's own caption lists and prose keep their middots
  for (const v of ["Qwen3-Max· Qwen3-Coder", "release· notes", "Qwen3-Max · Qwen3-Coder", "release · notes"]) {
    assert.equal(testables.maskAll(v, true), v, `ordinary text was masked: ${v} → ${testables.maskAll(v, true)}`)
  }
})


test("a key the display cut twice with material between the marks is masked whole", () => {
  // cutOfWord reads one cut; the word-wide arm joins the marks out of a value
  // cut twice. Disabling that arm left the middle pieces side by side with
  // masks ("ghp_16C7…e42F…292…8B4a") — under the oracle's floor, but a shape
  // nobody meant to keep. Pinned by the whole mask, so the arm cannot be read
  // as dead code (reviewer E, round 6)
  const cases = [
    ["ghp_16C7…e42F…292c6912E7710c838347Ae178B4a", "ghp_…8B4a"],
    ["AbCd1…234E…fGh5678IjKl9012MnOp", "AbCd…MnOp"],
    ["AKIAIOSFO…D…NN7EXAMPLE", "AKIA…MPLE"],
  ]
  for (const [v, want] of cases) {
    assert.equal(testables.maskAll(v, true), want, `the double-cut arm stopped reading whole: ${JSON.stringify(v)}`)
    for (const [tag, out] of [["card", testables.cardText(v, "")], ["name", testables.nameText(v, "")], ["host", testables.hostText(v)]]) {
      assert.ok(out.includes("…"), `${tag} masked nothing: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
      assert.ok((out.match(/…/g) ?? []).length <= 1, `${tag} printed a piece of the value beside a mask: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
})

test("a display cut short of the digit floor is still a cut of a key on the card", () => {
  // Round 12 disclosed these as uncovered: "AKIAIOSF…MPLE" and "ghp_AbCd…QrSt"
  // are a key's first eight and last four characters, and "wJalrXUt…EKEY" the
  // same cut with no vendor front. None keeps a digit, so cutOfWord's digit
  // floor left each as written — while privacy.md promises the display's cut
  // value is masked on both doors. The evidence is the front glued to key
  // material, or letters that alternate case the way an id's do ("wJalrXUt"
  // flips three times in eight characters; "HelloWorld" and "parseJWTToken"
  // once and twice, and spend their letters on vowels).
  const cases = [
    ["AKIAIOSF…MPLE", "AKIA…MPLE"],
    ["ghp_AbCd…QrSt", "ghp_…QrSt"],
    ["wJalrXUt…EKEY", "wJal…EKEY"],
  ]
  for (const [v, want] of cases) {
    assert.equal(testables.maskAll(v, true), want, `the cut value printed as written: ${JSON.stringify(v)}`)
    for (const [tag, out] of [["card", testables.cardText(v, "")], ["name", testables.nameText(v, "")], ["host", testables.hostText(v)]]) {
      assert.equal(out, want, `${tag} read the cut value another way: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
  // prose cut the same way stays as written
  for (const v of ["HelloWorld…Goodbye", "parseJWTToken…Header", "macOS…Ventura"]) {
    assert.equal(testables.maskAll(v, true), v, `ordinary text was masked: ${JSON.stringify(v)} -> ${JSON.stringify(testables.maskAll(v, true))}`)
  }
  // a vendor's name closed by a comma is a label, not a key's front
  for (const v of ["AKIA,Qwen3-Coder", "ASIA,Documentation"]) {
    assert.equal(testables.maskAll(v, true), v, `a label was masked: ${JSON.stringify(v)} -> ${JSON.stringify(testables.maskAll(v, true))}`)
  }
})

test("a key cut into cells by middots with blanks is masked whole on the card", () => {
  // the stretch reading stops at the first blank after a mark; with a second
  // cell that reads as key material on its own the whole stretch looked like
  // prose, and the key's cells printed beside a mask — or every cell whole.
  // HEAD masked all three of these; the working tree's newer readings did not.
  const cases = [
    ["9f8e7d6c5b4a39281706f5e4d3c2b1a0", "9f8e7d6c5b • 4a39281706 • f5e4d3c2b1 • a0"],
    ["9f8e7d6c5b4a39281706f5e4d3c2b1a0", "9f8e7d6c5b·  4a39281706·  f5e4d3c2b1·  a0"],
    ["ghp_16C7e42F292c6912E7710c838347Ae178B4a", "ghp_16C7e42F292c6912 • E7710c838347Ae17 • 8B4a"],
    ["ms-abcdefghijklmnopqrstuvwxyz012345", "ms-abcdefg·  hijklmnopq·  rstuvwxyz0·  12345"],
    ["AKIAIOSFODNN7EXAMPLE", "AKIAIOSFOD·  NN7EXAMPLE"],
  ]
  for (const [key, v] of cases) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["card", testables.cardText(v, "")],
      ["name", testables.nameText(v, "")],
      ["host", testables.hostText(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // a model list on either side of the card's own middots stays as written
  for (const v of ["Qwen3-Max • Qwen3-Coder", "Qwen3-Max · Qwen3-Coder · Qwen2.5-72B", "Claude-Sonnet-4 • Claude-Opus-4"]) {
    assert.equal(testables.maskAll(v, true), v, `a model list was masked: ${JSON.stringify(v)} → ${JSON.stringify(testables.maskAll(v, true))}`)
  }
})

test("a query string glued to a chain cell is the page's, not the key's", () => {
  // a digest copied out of a page link keeps the link glued to its last cell
  // ("… · e4d3c2b1a0&page=2"): every reader stopped at the '&' and printed
  // the cell it glued to whole — ten contiguous characters behind the seam
  const cases = [
    ["9f8e7d6c5b4a39281706f5e4d3c2b1a0", "9f8e7d6c5b4 · a39281706f5 · e4d3c2b1a0&page=2"],
    ["9f8e7d6c5b4a39281706f5e4d3c2b1a0", "9f8e7d6c5b4 · a39281706f5 · e4d3c2b1a0&amp;page=2"],
    ["9f8e7d6c5b4a39281706f5e4d3c2b1a0", "9f8e7d6c5b4 · a39281706f5 · e4d3c2b1a0&n=1&m=22"],
    ["a39281706f5e4d3c2b1a0", "a39281706f5 · e4d3c2b1a0&page=2"],
    ["e4d3c2b1a0a39281706f5", "e4d3c2b1a0&page=2 · a39281706f5"],
    ["a39281706f5e4d3c2b1a0", "a39281706f5 · e4d3c2b1a0&page=2 · b6c5d4e3f2a1"],
    ["9f8e7d6c5b4a39281706f5e4d3c2b1a0", "9f8e7d6c5b4·a39281706f5·e4d3c2b1a0&page=2"],
  ]
  for (const [key, v] of cases) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["card", testables.cardText(v, "")],
      ["name", testables.nameText(v, "")],
      ["host", testables.hostText(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // the page's own tail prints behind the mask, not inside it
  assert.match(testables.maskAll("9f8e7d6c5b4 · a39281706f5 · e4d3c2b1a0&page=2", true), /&page=2$/)
  // a bare '&' names no value and is no query: prose keeps its reading
  for (const v of ["Tom&Jerry · abc", "Q&A · usage notes"]) {
    assert.equal(testables.maskAll(v, true), v, `prose behind a bare & was read: ${v} → ${testables.maskAll(v, true)}`)
  }
})
test("a display-cut value in a compact JSON frame is masked on the card too", () => {
  // the label readers knew "key=value" and "key: value" but not the compact
  // JSON spelling, and a cut value behind it printed its visible halves whole
  const cases = [
    ["AKIAIOSFODNN7EXAMPLE", `{"key":"AKIAIOSF...MPLE"}`],
    ["AKIAIOSFODNN7EXAMPLE", `{"key":"AKIAIOSF…MPLE"}`],
    ["AKIAIOSFODNN7EXAMPLE", `{'key':'AKIAIOSF...MPLE'}`],
    ["ghp_16C7e42F292c6912E7710c838347Ae178B4a", `{"token":"ghp_16C7e42F...B4a"}`],
  ]
  for (const [key, v] of cases) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["card", testables.cardText(v, "")],
      ["host", testables.hostText(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      assert.ok(out.includes("…"), `${tag} masked nothing: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // prose behind the same frames keeps its reading
  for (const v of [`{"msg":"release notes...done"}`, `{"key":"Qwen3-Max"}`, `{"note":"and so on..."}`]) {
    assert.equal(testables.maskAll(v, true), v, `prose was read as a cut: ${v} → ${testables.maskAll(v, true)}`)
  }
})
test("a wide blank behind an entity-written quote still masks the value", () => {
  // the wide-cut reader knew the quote mark but not its entity spelling
  // ("&quot;", "&#34;", "%22"): the head behind the frame failed the key
  // shapes and printed its half whole while the tail's half was masked
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  const cases = [
    `token=&quot;wJalrXUtnFEMI/K7MDENG    bPxRfiCYEXAMPLEKEY&quot;`,
    `token=&#34;wJalrXUtnFEMI/K7MDENG    bPxRfiCYEXAMPLEKEY&#34;`,
    `token=%22wJalrXUtnFEMI/K7MDENG    bPxRfiCYEXAMPLEKEY%22`,
  ]
  for (const v of cases) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["card", testables.cardText(v, "")],
      ["host", testables.hostText(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      assert.ok(out.includes("…"), `${tag} masked nothing: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
})
test("a sentence that opens with a digit-bearing name is left as written", () => {
  // the sentence guard's head test knew only pure letters, so a product name
  // with a year ("qwen2026", "ModelScope20261031") or a host:port walked past
  // it and the whole sentence was read as one key's cut
  for (const v of [
    "qwen2026 is the next model generation",
    "ModelScope20261031 is a provider id",
    "the proxy at 127.0.0.1:7890 refused the CONNECT",
    "Node18 and Node20 are both supported",
  ]) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["card", testables.cardText(v, "")],
      ["name", testables.nameText(v, "")],
      ["host", testables.hostText(v)],
    ]) {
      assert.equal(out, v, `${tag} masked a sentence: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // a key's own cells still read as one key: digits inside a piece are the
  // key's evidence, not a sentence's
  const key = "9f8e7d6c5b4a39281706f5e4d3c2b1a0"
  assert.equal(leakOfKey(testables.maskAll("9f8e7d6c5b4 · a39281706f5 · e4d3c2b1a0", true), key), "")
})
test("a row of cells that are all key material is masked whole on the card", () => {
  // a marked HTML row previously read as prose (ModelScope-V2|Online keeps
  // its tags) — but a row whose every cell is key material has no caption in
  // it, and leaving it read whole printed an entire AWS id ("AKIAABCD +
  // 1234EFGH + 5678" across three cells) on the card
  const keys = [
    ["AKIAABCD1234ABCD1234", "<td>AKIAABCD</td><td>1234ABCD</td><td>1234</td>"],
    ["ghp_16C7e42F292c6912E7710c838347Ae178B4a", "<td>ghp_16C7e42F</td><td>292c6912E7710c838347Ae178B4a</td>"],
    ["gk_live_AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234", "<td>gk_live_AbCd1234AbCd1234AbCd1234AbCd1234AbCd</td><td>1234</td>"],
  ]
  for (const [key, v] of keys) {
    assert.equal(leakOfKey(testables.maskAll(v, true), key), "", `maskAll left key material: ${JSON.stringify(v)}`)
    assert.equal(leakOfKey(testables.cardText(v, ""), key), "", `cardText left key material: ${JSON.stringify(v)}`)
  }
})

test("a key cut by a wide blank is masked whole on the card too", async () => {
  // the terminal's twin of this test pins wideCutCli's two-sides reading; the
  // card's wideCut had none, so it could be turned off with the suite green
  // while "9f8e7d6c    5b4a3928" — sixteen contiguous hex characters — went
  // out whole on every card door
  const key = "AbCdEfGhIjKlMnOpQrStUvWxYz012345"
  for (const v of [
    "AbCdEfGhIjKlMnOp    QrStUvWxYz012345",
    "9f8e7d6c    5b4a3928",
  ]) {
    const whole = /^9f8e/.test(v) ? "9f8e7d6c5b4a3928" : key
    for (const [tag, out] of [["maskAll", testables.maskAll(v, true)], ["card", testables.cardText(v, "", 4000)], ["name", testables.nameText(v, "", 4000)], ["host", testables.hostText(v)]]) {
      assert.equal(leakOfKey(out, whole), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // tables, status lines and caption lists keep their columns
  for (const v of ["Name    Age    City", "Windows 11    24H2    build 26100", "Qwen3-Max    Qwen3-Coder"]) {
    assert.equal(testables.maskAll(v, true), v, `prose was read as a cut: ${v} → ${testables.maskAll(v, true)}`)
  }
})

test("a double middot or a full stop after the middot does not end an ms- key on the card", () => {
  // maskAll read both shapes; cardText/nameText/hostText did not. Their shape
  // pass (tokenShaped) took one middot in its continuation and refused a
  // stretch carrying a full stop, so "token=ms-…def0·· 1234…" kept the whole
  // second half behind the mask's tail, and "token=ms-…1234· 56789abcdef."
  // kept it too — eight contiguous characters in every card door.
  const key = "ms-foreign-0123456789abcdef0123456789abcdef"
  const cases = [
    "token=" + key.slice(0, 28) + "·· " + key.slice(28),
    "token=" + key.slice(0, 32) + "· " + key.slice(32) + ".",
    "token=" + key.slice(0, 32) + "·" + key.slice(32) + ".",
    "token=" + key.slice(0, 36) + "·· " + key.slice(36) + ".",
  ]
  for (const v of cases) {
    for (const [tag, out] of [["maskAll", testables.maskAll(v, true)], ["card", testables.cardText(v, "", 4000)], ["name", testables.nameText(v, "", 4000)], ["host", testables.hostText(v)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // a version's dotted group and a year are still the text's
  for (const v of ["ms-cli 2026.11.9", "ms-office 2016", "Qwen3-Max · Qwen3-Coder"]) {
    assert.equal(testables.maskAll(v, true), v, `ordinary text was masked: ${v} → ${testables.maskAll(v, true)}`)
    assert.equal(testables.cardText(v, "", 4000), v, `ordinary text was masked on the card: ${v} → ${testables.cardText(v, "", 4000)}`)
  }
})

test("a UUID cut by a space behind a frame name is masked on the card", () => {
  // The run's key-ness was judged on the joined body WITH the frame's name in
  // it ("token=123e4567-…" is 42 characters and no key), so the cut was never
  // found: "token=123e4567-e89b-12d3-a456-4266 14174000" printed the whole
  // second half as written on every card door, and with a quote written as an
  // entity ("token=&#34;…") the head was read from its last letters and digits
  // as well. The value a frame names is read from behind the frame.
  const key = "123e4567-e89b-12d3-a456-426614174000"
  for (const at of [16, 20, 28, 32]) {
    for (const [pre, post] of [["token=", ""], ["key=", ""], ["token=&#34;", "&#34;"], ["token=&quot;", "&quot;"], ["token=%22", "%22"], ["&#34;", ""]]) {
      const v = pre + key.slice(0, at) + " " + key.slice(at) + post
      for (const [tag, out] of [["maskAll", testables.maskAll(v, true)], ["card", testables.cardText(v, "", 4000)], ["name", testables.nameText(v, "", 4000)], ["host", testables.hostText(v)]]) {
        assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      }
    }
  }
  // the frame around an entity-quoted value stays as written: the name used
  // to be read as part of the body and the mask began inside it ("toke…")
  const quoted = testables.maskAll("token=&#34;wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY&#34;", true)
  assert.ok(quoted.startsWith("token=&#34;"), `the frame went with the mask: ${JSON.stringify(quoted)}`)
  assert.ok(quoted.endsWith("&#34;"), `the closing entity went with the mask: ${JSON.stringify(quoted)}`)
  // a date behind a frame name, and prose in quotes, keep their shape
  for (const v of ["date=2026-11-10 12:34", "token=&#34;hello world&#34;", "note=&quot;release notes here&quot;", "token=abcdef12 3456"]) {
    assert.equal(testables.maskAll(v, true), v, `ordinary text was masked: ${v} → ${testables.maskAll(v, true)}`)
    assert.equal(testables.cardText(v, "", 4000), v, `ordinary text was masked on the card: ${v} → ${testables.cardText(v, "", 4000)}`)
  }
})

test("a key cut inside one of the 11-22 batch's fronts is masked from its front", () => {
  // spanFront asks for four characters behind the front so a vendor's own word
  // ("sonar_host", "pypi-index") stays text. When the cut falls inside the
  // front's own body ("glpat-Ab Cd1234…"), that check failed on the head word
  // and the run's key began one word late: "glpat-Ab Cd12…5678" printed the
  // front and four characters of the key beside the mask on every card door.
  const cases = []
  for (const front of ["glpat-", "gr1348id-", "rtg-yr25fp-", "dop_v1_", "glsa-", "tfpat-", "shpat-", "rc_token_", "pypi-", "atlassian-", "figd-"])
    for (const short of ["Ab", "AbCd"]) cases.push([front + short])
  for (const [head] of cases) {
    const key = head + "Cd1234EfGh5678"
    for (const [v] of [[head + " " + "Cd1234EfGh5678"], ["token=" + head + " " + "Cd1234EfGh5678"], ["(" + head + " " + "Cd1234EfGh5678" + ")"]]) {
      for (const [tag, out] of [["maskAll", testables.maskAll(v, true)], ["card", testables.cardText(v, "", 4000)], ["name", testables.nameText(v, "", 4000)], ["host", testables.hostText(v)]]) {
        assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      }
    }
  }
  // a vendor's own word behind one of these fronts is still text
  for (const v of ["sonar_host dashboard", "pypi-index page", "figd-tools ready"]) {
    assert.equal(testables.maskAll(v, true), v, `ordinary text was masked: ${v} → ${testables.maskAll(v, true)}`)
  }
})

// ── The closeout review's four regressions (2026-11-10) ──
test("a two-character middot cut of a UUID before prose is masked whole", () => {
  // Masking through the read pieces trimmed a short piece the key needed
  // ("\u00b700"), and the mask's head then covered only the first piece. The
  // trim is the card's own " \u00b7 " separator's; a bare middot is a cut's.
  const cut = "123e4567-e89b-12d3-a456-426614174000".match(/.{1,2}/g).join("\u00b7")
  assert.equal(testables.maskAll(`${cut} not found`, true), "123e\u20264000 not found")
  assert.equal(testables.maskAll(cut, true), "123e\u20264000")
  // and the card's own separator still ends the mask before the text
  assert.equal(testables.maskAll("AKIAIOSFODNN7EXAMPLE \u00b7 4 \u6b21", true), "AKIA\u2026MPLE \u00b7 4 \u6b21")
})

test("a proxy code 401 is the path, not the token", () => {
  // A proxy's own 401 carries a code; the code is not evidence about who
  // answered, and a body naming the path is the path's before it is read.
  assert.equal(testables.awaitsSignIn({ code: 401, message: "proxy authentication required" }), false)
  assert.equal(testables.awaitsSignIn({ code: 401, gateway: "edge" }), false)
  // a code of 401 with nothing naming a path is still the site's
  assert.equal(testables.awaitsSignIn({ code: 401 }), true)
})

test("a Pascal envelope naming a proxy is not ModelScope risk control", () => {
  // The envelope check accepted Pascal case and then let it outrank the
  // path's own words; a body naming a path is the path's whatever its shape.
  let err = ""
  try {
    testables.gate(testables.CN, { status: 403 }, { Success: false, Code: 403, Message: "proxy denied" }, true, "ms-test", "\u4f59\u989d\u67e5\u8be2\u5931\u8d25")
  } catch (e) {
    err = e.message
  }
  assert.equal(err, "\u4f59\u989d\u67e5\u8be2\u5931\u8d25\uff1a\u54cd\u5e94\u4e0d\u662f\u9b54\u642d\u7684\uff08HTTP 403\uff09")
})

// ── The third review's findings (2026-11-10): rules without a failing case ──
const PLAIN_MSG = "余额查询失败：接口暂时不可用，请稍后再试。"
const shownOf = async (body) =>
  (await withFetch({ [BALANCE_PATH]: { status: 500, body } }, () => auth.usage(async () => ({ type: "api", key: "ms-review3-0000-0000-0000-000000000042" })))).error

test("a middot-cut key before a full stop and prose keeps its own frame", async () => {
  // The card read a "·"-cut key's trailer as prose ("42 · prose" is a caption
  // and a sentence), and a key cut that way before the end of a sentence ended
  // up cut from the first character. These are the same sentence's trailer,
  // not prose: the key is framed "…", the first four and last four stay.
  const u = "1f2a3b4c-5d6e-7f80-9a0b-1c2d3e4f5061"
  const forms = [u.match(/.{1,2}/g).join("·"), u]
  for (const t of forms) {
    const body = `${t} not found`
    const shown = String(await shownOf({ success: false, message: body }))
    assert.ok(shown.includes("1f2a…5061"), `the key's ends were lost: ${JSON.stringify(body)} → ${JSON.stringify(shown)}`)
    assert.ok(!t.replace(/[^A-Za-z0-9]/g, "").includes(shown.replace(/[^A-Za-z0-9]/g, "")) || shown === PLAIN_MSG + "（HTTP 500）", shown)
    const trail = String(await shownOf({ success: false, message: `${t} not found` }))
    assert.ok(trail.includes("1f2a…5061"), `a middot key before prose was not masked from its own start: ${JSON.stringify(trail)}`)
  }
})
test("a middot cut whose pieces look like names is still masked whole", async () => {
  // Each piece was read as prose (a capitalised word, two letters and lower
  // case: a caption or a sentence) and the key between them was left whole.
  const t = "Ghp_Abcd1234\u00b7Efgh5678\u00b7Ijkl9012\u00b7Mnop3456\u00b7Qrst"
  const shown = String(await shownOf({ success: false, message: `${t} not found` }))
  assert.ok(shown.includes("Ghp_\u2026Qrst"), `a cut key with name-like pieces leaked: ${JSON.stringify(shown)}`)
  assert.ok(!shown.includes("Abcd"), JSON.stringify(shown))
})

test("a middot cut of one- and two-character pieces before prose keeps its own start", () => {
  // A numeric code, a hex key and a nickname were all read piecewise: the
  // pieces are short enough not to be prose, and one containing a digit was a
  // cut's, never the end of the key. The first piece a mask may start at is
  // the key's own first character.
  const cases = [
    ['ms-0123abcd\u00b7ef0\u00b7ef1\u00b7ef2\u00b7ef3\u00b7ef4\u00b7ef5\u00b7ef6\u00b7ef7\u00b7ef8\u00b7ef9 not found', "ms-0\u20268ef9", "abcd"],
  ]
  for (const [t, want, leak] of cases) {
    const shown = testables.maskAll(t, true)
    assert.ok(shown.includes(want), `${t.slice(0, 20)}: ${shown}`)
    assert.ok(!shown.includes(leak), shown)
  }
  // a ModelScope key cut one piece at a time before prose keeps its own start
  const a = testables.maskAll("ms-1a2b3c4d\u00b7e5f6\u00b7g7h8\u00b7i9j0\u00b7k1l2\u00b7m3n4\u00b7o5p6 whatever text", true)
  assert.ok(a.startsWith("ms-1\u2026o5p6"), a)
  assert.ok(!a.includes("e5f6"), a)
  // a long mixed-case key cut behind its own body before the text
  const b = testables.maskAll("ms-foReiGn01aBcDeF\u00b7gH01\u00b7iJ02\u00b7kL03\u00b7mN04\u00b7oP05\u00b7qR06 not found", true)
  assert.ok(!/gH01|iJ02/.test(b), b)
  assert.ok(b.endsWith("not found"), b)
})

test("an ordinary list joined by the card's separator is not a key", async () => {
  // Four file names are joined by the same " · " a cut uses; they are one
  // word with a numeral, not a key. A repeated model name joined by commas
  // and a nickname that is a list of ones are ordinary text too.
  for (const t of ["file1 \u00b7 file2 \u00b7 file3 \u00b7 file4", "qwen3-max, qwen3-max, qwen3-max, qwen3-max", "NickName=[" + Array(32).fill(1).join(", ") + "]"]) {
    const shown = String(await shownOf({ success: false, message: t }))
    assert.ok(shown.includes(t), `ordinary text was masked: ${JSON.stringify(t)} \u2192 ${JSON.stringify(shown)}`)
  }
})

test("a key cut before prose is extended to its end, not past it", () => {
  // The mask's prose rule kept its head; a key cut mid-way under a run cut at the
  // 20th character, before the pieces were read as the key's own.
  const t = "ms-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d blahblahblah blahblahblah blahblahblah"
  assert.equal(testables.maskAll(t, true), "ms-1\u20265c6d blahblahblah blahblahblah blahblahblah")
})

test("a mixed-case key written without a digit is a key, not a name", () => {
  // keyRun's case-mix arms floor at 16 characters; a shorter one of the same
  // shape is the shape a credential has, and a name of that shape cannot be
  // told from a key of it — so the name is refused rather than the key stored.
  for (const t of ["AbCdEfGhIjKlMnOp", "JkLmNoPqRsTuVwXy"]) {
    const shown = testables.maskAll(t, true)
    assert.ok(shown.includes(t.slice(0, 4)) && shown.includes(t.slice(-4)) && shown.includes("\u2026") && !shown.includes(t.slice(4, -4)), `${t} was not masked: ${shown}`)
  }
  // prose in capitals with short words stays
  assert.equal(testables.maskAll("THIS IS A SENTENCE IN CAPS", true), "THIS IS A SENTENCE IN CAPS")
})

test("a key cut after a frame is read past the frame's own capital", () => {
  // The head "NickName=[ghp_…" begins with a capital and a lower-case run like
  // a caption's; the run was ended there and the front and its first piece
  // stayed on the card. Without the front exception this line prints
  // "NickName=[ghp_Abcd1234·Efgh…Qrst]".
  const key = "ghp_Abcd1234Efgh5678Ijkl9012Mnop3456Qrst"
  const cut = [key.slice(0, 12), key.slice(12, 24), key.slice(24)].join("·")
  for (const frame of ["NickName=[", "Qqqqqqq="]) {
    const shown = testables.maskAll(frame + cut + "]", true)
    assert.ok(!shown.includes(key.slice(0, 12)), `${frame}: the key's front stayed: ${shown}`)
    assert.equal(shown, `${frame}ghp_…Qrst]`)
  }
  // and two captions either side of the card's separator are still a list
  assert.equal(testables.maskAll("Qwen3-Max · Qwen3-Coder", true), "Qwen3-Max · Qwen3-Coder")
})

test("a key followed by a short word keeps the word and the space in front of it", () => {
  // "for" is three letters, a short word of the text's: the run read it in and
  // the mask came out "ghp_…tfor"
  const key = "ghp_Abcd1234Efgh5678Ijkl9012Mnop3456Qrst"
  assert.equal(testables.maskAll(`no key ${key} for provider`, true), "no key ghp_…Qrst for provider")
  // and a comma after the key kept the comma but lost the space behind it
  assert.equal(testables.maskAll(`no key ${key}, for provider`, true), "no key ghp_…Qrst, for provider")
})

test("a key cut by a space is masked whole on the card, whatever piece it breaks at", () => {
  // The shape pass's first arm stopped at the first piece ("ms-vqmjh-75qa-651i")
  // and masked only that; the rest of the key, on the other side of the space,
  // went out as written — measured: "no key ms-v…651i -9x8x-2p4r-8t2n-qw7z for
  // provider". The run the shape found is the key's, cut or not.
  const own = "ms-zzzz0000zzzz0000zzzz0000"
  const cases = [
    ["ms-vqmjh-75qa-651i -9x8x-2p4r-8t2n-qw7z", "ms-v…qw7z"],
    ["ms-4a7f1c2e-9b3d -4e5f-8a6b-1c2d3e4f5a6b", "ms-4…5a6b"],
    ["ms-abcd1234efgh5678ijkl9012mnop3456", "ms-a…3456"],
  ]
  for (const [cut, want] of cases) {
    const v = `no key ${cut} for provider`
    for (const [tag, fn] of [
      ["card (another account's token)", (x) => testables.cardText(x, own, 400)],
      ["name (no token in hand)", (x) => testables.nameText(x, "", 400)],
      ["host message", (x) => testables.hostText(x)],
    ]) {
      assert.equal(fn(v), `no key ${want} for provider`, `${tag}: ${JSON.stringify(fn(v))}`)
    }
  }
  // and the same key wrapped at a line break, the way a terminal or a chat
  // window breaks a long line
  assert.equal(
    testables.hostText("no key ms-vqmjh-75qa-651i\n-9x8x-2p4r-8t2n-qw7z for provider"),
    "no key ms-v…qw7z for provider",
  )
})

test("a key cut by a space keeps its first four on the card, not its first twelve", () => {
  // maskSpaced began the run at the head word's last letters-and-digits
  // ("e89b" of "123e4567-e89b"), so everything before it stayed: measured
  // "no key 123e4567-e89b…4000 for provider", twelve characters of the key
  // where the mask allows four.
  const own = "ms-zzzz0000zzzz0000zzzz0000"
  for (const [cut, want] of [
    ["123e4567-e89b -12d3-a456-426614174000", "123e…4000"],
    ["123e4567-e89b-12d3-a45 6-426614174000", "123e…4000"],
    ["9f8e7d6c5b4a39281706-f5e4-d3c2-b1a0", "9f8e…b1a0"],
  ]) {
    for (const [tag, fn] of [
      ["card", (x) => testables.cardText(x, own, 400)],
      ["host message", (x) => testables.hostText(x)],
    ]) {
      const out = fn(`no key ${cut} for provider`)
      assert.equal(out, `no key ${want} for provider`, `${tag}: ${JSON.stringify(out)}`)
    }
  }
})

test("a foreign key cut by a spaced middot is masked whole on the card", () => {
  // The continuation arm read a bare middot but not the card's spaced one
  // ("· " either side), so "ms-vqmjh-75qa- · 651i-…" masked the front and left
  // seventeen positions of the rest on the card. Measured before the arm took
  // the spaces too.
  const own = "ms-zzzz0000zzzz0000zzzz0000"
  const cases = [
    ["ms-vqmjh-75qa- · 651i-9x8x-2p4r-8t2n-qw7z", "ms-v…qw7z"],
    ["ms-4a7f1c2e-9b3d-4 · e5f-8a6b-1c2d3e4f5a6b", "ms-4…5a6b"],
    ["ms-abcd1234efgh5678 · ijkl9012mnop3456", "ms-a…3456"],
  ]
  for (const [cut, want] of cases) {
    for (const [tag, fn] of [
      ["card", (x) => testables.cardText(x, own, 400)],
      ["host message", (x) => testables.hostText(x)],
    ]) {
      assert.equal(fn(`no key ${cut} for provider`), `no key ${want} for provider`, `${tag}: ${cut}`)
    }
  }
})

test("two ms- keys side by side are masked each by its own ends", () => {
  // The continuation arm read across the space into the second key and masked
  // the pair as one ("ms-a…5555"), hiding the second key's own front and tail.
  const t1 = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const t2 = "ms-zzzz9999-yyyy-8888-xxxx-777766665555"
  const own = "ms-zzzz0000zzzz0000zzzz0000"
  for (const [tag, fn] of [
    ["card", (x) => testables.cardText(x, own, 400)],
    ["host message", (x) => testables.hostText(x)],
  ]) {
    assert.equal(fn(`${t1} ${t2}`), "ms-a…5555 ms-z…5555", `${tag}`)
  }
})

test("a number that merely contains 401 is not a refusal", () => {
  // signInWords matched "401" as a substring: a proxy's
  // {"message":"error code 1401"} answered a real 401 and was read as the
  // token being dead — the user re-logged in and the answer stayed. The word
  // "401" has edges; inside "1401" it has none.
  assert.equal(testables.awaitsSignIn({ message: "error code 1401" }), false)
  assert.equal(testables.awaitsSignIn({ message: "HTTP 401 from upstream" }), true)
  assert.equal(testables.awaitsSignIn({ message: "1401" }), false)
})

test("a stale remembered site's 401 does not take a live sign-in down with it", async () => {
  // Every token answers 401 on the site it does not belong to, so the
  // remembered site refusing looks exactly like a re-keyed sign-in or a stale
  // `site` value — an earlier round read it as proof the token was dead, and a
  // token that was alive on the other site got reported expired (a re-login
  // prompt for a working login). The refusal only forgets the site; expiry is
  // said only when no site answers.
  testables.sites.clear()
  const token = "ms-stale-0000-0000-0000-000000000025"
  testables.sites.set(token, testables.INTL)
  const r = await withUrlFetch(
    {
      [BALANCE_PATH]: bySite({ status: 404, body: { message: "not found" } }, { status: 401, body: {} }),
      [TX_PATH]: bySite({ status: 404, body: { message: "not found" } }, { status: 401, body: {} }),
    },
    async () => auth.usage(async () => ({ type: "api", key: token })),
  )
  assert.ok(r.error, JSON.stringify(r))
  assert.notEqual(r.signIn, "expired", "the other site's refusal is not proof: the token may live on this one")
  assert.equal(testables.sites.get(token), undefined, "the stale site was forgotten")
  testables.sites.clear()
})

test("a late 401 does not delete the site a concurrent read just confirmed", async () => {
  // Two reads of one token can overlap (the host asks usage and checkin for
  // the same account). Both capture the remembered site when they start; one
  // finishes and confirms a different site; only then does the slow one's 401
  // from the site it captured arrive. Deleting on arrival dropped the newer
  // confirmation, and the token then read as unknown for a probe it had
  // already paid for. The interleaving is simulated at the one point that
  // matters — the cache changed while the request was in flight — because
  // timing two real reads was not deterministic.
  testables.sites.clear()
  const token = "ms-race-0000-0000-0000-000000000026"
  testables.sites.set(token, testables.INTL)
  const real = globalThis.fetch
  let release
  const gate = new Promise((res) => (release = res))
  const J = (o, status = 200) => reply({ status, body: o })
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.host === new URL(INTL_ORIGIN).host) {
      await gate
      return J({}, 401)
    }
    // the other site fails too: a 200 here would simply re-remember the site
    // and hide whether the stale 401 deleted the sibling's confirmation
    return J({ message: "busy" }, 500)
  }
  try {
    const slow = auth.usage(async () => ({ type: "api", key: token }))
    // let the slow read capture its order and issue its first request
    await new Promise((r) => setTimeout(r, 0))
    // the sibling read's confirmation, applied while the request is in flight
    testables.sites.set(token, testables.CN)
    release()
    await slow
    assert.equal(testables.sites.get(token)?.site, CN_ORIGIN, "the stale 401 must not delete the newer confirmation")
  } finally {
    globalThis.fetch = real
    testables.sites.clear()
  }
})

test("a JSON body that is not an object is a refusal with the status, not a runtime error", () => {
  // `"success" in 17` throws: a 500 whose body parses to a bare number reached
  // the hook as "Cannot use 'in' operator to search for 'success' in 17" — an
  // English sentence about the engine, with the HTTP status lost. A body that
  // is not an object is a reply this plugin does not understand, and that is
  // what it says, with the request's name and the status.
  const say = (body, status) => {
    try {
      testables.gate(testables.CN, { status }, body, true, "ms-test", "余额查询失败")
      return "no error"
    } catch (e) {
      return e.message
    }
  }
  for (const body of [17, true, "busy", null, [1, 2]]) {
    for (const status of [403, 500]) {
      const said = say(body, status)
      assert.doesNotMatch(said, /Cannot use|TypeError|undefined/, `${JSON.stringify(body)} @${status}: ${said}`)
      assert.match(said, /余额查询失败/, `${JSON.stringify(body)} @${status} names the request: ${said}`)
    }
  }
  assert.match(say(17, 500), /500/, "the status is kept")
})

test("an oversized answer is cancelled, not just refused", async () => {
  // The declared length broke the cap before a byte was read, and the reply
  // stayed live: the socket kept streaming into a body nobody consumed, with
  // the timer cleared — the plugin had no hold on the transport at all. The
  // request is aborted and the body cancelled, so it ends with the call.
  let cancelled = false
  let aborted = false
  const real = globalThis.fetch
  const stream = new ReadableStream({
    cancel() {
      cancelled = true
    },
  })
  globalThis.fetch = async (url, opt) => {
    opt.signal.addEventListener("abort", () => (aborted = true), { once: true })
    return new Response(stream, { status: 200, headers: { "content-length": String(256 * 1024 + 1) } })
  }
  try {
    const r = await auth.usage(async () => ({ type: "api", key: "ms-big-0000-0000-0000-000000000027" }))
    assert.ok(r.error, JSON.stringify(r))
    assert.match(r.error, /响应过大/)
    assert.equal(cancelled, true, "the unconsumed body must be cancelled")
    assert.equal(aborted, true, "the request must be aborted")
  } finally {
    globalThis.fetch = real
  }
})

test("an aggregate row updated between pages is replaced, not counted twice", async () => {
  // The ledger aggregates one row per (day, type, rule_key, model_tier), and
  // the server may recount one between two page reads: same identity, new
  // numbers. Identity was the whole row's JSON, so the two spellings counted
  // as two rows and 12 credits of spend showed as 22.
  const fill = (i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const page1 = [{ id: "S", ...spend(10) }, ...Array.from({ length: 49 }, (_, i) => fill(i))]
  const page2 = [{ id: "S", ...spend(12) }, ...Array.from({ length: 4 }, (_, i) => fill(100 + i))]
  const r = await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
      [TX_PATH]: { body: { success: true, data: { records: page1, total: 55 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: page2 } } },
    },
    async () => auth.usage(async () => ({ type: "api", key: "ms-dup-0000-0000-0000-000000000028" })),
  )
  assert.ok(!r.error, r.error)
  const shown = r.windows.map((w) => w.display).join(" ")
  assert.match(shown, /今日用 12 /, `the later read wins: ${shown}`)
})

test("a parsed 429 or 5xx outranks the other site's transport error, in either order", async () => {
  // siteRead keeps a parsed non-answer as its best "answer" because it is the
  // site saying something, and the comment above it promises that beats a
  // transport error from the other site ("risk control" is more useful than
  // "check your proxy"). Only the 4xx arm did: a 429 or a 5xx that arrived
  // after a dead link was dropped, and the card said the network was down.
  const real = globalThis.fetch
  const say = async (cn, intl) => {
    globalThis.fetch = async (url) => {
      const hit = new URL(url).host === new URL(CN_ORIGIN).host ? cn : intl
      if (hit === "dead") throw new TypeError("fetch failed")
      return reply(hit)
    }
    try {
      const r = await auth.usage(async () => ({ type: "api", key: "ms-prio-0000-0000-0000-000000000029" }))
      return r.error ?? ""
    } finally {
      globalThis.fetch = real
    }
  }
  const dead = "dead"
  const busy = { status: 500, body: { message: "system busy" } }
  const slow = { status: 429, body: { message: "too many requests" } }
  testables.sites.clear()
  // dead link first, the site's own words second
  assert.match(await say(dead, busy), /system busy/, "the 500's words are the useful ones")
  assert.match(await say(dead, slow), /too many requests/, "the 429's words are the useful ones")
  // and the same the other way round
  assert.match(await say(busy, dead), /system busy/)
  assert.match(await say(slow, dead), /too many requests/)
  testables.sites.clear()
})

test("a still-running grant on the page past yesterday is not missed by the countdown", async () => {
  // The day scan stopped at the first page holding a row older than today —
  // but a grant that landed yesterday runs for 24 hours and can expire before
  // today's own. When the page boundary fell right after a yesterday spend,
  // that grant sat on the next page, the walk never read it, and the
  // countdown pointed at tomorrow. Only a page holding nothing from yesterday
  // or today proves no running grant can follow.
  const fill = (i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const page1 = [...Array.from({ length: 49 }, (_, i) => fill(i)), spend(1, 1, daysBack(1))]
  const page2 = [day({ gmt_created: daysBack(1) })]
  const r = await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
      [TX_PATH]: { body: { success: true, data: { records: page1, total: 50 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: page2 } } },
    },
    async () => auth.usage(async () => ({ type: "api", key: "ms-ygrant-0000-0000-0000-00000000003" })),
  )
  assert.ok(!r.error, r.error)
  // day()'s own expire_at is "${tomorrow} 00:00:24" Beijing — 16:00:24Z a day earlier
  assert.match(r.windows[0].runsOutAt, /T16:00:24\.000Z$/, JSON.stringify(r.windows[0]))
})

test("a courtesy page that refuses the token does not undo the claim", async () => {
  // Reading one more page for the countdown must not turn a claimed day into
  // failed: before this, the walk stopped before that page at all, so a 401
  // met on it was never seen. The numbers were proven on the page before.
  const fill = (i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const page1 = [day(), ...Array.from({ length: 48 }, (_, i) => fill(i)), spend(1, 1, daysBack(1))]
  const pages = []
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 1 } } })
    const n = Number(u.searchParams.get("page") ?? 1)
    pages.push(n)
    if (n === 1) return reply({ body: { success: true, data: { records: page1 } } })
    return reply({ status: 401, body: {} })
  }
  try {
    const c = await auth.checkin(async () => ({ type: "api", key: "ms-courtesy-0000-0000-0000-0000004" }))
    assert.notEqual(c.outcome, "failed", JSON.stringify(c))
    assert.equal(c.credit, 200, "the claim stands")
  } finally {
    globalThis.fetch = real
  }
})

test("a courtesy page that fails leaves the countdown a floor, not the answer", async () => {
  // The numbers are proven on page 1, so page 2 is read for the countdown
  // alone. That page failing does not touch the numbers — but it also does not
  // finish the scan, and the five failure branches answered `scanDone` true:
  // the card then named a later expiry as if the scan had reached its end,
  // while a grant that expires sooner could sit on the page that failed.
  const first = [day(), ...Array.from({ length: 48 }, (_, i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })), spend(0, 1, daysBack(1))]
  const shapes = {
    "500": () => ({ status: 500, body: { success: false } }),
    "body that is not the ledger": () => ({ status: 200, body: { success: true, data: { records: "nope" } } }),
    "total that contradicts its rows": () => ({ status: 200, body: { success: true, data: { records: [spend(0, 1, daysBack(1))], total: 1 } } }),
  }
  const base = {
    [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
    [TX_PATH]: { body: { success: true, data: { records: first } } },
  }
  const run = (responses) => withFetch(responses, async () => auth.usage(async () => ({ type: "api", key: "ms-courtesy-miss-0000-0000-0000000045" })))
  for (const [tag, second] of Object.entries(shapes)) {
    const r = await run({ ...base, "/openapi/v1/magicubes/transactions?page=2&page_size=50": second() })
    assert.ok(!r.error, `${tag}: ${r.error}`)
    assert.match(r.windows[0].display, /到期时间可能更早/, `${tag}: a page that failed is not a scan that ended: ${r.windows[0].display}`)
  }
  // a transport failure is the fetch itself rejecting for that page, not a
  // response the plugin can read: the other shapes cannot express it
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 1 } } })
    if (u.searchParams.get("page") === "2") throw new Error("socket hang up")
    return reply({ body: { success: true, data: { records: first } } })
  }
  try {
    const r = await auth.usage(async () => ({ type: "api", key: "ms-courtesy-miss-0000-0000-0000000045" }))
    assert.ok(!r.error, `transport error: ${r.error}`)
    assert.match(r.windows[0].display, /到期时间可能更早/, `transport error: a page that failed is not a scan that ended: ${r.windows[0].display}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a 200 carrying Code 401 is the sign-in refused, not a read that failed", async () => {
  // The login layer answers some refusals with HTTP 200 and the code inside
  // the envelope. Read as a plain 200, the card said the read failed and the
  // host kept the account signed in, polling the same dead token. Only an
  // explicit 401 code counts: a 200 that merely mentions an expiry is a
  // ledger sentence, not the sign-in.
  const refused = { body: { success: false, Code: 401, Message: "unauthorized" } }
  const u = await withFetch({ [BALANCE_PATH]: refused, [TX_PATH]: refused }, () =>
    auth.usage(async () => ({ type: "api", key: "ms-code401-0000-0000-0000-000000000041" })),
  )
  assert.equal(u.signIn, "expired", JSON.stringify(u))
  assert.match(u.error, /令牌失效/, u.error)
  const other = { body: { success: false, message: "积分已过期" } }
  const v = await withFetch({ [BALANCE_PATH]: other, [TX_PATH]: other }, () =>
    auth.usage(async () => ({ type: "api", key: "ms-code401-0000-0000-0000-000000000042" })),
  )
  assert.notEqual(v.signIn, "expired", `a 200 mentioning an expiry is not the sign-in: ${JSON.stringify(v)}`)
  assert.match(v.error, /积分已过期/, v.error)
})

test("a key that is really an address says so when it is refused", async () => {
  // An address pasted into the key field is refused as a key, and "令牌失效或
  // 不属于魔搭" leaves the user checking their sign-in. The message names the
  // shape it saw — without echoing a character of it.
  const url = "https://modelscope.cn/my/settings"
  const u = await withFetch({ [BALANCE_PATH]: { status: 401, body: {} } }, () =>
    auth.usage(async () => ({ type: "api", key: url })),
  )
  assert.equal(u.signIn, "expired", JSON.stringify(u))
  assert.match(u.error, /地址或路径/, u.error)
  assert.ok(!u.error.includes("modelscope"), `the address is not echoed: ${u.error}`)
  const key = "ms-address-0000-0000-0000-000000000043"
  const v = await withFetch({ [BALANCE_PATH]: { status: 401, body: {} } }, () =>
    auth.usage(async () => ({ type: "api", key })),
  )
  assert.match(v.error, /令牌失效/, v.error)
  assert.doesNotMatch(v.error, /地址或路径/, `a key is not an address: ${v.error}`)
})

test("a check-in with a claimed day still reports a refused name read", async () => {
  // The login/info read that only fetches the name once the day is claimed used
  // to check the 401 itself, in a narrower spelling than gate's. gate now
  // answers every 401 as the token refused, and the catch here turns that into
  // the expired mark — the check is gone, and this pins that nothing was lost
  // with it.
  const r = await withFetch(
    {
      "/api/v1/users/login/info": { status: 401, body: { Code: 401, Message: "unauthorized" } },
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
      [TX_PATH]: { body: { success: true, data: { records: [day()] } } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-claimed-401-0000-0000-000000000048" })),
  )
  assert.equal(r.outcome, "done", JSON.stringify(r))
  assert.equal(r.signIn, "expired", `the refused name read is the token's: ${JSON.stringify(r)}`)
})

test("a token refused on a courtesy page is reported expired", async () => {
  // The courtesy page's 401 is not thrown (the numbers stand) — and it was
  // then swallowed whole: the card kept the account looking signed in, and
  // only the next poll said expired. The refusal is the token being refused.
  const first = [day(), ...Array.from({ length: 48 }, (_, i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })), spend(0, 1, daysBack(1))]
  const r = await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
      [TX_PATH]: { body: { success: true, data: { records: first } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { status: 401, body: { error: "invalid access token" } },
    },
    async () => auth.usage(async () => ({ type: "api", key: "ms-courtesy-401-0000-000-000000000046" })),
  )
  assert.ok(!r.error, r.error)
  assert.equal(r.signIn, "expired", "the refusal on the courtesy page is the token's own")
  // and the numbers the page was read for still stand
  // the day's grant (200) and the 48 one-credit fills beside it
  assert.match(r.windows[0].display, /领 248/, `the claim's numbers were kept: ${r.windows[0].display}`)
})

test("a page cap on a page that already holds an older row is a finished scan", async () => {
  // The countdown needs a row older than yesterday to prove no running grant
  // can follow. A page that carries one is that proof, but the page-cap branch
  // never asked: it cut the scan with `scanDone` false and the card printed
  // "到期时间可能更早" for a window the page in hand had already closed.
  const fill = (i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const old = spend(1, 1, daysBack(3))
  // pages 1-4 hold only today's rows (no window closed yet); page 5 is full
  // and carries the older row, and the cap is what stops the walk on it
  const rows = (n) => Array.from({ length: 50 }, (_, i) => fill(n * 100 + i))
  // today's grant is on page 1, so the card has an expiry to count down to
  const routes = { [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } }, [TX_PATH]: { body: { success: true, data: { records: [day(), ...rows(1).slice(1)] } } } }
  for (let n = 2; n <= 4; n += 1) routes[`/openapi/v1/magicubes/transactions?page=${n}&page_size=50`] = { body: { success: true, data: { records: rows(n) } } }
  routes["/openapi/v1/magicubes/transactions?page=5&page_size=50"] = { body: { success: true, data: { records: [...Array.from({ length: 49 }, (_, i) => fill(500 + i)), old] } } }
  const r = await withFetch(routes, async () => auth.usage(async () => ({ type: "api", key: "ms-cap-0000-0000-0000-000000000043" })))
  assert.ok(!r.error, r.error)
  assert.doesNotMatch(r.windows[0].display, /到期时间可能更早/, `the page in hand closed the window: ${r.windows[0].display}`)
})

test("a short page the total accounts for ends the countdown's scan there", async () => {
  // a two-row account: today's grant and yesterday's spend, total 2. The page
  // has room to spare and the number agrees, so no page can follow — yet the
  // scan asked for page 2 on every poll, and when that page failed the card
  // warned "到期时间可能更早" over a window it had fully seen
  const first = [day(), spend(1, 1, daysBack(1))]
  const { r, urls } = await withUrlFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 100 } } },
      [TX_PATH]: { body: { success: true, data: { total: 2, records: first } } },
    },
    async (urls) => ({
      r: await auth.usage(async () => ({ type: "api", key: "ms-shortend-0000-0000-0000-000000000048" })),
      urls: urls.slice(),
    }),
  )
  assert.ok(!r.error, r.error)
  assert.doesNotMatch(r.windows[0].display, /到期时间可能更早/, `the ledger was read to its end: ${r.windows[0].display}`)
  const tx = urls.filter((u) => u.includes("/transactions"))
  assert.equal(tx.length, 1, `a second page was read for a ledger of two rows: ${tx.join(", ")}`)
})

test("a page cap reached on a page of today's rows is a cut scan", async () => {
  // The cap can stop the walk while every row in hand is from today: yesterday's
  // grants — which run for 24 hours and can expire before today's — were never
  // read. The card must not name a later time as settled there.
  const fill = (i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const rows = (n) => Array.from({ length: 50 }, (_, i) => fill(n * 100 + i))
  const routes = { [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } }, [TX_PATH]: { body: { success: true, data: { records: [day(), ...rows(1).slice(1)] } } } }
  for (let n = 2; n <= 6; n += 1) routes[`/openapi/v1/magicubes/transactions?page=${n}&page_size=50`] = { body: { success: true, data: { records: rows(n) } } }
  const r = await withFetch(routes, async () => auth.usage(async () => ({ type: "api", key: "ms-cap-0000-0000-0000-000000000047" })))
  assert.ok(!r.error, r.error)
  // the numbers are a floor too: the day's rows were cut off by the same cap
  assert.match(r.windows[0].display, /账单未读完，数字偏低/, `the numbers are a floor: ${r.windows[0].display}`)
  assert.match(r.windows[0].display, /到期时间可能更早/, `the scan was cut before yesterday: ${r.windows[0].display}`)
})

test("a stale total on a full page is not the countdown's end", async () => {
  // The server's printed total has been seen to lag the ledger. When it equals
  // a full page's rows and that page carries only today's rows, the numbers
  // are proven — but a yesterday grant that expires sooner can still sit on
  // the next page, and the scan used to stop there and name today's time as
  // settled. It now reads on to the cap and says the time is a floor.
  const fill = (n, i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${n}_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const rows = (n) => Array.from({ length: 50 }, (_, i) => fill(n, i))
  const routes = { [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } }, [TX_PATH]: { body: { success: true, data: { total: 50, records: [day(), ...rows(1).slice(1)] } } } }
  for (let n = 2; n <= 6; n += 1) routes[`/openapi/v1/magicubes/transactions?page=${n}&page_size=50`] = { body: { success: true, data: { total: 50, records: rows(n) } } }
  const { r, urls } = await withUrlFetch(routes, async (urls) => ({
    r: await auth.usage(async () => ({ type: "api", key: "ms-stale-0000-0000-0000-000000000046" })),
    urls: urls.slice(),
  }))
  assert.ok(!r.error, r.error)
  const tx = urls.filter((u) => u.includes("/transactions"))
  assert.ok(tx.length >= 2, `the scan stopped on the stale total: ${tx.join(", ")}`)
  assert.match(r.windows[0].display, /到期时间可能更早/, `a cut scan is a floor: ${r.windows[0].display}`)
})

test("a printed total below the rows already read is not believed", async () => {
  // the ledger contradicting itself (total 100 on page 1, 49 on page 2 while
  // 60 rows are in hand) proves neither end nor continuation; the walk stops
  // with "未读完" rather than settling a day on the later number.
  const fill = (n, i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${n}_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const page1 = Array.from({ length: 50 }, (_, i) => fill(1, i))
  const page2 = Array.from({ length: 10 }, (_, i) => fill(2, i))
  const { r, urls } = await withUrlFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
      [TX_PATH]: { body: { success: true, data: { total: 100, records: page1 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { total: 49, records: page2 } } },
      "/openapi/v1/magicubes/transactions?page=3&page_size=50": { body: { success: true, data: { total: 61, records: [day()] } } },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true } },
    },
    async (urls) => ({ r: await auth.checkin(async () => ({ type: "api", key: "ms-contra-0000-0000-0000-000000000047" })), urls: urls.slice() }),
  )
  assert.equal(r.outcome, "failed", `a self-contradicting total settled the day: ${JSON.stringify(r)}`)
  assert.match(r.message, /账单读取不完整/, r.message)
  assert.ok(!urls.some((u) => u.includes("page=3")), `the walk read on past the contradiction: ${urls.join(", ")}`)
})

test("a page cap on a scan with a printed total keeps the countdown's floor", async () => {
  // the cap's scanDone branch with `total` known: every page prints a total
  // larger than the rows read, the walk is cut at DAY_PAGES on yesterday's
  // rows, and the card must still say the expiry it shows can be earlier.
  const fill = (i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const yday = (n, i) => ({ ...spend(1, 1, daysBack(1)), rule_key: `spend_${n}_${i}` })
  const rows = (n) => Array.from({ length: 50 }, (_, i) => yday(n, i))
  const routes = {
    [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
    [TX_PATH]: { body: { success: true, data: { total: 1000, records: [day(), ...Array.from({ length: 49 }, (_, i) => fill(i))] } } },
  }
  for (let n = 2; n <= 6; n += 1) routes[`/openapi/v1/magicubes/transactions?page=${n}&page_size=50`] = { body: { success: true, data: { total: 1000, records: rows(n) } } }
  const r = await withFetch(routes, async () => auth.usage(async () => ({ type: "api", key: "ms-totalcap-0000-0000-0000-000000000045" })))
  assert.ok(!r.error, r.error)
  assert.match(r.windows[0].display, /到期时间可能更早/, `the cap's floor was lost with a total printed: ${r.windows[0].display}`)
})

test("a page cap on pages that reach yesterday but no further is a cut scan", async () => {
  // The mirror of the test above: the rows reached back into yesterday and
  // hold nothing older, so an older page can still carry a grant that expires
  // sooner. The cap cuts the scan there, and the card has to say the time it
  // shows is a floor.
  const fill = (i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const yday = (n, i) => ({ ...spend(1, 1, daysBack(1)), rule_key: `spend_${n}_${i}` })
  const rows = (n) => Array.from({ length: 50 }, (_, i) => yday(n, i))
  const routes = { [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } }, [TX_PATH]: { body: { success: true, data: { records: [day(), ...rows(1).slice(1)] } } } }
  for (let n = 2; n <= 6; n += 1) routes[`/openapi/v1/magicubes/transactions?page=${n}&page_size=50`] = { body: { success: true, data: { records: rows(n) } } }
  const r = await withFetch(routes, async () => auth.usage(async () => ({ type: "api", key: "ms-cap-0000-0000-0000-000000000044" })))
  assert.ok(!r.error, r.error)
  assert.match(r.windows[0].display, /到期时间可能更早/, `the cut scan is a floor: ${r.windows[0].display}`)
})

test("a full page carrying one already-counted row is not a short page", async () => {
  // The page-end proof asks whether the page had room to spare, and it was
  // asked of the rows this walk *counted* rather than the rows the page
  // carried: one repeat on a full page left 49, "less than 50" ended the day,
  // and the rest of the ledger — including today's grant — was never read.
  // A page's own row count is what says whether the ledger was cut.
  const dup = spend(3, 1, today)
  const fill = (i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const first = [ ...Array.from({ length: 49 }, (_, i) => fill(i)), dup]
  const second = [dup, ...Array.from({ length: 49 }, (_, i) => fill(100 + i))]
  const third = [day({ total_amount: 200 })]
  const pages = []
  const r = await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
      [TX_PATH]: { body: { success: true, data: { records: first } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: second } } },
      "/openapi/v1/magicubes/transactions?page=3&page_size=50": { body: { success: true, data: { records: third } } },
    },
    async () => {
      const seen = globalThis.fetch
      globalThis.fetch = async (url, init) => {
        if (new URL(url).pathname.endsWith("/transactions")) pages.push(Number(new URL(url).searchParams.get("page") ?? 1))
        return seen(url, init)
      }
      return auth.usage(async () => ({ type: "api", key: "ms-dup-0000-0000-0000-000000000042" }))
    },
  )
  assert.ok(!r.error, r.error)
  assert.ok(pages.includes(3), `the walk stopped on the repeat: ${pages}`)
  // 49 fills on page 1, 49 more on page 2, and the 200-credit grant on page 3
  assert.match(r.windows[0].display, /领 298/, `the grant on page 3 was never counted: ${r.windows[0].display}`)
})

test("the page cap on a scan whose numbers are proven does not fail the check-in", async () => {
  // The countdown scan keeps reading past a day that is already whole. When
  // the page cap cut that scan, `complete` was left false and the check-in
  // answered failed — for a day an older page had already proven. Only the
  // scan may be cut short there, and the card says the expiry it shows is a
  // floor rather than a later time presented as settled.
  const fill = (i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const first = [day(), ...Array.from({ length: 48 }, (_, i) => fill(i)), spend(0, 1, daysBack(1))]
  const later = Array.from({ length: 50 }, (_, i) => spend(0, 1, daysBack(1)))
  const pages = []
  const r = await withFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
      [TX_PATH]: { body: { success: true, data: { records: first } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: later } } },
      "/openapi/v1/magicubes/transactions?page=3&page_size=50": { body: { success: true, data: { records: later } } },
      "/openapi/v1/magicubes/transactions?page=4&page_size=50": { body: { success: true, data: { records: later } } },
      "/openapi/v1/magicubes/transactions?page=5&page_size=50": { body: { success: true, data: { records: later } } },
    },
    async () => {
      const seen = globalThis.fetch
      globalThis.fetch = async (url, init) => {
        if (new URL(url).pathname.endsWith("/transactions")) pages.push(Number(new URL(url).searchParams.get("page") ?? 1))
        return seen(url, init)
      }
      return auth.usage(async () => ({ type: "api", key: "ms-cap-0000-0000-0000-000000000031" }))
    },
  )
  assert.ok(!r.error, r.error)
  assert.ok(pages.length >= 2, `the scan did read on: ${pages}`)
  assert.ok(pages.length <= 5, `the page cap holds: ${pages}`)
  assert.match(r.windows[0].display, /到期时间可能更早/, `a cut scan is a floor, not the answer: ${r.windows[0].display}`)
})

test("a vendor's front is evidence whatever the body's case or numerals", () => {
  // The card read only the upper-cased body with a numeral in it, and the
  // terminal reads every vendor body that is long enough: measured on the
  // shapes below, `arg()` masked all of them and the card printed them whole.
  // A front is a vendor's own, and no word of prose carries one; the body's
  // case is not evidence either way (a token copied out of a log can be
  // upper-cased, and one written in one alphabet is still a key).
  const keys = [
    "ghp_ABCDEFGHIJKLMNOPQRSTUVWX",
    "ghp_abcdefghijklmnopqrstu",
    "ghp_Abcd1234Efgh",
    "AKIAIOSFODNNEXAMPLE",
    "xoxb-ABCDEFGHIJKLMNOPQRSTUVWX",
    "sk-live_ABCDEFGHIJKLMNOPQRSTUV",
    "no key ghp_abcdefghijklmnopqrstu for provider",
  ]
  for (const v of keys) {
    const out = testables.maskAll(v, true)
    // the body must not survive in a readable run: a mask spends four
    // characters at each end and the rest is "…"
    const body = (v.match(/(?:ghp_|akia|xoxb-|sk-live_)([A-Za-z0-9]+)/i)?.[1] ?? "")
    assert.ok(!out.includes(body.slice(4, 12)), `${JSON.stringify(v)} put ${JSON.stringify(body.slice(4, 12))} on the card: ${out}`)
  }
  // the front inside a larger word is masked from the front to its end, and
  // the frame and the words in front of it stay: masking the word whole gave
  // the mask's ends to the frame and the text after the key (measured on 6,000
  // generated values: "not found\"sk-ant-…\"the key is" went out
  // "not found\"sk-a…ekey is", and the key's own end "W49P" was lost)
  for (const [v, want] of [
    ['not found"sk-ant-api03-RIHSNURJ9W49P"the key is', 'not found"sk-a…W49P"the key is'],
    ['the key is "xoxb-vdaqcr6cmqn5f85awj71jgdn"no key', 'the key is "xoxb…jgdn"no key'],
    ["key=sk-CSyDHp9VEk/RgjNpwI", "key=sk-C…NpwI"],
    ["https://h/v1?token=ghp_16C7e42F292c6912E7710c838347Ae178B4a&x=1", "https://h/v1?token=ghp_…8B4a&x=1"],
  ]) {
    assert.equal(testables.maskAll(v, true), want, `span of ${JSON.stringify(v)}`)
  }
  // a name behind the same front keeps its words: the body's pieces are short
  // words, and it has no long run to be a key with
  for (const prose of ["sk-anti-fraud-review-team", "sk-preset-20261031", "ms-word and ms-dos are programs"]) {
    assert.equal(testables.maskAll(prose, true), prose, `prose was masked: ${testables.maskAll(prose, true)}`)
  }
})
test("a vendor key cut by a mark, a bar or an invisible character is masked whole on the card too", () => {
  // The vendor span the card reads stops at a punctuation mark no key carries
  // (a comma, a semicolon, a bar, a full-width stop) and at an invisible
  // character, and returning the span as the answer kept the rest of the word
  // as written: 220 of 600 fronts x separators x cut points went out with a
  // dozen characters behind the mask's head where HEAD masked the whole key.
  // With the front at the word's first character the word's own reading is
  // the answer; the span is for a key that starts *inside* a larger word.
  const body = "vxaCT1MRVfTpxiVrohH6YrdZtsR7sRSmSEzYhzEmhW"
  const fronts = ["ghp_", "sk-", "xoxb-", "AKIA", "sk-ant-api03-", "github_pat_"]
  const seps = [",", ";", "|", "、", "。", ":", "，", "\u200b", "\u00ad", "\u2060", "!", "?", "'", "#"]
  for (const front of fronts) {
    for (const sep of seps) {
      for (const at of [6, 10, 14, 18, 22]) {
        const key = front + body.slice(0, at) + sep + body.slice(at)
        const flat = key.replace(/[^A-Za-z0-9]/g, "")
        const kept = longestKeptIn(testables.maskAll(key, true), flat)
        assert.ok(kept.length < 12, `${JSON.stringify(key)} 原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}：${testables.maskAll(key, true)}`)
      }
    }
  }
  // a key that starts inside a larger word is still the span's, and the frame
  // and the text in front of it stay as printed
  assert.equal(testables.maskAll('not found"sk-ant-api03-RIHSNURJ9W49P"the key is', true), 'not found"sk-a…W49P"the key is')
})

test("a pasted-back card keeps its mask instead of masking around it", () => {
  // The card's own output is what a user pastes back, and a word carrying the
  // mask was judged again: the fold spells the ellipsis as three dots, the
  // dot is key material, and the vendor span rebuilt a key out of the mask and
  // the text round it — "not foundNickName=[sk-a…g4/M]not found" printed
  // "not foun…]not found" on the second pass, the name in front of the "["
  // going with it (296 of 20,000 generated values did the same). A mask is
  // opaque to every reading.
  const once = [
    "not foundNickName=[sk-a…g4/M]not found",
    "for providerNickName=[ghp_…UhTg]",
    "x=[ghp_…UhTg]",
    "(ghp_…Qrst)",
    'not found"sk-a…W49P"the key is',
    "AKIA…XDKO/L3,",
    "x ms-a…5555 y",
  ]
  for (const v of once) {
    assert.equal(testables.maskAll(v, true), v, `${JSON.stringify(v)} was judged again`)
  }
  // and the pass that wrote the mask keeps its first answer: masking a key
  // cut by a mark is not undone by the guard
  assert.equal(testables.maskAll("ghp_vxaCT1MRVfTp、xiVrohH6YrdZtsR7sRSmSEzYhzEmhW", true), "ghp_…EmhW")
  assert.equal(testables.maskAll("not found\"sk-ant-api03-RIHSNURJ9W49P\"the key is", true), 'not found"sk-a…W49P"the key is')
  // a title of 200,000 punctuation characters still does not stall the pass
  // that now looks for the ellipsis first
  // cpu time, not wall: the bound is the work, not the machine
  const t0 = process.cpuUsage()
  testables.maskAll("a" + "!".repeat(200_000) + "a", true)
  const spent = process.cpuUsage(t0)
  const ms = (spent.user + spent.system) / 1000
  assert.ok(ms < 2000, `病态标点标题耗时 ${Math.round(ms)}ms CPU`)
})

test("a page of numerals is not searched for keys it cannot hold", { timeout: 30_000 }, () => {
  // Every arm of isKeyWord needs a letter: a case mix, a digit beside one, a
  // hex digest, a base64 body's padding — digits alone are never a key. The
  // numeral pages below carry no letter at all, so no run of them can be one,
  // but both run readings used to walk them piece by piece: 32 KiB of "0 "
  // spent 3.2 s of CPU and 32 KiB of "1·" 4.3 s inside a hook whose whole
  // budget is 25 s. The ceiling is a ratio on the work — four times the page
  // within ten times the CPU — so a co-tenant spiking the machine slows both
  // reads alike, while a reading that walks the page per piece lands at ~16x;
  // an absolute backstop covers a machine slow in both reads alike, sized
  // between the healthy worst measured (1697 ms on 2026-12-09 at load 245)
  // and the quadratic reading's idle 3.2 s. Each size is the best of three
  // samples: on that same machine the identical code read 122–303 ms for
  // 8 KiB and 653–1697 ms for 32 KiB, so one pair is too noisy to judge.
  // The text must also come out as it went in.
  const build = (unit, bytes) => {
    let page = ""
    while (page.length < bytes) page += unit
    return page.slice(0, bytes)
  }
  const bestMs = (page, unit) => {
    let best = Infinity
    for (let i = 0; i < 3; i++) {
      const started = process.cpuUsage()
      const masked = testables.maskAll(page, true)
      const spent = process.cpuUsage(started)
      assert.equal(masked, page, `${JSON.stringify(unit)}: a numeral page was changed by the masker`)
      best = Math.min(best, (spent.user + spent.system) / 1000)
    }
    return best
  }
  for (const unit of ["0 ", "1·", "12 34 "]) {
    const smallMs = bestMs(build(unit, 8 * 1024), unit)
    const bigMs = bestMs(build(unit, 32 * 1024), unit)
    assert.ok(
      bigMs < Math.max(smallMs, 150) * 10,
      `${JSON.stringify(unit)}: 8 KiB took ${Math.round(smallMs)} ms and 32 KiB ${Math.round(bigMs)} ms of CPU at their best of three; the reading's work grows faster than the page`,
    )
    assert.ok(bigMs < 2500, `${JSON.stringify(unit)} of 32 KiB took ${Math.round(bigMs)} ms of CPU at its best of three`)
  }
})

test("a page of one plain word does not spend the hook's budget on masks", () => {
  // maskAll asks isKeyWord about the growing run at every piece, and every
  // arm of isKeyWord needs a digit, a base64 symbol or a case mix. A body of
  // one case and no numeral is settled by its alphabet — but before MAYKEY
  // existed the readings asked anyway, at every piece past the floor: a 32 KiB
  // server message of "x x x …" spent ~8 s of CPU inside a hook whose whole
  // budget is 25 s, and a 28,000-character message delayed the check-in's
  // answer by 36 s. Measured here as a ceiling on the work rather than on the
  // clock: the CPU a run of the cap-length body takes has to stay well under
  // the budget whatever else the machine is doing.
  const body = "x ".repeat(8 * 1024)
  const started = process.cpuUsage()
  const masked = testables.maskAll(body, true)
  const spent = process.cpuUsage(started)
  const ms = (spent.user + spent.system) / 1000
  // an unguarded walk takes ~4 s of CPU here at this size; the guarded one
  // under 0.5 s even on a loaded machine. The ceiling is between the two
  assert.ok(ms < 2000, `16 KiB of "x " took ${Math.round(ms)} ms of CPU`)
  // and it is still the text it was: nothing there is a key
  assert.equal(masked.length, body.length)
  assert.ok(!masked.includes("…"), "no key, no mask")
})

test("a key of capitals longer than the join's cap is masked to its end", () => {
  // The join stops at 4*RUNCUT (80 characters without the spaces) so that a
  // page of capitals is not one body from every start. But the key itself can
  // be longer, and when the join was simply cut at the cap whatever followed
  // it stayed on the card in the clear: a 102-character key in fours printed
  // every piece after the twentieth character ("HIJK LMNO …").
  const flat = "1ABCDEFGDEFG" + "DEFG".repeat(17) + "HIJKLMNOPQRSTUVWXYZABC"
  assert.equal(flat.length, 102)
  const spaced = flat.match(/.{1,4}/g).join(" ")
  const out = testables.cardText(spaced, "")
  // every run of the key's own characters on the card is 1-4 long: a masked
  // piece's ends are at most that, and no piece of the key is left whole
  for (const m of out.matchAll(/[A-Z0-9]{5,}|[A-Z0-9]{2,}(?: [A-Z0-9]{2,}){2,}/g)) {
    assert.fail(`key material stayed on the card: ${JSON.stringify(m[0])} in ${JSON.stringify(out)}`)
  }
  assert.ok(out.includes("…"), `the key went unmasked: ${JSON.stringify(out)}`)
})

test("the join's cap still refuses prose in capitals whatever its length", () => {
  // The cap is not a licence to mask every page of capitals: a run that never
  // reads as key material stays, at any length.
  const prose = "THE QUICK BROWN FOX JUMPS OVER THE LAZY DOG AGAIN AND AGAIN AND AGAIN AND AGAIN AND AGAIN AND AGAIN"
  assert.equal(testables.cardText(prose, ""), prose)
  const headings = "README INSTALL BUILD TEST RELEASE DEPLOY MONITOR ROLLBACK RECOVER UPGRADE DOWNGRADE MIGRATE"
  assert.equal(testables.cardText(headings, ""), headings)
})

test("a mask-shaped span followed by '=' and a key is not mistaken for the mask itself", () => {
  // WORD_MASK's left side included "=" as key material. A word like
  // "abcd…efg=<a ghp_ key>" was therefore left as written: the four
  // characters before the ellipsis and the four after read as our mask, so
  // the whole word was skipped and the key after "=" stayed in the clear.
  // (the fixture is deliberately made of repeated letters and an obvious
  // "example" run: a high-entropy fake still trips secret scanners, and a
  // false alert buries the real one)
  const key = "ghp_exampleexampleexampleexample"
  const value = `abcd…efg=${key}`
  const out = testables.cardText(`key ${value} here`, "")
  assert.ok(!out.includes(key), `the key after '=' stayed: ${JSON.stringify(out)}`)
})

test("a token echoed one character at a time is masked to its last piece", () => {
  // The echo's pieces repeat the vendor front ("ms-7 ms-b … ms-c"), so the
  // piece accumulated by maskEchoes stopped matching the token once it grew
  // past the front. The last pieces before the frame were then echoed in the
  // clear: "ms-7…ms-c ms-1…ms-8 ms-c ms-1 ms-d" showed a readable tail.
  const token = "ms-7bcd6e6b8c1cd0ee6b8c1d"
  const echo = token.split("").map((c, i) => `${c} `).join("").trim()
  const out = testables.cardText(echo, token)
  assert.ok(!/ms-[0-9a-f](?: ms-[0-9a-f]){2,}$/.test(out), `a tail of the echoed token stayed: ${JSON.stringify(out)}`)
})

test("an echo that repeats the front before every piece is masked whole", () => {
  // A proxy that prints the key as "ms-7bc ms-d6e ms-6b8 …" repeats the
  // front as a filler between pieces. maskEchoes' filler budget ("as many
  // characters as the run has matched") ran out once the front was written
  // again, and the pieces after it were echoed in the clear.
  const token = "ms-7bcd6e6b8c1cd0ee6b8c1d"
  for (const echo of [
    token.slice(3).match(/.{1,3}/g).map((p) => "ms-" + p).join(" "),
    token.match(/.{1,3}/g).map((p) => "ms-" + p).join(" "),
  ]) {
    const out = testables.cardText(echo, token)
    assert.ok(!/ms-[0-9a-f]+(?: ms-[0-9a-f]+){2,}$/.test(out), `pieces past the front stayed: ${JSON.stringify(out)}`)
  }
})

test("'basic plan' in a 401 body does not hide an expired session", () => {
  // pathWords matched "basic" as a whole word to catch "Basic realm=corp",
  // so ModelScope's own "Token expired on basic plan" read as a proxy's
  // refusal: the card stopped asking the user to sign in again.
  assert.equal(testables.awaitsSignIn({ Code: 401, Message: "Token expired on basic plan" }), true)
  // a proxy's challenge still names the path through PATH_MARK
  assert.equal(testables.awaitsSignIn({ message: "unauthorized", "WWW-Authenticate": "Basic realm=corp" }), false)
})

test("a config path that is a directory keeps the claim off, not on a made-up window", () => {
  // The EACCES fix covered "there but not readable". A directory in the
  // config's place fails earlier, with EISDIR, and fell into the catch-all
  // `{}`: the window was invented from the default instead of left off.
  const dir = tmpDir("msmoli-eisdir-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  mkdirSync(join(dir, "msmoli.json"))
  process.env.MAGPIE_MSMOLI_CONFIG = join(dir, "msmoli.json")
  try {
    assert.equal(testables.windowIn(dir), null, "a directory in the config's place is not the default window")
  } finally {
    delete process.env.MAGPIE_MSMOLI_CONFIG
    if (saved !== undefined) process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a config path that is a link to itself keeps the claim off too", () => {
  // ELOOP is the same shape as EISDIR: the entry is there and cannot be read,
  // and will never be JSON. Left in the catch-all `{}` it became the default
  // window, which moved the claim to a time the user never named.
  const dir = tmpDir("msmoli-eloop-")
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  const cfg = join(dir, "msmoli.json")
  symlinkSync(cfg, join(dir, "loop.json"))
  symlinkSync(join(dir, "loop.json"), cfg)
  process.env.MAGPIE_MSMOLI_CONFIG = cfg
  try {
    assert.equal(testables.windowIn(dir), null, "a self-referencing link is not the default window")
  } finally {
    delete process.env.MAGPIE_MSMOLI_CONFIG
    if (saved !== undefined) process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a long run of hex digits is read in linear time", { timeout: 60_000 }, () => {
  // keyBody's first arm was a greedy [0-9a-f]{11,} with a lookahead: at every
  // start it ate to the end of the run and backtracked, quadratic in the run.
  // Measured on "f"*32768 + "g": 12.7 s. The question is one left-to-right
  // pass now. The bound is a backstop calibrated on the worst runner shape,
  // like the other timing guards: a loaded bun run measured 454 ms for the
  // 32768 pass (2026-12-07), still far from a quadratic arm, so 2 s keeps a
  // loaded machine green and a lost linear pass red.
  for (const n of [16384, 32768]) {
    const page = "f".repeat(n) + "g!"
    const started = performance.now()
    testables.keyBody.test(page)
    const ms = performance.now() - started
    assert.ok(ms < 2000, `${n} hex digits took ${ms.toFixed(0)} ms`)
  }
  // the arm still answers as it did: a hex run of 11+ not followed by a
  // lower-case letter or digit is key material
  assert.equal(testables.keyBody.test("0123456789abcdef01"), true)
  assert.equal(testables.keyBody.test("f".repeat(32) + "g"), false)
})

test("a key beside a mask is masked whatever shape the key has", () => {
  // The guard that leaves one of our own masks alone judged the rest of the
  // word by a second, narrower set of shapes than the word pass uses: mixed
  // case, base64 and a long run were keys to isKeyWord and not to the guard,
  // so the word was skipped and the key printed whole. The guard asks the
  // word pass's own question now, and the mask stays where it is while each
  // piece around it is read on its own.
  for (const [v, key] of [
    ["abcd…efg=AbCdEfGhIjKlMnOp done", "AbCdEfGhIjKlMnOp"],
    ["abcd…efg]XyZqWvTsRpOnMlKjIhGf done", "XyZqWvTsRpOnMlKjIhGf"],
    ["abcd…efg=dGhpc2lzYQ== done", "dGhpc2lzYQ=="],
  ]) {
    const out = testables.cardText(v, "", 1e9)
    assert.ok(!out.includes(key), `the key beside a mask stayed: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    assert.ok(out.includes("…"), `both masks must survive: ${JSON.stringify(out)}`)
  }
  // and a word whose only key-looking part is the mask is still left alone
  for (const v of ["x ms-a…5555 y", "AKIA…XDKO/L3,", "not foundNickName=[sk-a…g4/M]not found"]) {
    assert.equal(testables.cardText(v, "", 1e9), v, `a mask was read again: ${JSON.stringify(v)}`)
  }
})

test("a key pasted in while the hook runs is not overwritten by the write-back", async () => {
  // auth.set replaces the whole sign-in and the host only refuses a write when
  // the ACCOUNT is gone, so a new key pasted in between the re-read and the
  // write was replaced with the old one — and the fields the user added went
  // with it. The plugin reads once more right before writing and drops the
  // write when the sign-in no longer carries its token.
  testables.sites.clear()
  const dir = tmpDir("msmoli-rerace-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  try {
    const oldKey = "ms-old-0000-0000-0000-000000000031"
    const newKey = "ms-new-0000-0000-0000-000000000032"
    const writes = []
    let reads = 0
    let pasted = false
    const p = await MsmoliPlugin({
      directory: dir,
      client: { auth: { set: async (o) => writes.push(o) } },
    })
    const responses = {
      [TX_PATH]: {
        body: { success: true, data: { records: [{ gmt_created: today, type: "EARN", rule_key: "daily_active", total_amount: 200 }] } },
      },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "carol" } } },
    }
    await withUrlFetch(responses, async () => {
      await p.auth.checkin(async () => {
        reads += 1
        // the hook reads once when it starts, then once more just before the
        // write-back. The user pastes a new key right after the LAST read the
        // plugin makes has already been answered with the old one: only a read
        // that happens after this one can notice it, and only the plugin's
        // pre-write read can be that one.
        if (reads >= 2) queueMicrotask(() => { pasted = true })
        return { type: "api", key: pasted ? newKey : oldKey, site: pasted ? "https://modelscope.cn" : undefined }
      })
    })
    assert.ok(reads >= 3, `a read must follow the one the user changed after: ${reads}`)
    assert.equal(writes.length, 0, `a sign-in holding another key was overwritten: ${JSON.stringify(writes)}`)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
  }
})

test("a refused token on a later ledger page is reported as expired", async () => {
  // The first page's gate reads ModelScope's 200 + {"Code":401} as a refusal.
  // The pages after it only looked at the HTTP status, so the same answer on
  // page two read as "a page this walk could not read": the card said the
  // number was low and the host kept retrying a dead token as a broken ledger.
  for (const status of [200, 401]) {
    testables.sites.clear()
    const token = `ms-late-refusal-0000-0000-0000-00000000${status}`
    const records = Array.from({ length: 50 }, (_, i) => ({
      id: i + 1, gmt_created: today, type: "SPEND_CONFIRM", total_amount: 1,
    }))
    const p = await MsmoliPlugin({ directory: "/nonexistent-review" })
    const real = globalThis.fetch
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 100 } } })
      if (u.searchParams.get("page") === "1") return reply({ body: { success: true, data: { total: 51, records } } })
      return reply({ status, body: { Code: 401, Success: false, Message: "unauthorized" } })
    }
    try {
      for (const method of ["usage", "checkin"]) {
        const r = await p.auth[method](async () => ({ type: "api", key: token }))
        assert.equal(r.signIn, "expired", `${method} at ${status}: a refused token did not read as an expiry: ${JSON.stringify(r)}`)
        if (method === "checkin") assert.match(r.message ?? "", /重新登录/, `${method} at ${status}: the host only keeps the message, and it said nothing about signing in again: ${JSON.stringify(r)}`)
      }
    } finally {
      globalThis.fetch = real
    }
  }
})

test("a lone embedded 401 beside a service error is not an expiry", async () => {
  // The dead-link case is not the only one: a lone refusal beside a site
  // that answered 503 fell past the kept failure and ended on "any site"
  // expired. The refusal is not the sign-in's unless every site refused;
  // the other site's words are what the card can honestly say.
  testables.sites.clear()
  const token = "ms-inline401-503-0000-0000-000"
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.origin === CN_ORIGIN) return reply({ body: { Success: false, Code: 401, Message: "Token expired" } })
    return reply({ status: 503, body: { Success: false, Code:503, Message: "system busy" } })
  }
  try {
    const p = await MsmoliPlugin({ directory: "/nonexistent-review" })
    const r = await p.auth.usage(async () => ({ type: "api", key: token }))
    assert.notEqual(r.signIn, "expired", `a refusal beside a service error read as an expiry: ${JSON.stringify(r)}`)
    assert.doesNotMatch(r.error ?? "", /令牌失效/, `the lone refusal's wording stood in for the service error: ${JSON.stringify(r)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a lone embedded 401 beside a dead link is not an expiry", async () => {
  // Measured on a301de2: the CN site answered HTTP 200 with {"Code":401}
  // while the INT site was unreachable, and usage said the token expired —
  // though every token answers 401 on the site it does not belong to,
  // and the walk never got an answer from the other one. Only refusals from
  // every site are the sign-in's.
  testables.sites.clear()
  const token = "ms-inline401-down-0000-0000-0000"
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.origin === CN_ORIGIN) return reply({ body: { Success: false, Code: 401, Message: "Token expired" } })
    throw new TypeError("fetch failed")
  }
  try {
    const p = await MsmoliPlugin({ directory: "/nonexistent-review" })
    const r = await p.auth.usage(async () => ({ type: "api", key: token }))
    assert.notEqual(r.signIn, "expired", `a refusal beside a dead link read as an expiry: ${JSON.stringify(r)}`)
    assert.doesNotMatch(r.error ?? "", /令牌失效|HTTP 401/, `the lone refusal's wording stood in for the dead link: ${JSON.stringify(r)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("ordinary sentences with numbers are not a grid", () => {
  // uneven accepted any sentence with two short words, a long word and two
  // strong cells: "Please retry in 30 seconds after build42" became
  // "Plea…ld42" on all six outputs.
  const v = "Please retry in 30 seconds after build42"
  for (const [tag, out] of [
    ["maskAll", testables.maskAll(v, true)],
    ["card", testables.cardText(v, "", 600)],
    ["name", testables.nameText(v, "", 600)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    const want = tag === "scrub" ? `child: ${v}` : v
    assert.equal(String(out), want, `${tag} masked a plain sentence: ${JSON.stringify(out)}`)
  }
})

test("ordinary tables are not a cut", () => {
  // uneven read a table of ordinary fields as one mixed-width cut: the
  // markdown row behind "latency_ms" came out as
  // "| model | latency_msst…4456 | ok |" on all six outputs.
  const cases = [
    "CPU | 1 | Memory | 2048 | Disk | 2 | Status | OK",
    "| model | latency_ms | status |\n| Qwen3 | 123 | ok |\n| GLM-4 | 456 | ok |",
    "ID | Name | Version | Status\n1 | Alice | v1.2.3 | OK",
  ]
  for (const v of cases) {
    assert.equal(testables.maskAll(v, true), v, `the card masked a table: ${JSON.stringify(v)}`)
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 1000)],
      ["name", testables.nameText(v, "", 1000)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) assert.ok(!String(out).includes("…"), `${tag} masked a table: ${JSON.stringify(out)}`)
  }
})
test("a later page that fails says why, not just that it failed", async () => {
  // dayRows dropped the page's own failure on every non-cancel break: the
  // card and the check-in both said only "ledger not read to its end", so a
  // dead link, risk control and a service fault read as the same sentence
  const records = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, gmt_created: today, type: "SPEND_CONFIRM", total_amount: 1 }))
  const cases = [
    ["network", () => { throw new TypeError("fetch failed") }, /网络不通/],
    ["risk", () => reply({ status: 403, body: { Success: false, Code: 403, Message: "RiskControl" } }), /风控/],
    ["busy", () => reply({ status: 500, body: { success: false, message: "system busy" } }), /system busy|HTTP 500/],
  ]
  for (const [tag, page2, want] of cases) {
    testables.sites.clear()
    const real = globalThis.fetch
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.pathname.endsWith("/login/info")) return reply({ body: { success: true, data: { Name: "" } } })
      if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 100 } } })
      if (u.searchParams.get("page") === "1") return reply({ body: { success: true, data: { total: 51, records } } })
      return page2()
    }
    try {
      const p = await MsmoliPlugin({ directory: "/nonexistent-review" })
      const u = await p.auth.usage(async () => ({ type: "api", key: `ms-pagecause-${tag}-0000` }))
      assert.match(JSON.stringify(u), want, `${tag}: usage lost the page's words: ${JSON.stringify(u)}`)
      const c = await p.auth.checkin(async () => ({ type: "api", key: `ms-pagecause-${tag}-1111` }))
      assert.match(String(c.message ?? ""), want, `${tag}: check-in lost the page's words: ${JSON.stringify(c)}`)
    } finally {
      globalThis.fetch = real
    }
  }
})

test("a failed touch re-read says why on a day already claimed", async () => {
  // The touch's re-read is what says a grant landed; when its second page
  // fails the day is still done (the claim is the fact), but the cause used
  // to be dropped: every failure read as a plain "今日已领取".
  const first = [day({ total_amount: 200 }), ...Array.from({ length: 49 }, (_, i) => spend(1, i + 1))]
  const cases = [
    ["network", () => { throw new TypeError("fetch failed") }, /网络不通/],
    ["risk", () => reply({ status: 403, body: { Success: false, Code: 403, Message: "RiskControl" } }), /风控/],
    ["busy", () => reply({ status: 500, body: { success: false, message: "system busy" } }), /system busy|HTTP 500/],
  ]
  for (const [tag, page2, want] of cases) {
    testables.sites.clear()
    const real = globalThis.fetch
    let page1 =0
    let sawPage2 = false
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (!u.pathname.endsWith("/transactions")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
      if (u.searchParams.get("page") === "2") { sawPage2 = true; return page2() }
      page1 +=1
      return reply({ body: { success: true, data: { page: 1, page_size: 50, total: page1 === 1 ? 50 : 51, records: first } } })
    }
    try {
      const p = await MsmoliPlugin({ directory: "/nonexistent-review" })
      const r = await p.auth.checkin(async () => ({ type: "api", key: `ms-touchcause-${tag}-2222` }))
      assert.equal(r.outcome, "done", `${tag}: the claim stands: ${JSON.stringify(r)}`)
      assert.equal(r.credit,200, `${tag}: the claim amount stands: ${JSON.stringify(r)}`)
      assert.match(String(r.message ?? ""), want, `${tag}: the touch re-read lost its cause: ${JSON.stringify(r)}`)
      assert.equal(sawPage2, true, `${tag}: page2 was read`)
    } finally {
      globalThis.fetch = real
    }
  }
})

test("a ledger whose total grows is walked to its new end, not the old one", async () => {
  // streakOf stopped when the rows it held reached the `total` of the FIRST
  // page. A ledger whose second page says it holds one row more (a grant
  // landing while the walk ran) was stopped one page early, and a 4-day
  // streak was reported as 3.
  const prev = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10)
  const d1 = today, d2 = prev(today), d3 = prev(d2), d4 = prev(d3)
  const row = (id, day, type = "EARN") => ({ id, gmt_created: day, type, rule_key: "daily_active", total_amount: 200 })
  const first = [row(1, d1), row(2, d2), ...Array.from({ length: 48 }, (_, i) => row(i + 3, d2, "EXPIRE"))]
  const second = [row(51, d3), ...Array.from({ length: 49 }, (_, i) => row(i + 52, d3, "EXPIRE"))]
  const third = [row(101, d4)]
  for (const firstTotal of [100, 101]) {
    testables.sites.clear()
    const real = globalThis.fetch
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.pathname.endsWith("/login/info")) return reply({ body: { success: true, data: { Name: "" } } })
      const page = Number(u.searchParams.get("page"))
      const records = page === 1 ? first : page === 2 ? second : page === 3 ? third : []
      return reply({ body: { success: true, data: { total: page === 1 ? firstTotal : 101, records } } })
    }
    try {
      const p = await MsmoliPlugin({ directory: "/nonexistent-review" })
      const key = `ms-grow${firstTotal}-0000-0000-0000-000000000`
      const r = await p.auth.checkin(async () => ({ type: "api", key }))
      assert.equal(r.streak, 4, `first page said ${firstTotal}: ${JSON.stringify(r)}`)
    } finally {
      globalThis.fetch = real
    }
  }
})

test("a plain word in capitals in front of a key stays on the card", () => {
  // maskCaps used to start its join at the first word that could begin one
  // ("ABCD") and read on into the key after it, so the whole run came out as
  // one mask and the ordinary word went with it. The join now starts at the
  // shortest form that already reads as a key.
  for (const [v, kept] of [
    ["ABCD AKIA0123456789ABCDEF12 AKIA0123456789ABCDEF12", "ABCD "],
    ["ABCD\nAKIA0123456789ABCDEF12\nAKIA0123456789ABCDEF12", "ABCD\n"],
    ["bonus AKIA0123456789ABCDEF12 AKIA0123456789ABCDEF12", "bonus "],
  ]) {
    const out = testables.maskAll(v, true)
    assert.ok(out.startsWith(kept), `the word in front went into the mask: ${JSON.stringify(out)}`)
    assert.ok(out.includes("…"), `the key went unmasked: ${JSON.stringify(out)}`)
    assert.ok(!out.includes("ABCDEF12 "), "the tail of the key stayed")
  }
})

test("a full-width key grouped by spaces is masked on the card, in names and in a log line", () => {
  // maskSpaced walks ASCII words, and maskKeys' fold reads one word at a time:
  // a key typed in full width with a space every few characters is neither —
  // every piece is short, so no reading found a key and the whole token went
  // out on the card, in hostText (the log line) and, when a server echoed it
  // as the nickname, into the account's stored name.
  const ascii = "ms-" + "Example12".repeat(3)
  const full = [...ascii].map((c) => {
    const k = c.charCodeAt(0)
    return k >= 0x21 && k <= 0x7e ? String.fromCharCode(k + 0xfee0) : c
  })
  const spellings = [
    full.join("").match(/.{1,4}/g).join(" "), // full width, ASCII spaces
    full.join("").match(/.{1,4}/g).join("　"), // full width, ideographic spaces
    ascii.match(/.{1,4}/g).join("　"), // ASCII letters, ideographic spaces
  ]
  for (const v of spellings) {
    const body = v.replace(/\s+/g, "").normalize("NFKC").slice(3) // past the "ms-" front: the front may stay
    const leaked = (text) => {
      // the pieces are cut by spaces, so the reader joins them back before
      // asking: a reader of the card does the same
      const t = text.normalize("NFKC").replace(/[\s　]+/g, "")
      for (let i = 0; i + 6 <= body.length; i += 1) if (t.includes(body.slice(i, i + 6))) return body.slice(i, i + 6)
      return ""
    }
    const out = testables.maskAll(v, true)
    assert.equal(leaked(out), "", `${JSON.stringify(v)} left ${JSON.stringify(leaked(out))} on the card: ${JSON.stringify(out)}`)
    const said = testables.hostText(`no key ${v} for provider`)
    assert.equal(leaked(said), "", `hostText left ${JSON.stringify(leaked(said))}: ${said}`)
    const named = testables.nameText(v, "")
    assert.equal(leaked(named), "", `nameText left ${JSON.stringify(leaked(named))}: ${named}`)
  }
})

test("a full-width key beside Chinese text, or behind a full-width frame, is masked", () => {
  // The wide reading's stretch began at any character from U+3000 up, CJK
  // included. With a Chinese character in front of the key the window opened
  // there, /^ms-/ failed, and the whole key went out — on the card, in the
  // host's log line and, when a server echoed it as the nickname, into the
  // stored name. A full-width colon or bracket in front did the same, and a
  // closing bracket folded into the mask printed as the mask's last character.
  const key = [..."ms-AAAA BBBB CCCC DDDD"].map((c) => {
    const k = c.charCodeAt(0)
    return k >= 0x21 && k <= 0x7e ? String.fromCharCode(k + 0xfee0) : c
  }).join("")
  const cases = [
    [`每日签到 ${key}`, `每日签到 ms-A…DDDD`],
    [`每日签到${key}`, `每日签到ms-A…DDDD`],
    [`每日签到：${key}`, `每日签到：ms-A…DDDD`],
    [`每日签到（${key}）`, `每日签到（ms-A…DDDD）`],
    [`${key} 是无效的`, `ms-A…DDDD 是无效的`],
    [`ＮｉｃｋＮａｍｅ＝［${key}］`, `ＮｉｃｋＮａｍｅ＝［ms-A…DDDD］`],
  ]
  for (const [v, want] of cases) {
    for (const [tag, out] of [
      ["card", testables.maskAll(v, true)],
      ["host", testables.hostText(v)],
      ["name", testables.nameText(v, "")],
    ]) {
      assert.equal(out, want, `${tag}: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // ordinary Chinese, and full-width text that is no key, keep their shape
  for (const t of ["今天天气不错，我们去公园散步吧。", "ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰ", "魔粒：每日签到可得 200"])
    assert.equal(testables.maskAll(t, true), t, `ordinary text was masked: ${JSON.stringify(testables.maskAll(t, true))}`)
})

test("a key whose body carries a word, cut into groups, is masked whole", () => {
  // The front-plus-body shapes the cut readings were tightened for all have a
  // body with no word in it ("0123 4567 89ab …"). A real one can carry one:
  // "ms-foreign-0123 4567 …" has "foreign" for its first pieces, and the run
  // stopped there — measured, the card kept five characters of the body in the
  // clear at width 5 and the CLI kept nine at width 3, while widths 4 and 8 of
  // the same key were masked. A piece of a key cut into groups is the key's
  // wherever it sits, once the run has its front; whether there is a key is
  // still the cut's own check.
  const key = "ms-foreign-0123456789abcdef0123456789abcdef"
  const body = key.slice(3).replace(/[^A-Za-z0-9]/g, "")
  const flat = (x) => String(x).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  for (let w = 1; w <= 8; w += 1) {
    const v = key.match(new RegExp(`.{1,${w}}`, "g")).join(" ")
    for (const [tag, out] of [
      ["card", testables.maskAll(v, true)],
      ["arg", arg(v)],
    ]) {
      const o = flat(out)
      let leak = ""
      for (let i = 0; i + 8 <= body.length; i += 1) if (o.includes(body.slice(i, i + 8))) leak = body.slice(i, i + 8)
      assert.equal(leak, "", `${key.slice(0, 12)} cut ${w} by spaces leaked ${leak} in ${tag}: ${out}`)
    }
  }
  // and the sentence a key like that sits in keeps its frame
  for (const [tag, fn] of [
    ["card", (x) => testables.cardText(x, "ms-zzzz0000zzzz0000zzzz0000", 400)],
    ["host", (x) => testables.hostText(x)],
    ["arg", (x) => arg(x)],
  ]) {
    const said = fn(`no key ${key} for provider`)
    assert.ok(said.endsWith(" for provider"), `${tag}: the frame went too: ${said}`)
    assert.ok(!flat(said).includes(flat(body).slice(4, 20)), `${tag}: the body is in the clear: ${said}`)
  }
})

test("a key cut by a spaced mark into short cells is masked whole on the card too", () => {
  const v = "ghp_ , 16C7 , e42F , 292c , 6912 , E771 , 0c83 , 8347 , Ae17 , 8B4a"
  const key = "ghp_16C7e42F292c6912E7710c838347Ae178B4a"
  for (const [tag, out] of [
    ["maskAll", testables.maskAll(v, true)],
    ["cardText", testables.cardText(v, "")],
    ["hostText", testables.hostText(v)],
    ["nameText", testables.nameText(v, "")],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
  // a comma grid is one key on the card too
  const grid = "AbCd1234, EfGh5678, IjKl9012, MnOp3456"
  assert.equal(leakOfKey(testables.cardText(grid, ""), "AbCd1234EfGh5678IjKl9012MnOp3456"), "", `card left a comma grid: ${JSON.stringify(testables.cardText(grid, ""))}`)
  for (const v2 of ["Qwen3-Max, Qwen3-Coder", "Name, Age"]) {
    assert.equal(testables.cardText(v2, ""), v2, `prose was read as a chain: ${JSON.stringify(v2)}`)
  }
})

test("a key cut by a comma, a bar or a full-width stop is masked on the card", () => {
  // CONTRIBUTING names these cuts ("what masks a key cut by a comma, a bar or
  // a full-width stop"), and the card did none of them: the word walk sees
  // "ms-0123,4567,…" as one word — there is no space in it — and the per-word
  // pass has no reading for a body holding punctuation, so all 32 characters
  // of the body went out on the card while the CLI masked the same text.
  const body = "0123456789abcdef0123456789abcdef"
  const groups = body.match(/.{1,4}/g)
  const flat = (x) => String(x).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  for (const sep of [",", "、", "|", "｜", "。", "—", ";", "\u200b", "\u00a0"]) {
    const v = `ms-${groups.join(sep)}`
    for (const [tag, out] of [
      ["card", testables.maskAll(v, true)],
      ["host", testables.hostText(v)],
    ]) {
      const o = flat(out)
      let leak = ""
      for (let i = 0; i + 8 <= body.length; i += 1) if (o.includes(body.slice(i, i + 8))) leak = body.slice(i, i + 8)
      assert.equal(leak, "", `${JSON.stringify(sep)} cut leaked ${leak} in ${tag}: ${out}`)
    }
  }
  // and the ordinary text those separators carry keeps its shape
  for (const t of ["hello, world", "Total 300,000 credits; retry in 60s", "release · notes", "no key ms-0123 for provider"])
    assert.equal(testables.maskAll(t, true), t, `ordinary text was masked: ${JSON.stringify(testables.maskAll(t, true))}`)
})

test("a full-width key cut by joiners or continued in ASCII is masked whole too", () => {
  // Two stretches the wide reading left: a word joiner pasted between its
  // pieces (the format characters sit below U+3000, so the stretch stopped at
  // one and the rest of the body went out as ordinary text), and a body whose
  // tail was written in ASCII after the last full-width character (the window
  // ended there by design, and eleven characters of the body stayed on the
  // card and in the host's log line). Both were measured on the card and in
  // hostText; a full-width colon between the pieces is the cut, not a stop.
  const cases = [
    // a word joiner (U+2060) between the pieces
    "error: ｍｓ－ＬｍＮｏ\u2060２４６８\u2060ＬｍＮｏ\u2060２４６８\u2060ＬｍＮｏ\u2060２４６８\u2060ＬｍＮｏ\u2060２４６８\u2060ＬｍＮｏ\u2060２４６８\u2060ＬｍＮｏ\u2060２４６８ for provider",
    // the tail written in ASCII, cut by full-width colons
    "ｍｓ－０１２３４５６７８９ａｂｃｄｅｆ ０１２３４５６７８９ａｂｃｄｅｆ ０１２３４５６７８９ａｂｃｄｅｆ 0123456789abcdef：0123456789abcdef：0123456789abcdef retry",
  ]
  for (const v of cases) {
    // the body is the key alone: the frame before and after it is the text's,
    // and a body taken across either would report the frame itself as a leak
    const key = v
      .replace(/\s+(?:for provider|retry)$/, "")
      .replace(/^error:\s*/, "")
    const body = key.normalize("NFKC").replace(/[^A-Za-z0-9]/g, "").toLowerCase()
    const leaked = (text) => {
      const t = text.normalize("NFKC").replace(/[^A-Za-z0-9]/g, "").toLowerCase()
      for (let i = 0; i + 8 <= body.length; i += 1) if (t.includes(body.slice(i, i + 8))) return body.slice(i, i + 8)
      return ""
    }
    for (const [tag, out] of [
      ["card", testables.maskAll(v, true)],
      ["host", testables.hostText(v)],
    ]) {
      assert.equal(leaked(out), "", `${tag} left ${JSON.stringify(leaked(out))}: ${out}`)
    }
    // the text after the key is still the text's
    assert.ok(testables.maskAll(v, true).trimEnd().endsWith(v.startsWith("error:") ? "for provider" : "retry"), `the frame went too: ${testables.maskAll(v, true)}`)
  }
})

test("a cancel that never settles does not hold the hook", { timeout: 20_000 }, async () => {
  // Both refuse paths await the body's cancel. A Web ReadableStream's cancel()
  // is allowed to return a promise that never settles, and awaiting it left
  // usage and checkin running past the 18s and 25s budgets — the host's own
  // request stayed pending the whole time. The wait belongs inside the call's
  // budget: whatever the cancel is still doing, the answer comes back.
  // (the timeout is the test's own: without one a regression here does not go
  // red, it hangs the whole suite — measured, and a hang reports as nothing)
  const real = globalThis.fetch
  const hanging = () => ({
    status: 200,
    headers: { get: () => "300000" },
    body: {
      cancel: () => new Promise(() => {}),
      getReader: () => ({
        read: () => new Promise(() => {}),
        cancel: () => new Promise(() => {}),
      }),
    },
    text: () => new Promise(() => {}),
  })
  globalThis.fetch = async () => hanging()
  try {
    // monotonic: the prepublish clock shim shifts Date.now, not performance
    const started = performance.now()
    const u = await auth.usage(async () => ({ type: "api", key: "ms-hangcancel-00000000000001" }))
    const ms = performance.now() - started
    assert.ok(u.error, "usage must answer, not hang")
    assert.ok(ms < 10_000, `usage took ${ms} ms with a cancel that never settles`)
  } finally {
    globalThis.fetch = real
  }
})

test("a body with no length that overruns the cap is abandoned without waiting on its cancel", { timeout: 20_000 }, async () => {
  // The declared-length refuse path and this one are two different cancels: a
  // body with no content-length is read in chunks and the cap is met
  // mid-stream. Measured, awaiting reader.cancel() here left all 447 plugin
  // tests green — the cancel test above only ever reached the branch that
  // trusts the header it was handed — so the hook could hang on a streamed
  // page nobody bounded.
  const real = globalThis.fetch
  const chunk = new Uint8Array(64 * 1024).fill(0x61)
  globalThis.fetch = async () => ({
    status: 200,
    headers: { get: () => null },
    body: new ReadableStream({
      pull: (ctl) => ctl.enqueue(chunk.slice()),
      cancel: () => new Promise(() => {}),
    }),
  })
  try {
    const started = performance.now()
    const u = await auth.usage(async () => ({ type: "api", key: "ms-streamcap-000000000000001" }))
    const ms = performance.now() - started
    assert.ok(u.error, "usage must answer, not hang")
    assert.match(String(u.error), /过大/, `the cap's own sentence is the one to show: ${u.error}`)
    assert.ok(ms < 10_000, `usage took ${ms} ms with a cancel that never settles`)
  } finally {
    globalThis.fetch = real
  }
})

test("a claim that lands on a refused token says so on the card", async () => {
  // The host's checkinOf reads outcome/credit/streak/message/until and drops
  // the rest, so `signIn: "expired"` never reached the card: a day whose claim
  // had landed on a token the site then refused read "今日已领取 200 魔粒" with
  // nothing about the sign-in, and the user only learned at the next usage
  // poll — if that was reached at all. The message has to carry it.
  const r = await withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: [day()] } } },
      "/api/v1/users/login/info": { status: 401, body: { success: false, Code: 401, Message: "Token expired" } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-expiredclaim-0000000000001" })),
  )
  assert.equal(r.outcome, "done", `the claim stands: ${JSON.stringify(r)}`)
  assert.match(r.message, /令牌失效|重新登录/, `the refusal did not reach the card: ${r.message}`)
})

test("records that are not rows are a body we do not understand", async () => {
  // recordsOf checked only that `records` is a list. A page of [17, null, {}]
  // passed as an empty ledger, and the check-in answered `inactive` — the
  // answer that settles a day — with "today nothing arrived" beside a total of
  // 3. A proxy's rewrite or a changed API reads the same way, so the shape has
  // to be refused before anything is summed.
  for (const bad of [[17], [null], [{}], ["text"], [{ id: 1 }]]) {
    const r = await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
          body: { success: true, data: { records: bad, total: bad.length } },
        },
      },
      async () => auth.checkin(async () => ({ type: "api", key: "ms-badrows-0000-0000-0000-00001" })),
    )
    assert.equal(r.outcome, "failed", `${JSON.stringify(bad)} was read as a ledger: ${JSON.stringify(r)}`)
    assert.match(r.message, /账单/, `the reason is not the ledger's: ${r.message}`)
  }
})

test("a ledger whose rows kept only rule_key is a body we do not understand", async () => {
  // isRow accepted a row carrying any ONE of four names, so a body whose rows
  // had been renamed down to `rule_key` alone (type/gmt_created dropped, the
  // way a changed API or a proxy's rewrite reads) passed the shape check.
  // Every day lookup then answered "no row", and the check-in settled the day
  // as `inactive` — beside a ledger that may have held today's claim. A row
  // of this ledger names its kind and the day it was written, and those are
  // the two fields every read here keys on.
  for (const lost of [
    { id: 1, created_at: today, rule_key: "daily_active", total_amount: 200 },
    { id: 2, gmt_created: today, rule_key: "daily_active", total_amount: 200 },
    { id: 3, type: "EARN", rule_key: "daily_active", total_amount: 200 },
  ]) {
    const r = await withFetch(
      {
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
          body: { success: true, data: { records: [lost], total: 1 } },
        },
      },
      async () => auth.checkin(async () => ({ type: "api", key: "ms-lostrow-0000-0000-0000-00001" })),
    )
    assert.equal(r.outcome, "failed", `${JSON.stringify(lost)} was read as a ledger: ${JSON.stringify(r)}`)
    assert.match(r.message, /账单/, `the reason is not the ledger's: ${r.message}`)
  }
})

test("a usage read the host cancelled before it started sends nothing", async () => {
  // magpie hands usage a third argument, { signal } (host.js's usage wrapper:
  // a.usage(getAuth, provider, signal ? { signal } : undefined)), and a
  // cancelled poll — the panel closed, the ask superseded — is one the answer
  // is thrown away for. Ignored, the read still went out: both requests
  // measured after the signal was already aborted, and the write-back with
  // them.
  const ac = new AbortController()
  ac.abort(new Error("panel closed"))
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    return reply({ body: { success: true, data: { available_balance: 5, records: [] } } })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-cancelledusage-0000-0000-1" }), { id: "msmoli" }, { signal: ac.signal })
    assert.equal(calls.length, 0, `a cancelled poll must send nothing: ${JSON.stringify(calls)}`)
    assert.match(u.error, /取消/, `the card should say the read was cancelled: ${JSON.stringify(u)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a usage read cancelled during the ledger still answers the balance it read", async () => {
  // The cancel lands after the balance answered: that number is on the card
  // with the cancel said in place of the day's, and no page after the first
  // is read. The ledger request itself is taken by the cancel now — the abort
  // reaches it instead of leaving it to run out its own deadline.
  const ac = new AbortController()
  const calls = []
  let ledgerAborted = false
  const real = globalThis.fetch
  globalThis.fetch = (url, init) => {
    const p = new URL(url)
    calls.push(p.pathname + p.search)
    if (p.pathname.endsWith("/balance")) return Promise.resolve(reply({ body: { success: true, data: { available_balance: 5, records: [] } } }))
    // the ledger is asked for; the panel closes while it is in flight
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        ledgerAborted = true
        reject(init?.signal?.reason ?? new Error("aborted"))
      }
      if (init?.signal?.aborted) onAbort()
      else init?.signal?.addEventListener("abort", onAbort, { once: true })
      queueMicrotask(() => ac.abort(new Error("panel closed")))
      setTimeout(() => resolve(reply({ body: { success: true, data: { records: [], total: 0 } } })), 25)
    })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-cancelledusage-0000-0000-2" }), { id: "msmoli" }, { signal: ac.signal })
    assert.deepEqual(calls.filter((p) => p.endsWith("/balance")).length, 1, JSON.stringify(calls))
    assert.equal(calls.filter((p) => p.includes("page=2")).length, 0, `a page was read after the cancel: ${JSON.stringify(calls)}`)
    assert.ok(ledgerAborted, `the ledger request was not aborted: ${JSON.stringify(calls)}`)
    assert.match(u.windows[0].display, /取消/, JSON.stringify(u.windows[0]))
    assert.match(u.balance, /5/, "the balance that was already read must still answer")
  } finally {
    globalThis.fetch = real
  }
})

test("a cancel that lands between the balance and the ledger says the read was cancelled", async () => {
  // The pre-ledger check is the one place that answers a cancel from the
  // walk's own message; every other cancel goes through json's cancel. The
  // assertion is the whole line, not /取消/: a card that grew the words
  // "已取消 · 余额 5" here would pin nothing, and the message was free to say
  // anything else it liked.
  let armed = false
  const sig = { get aborted() { return armed }, addEventListener() {}, removeEventListener() {} }
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    calls.push(u.origin + u.pathname)
    // the domestic site refuses the token; the balance answers, and the host
    // cancels right after it
    if (u.origin === CN_ORIGIN) return reply({ status: 401, body: { Code: 401, Success: false, Message: "unauthorized" } })
    if (u.pathname.endsWith("/balance")) {
      armed = true
      return reply({ body: { success: true, data: { available_balance: 5, records: [] } } })
    }
    return reply({ body: { success: true, data: { records: [], total: 0 } } })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-stopspot-0000-0001" }), { id: "msmoli" }, { signal: sig })
    assert.equal(calls.filter((c) => c.includes("/transactions")).length, 0, `the ledger was read after the cancel: ${JSON.stringify(calls)}`)
    assert.equal(u.error, undefined, `the balance that was read was lost: ${JSON.stringify(u)}`)
    assert.equal(u.windows?.[0]?.display, "用量查询已取消 · 余额 5", JSON.stringify(u.windows?.[0]?.display))
  } finally {
    globalThis.fetch = real
  }
})

test("a later page that repeats an id inside itself replaces the row, not sums it", async () => {
  // The first page's repeats are merged as they come; a later page's are not.
  // The duplicate on the later page finds its own id in `byId` pointing at a
  // slot in `fresh` — an index past the end of `all`, which is only extended
  // after the page is looped — so `all[at] = r` wrote a second copy and the
  // first was pushed after it. Measured: page two holding +10 and +20 under
  // one id answered done with credit 30.
  const spend = (i) => ({ id: `s-${i}`, gmt_created: today, type: "SPEND_CONFIRM", rule_key: "api_inference", total_amount: 0, count: 1 })
  const grant = (amount) => ({ id: "grant-x", gmt_created: today, type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: amount, count: 1 })
  const page1 = Array.from({ length: 50 }, (_, i) => spend(i))
  const r = await withFetch(
    {
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: page1, total: 52 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: [grant(10), grant(20)], total: 52 } } },
    },
    async () => auth.checkin(async () => ({ type: "api", key: "ms-laterdup-0000-0000-0001" })),
  )
  assert.equal(r.credit, 20, `the later read must replace the earlier one: ${JSON.stringify(r)}`)
})

test("a first page that repeats a row is not a short page when it prints no total", async () => {
  // The short-page proof read the deduped `all`: 50 rows sent with one id
  // twice became 49 counted rows, read as "room to spare" with no `total` to
  // say otherwise, and the walk proved a day it had not finished — a later
  // page's grant never read. The page as sent is what the proof is about (the
  // comment at `rows = raw` says so for later pages); the first page was
  // handed over deduped.
  const grantAt = (on, amount, id) => ({ id, gmt_created: on, type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: amount, count: 1 })
  const spend = (i) => ({ id: `s-${i}`, gmt_created: today, type: "SPEND_CONFIRM", rule_key: "api_inference", total_amount: 0, count: 1 })
  const page1 = [...Array.from({ length: 48 }, (_, i) => spend(i)), grantAt(today, 50, "g1"), grantAt(today, 50, "g1")]
  const page2 = [grantAt(today, 200, "g2")]
  const u = await withFetch(
    {
      "/openapi/v1/magicubes/balance": { body: { success: true, data: { available_balance: 300 } } },
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": { body: { success: true, data: { records: page1 } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: page2 } } },
    },
    async () => auth.usage(async () => ({ type: "api", key: "ms-firstdup-0000-0000-0002" })),
  )
  assert.match(u.windows[0].display, /领 250/, `the second page's grant was not read: ${JSON.stringify(u.windows[0])}`)
})

test("a refusal on the claimed branch's second read still reaches the card", async () => {
  // Every other post-touch read goes through noted(), so a 401 met on a
  // courtesy page (the numbers already proven) marks the account expired.
  // This one did not: measured, the same refusal answered done with no signIn
  // when it landed on the second read instead of the baseline, and the user
  // was never told to sign in again.
  const day = (over = {}) => ({ gmt_created: today, type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 0, count: 1, ...over })
  const page1 = Array.from({ length: 50 }, (_, i) => ({ id: `p1-${i}`, ...day() }))
  const page2 = [
    { id: "a", ...day({ rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 }) },
    { id: "b", ...day({ rule_key: "aliyun_bindlogin", title: "绑定阿里云账号", total_amount: 50 }) },
  ]
  let page2reads = 0
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "alice" } } })
    const p = new URL(u)
    if (p.searchParams.get("page") === "2") {
      page2reads += 1
      // the post-touch re-read is the second page-two read
      if (page2reads === 2) return reply({ status: 401, body: { message: "unauthorized" } })
      return reply({ body: { success: true, data: { records: page2, total: 52 } } })
    }
    return reply({ body: { success: true, data: { records: page1, total: 52 } } })
  }
  try {
    const r = await auth.checkin(async () => ({ type: "api", key: "ms-after401-0000-0000-0003" }))
    assert.ok(page2reads >= 2, `the second read never ran: ${page2reads} page-2 read(s), ${JSON.stringify(r)}`)
    assert.equal(r.signIn, "expired", `the refusal on the second read was swallowed: ${JSON.stringify(r)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a usage read cancelled mid-walk stops reading pages and writes nothing back", async () => {
  // The cancel was only checked at the entry and after the balance, so a
  // panel closed while the ledger walk was running still read every page the
  // cap allowed — measured: page 2 requested after the signal fired, three
  // requests in all, and a card the host throws away. The walk is where the
  // cost is; it takes the signal too. The write-back is skipped with it: the
  // answer is already discarded, and the store lock a write takes is the one
  // thing a cancel exists to avoid.
  const dir = tmpDir("msmoli-cancelwalk-")
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
  const ac = new AbortController()
  const calls = []
  const row = (i) => ({ id: `f-${i}`, gmt_created: today, type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 1, count: 1 })
  const page1 = Array.from({ length: 50 }, (_, i) => row(i))
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    const p = new URL(url)
    calls.push(p.pathname + p.search)
    // the domestic site refuses the token, so the account sits on the
    // international one — the profile a write-back would keep, which makes
    // "nothing was written" an assertion with something to bite
    if (u.origin === CN_ORIGIN) return reply({ status: 401, body: { Code: 401, Success: false, Message: "unauthorized" } })
    if (p.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 5 } } })
    if (p.searchParams.get("page") === "1") {
      // the walk runs after this answer; the cancel fires before page 2
      queueMicrotask(() => ac.abort(new Error("panel closed")))
      return reply({ body: { success: true, data: { records: page1, total: 120 } } })
    }
    return reply({ body: { success: true, data: { records: [row(99)], total: 120 } } })
  }
  try {
    const u = await p.auth.usage(async () => ({ type: "api", key: "ms-cancelwalk-0000-0004" }), { id: "msmoli" }, { signal: ac.signal })
    const pages = calls.filter((c) => c.includes("page=2"))
    assert.equal(pages.length, 0, `a page was read after the cancel: ${JSON.stringify(calls)}`)
    assert.equal(writes.length, 0, `the account fields were written back after the cancel: ${JSON.stringify(writes)}`)
    assert.match(u.windows[0].display, /取消/, JSON.stringify(u.windows[0]))
  } finally {
    globalThis.fetch = real
  }
})

test("a usage read cancelled while the balance is in flight aborts the request", async () => {
  // The host signal was checked before the first read and after it, never
  // during it: a panel closed while the balance fetch was still in flight
  // left that request running to the read's own deadline, and the hook went
  // on reading the ledger and writing the account fields back for an answer
  // the host had already thrown away. The signal has to reach the request
  // itself, and a cancelled read answers with the cancel.
  const dir = tmpDir("msmoli-cancelbal-")
  const writes = []
  const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
  const ac = new AbortController()
  const calls = []
  let aborted = 0
  const real = globalThis.fetch
  globalThis.fetch = (url, init) => {
    const u = new URL(url)
    calls.push(u.origin + u.pathname)
    // the panel closes just after this request goes out
    queueMicrotask(() => ac.abort(new Error("panel closed")))
    // the domestic site refuses the token, which is how the account is found
    // on the international one — and that is the profile whose site a
    // write-back would keep, so an unfixed run has one to write
    if (u.origin === CN_ORIGIN) {
      init?.signal?.addEventListener("abort", () => { aborted += 1 }, { once: true })
      return Promise.resolve(reply({ status: 401, body: { Code: 401, Success: false, Message: "unauthorized" } }))
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        aborted += 1
        reject(init?.signal?.reason ?? new Error("aborted"))
      }
      if (init?.signal?.aborted) onAbort()
      else init?.signal?.addEventListener("abort", onAbort, { once: true })
      // this answer lands only if the request was not aborted — and then the
      // normal card and the write-back follow, which is what the assertions
      // below are checking never happens
      setTimeout(() => resolve(reply({ body: { success: true, data: { available_balance: 5, records: [] } } })), 25)
    })
  }
  try {
    const u = await p.auth.usage(async () => ({ type: "api", key: "ms-cancelbal-0000-0005" }), { id: "msmoli" }, { signal: ac.signal })
    assert.equal(calls.length, 1, `a request went out after the cancel: ${JSON.stringify(calls)}`)
    assert.equal(aborted, 1, `the request itself was not aborted: ${aborted} abort(s), ${JSON.stringify(calls)}`)
    assert.equal(writes.length, 0, `the account fields were written back after the cancel: ${JSON.stringify(writes)}`)
    assert.match(u.error ?? "", /取消/, `the card should say the read was cancelled: ${JSON.stringify(u)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a usage read cancelled while a later page is in flight aborts that page", async () => {
  // The walk's pre-page check covers a cancel that landed between pages; one
  // that lands during a page's own request left that request running to its
  // deadline, and the failure it produced was swallowed as "the walk stopped
  // early" — a card that blamed the ledger for a read the host had cancelled.
  const ac = new AbortController()
  const calls = []
  let page2Aborted = false
  const row = (i) => ({ id: `g-${i}`, gmt_created: today, type: "EARN", rule_key: "daily_active", title: "注册并登录", total_amount: 1, count: 1 })
  const page1 = Array.from({ length: 50 }, (_, i) => row(i))
  const real = globalThis.fetch
  globalThis.fetch = (url, init) => {
    const p = new URL(url)
    calls.push(p.pathname + p.search)
    if (p.pathname.endsWith("/balance")) return Promise.resolve(reply({ body: { success: true, data: { available_balance: 5 } } }))
    if (p.searchParams.get("page") === "1") return Promise.resolve(reply({ body: { success: true, data: { records: page1, total: 120 } } }))
    // page 2 is in flight when the panel closes
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        page2Aborted = true
        reject(init?.signal?.reason ?? new Error("aborted"))
      }
      if (init?.signal?.aborted) onAbort()
      else init?.signal?.addEventListener("abort", onAbort, { once: true })
      queueMicrotask(() => ac.abort(new Error("panel closed")))
      setTimeout(() => resolve(reply({ body: { success: true, data: { records: [row(99)], total: 120 } } })), 25)
    })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-cancelpage-0000-0006" }), { id: "msmoli" }, { signal: ac.signal })
    assert.ok(page2Aborted, `the page request was not aborted: ${JSON.stringify(calls)}`)
    assert.equal(calls.filter((c) => c.includes("page=3")).length, 0, `a page was read after the cancel: ${JSON.stringify(calls)}`)
    assert.match(u.windows[0].display, /取消/, `the card should say the read was cancelled: ${JSON.stringify(u.windows[0])}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a cancel during the other site's probe is said, not the first site's failure", async () => {
  // siteRead remembers the first site's failure as `said` and moves on; a
  // cancel that takes the other site's request then fell into the same catch,
  // was kept as `down`, and the loop's end returned the first site's answer —
  // the card read "余额查询失败：合成故障" for a poll the host had already
  // cancelled, and the cancel was never said. A cancel belongs to the caller,
  // whatever an earlier site answered.
  const ac = new AbortController()
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = (url, init) => {
    const u = new URL(url)
    calls.push(u.origin)
    if (u.origin === CN_ORIGIN) return Promise.resolve(reply({ status:503, body: { success: false, message: "合成故障" } }))
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(init?.signal?.reason ?? new Error("aborted"))
      if (init?.signal?.aborted) onAbort()
      else init?.signal?.addEventListener("abort", onAbort, { once: true })
      queueMicrotask(() => ac.abort(new Error("panel closed")))
      setTimeout(() => resolve(reply({ body: { success: true, data: { available_balance:5 } } })),25)
    })
  }
  try {
    const u = await auth.usage(async () => ({ type: "api", key: "ms-cancelprobe-0000-0007" }), { id: "msmoli" }, { signal: ac.signal })
    assert.deepEqual(calls.slice().sort(), [CN_ORIGIN, INTL_ORIGIN].sort(), JSON.stringify(calls))
    assert.match(u.error ?? "", /取消/, `the cancel was swallowed by the first site's failure: ${JSON.stringify(u)}`)
    assert.doesNotMatch(u.error ?? "", /合成故障/, `the first site's failure stood in for the cancel: ${JSON.stringify(u)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("only a cancel this request itself took is marked as one", async () => {
  // json's catch used to ask whether the signal was aborted by the time it
  // ran, so a body that failed a tick before the panel closed was reported as
  // "用量查询已取消", hiding what the read had said. The mark says which error
  // is this hook's own cancel; any other failure keeps its message and stays
  // unmarked for the layer above to report as itself.
  const ac = new AbortController()
  const reader = {
    getReader() {
      return {
        read() {
          return Promise.reject(new Error("body reset"))
        },
        cancel() {},
        releaseLock() {},
      }
    },
  }
  const real = globalThis.fetch
  globalThis.fetch = (url, init) => {
    if (String(url).includes("/broken")) return Promise.resolve({ status:200, headers: { get: () => null }, body: reader, text: async () => "" })
    // a request still running when the panel closes: this one the hook aborts
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(init?.signal?.reason ?? new Error("aborted"))
      if (init?.signal?.aborted) onAbort()
      else init?.signal?.addEventListener("abort", onAbort, { once: true })
      setTimeout(() => ac.abort(new Error("panel closed")))
    })
  }
  try {
    const broken = await testables.json("https://modelscope.cn", "ms-mark-0000-0009", "/broken", Date.now() +5000).then(() => null, (e) => e)
    assert.equal(broken?.message, "body reset", `a read error must keep its own words: ${broken?.message}`)
    assert.equal(broken?.cancelled, undefined, "a read error is not a cancel")
    const stopped = await testables.json("https://modelscope.cn", "ms-mark-0000-0010", "/stopping", Date.now() +5000, { signal: ac.signal }).then(() => null, (e) => e)
    assert.equal(stopped?.cancelled, true, `the hook's own cancel must be marked: ${stopped?.message}`)
    assert.match(stopped?.message ?? "", /取消/)
  } finally {
    globalThis.fetch = real
  }
})

test("a usage read cancelled while the account write re-reads the sign-in writes nothing", async () => {
  // The guard before rememberAccountFields cannot cover a cancel that lands
  // inside it: the write re-reads the sign-in through getAuth twice before
  // calling auth.set (both store round-trips can block on the host's lock),
  // and an answer already thrown away has no reason to take that lock. The
  // write has to check the signal after its last read, just before the set.
  const dir = tmpDir("msmoli-cancelwrite-")
  const writes = []
  const token = "ms-cancelwrite-00000-0000-0000-00001"
  const signin = { type: "api", key: token, site: "" }
  const ac = new AbortController()
  let reads = 0
  const p = await MsmoliPlugin({
    directory: dir,
    client: { auth: { set: async (o) => writes.push(o) } },
  })
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    const path = u.pathname
    // the domestic site refuses the token, so the account is found on the
    // international one — the profile whose site the write-back keeps (a
    // domestic profile writes nothing, and the test would prove nothing)
    if (u.origin === CN_ORIGIN) return Promise.resolve(reply({ status: 401, body: { Code: 401, Success: false, Message: "unauthorized" } }))
    if (path.endsWith("/balance")) return Promise.resolve(reply({ body: { success: true, data: { available_balance: 5 } } }))
    return Promise.resolve(reply({ body: { success: true, data: { records: [], total: 0 } } }))
  }
  // getAuth is also the hook's first read; every call after it belongs to
  // the write-back. Cancel on the first of those — the guard at the call
  // site has already passed by then.
  const getAuth = async () => {
    reads += 1
    if (reads >= 2) ac.abort(new Error("panel closed"))
    return { ...signin }
  }
  try {
    const u = await p.auth.usage(getAuth, { id: "msmoli" }, { signal: ac.signal })
    assert.equal(reads >= 2, true, `the write did not re-read the sign-in: ${reads} read(s)`)
    assert.equal(writes.length, 0, `the account fields were written back after the cancel: ${JSON.stringify(writes)}`)
    assert.ok(u.balance || u.error, `the hook must still answer: ${JSON.stringify(u)}`)
  } finally {
    globalThis.fetch = real
  }
})

// ── The last review's live probes (2026-11-19) ────────────────────────────
// Each shape below was measured on e103944 leaking eight or more characters
// of the key's own body: on the card, in a log line, or on the terminal.
// The oracle is the one the rest of the file uses — the output folded to its
// letters and digits, asked for a run of eight that sits in the key's own
// (each segment between two masks is asked on its own: the four characters a
// mask keeps at either end are not contiguous key material, and folding the
// ellipsis away made a mask's own ends read as the key's first eight).
// This is sync.test.mjs's leakOfKey, line for line — the two suites must
// agree on what counts as a leak, or a fix in one file can be a red test in
// the other.
const leakOfKey = (out, key) => {
  const k = String(key).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  for (const seg of String(out).split("\u2026")) {
    const o = seg.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
    for (let i = 0; i + 8 <= k.length; i += 1) if (o.includes(k.slice(i, i + 8))) return k.slice(i, i + 8)
  }
  return ""
}
// the oracle must recognise a leak, or every "no material left" assertion
// over it is vacuous: a helper stubbed to return "" made the whole masking
// suite green on a tree that leaks (reviewer E, round 6)
assert.equal(leakOfKey("see AKIAIOSFODNN7EXAMPLE here", "AKIAIOSFODNN7EXAMPLE"), "akiaiosf", "the leak oracle stopped recognising leaks")
assert.equal(leakOfKey("see AKIA…MPLE here", "AKIAIOSFODNN7EXAMPLE"), "", "the leak oracle counts a mask's own ends as a leak")

test("an AWS key id cut by spaces keeps its front on the card, whatever the word in front of it", () => {
  // maskCaps re-started its join at the shortest form that read as a key
  // ("AKIAIOSFODNN7EXA") and then counted the pieces joined AFTER that moment
  // as ones standing in front of the key: the front came off with them, and
  // "AKIA IOSF…MPLE" put eight characters of the id on the card and in the
  // host's log line. A head that is key material on its own — a vendor front,
  // or a capital beside a digit — is where the key begins.
  // The head is read out of its word, too: "key=AKIA …", "\"AKIA …" and
  // "/path/AKIA …" are one word to this reading, and the front inside it went
  // out on the card in every one of them (measured, 33 of 39 prefixes;
  // "xAKIA …" stayed a word's own letters, and a letter or a digit glued to
  // the front in front of it still joins as before).
  const key = "AKIAIOSFODNN7EXAMPLE"
  for (const v of [
    "AKIA IOSF ODNN 7EXA MPLE",
    "key=AKIA IOSF ODNN 7EXA MPLE",
    '{"key":"AKIA IOSF ODNN 7EXA MPLE"}',
    "AWS_KEY=AKIA IOSF ODNN 7EXA MPLE",
    "/path/AKIA IOSF ODNN 7EXA MPLE",
    // a word's leading mark is not a frame either: the front behind it is
    // where the key starts ("_AKIA IOSF…MPLE" printed eight body characters)
    "-AKIA IOSFODNN 7EXA MPLE",
    ".ASIA IOSF ODNN 7EXA MPLE",
    "_AKIA IOSF ODNN 7EXA MPLE",
    "-AKIA IOSF ODNN 7EXA MPLE",
  ]) {
    for (const [tag, out] of [
      ["card", testables.maskAll(v, true)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    }
  }
  assert.equal(testables.maskAll("AKIA IOSF ODNN 7EXA MPLE", true), "AKIA…MPLE")
  // the word in front of the key is still the text's
  assert.equal(testables.maskAll("key=AKIA IOSF ODNN 7EXA MPLE", true), "key=AKIA…MPLE")
})

test("an AWS secret cut by a space behind a frame is masked on the card", () => {
  // maskSpaced read a framed word's head from its last letters and digits
  // ("wJalrXUtnFEMI" of "token=wJalrXUtnFEMI/K7MDENG/bPxRfi"), and the join
  // across the space then began at that half only: the card and the host's
  // log line printed "token=wJalrXUtnFEMI/K7MDENG/bPxR…EKEY", eight
  // contiguous body characters beside the mask. A framed word that is key
  // material on its own is where the key begins, its own separators included.
  // (the cut at 26 splits off "fiCYEXAMPLEKEY", thirteen characters of
  // letters with one capital: the space-reading's prose rule ends the run
  // there on e103944 as well, and it is recorded as a known boundary rather
  // than widened here — a piece of that shape is a word to every reading.)
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  for (const pre of ["token=", "(token=", "key="]) {
    const v = `${pre}${key.slice(0, 20)} ${key.slice(20)}`
    for (const [tag, out] of [
      ["card", testables.cardText(v, "")],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    }
  }
  // a path and a variable that holds one keep their shape
  for (const prose of ["dir=/Users/mison/Documents/Project", "cfg=/etc/nginx/nginx.conf", "url=https://example.com/Api/V1/Users"])
    assert.equal(testables.cardText(prose, ""), prose, `a path was masked: ${testables.cardText(prose, "")}`)
})

test("a value whose toString throws is answered as empty text, not a rejection", () => {
  // every door is asked with whatever a host or an error object hands it; a
  // hostile toString on that value threw out of cardValue, and the door
  // rejected where it promises an answer
  const evil = { toString() { throw new Error("boom") } }
  for (const [tag, fn] of [
    ["cardText", () => testables.cardText(evil, "")],
    ["nameText", () => testables.nameText(evil, "")],
    ["hostText", () => testables.hostText(evil)],
  ]) {
    assert.equal(fn(), "", `${tag} did not answer text`)
  }
})

test("a 16-character hex digest cut once by a space or a colon is masked", () => {
  // privacy.md: a key cut once with single spaces is read across them; the 20
  // character floor on a cut stopped at two 8-character halves, and the
  // digest printed whole on every card door while the terminal masked it.
  const key = "9f8e7d6c5b4a3928"
  // (the ASCII colon is key alphabet, not a cell's mark — a "key: value"
  // frame's colon must not join a name into the value; the full-width colon a
  // Chinese IME writes is the display's mark)
  for (const v of ["9f8e7d6c 5b4a3928", "9f8e7d6c：5b4a3928"]) {
    for (const [tag, out] of [
      ["card", testables.cardText(v, "")],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    }
  }
})

test("a spaced bar with blanks on both sides is a cut, not a table", () => {
  // privacy.md names the spaced bar as a cut's spelling; the pair reading took at
  // most one blank each side, so "AKIAIOSFOD  |  NN7EXAMPLE" and a UUID cut
  // that way printed whole on the card, in hostText and on the terminal.
  const cases = [
    ["AKIAIOSFOD  |  NN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["123e4567-e89b-12d3  |  -a456-426614174000", "123e4567e89b12d3a456426614174000"],
    ["AKIAIOSFOD | NN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
  ]
  for (const [v, key] of cases) {
    for (const [tag, out] of [
      ["card", testables.cardText(v, "")],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    }
  }
  for (const t of ["Qwen3-Max  |  Qwen3-Coder", "Value  |  Notes", "Name  |  Age"])
    assert.equal(testables.cardText(t, ""), t, `a table was masked: ${JSON.stringify(testables.cardText(t, ""))}`)
})

test("a vendor row of cells with opening tags on the first cell is masked as a row", () => {
  // the body was judged after only the first opening tag ("<tr>"): "td>" sat
  // in front of the first cell, the per-cell predicate refused it, and the row
  // fell back to per-run masking — its first cells printed as written.
  const key = "9f8e7d6c5b4a39281706f5e4d3c2b1a0"
  const v = "<tr><td>9f8e7d6c</td><td>5b4a3928</td><td>1706f5e4d3c2b1a0</td></tr>"
  for (const [tag, out] of [
    ["card", testables.cardText(v, "")],
    ["name", testables.nameText(v, "")],
    ["host", testables.hostText(v)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} ${JSON.stringify(out)}`)
  }
  // caption rows keep their shape
  for (const t of ["<td>ModelScope-V2</td><td>Online</td>", "<th>From GitHub</th><td>Qwen3-Coder</td>"])
    assert.equal(testables.cardText(t, ""), t, `a caption row was masked: ${JSON.stringify(testables.cardText(t, ""))}`)
  // a vendor front the span list did not know (Groq's gsk_)
  const gsk = "gsk_AbCd   Ef0123456789GhIjKlMnOpQrSt"
  assert.equal(leakOfKey(testables.cardText(gsk, ""), "gskAbCdEf0123456789GhIjKlMnOpQrSt"), "", "gsk_ key leaked")
})

test("a key cut by its own - or _ is one value, not a sentence's words", () => {
  // The separator-out arm asked for 20 characters and two case flips; a
  // vendor id or a digest written in groups ("AKIAIOSF-ODNN7EXA-MPLE",
  // "9f8e7d6c-5b4a3928-…") is 16+ with no flip, and every door printed it
  // whole. A capitalised name's pieces are words and still stay.
  const cases = [
    ["AKIAIOSF-ODNN7EXA-MPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["AKIAIOSF_ODNN7EXA_MPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["9f8e7d6c-5b4a3928-1706f5e4-d3c2b1a0", "9f8e7d6c5b4a39281706f5e4d3c2b1a0"],
  ]
  for (const [v, key] of cases) {
    for (const [tag, out] of [
      ["card", testables.maskAll(v, true)],
      ["name", testables.nameText(v, "")],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    }
  }
  assert.equal(testables.maskAll("AKIAIOSF-ODNN7EXA-MPLE", true), "AKIA…MPLE")
  // a capitalised name's groups are words and keep their shape
  for (const t of ["Model-Scope-V3", "my-report-file", "Qwen3-Coder-480B-A35B-Instruct", "DeepSeek-V3.2-Exp"])
    assert.equal(testables.cardText(t, ""), t, `a name was masked: ${JSON.stringify(testables.cardText(t, ""))}`)
})

test("a base64 key with padding in the middle, or a case-flipped run cut by a space, is masked", () => {
  // "dGhpc2lzYQ==AbCdEf12" carries its base64 padding mid-run, and
  // "AbCdEfGh IjKlMnOpQrSt" is a key cut once whose halves alternate case
  // without a three-letter word in them: the word-piece guard read the half
  // as a word and stopped the run before its mask.
  const cases = [
    ["dGhpc2lzYQ==AbCdEf12", "dGhpc2lzYQAbCdEf12"],
    ["dGhp,c2lz,YQ==,AbCd,Ef12", "dGhpc2lzYQAbCdEf12"],
    ["AbCdEfGh IjKlMnOpQrSt", "AbCdEfGhIjKlMnOpQrSt"],
    ["AbCdEfGh\tIjKlMnOpQrSt", "AbCdEfGhIjKlMnOpQrSt"],
  ]
  for (const [v, key] of cases) {
    for (const [tag, out] of [
      ["card", testables.maskAll(v, true)],
      ["name", testables.nameText(v, "")],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    }
  }
  // the prose that shares these shapes keeps its shape
  for (const t of ["retry=true", "id=1234567890", "foo+bar+baz+qux", "Rebecca Deborah Bradford", "CHRISTOPHER LEE 2026"])
    assert.equal(testables.cardText(t, ""), t, `prose was masked: ${JSON.stringify(t)} → ${JSON.stringify(testables.cardText(t, ""))}`)
})

test("a random key written one group per comma, bar or full-width comma is one value", () => {
  // LISTY ("a numeral after every word") read the joined groups of a random
  // key as a list, and the mark-cut reading refused it on that alone.
  const key = "tkx5y0cs2vrn4bpsktexha8nq6rpz707"
  for (const v of [
    "tkx5,y0cs,2vrn,4bps,ktex,ha8n,q6rp,z707",
    "tkx5，y0cs，2vrn，4bps，ktex，ha8n，q6rp，z707",
    "tkx5|y0cs|2vrn|4bps|ktex|ha8n|q6rp|z707",
  ]) {
    for (const [tag, out] of [
      ["card", testables.maskAll(v, true)],
      ["name", testables.nameText(v, "")],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    }
  }
  // a real list of numbered items keeps its shape
  for (const t of ["file1file2file3file4file5", "report2024quarterly", "v1.2.3.4.5.6"])
    assert.equal(testables.cardText(t, ""), t, `a list was masked: ${JSON.stringify(t)}`)
})

test("a digest, a UUID or a vendor key cut by marks is masked with no front to lead it", () => {
  // maskSep's own reading asked for an ms- front, and splitKey's walk splits
  // on spaces, middots and slashes: a digest or a UUID written one group per
  // cell ("0123,4567,89ab,…") was one word to the card and one piece to the
  // terminal, and all 32 characters went out on both.
  const cases = [
    ["0123,4567,89ab,cdef,0123,4567,89ab,cdef", "0123456789abcdef0123456789abcdef"],
    ["0123、4567、89ab、cdef、0123、4567、89ab、cdef", "0123456789abcdef0123456789abcdef"],
    ["123e,4567,-e89,b-12,d3-a,456-,4266,1417,4000", "123e4567e89b12d3a456426614174000"],
    ["bonus ghp_、16C7、e42F、292c、6912、E771、0c83、8347、Ae17、8B4a", "ghp_16C7e42F292c6912E7710c838347Ae178B4a"],
  ]
  for (const [v, key] of cases) {
    for (const [tag, out] of [
      ["card", testables.maskAll(v, true)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
    }
  }
  // and the prose these marks carry keeps its shape: a sentence's colon has
  // long pieces on both sides, and a list of numerals reads as no key
  for (const t of ["Total 300,000 credits; retry in 60s", "2026,11,19,12,30,45", "hello, world", "Authorization: Bearer", "release · notes"]) {
    assert.equal(testables.maskAll(t, true), t, `ordinary text was masked: ${JSON.stringify(testables.maskAll(t, true))}`)
  }
})

test("an ASCII key grouped by full-width colons is masked whole on the card", () => {
  // The cut class maskSep reads had the ASCII comma, the ideographic comma,
  // the full-width stop and the bar — not the full-width colon, which is what
  // a Chinese IME produces for the key on this keyboard. Measured, the whole
  // body went out on the card and in hostText while the terminal masked it.
  const v = "ms-a：aaa1：111-：bbbb：-222：2-cc：cc-3：3334：4445：555"
  const key = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  for (const [tag, out] of [
    ["card", testables.maskAll(v, true)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag}: ${JSON.stringify(out)}`)
  }
  // a frame's own colons stay: the key begins after them
  assert.equal(testables.maskAll("每日签到：ms-0123", true), "每日签到：ms-0123")
})

test("a key that starts in full width and ends in ASCII is masked to its end", () => {
  // maskWide's stretch stopped at the first character that is neither a letter
  // nor a space — the ASCII hyphen of the body's own spelling — and the window
  // ended there: "ｍｓ－ａｌｐｈａ－０１２3-4567-89ab-cdef-0123" came back with
  // "3-4567-89ab-cdef-0123" in the clear on the card and in hostText.
  const v = "ｍｓ－ａｌｐｈａ－０１２3-4567-89ab-cdef-0123"
  const key = "ms-alpha-0123-4567-89ab-cdef-0123"
  for (const [tag, out] of [
    ["card", testables.maskAll(v, true)],
    ["host", testables.hostText(v)],
    ["name", testables.nameText(v, "")],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag}: ${JSON.stringify(out)}`)
  }
})

test("a cut key the shape pass met first is still read whole on the card", () => {
  // cardText ran tokenShaped before maskAll. That shape's regex stops at a
  // mark it does not read, wrote a mask over the first half, and the mask is
  // opaque to every reading after it: "ms-alpha-0123-45、67-89ab-cdef-012、3"
  // kept the other half on the card while maskAll alone masked it whole.
  const v = "no key ms-alpha-0123-45、67-89ab-cdef-012、3 for provider"
  const key = "ms-alpha-0123-4567-89ab-cdef-0123"
  for (const [tag, out] of [
    ["card", testables.cardText(v, "ms-zzzz0000zzzz0000zzzz0000", 400)],
    ["host (no key in hand)", testables.hostText(v)],
    ["other account's token", testables.cardText(v, "ms-qqqq1111qqqq1111qqqq1111", 400)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
  assert.ok(testables.cardText(v, "", 400).endsWith(" for provider"), "the frame went too")
})

test("a key cut every four cells by a middot is not read as two keys", () => {
  // maskWide masks its own window and leaves the rest, and maskSpaced then
  // began again at the first piece that stood on its own: a key cut as
  // "…ＡｂＣｄ １２３４ ＡｂＣｄ 1234AbCd·1234AbCd·1234AbCd·1234" was masked
  // down to the first middot-separated piece and the pieces after it printed
  // as written. Measured on the card, in hostText and in the CLI's arg —
  // 70401d80 ran three sinks against one value.
  const v = "prefix ｍｓ－ＡｂＣｄ １２３４ ＡｂＣｄ １２３４ ＡｂＣｄ 1234AbCd·1234AbCd·1234AbCd·1234 suffix"
  const key = "AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234"
  for (const [tag, out] of [
    ["card", testables.cardText(v, "", 400)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
  // the text around the key keeps its shape
  assert.ok(testables.cardText(v, "", 400).startsWith("prefix "), "the word in front went too")
  assert.ok(testables.cardText(v, "", 400).endsWith(" suffix"), "the word behind went too")
})

test("a key cut by a tab, by four spaces or by a spaced bar is masked on every sink", () => {
  // splitKey's Cc guard returns null on a tab and its GAP takes one to three
  // characters, and maskCut's run walk takes at most two: the same digest
  // written with any of these cuts went out whole on the card, in hostText
  // and in the CLI. A cell that is not a key's own cut is still a cut.
  const key = "0123456789abcdef0123456789abcdef"
  for (const v of [
    "0123\t4567\t89ab\tcdef\t0123\t4567\t89ab\tcdef",
    "0123    4567    89ab    cdef    0123    4567    89ab    cdef",
    "0123 | 4567 | 89ab | cdef | 0123 | 4567 | 89ab | cdef",
  ]) {
    for (const [tag, out] of [
      ["card", testables.maskAll(v, true)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
})

test("a key cut into cells behind a frame is masked with the frame kept", () => {
  // The cell walk began at the line's own frame ("x=ghp_AbCd"), whose head is
  // no cell, and its cells were then all read as inside a key cut into words:
  // every cell of a key cut by four spaces, a bar or a tab printed whole. A
  // group that alternates case inside itself ("EfGh") is key material, and a
  // head the frame opened starts at the front it holds or behind the frame's
  // last punctuation.
  const b = "AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234"
  const l = "LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468"
  const chunk = (s, n) => s.match(new RegExp(`.{1,${n}}`, "g"))
  for (const [front, body] of [
    ["ghp_", b],
    ["AKIA", b],
    ["ms-", b],
    ["", l],
    ["x=ghp_", b],
  ]) {
    for (const [tag, cut] of [
      ["four spaces", chunk(body, 4).join("    ")],
      ["a bar", chunk(body, 4).join(" | ")],
      ["a tab", chunk(body, 4).join("\t")],
      ["eight cells", chunk(body, 8).join("    ")],
    ]) {
      const v = `x=${front}${cut} invalid`
      for (const [sink, out] of [
        ["card", testables.cardText(v, "", 400)],
        ["host", testables.hostText(v)],
        ["arg", arg(v)],
        ["scrub", scrub(v)],
      ]) {
        assert.equal(leakOfKey(out, body), "", `${front || "no front"} ${tag} (${sink}) left key material: ${JSON.stringify(out)}`)
      }
    }
  }
  // a key cut a few characters at a time, the cells one to nine: the cell
  // reading masks the first half and a one-letter cell stops it, and that
  // mask is opaque to the space reading that reads the whole cut — the card
  // printed the key's second half beside the first's mask
  const ragged = (body) => {
    const parts = []
    for (let i = 0; i < body.length; ) {
      const w = 1 + ((i * 7) % 9)
      parts.push(body.slice(i, i + w))
      i += w
    }
    return parts.join(" ")
  }
  for (const [front, body] of [
    ["ms-", b],
    ["ghp_", b],
    ["", l],
  ]) {
    const v = `x=${front}${ragged(body)} invalid`
    // (the host and card readings take this shape whole only behind a front:
    // with no front the space reading takes the key in two spans and leaves
    // their cells between the masks, which is older than this round. The
    // terminal's readings take it either way)
    for (const [sink, out] of [
      ...(front
        ? [
            ["card", testables.cardText(v, "", 400)],
            ["host", testables.hostText(v)],
          ]
        : []),
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${front || "no front"} one to nine characters a cell (${sink}) left key material: ${JSON.stringify(out)}`)
    }
  }
  // the frame stays outside the mask
  const kept = testables.cardText(`x=ghp_${chunk(b, 4).join("    ")} invalid`, "", 400)
  assert.ok(kept.startsWith("x=ghp_"), `the front went into the mask: ${JSON.stringify(kept)}`)
  assert.ok(kept.endsWith(" invalid"), `the tail went into the mask: ${JSON.stringify(kept)}`)
})

test("a key cut into four-character cells is masked whatever the cell's separator", () => {
  // maskCells' stretch began at the first word of the line ("error:"), whose
  // cells are not key material, and the whole run failed on it: the same cells
  // with a tab, four spaces or a bar went out whole, and a front in front of
  // them did not help. The middot and the ideographic comma are a cell's
  // separator too, and maskWide's keyBody test met them and answered no.
  const hex = "5f3a9c1e8b7d2460af13c5e9d820b746c7d35a91"
  const mix = "q7Zk2mXpq7Zk2mXpq7Zk2mXpq7Zk2mXp"
  const full = (s) => [...s].map((c) => (c >= "!" && c <= "~" ? String.fromCodePoint(c.codePointAt(0) + 0xfee0) : c)).join("")
  const chunk = (s, n) => s.match(new RegExp(`.{1,${n}}`, "g"))
  for (const body of [hex, mix]) {
    for (const [tag, cut] of [
      ["four spaces", chunk(body, 4).join("    ")],
      ["a bar", chunk(body, 4).join(" | ")],
      ["a tab", chunk(body, 4).join("\t")],
      ["commas", chunk(body, 4).join(",")],
      ["middots", chunk(body, 4).join("·")],
      ["full width middots", `ｍｓ－${chunk(body, 4).map(full).join("·")}`],
      ["full width commas", `ｍｓ－${chunk(body, 4).map(full).join("、")}`],
    ]) {
      const v = `error: ${cut} for provider`
      for (const [sink, out] of [
        ["card", testables.cardText(v, "", 400)],
        ["host", testables.hostText(v)],
        ["arg", arg(v)],
      ]) {
        assert.equal(leakOfKey(out, body), "", `${tag} (${sink}) left key material: ${JSON.stringify(out)}`)
      }
    }
  }
  // and the sentence around the cells is the text's
  assert.ok(testables.cardText(`error: ${chunk(mix, 4).join("    ")} for provider`, "", 400).startsWith("error: "), "the frame went too")
  assert.ok(testables.cardText(`error: ${chunk(mix, 4).join("    ")} for provider`, "", 400).endsWith(" for provider"), "the tail went too")
})

test("a key cut one character at a time and widened is masked whole on every card door", () => {
  // Codex round 13: the first four cells are one character wide and the rest
  // wider. The cell cut wrote a mask from "rXUt" on, and a mask is opaque to
  // every reading after it, so "w J a l" printed beside the mask on the card,
  // in a name and in a log line. The mixed grid is read before the cell cut.
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiC"
  const v = "token: w J a l rXUt nFEM IK7M DENG bPxR fiC"
  for (const [sink, out] of [
    ["maskAll", testables.maskAll(v, true)],
    ["card", testables.cardText(v)],
    ["host", testables.hostText(v)],
    ["name", testables.nameText(v, "")],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${sink} left key material: ${JSON.stringify(out)}`)
  }
  // the sentence beside the cells is not part of the grid
  assert.ok(testables.cardText(`${v} for provider`).endsWith(" for provider"), "the tail went too")
})

test("a key cut by ASCII colons is masked whole on every card door", () => {
  // Codex round 13: a vendor front and a short tail ("AKIAIOSFOD:NN7EXAMPLE")
  // failed the twelve-character tail floor, and a 32-character digest grouped
  // into colon cells met no grid reader at all. Both printed as written, behind
  // a name too.
  const cases = [
    ["AKIAIOSFOD:NN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["x=AKIAIOSFOD:NN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["5f3a9c1e:8b7d2460:af13c5e9:d820b746", "5f3a9c1e8b7d2460af13c5e9d820b746"],
    ["id=5f3a9c1e:8b7d2460:af13c5e9:d820b746", "5f3a9c1e8b7d2460af13c5e9d820b746"],
  ]
  for (const [v, key] of cases) {
    for (const [sink, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["card", testables.cardText(v)],
      ["host", testables.hostText(v)],
      ["name", testables.nameText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${v} (${sink}) left key material: ${JSON.stringify(out)}`)
    }
  }
  // a clock and an address are not the grid's, and a front in front of a word
  // is not a key's tail
  for (const v of ["built_at=12:34:56", "2001:db8:85a3:8d3:1319:8a2e:370:7348", "sk-anti:fraud"])
    assert.equal(testables.cardText(v), v, `${v} was read as a key`)
})

test("a key written as a grid of equal cells is masked on every sink", () => {
  // Measured on e103944 and still on 144cc09: the cell reading asked each cell
  // for a digit or for the case a group of a key shows, and the run ended at
  // the first cell with neither. An all-capitals AWS id in four-character
  // cells, an ms- body in lower-case groups, a key in two-character cells
  // behind a bar and an AWS secret cut by bullets all went out whole.
  const cases = [
    ["AKIAIOSFODNN7EXAMPLE", "AKIA    IOSF    ODNN    7EXA    MPLE"],
    // the value's name keeps its shape: measured on 3eeab42, "x=AKIA    IOSF
    // …" printed whole on the card while the CLI beside it masked it
    ["AKIAIOSFODNN7EXAMPLE", "x=AKIA    IOSF    ODNN    7EXA    MPLE"],
    ["ms-abcdefghijklmnopqrstuvwxyz0123456789", "MS_TOKEN=ms-abcd efgh ijkl mnop qrst uvwx yz01"],
    ["AKIAIOSFODNN7EXAMPLE", "AKIA | IOSF | ODNN | 7EXA | MPLE"],
    ["ms-abcdefghijklmnopqrstuvwxyz0123456789", "ms-abcd efgh ijkl mnop qrst uvwx yz01 2345 6789"],
    ["AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234", "Ab | Cd | 12 | 34 | Ab | Cd | 12 | 34 | Ab | Cd | 12 | 34 | Ab | Cd | 12 | 34 | Ab | Cd | 12 | 34"],
    ["wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".match(/.{1,4}/g).join("•")],
  ]
  for (const [key, v] of cases) {
    for (const [tag, out] of [
      ["card", testables.maskAll(v, true)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
  // a sentence's words have no one width, and are not a grid
  for (const v of ["the quick brown fox jumped over the lazy dog", "Qwen3-Max · Qwen3-Coder", "sk-preset-20261031 is a provider id"]) {
    assert.equal(testables.maskAll(v, true), v, `ordinary text was masked: ${JSON.stringify(v)} -> ${JSON.stringify(testables.maskAll(v, true))}`)
  }
})

test("a product name with its build number is not a key", () => {
  // Measured on 144cc09: "ModelScope20261031" came out "Mode…1031" on the card
  // and in the CLI, and "SomeFolderName2024/report" lost its middle. A name's
  // words are capitalised and its tail is a number; a key's case alternates
  // inside a few characters.
  for (const v of ["ModelScope20261031", "path/SomeFolderName2024/report"]) {
    assert.equal(testables.maskAll(v, true), v, `the card masked a name: ${JSON.stringify(v)} -> ${JSON.stringify(testables.maskAll(v, true))}`)
  }
})

test("a build number with a short letter lead is not a key on the card", () => {
  // The CLI's randomish has kept "v202610310001" since the serial
  // exception (sync.test pins it); the card's copy never got the line,
  // so the same build number came out "v202…0001" on every card sink.
  for (const v of ["v202611210001", "r202610310001", "ab1234567890123"]) {
    assert.equal(testables.maskAll(v, true), v, `the card masked a build number: ${JSON.stringify(v)}`)
    assert.equal(testables.cardText(v, "", 600), v, `cardText: ${JSON.stringify(v)}`)
    assert.equal(testables.hostText(v), v, `hostText: ${JSON.stringify(v)}`)
    assert.equal(arg(v), v, `arg: ${JSON.stringify(v)}`)
  }
  // a key's letters do not stop after the lead: three letters then a
  // digit, then letters again, is still masked
  assert.notEqual(testables.maskAll("ab12cd34ef56gh78", true), "ab12cd34ef56gh78")
})

test("the card: a grid is not skipped for the marks and prose around it", () => {
  // Measured on 35f9053: the continuation after a grid was judged by "has a
  // letter or digit", so a mark (" --") stopped the reading and the grid went
  // out whole on all four sinks; a full-width sentence in front silenced the
  // CLI's grid reading for the whole value; and a second value behind its own
  // name ("y=…") ended the grid as if it were the same cut.
  const g = ["Ab", "Cd", "12", "34", "Ef", "Gh", "56", "78", "Ij", "Kl"].join(" | ")
  const key = "AbCd1234EfGh5678IjKl"
  const cases = [
    g + " --",
    "警告: " + g,
    "Ab | Cd | 12 | 34 | Ef\nGh | 56 | 78 | Ij | Kl",
    `x=${g} y=${g}`,
  ]
  for (const v of cases.slice(0, 2).concat(cases.slice(3))) {
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 400)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
  for (const [tag, out] of [
    ["card", testables.cardText(cases[2], "", 400)],
    ["host", testables.hostText(cases[2])],
    ["arg", arg(cases[2])],
    ["scrub", scrub(`child: ${cases[2]}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material across a line break: ${JSON.stringify(cases[2])} -> ${JSON.stringify(out)}`)
  }
})

test("a grid whose tail is a key's own groups keeps every one of them", () => {
  // Measured on 35f9053: a trailing lower-case group ("wxyz") was dropped as
  // prose, and the eight characters beside the mask printed. A group of the
  // grid's own width with no vowel is a cell; a word with a vowel is not.
  const v = "AbCd | 1234 | AbCd | 1234 | AbCd | 1234 | AbCd | 1234 | wxzq | rstv"
  const key = "AbCd1234AbCd1234AbCd1234AbCd1234wxzqrstv"
  for (const [tag, out] of [
    ["card", testables.cardText(v, "", 400)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

test("a value behind a key-shaped name is not a name", () => {
  // Measured on 35f9053: "AKIA=11 | 22 | …" was read as a name and its value,
  // and the plain characters of the key went from four to eight. A name has a
  // lower-case letter or an underscore in it; an all-capitals run is the key's
  // own front.
  const v = "AKIA=11 | 22 | 33 | 44 | 55 | 66 | 77 | 88 | 99 | AA | BB | CC | DD"
  const key = "112233445566778899AABBCCDD"
  for (const [tag, out] of [
    ["card", testables.cardText(v, "", 400)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

test("a command's own words are not a grid of a key", () => {
  // Measured on 35f9053: "sk-preset linux macos amd64" was masked as a key on
  // every sink — a front-led first cell exempt from the width and a lower-case
  // body the CLI's msKey accepted. The front carries a body, not a word.
  const v = "sk-preset linux macos amd64"
  for (const [tag, out] of [
    ["card", testables.cardText(v, "", 400)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(out.includes(v), true, `${tag} masked a command's words: ${JSON.stringify(out)}`)
  }
})

test("a grid is not lost behind a word of its own", () => {
  // Measured on 35f9053: a long front-led word in front of a 24-cell grid read
  // the word as the first cell and then stepped over the grid's own start.
  const g24 = ["ab", "cd", "12", "34", "ef", "gh", "56", "78", "ij", "kl", "90", "12", "mn", "op", "34", "56", "qr", "st", "78", "90", "Ab", "Cd", "56", "78"].join(" | ")
  const v = "AKIAREPORT " + g24
  const key = "abcd1234efgh5678ijkl9012mnop3456qrst7890AbCd5678"
  for (const [tag, out] of [
    ["card", testables.cardText(v, "", 400)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})




test("a megabyte of text is masked in roughly linear time", { timeout: 60_000 }, () => {
  // maskStructured, maskSep, maskCells, maskWide and maskKeys carry no size
  // guard of their own (maskSpaced, maskCut and maskCaps do): a response body
  // inside MAX_BODY (256 KiB) all runs the chain, and cardText masks the whole
  // text before cutting it to the card's width. The readings are linear in
  // the text, so the cost has to stay proportional -- a quadratic one would
  // pass a single fixed input and fail here.
  const rows = (n) => "token=ghp_AbCd1234EfGh5678IjKl9012MnOp3456\n".repeat(Math.ceil(n / 46)).slice(0, n)
  const t0 = performance.now()
  testables.cardText(rows(1024 * 1024), "")
  const ms = performance.now() - t0
  assert.ok(ms < 20_000, `1 MB of key rows took ${ms.toFixed(0)} ms`)
  // mixed full width, the shape a proxied Chinese error page has
  const wide = (n) => "ＡｂＣｄ１２３４ＥｆＧｈ５６７８ＩｊＫｌ９０１２ｍｎｏｐ３４５６ ".repeat(1 + Math.floor(n / 48)).slice(0, n)
  const t1 = performance.now()
  testables.maskAll(wide(256 * 1024), true)
  const ms2 = performance.now() - t1
  assert.ok(ms2 < 20_000, `256 KB of full-width text took ${ms2.toFixed(0)} ms`)
})

test("a long chain of mask shapes does not overflow the mask's own walk", () => {
  // maskKeys recursed once per mask shape it split a word at, so a word
  // carrying a chain of them ("ms-a…bms-a…bms-…", two thousand links) put one
  // stack frame per link: RangeError came out of every hook's own catch, and
  // checkin/usage rejected instead of answering — the one thing the host's
  // contract says cannot happen. The message can come from the server or from
  // the host's own store error, so it is not the plugin's text to trust.
  const nasty = "ms-" + "a…bms-".repeat(2000) + "c"
  for (const [tag, out] of [
    ["maskAll", testables.maskAll(nasty, true)],
    ["cardText", testables.cardText(nasty, "")],
    ["nameText", testables.nameText(nasty, "")],
    ["hostText", testables.hostText(nasty, "")],
  ]) {
    assert.equal(typeof out, "string", `${tag} did not answer a string`)
  }
  // the readings the split exists for still split the same way
  for (const [v, want] of [
    ["abcd…efg=ghp_16C7AbCd1234EfGh5678IjKl9012", "abcd…efg=ghp_…9012"],
    ["ghp_…!abcd…efg", "ghp_…!abcd…efg"],
    ["not foundNickName=[sk-a…g4/M]not found", "not foundNickName=[sk-a…g4/M]not found"],
  ]) {
    assert.equal(testables.maskAll(v, true), want, `the split changed: ${JSON.stringify(v)} → ${JSON.stringify(testables.maskAll(v, true))}`)
  }
})

test("a hook answers instead of rejecting when the message itself cannot be masked", async () => {
  // The card's mask runs inside checkin's and usage's catch, on the host's own
  // message. A throw there is not caught by anything: the hook rejects, and
  // magpie has one fewer provider answering that round.
  const nasty = "ms-" + "a…bms-".repeat(2000) + "c"
  const { default: MsmoliPlugin } = await import("../index.mjs")
  const plugin = await MsmoliPlugin({ directory: "", client: { auth: { set: async () => {} } } })
  const failing = async () => {
    throw new Error(nasty)
  }
  const usage = await plugin.auth.usage(failing)
  assert.ok(usage && typeof usage === "object", `usage rejected or answered nothing: ${JSON.stringify(usage)}`)
  const checkin = await plugin.auth.checkin(failing)
  assert.ok(checkin && typeof checkin === "object", `checkin rejected or answered nothing: ${JSON.stringify(checkin)}`)
  assert.ok(["failed", "done", "claimed"].includes(checkin.outcome), `checkin answered ${JSON.stringify(checkin.outcome)}`)
})

test("a character outside the BMP in front of a cut key does not shift the mask", () => {
  // maskSep/maskCells/maskWide (card) and markCut/cellCut (CLI) walk code
  // points -- an emoji is one step -- and wrote their output with s.slice(),
  // which counts UTF-16 units. With a surrogate pair in front of the key the
  // two disagreed: the mask ate the space beside it, repeated the key's last
  // character, and left an orphaned half ("🙂🙂 0123,4567,…" came out
  // "\ud83d0123…456767"). Every exit reads the same cut, so every exit was
  // wrong the same way.
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/
  for (const v of [
    "🙂🙂 0123,4567,89ab,cdef,0123,4567",
    "🙂 0123,4567,89ab,cdef,0123,4567",
    "🙂🙂 token=5f3a 9c1e 8b7d 2460 af13 c5e9 d820 b746 c7d3 5a91",
    "🙂🙂 ghp_AbCd1234EfGh5678IjKl9012MnOp3456",
    "🙂🙂 ｍｓ－５ｆ３ａ·９ｃ１ｅ·ａｂｃｄ·１２３４·５６７８",
  ]) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["nameText", testables.nameText(v, "")],
      ["hostText", testables.hostText(v, "")],
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.ok(!lone.test(out), `${tag} left an orphaned half: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // the same key masks the same way with and without the emoji in front
  const plain = "x 0123,4567,89ab,cdef,0123,4567"
  const emoji = "🙂🙂 0123,4567,89ab,cdef,0123,4567"
  for (const [tag, a, b] of [
    ["cardText", testables.cardText(plain, ""), testables.cardText(emoji, "")],
    ["arg", arg(plain), arg(emoji)],
  ]) {
    assert.equal(b, "🙂🙂 " + a.slice(2), `${tag} masked the cut differently behind an emoji: ${JSON.stringify(b)}`)
  }
})

test("a character outside the BMP does not shift the grid's own coordinates", () => {
  // Measured on 35f9053 and before: the cell walk counted code points and the
  // mask was written back by UTF-16 offset, so a surrogate pair in front of a
  // grid ate the "=" beside it and left an orphaned half. Measured: "x=𠀀; y=…"
  // came out "x=𠀀; yAKIA…DDDDD".
  const v = "x=" + String.fromCodePoint(0x20000) + "; y=AKIA    AAAA    BBBB    1CCC    DDDD"
  const key = "AKIAAAABBBB1CCCDDDD"
  for (const [tag, out] of [
    ["card", testables.cardText(v, "", 400)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
    assert.ok(out.includes("y="), `${tag} lost the name's "=": ${JSON.stringify(out)}`)
  }
})

test("the card and the host mask a grid before their shape pass", () => {
  // Measured on 35f9053: tokenShaped took the grid's first cell and wrote a
  // mask over it, and the mask was opaque to the cell reading — 24 characters
  // of the key stayed beside it on the card and in the host's text.
  const v = "x=ms-aaaa1111bbbb    qrst    uvwx    yz01    2345    6789"
  const key = "ms-aaaa1111bbbbqrstuvwxyz0123456789"
  for (const [tag, out] of [
    ["card", testables.cardText(v, "", 400)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

test("the card: a grid is masked behind the words of the sentence before it", () => {
  // Measured on c0153ee: the backward question ("is the run before this a
  // cut of the same key?") was answered across a space, so a word with a
  // digit ("VERSION2"), an all-capitals word ("WARNING") or a timestamp
  // ("2026-11-20 token") in front made the grid unread — all four sinks
  // printed it whole. Only a mark joins two runs into one cut.
  const g = ["Ab", "Cd", "12", "34", "Ef", "Gh", "56", "78", "Ij", "Kl"].join(" | ")
  const key = "AbCd1234EfGh5678IjKl"
  for (const v of ["VERSION2 " + g, "WARNING " + g, "2026-11-20 token " + g, "error token " + g]) {
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 400)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
})

test("the card: a grid longer than the old 24-cell bound is masked whole", () => {
  // Measured on 681f7a9: 26 groups (208 characters) were cut into two masks
  // and the eight characters between them printed. The bound is the reader's
  // own (64 cells / 256 characters), and the walk stops one character past
  // each cap, so raising it does not reintroduce the hyphen-page scan.
  const groups = Array.from({ length: 26 }, (_, i) => "AbCd" + String(1000 + i))
  const v = groups.join("    ")
  const key = groups.join("")
  for (const [tag, out] of [
    ["card", testables.cardText(v, "", 800)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

test("a three-cell grid and a short last group are masked whole", () => {
  // Measured on 35122f9: a grid of three cells was too short to read, and a
  // key whose last group is shorter than the rest ("… MnOp3456 | QrSt") was
  // split into two masks with eight characters between them.
  const cases = [
    ["LmNo2468 | LmNo2468 | LmNo2468", "LmNo2468LmNo2468LmNo2468"],
    ["AbCd1234 | EfGh5678 | IjKl9012 | MnOp3456 | QrSt", "AbCd1234EfGh5678IjKl9012MnOp3456QrSt"],
    ["2026-11-21 token AbCd1234 | EfGh5678 | IjKl9012 | MnOp3456 | QrSt", "AbCd1234EfGh5678IjKl9012MnOp3456QrSt"],
  ]
  for (const [v, key] of cases) {
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 600)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
})

test("a key cut into wide comma-separated cells is masked whole on the card", () => {
  // The card's grid reader starts only at a cell of four characters, and the
  // chain reader asks each cell to be key material on its own: a five- or
  // eight-character group of a digest with no digit is neither, and the run
  // printed whole. A uniform display cut is one key question.
  const cases = [
    ["wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY", 5, ", "],
    ["5f3a9c1e8b7d2460af13c5e9d820b746", 8, ", "],
    ["badcaf123deadbeef456789abcdef", 5, ", "],
    ["wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY", 10, " | "],
  ]
  for (const [key, n, sep] of cases) {
    const v = "token: " + key.match(new RegExp(`.{1,${n}}`, "g")).join(sep)
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 600)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material (n=${n}, sep=${JSON.stringify(sep)}): ${JSON.stringify(out)}`)
    }
  }
  for (const v of ["Node18, Node20, Node22", "Qwen3-Max, Qwen3-Coder", "version 1.2.3, 4.5.6, 7.8.9"]) {
    assert.equal(testables.maskAll(v), v, `prose was read as a grid: ${JSON.stringify(v)} → ${JSON.stringify(testables.maskAll(v))}`)
  }
})

test("a key cut into very short cells, a column, or a short hex tail is masked whole on the card", () => {
  // The card's chain readers ask each cell the same per-cell question, so a cut
  // at one or two characters prints its cells beside the mask ("ms-a, aaa1,
  // 111-, …" kept eight characters), a column prints whole, and a hex-letter
  // tail behind a twelve-character group is left out. The dense join reads the
  // characters themselves.
  const cases = [
    ["ms-aaaa1111-bbbb-2222-cccc-333344445555", 2, ", "],
    ["wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY", 1, "\n"],
    ["badcaf123deadbeef456789abcdef", 12, ", "],
  ]
  for (const [key, n, sep] of cases) {
    const v = "token: " + key.match(new RegExp(`.{1,${n}}`, "g")).join(sep)
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 1200)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material (n=${n}): ${JSON.stringify(out)}`)
    }
  }
  for (const v of ["Node18, Node20, Node22, Node24", "HTTP 500 Internal Server Error", "the log said hello, world, again", "/var/tmp/config.d/notes", "Server A, Server B, Server C"]) {
    assert.equal(testables.maskAll(v), v, `prose was read as a cut: ${JSON.stringify(v)} → ${JSON.stringify(testables.maskAll(v))}`)
  }
})

test("a labelled digest or a single-character cut of a hyphenated key is masked whole on the card", () => {
  // Same two shapes on the card's doors. The label keeps its text and the
  // value keeps its four ends; a key cut one character at a time with its own
  // hyphens as cells is joined before any cell reading writes a mask.
  const hex = "5f3a9c1e8b7d2460af13c5e9d820b746c7d35a91"
  const digest = "password: " + hex.match(/.{1,8}/g).join(": ")
  const ms = "ms-foreign-0123456789abcdef0123456789abcdef"
  const wide = "token: " + ms.match(/.{1,10}/g).join(" ")
  const chars = "token: " + ms.match(/.{1,1}/g).join(", ")
  for (const [tag, fn] of [
    ["maskAll", (v) => testables.maskAll(v, true)],
    ["card", (v) => testables.cardText(v, "", 600)],
    ["host", (v) => testables.hostText(v)],
  ]) {
    assert.equal(fn(digest), "password: 5f3a…5a91", `${tag} mangled the labelled digest: ${JSON.stringify(fn(digest))}`)
    assert.equal(fn(wide), "token: ms-f…cdef", `${tag} mangled the wide cut: ${JSON.stringify(fn(wide))}`)
    assert.equal(fn(chars), "token: ms-f…cdef", `${tag} mangled the character cut: ${JSON.stringify(fn(chars))}`)
  }
  assert.equal(arg(digest), "password: 5f3a…5a91")
  for (const v of ["password: correct horse battery staple", "credential: hunter2 is not a key", "Note: this is a sentence with 2026 in it"]) {
    assert.equal(testables.maskAll(v, true), v, `prose was masked: ${JSON.stringify(v)} → ${JSON.stringify(testables.maskAll(v, true))}`)
    assert.equal(arg(v), v, `prose was masked in arg: ${JSON.stringify(v)} → ${JSON.stringify(arg(v))}`)
  }
})

test("a key cut into colon groups with a slash or base64 padding is masked whole", () => {
  // A uniform run of ten-character cells is left to the grid readers, which
  // read letters and digits but not the slash or the padding a key carries:
  // the AWS secret's "EMI/K7MDEN" and the base64 "AbCd1234+/" printed whole.
  const cases = [
    ["wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", 10, ": "],
    ["AbCd1234+/EfGh5678+/IjKl9012==", 10, ": "],
    ["AKIAIOSFODNN7EXAMPLE", 10, ": "],
  ]
  for (const [key, n, sep] of [
    ["ghp_AbCd1234EfGh5678IjKl9012MnOp3456QrSt", 12, ", "],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", 12, ", "],
  ]) {
    const v = "?token=" + key.match(new RegExp(`.{1,${n}}`, "g")).join(sep)
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 1200)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) assert.equal(leakOfKey(out, key), "", `${tag} left a URL query key (n=${n}): ${JSON.stringify(out)}`)
  }
  for (const [key, n, sep] of cases) {
    const v = key.match(new RegExp(`.{1,${n}}`, "g")).join(sep)
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 1200)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material (n=${n}): ${JSON.stringify(out)}`)
    }
  }
})

test("a key cut through a word or by its own hyphens is masked whole", () => {
  // The dense join asked every cell the per-cell question, so a fragment with
  // a vowel ("reign", "ant", "-ap") or a run of lone hyphens refused the run;
  // the card and the terminal printed the pieces beside the mask.
  const cases = [
    ["ms-foreign-0123456789abcdef0123456789abcdef", 1, " - "],
    ["sk-ant-api03-AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234", 3, ", "],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", 3, ", "],
    ["glpat-AbCd1234EfGh5678IjK", 5, ", "],
    ["glpat-AbCd1234EfGh5678IjK", 5, " | "],
    ["glpat-AbCd1234EfGh5678IjK", 6, ", "],
    ["sk_live_AbCd1234EfGh5678IjKl901", 6, ", "],
  ]
  for (const [key, n, sep] of cases) {
    const v = key.match(new RegExp(`.{1,${n}}`, "g")).join(sep)
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 1200)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material (n=${n}): ${JSON.stringify(out)}`)
    }
  }
})

test("a short caption, table, or command is not read as a key cut", () => {
  const prose = [
    "sk-preset linux macos amd64",
    "Please retry in 30 seconds after build42",
    "CPU | 1 | Memory | 2048 | Disk | 2 | Status | OK",
    "Qwen3-Max · Qwen3-Coder · DeepSeek-R1",
  ]
  for (const v of prose) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["card", testables.cardText(v, "", 600)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) assert.equal(out, tag === "scrub" ? `child: ${v}` : v, `${tag} masked prose: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
  }
  // a three-letter capitalised word after a front is prose, not a cell
  const tail = "sk-2026103123456789 AB12 Foo Bar 7 is a"
  for (const [tag, out] of [
    ["maskAll", testables.maskAll(tail, true)],
    ["card", testables.cardText(tail, "", 600)],
    ["host", testables.hostText(tail)],
    ["name", testables.nameText(tail, "")],
  ]) assert.ok(String(out).includes("is a"), `${tag} swallowed prose after a front: ${JSON.stringify(out)}`)
  // a quote is not part of the key, but the key inside it is still whole
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  const quoted = `"${key.match(/.{1,1}/g).join(" ")}"`
  for (const [tag, out] of [
    ["card", testables.cardText(quoted, "", 1200)],
    ["arg", arg(quoted)],
    ["scrub", scrub(`child: ${quoted}`)],
  ]) assert.equal(leakOfKey(out, key), "", `${tag} left the quoted key's material: ${JSON.stringify(out)}`)
})

test("a front-led cut and the grid after it are one mask", () => {
  // Measured on 35122f9: the cut's own reading ended at a group and the grid
  // reading started at the next, and the two masks printed the eight
  // characters between them.
  const v = "x=m s - LmNo24 68LmNo 2468Lm No2468 LmNo2468 LmNo2468 LmNo2468"
  const key = "LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468"
  for (const [tag, out] of [
    ["card", testables.cardText(v, "", 600)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

test("a grid past the card's bounds is masked whole", () => {
  // Measured on db9c8e5: a 513-cell grid and a 4111-character flat body were
  // skipped at the bound and printed whole on the card and in the host text.
  const cells = Array.from({ length: 513 }, (_, i) => "Ab" + String(1000 + i))
  const grid = cells.join("    ")
  const key = cells.join("")
  const flat = "AbCd1234".repeat(514)
  for (const [v, k] of [[grid, key], [flat, flat]]) {
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 12000)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, k), "", `${tag} left key material past the bound: ${JSON.stringify(out)}`)
    }
  }
})

test("a key cut one character at a time is masked on the card", () => {
  // Measured on ba36a4d: a lone mark of the cut ("m s - f o r e i g n - 0 1 …")
  // ended the cell walk, and the second half of the key printed beside a mask
  // on the card and in the host text while the CLI masked it whole. A mark
  // bridges the cells only when an alnum cell follows it.
  const key = "ms-foreign-0123456789abcdef0123456789abcdef"
  const body = key.slice(3).replace(/[^A-Za-z0-9]/g, "")
  for (const w of [1, 2, 3, 4]) {
    const v = key.match(new RegExp(`.{1,${w}}`, "g")).join(" ")
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 600)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${tag} left key material at width ${w}: ${JSON.stringify(out)}`)
    }
  }
  // and a single-character cut of a body with no word in it
  const one = "VERSION2 m s - " + [..."AbCd1234EfGh5678IjKl9012MnOp3456QrSt"].join(" ")
  for (const [tag, out] of [
    ["card", testables.cardText(one, "", 600)],
    ["host", testables.hostText(one)],
    ["arg", arg(one)],
    ["scrub", scrub(`child: ${one}`)],
  ]) {
    assert.equal(leakOfKey(out, "AbCd1234EfGh5678IjKl9012MnOp3456QrSt"), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

test("a key cut one piece per line is masked on every door", () => {
  // The round-8 tree let a run that had already read as a key continue only
  // over plain spaces (a guard added for a page of "A A A …"), so the same
  // key cut one piece per line printed whole on the card while the
  // space-cut spelling was masked. A line break is a gap a run is read
  // across, as it already was for runs that had not found their key yet.
  const body = "AKIAQ1W2Q1W2Q1W2Q1W2"
  for (const v of ["AKIAQ1W\n2Q1W\n2Q1W2\nQ1\nW2", "AKIAQ1W\r\n2Q1W\r\n2Q1W2\r\nQ1\r\nW2", "AKIAQ1W 2Q1W 2Q1W2 Q1 W2"]) {
    for (const [tag, out] of [
      ["mask", testables.maskAll(v)],
      ["card", testables.cardText(v, "", 600)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${tag} left key material: ${JSON.stringify(out)}`)
    }
  }
})

test("a colon pair of unequal groups is not a display cut and stays as written", () => {
  // The colon-grid reading masks a uniform run: a display cuts its cells at a
  // fixed width, and only the last cell may be short. A timestamp-and-hash
  // pair whose groups are as wide as their own content is not that cut — and
  // joined, it still reads as a digest, so without the one-width rule the
  // pair was masked whole (measured on the rule removed:
  // "1701234567890:abcdef123456" printed as "1701…3456"). The equal-width
  // digest keeps masking through the same reading.
  const pair = "id 1701234567890:abcdef123456 here"
  assert.equal(testables.maskAll(pair, true), pair, `unequal colon groups were read as a cut: ${JSON.stringify(testables.maskAll(pair, true))}`)
  const masked = testables.maskAll("key=9f8e:7d6c:5b4a:3928:1706:f5e4:d3c2:b1a0", true)
  assert.equal(masked, "key=9f8e…b1a0", `the equal-width digest stopped masking through the same reading: ${JSON.stringify(masked)}`)
})

test("a digest cut by colons, a chain with plain tails, and a row of cells", () => {
  // Round eight, from the mask differential: a 32-character hex digest cut
  // into fours by a display's colons printed whole on both doors; a middot
  // chain whose last cells were key material but not key-shaped to the
  // chain's own test stopped at the mask ("gho_…XLbO · 4MFh · QW"); a key cut
  // by two spaces was split in the middle by the CLI's splitKey and the seam
  // kept eight characters; and a row of <td> cells was joined into one mask
  // that swallowed the markup between the cells.
  const digest = "9f8e7d6c5b4a39281706f5e4d3c2b1a0"
  for (const v of ["key=9f8e:7d6c:5b4a:3928:1706:f5e4:d3c2:b1a0", "9f8e:7d6c:5b4a:3928:1706:f5e4:d3c2:b1a0", "key=9f8e(7d6c)5b4a(3928)1706(f5e4)d3c2(b1a0)"]) {
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 600)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) assert.equal(leakOfKey(out, digest), "", `${tag} left the digest: ${JSON.stringify(out)}`)
  }
  const chain = "gho_6RbDdMYUFV9gSbJ5Rqap6KOGRbXLbO4MFhQW"
  const middots = "gho_6RbDd · MYUFV9g · SbJ5Rqap6 · KOGRbXLbO · 4MFh · QW"
  for (const [tag, out] of [
    ["card", testables.cardText(middots, "", 600)],
    ["host", testables.hostText(middots)],
    ["arg", arg(middots)],
    ["scrub", scrub(`child: ${middots}`)],
  ]) assert.equal(leakOfKey(out, chain), "", `${tag} left the chain's tail: ${JSON.stringify(out)}`)
  // (the sentence around a chain keeps its own: a numeral after a key is not
  // the key's tail)
  assert.equal(testables.maskAll("AKIAIOSFODNN7EXAMPLE · 4 次"), "AKIA…MPLE · 4 次")
  const spaced = "ghp  _zffCs  q  Y4IkBwJ  QSUK  xyj  gJNkKGn5h  nq08E2  z"
  const spacedKey = "ghp_zffCsqY4IkBwJQSUKxyjgJNkKGn5hnq08E2z"
  for (const [tag, out] of [
    ["arg", arg(spaced)],
    ["scrub", scrub(`child: ${spaced}`)],
  ]) assert.equal(leakOfKey(out, spacedKey), "", `${tag} left the split's seam: ${JSON.stringify(out)}`)
  // a row of key cells is masked on both doors: the card always joined it,
  // and the CLI used to read a multi-element row as no single value (its own
  // standing rule) while the card masked the same text — a digest displayed
  // one group per cell leaked on the terminal (round 14, found by the Codex
  // worker). The joined row has to carry a digit and read as a key, so a row
  // of words or captions is still a row. What must not happen either way is
  // the row's cells' own material reaching a mask with eight characters of it
  // printed beside ("<td>y…</td>" swallowed the second cell and its tags).
  {
    const row = "<td>ygMk04kh</td><td>doxaUmv4</td>"
    for (const [tag, out] of [
      ["card", testables.cardText(row, "", 600)],
      ["host", testables.hostText(row)],
      ["arg", arg(row)],
      ["scrub", scrub(row)],
    ]) {
      assert.equal(leakOfKey(out, "ygMk04khdoxaUmv4"), "", `${tag} left the row's cells: ${JSON.stringify(out)}`)
    }
    assert.equal(arg(row), "<td>ygMk…Umv4</td>", "the CLI masks a digest row as the card does")
    assert.equal(scrub(row), "<td>ygMk…Umv4</td>", "scrub: the CLI masks a digest row as the card does")
  }
  // an attribute's own space and a line break between cells used to split the
  // row before either door could judge it: the word passes never saw the cells
  // together, and the digest printed whole
  for (const v of [
    "<td class=\"x\">5f3a9c1e</td><td class=\"y\">8b7d2460</td>",
    "<tr>\n<td>5f3a9c1e</td>\n<td>8b7d2460</td>\n</tr>",
    "<td>5f3a9c1e</td> <td>8b7d2460</td>",
  ]) {
    const card = testables.cardText(v, "", 600)
    assert.equal(leakOfKey(card, "5f3a9c1e8b7d2460"), "", `card left the row's cells: ${JSON.stringify(card)}`)
    assert.equal(leakOfKey(arg(v), "5f3a9c1e8b7d2460"), "", `cli left the row's cells: ${JSON.stringify(arg(v))}`)
  }
  // a single element still frames its value
  assert.equal(testables.maskAll("<td>ghp_AbCd1234EfGh5678</td>"), "<td>ghp_…5678</td>")
  // an order or invoice number is a prefix and numerals, not a key cut
  for (const v of ["ORD-20261130-001234", "SKU-123456789012345", "ORD-2026-11-30-001234", "A-1234567890123456"]) {
    assert.equal(arg(v), v, `arg masked an order number: ${JSON.stringify(arg(v))}`)
    assert.equal(testables.maskAll(v), v, `the card masked an order number: ${JSON.stringify(testables.maskAll(v))}`)
  }
})

test("a key cut into full-width cells is masked whole", () => {
  // Measured on cb26bb1: a key whose every character was written full-width
  // and cut every four characters printed on all six outputs — the grid walk
  // reads wide cells, but its letter gate and key test looked at ASCII only,
  // so the folded body was "not a key" and nothing was masked. The mixed
  // shape (a wide first cell, ASCII after it) printed the same way.
  const body = "AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234"
  const wide = [...body].map((c) => String.fromCharCode(c.charCodeAt(0) +0xfee0)).join("")
  const cells = wide.match(/.{1,4}/g)
  const wideCell = wide.slice(0,4)
  const limitWide = (n) => Array.from({ length: n }, () => wideCell).join(" | ")
  // the limit cases carry their own key: the repeated cell has no digit and
  // no ASCII case, so the over branch counted no strength and printed the raw
  // text while the mixed body's oracle compared against another shape
  const limitKeys = { limit511: "AbCd".repeat(511), limit: "AbCd".repeat(513) }
  const overHead = "AbCdEfGhIjKlMnOpQrStWxYz012345"
  const overKey = overHead + "AbCd1234".repeat(511)
  const overWideHead = [...overHead].map((c) => String.fromCharCode(c.charCodeAt(0) +0xfee0)).join("")
  const overCells = overKey.slice(overHead.length).match(/.{1,8}/g)
  // the over-limit shape carries its own key too: its head is full-width and
  // the walk's first-cell cap used to give up before the over branch ran, so
  // the CLI masked only the ASCII tail from a later start
  const dottedKey = "AbCd12.34EfGh56.78IjKl"
  const lateStrongCells = [...Array(511).fill("ABCD"), "A1b2", "C3d4"]
  const ligatureKey = "AbCdff12EfGhfi34IjKlfl56"
  const astralKey = "AbCd1234EfGh5678IjKl9012"
  const astralChar = (c) => { const p = c.codePointAt(0); return p >=65 && p <=90 ? String.fromCodePoint(0x1d400 + p -65) : p >=97 && p <=122 ? String.fromCodePoint(0x1d41a + p -97) : p >=48 && p <=57 ? String.fromCodePoint(0x1d7ce + p -48) : c }
  const lateStrongKey = lateStrongCells.join("")
  const caseKeys = { ...limitKeys, overwideContiguous: overKey, overwideSpaced: overKey, overwideRun: overKey, dotCells: dottedKey, lateStrong: lateStrongKey, ligature: ligatureKey, astral: astralKey }
  for (const [tag, v] of [
    ["bar", cells.join(" | ")],
    ["space", cells.join(" ")],
    ["mixed", wide.slice(0,4) + " | " + body.slice(4).match(/.{1,4}/g).join(" | ")],
    ["limit511", limitWide(511)],
    ["limit", limitWide(513)],
    // the head alone full-width, the run behind it continuous
    ["head", wide.slice(0,4) + " " + body.slice(4)],
    // separators written full-width are the cut's too
    ["widegap", cells.join("\uff5c")],
    ["widechars", [...wide].join(" \uff5c ")],
  ["dotFF65", [...wide].join("\uff65")],
  ["dot30FB", [...wide].join("\u30fb")],
  ["overwideContiguous", overWideHead + overCells.join(" | ")],
  ["overwideSpaced", overWideHead + " | " + overCells.join(" | ")],
  // the same head followed by one unbroken ASCII run past the flat bound
  ["overwideRun", overWideHead + "AbCd1234".repeat(511)],
  // NFKC dot and bar forms as the cut: each folds to punctuation the gap set
  // did not hold, and the wide dot was read as a cell character
  ["dotFF0E", [...body].join("\uff0e")],
  ["dotFE52", [...body].join("\ufe52")],
  ["dot2024", [...body].join("\u2024")],
  ["dot2025", [...body].join("\u2025")],
  ["vert2223", [...body].join("\u2223")],
  ["vert00A6", [...body].join("\u00a6")],
  ["vert2758", [...body].join("\u2758")],
  // a dot kept inside the cells: the CLI cell set had no "." (the card did)
  ["dotCells", [...dottedKey].join(" | ")],
  // strength after the cell bound still says the run is a key
  ["lateStrong", lateStrongCells.join(" | ")],
  // a fold to several ASCII letters, and a non-BMP spelling of the same key
  ["ligature", "Ab | Cd | \ufb00 |12 | Ef | Gh | \ufb01 |34 | Ij | Kl | \ufb02 |56"],
  ["astral", [...astralKey].map(astralChar).join("").match(/.{1,4}/g).join(" | ")],
  // a wide first cell and ASCII cells behind it, with the grid read before
  // the punctuation pass (the sep pass first left the wide head in the clear)
  ["wideFirstBar", "ＡｂＣｄ｜1234｜EfGh｜5678｜IjKl｜9012"],
  // short and long cells beside each other in one cut
  ["mixedWidth", "A | bCd1234E | f | Gh5678Ij | K | l9012MnO | p |3456QrSt |7 |890"],
  ["mixedWidth2", "AbCd | 12 | 34EfGh | 5678IjKl | 901 | 2MnOp | 3456 | Qr | St7890"],
  ]) {
    for (const [sink, out] of [
      ["card", testables.cardText(v, "",600)],
      ["host", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, caseKeys[tag] ?? body), "", `${sink} left key material (${tag}): ${JSON.stringify(out)}`)
  assert.match(out, /\u2026/, `${sink} masked nothing (${tag}): ${JSON.stringify(out)}`)
    }
  }
})

test("a sentence's dashes and marks are not a cut", () => {
  // the bridge is only a cell of a cut when an alnum cell follows it
  for (const v of [
    "one - two - three - four",
    "2026 - 11 - 21",
    "test - pass - fail - retry",
    "- item - item - item - item - item - item - item",
    "a - b - c - d - e - f - g - h - i - j - k - l",
  ]) {
    assert.equal(testables.maskAll(v, true), v, `the card masked a sentence's marks: ${JSON.stringify(v)} -> ${JSON.stringify(testables.maskAll(v, true))}`)
    assert.equal(arg(v), v, `the CLI masked a sentence's marks: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
  }
})

test("a page of masks is not read as one cut", () => {
  // The ellipsis is a mask's spelling, not a cut's separator: read as a gap
  // it made a page of already-masked values one grid, and the whole page
  // came back as a single mask (maskAll turned it into a few characters).
  // The doors read at most 4096 characters (the cap that keeps a host error
  // of megabytes off the stack), and they cut on a mask's own ellipsis, so
  // the card is a clean prefix of the page with no half-printed value.
  const s = ("ms-a…bcd1 ".repeat(3999)) + "ms-a…bcd1"
  assert.equal(testables.maskAll(s, true), s)
  for (const door of [testables.cardText, testables.nameText]) {
    const out = door(s, "", 200000)
    assert.ok(out.length <= 4096 && out.length > 3900, `cut at ${out.length}`)
    assert.ok(s.startsWith(out))
    assert.ok(out.endsWith("…bcd1"))
  }
  assert.equal(testables.hostText(s), s.slice(0,200))
})

test("a framed value cut by a line break is masked from the frame, not from the second half", () => {
  // The head scan read the frame word as a word in front of the key and moved
  // the mask to the next line's word — eight characters of the first half
  // printed beside the mask ("token=AbCd1234\nEfGh5678…" → "token=AbCd…9012"
  // only once the line break counted as a gap the walk reads across; the
  // space- and tab-spelled cut was always masked whole). Measured on the card
  // and in hostText.
  for (const v of ["token=AbCd1234\nEfGh5678IjKl9012", "--key=AbCd1234\nEfGh5678IjKl9012", "key=AbCd1234\r\nEfGh5678IjKl9012。", "token=AbCd1234\nEfGh5678IjKl9012 done"]) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["hostText", testables.hostText(v)],
    ]) {
      assert.equal(leakOfKey(out, "AbCd1234EfGh5678IjKl9012"), "", `${tag} left key material across a framed line break: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // a sentence's frame word and its line break stay prose
  for (const v of ["error:\nConnection reset by peer", "note:\nthe package manager timed out", "error:\n500 Internal Server Error"])
    assert.equal(testables.maskAll(v, true), v)
})

test("a status line is a status line, not a key", () => {
  // maskCut read a numeral-only head and the capitalised words after it as one
  // key ("500 Internal Server Error" went out as "500I…rror"), and the same
  // with a protocol token in front ("HTTP/1.1 500 Internal…" as "HTTP…rror").
  // A key's head with a digit in it carries letters too, and a status numeral
  // after a protocol's version token is the status.
  for (const v of ["500 Internal Server Error", "error: 500 Internal Server Error", "error:\n500 Internal Server Error", "HTTP/1.1 500 Internal Server Error", "TLS/1.2 handshake failed", "200 OK done", "error 404 Not Found"])
    assert.equal(testables.maskAll(v, true), v, `a status line was masked: ${JSON.stringify(v)} → ${JSON.stringify(testables.maskAll(v, true))}`)
  // the same shapes with key material are still keys
  assert.equal(leakOfKey(testables.cardText("500 AKIAIOSFODNN7EXAMPLE", ""), "AKIAIOSFODNN7EXAMPLE"), "")
  assert.equal(leakOfKey(testables.cardText("123e4567 e89b 12d3 a456 426614174000", ""), "123e4567e89b12d3a456426614174000"), "")
})

test("a row of adjacent table cells is a row, not a key", () => {
  // maskKeys read the two cells' contents, tags and all, as one key and masked
  // the whole row ("<td>Mode…line</td>"). A body still carrying markup after
  // the outer tags came off is a row: each key-shaped run is masked on its
  // own, and a key inside a cell is still masked.
  for (const v of ["<td>ModelScope-V2</td><td>Online</td>", "<tr><td>Model</td><td>Online</td></tr>", "<td>Qwen3-Max</td><td>Qwen3-Coder</td>"])
    assert.equal(testables.cardText(v, ""), v)
  assert.equal(testables.cardText("<td>ghp_Abcd1234Efgh5678Ijkl9012Mnop3456</td>", ""), "<td>ghp_…3456</td>")
})

test("a key wrapped in a closing tag is masked like the bare one", () => {
  // maskKeys judged the word with the tag in it: the tail walk stopped at the
  // tag's last letter (which is in the key alphabet) and the opening tag's
  // letters stayed in the body. Measured, a grouped key inside a code tag went
  // out whole while the same key bare was masked, in every spelling of the
  // group (hyphens, slashes, dots) and with the text's full stop after the tag.
  for (const body of ["AbCd1234EfGh5678IjKl9012", "AbCd1234-EfGh5678-IjKl9012", "AbCd1234/EfGh5678/IjKl9012", "AbCd1234.EfGh5678.IjKl9012"]) {
    for (const v of [`<code>${body}</code>`, `<code>${body}</code>.`, `<b>${body}</b>,`, `<code>${body}</code> done`]) {
      for (const [tag, out] of [
        ["maskAll", testables.maskAll(v, true)],
        ["cardText", testables.cardText(v, "")],
        ["nameText", testables.nameText(v, "")],
        ["hostText", testables.hostText(v)],
      ]) {
        assert.equal(leakOfKey(out, body), "", `${tag} left key material in a tag: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      }
    }
  }
  // a lone "<" is a frame, not markup: a key in angle brackets is a key (its
  // whole text matches a tag's own spelling, and read as a tag it left no body)
  for (const [v, body] of [
    ["<AbCd1234EfGh5678IjKl9012>", "AbCd1234EfGh5678IjKl9012"],
    ["x=<AbCd1234-EfGh5678-IjKl9012>", "AbCd1234-EfGh5678-IjKl9012"],
  ]) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${tag} left an angle-framed key whole: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // a table row's words are still the text's
  for (const v of ["<td>ModelScope-V2</td>", "<td>ModelScope-V2</td>.", "<code>Qwen3-Coder</code>", "<b>Adventure</b>."])
    assert.equal(testables.cardText(v, ""), v)
})

test("a quoted JSON value behind a field's name is masked like a bare one", () => {
  // the name read as "{"api_key"" and was no name, so the value behind it went
  // out whole while the same value behind a bare "api_key=" was masked
  for (const body of ["AbCd1234EfGh5678IjKl9012", "AbCd1234-EfGh5678-IjKl9012", "AbCd1234/EfGh5678/IjKl9012"]) {
    for (const v of [`{"api_key":"${body}"}`, `[{"api_key":"${body}"}]`]) {
      for (const [tag, out] of [
        ["maskAll", testables.maskAll(v, true)],
        ["cardText", testables.cardText(v, "")],
      ]) {
        assert.equal(leakOfKey(out, body), "", `${tag} left key material in a JSON value: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      }
    }
  }
  // a one-letter name inside a frame is still a field's name: the quote or
  // bracket is the only frame there is, and a JSON key is often one letter.
  // The value behind it still has to read as a key.
  for (const v of ['{"k":"AbCd1234/EfGh5678/IjKl9012"}', '{"k":"AbCd1234-EfGh5678-IjKl9012"}', 'x="AbCd1234/EfGh5678/IjKl9012"']) {
    assert.equal(leakOfKey(testables.cardText(v, ""), v.match(/AbCd[^"']*[^"']/)[0]), "", `one-letter name left key material: ${JSON.stringify(v)}`)
  }
  // ordinary JSON values are still the text's, whatever the name reads as
  for (const v of ['{"method":"calculateMonthlyInvoiceTotal"}', '{"name":"getUserProfilePath"}', '{"path":"src/components/Button"}', '{"user":"mison"}', '{"k":"v"}', 'x="v"', 'x=y', '{"k":123}'])
    assert.equal(testables.cardText(v, ""), v)
})

test("a cut one character a time behind a bar is masked on every sink", () => {
  // Measured on 8031251: the card bridged single-character cells and the CLI's
  // grid reading did not ("A | b | C | d | …" printed whole in arg and scrub).
  const body = "AbCd1234EfGh5678IjKl9012MnOp3456"
  const v = [...body].join(" | ")
  for (const [tag, out] of [
    ["card", testables.cardText(v, "", 600)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, body), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

const auditSinks = [
  ["maskAll", (s) => testables.maskAll(s, true)],
  ["card", (s) => testables.cardText(s, "", 4000)],
  ["name", (s) => testables.nameText(s, "", 4000)],
  ["host", (s) => testables.hostText(s)],
  ["arg", arg],
  ["scrub", scrub],
]
const auditLeaks = (cases) => cases.flatMap(([v, key]) => auditSinks.flatMap(([tag, sink]) => {
  const out = sink(v)
  const leak = leakOfKey(out, key)
  return leak ? [`${tag}: ${JSON.stringify(v)} -> ${JSON.stringify(out)} (${leak})`] : []
}))
// the sink list is the pipeline's coverage: a door dropped from it turns
// every "no leak" over the pipeline into a check of fewer doors (round 6)
assert.deepEqual(auditSinks.map(([tag]) => tag), ["maskAll", "card", "name", "host", "arg", "scrub"], "a sink left the audit pipeline")

test("a framed vendor key cut once has no clear seam", () => {
  // A key cut by one space/ tab / line break behind a NAME= frame was masked
  // half by half, and the seam kept eight contiguous body characters in the
  // clear ("token=ghp_…AbCd 1234E…3456" printed "abcd1234"). Every cut point
  // is asked, because the reading that owns the seam depends on where the cut
  // falls (a front-only head, a key-shaped pair, a long second piece).
  const key = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456"
  const cases = []
  for (const gap of [String.fromCharCode(32), "\t", "\n"]) {
    for (let at = 8; at <= key.length - 8; at += 1) {
      const cut = key.slice(0, at) + gap + key.slice(at)
      for (const [pre, post] of [["token=", ""], ["aws_secret_access_key=", ""], ['{"token":"', '"}']]) cases.push([pre + cut + post, key])
    }
  }
  assert.deepEqual(auditLeaks(cases), [])
})

test("terminal color and title sequences do not split a key", () => {
  // The card's word readings take an escape sequence as a word break, so a
  // colored key ("x=ghp_AbCd1234" ESC "[31m" "EfGh…") kept its tail whole
  // (measured: 20 contiguous characters after the sequence, 11 after an OSC
  // title). The sequence is stripped before any reading, so the key reads as
  // one word; and a sequence with ordinary text around it still leaves only
  // the text.
  const key = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456"
  const esc = String.fromCharCode(27)
  const cases = []
  for (const seq of [esc + "[31m", esc + "]0;title" + String.fromCharCode(7), esc + "]0;title" + esc + String.fromCharCode(92)]) {
    for (const at of [8, 12, 20]) cases.push(["x=" + key.slice(0, at) + seq + key.slice(at), key])
  }
  assert.deepEqual(auditLeaks(cases), [])
  // a sequence outside a key stays with the text it decorates: the card
  // sanitizes the control characters later, but the word "error" it framed
  // is still the word, not a piece of a coloured key
  for (const [, sink] of auditSinks) assert.ok(!sink(esc + "[31merror" + esc + "[0m").includes("AbCd"))
})

test("SendGrid and Slack application keys in queries are masked whole", () => {
  // SendGrid's SG.xxxx.yyyy and Slack's xapp-… app tokens were not fronts any
  // reading knew, so a key in a URL query went out with 18 and 33 contiguous
  // characters in the clear (six sinks each). The fronts are in the lists now,
  // and the whole value behind them is one mask.
  const cases = []
  for (const key of ["SG.AbCd1234EfGh.IjKl9012MnOp3456QrSt7890", "xapp-1-A012B3C4D5E-1111222233334-abcd1234efgh5678"]) {
    // (the key is a word of its own after the frame, not glued to a path: a
    // value that starts like a path keeps its shape, install.md's own rule)
    for (const frame of ["https://example.com/?token=", "open /var/log/app.log: denied "]) cases.push([frame + key + "&x=1", key])
  }
  assert.deepEqual(auditLeaks(cases), [])
})

test("vendor fronts no reading knew are masked whole, ends not kept", () => {
  // A long front outside the vendor lists went out as "glpat-AbCd…3456": the
  // shape pass framed the front and kept the mask's own four at its end, so
  // the front's last characters and the body's first folded into eight
  // contiguous key characters ("glpatabc") on all three CLI sinks. The fronts
  // join the lists now, and the mask covers the whole value — a front whose
  // own letters fold to eight or more ("github_pat", "atlassian") cannot be
  // kept in the clear either, which is why github_pat_ already masks whole.
  const body = "AbCd1234EfGh5678IjKl9012MnOp3456"
  const fronts = ["glpat-", "ya29.", "dop_v1_", "figd-", "glsa-", "tfpat_", "shpat_", "atlassian-ap_", "gr1348id-", "rtg-yr25fp-", "rc_token_", "sonar_", "pypi-"]
  const cases = []
  for (const f of fronts) {
    for (const frame of ["token=", "https://x.io/v1?token=", "Authorization: "]) cases.push([frame + f + body + "&x=1", f + body])
  }
  assert.deepEqual(auditLeaks(cases), [])
  // a front whose words are prose keeps them: a company, a path, a version
  for (const s of [
    "https://gitlab.com/groups/mygroup/-/edit",
    "sonar_host = localhost:9000",
    "figd config set theme dark",
    "the atlassian-api docs at dev.atlassian.com",
    "pypi.org/simple/ for the package index",
  ]) assert.equal(arg(s), s, `ordinary text was masked: ${JSON.stringify(s)} -> ${JSON.stringify(arg(s))}`)
})

test("a JWT query is not split at dots or an underscore in its signature", () => {
  // header.payload.signature masked segment by segment kept the dots' four
  // characters at each end beside the next segment ("…VCJ9.eyJz…"), and the
  // signature's underscore seam read as 16 contiguous characters ("1p1rww1g…").
  // The three-part shape is masked whole before any per-word pass runs.
  const key = "eyJAbCd1234EfGh5678.eyJIjKl9012MnOp3456.AbCd1234EfGh5678IjKl9012MnOp3456_QrSt7890UvWx"
  assert.deepEqual(auditLeaks([["https://example.com/?key=" + key + "&x=1", key]]), [])
})

test("a private key block is one mask across its line breaks", () => {
  // Each body row was judged as its own words, and the row seam kept eight
  // contiguous characters ("8ckbmyht") on arg and scrub. A BEGIN/END block is
  // one value: its body's whitespace is the format's, not a cut.
  const rows = ["AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234UvWx1234YzAb5678CdEf9012GhIj", "KlMn1234OpQr5678StUv9012WxYz3456"]
  const cases = []
  for (const gap of ["\n", "\r\n", "\n\n"]) {
    const v = "-----BEGIN RSA PRIVATE KEY-----" + gap + rows.join(gap) + gap + "-----END RSA PRIVATE KEY-----"
    cases.push([v, rows.join("")])
  }
  assert.deepEqual(auditLeaks(cases), [])
})

test("a grid whose first cell is folded is masked whole", () => {
  // Measured on 8031251: "ms-Ａ１ｂ２ | C3d4 | …" printed whole on all six
  // outputs — the cell walk stopped at the full-width characters and the fold
  // reading did not take the ASCII cells after them. A wide key character is
  // a cell character, and the joined body is judged folded.
  const v = "ms-Ａ１ｂ２ | C3d4 | E5f6 | G7h8 | I9j0"
  const key = "ms-A1b2C3d4E5f6G7h8I9j0"
  for (const [tag, out] of [
    ["card", testables.cardText(v, "", 600)],
    ["host", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

// --- 11-23 audit round: seams that survived the 11-22 batch ---------------

test("an invisible mark of any class inside a key does not keep its body", () => {
  // The card's glue step knew control and format characters, one at a time,
  // and ran only on the message doors. Measured: a long stroke mark (Mn), a
  // figure space (Zs), or two marks together left the halves on all four card
  // outputs, and maskAll never ran the step at all.
  const key = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456"
  const marks = ["‎", "​", "̶", "‮", "­", " ", " ", "️"]
  const cases = []
  for (const m of marks) for (const n of [1, 2]) for (const at of [12, 16, 24]) cases.push([key.slice(0, at) + m.repeat(n) + key.slice(at), key])
  assert.deepEqual(auditLeaks(cases), [])
})

test("a tab between ordinary words stays a separator", () => {
  // The glue step took a real tab for an invisible character and ran the
  // three words together ("alphabetagamma"). A tab is the text's separator,
  // not a key's own character.
  assert.equal(testables.cardText("alpha\tbeta\tgamma", "", 4000), "alpha beta gamma")
  const v = "alpha\tbeta\tgamma"
  assert.equal(testables.maskAll(v, true), v)
})

test("a title sequence closed with the single-byte C1 ST does not split a key", () => {
  // The OSC arm accepted BEL and ESC-backslash only; U+009C is the same
  // terminator, and a key cut there kept its halves on three of the four card
  // outputs.
  const key = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456"
  const esc = String.fromCharCode(27)
  const c1 = String.fromCharCode(0x9c)
  const cases = [["token=" + key.slice(0, 12) + esc + "]2;title" + c1 + key.slice(12), key]]
  assert.deepEqual(auditLeaks(cases), [])
})

test("a dotted credential separated by one space at the dot is one mask", () => {
  // "eyJ…". " ". "eyJ…": the dotted reading only knew an unbroken dot, so the
  // two halves were masked apart and the seam kept eight characters on all
  // four card outputs. A dot inside a credential value is a cut's spelling.
  const [a, b, c, d] = ["AbCd1234", "EfGh5678", "IjKl9012", "MnOp3456"]
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vIn0." + (a + b + c + d + a + b).slice(0, 43)
  const spaced = jwt.replace(".", ". ")
  const wide = jwt.split(".").join(" . ")
  // a bare value is joined across the space by another reading; the frame is
  // what pins this one — measured, with the dotted reading back on unbroken
  // dots "key=eyJh…NiJ9. eyJz…" kept "nij9eyjz" on all four card outputs
  assert.deepEqual(auditLeaks([[spaced, jwt], [wide, jwt], ["key=" + spaced, jwt], ["x=" + wide, jwt]]), [])
})

test("a fourth dotted segment beside a three-part credential is masked with it", () => {
  // The dotted reading masked exactly three segments; a corrupted four-part
  // value kept the fourth segment's four characters beside the mask's own
  // tail, eight contiguous ("3456demo") on every output.
  const [a, b, c] = ["AbCd1234", "EfGh5678", "IjKl9012"]
  const four = "eyJ" + a + b + ".eyJ" + c + ".sig" + a + b + ".demo"
  assert.deepEqual(auditLeaks([["x=" + four, four]]), [])
})

test("a private key block with header fields and comments is one mask", () => {
  // The block reading took base64 and whitespace only, so the standard
  // "Proc-Type:" / "DEK-Info:" headers, a comment line, or a blank line made
  // the whole block invisible to it and every row was masked on its own, each
  // keeping its four ends.
  const rows = ["AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234", "UvWx1234YzAb5678CdEf9012GhIj"]
  const bodies = [
    ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC," + "AbCd1234".repeat(4), "", ...rows],
    ["# a note", "; another", ...rows],
  ]
  const cases = []
  for (const body of bodies) cases.push(["-----BEGIN RSA PRIVATE KEY-----\n" + body.join("\n") + "\n-----END RSA PRIVATE KEY-----", rows.join("")])
  const crlf = "-----BEGIN RSA PRIVATE KEY-----\r\nProc-Type: 4,ENCRYPTED\r\n\r\n" + rows.join("\r\n") + "\r\n-----END RSA PRIVATE KEY-----"
  cases.push([crlf, rows.join("")])
  assert.deepEqual(auditLeaks(cases), [])
})

test("a long vendor front the CLI's list gained is masked whole on the card too", () => {
  // glpat-, sonar_, pypi-, xapp- and the rest entered the CLI's span list but
  // not the card's front list: the card's readings started behind the front
  // and kept its first four characters beside a mask ("sonar_abcd…1234",
  // folding to "sonarabc"), and a key at the end of a path kept the whole
  // front ("glpat-AbCd…5678").
  const body = "abcd1234efgh5678ijkl9012mnop3456abcd1234"
  const cases = [
    ["access_token=sonar_" + body.slice(0, 16) + "·" + body.slice(16), "sonar_" + body],
    // (the front plus sixteen: a twenty-character body after glpat- is the
    // exact shape GitHub push protection reads as a live token, and a fixture
    // is a fixture — what the test asks of the reading is the front's own
    // letters beside the mask, which sixteen carries just as well)
    ["token=glpat-AbCd1234EfGh5678", "glpat-AbCd1234EfGh5678"],
    ["saved to /home/user/.config/app/glpat-AbCd1234EfGh5678", "glpat-AbCd1234EfGh5678"],
    ["see /opt/app/xapp-1-AbCd1234EfGh5678IjKl now", "xapp-1-AbCd1234EfGh5678IjKl"],
  ]
  assert.deepEqual(auditLeaks(cases), [])
  // the reverse control: a vendor's own name or a bare front is not a key
  for (const v of ["sonar_host", "pypi.org is down", "dev.atlassian.com", "figd config", "/home/user/.config/app/releases"]) {
    assert.deepEqual(auditSinks.map(([tag, sink]) => [tag, sink(v)]).filter(([, out]) => out !== v), [], `masked an ordinary word: ${v}`)
  }
})

test("a claimed day whose amount will not read still answers done", () => {
  // byRule threw for the claim's own row on every ask, before the claimed
  // branch that reports the amount as unsaid could run: the day answered
  // `failed` and the host retried a claim that had already landed, every half
  // hour, all morning.
  return withFetch(
    {
      "/openapi/v1/magicubes/transactions?page=1&page_size=50": {
        body: { success: true, data: { records: [day({ total_amount: "1e400" })] } },
      },
      "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "Mison" } } },
    },
    async () => {
      const r = await auth.checkin(async () => ({ type: "api", key: "ms-badamt-0000-0000-0000-00000001" }))
      assert.equal(r.outcome, "done", `a claimed day was answered as ${r.outcome}: ${r.message}`)
      assert.equal(r.credit, undefined, `the amount is unsaid, not a number: ${JSON.stringify(r)}`)
      assert.match(r.message, /到账金额读不出来/)
    },
  )
})

test("a title sequence that never closes hides the key's tail", () => {
  // The OSC arm wanted TERMINATOR (BEL, ESC-backslash, C1 ST); a sequence cut
  // off by the log's own end has none, and its payload carried the key's
  // body. The rest of the line is the sequence's payload, and the key material
  // in front of it is part of the value — both are masked. An ordinary
  // coloured log line keeps its payload.
  const key = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456"
  const esc = String.fromCharCode(27)
  const cases = [["token=" + key.slice(0, 12) + esc + "]2;" + key.slice(12), key], ["see " + key + esc + "]0;title", key]]
  assert.deepEqual(auditLeaks(cases), [])
  assert.ok(testables.cardText("status" + esc + "]2;loading", "", 400).includes("loading"), "an ordinary payload is not the key's")
})

test("a long vendor front cut by a space is masked whole, whatever the frame", () => {
  // The run headings knew the anchored VENDOR list; glpat-, ya29. and the rest
  // of the 11-22 additions live in the span lists. A cut right after such a
  // front left the front and the mask's own kept characters in the clear
  // ("glpat-AbCd1234" beside a mask for the tail).
  const body = "AbCd1234EfGh5678IjKl9012"
  const cases = []
  for (const front of ["glpat-", "ya29.", "sonar_", "xapp-1-", "pypi-", "github_pat_"]) {
    const key = front + body
    for (const [pre, post] of [["token=", ""], ["", ""], ["saved to /home/user/app/", ""]]) {
      for (const at of [front.length, front.length + 4, front.length + 8]) {
        for (const gap of [" ", "　"]) cases.push([pre + key.slice(0, at) + gap + key.slice(at) + post, key])
      }
    }
  }
  assert.deepEqual(auditLeaks(cases), [])
})

// --- 11-24: the over-masks and the one leak left from the 11-23 round -----

test("an ordinary identifier in front of a title sequence is left as written", () => {
  // The unterminated-OSC reading masked whatever eight characters sat in
  // front of the sequence, so a log identifier beside a title was drawn as
  // one mask ("render1234" printed "…"). Only a cut whose two sides both read
  // as key material is the key's: the run in front and the payload behind.
  const esc = String.fromCharCode(27)
  const v = "render1234" + esc + "]0;title"
  assert.equal(testables.maskAll(v, true), v, "maskAll must not take an identifier for a key")
  for (const [tag, out] of [["card", testables.cardText(v, "", 400)], ["name", testables.nameText(v, "", 400)], ["host", testables.hostText(v)], ["arg", arg(v)], ["scrub", scrub(v)]]) {
    assert.equal(out, "render1234 ]0;title", `${tag} changed the text: ${JSON.stringify(out)}`)
  }
  // and a cut whose payload carries the key's body is still one mask
  const key = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456"
  assert.deepEqual(auditLeaks([["token=" + key.slice(0, 12) + esc + "]2;" + key.slice(12), key]]), [])
})

test("the card: a method name behind its field is not a key", () => {
  // "calculateMonthlyInvoiceTotal" is capitalised words: the case-mix run arm
  // masked it on all six outputs. A value of that shape behind a field that
  // does not name a credential is prose; the field that does name one keeps
  // the mask, because a word-shaped body there is still the secret.
  const v = "method=calculateMonthlyInvoiceTotal"
  for (const [tag, sink] of auditSinks) assert.equal(sink(v), v, `${tag} masked a method name: ${JSON.stringify(sink(v))}`)
  // the field that names a credential keeps the mask, whatever its spelling
  // of the name ("apiKey", "client_secret", "providerKey") — and so does the
  // bare word with no field at all, as it always has
  const secret = "CorrectHorseBatteryStaple"
  for (const v of ["token=" + secret, "apiKey=" + secret, "client_secret=" + secret, "providerKey=" + secret, secret]) {
    for (const [tag, sink] of auditSinks) {
      const out = sink(v)
      assert.equal(leakOfKey(out, secret), "", `${tag} left a word-shaped secret in ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    }
  }
})

// --- 11-24: a bare key cut into two key-shaped halves -----------------------

test("a bare key cut into two key-shaped halves is one mask", () => {
  // Neither half carries a front, so each read as a key on its own and the
  // pair rule kept them apart: the seam printed "5678ijkl" on some outputs
  // (space and tab on the card, a line break in scrub). A front is what says
  // two values are two values; joining the halves is the safe direction.
  const key = "AbCd1234EfGh5678IjKl9012MnOp3456"
  const cases = []
  for (const gap of [" ", "\t", "\n", "\r\n", "　"]) cases.push([key.slice(0, 16) + gap + key.slice(16), key])
  assert.deepEqual(auditLeaks(cases), [])
})

// --- 11-24: the over-masks that cannot be lifted ---------------------------

test("the card: a key cut by a comma into word-shaped pieces stays masked", () => {
  // This is why the model-list over-mask cannot be lifted: the same reading
  // that masks "Qwen2.5-Coder-32B-Instruct,DeepSeek-R1-Distill-Qwen-32B" is
  // what masks a key whose comma-cut pieces are each shaped like a word.
  // (Measured on a relaxation that left a core with two capitalised words
  // unfold: "Qwertyui,Asdfghjk,Zxcvbnm" printed whole on all four card
  // outputs.)
  const key = "QwertyuiAsdfghjkZxcvbnm"
  const cases = [["Qwertyui,Asdfghjk,Zxcvbnm", key], ["Qwertyui、Asdfghjk、Zxcvbnm", key], ["Qwertyui,Asdfghjk,Zxcvbnm,Mnbvcxz", "QwertyuiAsdfghjkZxcvbnmMnbvcxz"]]
  assert.deepEqual(auditLeaks(cases), [])
})

test("a key wrapped into two fields per line stays masked", () => {
  // The table signature (two or more lines, several fields each) is the same
  // signature a wrapped bare key has; a reading that left tables alone would
  // leave this key alone too.
  const key = "AbCd1234EfGh5678IjKl9012MnOp3456"
  assert.deepEqual(auditLeaks([[key.slice(0, 8) + " " + key.slice(8, 16) + "\n" + key.slice(16, 24) + " " + key.slice(24), key]]), [])
})

// --- 11-24: a delimiter written as an HTML entity or percent-escape ---------

test("a key inside an escaped quote is masked whole", () => {
  // A proxy or a log that escapes its quotes writes the frame as &#34; or %22;
  // the frame then broke the readings, and the key was masked half by half
  // (measured on 0b9ebd7: "token=&#34;ghp_AbCd1234 EfGh…" kept the first half
  // on the argument and the scrub, and a middot cut kept "·3456" in the clear
  // on every output).
  const key = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456"
  const frames = [["token=&#34;", "&#34;"], ["token=&quot;", "&quot;"], ["token=%22", "%22"], ["&#34;", "&#34;"], ["token=&#39;", "&#39;"]]
  const cases = []
  for (const [pre, post] of frames) {
    for (const at of [12, 24, 32]) {
      cases.push([pre + key.slice(0, at) + " " + key.slice(at) + post, key])
      cases.push([pre + key.slice(0, at) + "·" + key.slice(at) + post, key])
    }
  }
  assert.deepEqual(auditLeaks(cases), [])
  // and an entity in ordinary text is the text's
  for (const v of ["Tom & Jerry;", "AT&T Inc.", "see &#34;release notes&#34; now", "A & B"]) {
    for (const [tag, sink] of auditSinks) if (sink(v) !== v) throw new Error(`${tag} masked ordinary text: ${JSON.stringify(v)} -> ${JSON.stringify(sink(v))}`)
  }
})

test("a key cut behind a frame name inside an error line is masked whole on the card", () => {
  // maskSpaced's bodyCore kept the frame word in the body while the frame cut
  // was at the word's own end ("error:") — the condition asked the cut to sit
  // inside the word — and the run then failed the length its own name had
  // taken: the key's second half printed beside the first's mask on every card
  // door ("error: ms-L…LmNo /2468LmNo2468").
  const cases = [
    ["error: token=ms-LmNo2468LmNo /2468LmNo2468", "LmNo2468LmNo2468LmNo2468"],
    ["child: token=ms-LmNo2468LmNo /2468LmNo2468", "LmNo2468LmNo2468LmNo2468"],
    ["error: --token=glpat-AbCd1234EfGh /56XyZ9]", "AbCd1234EfGh56XyZ9"],
    ["error: token=sk-ant-AbCd1234EfGh /5678IjKl9012", "AbCd1234EfGh5678IjKl9012"],
    ["error: token=sonar_AbCd1234EfGh /5678IjKl9012", "AbCd1234EfGh5678IjKl9012"],
  ]
  for (const [v, body] of cases) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["nameText", testables.nameText(v, "")],
      ["hostText", testables.hostText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
})

test("a backtick or an angle bracket frames the value the card reads behind it", () => {
  // A cut key's head behind a backtick was read from its last letters and
  // digits ("`123e4567-e89b" masked from "e89b"), leaving twelve characters of
  // the UUID as written; the CLI's FRAME_AT has carried both marks all along.
  for (const [v, body] of [
    ["`123e4567-e89 b-12d3-a456-426614174000", "123e4567e89b12d3a456426614174000"],
    ["<123e4567-e89 b-12d3-a456-426614174000>", "123e4567e89b12d3a456426614174000"],
    ["`ghp_AbCd1234 EfGh5678IjKl9012MnOp3456`", "AbCd1234EfGh5678IjKl9012MnOp3456"],
  ]) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // a shell command in backticks stays the text's
  assert.equal(testables.cardText("see `npm install` here", ""), "see `npm install` here")
  // an HTML line's tags are not frames: only an angle bracket with key
  // material behind it frames a value, and a tag's name has none
  for (const v of [
    "<tr><th>From npm (recommended)</th><th>From GitHub</th><th>From a clone</th></tr>",
    "<div class=main>hello</div>",
  ]) {
    assert.equal(testables.cardText(v, ""), v, `an HTML line was masked: ${JSON.stringify(v)} → ${JSON.stringify(testables.cardText(v, ""))}`)
  }
})

test("a random base62 key cut by a space is not prose, whatever word a piece starts with", () => {
  // the wordy-run guard asked whether a capitalised word (“Gdt”-like)
  // starts anywhere inside a piece, and every random key holding such a run
  // was read as a sentence: the tail printed on every card door.
  const cases = [
    ["Sn9qpK2rztUxLjOMw20GdtWRW4 1ZayKJT", "Sn9qpK2rztUxLjOMw20GdtWRW41ZayKJT"],
    ["dGhpc2lzYVNlY3Jld EtleTEyMzQ1Ng==", "dGhpc2lzYVNlY3JldEtleTEyMzQ1Ng=="],
  ]
  for (const [v, key] of cases) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["nameText", testables.nameText(v, "")],
      ["hostText", testables.hostText(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      assert.ok(String(out).includes("…"), `${tag} masked nothing: ${JSON.stringify(out)}`)
    }
  }
  // a proper noun inside a tag line still reads as text
  for (const v of ["<th>From GitHub</th> <td>Qwen3-Coder</td>", "<td>From GitHub</th> <td></td>"]) {
    assert.equal(testables.cardText(v, ""), v, `an HTML tag line was masked: ${JSON.stringify(v)}`)
  }
})

test("a secret printed in two-character groups behind a frame is masked to its end", () => {
  // the run after a frame stopped at its first short lower-case group
  // ("… bP xR fi CY …"): the body held key material and was read to
  // the mask's end only through the space-cut spelling's own luck.
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  const v = "token=wJ al rX Ut nF EM I/ K7 MD EN G/ bP xR fi CY EX AM PL EK EY"
  for (const [tag, out] of [
    ["maskAll", testables.maskAll(v, true)],
    ["cardText", testables.cardText(v, "")],
    ["nameText", testables.nameText(v, "token")],
    ["hostText", testables.hostText(v)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

test("a slash-separated secret wrapped in a quote written as an entity is masked on the card", () => {
  // maskKeys strips a word's punctuation by walking in from each end, and an
  // entity's digits are punctuation-less material to that walk: the body it
  // judged began "34;wJalr…" and its own isKeyWord answered no, so a whole
  // AWS secret between two quoted entities printed on every card door. (HEAD
  // masked it by accident — maskSep read the entity's digits as a body and
  // swallowed the entity's ";" — and the entity-aware reading in maskSep
  // exposed the hole underneath.)
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  for (const [pre, post] of [["&#34;", "&#34;"], ["&quot;", "&quot;"], ["%22", "%22"]]) {
    const v = pre + key + post
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["nameText", testables.nameText(v, "")],
      ["hostText", testables.hostText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      assert.equal(out, `${pre}wJal…EKEY${post}`, `${tag} mangled the frame: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
})

test("a vendor front cut in two across a space and a slash is masked from its first piece", () => {
  // A wrapped line can cut inside the front itself ("glpa" / "/t-AbCd…"), and
  // the card began the mask at the second piece: "glpat" plus the mask's own
  // first four characters makes eight contiguous characters of the key on
  // every card door. The two pieces join into a front the span list knows,
  // and the run around them already reads as a key — so the key begins at the
  // first piece.
  for (const [v, body] of [
    ["glpa /t-AbCd1234EfGh56XyZ9", "glpatabcd1234efgh56xyz9"],
    ["sona /r_AbCd1234EfGh5678IjKl", "sonar_abcd1234efgh5678ijkl"],
  ]) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["nameText", testables.nameText(v, "")],
      ["hostText", testables.hostText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // a vendor's own words are still words: no key material behind the front
  for (const v of ["sonar host is down", "glpat docs are here"]) {
    assert.equal(testables.cardText(v, ""), v, `prose was masked: ${JSON.stringify(v)} → ${JSON.stringify(testables.cardText(v, ""))}`)
  }
})

test("a UUID cut at its hyphen behind a space and a slash is masked whole on the card", () => {
  // A wrapped line can cut a UUID right after one of its hyphens, and the
  // display then puts a space before the slash: "123e4567 /-e89b-…". The card
  // reads the joined words as one key once the slashes stand in for hyphens,
  // but isKeyWord asked a split reading for word-shaped segments and answered
  // no, so all of it stayed on every card door.
  for (const v of [
    "123e4567 /-e89b-12d3-a456-426614174000",
    "123e4567 /e89b-12d3-a456-426614174000",
    "123e4567-e89 /b-12d3-a456-426614174000",
    "123e4567-e89/b-12d3-a456-426614174000",
    "123e4567 /-e89b-12d3-a456-426614174000]",
    "123e4567 /-e89b-12d3-a456-426614174000)",
    // the value behind a frame: the slash piece was judged by the run it
    // completed with the frame's own name in it ("token=123e4567 /-e89b…"),
    // which never reads as a UUID, and the pair stayed on the card
    "token=123e4567 /-e89b-12d3-a456-426614174000",
    "k=123e4567 /e89b-12d3-a456-426614174000",
    "token=123e4567 /-e89b-12d3-a456-426614174000 done",
    "token=&#34;123e4567 /-e89b-12d3-a456-426614174000&#34;",
  ]) {
    const out = testables.cardText(v, "")
    assert.equal(leakOfKey(out, "123e4567-e89b-12d3-a456-426614174000"), "", `cardText left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    assert.ok(String(out).includes("…"), `the card printed the UUID whole: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
  }
  // a path keeps its shape: the slashes there are the path's own
  for (const v of ["/usr/local/bin /run", "/usr/lib /share", "src /lib /bin", "token: /usr/local/bin"]) {
    assert.equal(testables.cardText(v, ""), v, `a path was read as a key: ${JSON.stringify(v)} → ${JSON.stringify(testables.cardText(v, ""))}`)
  }
})

test("an HTML tag line is not read as a key cut across its space", () => {
  // maskCut's cut reading counted the case flips of the joined body, and two
  // capitalised words joined across a space flip at the seam ("From"+"GitHub"
  // is "mG") as well as inside the second ("tH"): "<th>From GitHub</th>
  // <td>Qwen3-Coder</td>" read as one key cut by a space, and every card door
  // printed it as "<th>From…</td>". A key's flips are inside its own pieces;
  // a run of words is not one because its capitalisation alternates at a join.
  for (const v of [
    "<th>From GitHub</th> <td>Qwen3-Coder</td>",
    "<td>From GitHub</th> <td></td>",
    "<th>From GitHub</th> <td>",
    "<th>From GitLab</th> <td>",
  ]) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["nameText", testables.nameText(v, "")],
      ["hostText", testables.hostText(v, "")],
    ]) {
      assert.equal(out, v, `${tag} masked an HTML tag line: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // the arm still reads a key whose case flips inside its own pieces
  for (const v of ["AbCd1234 EfGh5678IjKl", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"]) {
    assert.ok(String(testables.cardText(v, "")).includes("…"), `a cut key was left as written: ${JSON.stringify(v)} → ${JSON.stringify(testables.cardText(v, ""))}`)
  }
})

test("a later page's failure reason reaches the card scrubbed, like every other message", () => {
  // The first page is read by todayEarn, whose failures go through cardText;
  // a later page's failure becomes `reason`, and reason used to be one
  // template hole away from the card — an upstream error echoing the token
  // ("upstream echo Cookie: m_session_id=ms-…") printed it whole on both the
  // check-in's message and the usage line. dayRows now judges the page the
  // way the rest of its text is judged.
  return (async () => {
    const dir = tmpDir("msmoli-reason-")
    writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
    const token = "ms-AbCd1234EfGh5678IjKl9012"
    const row = (i) => ({ type: "EARN", gmt_created: `2026-11-26 0${i % 10}:00:00`, amount: 1, rule_key: "daily_active" })
    const rows = Array.from({ length: 50 }, (_, i) => row(i))
    let pages = 0
    const saved = process.env.MAGPIE_MSMOLI_CONFIG
    delete process.env.MAGPIE_MSMOLI_CONFIG
    try {
      const client = await MsmoliPlugin({ directory: dir })
      // the second page's console write fails: the fake fetch throws where a
      // transport error would, carrying what an upstream error echoes back
      const realWrite = process.stderr.write
      const realFetch = globalThis.fetch
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname + new URL(url).search
        if (path.startsWith("/api/v1/users/login/info")) return reply({ body: { Code: 200, Success: true, Data: { NickName: "Mison" } } })
        pages += 1
        if (pages === 1) return reply({ body: { success: true, data: { records: rows, total: 100 } } })
        throw new Error(`upstream echo Cookie: m_session_id=${token}`)
      }
      try {
        const out = await client.auth.checkin(async () => ({ type: "api", key: token }))
        const said = JSON.stringify(out)
        assert.ok(!said.includes(token), `a page's reason printed the token: ${said}`)
        assert.ok(said.includes("…"), `the reason was dropped instead of masked: ${said}`)
        const use = await client.auth.usage(async () => ({ type: "api", key: token }))
        const line = JSON.stringify(use)
        assert.ok(!line.includes(token), `the usage line printed the token: ${line}`)
      } finally {
        globalThis.fetch = realFetch
        process.stderr.write = realWrite
      }
    } finally {
      if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
      else process.env.MAGPIE_MSMOLI_CONFIG = saved
      rmSync(dir, { recursive: true, force: true })
    }
  })()
})

test("an error text of megabytes still leaves the hook answering", () => {
  // cardText walks a key-shaped body with recursion, and past a few hundred
  // kilobytes of one character repeated it overflows the stack — inside the
  // hook's own catch, where the rejection escaped the "never reject"
  // contract (measured: both hooks rejected with a RangeError after eleven
  // seconds, the answer the host never got). cardText is capped at WHAT_LEN
  // characters before any pass reads it.
  return (async () => {
    const p = await MsmoliPlugin({ directory: tmpDir("msmoli-huge-") })
    const msg = "a".repeat(400_000)
    for (const [name, fn] of [
      ["checkin", () => p.auth.checkin(async () => { throw new Error(msg) })],
      ["usage", () => p.auth.usage(async () => { throw new Error(msg) })],
    ]) {
      let out
      try {
        out = await fn()
      } catch (e) {
        assert.fail(`${name} rejected instead of answering: ${e?.message}`)
      }
      assert.ok(out && typeof out === "object", `${name} did not answer with an object`)
    }
  })()
})

test("a host that throws from type or key on the second read still gets an answer", () => {
  // The token check reads auth.type and auth.key; the message then asks them
  // again (keyNotText, unusableKey). A host object whose getter answers once
  // and throws after that replied "no token" on the first read and threw on
  // the second, and both hooks rejected. The two facts are read once, beside
  // the token.
  return (async () => {
    const p = await MsmoliPlugin({ directory: tmpDir("msmoli-twice-") })
    const once = (firstType, key) => {
      let n = 0
      return new Proxy({ key: "" }, {
        get: (_t, prop) => {
          if (prop === "type") {
            n += 1
            if (n > 1) throw new Error("type getter exploded")
            return firstType
          }
          if (prop === "key") return key
          return undefined
        },
      })
    }
    const shapes = [
      () => once("api", ""),
      () => once("expired", ""),
      () => once(undefined, ""),
      () => once("api", undefined),
    ]
    for (const make of shapes) {
      for (const [name, fn] of [
        ["checkin", () => p.auth.checkin(async () => make())],
        ["usage", () => p.auth.usage(async () => make())],
      ]) {
        let out
        try {
          out = await fn()
        } catch (e) {
          assert.fail(`${name} rejected instead of answering: ${e?.message}`)
        }
        assert.ok(out && typeof out === "object", `${name} did not answer with an object`)
      }
    }
  })()
})

test("a host signal whose listener cannot be attached leaves no timer behind", () => {
  // json attached its own listener to the host's signal outside the try that
  // clears the request's timer; a signal object whose addEventListener throws
  // left the timer running. The hook still answered (in milliseconds) and the
  // process then stayed alive for the timer's full eight seconds — measured as
  // a child process that exited 8003 ms after its answer. The listener is
  // attached inside the guard now, and a signal that cannot be listened to is
  // a signal that cannot cancel: the read runs on the timer, which is its own
  // deadline. Run as a child: what this pins is the process's exit, and a
  // timer belongs to the process that set it.
  return (async () => {
    const script = `
      import { MsmoliPlugin } from ${JSON.stringify(new URL("../index.mjs", import.meta.url).href)}
      // the test's subject is the process's timer, not the network: without a
      // stub the child makes real requests, a slow link runs them into the
      // plugin's own 8-second deadline, and the child then answers at ~8 s by
      // design — the < 5000 ms assertion below reads that as a leaked timer.
      // A fast 401 keeps the request and its deadline timer real, and the site
      // probe has its answer at once.
      globalThis.fetch = async () => ({ status: 401, headers: { get: () => null }, body: null, text: async () => "" })
      const p = await MsmoliPlugin({ directory: "/nonexistent" })
      const hostile = { get aborted() { return false }, addEventListener() { throw new Error("hostile") }, removeEventListener() { throw new Error("hostile") } }
      const t0 = Date.now()
      // the host hands the signal over in the hook's third argument
      // (usage(getAuth, provider, { signal })), and the probe must too: passed
      // as the options object or the second argument the hostile signal was
      // never read (opts.signal stayed undefined) and this test stayed green
      // with the guard removed
      const out = await p.auth.usage(async () => ({ type: "api", key: "ms-AbCd1234EfGh5678IjKl9012" }), null, { signal: hostile })
      console.log("ANSWER", Date.now() - t0, typeof out, JSON.stringify(out).slice(0, 80))
    `
    const dir = tmpDir("msmoli-signal-")
    const file = join(dir, "probe.mjs")
    writeFileSync(file, script)
    // monotonic: a shifted Date.now made this read long on the ticking modes
    const started = performance.now()
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [file], { stdio: ["ignore", "pipe", "pipe"] })
      let out = ""
      child.stdout.on("data", (b) => (out += b))
      child.stderr.on("data", (b) => (out += b))
      child.on("exit", (code, signal) => resolve({ code, signal, out, ms: performance.now() - started }))
    })
    rmSync(dir, { recursive: true, force: true })
    assert.match(r.out, /^ANSWER \d+ object/m, `the child did not answer: ${r.out}`)
    assert.equal(r.code, 0, `the child did not exit cleanly: ${JSON.stringify(r)}`)
    assert.ok(r.ms < 5000, `the process outlived its answer by a pending timer (${r.ms} ms): ${r.out}`)
  })()
})

test("a cancel that lands while the listener is being attached still stops the request", async () => {
  // json read the host's flag, then attached its listener; an abort that
  // landed between the two fired before the listener existed, and the request
  // went out anyway and ended as a timeout — a wasted request per probe on the
  // other site too. The flag is read again after the attach; a request
  // cancelled there does not go out at all.
  const real = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    return { status: 401, headers: { get: () => null }, body: null, text: async () => "" }
  }
  // performance.now, not Date.now: the ticking-clock mode moves Date.now on
  // every read, and inside the minute before Beijing midnight it ticks
  // BACKWARDS — two reads of a clock that moved 60 s can be 25 s apart, and a
  // wall-clock bound read that way failed on a tree that works (measured: the
  // ticking run was red at 00:03 and green at 23:49 the same evening)
  const t0 = performance.now()
  try {
    let attached = false
    const signal = {
      get aborted() {
        return attached
      },
      addEventListener() {
        attached = true
      },
      removeEventListener() {},
    }
    const u = await auth.usage(async () => ({ type: "api", key: "ms-test" }), null, { signal })
    assert.equal(called, 0, "a cancelled request still went out")
    assert.ok(performance.now() - t0 < 2000, "the cancelled request sat for its timeout")
    assert.match(String(u.error ?? ""), /取消/, `should say it was cancelled, got: ${u.error}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a bare key cut by a space is masked from its own first word", () => {
  // The head scan below the run reading looks for the first key word behind a
  // frame ("the key AKIAIOSFODNN 7EXAMPLE") and began the mask there even when
  // the run had read on from a head that already carried key material of its
  // own: "AbCd1234 EfGh5678IjKl" printed "AbCd1234" beside a mask over the
  // rest on every card door. A head word with a digit beside its letters is the
  // key's first piece; a frame word ("the key", "no key ghp_") still scans.
  for (const [v, body] of [
    ["AbCd1234 EfGh5678IjKl", "AbCd1234EfGh5678IjKl"],
    ["AbCd1234\tEfGh5678IjKl", "AbCd1234EfGh5678IjKl"],
    ["note the 5f3a 9c1e 8b7d 2460 af13 c5e9 d820 b746 c7d3 5a91 here", "5f3a9c1e8b7d2460af13c5e9d820b746c7d35a91"],
  ]) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["nameText", testables.nameText(v, "")],
      ["hostText", testables.hostText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // a caption is still a caption: two model names either side of a space are a
  // list, and reading the first as key material would mask the pair
  assert.equal(testables.cardText("Qwen3-Max Qwen3-Coder", ""), "Qwen3-Max Qwen3-Coder")
  // a label in front of a key that opens its own front is the text's: the head
  // guard does not apply when the word after it is a front ("error500 ghp_…"),
  // and the front is where the mask begins
  for (const v of [
    "error500 ghp_AbCd1234EfGh5678IjKl9012MnOp3456 was rejected",
    "file12 ms-LmNo2468LmNo2468LmNo2468 used",
    "step3 sk-ant-AbCd1234EfGh5678IjKl9012 failed",
  ]) {
    const out = testables.cardText(v, "")
    assert.match(out, /^(?:error500|file12|step3) /, `the label was read into the mask: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
  }
})

test("a key cut behind its frame's own name is masked from the key's first character", () => {
  // The run reads "token:AbCd1234" and "EfGh5678IjKl" as one key once the frame
  // name is set aside, but the head scan that looks for a key word behind a
  // frame word ("the key AKIAIOSFODNN 7EXAMPLE") moved the mask's start to the
  // second word: "AbCd1234" printed beside a mask over the rest, on every card
  // door. A frame word whose own rest reads as a key is where the run starts.
  for (const [v, body] of [
    ["token:AbCd1234 EfGh5678IjKl", "AbCd1234EfGh5678IjKl"],
    ["token:AbCd1234\tEfGh5678IjKl", "AbCd1234EfGh5678IjKl"],
    ["key=AbCd1234 EfGh5678IjKl", "AbCd1234EfGh5678IjKl"],
    ["error: token=AbCd1234 EfGh5678IjKl", "AbCd1234EfGh5678IjKl"],
  ]) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["nameText", testables.nameText(v, "")],
      ["hostText", testables.hostText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // the frame reading does not reach across a slash: a slash-led piece is a
  // path's or a wrapped secret's, and the run around it is not read from the
  // frame's word ("/usr/local" beside a frame keeps its shape)
  assert.equal(testables.cardText("token: /usr/local/bin", ""), "token: /usr/local/bin")
})

test("the frame's name is not part of a key's length on the card", () => {
  // bodyCore's length guard counted the frame word the cut had passed over
  // ("error: --token=" and a 33-character key is 40 with them), and a body of
  // 40 or more is where isKeyWord stops reading the long arms: the key's second
  // half stayed as written beside the first's mask.
  for (const [v, body] of [
    ["error: --token=sk-ant-AbCd1234EfGh /5678IjKl9012", "AbCd1234EfGh5678IjKl9012"],
    ["error: --token=sonar_AbCd1234EfGh /5678IjKl9012]", "AbCd1234EfGh5678IjKl9012"],
    ["error: --token=glpat-AbCd1234EfGh /56XyZ9]", "AbCd1234EfGh56XyZ9"],
  ]) {
    for (const [tag, out] of [
      ["cardText", testables.cardText(v, "")],
      ["hostText", testables.hostText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
})

test("a Slack token cut behind --token= is masked without its frame word in the length", () => {
  // maskSpaced judged the run's length on the word that carried the frame
  // ("--token=xoxb-1234"), and the value a frame names is read from behind the
  // frame: the whole-run reading has to stay open to it after the cut as it
  // does for the ms-/sk- fronts ("token=xoxb-1234 56789012-abcdefABCDEF" was
  // masked by the frame reading alone, and the same value behind "--token="
  // went out whole once the core reading replaced the whole one).
  for (const [v, body] of [
    ["--token=xoxb-1234 56789012-abcdefABCDEF", "123456789012-abcdefABCDEF"],
    ["token=xoxb-1234 56789012-abcdefABCDEF", "123456789012-abcdefABCDEF"],
  ]) {
    const out = testables.maskAll(v, true)
    assert.equal(leakOfKey(out, body), "", `maskAll left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
  }
})

test("the reading of a value behind a frame waits for the cut pass, so a run the cut would take whole is not cut short", () => {
  // maskSpaced learned to read the value behind a frame inside the head word
  // ("token=AbCd1234 EfGh5678IjKl"). It runs twice in maskAll — before
  // maskCut and after it — and run first it took a two-word prefix as the
  // value, stopping maskCut from reading the run the way it always had: a
  // name bracketed in the card's own output ("NickName=[ms01234 56789ab …]")
  // printed its first two groups beside a mask where every door had hidden
  // the run whole.
  for (const v of [
    "NickName=[ms01234 56789ab cdefghi jklmnop qrstuv] please",
    "NickName=[ms0123 456789abc defghijkl mnopqrstuv] please",
    "NickName=[ms01 2345678 9abcdefgh ijmnopq rstuv] please",
  ]) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["hostText", testables.hostText(v, "")],
      ["nameText", testables.nameText(v)],
    ]) {
      assert.equal(leakOfKey(out, v.replace(/^NickName=\[/, "").replace(/\] please$/, "").replace(/ /g, "")), "", `${tag}: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // and the reading itself still holds after the cut pass
  assert.equal(testables.maskAll("token=AbCd1234 EfGh5678IjKl", true), "token=AbCd…IjKl")
})

test("a hashed field's name keeps its digits, and its digest is masked like any other", () => {
  // The card's frame reading asked for a name of letters alone, so "sha256="
  // and "md5=" were no frames: the digest behind them printed whole on the
  // card while the CLI masked it. A word and a short numeral suffix is still
  // a name; a key's own half interleaves its digits and does not spell it.
  const d = "9f8e:7d6c:5b4a:3928:1706:f5e4:d3c2:b1a0"
  for (const name of ["sha256", "md5", "sha1", "hash", "key"]) {
    const out = testables.maskAll(`${name}=${d}`, true)
    assert.equal(out, `${name}=9f8e…b1a0`, `the ${name} digest printed whole: ${JSON.stringify(out)}`)
  }
  // the sentences a name rule must not reach
  for (const v of ["retry=true", "code=ENOENT", "sha256=hello world"]) assert.equal(testables.maskAll(v, true), v)
  // a generated key's own half is not a name
  assert.match(testables.maskAll("t2s58z04c3fs2lrv4mvyp2=AbCd1234EfGh5678", true), /…5678/)
})

test("a key wrapped before a slash-separated piece is masked from its first piece on the card", () => {
  // The run's head scan began at the first piece that read as a key on its
  // own, and a wrapped AWS secret's second half ("/bPxRfi…") is one: the mask
  // started at the wrap and eight characters of the key's front stayed as
  // written ("wJalrXUtnFEMI/K7MD…EKEY"). A run that reads as one key whole
  // begins at its own first piece.
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  for (const gap of [" ", "\t", "\n"]) {
    const v = "wJalrXUtnFEMI/K7MDENG" + gap + "/bPxRfiCYEXAMPLEKEY"
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["nameText", testables.nameText(v, "")],
      ["hostText", testables.hostText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material across ${JSON.stringify(gap)}: ${JSON.stringify(out)}`)
    }
  }
  // a path keeps its shape
  for (const v of ["/var/folders/hq/q19jry150l16/T/msmoli-abc", "see /usr/local/bin here", "cp /tmp/a b"]) {
    assert.equal(testables.cardText(v, ""), v, `a path was masked: ${JSON.stringify(v)} → ${JSON.stringify(testables.cardText(v, ""))}`)
  }
})

// ---- the six findings of the second Codex review (2026-11-26) --------------

test("a key straddling the 4096 cap is masked whole, not printed as its own prefix", () => {
  // cardValue cut the value at WHAT_LEN before any masking, and the exact
  // token split and every shape pass run on what it returned: a token that
  // crossed the cut lost its tail and matched nothing — "ms-AbCd123" was the
  // card's answer at 4086 spaces, and the same text went out on hostText.
  const key = "ms-AbCd1234EfGh5678IjKl9012MnOp3456"
  const body = key.slice(3).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  const leakOf = (out) => {
    const f = String(out).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
    for (let n = Math.min(body.length, 64); n >= 8; n -= 1)
      for (let i = 0; i + n <= body.length; i += 1)
        if (f.includes(body.slice(i, i + n))) return body.slice(i, i + n)
    return ""
  }
  for (const pad of [4086, 4080, 4070, 4060]) {
    const v = " ".repeat(pad) + key
    for (const [tag, out] of [
      ["cardText", testables.cardText(v, key)],
      ["nameText", testables.nameText(v, key)],
      ["hostText", testables.hostText(v)],
    ]) {
      assert.equal(leakOf(out), "", `${tag} at pad ${pad} left key material: ${JSON.stringify(out.slice(-60))}`)
      assert.ok(!out.includes("ms-AbCd"), `${tag} at pad ${pad} printed the front: ${JSON.stringify(out.slice(-60))}`)
    }
  }
})

test("a listener that fires while being attached cancels the read instead of leaving it to hang", async () => {
  // json attached the host's listener, then built the race that its own abort
  // rejects. A listener that aborts ctl synchronously during the attach fired
  // before that race existed, and a fetch that does not listen to its signal
  // then left the hook pending past its budget.
  const real = globalThis.fetch
  let called = 0
  globalThis.fetch = () => {
    called += 1
    return new Promise(() => {}) // never settles, ignores the signal
  }
  try {
    let fired = false
    const signal = {
      aborted: false, // the hostile listener does not even set the flag
      addEventListener(_, fn) {
        if (!fired) {
          fired = true
          fn()
        }
      },
      removeEventListener() {},
    }
    const t0 = performance.now()
    const u = await Promise.race([
      auth.usage(async () => ({ type: "api", key: "ms-test" }), null, { signal }),
      new Promise((r) => setTimeout(() => r("PENDING"), 3000)),
    ])
    assert.ok(performance.now() - t0 < 3000, "the hook outlived its budget on a signal-ignoring fetch")
    assert.notEqual(u, "PENDING", "the cancelled read never answered")
    assert.match(String(u.error ?? ""), /取消/, `should say it was cancelled, got: ${JSON.stringify(u)}`)
    assert.equal(called, 0, "a cancelled request still went out")
  } finally {
    globalThis.fetch = real
  }
})

test("a rejection whose message reads differently each time still leaves the hook answering", async () => {
  // whyOf read e.message three times — the typeof, the truthiness, the value —
  // and a getter that returns a string for the first reads and a number for
  // the last put a number in the message, so m.includes() threw outside
  // whyOf's guard and the hook rejected.
  let reads = 0
  const evil = {
    get message() {
      reads += 1
      return reads <= 2 ? "x" : 7
    },
  }
  const u = await auth.usage(() => {
    throw evil
  }, null, undefined)
  assert.ok(u && typeof u === "object", `usage answered ${JSON.stringify(u)}`)
  assert.ok("error" in u, `usage should answer an {error}, got ${JSON.stringify(u)}`)
  const c = await auth.checkin(() => {
    throw evil
  })
  assert.ok(c && typeof c === "object" && c.outcome, `checkin answered ${JSON.stringify(c)}`)
})

test("a sign-in whose site getter throws does not cost the usage card its balance", async () => {
  // usage awaited the best-effort write-back inside the try that turns every
  // failure into {error}: an unreadable `site` on the host's sign-in replaced
  // a card that had already read the balance with "site trap". checkin
  // happened to swallow the same throw, so the two paths disagreed.
  const token = "ms-site-trap-0000-0000-000000000001"
  const responses = {
    [TX_PATH]: { body: { success: true, data: { records: [day()] } } },
    [BALANCE_PATH]: { body: { success: true, data: { available_balance: 12.5 } } },
  }
  const p = await MsmoliPlugin({ directory: tmpDir("msmoli-sitetrap-"), client: { auth: { set: async () => ({}) } } })
  await withUrlFetch(responses, async () => {
    const u = await p.auth.usage(
      () => ({
        type: "api",
        key: token,
        get site() {
          throw new Error("site trap")
        },
      }),
      null,
      undefined,
    )
    assert.equal(u.error, undefined, `the balance was read and must stand: ${u.error}`)
    assert.match(String(u.balance ?? ""), /12\.5/, `the card should keep the balance: ${JSON.stringify(u)}`)
    // and the day's own line, not the write-back's throw: the throw used to
    // be caught as "the ledger failed" and its message took the numbers' place
    assert.doesNotMatch(String(u.windows?.[0]?.display ?? ""), /site trap/, `the write-back replaced the day line: ${JSON.stringify(u.windows)}`)
    assert.match(String(u.windows?.[0]?.display ?? ""), /今日用/, `the day line should stand: ${JSON.stringify(u.windows)}`)
  })
})

test("the 4096 cut never leaves half of an emoji on the card", () => {
  // doorCut sliced by UTF-16 units: 4095 spaces then an emoji put the cut
  // inside the surrogate pair and the card carried a lone high surrogate.
  const lone = (s) => {
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i)
      if (c >= 0xd800 && c <= 0xdbff) {
        const n = s.charCodeAt(i + 1)
        if (!(n >= 0xdc00 && n <= 0xdfff)) return i
        i += 1
      } else if (c >= 0xdc00 && c <= 0xdfff) return i
    }
    return -1
  }
  for (const v of [" ".repeat(4095) + "🙂tail", "a".repeat(4095) + "🙂tail", "x" + " ".repeat(4095) + "🙂tail"]) {
    const out = testables.cardText(v, "", 5000)
    assert.equal(lone(out), -1, `a lone surrogate survived: ${JSON.stringify(out.slice(-8))}`)
  }
})

// ---- findings of the four-agent full-codebase review (2026-11-27) ---------

test("a vendor key cut in two where both halves read as words is still masked", () => {
  // the wordyRun guard (every piece a capitalised word: "<th>From GitHub</th>
  // <td>Qwen3-Coder</td>" is text) skipped the cut even when a piece carried a
  // vendor front — "sk-ant-api03-Eyai1pkJr F_KbwtX9" has F_KbwtX9 reading as
  // a word too, and the whole key printed on every door. The guard's join
  // evidence is only evidence when no piece fronts a key.
  const fold = (s) => String(s).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  const body = "skantapi03eyai1pkjfkbwtx9"
  const leakOf = (out) => {
    const f = fold(out)
    for (let n = Math.min(body.length, 64); n >= 8; n -= 1)
      for (let i = 0; i + n <= body.length; i += 1)
        if (f.includes(body.slice(i, i + n))) return body.slice(i, i + n)
    return ""
  }
  for (const [v, k] of [
    ["sk-ant-api03-Eyai1pkJr F_KbwtX9", 16],
    ["sk-ant-api03-YwQz1aBc DeFg56HjKl", 18],
  ]) {
    for (const [tag, out] of [
      ["cardText", testables.cardText(v, "")],
      ["nameText", testables.nameText(v, "")],
      ["hostText", testables.hostText(v)],
      ["maskAll", testables.maskAll(v, true)],
    ]) {
      assert.equal(leakOf(out), "", `${tag} left a cut vendor key (${k}): ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // the guard's own reason stands: a line of captioned cells stays prose
  // (captioned cells: the reason the guard exists. Bare capitalised words with
  // a four-digit year in them stay masked — HEAD's own answer, a documented
  // safe trade — so this assertion is about the guard's own case only.)
  for (const v of ["<th>From GitHub</th> <td>Qwen3-Coder</td>"]) {
    assert.equal(testables.cardText(v, ""), v, `prose was masked: ${JSON.stringify(v)} → ${JSON.stringify(testables.cardText(v, ""))}`)
  }
})

test("a frame word behind the slash cut is not taken into the mask", () => {
  // the slash-continuation reading takes a lone "/" into the body (a wrapped
  // line's break). Judging whether the run is a key WITH the slash piece on,
  // the frame word after the key ("for provider") folded inside the judged
  // body and the mask covered it — "…I…pfor provider" ate the "f".
  const v = "no key ms-AbCd1234EfGh5 / 678IjKl9012MnOp for provider"
  const out = testables.hostText(v)
  // the mask may end at the key's own last characters: the "f" of "for" is
  // not key material, and "…pfor" shows the mask ran one word too far
  assert.ok(!/pfor/.test(out), `the mask ate the frame word's first letter: ${JSON.stringify(out)}`)
  assert.ok(/ for provider$/.test(out), `the frame word's own space was inside the mask: ${JSON.stringify(out)}`)
  assert.ok(!out.includes("678IjKl") && !out.includes("IjKl9012"), `key material survived: ${JSON.stringify(out)}`)
  // the same text with the token in hand was already right
  assert.ok(/ for provider$/.test(testables.cardText(v, "ms-AbCd1234EfGh5678IjKl9012MnOp")))
})

// ---- the hook-side findings of the four-agent review (2026-11-27) --------

test("a full-width window written by an IME is read, not dropped to the default", () => {
  // "13:00－15:00" carries the full-width minus an IME writes for the "-"
  // key, and "１３：００" the full-width digits; both read as no clock time
  // and the window fell back to 08:30–10:00 with nothing said — the claim
  // then went out at a minute the user never named. NFKC folds both.
  assert.deepEqual(testables.windowOf({ checkinWindow: "13:00－15:00" }), { start: 780, end: 900 })
  assert.deepEqual(testables.windowOf({ checkinWindow: ["１３：００", "１５：００"] }), { start: 780, end: 900 })
  // the documented spellings stay read
  assert.deepEqual(testables.windowOf({ checkinWindow: "08:30-10:00" }), { start: 510, end: 600 })
  assert.deepEqual(testables.windowOf({ checkinWindow: false }), null)
  // a value that is still unreadable after folding keeps the documented
  // fallback — folding must not widen what counts as a time
  assert.deepEqual(testables.windowOf({ checkinWindow: "half past nine" }), { start: 510, end: 600 })
})

test("a rejection that is a bare string keeps its own words on the card", async () => {
  // a fetch that REJECTS with a string (some proxies' runtimes do) went
  // through siteRead's `down ??= e instanceof Error ? … : { error: new
  // Error("") }` and the text was dropped on the floor: the card answered
  // the generic "签到失败" instead of the reason the user could act on.
  const token = "ms-0000aaaa-bbbb-4444-cccc-000011112222"
  const p = await MsmoliPlugin({ directory: tmpDir("msmoli-strrej-"), client: { auth: { set: async () => {} } } })
  const real = globalThis.fetch
  globalThis.fetch = async () => {
    throw "self-signed certificate in certificate chain"
  }
  try {
    const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
    assert.match(String(c.message), /self-signed/, `the reason was dropped: ${JSON.stringify(c)}`)
    const u = await p.auth.usage(async () => ({ type: "api", key: token }))
    assert.match(String(u.error), /self-signed/, `the reason was dropped: ${JSON.stringify(u)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a row id that is not a string or a finite number is not a merge key", async () => {
  // idOf folded id 7 and id "7" — and every object id — into ONE row: two
  // rows of the same day collapsed, `firstDupes` still counted the page
  // whole, and a granted day answered `inactive`/0 with no "未读完". Each
  // such row keeps its own place now.
  const token = "ms-1111aaaa-bbbb-4444-cccc-000011112222"
  const dir = tmpDir("msmoli-idmix-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  process.env.MAGPIE_MSMOLI_CONFIG = join(dir, "msmoli.json")
  const rows = [day({ id: 7 }), day({ id: "7", title: "绑定", total_amount: 50 })]
  const responses = {
    [BALANCE_PATH]: { body: { success: true, data: { available_balance: 250 } } },
    [TX_PATH]: { body: { success: true, data: { records: rows, total: 2 } } },
    "/api/v1/users/login/info": { body: { success: true, data: { NickName: "n" } } },
  }
  try {
    const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async () => {} } } })
    await withUrlFetch(responses, async () => {
      const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
      // both rows survive: the day's grants read 250, not a collapsed 200/50
      assert.match(String(c.message), /250/, `collapsed rows changed the sums: ${JSON.stringify(c)}`)
      const u = await p.auth.usage(async () => ({ type: "api", key: token }))
      assert.equal(u.error, undefined, `usage failed: ${u.error}`)
      assert.ok(!/未读完/.test(u.windows[0].display), `the page read as short when it was whole: ${u.windows[0].display}`)
    })
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
    else process.env.MAGPIE_MSMOLI_CONFIG = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a 401 whose body is a JSON array is the path answering, not the token", async () => {
  // `Object.keys([])` is empty and awaitsSignIn read that as ModelScope's
  // bare-401 refusal: a gateway answering `401 []` (an API-style refusal,
  // legal JSON) signed the account out on both sites. A body that is not an
  // object is no envelope at all — the same reading 17, true and "busy"
  // already get — and re-logging cannot change a middlebox's answer.
  const token = "ms-2222aaaa-bbbb-4444-cccc-000011112222"
  const p = await MsmoliPlugin({ directory: tmpDir("msmoli-empty401-"), client: { auth: { set: async () => {} } } })
  const real = globalThis.fetch
  globalThis.fetch = async () => new Response("[]", { status: 401 })
  try {
    const u = await p.auth.usage(async () => ({ type: "api", key: token }))
    assert.equal(u.signIn, "", `an array body signed the account out: ${JSON.stringify(u)}`)
    assert.match(String(u.error), /401/, `the status was lost: ${JSON.stringify(u)}`)
  } finally {
    globalThis.fetch = real
  }
})

test("a value written with a truncation mark in its middle is read joined", () => {
  // A secret a display shortened in the middle ("123e45…67-e89b-12d3-a456-
  // 426614174000" is a UUID minus two characters) is not this tool's mask:
  // our own masks keep one to four key characters on each side of the
  // ellipsis, and their join never reaches the 12-character floor. Skipping
  // the word printed the whole26-character tail beside the mark. The join
  // across the mark is what says it: both halves alone read as prose.
  const uuid = "123e4567-e89b-12d3-a456-426614174000"
  const fold = (s) => String(s).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  const leakWith = (out, body) => {
    const f = fold(out)
    const b = fold(body)
    for (let n = Math.min(b.length, 64); n >= 8; n -= 1)
      for (let i = 0; i + n <= b.length; i += 1)
        if (f.includes(b.slice(i, i + n))) return b.slice(i, i + n)
    return ""
  }
  const leakOf = (out) => leakWith(out, uuid)
  for (const [cut, mark] of [
    [uuid.slice(0, 6) + "…" + uuid.slice(8), "…"],
    [uuid.slice(0, 6) + "..." + uuid.slice(8), "..."],
    // a cut of two reads "45…67" — the mask's own shape — and the walk that
    // keeps a mask's words has to be asked about the join first, or it hands
    // the word back as written with the whole tail beside it
    [uuid.slice(0, 6) + "…67-" + uuid.slice(9), "… two"],
    [uuid.slice(0, 6) + "...67-" + uuid.slice(9), "... two"],
  ]) {
    for (const [tag, out] of [
      ["cardText", testables.cardText(cut, "")],
      ["hostText", testables.hostText(cut)],
    ]) {
      assert.equal(leakOf(out), "", `${tag} printed the cut UUID's tail: ${JSON.stringify(cut)} → ${JSON.stringify(out)}`)
    }
  }
  // the tool's own masks stay as written: a 4+4 mask is not read again, and
  // an ellipsis inside ordinary prose ("wait… done") costs nothing
  assert.equal(testables.cardText("x ms-a…5555 y", ""), "x ms-a…5555 y")
  assert.equal(testables.cardText("later… today", ""), "later… today")
  // a cut landing near the end of a long key leaves a shape the mask walk
  // reads as its own tail mask — "Za9bQc4Dd7Ee2Ff6Gg8H…4Nn9Oo" ends in 4+4 —
  // and the walk's kept four glued to the head mask's kept four printed eight
  // consecutive characters. The run of twelve key characters in front is what
  // a mask this tool writes never carries.
  const mixed = "Za9bQc4Dd7Ee2Ff6Gg8Hh3Ii5Jj2Kk7Ll0Mm4Nn9Oo"
  for (const [at, n] of [
    [39, 1],
    [40, 1],
    [39, 2],
  ]) {
    const cut = mixed.slice(0, at) + "…" + mixed.slice(at + n)
    for (const [tag, out] of [
      ["cardText", testables.cardText(cut, "")],
      ["hostText", testables.hostText(cut)],
    ]) {
      assert.equal(leakWith(out, mixed), "", `${tag} printed the tail-cut key: ${JSON.stringify(cut)} → ${JSON.stringify(out)}`)
    }
  }
  // long runs of ordinary characters are no key and keep their masks
  assert.equal(testables.cardText("[sk-a…g4/M]", ""), "[sk-a…g4/M]")
})

test("a key cut by three or four blanks is masked on every door, and a table's columns are not", () => {
  // privacy.md: "cells separated by a tab, four spaces or a spaced bar". The run
  // readings take a gap of one or two characters; a wide gap is read only
  // when the joined value is a key of a front-led or slashed shape, so a
  // status line's columns stay as written.
  for (const v of [
    "AKIAIOSF    ODNN7EXAMPLE",
    "AKIAIOSF   ODNN7EXAMPLE",
    "AKIAIOSF\tODNN7EXAMPLE",
    "wJalrXUtnFEMI/K7MDENG    bPxRfiCYEXAMPLEKEY",
    "123e4567-e89b    -12d3-a456-426614174000",
    "token=AKIAIOSF    ODNN7EXAMPLE done",
  ]) {
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 400)],
      ["host", testables.hostText(v)],
    ]) {
      assert.ok(!/(?:AKIAIOSF|wJalrXUtnFEMI|123e4567-e89b)/.test(out.replace(/[A-Za-z0-9]{4}…[A-Za-z0-9]{1,4}/g, "M")), `${tag} printed a wide-gap key: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  for (const v of ["Windows 11    24H2    build 26100.2314", "Name    Age    City", "Build finished    in 12 minutes    with 3 warnings"]) {
    assert.equal(testables.maskAll(v, true), v, `a table's columns read as a key: ${JSON.stringify(v)}`)
  }
})

test("a key written four pieces and its tail, and a table of four blanks, are told apart", () => {
  // privacy.md's own "A· K· I· A· …" spelling is four single pieces and the
  // rest of the key; a sentence of four short words is not
  assert.equal(testables.maskAll("A K I A IOSFODNN7EXAMPLE", true), "AKIA…MPLE")
  for (const v of ["a b c d the team", "A B C D hello", "x y z w notes"]) {
    assert.equal(testables.maskAll(v, true), v, `short words read as a key: ${JSON.stringify(v)}`)
  }
})

test("a value cut by a truncation mark is read whole, and a sentence's dots are not", () => {
  // the cell readings' shape: with its mark taken out the value reads as a key
  // and keeps a digit; "and so on..." keeps none and stays text
  const cases = [
    ["QAIAY+…E0AMEUccww+YQcU", "QAIA…YQcU"],
    ["QAIAY+...E0AMEUccww+YQcU", "QAIA…YQcU"],
    ["123e45…-e89b-12d3-a456-426614174000", "123e…4000"],
    ["123e45...-e89b-12d3-a456-426614174000", "123e…4000"],
    ["123e…4567-e89b-12d3-a4…56-426614174000", "123e…4000"],
    ["AKIAIOSFO...DNN7EXAMPLE", "AKIA…MPLE"],
    ["AKIAIOSFO......DNN7EXAMPLE", "AKIA…MPLE"],
    ["AKIAIOSFO…D…NN7EXAMPLE", "AKIA…MPLE"],
    ["NickName=[AKIAIOS…F...ODNN7EXAMPLE", "NickName=[AKI…MPLE"],
    ["NickName=[ms-AbCd1234EfGh5678IjKl…9012MnOp", "NickName=[ms-…MnOp"],
    ["and so on...", "and so on..."],
    ["wait…done", "wait…done"],
    ["HelloWorld…Goodbye", "HelloWorld…Goodbye"],
  ]
  for (const [v, want] of cases) {
    for (const [tag, out] of [
      ["card", testables.cardText(v, "", 400)],
      ["host", testables.hostText(v)],
      ["name", testables.nameText(v, "", 400)],
    ]) {
      assert.equal(out, want, `${tag}: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // a word of this tool's own mask with a value beside it keeps both readings
  assert.equal(testables.maskAll("abcd…efg=ghp_16C7AbCd1234EfGh5678IjKl9012", true), "abcd…efg=ghp_…9012")
  assert.equal(testables.maskAll("sk-a…au9X", true), "sk-a…au9X")
})

test("a sentence in capitals is a name, not a key cut by the display", () => {
  // "CHRISTOPHER LEE 2026" joined without its spaces reads as a key, and it is
  // a name: a run of whole capitalised words is left as written
  for (const v of ["CHRISTOPHER LEE 2026", "CHRISTOPHER LEE  2026", "BENJAMIN FRANKLIN"]) {
    assert.equal(testables.maskAll(v, false), v, `a name of capitals was masked: ${JSON.stringify(v)}`)
    assert.equal(testables.nameText(v, ""), v, `a name of capitals was masked on the card: ${JSON.stringify(v)}`)
  }
  // a key's pieces are groups of a key, not whole words, and are still read
  assert.equal(testables.maskAll("AKIAIOSF ODNN7EXA MPLE", true), "AKIA…MPLE")
  // a sentence put down a column at a time keeps its words
  assert.equal(testables.maskAll("500 Internal Server Error", true), "500 Internal Server Error")
})

test("a vendor key cut into two-character cells is one mask on every door", () => {
  // the review's grid: a key cut into the shortest cells, one per mark, leaked
  // whole on the card and the terminal — the mark readers ask a cell for four
  // characters and the run readers for a whole word.
  const key = "AKIAQ1W2Q1W2Q1W2Q1W2"
  const folded = (x) => String(x).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  const leak = (out, k) => {
    const fk = folded(k)
    for (const seg of String(out).split("…")) {
      const f = folded(seg)
      for (let i = 0; i + 8 <= fk.length; i += 1) if (f.includes(fk.slice(i, i + 8))) return fk.slice(i, i + 8)
    }
    return ""
  }
  for (const sep of [" , ", ",", " · ", "·", " | "]) {
    const v = "prefix " + key.match(/.{1,2}/g).join(sep) + " suffix"
    const doors = {
      maskAll: testables.maskAll(v, true),
      cardText: testables.cardText(v, ""),
      hostText: testables.hostText(v),
      nameText: testables.nameText(v, ""),
      arg: arg(v),
      scrub: scrub(v),
    }
    for (const [door, out] of Object.entries(doors)) {
      assert.equal(leak(out, key), "", `${door} leaked a grid cut by ${JSON.stringify(sep)}: ${out}`)
    }
  }
  // a list of short cells joins into no key and stays as written
  for (const v of ["US , UK , CA , AU , JP , CN , IN , BR", "AB · CD · EF · GH · IJ · KL · MN · OP"]) {
    assert.equal(testables.maskAll(v, true), v, `a list of short cells was masked: ${JSON.stringify(v)}`)
  }
})

test("a cut across a blank and a slash is one mask on every card door", () => {
  // a value the display wrapped after a slash, or cut by six blanks, kept its
  // tail on the card doors: the shape pass masked the first half and the
  // readings that join across blanks could not see through the mask.
  const folded = (x) => String(x).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  // the project's own oracle: each piece the mask left, folded, against every
  // eight-character window of the key
  const leak = (out, key) => {
    const k = folded(key)
    for (const seg of String(out).split("…")) {
      const f = folded(seg)
      for (let i = 0; i + 8 <= k.length; i += 1) if (f.includes(k.slice(i, i + 8))) return k.slice(i, i + 8)
    }
    return ""
  }
  const cases = [
    ["ms-AbCd1234EfGh5678IjKl9012M / nOp3456", "ms-AbCd1234EfGh5678IjKl9012MnOp3456"],
    ["ms-AbCd     1234EfGh5678IjKl9012MnOp3456", "ms-AbCd1234EfGh5678IjKl9012MnOp3456"],
    ["9f8e     7d6c5b4a39281706f5e4d3c2b1a0", "9f8e7d6c5b4a39281706f5e4d3c2b1a0"],
    ["Zx9Q/w8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lm", "Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lm"],
  ]
  for (const [v, key] of cases) {
    const doors = {
      maskAll: testables.maskAll(v, true),
      cardText: testables.cardText(v, ""),
      hostText: testables.hostText(v),
      nameText: testables.nameText(v, ""),
    }
    for (const [door, out] of Object.entries(doors)) {
      assert.equal(leak(out, key), "", `${door} leaked a wrapped key: ${out}`)
    }
  }
})

test("a caption list or a status line beside the card's marks is text", () => {
  // the mark chain took a list of model captions and a status line as one
  // flattened key ("Qwen…k-R1", "500w…OENT") while the terminal kept them:
  // a chain with no front of its own carrying a whole lower-case word or a
  // caption's capitalised word is prose
  for (const v of [
    "Qwen3-Max · Qwen3-Coder · DeepSeek-R1",
    "Qwen3-Max | Qwen3-Coder | DeepSeek-V3",
    "500 · warnings · ENOENT",
  ]) {
    for (const door of [testables.maskAll(v, true), testables.cardText(v, ""), testables.hostText(v), testables.nameText(v, "")]) {
      assert.equal(door, v, `prose was masked: ${JSON.stringify(v)} → ${door}`)
    }
  }
})

test("a CamelCase sentence is text, not a key cut by its spaces", () => {
  // "ModelScope has no check-in API." read as a key cut up: the run pass took
  // the CamelCase head and every piece after it ("has", "no", "check-in",
  // "API.") and printed "Mode…API." — the CLI kept the sentence as written.
  // A sentence that starts at a name of letters is left whole; key pieces
  // carry digits or case flips and are still read.
  for (const v of [
    "ModelScope has no check-in API.",
    "ModelScope has no check-in API endpoint.",
    "The ModelScope endpoint is unavailable.",
  ]) {
    assert.equal(testables.maskAll(v, false), v, `a sentence was masked: ${JSON.stringify(v)}`)
    assert.equal(testables.cardText(v), v, `a sentence was masked on the card: ${JSON.stringify(v)}`)
  }
  // the same head beside key material is still read
  assert.equal(testables.cardText("ModelScope token ghp_1234AbCd5678EfGh9012IjKl3456MnOp"), "ModelScope token ghp_…MnOp")
})

test("a connection string's password is masked on the card, and its user and host stay", () => {
  const cases = [
    ["postgres://app:pAssw0rd123@db.internal:5432/app", "app", "db.internal", "pAssw0rd123"],
    ["mongodb+srv://app:pAssw0rd123@cluster.example.net/app", "app", "cluster.example.net", "pAssw0rd123"],
    ["redis://:pAssw0rd123@cache.internal:6379/0", "", "cache.internal", "pAssw0rd123"],
    ["https://app:pAssw0rd123@example.com/private", "app", "example.com", "pAssw0rd123"],
  ]
  for (const [v, user, host, pass] of cases) {
    for (const [tag, out] of [["cardText", testables.cardText(v, "")], ["hostText", testables.hostText(v)]]) {
      assert.ok(!out.includes(pass), `${tag} left the password: ${JSON.stringify(out)}`)
      assert.ok(out.includes(host), `${tag} lost the host: ${JSON.stringify(out)}`)
      if (user) assert.ok(out.includes(user), `${tag} lost the user: ${JSON.stringify(out)}`)
    }
  }
})

test("an already masked password is not masked again on the card", () => {
  const once = testables.cardText("DB_PASSWORD=pAssw0rd123", "")
  assert.equal(testables.cardText(once, ""), once, `the card changed its own mask: ${JSON.stringify(testables.cardText(once, ""))}`)
  for (const v of ["DB_PASSWORD=…", "DB_PASSWORD=（11 字符）"]) {
    assert.equal(testables.cardText(v, ""), v, `the card re-masked ${JSON.stringify(v)} as ${JSON.stringify(testables.cardText(v, ""))}`)
  }
})

test("a password assigned to a credential name is masked on the card", () => {
  const v = "DB_PASSWORD=pAssw0rd123"
  for (const [tag, out] of [["cardText", testables.cardText(v, "")], ["hostText", testables.hostText(v)]]) {
    assert.ok(!out.includes("pAssw0rd123"), `${tag} left the assigned password: ${JSON.stringify(out)}`)
    assert.ok(out.includes("DB_PASSWORD="), `${tag} lost the field name: ${JSON.stringify(out)}`)
  }
  assert.equal(testables.cardText("password: correct horse battery staple", ""), "password: correct horse battery staple")
})

test("a long run of lowercase letters with no vowels is a key on the card", () => {
  const key = "bcdfghjklmnpqrstvwxzbcdfghjklmnpqrstvwxz"
  for (const [tag, out] of [["maskAll", testables.maskAll(key, true)], ["cardText", testables.cardText(key, "")], ["hostText", testables.hostText(key)]]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left the lowercase run: ${JSON.stringify(out)}`)
  }
  const prose = "supercalifragilisticexpialidocious"
  assert.equal(testables.maskAll(prose, true), prose, "a long lowercase word was masked")
})

test("an all-caps constant with underscores keeps its name and its value", () => {
  // the dense reading joined "CHECKIN_BUDGET_MS" and the 25 after its "="
  // into one key body and printed "CHEC…MS25". An all-caps identifier with
  // several underscore-separated words is a constant's name, not a key cut.
  for (const v of [
    "const CHECKIN_BUDGET_MS = 25 * 1000",
    "const MAX_ITEMS_PER_PAGE = 100",
    "const DEFAULT_TIMEOUT_SECONDS = 30",
    "const DEFAULT_TIMEOUT = 30",
    "const REQUEST_TIMEOUT = 30",
  ]) {
    assert.equal(testables.maskAll(v, true), v, `a constant was masked: ${JSON.stringify(v)}`)
    assert.equal(testables.cardText(v, ""), v, `a constant was masked on the card: ${JSON.stringify(v)}`)
  }
})

test("a line of capitals without a digit is prose, not a key without its spaces", () => {
  // the capitals reading joins a run of capitals and digits. An all-capitals
  // body needs a capital beside a digit ("AKIA…7"), the rhythm a vendor key
  // keeps; without that rule a heading of capitals joins into a 38-character
  // "key" and prints as "SEED…ENCE". A heading of capitals like this one is past the
  // reading's join cap and must stay as written too.
  const prose = [
    "SEE DOCUMENTATION CONFIGURATION REFERENCE",
    "README INSTALL BUILD TEST RELEASE DEPLOY MONITOR ROLLBACK UNINSTALL UPDATE CLEAN DIST PACK PUBLISH DEPLOY",
  ]
  for (const v of prose) {
    assert.equal(testables.maskAll(v, true), v, `a heading in capitals was masked: ${JSON.stringify(v)}`)
    assert.equal(testables.cardText(v, ""), v, `a heading in capitals was masked on the card: ${JSON.stringify(v)}`)
  }
  // a key's own digit keeps the join: the control beside the negatives
  assert.equal(testables.maskAll("AKIA IOSFODNN 7EXA MPLE", true), "AKIA…MPLE")
})

// ---- round-12 (2026-12-02): card seams the fifth review found --------------

test("a slash secret cut by one blank is masked from its first piece on every card door", () => {
  // The five reviews' shared P1: maskSpaced's cut reading asked whether the
  // first half read as a key of pieces, and an AWS secret's half
  // ("wJalrXUtnFEMI/K7MDENG") does not — the second half was masked and the
  // first stayed as written beside it.
  const key = "wJalrXUtnFEMI/K7MDENGbPxRfiCYEXAMPLEKEY"
  for (const gap of [" ", "\t"]) {
    const v = `token: wJalrXUtnFEMI/K7MDENG${gap}bPxRfiCYEXAMPLEKEY`
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, "")],
      ["nameText", testables.nameText(v, "")],
      ["hostText", testables.hostText(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material across ${JSON.stringify(gap)}: ${JSON.stringify(out)}`)
    }
  }
})

test("a key behind a frame keeps the sentence's words after it", () => {
  // maskSpaced's short-word rule ended the mask at any one-to-three-letter
  // word, and a key whose body already read as one ended at the word after
  // it: "no key ms-9f8e_7d6c_5b4a_3928 for provider" lost its "for".
  const v = "no key ms-9f8e_7d6c_5b4a_3928 for provider"
  for (const [tag, out] of [
    ["cardText", testables.cardText(v, "")],
    ["nameText", testables.nameText(v, "")],
    ["hostText", testables.hostText(v)],
  ]) {
    assert.equal(out, "no key ms-9…3928 for provider", `${tag} took the sentence's word: ${JSON.stringify(out)}`)
  }
})

test("a key cut into one-character, uneven or blank-only cells is one mask on the card", () => {
  // the grid reader's cell was 2-3 characters and its separator had to be a
  // mark: one-character cells cut by a comma or a hyphen, a value cut with no
  // blanks at all ("Ab:Cd:12:…"), and a grid separated by plain blanks went
  // out whole.
  const flat = "AKIAX1X2X3X4X5X6Q2W3"
  for (const sep of [", ", " - "]) {
    const v = `token: ${[...flat].join(sep)}`
    for (const [tag, out] of [
      ["cardText", testables.cardText(v, "")],
      ["hostText", testables.hostText(v)],
    ]) {
      assert.equal(out, "token: AKIA…Q2W3", `${tag} (${JSON.stringify(sep)}) mangled the grid: ${JSON.stringify(out)}`)
    }
  }
  const key = "AbCd1234EfGh5678IjKl9012"
  for (const v of [
    "token: Ab:Cd:12:34:Ef:Gh:56:78:Ij:Kl:90:12",
    "token: Ab-Cd-12-34-Ef-Gh-56-78-Ij-Kl-90-12",
    "token: Ab    Cd    12    34    Ef    Gh    56    78    Ij    Kl    90    12",
  ]) {
    for (const [tag, out] of [
      ["cardText", testables.cardText(v, "")],
      ["hostText", testables.hostText(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
      assert.ok(String(out).includes("…"), `${tag} printed the grid whole: ${JSON.stringify(out)}`)
    }
  }
  // a list of one-character cells that joins into no key stays as written
  for (const v of ["US, UK, CA, AU, JP, CN, IN, BR", "a, b, c, d, e, f, g, h"]) {
    assert.equal(testables.cardText(v, ""), v, `a list of short cells was masked: ${JSON.stringify(v)}`)
  }
})

test("a grid past the old 64-cell bound is one mask, not two with a seam", () => {
  // the walk stopped at 64 cells and masked the run so far; the next start
  // took the rest, and the cells between the two masks printed as written
  // (measured: "ab12cd34" eight characters across the seam).
  const key = "AKIA" + "Ab12Cd34".repeat(20)
  const v = `token: ${key.match(/.{1,2}/g).join(" , ")}`
  for (const [tag, out] of [
    ["cardText", testables.cardText(v, "")],
    ["hostText", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
  assert.equal(testables.cardText(v, ""), "token: AKIA…Cd34", "the card wrote more than one mask")
})

test("a grid whose cells change width part-way is one mask from its first piece", () => {
  // A display cuts unevenly ("wJal rXUt nFEM I/K7 MDEN G/bPx RfiC"): the grid
  // reader stopped at the width change, masked the front and left the rest
  // as written — eight characters beside the mask.
  const key = "wJalrXUtnFEMIK7MDENGbPxRfiC"
  const v = "token: wJal rXUt nFEM I/K7 MDEN G/bPx RfiC"
  for (const [tag, out] of [
    ["cardText", testables.cardText(v, "")],
    ["hostText", testables.hostText(v)],
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
  assert.equal(testables.cardText(v, ""), "token: wJal…RfiC", "the card wrote more than one mask")
})

test("a long vendor key cut by wide blanks or a tab is one mask, front and all", () => {
  // A fine-grained GitHub PAT runs past ninety characters; the wide-gap
  // reader capped the joined value at 64 and the run reader at 96, so the
  // front printed whole and only the tail was masked.
  const key = "ghp_" + "AbCd1234Ef".repeat(12)
  for (const gap of ["    ", "\t"]) {
    const v = "token=" + key.match(/.{1,10}/g).join(gap)
    for (const [tag, out] of [
      ["cardText", testables.cardText(v, "")],
      ["hostText", testables.hostText(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material across ${JSON.stringify(gap)}: ${JSON.stringify(out.slice(0, 40))}`)
    }
  }
})

test("a total that grows after the day was proven reopens the walk", async () => {
  // page 1 is full and its total accounts for it; page 2's total has grown to
  // a hundred while only ten more rows were read; page 3 brings the count to
  // a hundred. The walk used to settle there — the day "proven" by the last
  // page's own rows — and never read page 4, whose rows the countdown needed.
  const fill = (n, i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${n}_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const rows = (n, len = 50) => Array.from({ length: len }, (_, i) => fill(n, i))
  const { r, urls } = await withUrlFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
      [TX_PATH]: { body: { success: true, data: { total: 50, records: rows(1) } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { total: 100, records: rows(2, 10) } } },
      "/openapi/v1/magicubes/transactions?page=3&page_size=50": { body: { success: true, data: { total: 100, records: rows(3, 40) } } },
      "/openapi/v1/magicubes/transactions?page=4&page_size=50": { body: { success: true, data: { total: 100, records: [] } } },
    },
    async (urls) => ({
      r: await auth.usage(async () => ({ type: "api", key: "ms-growtotal-0000-0000-0000-000000000050" })),
      urls: urls.slice(),
    }),
  )
  assert.ok(!r.error, r.error)
  assert.ok(urls.some((u) => u.includes("page=4")), `the walk settled on a total it had seen grow: ${urls.join(", ")}`)
})

test("a page without a total does not end the walk while the rows outnumber the last total", async () => {
  // page 2 prints no total, and the rows in hand now outnumber the fifty the
  // first page said. The old walk took the next page for the ledger's end and
  // never read the yesterday grant that expires in two hours.
  const now = Date.now()
  const at = (ms) => new Date(now + 8 * 3600e3 + ms).toISOString().slice(0, 19).replace("T", " ")
  const fill = (i) => ({ gmt_created: today, type: "EARN", rule_key: `fill_${i}`, title: `t${i}`, total_amount: 1, count: 1 })
  const first = [day({ expire_at: at(20 * 3600e3) }), ...Array.from({ length: 49 }, (_, i) => fill(i))]
  const second = Array.from({ length: 10 }, (_, i) => fill(100 + i))
  const third = [day({ gmt_created: yesterday, rule_key: "aliyun_bindlogin", total_amount: 50, expire_at: at(2 * 3600e3) })]
  const { r, urls } = await withUrlFetch(
    {
      [BALANCE_PATH]: { body: { success: true, data: { available_balance: 1 } } },
      [TX_PATH]: { body: { success: true, data: { total: 50, records: first } } },
      "/openapi/v1/magicubes/transactions?page=2&page_size=50": { body: { success: true, data: { records: second } } },
      "/openapi/v1/magicubes/transactions?page=3&page_size=50": { body: { success: true, data: { records: third } } },
      "/openapi/v1/magicubes/transactions?page=4&page_size=50": { body: { success: true, data: { records: [] } } },
    },
    async (urls) => ({
      r: await auth.usage(async () => ({ type: "api", key: "ms-nototal-0000-0000-0000-000000000051" })),
      urls: urls.slice(),
    }),
  )
  assert.ok(!r.error, r.error)
  const want = new Date(Date.parse(`${at(2 * 3600e3).replace(" ", "T")}+08:00`)).toISOString()
  assert.equal(r.windows[0].runsOutAt, want, `the sooner grant was never read: ${urls.join(", ")}`)
})

test("a value cut by a wide blank whose halves no shape names is one mask", () => {
  // The card review's P1: two random halves split across three to eight blanks
  // had no arm of its own — one half held digits blocked from the case-flip
  // reading, another was a capital-and-lower tail under every digit floor, and
  // each printed whole beside the other's mask.
  const cases = [
    ["Zx9Qw8Er7Ty6    Np2Mq4AsDfGhJkLzXcVb", "Zx9Q…XcVb"],
    ["wJalrXUtnFEMIK7MDENGbPx    RfiCYEXAM", "wJal…EXAM"],
    ["tkx5y0cs2vrn4bpsktexha9qbmxz35    3ed8nq6rp", "tkx5…q6rp"],
  ]
  for (const [v, want] of cases) {
    const key = v.replace(/ +/g, "")
    for (const [tag, out] of [
      ["cardText", testables.cardText(v, "")],
      ["hostText", testables.hostText(v)],
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
      if (tag === "cardText") assert.equal(out, want, `the card wrote two masks: ${JSON.stringify(out)}`)
    }
  }
})

test("a key wrapped at line breaks is masked whole on every card door", () => {
  // Codex round 13: a run that reads as a key ends at a seven-letter word, and
  // "fGhExample" is one to that rule — the wrapped key's third line. The run
  // stopped there and the last line printed beside a mask. A run that carries
  // a vendor front reads its pieces on while the join still reads as a key.
  const key = "ghp_AbCdExample1234EfGhExample5678IjKl"
  const lines = "ghp_AbCdEx\nample1234E\nfGhExample\n5678IjKl"
  for (const v of [lines, `error: ${lines}`, `token=${lines}`]) {
    for (const [sink, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["card", testables.cardText(v)],
      ["host", testables.hostText(v)],
      ["name", testables.nameText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${sink} left key material: ${JSON.stringify(out)}`)
    }
  }
  // a sentence of capitalised words is still prose, front or no front
  for (const v of ["sk-User Example Sentence Here", "Rebecca Deborah Bradford spoke"])
    assert.equal(testables.cardText(v), v, `${v} was read as a key`)
})

test("a front-led grid joins through underscores, and one character at a time through lower case", () => {
  // round 14: the grid's cell alphabet had no "_", so "ghp_" as a cell could
  // not start or continue the run and every dash, colon or dot spelling of a
  // ghp_ key printed whole; and a display's one-character cut broke after four
  // cells at the first lower-case piece, so the grid began again behind the
  // lower-case run — the tail was masked from its own middle and twenty
  // characters of the front stayed as written.
  const cases = [
    ["g-h-p-_-1-2-3-4-5-6-7-8-9-a-b-c-d-e-f-0-1-2-3-4-5-6-7-8-9", "ghp_123456789abcdef0123456789"],
    ["gh-p_-12-34-56-78-90", "ghp_1234567890"],
    ["g:h:p:_:a:b:c:d:e:f:0:1:2:3:4:5", "ghp_abcdef012345"],
    ["AKI:AIO:SFO:DNN:7EX:AMP:LE", "AKIAIOSFODNN7EXAMPLE"],
  ]
  for (const [v, key] of cases) {
    const out = testables.maskAll(v, true)
    assert.equal(leakOfKey(out, key), "", `${JSON.stringify(v)} left key material: ${JSON.stringify(out)}`)
    assert.ok(out.includes("\u2026"), `${JSON.stringify(v)} was not masked: ${JSON.stringify(out)}`)
  }
  const key = "msabcdefghijklmnop1234567890QRST"
  const cut = "ms-abcdefghijklmnop1234567890QRST".split("").join(" ")
  for (const [tag, out] of [
    ["maskAll", testables.maskAll(cut, true)],
    ["card", testables.cardText(cut, "", 4000)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
    assert.ok(!out.includes("m s - a b"), `${tag} left the front as written: ${JSON.stringify(out)}`)
  }
})

test("a key written as a path's segments is masked whole, and the folders stay", () => {
  // Codex round 13: /keys/<AWS secret> came out with only the last segments
  // masked — "wJalrXUt" printed beside the mask. A run of segments that each
  // carry a key's evidence joins into the key; the folders around it are the
  // path's and read as written.
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  const joined = key.replace(/\//g, "")
  for (const v of [`/keys/${key}`, `--dir=/tmp/${key}`, `/keys/${key}/info`, `C:\\keys\\${key.replace(/\//g, "\\")}`]) {
    for (const [sink, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["card", testables.cardText(v)],
      ["host", testables.hostText(v)],
      ["name", testables.nameText(v, "")],
    ]) {
      assert.equal(leakOfKey(out, joined), "", `${sink} left key material: ${JSON.stringify(out)}`)
    }
  }
  // install.md's own example keeps its folder (the card's mask is its own
  // four-and-four; the CLI's keeps eight)
  const readme = testables.cardText("--dir /tmp/ghp_16C7e42F292c6912E7710c838347Ae178B4a")
  assert.ok(readme.startsWith("--dir /tmp/ghp_"), `the folder went with the mask: ${readme}`)
  assert.equal(leakOfKey(readme, "ghp_16C7e42F292c6912E7710c838347Ae178B4a"), "", `left key material: ${readme}`)
  // an ordinary path is not a key
  for (const v of [
    "/Users/mison/Documents/Newproject/file.txt",
    "/home/user/MyProjectV2/data",
    "/var/log/App2024/Backup2023",
    // a chain of capitalised dictionary words has no key material in it: a
    // digit and enough case flips in the joined run was all round 13 asked,
    // and four camelCase folders became one mask
    "/src/components/MyBigComponent/AnotherThing/SomethingElse/Version123",
  ])
    assert.equal(testables.cardText(v), v, `${v} was read as a key`)
})

test("a nickname that is another key's grouped text is not written back", () => {
  // Codex round 13: a name written one cell per space ("w J a l rXUt …")
  // passed the word tests, and the host stored the other account's key as
  // this account's nickname. The card's own reading of the name decides.
  testables.sites.clear()
  const dir = tmpDir("msmoli-gridname-")
  writeFileSync(join(dir, "msmoli.json"), JSON.stringify({ checkinWindow: false }))
  const saved = process.env.MAGPIE_MSMOLI_CONFIG
  delete process.env.MAGPIE_MSMOLI_CONFIG
  const token = "ms-gridname-0000-0000-0000-00000000ab"
  const writes = []
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith("/balance")) return reply({ body: { success: true, data: { available_balance: 5 } } })
    if (u.pathname.endsWith("/login/info"))
      return reply({ body: { Code: 200, Success: true, Data: { NickName: "w J a l rXUt nFEM IK7M DENG bPxR fiC" } } })
    if (u.searchParams.get("page") !== "1") return reply({ status: 404, body: {} })
    return reply({ body: { success: true, data: { records: [day()], total: 1 } } })
  }
  return (async () => {
    try {
      const p = await MsmoliPlugin({ directory: dir, client: { auth: { set: async (o) => writes.push(o) } } })
      const c = await p.auth.checkin(async () => ({ type: "api", key: token }))
      assert.equal(c.outcome, "done", JSON.stringify(c))
      assert.equal(writes.length, 0, `a key's grouped text was stored as a name: ${JSON.stringify(writes)}`)
    } finally {
      globalThis.fetch = real
      if (saved === undefined) delete process.env.MAGPIE_MSMOLI_CONFIG
      else process.env.MAGPIE_MSMOLI_CONFIG = saved
    }
  })()
})

test("a page that contradicts its own total does not throw away an older row's proof", async () => {
  // Round 14: the same ledger ended "数字偏低" or whole depending on whether
  // the second page failed or printed a contradicted total. A row older than
  // today proves the day's numbers whole whatever that page's number says;
  // only the total-accounted proof is refuted by it.
  const token = "ms-contra-0000-0000-0000-0000000000cd"
  const rows = [
    day(),
    ...Array.from({ length: 48 }, (_, i) => day({ gmt_created: today, type: "EARN", rule_key: "fill" + i, total_amount: 1, count: 1 })),
    spend(1, 1, yesterday),
  ]
  const cases = [
    ["contradicted total", { body: { success: true, data: { records: [spend(1, 1, yesterday)], total: 1 } } }],
    ["failed page", { status: 500, body: { success: false, message: "system busy" } }],
  ]
  for (const [tag, page2] of cases) {
    testables.sites.clear()
    const u = await withFetch(
      {
        [BALANCE_PATH]: { body: { success: true, data: { available_balance: 100 } } },
        "/api/v1/users/login/info": { body: { Code: 200, Success: true, Data: { NickName: "alice" } } },
        [TX_PATH]: { body: { success: true, data: { records: rows } } },
        "/openapi/v1/magicubes/transactions?page=2&page_size=50": page2,
      },
      () => auth.usage(async () => ({ type: "api", key: token })),
    )
    assert.match(u.windows[0].display, /今日用 0 \/ 领 248/, `${tag}: ${JSON.stringify(u.windows[0])}`)
    assert.ok(!/数字偏低|账单未读完/.test(u.windows[0].display), `${tag}: an older row's proof was dropped: ${JSON.stringify(u.windows[0])}`)
  }
})

test("a key the display cut into path segments is masked on the card too", () => {
  // The path reader deferred to the vendor readings when the first key
  // segment carried a front ("sk-ant-a/…", "SG.AbCd1/…"), and those read the
  // key only when its front was whole: the segments the display inserted
  // between the front's characters printed the key's own opening characters
  // ("sk-ant-a/pi03-…"). A chain the display cut is the path reader's own.
  const cases = [
    ["/keys/sk-ant-a/pi03-AbC/d1234AbC/d1234AbC/d1234AbC/d1234AbC/d1234", "/keys/", "sk-ant-api03-AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234"],
    ["C:\\keys\\sk-ant-a\\pi03-AbC\\d1234AbC\\d1234AbC\\d1234AbC\\d1234AbC\\d1234", "C:\\keys\\", "sk-ant-api03-AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234"],
    ["/keys/AbCd1234/+/EfGh56/78+/IjKl/9012==", "/keys/", "AbCd1234+/EfGh5678+/IjKl9012=="],
    ["C:\\keys\\AbCd1234\\+/EfGh56\\78+/IjKl\\9012==", "C:\\keys\\", "AbCd1234+/EfGh5678+/IjKl9012=="],
    ["/keys/SG.AbCd1/234EfGh5/678IjKl9/0.AbCd12/34EfGh56/78IjKl90/12MnOp", "/keys/", "SG.AbCd1234EfGh5678IjKl90.AbCd1234EfGh5678IjKl9012MnOp"],
    ["C:\\keys\\SG.AbCd1\\234EfGh5\\678IjKl9\\0.AbCd12\\34EfGh56\\78IjKl90\\12MnOp", "C:\\keys\\", "SG.AbCd1234EfGh5678IjKl90.AbCd1234EfGh5678IjKl9012MnOp"],
  ]
  for (const [v, keep, key] of cases) {
    for (const [sink, fn] of [
      ["maskAll", (x) => testables.maskAll(x, true)],
      ["card", (x) => testables.cardText(x, "", 4000)],
      ["host", (x) => testables.hostText(x)],
      ["name", (x) => testables.nameText(x, "")],
    ]) {
      const out = fn(v)
      assert.equal(leakOfKey(out, key), "", `${sink} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
      assert.ok(out.startsWith(keep), `${sink} took the folders into the mask: ${JSON.stringify(out)}`)
    }
  }
  // an ordinary path is still not a key
  for (const v of [
    "/Users/mison/Documents/Newproject/file.txt",
    "/home/user/MyProjectV2/data",
    "/var/log/App2024/Backup2023",
    "C:\\Users\\mison\\AppData\\Local\\Programs\\Python\\Python312\\python.exe",
  ])
    assert.equal(testables.cardText(v), v, `${v} was read as a key`)
})

test("an all-caps constant's name is not a key on the card", () => {
  // The joined form ("CN_ORIGINandINTL_ORIGIN") was one key to the word pass,
  // and the spaced form joined across "and" the same way. Two capitalised
  // words are a constant's name when they spell words; a key cut into two
  // groups shows no word's vowel rhythm and stays masked.
  for (const v of ["DEFAULT_THRESHOLD", "REQUEST_THRESHOLD", "CN_ORIGINandINTL_ORIGIN", "CN_ORIGIN and INTL_ORIGIN", "const DEFAULT_THRESHOLD = 30"])
    assert.equal(testables.maskAll(v, true), v, `${JSON.stringify(v)} was read as a key`)
  assert.equal(testables.maskAll("ABCDEFGH_IJKLMNOP", true), "ABCD…MNOP", "the two-group key shape lost its mask")
})

test("a long vendor front inside a path is masked with its body on the card", () => {
  // the card's folder reading judged the front by its first segment ("sk")
  // and kept it as a folder; six letters of front plus the mask's four is
  // ten contiguous characters of the key ("skliveabcd"), measured 2026-12-06.
  const key = "sk_live_AbCd1234EfGh5678IjKl901"
  for (const v of ["/keys/" + key, "saved to /home/u/.config/app/" + key]) {
    for (const [tag, out] of [
      ["maskAll", testables.maskAll(v, true)],
      ["cardText", testables.cardText(v, 200)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
  const sg = "SG.AbCd1234EfGh5678IjKl90.AbCd1234EfGh5678IjKl9012MnOp"
  for (const [tag, out] of [
    ["maskAll", testables.maskAll("/keys/" + sg, true)],
    ["cardText", testables.cardText("/keys/" + sg, 200)],
  ])
    assert.equal(leakOfKey(out, sg), "", `${tag} left key material: ${JSON.stringify(out)}`)
})
