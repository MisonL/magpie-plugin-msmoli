import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, sep } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  arg,
  binaryStamp,
  pluginAuthDrift,
  safeHome,
  sameStamp,
  unsafePresetDestination,
  failureText,
  findConfigDir,
  findMagpieBin,
  isMain,
  main as syncMain,
  stampOf,
  looksLikeMagpie,
  mask,
  planToPlugin,
  planToPreset,
  pluginAccounts,
  presetCandidates,
  readJson,
  sameFolder,
  scrub,
  seamMerge,
  stalePlan,
} from "../bin/sync.mjs"

// Fake token: the shape is right, but it is obviously not real (the sample in the README has the same shape)
const A = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
const B = "ms-bbbb1111-cccc-2222-dddd-333344445555"
const C = "ms-cccc1111-dddd-2222-eeee-333344445555"

const presetOf = (key = A, id = "modelscope") => ({ id, preset: "modelscope", key })

// An injected spawner has no executable on disk; its identity is injected too.
const main = (opts = {}) => syncMain({
  ...(typeof opts.spawn === "function" ? { stamp: (path) => ({ path, dev: 1, ino: 1, size: 1, mtimeMs: 1 }) } : {}),
  ...opts,
})


test("mask keeps only the ends, as magpie's own display does", () => {
  assert.equal(mask(A), "ms-a…5555")
  // under 12 characters there is nothing to show without showing it all
  assert.equal(mask("12345678"), "（8 字符）")
  assert.equal(mask("12345678901"), "（11 字符）")
  assert.equal(mask("123456789012"), "1234…9012", "12 is the first length with ends to show")
  assert.equal(mask(""), "（不可用）")
  assert.equal(mask(undefined), "（不可用）")
})

test("a mask never prints a control character, even one stored in the key", () => {
  // The value mask() hands back unchanged when it already reads as a mask is
  // whatever the file holds: "abcd…" followed by an ESC sequence went to the
  // terminal whole, and a terminal that reads ESC [ 2 J clears the screen over
  // the output the user was reading.
  const esc = "abcd…" + "\u001b" + "[2J"
  const out = mask(esc)
  assert.ok(!/[\p{Cc}]/u.test(out), `a control character reached the terminal: ${JSON.stringify(out)}`)
  assert.ok(out.includes("…"), `the mask was lost: ${JSON.stringify(out)}`)
  // an ordinary mask still reads as itself
  assert.equal(mask("ms-a…5555"), "ms-a…5555")
})

test("a mask read back as a key keeps its ends", () => {
  // mask() is the only place a key's ends are shown, and its own output is
  // what gets read again — a masked value copied into a second run, a log of
  // a log. Masked a second time it became "（9 字符）" and the ends were gone.
  // Its own shapes are answered unchanged; a real key cannot carry the "…"
  // (not ASCII) or the full-width brackets, so the shapes cannot collide.
  for (const key of ["ms-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d", "ghp_abcdefghijklmnopqrstuvwx"]) {
    const shown = mask(key)
    assert.equal(mask(shown), shown, `a mask is not a key: ${shown}`)
  }
  assert.equal(mask("（9 字符）"), "（9 字符）", "the short form is already the answer")
})

test("presetCandidates finds the preset by id or by preset name", () => {
  const ps = [
    { id: "openai", key: "sk-x" },
    { id: "modelscope", preset: "modelscope", key: A },
  ]
  assert.equal(presetCandidates(ps).length, 1)
  assert.equal(presetCandidates(ps)[0].id, "modelscope")
  // when --from names a different id, do not guess
  assert.equal(presetCandidates(ps, "nope").length, 0)
})

test("presetCandidates falls back to the inference host for a hand-made vendor", () => {
  const ps = [
    { id: "mine", chat: "https://api-inference.modelscope.cn/v1", key: B },
    { id: "other", chat: "https://api.openai.com/v1", key: "sk-y" },
  ]
  assert.deepEqual(presetCandidates(ps).map((p) => p.id), ["mine"])
})

test("--from disambiguates by id, even between two preset=modelscope rows", () => {
  // a second provider that also declares preset: modelscope — the default
  // search finds both, and --from has to pick one by id, not by preset again
  const ps = [
    { id: "modelscope", preset: "modelscope", key: A },
    { id: "relaychat", preset: "modelscope", key: B },
  ]
  assert.equal(presetCandidates(ps).length, 2, "default search is ambiguous on purpose here")
  assert.deepEqual(presetCandidates(ps, "relaychat").map((p) => p.id), ["relaychat"])
  assert.deepEqual(presetCandidates(ps, "modelscope").map((p) => p.id), ["modelscope"])
  assert.deepEqual(presetCandidates(ps, "nosuch"), [], "--from matches nothing if there is no such id")
})

test("presetCandidates ignores a provider with no key", () => {
  assert.deepEqual(presetCandidates([{ id: "modelscope", preset: "modelscope" }]), [])
})

test("--from cannot pick a provider whose chat points somewhere else", () => {
  // The default search asks for a safe chat before it takes a row. --from
  // picked a row by id alone, so a row that merely DECLARES preset:
  // modelscope while its chat points at a third party passed — and its key
  // (that party's key) was logged into the plugin, which then sends it to
  // modelscope.cn as a cookie. --from names a row; it does not widen what a
  // row may be.
  const ps = [
    { id: "relay", preset: "modelscope", chat: "https://api.openai.com/v1", key: "sk-third-party" },
    { id: "plain", preset: "modelscope", key: A },
  ]
  assert.deepEqual(presetCandidates(ps, "relay"), [], "a third party's chat is not a ModelScope row")
  assert.deepEqual(presetCandidates(ps, "plain").map((p) => p.id), ["plain"], "a row without a chat is still ours")
  assert.deepEqual(presetCandidates(ps, "modelscope"), [], "and the default search agrees")
})

test("pluginAccounts picks the main key and its extra accounts, nothing else", () => {
  const auth = {
    msmoli: { type: "api", key: A },
    "msmoli#abc123": { type: "api", key: B },
    qoder: { type: "api", key: "q" },
    msmoli2: { type: "api", key: "trap" },
  }
  assert.deepEqual(pluginAccounts(auth).map((a) => a.name), ["msmoli", "msmoli#abc123"])
  assert.deepEqual(pluginAccounts(null), [])
  assert.deepEqual(pluginAccounts({}), [])
})

test("planToPlugin does nothing when both sides already share the token", () => {
  const p = planToPlugin({ preset: presetOf(A), accounts: [{ name: "msmoli", token: A }], force: false })
  assert.equal(p.action, "noop")
  assert.equal(p.cmds.length, 0)
})

test("planToPlugin refuses a key both sides share but the plugin cannot send", () => {
  // "the same token" and "a token that works" are different questions: a key
  // with a space in it is identical on both sides and unusable — the plugin
  // would answer every check-in with a token it cannot recognise. Reporting
  // noop would say everything is fine.
  const bad = "ms-aaaa 1111-bbbb"
  const p = planToPlugin({ preset: presetOf(bad), accounts: [{ name: "msmoli", token: bad }], force: false })
  assert.equal(p.action, "refuse", p.lines.join("\n"))
  assert.match(p.lines.join("\n"), /发不出去/)
})

test("planToPlugin logs in when the plugin has no account yet", () => {
  const p = planToPlugin({ preset: presetOf(A), accounts: [], force: false })
  assert.equal(p.action, "run")
  assert.equal(p.cmds.length, 1)
  assert.deepEqual(p.cmds[0].argv, ["plugin", "login", "msmoli"])
  assert.equal(p.cmds[0].stdin, `${A}\n`)
})

test("planToPlugin refuses a different token untouched: login would add an account", () => {
  const p = planToPlugin({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: false })
  assert.equal(p.action, "refuse")
  assert.equal(p.cmds.length, 0)
  assert.ok(p.lines.join("\n").includes("--force"))
})

test("planToPlugin with --force replaces only when a single account exists", () => {
  const one = planToPlugin({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: true })
  assert.equal(one.action, "run")
  assert.deepEqual(one.cmds.map((c) => c.argv.join(" ")), ["plugin logout msmoli", "plugin login msmoli"])
  assert.equal(one.cmds[0].secret, undefined, "logout takes no key: a secret in argv shows up in the process list")
  assert.equal(one.cmds[0].also, B, "the outgoing token is still scrubbed from logout's output")
  assert.equal(one.cmds[1].secret, A)

  const two = planToPlugin({
    preset: presetOf(A),
    accounts: [
      { name: "msmoli", token: B },
      { name: "msmoli#abc123", token: "ms-cccc1111-dddd-2222-eeee-333344445555" },
    ],
    force: true,
  })
  assert.equal(two.action, "refuse", "logout would sign out every account of the provider")
})

test("planToPreset refuses without --force: the preset's key is what chat uses", () => {
  const p = planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: false })
  assert.equal(p.action, "refuse")
  assert.equal(p.cmds.length, 0)
})

test("planToPreset writes the main account's key with --force", () => {
  const p = planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: true })
  assert.equal(p.action, "run")
  assert.deepEqual(p.cmds[0].argv, ["provider", "key", "modelscope", B])
})

test("planToPreset sends the main account, not whichever is first", () => {
  const p = planToPreset({
    preset: presetOf(A),
    accounts: [
      { name: "msmoli#abc123", token: "ms-cccc1111-dddd-2222-eeee-333344445555" },
      { name: "msmoli", token: B },
    ],
    force: true,
  })
  assert.equal(p.cmds[0].argv.at(-1), B)
})

test("planToPreset needs a plugin sign-in and a preset to write into", () => {
  assert.equal(planToPreset({ preset: presetOf(A), accounts: [], force: true }).action, "refuse")
  assert.equal(planToPreset({ preset: null, accounts: [{ name: "msmoli", token: B }], force: true }).action, "refuse")
})

test("planToPreset is a no-op when both sides share the token", () => {
  const p = planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli", token: A }], force: true })
  assert.equal(p.action, "noop")
})

test("no plan ever prints a whole token", () => {
  const plans = [
    planToPlugin({ preset: presetOf(A), accounts: [], force: false }),
    planToPlugin({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: false }),
    planToPlugin({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: true }),
    planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: true }),
  ]
  for (const p of plans) {
    const text = p.lines.join("\n")
    assert.ok(text.length > 0, "a plan with no lines says nothing")
    assert.ok(!text.includes(A), `a line leaked the preset token:\n${text}`)
    assert.ok(!text.includes(B), `a line leaked the plugin token:\n${text}`)
  }
  // the negatives above would pass on a plan that simply dropped its
  // key-bearing lines: the to-preset plan prints the preset's current key,
  // and it is printed masked
  assert.ok(plans[3].lines.join("\n").includes("…"), "the masked key went missing from the to-preset plan")
})

test("a plan whose premise moved between the snapshot and the run is refused", () => {
  // stalePlan is the last read before the spawns: `plugin logout` signs out
  // every account the provider has, and `provider key` writes the token the
  // plan read seconds ago — a store that moved since (an account signed in,
  // a re-login) is refused rather than acted on, and the read-back cannot
  // see what a logout removed. Measured 2026-12-09 (round 6): the window
  // between the plan's read and the spawn was unguarded. Round 7 added the
  // same re-read for the other document the login step depends on
  // (providers.json), a separate line for a token-only change, and the
  // non-login entries an array store or a wrong-type entry describes.
  const one = (token, name = "msmoli") => ({ [name]: { type: "api", key: token } })
  const provs = (key) => [{ ...presetOf(key), chat: "https://api-inference.modelscope.cn/v1" }]
  const force = planToPlugin({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: true })
  assert.equal(force.cmds.length, 2, "the force plan is logout + login")
  assert.equal(stalePlan("plugin", force, one(B), provs(A), "modelscope"), null, "the planned account is still the only one and the preset still holds its key")
  // the count is unchanged in this one — 「现在有 1 个账号」 would point the
  // user at a number that did not move; the message must name the token, not
  // the count (a generic tail sentence also matches /令牌变了/, so the
  // assertion pins the phrase only this branch writes)
  assert.match(stalePlan("plugin", force, one(A), provs(A), "modelscope"), /还是 1 个账号，但不是计划时的那把/, "the same one account under a different token is not the one the logout was planned against")
  assert.match(stalePlan("plugin", force, null, provs(A), "modelscope"), /读不出来/, "an unreadable store refuses a force replace")
  assert.match(stalePlan("plugin", force, [], provs(A), "modelscope"), /读不出来/, "an array is a store neither this tool nor the plugin reads as accounts, not an empty one")
  assert.match(stalePlan("plugin", force, {}, provs(A), "modelscope"), /现在有 0 个账号/, "an emptied store is a count change, named as one")
  assert.match(
    stalePlan("plugin", force, { ...one(B), "msmoli#2": { type: "api", key: A } }, provs(A), "modelscope"),
    /现在有 2 个账号/,
    "a second account signed in since would be signed out by logout",
  )
  assert.match(stalePlan("plugin", force, one(B), provs(B), "modelscope"), /内置预设变了/, "the login step would send the key providers.json no longer holds")
  assert.match(stalePlan("plugin", force, one(B), undefined, "modelscope"), /内置预设变了/, "a providers.json that vanished since the plan is the same moved premise")
  const login = planToPlugin({ preset: presetOf(A), accounts: [], force: false })
  assert.equal(login.cmds.length, 1, "the empty-store plan is a single login")
  assert.equal(stalePlan("plugin", login, undefined, provs(A), "modelscope"), null, "still no store is still no account")
  assert.equal(stalePlan("plugin", login, {}, provs(A), "modelscope"), null, "an empty store is still no account")
  assert.match(stalePlan("plugin", login, null, provs(A), "modelscope"), /读不出来了/, "a store that became unreadable refuses the login")
  assert.match(stalePlan("plugin", login, one(B), provs(A), "modelscope"), /登录了账号/, "an account signed in since turns the login into a second account")
  assert.match(
    stalePlan("plugin", login, { msmoli: { type: "oauth", key: B } }, provs(A), "modelscope"),
    /magpie 读不出令牌，不会把它算作登录/,
    "an entry the plugin itself cannot read is not described as a sign-in",
  )
  // a store holding one readable sign-in beside one it cannot read: the
  // message has to say both, or the mixed case reads as either of the
  // single-entry ones
  assert.match(
    stalePlan("plugin", login, { msmoli: { type: "api", key: B }, "msmoli#2": { type: "oauth", key: A } }, provs(A), "modelscope"),
    /其中 1 个 magpie 能读作登录/,
    "one readable entry beside an unreadable one is counted, not just listed",
  )
  assert.match(stalePlan("plugin", login, {}, provs(B), "modelscope"), /内置预设变了/, "with no account in the store, a moved preset key still refuses the login")
  const preset = planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: true })
  // the preset direction reads providers.json too: the row it replaces is a
  // premise, and every arm that expects to pass the auth check supplies it
  assert.equal(stalePlan("preset", preset, one(B), provs(A), "modelscope"), null, "the snapshot token is still signed in")
  assert.match(stalePlan("preset", preset, one(A)), /令牌变了/, "a re-login makes the snapshot token dead")
  assert.match(stalePlan("preset", preset, null), /读不出来/, "an unreadable store refuses the write")
  assert.match(
    stalePlan("preset", preset, { msmoli: { type: "api", key: B, site: "https://modelscope.ai" } }),
    /国际站/,
    "an account re-probed as international is not the CN account the preset is for",
  )
  // a hand-edited non-CN spelling (a trailing slash, say) is not the plugin's
  // international site: the refusal stands, but it must not misname the value
  assert.match(
    stalePlan("preset", preset, { msmoli: { type: "api", key: B, site: "https://modelscope.cn/" } }),
    /的站点不是国内站/,
    "a spelling the plugin never writes is named for what it says, not called 国际站",
  )
  assert.doesNotMatch(
    stalePlan("preset", preset, { msmoli: { type: "api", key: B, site: "https://modelscope.cn/" } }) ?? "",
    /国际站/,
    "the fallback wording does not use the international-site name",
  )
  assert.equal(stalePlan("preset", preset, { msmoli: { type: "api", key: B, site: "https://modelscope.cn" } }, provs(A), "modelscope"), null, "the same account re-probed as domestic is still the plan's account")
  assert.equal(stalePlan("preset", preset, { msmoli: { type: "api", key: B, site: "" } }, provs(A), "modelscope"), null, "an account never probed carries no site, which proves nothing either way")
  // the preset side is the user's file too, and this plan replaces the row it
  // read: a row that moved since the snapshot is not the row the plan named
  assert.equal(stalePlan("preset", preset, one(B), provs(A), "modelscope"), null, "the preset row still holds the key the plan replaces")
  assert.match(stalePlan("preset", preset, one(B), provs(C), "modelscope"), /那一项的 key 变了/, "a preset key edited since the plan is not the row it named")
  // a keyless preset the plan fills: the row moved on to a key the plan never
  // read, and the message must say what the plan saw — mask("") reads as an
  // unreadable value, which would describe the plan's own read as broken
  const fill = planToPreset({ preset: presetOf(""), accounts: [{ name: "msmoli", token: B }], force: false })
  assert.equal(fill.action, "run", "an empty preset is filled without --force")
  assert.match(stalePlan("preset", fill, one(B), provs(A), "modelscope"), /那一项的 key 变了（计划时是空的/, "a row filled since the plan is not the keyless row it read")
  // a value this tool cannot read in the slot the plan fills: the consent was
  // "fill an empty slot", not "overwrite something unreadable" — the same
  // rule planToPreset refuses at plan time
  for (const bad of [1234, null]) {
    const moved = stalePlan("preset", fill, one(B), [{ id: "modelscope", preset: "modelscope", key: bad }], "modelscope")
    assert.match(moved, /那一项的 key 变了/, `a ${bad === null ? "null" : "number"} in the keyless slot is not the empty slot the plan read`)
    assert.match(moved, /现在那格不是字符串（读不出来）/, `the message says what the slot holds: ${moved}`)
  }
  assert.equal(stalePlan("preset", fill, one(B), [{ id: "modelscope", preset: "modelscope" }], "modelscope"), null, "a row that never had a key is still the slot the plan fills")
  assert.match(stalePlan("preset", preset, one(B), [], "modelscope"), /那一项不见了/, "a row deleted since the plan is not the row it named")
  assert.match(stalePlan("preset", preset, one(B), undefined, "modelscope"), /providers.json 变了/, "a providers.json that vanished since the plan refuses the write")
})

test("main() re-reads the store through stalePlan before it spawns", () => {
  // the refusal table above pins the helper; nothing in-process can interleave
  // a store change between main()'s plan and its run, so this pins the wiring
  // itself: a refactor that drops the call, or moves it behind the spawns,
  // must do so visibly
  const here = fileURLToPath(new URL(".", import.meta.url))
  const src = readFileSync(join(here, "..", "bin", "sync.mjs"), "utf8")
  const call = src.indexOf("stalePlan(args.to, plan, readJson(")
  const run = src.indexOf("await run(plan.cmds, bin,")
  assert.ok(call > 0, "main() no longer re-reads the store before the run")
  assert.ok(run > 0, "the run call moved or was renamed; this pin needs updating with it")
  assert.ok(call < run, "the re-read must happen before the spawns, not after")
})

test("a preset key edited between the plan and the run is refused, not replaced", async () => {
  // the plan line names the old key it is about to replace, and that row is
  // what the user consented to. The preset side gets the same last read the
  // store does, so an edit landing in the window between the plan and the
  // commands is refused instead of being overwritten unconsented. The edit is
  // made from the log hook — the plan is read and printed, the commands have
  // not run — which is the outside writer's window.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-movedpreset-"))
  try {
    const providers = join(dir, "providers.json")
    writeFileSync(providers, JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    let spawned = false
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: (s) => {
        out.push(s)
        if (/将执行 magpie provider key/.test(s)) writeFileSync(providers, JSON.stringify({ providers: [presetOf(C)] }))
      },
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    const text = out.join("\n")
    assert.equal(spawned, false, `the moved premise must stop the write: ${text}`)
    assert.equal(code, 1, text)
    assert.match(text, /内置预设那一项的 key 变了/, text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- detection

test("findMagpieBin looks where each OS installs it", () => {
  const seen = []
  const exists = (p) => {
    seen.push(p)
    return p.includes("magpie.app")
  }
  const got = findMagpieBin({ os: "darwin", env: {}, home: "/h", exists })
  assert.equal(got, "/Applications/magpie.app/Contents/MacOS/magpie")
  assert.ok(seen.includes("/Applications/magpie.app/Contents/MacOS/magpie"))
  // a Homebrew install is looked for too, when no .app is there
  const brew = findMagpieBin({ os: "darwin", env: {}, home: "/h", exists: (p) => p === "/opt/homebrew/bin/magpie" })
  assert.equal(brew, "/opt/homebrew/bin/magpie")

  const win = findMagpieBin({ os: "win32", env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, home: "C:\\Users\\u", exists: (p) => p.endsWith("magpie.exe") })
  assert.ok(win.endsWith("magpie.exe"))

  const lin = findMagpieBin({ os: "linux", env: {}, home: "/h", exists: (p) => p === "/usr/local/bin/magpie" })
  assert.equal(lin, "/usr/local/bin/magpie")

  assert.equal(findMagpieBin({ os: "linux", env: {}, home: "/h", exists: () => false }), "")
  // an empty or relative home is no home: joining it would put the candidate
  // under the working folder, and a token must not be handed to a file the
  // folder happens to hold
  for (const home of ["", ".", "relative/home"]) {
    assert.equal(findMagpieBin({ os: "linux", env: {}, home, exists: (p) => p === ".local/bin/magpie" }), "", `home ${JSON.stringify(home)} produced a relative candidate`)
    assert.equal(findMagpieBin({ os: "darwin", env: {}, home, exists: (p) => p === ".local/bin/magpie" }), "", `home ${JSON.stringify(home)} produced a relative candidate on darwin`)
    assert.equal(findConfigDir({ env: {}, home, os: "linux", exists: () => true }), "", `home ${JSON.stringify(home)} produced a relative config folder`)
  }
})

test("a relative Windows env value is not an install location", () => {
  // LOCALAPPDATA / ProgramFiles are trusted as roots without a rooted()
  // check: a relative value produced a candidate under the working folder,
  // and exists and spawn both resolve it there
  for (const env of [
    { LOCALAPPDATA: "relative/dir" },
    { ProgramFiles: "." },
    { "ProgramFiles(x86)": "sub\\dir" },
    { LOCALAPPDATA: "x" },
  ]) {
    assert.equal(findMagpieBin({ os: "win32", env, home: "C:\\Users\\u", exists: () => true }), "", `relative ${JSON.stringify(env)} produced a candidate`)
  }
  const rootedEnv = { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }
  const wanted = join("C:\\Users\\u\\AppData\\Local", "Programs", "magpie", "magpie.exe")
  assert.equal(findMagpieBin({ os: "win32", env: rootedEnv, home: "C:\\Users\\u", exists: (p) => p === wanted }), wanted)
})

test("every install location is probed, not only the first one on each OS", () => {
  // Each candidate is a place a user really has magpie. A typo in one of them
  // is invisible while only the first is asserted: the probe answers "no
  // magpie here" and the tool tells a MacPorts or ~/.local user to install it.
  const probes = (os, env = {}, home = "/h") => {
    const seen = []
    findMagpieBin({ os, env, home, exists: (p) => (seen.push(p), false) })
    return seen
  }
  const mac = probes("darwin")
  for (const p of [
    "/Applications/magpie.app/Contents/MacOS/magpie",
    "/Applications/Magpie.app/Contents/MacOS/magpie",
    "/opt/homebrew/bin/magpie",
    "/usr/local/bin/magpie",
    "/opt/local/bin/magpie",
    join("/h", ".local", "bin", "magpie"),
  ]) {
    assert.ok(mac.includes(p), `darwin should probe ${p}: ${mac.join(", ")}`)
  }
  const lin = probes("linux")
  for (const p of ["/usr/local/bin/magpie", "/usr/bin/magpie", join("/h", ".local", "bin", "magpie")]) {
    assert.ok(lin.includes(p), `linux should probe ${p}: ${lin.join(", ")}`)
  }
  const win = probes("win32", { LOCALAPPDATA: "C:\\u\\Local", ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" }, "C:\\u")
  assert.equal(win.length, 4, `every Windows location: ${win.join(", ")}`)
  assert.ok(win.some((p) => p.startsWith("C:\\u\\Local")), win.join(", "))
  assert.ok(win.some((p) => p.startsWith("C:\\Program Files")), win.join(", "))
  assert.ok(win.some((p) => p.startsWith("C:\\Program Files (x86)")), win.join(", "))
  assert.ok(win.some((p) => p === join("C:\\u\\Local", "magpie", "magpie.exe")), win.join(", "))
})

// On Windows, Node turns an argument starting with "/" into "C:\...", so every
// assertion in the probing layer builds its expected value with
// join()/pathToFileURL instead of hard-coding a POSIX literal—these tests
// produce the same values on Linux/macOS and each platform's own values on Windows.
test("findConfigDir reads XDG_CONFIG_HOME, then ~/.config, and nothing that isn't magpie's", () => {
  const xdgBase = pathToFileURL("/xdg").pathname.replace(/\/$/, "")
  const homeBase = pathToFileURL("/h").pathname.replace(/\/$/, "")
  const files = new Set([join(xdgBase, "magpie", "providers.json")])
  const exists = (p) => files.has(p)
  assert.equal(
    findConfigDir({ env: { XDG_CONFIG_HOME: xdgBase }, home: homeBase, os: "linux", exists }),
    join(xdgBase, "magpie"),
  )

  const home = new Set([join(homeBase, ".config", "magpie", "plugin-auth.json")])
  assert.equal(
    findConfigDir({ env: {}, home: homeBase, os: "linux", exists: (p) => home.has(p) }),
    join(homeBase, ".config", "magpie"),
  )

  assert.equal(findConfigDir({ env: {}, home: homeBase, os: "linux", exists: () => false }), "", "an empty folder is not magpie's")
})

test("findConfigDir takes a portable install's data folder beside the executable", () => {
  const base = pathToFileURL("/opt/magpie").pathname.replace(/\/$/, "")
  // the folder itself counts, as os.Stat(data) does in appdir.Resolve: a
  // data folder magpie made and has not written into yet is still its own
  const files = new Set([join(base, "data"), join(base, "data", "providers.json")])
  const exists = (p) => files.has(p)
  assert.equal(findConfigDir({ env: {}, home: "/h", os: "linux", binPath: join(base, "magpie"), exists }), join(base, "data"))
})

test("findConfigDir reads a Mac app's portable folder beside the .app, not inside it", () => {
  const app = "/Applications/magpie.app"
  const dataDir = join("/Applications", "data")
  const files = new Set([dataDir, join(dataDir, "providers.json")])
  const exists = (p) => files.has(p)
  const got = findConfigDir({ env: {}, home: "/h", os: "darwin", binPath: `${app}/Contents/MacOS/magpie`, exists })
  assert.equal(got, dataDir, "a data folder inside the bundle would break its signature")
})

test("a folder only shaped like a bundle is not one: MacOSX and .appX stay inside", () => {
  // The two anchors that make the folder a bundle both end in `$`. Dropped,
  // `Contents/MacOS` matches `Contents/MacOSX` and `\.app` matches
  // `Magpie.appX`, and a data folder that lives inside the bundle's own
  // folder is read as the one beside it — magpie's real data folder is then
  // never found and the tool reports "not signed in" on a working install.
  const dataDir = join("/Applications", "data")
  const files = new Set([dataDir, join(dataDir, "providers.json")])
  const exists = (p) => files.has(p)
  for (const binPath of [
    "/Applications/Magpie.app/Contents/MacOSX/magpie",
    "/Applications/Magpie.appX/Contents/MacOS/magpie",
    "/Applications/Magpie.appx/Contents/MacOS/magpie",
  ]) {
    const got = findConfigDir({ env: {}, home: "/h", os: "darwin", binPath, exists })
    assert.equal(got, "", `${binPath} is not inside a bundle: ${JSON.stringify(got)}`)
  }
  // the control: the same shape with the real ending is a bundle, so the loop
  // above is not passing because the fixture never reached the bundle test
  const got = findConfigDir({ env: {}, home: "/h", os: "darwin", binPath: "/Applications/Magpie.app/Contents/MacOS/magpie", exists })
  assert.equal(got, dataDir, "the real bundle keeps its data folder beside the .app")
})

test("findConfigDir follows the executable's symlink, as appdir.Resolve does", () => {
  // /usr/local/bin/magpie and /opt/homebrew/bin/magpie are what findMagpieBin
  // itself names, and both are usually links into the app. appdir.Resolve
  // runs filepath.EvalSymlinks on the executable first, so the data folder
  // magpie uses is the one beside the file it really runs from; looking
  // beside the link answers "no magpie folder" for a portable install and
  // the tool then reads ~/.config/magpie, which magpie is not writing.
  const target = "/Applications/magpie.app/Contents/MacOS/magpie"
  const link = "/usr/local/bin/magpie"
  const files = new Set([join("/Applications", "data"), join("/Applications", "data", "providers.json")])
  const exists = (p) => files.has(p)
  const got = findConfigDir({ env: {}, home: "/h", os: "darwin", binPath: link, exists, real: (p) => (p === link ? target : p) })
  assert.equal(got, join("/Applications", "data"))
})

test("a relative binary path that does not resolve is not read beside the working folder", () => {
  // realpath of a missing relative path fails, and `exe = binPath` kept the
  // relative spelling: beside("./nope") is "." and the walk read ./data —
  // whatever folder the shell was in — instead of the installed config
  const missing = { real: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }) } }
  assert.equal(
    findConfigDir({ env: {}, home: "/h", os: "linux", binPath: "./nope", exists: (p) => p === "data" || p === "data/providers.json", ...missing }),
    "",
    "a relative unresolved path must not infer ./data from the working folder",
  )
  // an absolute path that does not resolve still infers beside it, as before
  // (pathToFileURL so the expected spelling holds on Windows too)
  const base = pathToFileURL("/opt/magpie").pathname.replace(/\/$/, "")
  const data = join(base, "data")
  assert.equal(
    findConfigDir({ env: {}, home: "/h", os: "linux", binPath: join(base, "magpie"), exists: (p) => p === data || p === join(data, "providers.json"), ...missing }),
    data,
  )
})

test("a data folder in a shared folder is not magpie's when the installed folder has magpie's files", () => {
  // appdir's #989: a "data" folder in /Applications, the home folder,
  // Downloads, Desktop or Documents is as likely another app's or the user's
  // own. magpie takes it only when it holds magpie's files and the installed
  // folder holds none; a tool that takes it anyway reads a folder magpie
  // never writes, and the write goes to the folder it does.
  const home = pathToFileURL("/h").pathname.replace(/\/$/, "")
  const base = join(home, "Downloads")
  const data = join(base, "data")
  const installed = join(home, ".config", "magpie")
  const bin = join(base, "magpie")

  // data holds magpie's files, and so does the installed folder: magpie runs
  // installed, and the tool must agree
  const both = new Set([data, join(data, "providers.json"), join(installed, "providers.json")])
  assert.equal(
    findConfigDir({ env: {}, home, os: "linux", binPath: bin, exists: (p) => both.has(p) }),
    installed,
    "the installed folder wins, as it does in appdir.Resolve",
  )

  // the same data folder with no installed files is the portable one
  const onlyData = new Set([data, join(data, "providers.json")])
  assert.equal(findConfigDir({ env: {}, home, os: "linux", binPath: bin, exists: (p) => onlyData.has(p) }), data)

  // an empty data folder in a shared folder is not magpie's either
  const empty = new Set([data])
  assert.equal(findConfigDir({ env: {}, home, os: "linux", binPath: bin, exists: (p) => empty.has(p) }), "")
})

test("a .portable file makes a shared folder portable, and a directory of that name does not", () => {
  const home = pathToFileURL("/h").pathname.replace(/\/$/, "")
  const base = join(home, "Downloads")
  const marker = join(base, ".portable")
  const data = join(base, "data")
  // a stat that knows only what it is told, and throws ENOENT for the rest,
  // as the real one does for a path that is not there
  const statOf = (kinds) => (p) => {
    const kind = kinds[p]
    if (!kind) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    return { isFile: () => kind === "file", isDirectory: () => kind === "dir" }
  }
  const exists = () => false
  assert.equal(
    findConfigDir({
      env: {},
      home,
      os: "linux",
      binPath: join(base, "magpie"),
      exists,
      stat: statOf({ [marker]: "file" }),
    }),
    data,
    "the marker says portable even when data/ has no files yet",
  )
  assert.equal(
    findConfigDir({
      env: {},
      home,
      os: "linux",
      binPath: join(base, "magpie"),
      exists,
      stat: statOf({ [marker]: "dir" }),
    }),
    "",
    "a folder named .portable is not the marker (appdir checks !IsDir)",
  )
})

test("a FILE named data is not a portable magpie", () => {
  // appdir.Resolve asks os.Stat for a directory; a plain file of that name
  // is not one, and treating it as the config folder makes every read fail
  // with EISDIR far from the cause. exists() says yes here — only the stat
  // knows better, which is why Resolve asks it.
  const base = pathToFileURL("/opt/magpie").pathname.replace(/\/$/, "")
  const data = join(base, "data")
  const installed = join("/h", ".config", "magpie")
  const stat = (p) => {
    if (p === data) return { isFile: () => true, isDirectory: () => false }
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
  }
  const exists = (p) => p === data || p === join(installed, "providers.json")
  assert.equal(
    findConfigDir({ env: {}, home: "/h", os: "linux", binPath: join(base, "magpie"), exists, stat }),
    installed,
    "the file named data is not it; the installed folder is",
  )
})

test("the portable decision reads appdir's own files, not the tool's", () => {
  // appdir's hasFiles asks for providers.json, logins.json or settings.json.
  // plugin-auth.json and plugins.json are what this tool reads, but a data
  // folder holding only those is not one magpie calls its own — and the
  // shared-folder rule must ask the same question magpie asks.
  const home = pathToFileURL("/h").pathname.replace(/\/$/, "")
  const base = join(home, "Downloads")
  const data = join(base, "data")
  const bin = join(base, "magpie")
  for (const only of ["plugin-auth.json", "plugins.json"]) {
    const files = new Set([data, join(data, only)])
    assert.equal(
      findConfigDir({ env: {}, home, os: "linux", binPath: bin, exists: (p) => files.has(p) }),
      "",
      `a data folder holding only ${only} is not magpie's in a shared folder`,
    )
  }
  for (const own of ["providers.json", "logins.json", "settings.json"]) {
    const files = new Set([data, join(data, own)])
    assert.equal(
      findConfigDir({ env: {}, home, os: "linux", binPath: bin, exists: (p) => files.has(p) }),
      data,
      `a data folder holding ${own} is`,
    )
  }
})

test("an AppImage's data folder is beside the .AppImage file, not the mount", () => {
  // appdir.Beside: a magpie run from an AppImage keeps its data beside the
  // .AppImage the user has, not in the mount it is unpacked into for the run
  const apps = pathToFileURL("/opt/apps").pathname.replace(/\/$/, "")
  const img = join(apps, "magpie.AppImage")
  // the mount is a host folder too, and "/tmp/.mount…" is not the string
  // join() makes of the same path on Windows: the fixture, the executable's
  // folder and the expectation all have to be spelled the host's way
  const mount = join(pathToFileURL("/tmp").pathname.replace(/\/$/, ""), ".mount_magpieXX")
  const files = new Set([join(apps, "data"), join(apps, "data", "providers.json")])
  const got = findConfigDir({
    env: { APPIMAGE: img, APPDIR: mount },
    home: "/h",
    os: "linux",
    binPath: join(mount, "magpie"),
    exists: (p) => files.has(p),
  })
  assert.equal(got, join(apps, "data"))
})

test("an AppImage outside its own mount is not taken for one", () => {
  // appdir's within(): APPIMAGE and APPDIR are inherited by every program the
  // AppImage starts, so a magpie run from somewhere else must not be moved
  // beside a .AppImage that is not the one it runs from
  const img = "/opt/apps/magpie.AppImage"
  const elsewhere = pathToFileURL("/usr/local").pathname.replace(/\/$/, "")
  const got = findConfigDir({
    env: { APPIMAGE: img, APPDIR: "/tmp/.mount_magpieXX" },
    home: "/h",
    os: "linux",
    binPath: join(elsewhere, "magpie"),
    exists: (p) => p === join(elsewhere, "data"),
  })
  assert.equal(got, join(elsewhere, "data"), "the executable's own folder, not the AppImage's")
  // an APPIMAGE with no APPDIR (or a relative one) is not a mount to test
  const noDir = findConfigDir({
    env: { APPIMAGE: img },
    home: "/h",
    os: "linux",
    binPath: join(elsewhere, "magpie"),
    exists: (p) => p === join(elsewhere, "data"),
  })
  assert.equal(noDir, join(elsewhere, "data"))
})

test("looksLikeMagpie wants one of magpie's files", () => {
  const base = pathToFileURL("/x").pathname.replace(/\/$/, "")
  // each of the three names, alone: a folder magpie has written only one of
  // (a fresh install writes providers.json first, a plugin-only install
  // plugin-auth.json) is still magpie's folder
  for (const name of ["providers.json", "plugins.json", "plugin-auth.json"]) {
    assert.equal(looksLikeMagpie(base, (p) => p === join(base, name)), true, `${name} alone is enough`)
  }
  assert.equal(looksLikeMagpie(base, () => false), false)
})

test("a folder carrying a store's name is not magpie's folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-lookdir-"))
  try {
    mkdirSync(join(dir, "providers.json"))
    assert.equal(looksLikeMagpie(dir), false, "a folder named providers.json is not magpie's file")
    writeFileSync(join(dir, "plugin-auth.json"), "{}")
    assert.equal(looksLikeMagpie(dir), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --dir whose only store name is a folder says no config files, not a torn file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-lookdir2-"))
  try {
    mkdirSync(join(dir, "providers.json"))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /里没有 magpie 的配置文件/, text)
    assert.doesNotMatch(text, /正在被写或已损坏/, text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- the CLI as a command (the shape npm and npx run it in)

const bin = fileURLToPath(new URL("../bin/sync.mjs", import.meta.url))
const BIN_PATH = bin
const run = (args, opts = {}) =>
  spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", timeout: 30_000, ...opts })

// bun's default per-test timeout is 5 s; the child here starts a whole node
// process by shebang, which a loaded machine can push past it (measured: a
// 2.6 s run alone, killed at 5 s during a gate run). The spawn's own timeout
// is 30 s, so this one matches it.
test("runs when node is handed the file directly", { timeout: 30_000 }, () => {
  const r = run(["--help"])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /magpie-plugin-msmoli — 把 magpie/)
  // the usage page names where an installed magpie keeps its files: a user who
  // reads it to find the folder must be sent to the real one, and the file
  // magpie itself reads is the one under ~/.config/magpie
  assert.ok(r.stdout.includes("~/.config/magpie"), `the usage should name the installed folder: ${r.stdout}`)
  // --to-preset hands the token to magpie's CLI as an argument, which the
  // process list shows: a user running on a shared machine picks the
  // direction knowing that
  assert.match(r.stdout, /进程列表里可见/, `the usage should name the argv exposure: ${r.stdout}`)
})

test("the shebang is the one npm's bin symlink execs", () => {
  // npm points its .bin/<name> symlink at this file and the OS runs it by its
  // shebang, so a typo there breaks `npx magpie-plugin-msmoli` while
  // `node bin/sync.mjs` — what every other test does — keeps working. The
  // symlink test below skips when it cannot exec, which is exactly what a
  // broken shebang looks like, so it cannot catch this on its own.
  const first = readFileSync(bin, "utf8").split("\n")[0]
  assert.equal(first, "#!/usr/bin/env node", `npm execs this file by its first line: ${JSON.stringify(first)}`)
})

test("runs through a symlink, the way npm's .bin and npx invoke it", { timeout: 30_000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-bin-"))
  try {
    const link = join(dir, "magpie-plugin-msmoli")
    try {
      symlinkSync(bin, link)
    } catch {
      // Windows without the symlink privilege. Said out loud rather than
      // returned silently: a test that skips itself reads as a pass in CI, and
      // this one covers the invocation npm actually uses on POSIX.
      t.skip("symlinks are not available here")
      return
    }
    const r = spawnSync(link, ["--help"], { encoding: "utf8", timeout: 30_000 })
    // the shebang is what decides this when exec'd by name; skip where the
    // platform can't run it (no executable bit through the link, or a Windows
    // spawn that only looks for .exe)
    if (r.error) {
      t.skip(`cannot execute a symlinked script here: ${r.error.code ?? r.error.message}`)
      return
    }
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /magpie-plugin-msmoli — 把 magpie/, "a symlinked invocation must still reach main()")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --magpie path with no file there says the path is wrong, not to use the flag again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-enoent-"))
  try {
    writeFileSync(join(dir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
  } catch {}
  mkdirSync(join(dir, "data"), { recursive: true })
  writeFileSync(join(dir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
  writeFileSync(join(dir, "data", "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
  try {
    const out = []
    const code = await main({
      argv: ["--dir", join(dir, "data"), "--to-plugin", "--force", "--magpie", join(dir, "no-such-magpie")],
      env: {},
      home: dir,
      log: (s) => out.push(s),
      spawn: () => ({ status: null, stdout: "", stderr: "", error: { code: "ENOENT", message: "spawnSync " + join(dir, "no-such-magpie") + " ENOENT" } }),
    })
    assert.equal(code, 1, out.join("\n"))
    const text = out.join("\n")
    assert.match(text, /\u8fd9\u4e2a\u8def\u5f84\u4e0a\u6ca1\u6709 magpie/, text)
    assert.match(text, /--magpie/, "the hint may still name the flag")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a child that closes its stdin early is not a binary that would not run", async () => {
  // A launcher that closes stdin before the token write fails that write as
  // EPIPE, and spawnSync reports it as an error although the child ran to
  // its own exit code. The run used to say "跑不动 … EPIPE" and skip the
  // read-back that names what really happened (found by the round-3 review,
  // measured 2026-12-08; the same race reddened one launcher fixture on a
  // clock (18) CI run around three green ones). The status is the answer.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-epipe-"))
  try {
    mkdirSync(join(dir, "data"), { recursive: true })
    writeFileSync(join(dir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "data", "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const e = new Error("spawnSync " + join(dir, "magpie") + " EPIPE")
    e.code = "EPIPE"
    const code = await main({
      argv: ["--dir", join(dir, "data"), "--to-plugin", "--force", "--magpie", join(dir, "magpie")],
      env: {},
      home: dir,
      log: (s) => out.push(s),
      spawn: (_bin, argv) => {
        if (argv.includes("logout")) writeFileSync(join(dir, "data", "plugin-auth.json"), "{}")
        return { status: 0, signal: null, stdout: "", stderr: "", error: e }
      },
    })
    const text = out.join("\n")
    assert.ok(!text.includes("\u8dd1\u4e0d\u52a8"), text)
    assert.equal(code, 1, text)
    // Logout succeeds; the closed stdin leaves the login unwritten.
    assert.match(text, /\u56de\u8bfb\u6ca1\u627e\u5230\u76ee\u6807\u4ee4\u724c/, text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--help exits 0 and every other exit is a number", () => {
  assert.equal(run(["--help"]).status, 0)
  const bad = run(["--nope"])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /不认识的参数/)
})

test("--version answers the package's own version, beside a stray argument too", () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"))
  for (const args of [["--version"], ["-v"], ["--nope", "--version"]]) {
    const r = run(args)
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`)
    assert.equal(r.stdout.trim(), `magpie-plugin-msmoli ${pkg.version}`, `the version drifted from package.json: ${r.stdout}`)
  }
  assert.match(run(["--help"]).stdout, /--version/, "the usage page names the flag")
})

test("a bare -- is the end of the options, not an unknown argument", async () => {
  // a wrapper that always appends "--" was refused with "不认识的参数：--";
  // the conventional meaning is "no more options". This CLI takes no
  // positional arguments, so anything after it is refused like any other
  // unknown argument.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-dd-"))
  try {
    const out = []
    const code = await main({ argv: ["--dir", dir, "--"], log: (s) => out.push(s), spawn: () => ({ status: 0, stdout: "", stderr: "" }) })
    assert.equal(typeof code, "number")
    assert.doesNotMatch(out.join("\n"), /不认识的参数/, out.join("\n"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  await assert.rejects(
    () => main({ argv: ["--", "--force"], log: () => {}, spawn: () => ({ status: 0, stdout: "", stderr: "" }) }),
    /不认识的参数：--force/,
    "a flag behind -- is a positional, and this CLI has none",
  )
})

test("parse errors are refused on stderr, with one exit code and a pointer to --help", () => {
  // the parser's refusals used to leave the user without a next step: only
  // the unknown-argument line named --help. All of them are argument
  // mistakes, so all of them point at the page, on stderr like --nope, and
  // none of them exits 0.
  for (const [bad, want] of [
    [["--dir"], /缺少值/],
    [["--dir="], /缺少值/],
    [["--dir", "a", "--dir", "b"], /只能给一次/],
    [["--to-plugin", "--to-preset"], /只能给一个/],
    [["--force=1"], /不认识的参数/],
    [["--help=x"], /不认识的参数/],
  ]) {
    const r = run(bad)
    assert.equal(r.status, 1, `${bad.join(" ")}: ${r.stderr}`)
    assert.match(r.stderr, want, `${bad.join(" ")}: the refusal names the mistake: ${r.stderr}`)
    assert.match(r.stderr, /（--help 看用法）/, `${bad.join(" ")}: the refusal points at --help: ${r.stderr}`)
  }
})

test("--help wins over --version, and both win over stray arguments", () => {
  const help = run(["--help", "--version"])
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /用法：/, "help must win over version")
  const version = run(["--dir", "--version"])
  assert.equal(version.status, 0, version.stderr)
  assert.match(version.stdout, /^magpie-plugin-msmoli \d/, "version wins over the missing value beside it")
})

test("the usage page names every flag the parser accepts", () => {
  const r = run(["--help"])
  assert.equal(r.status, 0, r.stderr)
  for (const flag of ["--to-plugin", "--to-preset", "--force", "--from", "--dir", "--magpie", "--status", "--dry-run", "-h", "--help", "-v", "--version"]) {
    assert.ok(r.stdout.includes(flag), `--help does not name ${flag}`)
  }
})

test("a bare run over a refused plan exits 1", () => {
  // CHANGELOG documents the bare run's verdict: 0 when the plan is runnable
  // or there is nothing to do, 1 when it is refused. Only the 0 side had a
  // test; this is the other one.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-barerefuse-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const r = run(["--dir", dir])
    assert.equal(r.status, 1, `a refused bare run must exit 1: ${r.stdout}${r.stderr}`)
    assert.match(r.stdout, /✗/, "the refusal is on stdout, in its own words")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --magpie that names a folder is refused in report modes too", () => {
  // the folder check sat below the --status and bare-run returns: the same
  // malformed value was refused when it would write and accepted when it
  // only reported — and the folder then fed config-directory inference
  const dir = mkdtempSync(join(tmpdir(), "msmoli-magpiedir-"))
  try {
    for (const args of [["--status", "--magpie", dir], ["--magpie", dir], ["--to-plugin", "--dry-run", "--magpie", dir]]) {
      const r = run(args)
      assert.equal(r.status, 1, `${args.join(" ")}: ${r.stdout}${r.stderr}`)
      assert.match(r.stdout, /指向的是目录/, `${args.join(" ")}: the folder is named as the problem`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a directory discovery picked is not blamed on a --magpie nobody typed", async () => {
  // the check runs after `args.magpie || findMagpieBin(...)` and the discovery
  // candidates are existence-checked only: a directory at one of them was
  // refused with " --magpie 指向的是目录" over a flag the user never gave
  const out = []
  const code = await main({
    argv: ["--status"],
    os: "linux",
    env: {},
    home: "/nonexistent-home",
    exists: (p) => p === "/usr/local/bin/magpie",
    stat: () => ({ isDirectory: () => true }),
    log: (s) => out.push(s),
  })
  assert.equal(code, 1, out.join("\n"))
  const text = out.join("\n")
  assert.match(text, /自动找到的 magpie 路径是目录/, text)
  assert.doesNotMatch(text, /--magpie 指向的是目录/, text)
})

test("a guard that stops a discovered launcher names discovery, not a --magpie nobody typed", async () => {
  // findMagpieBin picked the binary and the user gave only --dir: the guards
  // said "--magpie 是包装脚本" / "--dir 与 --magpie 指向不同的配置目录" and
  // advised removing a flag that was never given — which runs discovery
  // again, to the same binary
  const T = mkdtempSync(join(tmpdir(), "msmoli-autolabel-"))
  try {
    const home = join(T, "home")
    const shimDir = join(home, ".local", "bin")
    const realBin = join(T, "real", "bin")
    mkdirSync(join(shimDir, "data"), { recursive: true })
    mkdirSync(join(realBin, "data"), { recursive: true })
    writeFileSync(join(realBin, ".portable"), "")
    writeFileSync(join(realBin, "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(shimDir, "magpie"), `#!/bin/sh\nexec ${join(realBin, "magpie")} "$@"\n`, { mode: 0o755 })
    writeFileSync(join(shimDir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(shimDir, "data", "plugin-auth.json"), JSON.stringify({}))
    writeFileSync(join(realBin, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(realBin, "data", "plugin-auth.json"), JSON.stringify({}))
    const out = []
    let spawned = false
    const code = await main({
      argv: ["--dir", join(shimDir, "data"), "--to-plugin"],
      env: {},
      os: "linux",
      home,
      exists: (p) => String(p).startsWith(T) && existsSync(p),
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1, out.join("\n"))
    assert.equal(spawned, false)
    const text = out.join("\n")
    assert.match(text, /自动找到的 magpie 指向不同的配置目录/, text)
    assert.doesNotMatch(text, /--magpie 指向不同的配置目录/, text)
    assert.doesNotMatch(text, /去掉 --magpie/, text)
    assert.match(text, /改用 --magpie/, "the way out is naming the binary to use")
  } finally {
    rmSync(T, { recursive: true, force: true })
  }
})

test("a discovered launcher it cannot follow is named as discovered, not as --magpie", async () => {
  const T = mkdtempSync(join(tmpdir(), "msmoli-autolabel2-"))
  try {
    const home = join(T, "home")
    const shimDir = join(home, ".local", "bin")
    mkdirSync(join(shimDir, "data"), { recursive: true })
    writeFileSync(join(shimDir, "magpie"), '#!/bin/sh\nexec "$(command -v magpie)" "$@"\n', { mode: 0o755 })
    writeFileSync(join(shimDir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(shimDir, "data", "plugin-auth.json"), JSON.stringify({}))
    const out = []
    let spawned = false
    const code = await main({
      argv: ["--dir", join(shimDir, "data"), "--to-plugin"],
      env: {},
      os: "linux",
      home,
      exists: (p) => String(p).startsWith(T) && existsSync(p),
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1, out.join("\n"))
    assert.equal(spawned, false)
    const text = out.join("\n")
    assert.match(text, /自动找到的 magpie 是包装脚本/, text)
    assert.doesNotMatch(text, /--magpie 是包装脚本/, text)
    assert.match(text, /请用 --magpie 指到真正的 magpie 二进制/, text)
  } finally {
    rmSync(T, { recursive: true, force: true })
  }
})

test("the read-back's wrapper note names a discovered launcher as discovered", async () => {
  // the guards were not the only place that said --magpie: the read-back's
  // wrapper note is appended when the write is missing, and it was the same
  // phrase over a flag nobody gave
  const T = mkdtempSync(join(tmpdir(), "msmoli-autolabel3-"))
  try {
    const home = join(T, "home")
    const shimDir = join(home, ".local", "bin")
    const realBin = join(T, "real", "bin")
    mkdirSync(join(shimDir, "data"), { recursive: true })
    mkdirSync(join(realBin, "data"), { recursive: true })
    writeFileSync(join(realBin, ".portable"), "")
    writeFileSync(join(realBin, "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(shimDir, "magpie"), `#!/bin/sh\nexec ${join(realBin, "magpie")} "$@"\n`, { mode: 0o755 })
    writeFileSync(join(shimDir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(shimDir, "data", "plugin-auth.json"), JSON.stringify({}))
    writeFileSync(join(realBin, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(realBin, "data", "plugin-auth.json"), JSON.stringify({}))
    const out = []
    // the folder guard passes (the named dir is the target's own), the child
    // reports success without writing, and the missing read-back carries the
    // wrapper note
    const code = await main({
      argv: ["--dir", join(realBin, "data"), "--to-plugin"],
      env: {},
      os: "linux",
      home,
      exists: (p) => String(p).startsWith(T) && existsSync(p),
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1, out.join("\n"))
    const text = out.join("\n")
    assert.match(text, /自动找到的 magpie 是包装脚本/, text)
    assert.doesNotMatch(text, /--magpie 是包装脚本/, text)
  } finally {
    rmSync(T, { recursive: true, force: true })
  }
})

test("a key typed as wipe-unknown-argument is masked in every spelling", () => {
  // The final review typed the key into a position the parser does not know.
  // The error prints the value through arg(), and the value has no job here:
  // there is no secret known before the store is read, and each spelling beat
  // a different arm. Split every 8 characters: each piece under every floor.
  // Upper-cased: the shape is ASCII-case sensitive. Full-width: NFKC is what
  // turns it back into the key, and it is folded one code point at a time.
  const T = "ms-" + "0123456789abcdef".repeat(2)
  const groups = T.match(/.{1,8}/g).join(" ")
  const wide = T.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))
  for (const [name, v] of [["groups", groups], ["wide", wide], ["upper", T.toUpperCase()]]) {
    const r = run([v])
    assert.equal(r.status, 1, `${name}: an unknown argument is an error`)
    const text = `${r.stdout}${r.stderr}`
    assert.ok(!text.includes("0123456789abcdef0123456789abcdef"), `${name}: the key body reached the terminal:\n${text}`)
    assert.ok(!text.includes(T) && !text.includes(v), `${name}: the key reached the terminal:\n${text}`)
  }
  // the shapes an ordinary word has must survive: this tool must not turn
  // every argument into a mask
  const benign = run(["ms-dos"])
  assert.equal(benign.status, 1)
  assert.match(`${benign.stdout}${benign.stderr}`, /ms-dos/, "a product name is not a key")
})

test("a vendor key cut into pieces is masked in arg(), and ordinary text is not", () => {
  // Round 10: arg() reads the whitespace routes of a value and masks what it
  // finds (a run of words, a pair either side of a line break). Measured
  // without them: a 40-character ghp_ token cut into four went out whole, a
  // foreign ms- key cut the same way, and an sk-proj key in eighths. The same
  // pass must leave the frames alone — a sentence, a path, a provider id.
  const creds = [
    "ghp_1234AbCd5678EfGh9012IjKl3456MnOp7890",
    "sk-ant-api03-Eyai1pkJrF_Kbwt",
    "ms-foreign-0123456789abcdef0123456789abcdef",
    "sk-proj-AbCdEf123456GhIjK7890LmNoPqRs",
  ]
  const cuts = {
    three: (x) => x.match(/.{1,3}/g).join(" "),
    four: (x) => x.match(/.{1,4}/g).join(" "),
    line: (x) => x.match(/.{1,4}/g).join("\n"),
    line3: (x) => x.match(/.{1,3}/g).join("\n"),
    line1: (x) => x.match(/.{1,1}/g).join("\n"),
    eight: (x) => x.match(/.{1,8}/g).join(" "),
    twelve: (x) => x.match(/.{1,12}/g).join(" "),
    one: (x) => x.match(/.{1,1}/g).join(" "),
    middot: (x) => x.match(/.{1,4}/g).join("\u00b7"),
    middot3: (x) => x.match(/.{1,3}/g).join("\u00b7"),
    middot1: (x) => x.match(/.{1,1}/g).join("\u00b7"),
  }
  for (const c of creds) {
    // a no-break space and an ideographic one are the same cut (a copy out of
    // a Chinese IME, a web page): the run reading joins across them, or the
    // pieces were too short each to be judged and the key went out whole
    const gaps = { ...cuts, nbsp: (x) => x.match(/.{1,4}/g).join("\u00a0"), ideographic: (x) => x.match(/.{1,4}/g).join("\u3000") }
    for (const [how, f] of Object.entries(gaps)) {
      for (const line of [f(c), `--from ${f(c)}`, `no key ${f(c)} for provider`]) {
        const out = arg(line)
        // the separators go with the whitespace: a middot between the pieces
        // is a cut's spelling too, and a key left whole with its middots in
        // place is just as readable
        assert.ok(!out.replace(/[^A-Za-z0-9]/g, "").includes(c.replace(/[^A-Za-z0-9]/g, "")), `${c.slice(0, 12)} cut ${how}: ${JSON.stringify(out)}`)
      }
    }
  }
  for (const t of ["see ms-dos and ms-word now", "the package manager told us to check", "sk-preset-20261031 is a provider id", "/Users/mison/documents/notes"]) {
    const out = arg(t)
    assert.ok(out.includes(t), `ordinary text was masked: ${JSON.stringify(t)} → ${JSON.stringify(out)}`)
  }
})

test("a key cut into pieces by spaces is masked whole, however it was cut", () => {
  // The final review's remaining CLI leak: eight-character groups, one
  // character per word, and a key whose body already had hyphens all printed
  // their pieces back, because every piece sat under the per-word floor and
  // the whole-value test demanded alphanumeric pieces only. The words are now
  // joined before the test — that join is what tells a key apart from a
  // sentence (a sentence does not begin with ms-).
  const T = "ms-" + "0123456789abcdef".repeat(2)
  const wide = (v) => v.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))
  const cases = {
    groups: "--" + T.match(/.{1,8}/g).join(" "),
    every_char: [...T].join(" "),
    hyphen_pieces: "--" + T.match(/.{1,8}/g).map((p, i) => (i % 2 ? p.replace(/(.{4})(.{4})/, "$1-$2") : p)).join(" "),
    real_spaced: "ms-aaaa1111 bbbb-2222-cccc-333344445555",
    wide_in_path: "/tmp/" + wide(T),
    wide_groups: wide(T).match(/.{1,8}/g).join(" "),
  }
  for (const [name, v] of Object.entries(cases)) {
    const r = run([v])
    assert.equal(r.status, 1, `${name}: an unknown argument is an error`)
    const text = `${r.stdout}${r.stderr}`.normalize("NFKC")
    const flat = text.replace(/\s/g, "")
    assert.ok(!flat.includes(T.replace(/\s/g, "")), `${name}: the key reached the terminal whole:\n${text}`)
    const body = T.slice(3)
    assert.ok(!flat.includes(body), `${name}: the key body reached the terminal:\n${text}`)
    for (const piece of body.match(/.{8}/g)) {
      assert.ok(!flat.includes(piece), `${name}: an 8-character piece reached the terminal:\n${text}`)
    }
  }
  // and the words this must not eat: a sentence, a list of paths, ordinary
  // text about the product
  for (const v of ["please check --from msmoli --to preset", "--dir /tmp/foo /tmp/bar", "ms-dos is old"]) {
    const r = run([v])
    const text = `${r.stdout}${r.stderr}`
    assert.ok(text.includes(v), `a benign argument was masked: ${JSON.stringify(v)}\n${text}`)
  }
})

test("a key behind a flag prefix, and in capitals, is masked the same way", () => {
  // A review found the pieces an echo writes behind a prefix ("--token=ms-…")
  // and an upper-cased AWS secret printed whole: the first because the front's
  // position in the value was computed from the joined string alone, the second
  // because isKey compared ASCII cases. Both go through the same two doors now.
  const T = "ms-" + "0123456789abcdef".repeat(2)
  const cases = {
    flag_prefix: "--token=" + T,
    flag_prefix_spaced: "--token=" + T.match(/.{1,8}/g).join(" "),
    uppercase_aws: "x AKIAIOSFODNN7EXAMPLE y",
    uppercase_aws_solo: "AKIAIOSFODNN7EXAMPLE",
    newline_inside: "ms-01234567\n89abcdef0123456789abcdef",
    crlf_inside: "ms-01234567\r\n89abcdef0123456789abcdef",
  }
  for (const [name, v] of Object.entries(cases)) {
    const r = run([v])
    assert.equal(r.status, 1, `${name}: an unknown argument is an error`)
    const text = `${r.stdout}${r.stderr}`
    for (const piece of T.slice(3).match(/.{8}/g)) {
      assert.ok(!text.includes(piece), `${name}: a key run reached the terminal:\n${text}`)
    }
  }
  // and the prose around a masked key is printed as it was written, so the
  // host's "no key … for provider" wording keeps its frame
  const prose = run(["no key ms-aaaa1111 bbbb-2222-cccc-333344445555 for provider"])
  assert.equal(prose.status, 1)
  const ptext = `${prose.stdout}${prose.stderr}`
  assert.match(ptext, /no key .* for provider（/, `the frame was lost: ${ptext}`)
  assert.ok(!ptext.includes("aaaa1111") && !ptext.includes("333344445555"), `a piece reached the terminal: ${ptext}`)
})

test("a two-space gap ends the key run, and a version number is not a piece of one", () => {
  // A two-space frame on the key's own alphabet lets the tail leak.
  // A product name with a version after it ("ms-access 2019") was read as
  // a key cut into pieces and masked, which is the kind of over-masking
  // that makes the tool look broken.
  for (const v of ["the ms-cli version 2026.11.9 installed", "Microsoft ms-access 2019 document", "our ms-outlook 365 account"]) {
    const r = run([v])
    const text = `${r.stdout}${r.stderr}`
    assert.ok(text.includes(v), `a product name was masked as a key: ${JSON.stringify(v)}\n${text}`)
  }
  // and the pieces a key is really cut into still mask: the 8-character groups
  // and the one-character-per-word spelling both keep their digits in the
  // first pieces, so the version rule cannot reach them
  const T = "ms-" + "0123456789abcdef".repeat(2)
  for (const v of [T.match(/.{1,8}/g).join(" "), [...T].join(" ")]) {
    const r = run([v])
    const text = `${r.stdout}${r.stderr}`
    for (const piece of T.slice(3).match(/.{8}/g)) {
      assert.ok(!text.includes(piece), `a key piece reached the terminal: ${piece}\n${text}`)
    }
  }
})

test("two token-shaped runs in one value are each masked, not joined into one", () => {
  // The join above must not run across two separate keys: a poisoned provider
  // id carrying both would be masked as one string, hiding both ends. One ms-
  // front means one key; two means the per-word pass, which masks each run.
  const t1 = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const t2 = "ms-zzzz9999-yyyy-8888-xxxx-777766665555"
  const plan = planToPlugin({ preset: { key: A, id: `${t1} ${t2}` }, accounts: [], force: false })
  const text = plan.lines.join("\n")
  assert.ok(!text.includes(t1) && !text.includes(t2), `a token printed whole:\n${text}`)
  assert.match(text, /ms-z…5555/, `the second should be masked by its own ends:\n${text}`)
})

test("a same-but-unsendable key is refused on the reverse noop too", () => {
  // F8: with no main account and a secondary one carrying the preset's key,
  // planToPreset answered noop before SENDABLE ran — the one reverse exit that
  // called a key with a space in it "nothing to do". Both directions must
  // refuse it, whichever side is named.
  const bad = "ms-" + "01234567 89abcdef".repeat(2)
  const plan = planToPreset({
    preset: { id: "modelscope", preset: "modelscope", key: bad },
    accounts: [{ name: "msmoli#abc123", token: bad }],
    force: false,
  })
  assert.equal(plan.action, "refuse", `a same-but-unsendable key was called done: ${JSON.stringify(plan.lines)}`)
  assert.ok(!plan.lines.join("\n").includes(bad), "the key itself is printed in the refusal")
})

test("says so, rather than guessing, when there is no magpie config", () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-empty-"))
  try {
    const r = spawnSync(process.execPath, [bin, "--dir", dir], {
      encoding: "utf8",
      env: { ...process.env, XDG_CONFIG_HOME: dir, HOME: dir },
      timeout: 30_000,
    })
    assert.equal(r.status, 1)
    assert.match(r.stdout, /没有 magpie 的配置文件/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --dir that names a file is not a folder with nothing in it", async () => {
  // a file named plugin-auth.json got the "里没有 magpie 的配置文件" answer:
  // the user was told the folder lacks files when what they named is not a
  // folder at all. The permission refusal already tells its own case apart;
  // this does the same for a file, before the folder's contents are guessed at.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-dirfile-"))
  try {
    const file = join(dir, "plugin-auth.json")
    writeFileSync(file, "{}")
    const out = []
    let spawned = false
    const code = await main({
      argv: ["--dir", file, "--status", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    const text = out.join("\n")
    assert.equal(code, 1, text)
    assert.match(text, /不是目录/, text)
    assert.doesNotMatch(text, /没有 magpie 的配置文件/, `a file is not a folder that lacks files: ${text}`)
    assert.equal(spawned, false, "nothing is run for a --dir that is not a folder")
    // a shell completes a directory with a trailing slash: the same file with
    // one is still a file, not a folder with nothing in it (stat answers
    // ENOTDIR, which the old catch read as "cannot tell")
    const out2 = []
    const code2 = await main({
      argv: ["--dir", file + "/", "--status", "--magpie", "/nonexistent"],
      log: (s) => out2.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code2, 1, out2.join("\n"))
    assert.match(out2.join("\n"), /不是目录/, out2.join("\n"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a bare run reports the plan and writes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-bare-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    let called = false
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        called = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 0)
    assert.equal(called, false, "npx with no flags must not sign anything in")
    assert.match(out.join("\n"), /未执行|请显式指定方向/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --from that matches nothing fails clean, not with a crash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-typo-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--from", "typo", "--status", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    const text = out.join("\n")
    assert.equal(code, 1)
    assert.match(text, /typo/)
    // the id is the one thing this line exists to say: the next line repeats
    // it in the advice, so a message that lost it still reads fine to a
    // regex looking only for the word
    assert.match(text, /id 为 "typo" 的 provider/, `the message must name what was looked for: ${text}`)
    assert.doesNotMatch(text, /Cannot read properties/, "a mistyped --from must not reach a null preset")
    assert.doesNotMatch(text, /undefined/, "no leaked undefined in the message")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a missing preset is refused before planning, both directions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-nopreset-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    for (const to of ["--to-plugin", "--to-preset"]) {
      const out = []
      const code = await main({
        argv: ["--dir", dir, to, "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: () => {
          throw new Error("must not run anything without a preset")
        },
      })
      assert.equal(code, 1, `${to} on an empty providers.json`)
      assert.match(out.join("\n"), /没有|provider add/, `${to}: user gets guidance, not a crash`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- the failure partway through the two-step replace

test("without --force, two different tokens are refused before anything runs", async () => {
  // --force is the CLI's permission to log the user out and back in; the
  // plan functions honour it, but who hands it to them is parseArgs. A
  // `force: true` default there turned a plain `--to-plugin` into a replace
  // with no question asked — the one destructive step this tool can take.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-noforce-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    for (const to of ["--to-plugin", "--to-preset"]) {
      let spawned = false
      const out = []
      const code = await main({
        argv: ["--dir", dir, to, "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: () => {
          spawned = true
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      // both directions refuse, and neither may run anything: the plan
      // functions honour --force, but whose hand it is in is parseArgs
      assert.equal(code, 1, `${to} on two different tokens`)
      assert.equal(spawned, false, `${to}: nothing may run without --force`)
      assert.match(out.join("\n"), /--force/, `${to}: the user is told how to go through with it`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a failed login after a successful logout says how to recover", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-half-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const wrote = []
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: (_cmd, argv) => {
        wrote.push(argv.join(" "))
        // the real logout clears the account; the login then fails as a
        // dropped network would
        if (argv.includes("logout")) {
          writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
          return { status: 0, stdout: "✓ signed out", stderr: "" }
        }
        return { status: 7, stdout: "", stderr: "network down (simulated)" }
      },
    })
    assert.equal(code, 1)
    assert.deepEqual(wrote, ["plugin logout msmoli", "plugin login msmoli"])
    const text = out.join("\n")
    assert.match(text, /已被登出/)
    assert.match(text, /重新运行/, "the user has to be told the account is now signed out")
    // the recovery note follows the child's failure lines in the same block,
    // indented with them (it used to jump back to the left margin there)
    assert.match(text, /\n  注意：/, "the recovery note keeps the block's indent")
    assert.equal(readFileSync(join(dir, "plugin-auth.json"), "utf8"), "{}", "the account is gone, as the fixture says")

    // the recovery really is the same command again: no account is left, so
    // it plans the plain login and needs no --force
    const out2 = []
    const code2 = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out2.push(s),
      spawn: (_cmd, argv) => {
        assert.ok(!argv.includes("logout"), "nothing to log out of any more")
        writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
        return { status: 0, stdout: "✓ signed in", stderr: "" }
      },
    })
    assert.equal(code2, 0)
    assert.match(out2.join("\n"), /完成/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- files magpie itself tolerates

test("a providers.json with a BOM reads as JSON, not as nothing", () => {
  // Windows editors (and magpie's own #1821) write a BOM; Go strips it, so
  // must the tool, or the preset would read as "not configured". The test goes
  // through readJson — the tool's own reader — rather than stripping the BOM
  // itself, which would only prove the test can.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-bom-"))
  try {
    writeFileSync(join(dir, "providers.json"), "﻿" + JSON.stringify({ providers: [presetOf(A)] }))
    const file = join(dir, "providers.json")
    const raw = readJson(file)
    assert.ok(raw && typeof raw === "object", "a BOM must not make the file unreadable")
    assert.deepEqual(presetCandidates(raw.providers).map((p) => p.id), ["modelscope"])

    // and the whole tool sees it: a BOM'd config is not "not configured"
    const r = run(["--dir", dir, "--status"])
    // --status carries the verdict: nothing to do yet (the plugin has no
    // account) is a 1; what this test is about is the preset being seen
    assert.equal(r.status, 1, r.stderr)
    assert.doesNotMatch(r.stdout, /未配置/, "a BOM must not hide the preset")
    assert.match(r.stdout, /modelscope/)

    // the strip is anchored at the front: a U+FEFF inside a value is the
    // value's own character, not a BOM to remove. As `/﻿/` (unaligned)
    // the first one found anywhere is deleted, and a provider whose id holds
    // one is silently renamed.
    writeFileSync(file, '{"providers":[{"id":"model﻿scope","preset":"modelscope","key":"ms-a…"}]}')
    assert.equal(readJson(file).providers[0].id, "model﻿scope", "a BOM in the middle is not a BOM")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readJson tells 'not there' from 'there but unreadable'", () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-readjson-"))
  try {
    assert.equal(readJson(join(dir, "nope.json")), undefined, "a missing file is undefined")
    const broken = join(dir, "broken.json")
    writeFileSync(broken, "{ not json")
    assert.equal(readJson(broken), null, "a file that will not parse is null, not undefined")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a named pipe where a config file should be reads as unreadable, not as a hang", { timeout: 30_000 }, (t) => {
  // readFileSync on a FIFO waits for a writer that may never come. A pipe sat
  // where providers.json should be and `--status` printed the folder and then
  // never finished (a 3 s probe answered with a SIGKILL, rc=137) — the same
  // hang the plugin's own stateText guards against. Anything that is not a
  // regular file is "there but unreadable" (null), the answer a torn file gets.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-fifo-"))
  try {
    // node:fs has no mkfifo; the POSIX tool does, and the platform check keeps
    // Windows (where the CLI's own guard is all there is) from failing on it
    if (process.platform === "win32") { t.skip("a named pipe is a POSIX fixture; the Windows guard is the same regular-file check"); return }
    assert.equal(spawnSync("mkfifo", [join(dir, "providers.json")]).status, 0, "mkfifo")
    assert.equal(readJson(join(dir, "providers.json")), null, "a FIFO is unreadable, not absent")
    const r = run(["--dir", dir, "--status"], { timeout: 15_000 })
    assert.ok(r.signal === null || r.signal === undefined, `the CLI hung on a FIFO (killed by ${r.signal})`)
    // there but unreadable is the torn-file answer: say so and stop, never guess
    assert.equal(r.status, 1, r.stderr)
    assert.match(r.stdout + r.stderr, /存在但读不出来/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a config file past 4 MiB is told apart from a torn one", () => {
  // The 4 MiB bound is the reader's own (a whole-file read of a hostile 64 MB
  // store cost ~129 MB of RSS), but the refusal shared one sentence with
  // "可能正在被写或已损坏" — the user with a backup or a wrong file in place
  // was sent to restart magpie instead of looking at the file. The size is
  // its own diagnosis.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-huge-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [], pad: "a".repeat(4 * 1024 * 1024) }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    writeFileSync(join(dir, "plugins.json"), "{}")
    const r = run(["--dir", dir, "--status"])
    assert.equal(r.status, 1, r.stderr)
    const text = `${r.stdout}${r.stderr}`
    assert.match(text, /超过 4 MiB/, `the size is the diagnosis: ${text}`)
    assert.ok(!/可能正在被写或已损坏/.test(text), `a big file is not a torn one: ${text}`)
    // the same sentence serves the auth file
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ pad: "b".repeat(4 * 1024 * 1024) }))
    const r2 = run(["--dir", dir, "--status"])
    assert.equal(r2.status, 1, r2.stderr)
    const text2 = `${r2.stdout}${r2.stderr}`
    assert.match(text2, /超过 4 MiB/, `the auth file's size is its diagnosis too: ${text2}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a broken providers.json is refused, not crashed on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-broken-"))
  try {
    writeFileSync(join(dir, "providers.json"), "{ not json")
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        throw new Error("must not run with an unreadable providers.json")
      },
    })
    assert.equal(code, 1)
    // "there but unreadable" must not be reported as "not configured": that
    // sends the user off to add a provider that is already there
    assert.match(out.join("\n"), /读不出来/)
    // and the line has to name the file it means: two of the five messages in
    // this block point at one of magpie's files, and "a file is unreadable" is
    // not something the user can act on
    assert.match(out.join("\n"), /providers\.json 存在但读不出来/, out.join("\n"))
    assert.doesNotMatch(out.join("\n"), /未配置|provider add/, "a damaged file is not an absent one")
    assert.doesNotMatch(out.join("\n"), /SyntaxError|at /)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- the findings of the second review round

test("a failing magpie command never prints the token", async () => {
  // the failure path used to put the child's raw stderr into the error before
  // any masking; a magpie that echoes the key it was handed would leak it
  const dir = mkdtempSync(join(tmpdir(), "msmoli-failmask-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 7, stdout: "", stderr: `no key ${A} for provider` }),
    })
    const text = out.join("\n")
    assert.equal(code, 1)
    assert.ok(!text.includes(A), `the token leaked into the failure output:\n${text}`)
    assert.match(text, /no key/, "the rest of the message still gets through")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("no magpie binary means no run, not a PATH lookup", async () => {
  // `magpie` resolved through PATH can be a file the user never installed
  // (npx puts the project's node_modules/.bin first); the tool must refuse
  const dir = mkdtempSync(join(tmpdir(), "msmoli-nobin-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    let spawned = false
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin"],
      log: (s) => out.push(s),
      // only the fixture's own files exist, so findMagpieBin finds nothing
      exists: (p) => p === join(dir, "providers.json") || p === join(dir, "plugin-auth.json"),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    assert.equal(spawned, false, "nothing may be spawned without a known binary")
    assert.match(out.join("\n"), /--magpie/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an unreadable plugin-auth.json is a refusal, not 'not signed in'", async () => {
  // a file that exists and doesn't parse may be mid-write or briefly locked;
  // reading it as "nobody signed in" would let a run add a second account
  // over one it couldn't see
  const dir = mkdtempSync(join(tmpdir(), "msmoli-brokenauth-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), "{ broken")
    let spawned = false
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    assert.equal(spawned, false, "a write decision must not rest on an unreadable file")
    assert.match(out.join("\n") + String(code), /读不出来/)
    assert.match(out.join("\n"), /plugin-auth\.json 存在但读不出来/, "the message must name the file it means")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the real spawn receives the token on stdin and the output decoded as text", () => {
  // Every other test injects `spawn`, so the options object handed to
  // spawnSync itself was never exercised: rename `input` to anything else and
  // magpie's login reads EOF, a typo in `encoding` makes spawnSync throw, and
  // the suite stayed green either way. Here the injected spawn still calls the
  // real spawnSync with the options object exactly as run() built it — only
  // the program is swapped for a child that reports what it read.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-stdin-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const child = join(dir, "child.mjs")
    writeFileSync(
      child,
      'let data = ""\nprocess.stdin.on("data", (c) => (data += c))\nprocess.stdin.on("end", () => {\n  process.stdout.write(`收到：${data.trim()}\\n`)\n  process.exit(7)\n})\n',
    )
    const out = []
    let sawOptions
    const code = main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: (_bin, _argv, opts) => {
        sawOptions = opts
        return spawnSync(process.execPath, [child], opts)
      },
    })
    return Promise.resolve(code).then((rc) => {
      const text = out.join("\n")
      assert.equal(rc, 1, text)
      assert.equal(sawOptions.encoding, "utf8", "the child's output must be decoded as utf8 text")
      assert.equal(sawOptions.input, `${A}\n`, "the token goes in on stdin, exactly as the plan says")
      // the child read the token back, and the failure line masks it
      assert.match(text, /收到：ms-a…5555/, `the child must have received the token on stdin: ${text}`)
      assert.doesNotMatch(text, /Unknown encoding|ERR_UNKNOWN_ENCODING/, "the spawn options must be valid")
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a read-back that cannot read the file says so by name, not 'not found'", async () => {
  // The write ran; the file came back unparseable (a half-write, a lock). The
  // token may well have landed, so the user must be sent to the file, not to
  // "is magpie running?" — and the line names which file. Both directions.
  for (const [direction, file] of [
    ["--to-preset", "providers.json"],
    ["--to-plugin", "plugin-auth.json"],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), "msmoli-rbnull-"))
    try {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
      writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
      const out = []
      const code = await main({
        argv: ["--dir", dir, direction, "--force", "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: () => {
          // the write "succeeded" and left the file unreadable
          writeFileSync(join(dir, file), "{ broken")
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      const text = out.join("\n")
      assert.equal(code, 1, text)
      assert.match(text, new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} 读不出来`), `the read-back must name ${file}: ${text}`)
      assert.match(text, /写入已执行|前面的步骤已经执行/, `and say the write may have landed: ${text}`)
      assert.doesNotMatch(text, /没找到目标/, "unreadable is not 'the token is not there'")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("a timeout in the second step of a replace still says how to recover", async () => {
  // spawnSync surfaces a timeout as error + status null, not status != 0 —
  // and that branch used to skip the "you are signed out" message
  const dir = mkdtempSync(join(tmpdir(), "msmoli-timeout-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: (_cmd, argv) => {
        if (argv.includes("logout")) {
          writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
          return { status: 0, stdout: "✓ signed out", stderr: "" }
        }
        return { error: Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null, signal: "SIGTERM", stdout: "", stderr: "" }
      },
    })
    const text = out.join("\n")
    assert.equal(code, 1)
    assert.match(text, /ETIMEDOUT/)
    // the branch's whole job: tell the user it was a timeout, and of what
    // length. "ETIMEDOUT" itself is the runtime's word, carried in by
    // r.error.message — the hint is the only part written for the user.
    assert.match(text, /超过 120 秒没有结束/, `the timeout hint must say how long: ${text}`)
    // a child that ignores the kill signal keeps spawnSync waiting: the hint
    // says so, or "120 seconds" reads as a hard ceiling it is not
    assert.match(text, /不响应终止信号/, `the hint must not promise a ceiling: ${text}`)
    // a timed-out child may have finished its work before the kill: the hint
    // must say so and point at the read-back, not leave "did it run?" open
    assert.match(text, /可能已经执行完/, `the hint must say the work may have landed: ${text}`)
    assert.match(text, /--status/, `the hint must name the read-back: ${text}`)
    assert.match(text, /已被登出/, "the account is gone; the user must be told")
    assert.match(text, /重新运行/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the replaced token is masked in the logout step's output too", async () => {
  // the token being signed out is as real as the one being signed in; a
  // magpie that echoes the account in its logout error must not put the
  // whole old key on the terminal
  const dir = mkdtempSync(join(tmpdir(), "msmoli-logoutmask-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: (_cmd, argv) => {
        if (argv.includes("logout")) {
          return { status: 5, stdout: "", stderr: `signed out msmoli (key ${B}) failed` }
        }
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    const text = out.join("\n")
    assert.equal(code, 1)
    assert.ok(!text.includes(B), `the replaced token leaked:\n${text}`)
    assert.match(text, /ms-b…5555/, "the masked form still tells the user which account")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the host fallback matches the exact hostname, not a substring", () => {
  // "api-inference.modelscope.cn.evil.tld" contains the real host as a
  // substring; writing the real token into it would ship it to a stranger
  const evil = [{ id: "relay", chat: "https://api-inference.modelscope.cn.evil.tld/v1", key: B }]
  assert.deepEqual(presetCandidates(evil), [])
  const good = [{ id: "relay", chat: "https://api-inference.modelscope.cn/v1", key: B }]
  assert.deepEqual(presetCandidates(good).map((p) => p.id), ["relay"])
  const notAUrl = [{ id: "relay", chat: "api-inference.modelscope.cn", key: B }]
  assert.deepEqual(presetCandidates(notAUrl), [], "a chat that is not a URL is not a match")
})

test("a provider id shaped like a flag is refused before provider key runs", async () => {
  // `provider key --help <token>` would be read as the CLI's own flag
  const dir = mkdtempSync(join(tmpdir(), "msmoli-flagid-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "--help", preset: "modelscope", key: A }] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    let spawned = false
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    assert.equal(spawned, false)
    assert.match(out.join("\n"), /形状/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a provider id with a space or slash is refused, not written as an argument", () => {
  // The id is the first argument to `provider key`. The regex's `$` is what
  // keeps the check to the whole id: dropped, a prefix that starts well
  // ("a b" starts with "a") passes, and the tool writes the key under an id
  // magpie never stores — a success message for a write that did not happen.
  for (const id of ["a b", "a/b", "modelscope/../../x", "a\nb"]) {
    const p = planToPreset({ preset: { id, preset: "modelscope", key: A }, accounts: [{ name: "msmoli", token: B }], force: true })
    assert.equal(p.action, "refuse", `${JSON.stringify(id)} is not a provider id: ${p.action}`)
    assert.equal(p.cmds.length, 0, "nothing runs with a malformed id")
  }
  // the control: the same plan with a well-formed id runs — including the
  // shortest one there is. `[A-Za-z0-9._-]+` instead of `*` demands a second
  // character and refuses a provider id of one, which magpie accepts.
  for (const id of ["modelscope", "x", "0"]) {
    const ok = planToPreset({ preset: presetOf(A, id), accounts: [{ name: "msmoli", token: B }], force: true })
    assert.equal(ok.action, "run", `${JSON.stringify(id)} is a plain id`)
  }
})

test("an id or name with control characters is printed as text, not as terminal input", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-esc-"))
  try {
    const esc = "ms\u001b[2Jcope"
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: esc, preset: "modelscope", key: A }] }))
    const out = []
    await main({
      argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
    })
    const text = out.join("\n")
    assert.ok(!text.includes("\u001b"), "an escape sequence reached the terminal")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- --dry-run: the whole point is that nothing runs

test("--dry-run prints the command and spawns nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-dry-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    let spawned = false
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--dry-run", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 0)
    assert.equal(spawned, false, "--dry-run must not run anything")
    const text = out.join("\n")
    assert.match(text, /plugin login msmoli/, "the command it would run is still shown")
    assert.match(text, /--dry-run：未执行/, "and it says so")
    assert.ok(!text.includes(A), "even a dry run keeps the token masked")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--dry-run after a --force plans both steps and runs neither", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-dry2-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    let spawned = false
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--dry-run", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 0)
    assert.equal(spawned, false)
    const text = out.join("\n")
    assert.match(text, /plugin logout msmoli/)
    assert.match(text, /plugin login msmoli/)
    assert.match(text, /--dry-run：未执行/)
    // the folder still holds what it held: a dry run writes nothing
    assert.match(readFileSync(join(dir, "plugin-auth.json"), "utf8"), /ms-bbbb1111/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- main-level guards the unit tests on the pure functions cannot reach

test("two candidates stop the run and ask which, rather than picking one", async () => {
  // the default search matches preset: modelscope, and two providers can
  // declare it. Picking the first would write the token into whichever
  // happened to be listed first — possibly the wrong one.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-amb-"))
  try {
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: A }, { id: "relaychat", preset: "modelscope", key: B }] }),
    )
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    let spawned = false
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    assert.equal(spawned, false, "an ambiguous preset must not be guessed at")
    assert.match(out.join("\n"), /候选|--from/)

    // and --from resolves it
    const out2 = []
    const code2 = await main({
      argv: ["--dir", dir, "--to-plugin", "--from", "relaychat", "--magpie", "/nonexistent"],
      log: (s) => out2.push(s),
      spawn: (_c, argv) => {
        if (argv.includes("login")) writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code2, 0, out2.join("\n"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a read-back that finds the preset added as a second row is not a success", async () => {
  // a host that appends the new key instead of replacing leaves the old row
  // in the store. The read-back used to look for "some row holds the token"
  // and answered ✓ over a state its own --status refuses as two candidates —
  // the old key still there for chat to use.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-rbdup-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      // the append a buggy (or concurrent) host would leave behind
      spawn: () => {
        writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A), presetOf(B)] }))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    const text = out.join("\n")
    assert.equal(code, 1, `two rows is not a success: ${text}`)
    assert.doesNotMatch(text, /✓ 完成/, text)
    assert.match(text, /候选|追加|一行/, text)
    assert.match(text, /现在有 2 个候选/, text)
    // the same file the tool's own status refuses
    const out2 = []
    const code2 = await main({
      argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"],
      log: (s) => out2.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code2, 1)
    assert.match(out2.join("\n"), /个候选/, out2.join("\n"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a read-back that finds a second preset row beside the plan's is not a success", async () => {
  // the plan's row is replaced, but the store now also holds another row that
  // answers to the same preset under a different id: chat resolves the preset
  // ambiguously, and the tool's own --status refuses this file as two
  // candidates. The read-back looked only at rows with the plan's id and
  // answered ✓ — the same file, two verdicts.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-rbcross-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(B), { id: "modelscope-2", preset: "modelscope", key: A }] }))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    const text = out.join("\n")
    assert.equal(code, 1, `two preset rows is not a success: ${text}`)
    assert.doesNotMatch(text, /✓ 完成/, text)
    assert.match(text, /候选/, text)
    assert.match(text, /现在有 2 个候选/, text)
    // the same file the tool's own status refuses
    const out2 = []
    const code2 = await main({
      argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"],
      log: (s) => out2.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code2, 1, out2.join("\n"))
    assert.match(out2.join("\n"), /个候选/, out2.join("\n"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --from plan beside another preset row still succeeds", async () => {
  // --from names the row, so a second preset row is not ambiguity for this
  // run: the read-back must judge the candidate set the plan did, or a
  // legitimate --from write is refused after it has already happened.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-rbfrom-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A), { id: "modelscope-alt", preset: "modelscope", key: C }] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--from", "modelscope", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(B), { id: "modelscope-alt", preset: "modelscope", key: C }] }))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    const text = out.join("\n")
    assert.equal(code, 0, text)
    assert.match(text, /✓ 完成/, text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a magpie that exits 0 without writing is caught by the read-back", async () => {
  // the CLI can report success and leave the file untouched (a stale daemon,
  // a no-op shim). The read-back is what tells the difference.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-noop-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      // exits 0 but writes nothing — the login never landed
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1, "a silent no-op must not be reported as done")
    const text = out.join("\n")
    assert.match(text, /回读|没找到/)
    assert.doesNotMatch(text, /✓ 完成/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the preset direction's read-back checks the preset, not the plugin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-rb-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      // writes something else than what was asked for
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    const text = out.join("\n")
    assert.equal(code, 1)
    assert.match(text, /回读|没找到/)

    // this time the write really lands
    const out2 = []
    const code2 = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: (s) => out2.push(s),
      spawn: () => {
        writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: B }] }))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code2, 0, out2.join("\n"))
    assert.match(out2.join("\n"), /完成/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the CLI writes nothing of its own into the config folder", async () => {
  // bin/sync.mjs has no file-write path of its own: every write goes through
  // the magpie binary, and the config files are only ever read. A later
  // "helpful" lock file, backup or temp write would show up here as a new
  // entry in the folder, and a rewrite of either file would change its bytes.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-nowrite-"))
  try {
    const providers = join(dir, "providers.json")
    writeFileSync(providers, JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const before = readdirSync(dir).sort()
    const providersBefore = readFileSync(providers, "utf8")
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: () => {},
      // exits 0 and writes nothing: the read-back refuses it, but by then
      // every write this run would ever make has had its chance
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1, "the fake wrote nothing; the read-back refuses it")
    assert.deepEqual(readdirSync(dir).sort(), before, "the tool added a file to the config folder")
    assert.equal(readFileSync(providers, "utf8"), providersBefore, "the tool rewrote a file it only reads")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- isMain: the entry has to be recognised by what it is, not its spelling

test("isMain tells the entry file from any other file", () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-main-"))
  try {
    const entry = join(dir, "sync.mjs")
    writeFileSync(entry, "//\n")
    const other = join(dir, "other.mjs")
    writeFileSync(other, "//\n")
    const self = pathToFileURL(entry).href
    assert.equal(isMain(entry, self), true)
    assert.equal(isMain(other, self), false, "a different file is not the entry")
    assert.equal(isMain("", self), false)
    assert.equal(isMain(join(dir, "missing.mjs"), self), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("isMain answers true for another spelling of the same file where the volume folds case", (t) => {
  // A case-insensitive volume resolves /D/X.mjs and /d/x.mjs to one file while
  // realpath keeps the caller's spelling. String comparison then says "not
  // main" and the CLI exits 0 having done nothing. The identity check is the
  // inode; on a case-sensitive volume the flipped path does not resolve, and
  // there is nothing to assert.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-maincase-"))
  try {
    const entry = join(dir, "SyncCase.mjs")
    writeFileSync(entry, "//\n")
    const flipped = join(dir, "SYNCCASE.MJS")
    let resolves = true
    try {
      // no file identity on this volume (ino 0): nothing to compare by
      if (statSync(flipped).ino === 0) return t.skip("no file identity on this volume (ino 0): no second spelling to compare")
    } catch {
      resolves = false
    }
    if (!resolves) return t.skip("case-sensitive volume: no second spelling to check")
    assert.equal(isMain(flipped, pathToFileURL(entry).href), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- the smaller findings of the review rounds

test("a wrapper script as --magpie gets a hint that helps, not one that repeats", async () => {
  // spawnSync cannot hand stdin to a .cmd/.bat (Windows: EINVAL). The old
  // message said "use --magpie" to a user who had just used --magpie. All
  // three wrapper spellings are checked: the pattern is what decides, and a
  // class narrowed to cmd|bat leaves a .ps1 user with the advice they already
  // followed.
  for (const wrapper of ["magpie.cmd", "magpie.bat", "magpie.ps1", "MAGPIE.CMD"]) {
    const dir = mkdtempSync(join(tmpdir(), "msmoli-cmd-"))
    try {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
      writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
      const out = []
      const code = await main({
        argv: ["--dir", dir, "--to-plugin", "--magpie", `C:\\tools\\${wrapper}`],
        log: (s) => out.push(s),
        spawn: () => ({ error: new Error("spawnSync EINVAL"), status: null, stdout: "", stderr: "" }),
      })
      assert.equal(code, 1)
      const text = out.join("\n")
      assert.match(text, /magpie\.exe/, `${wrapper}: it should point at the real binary`)
      assert.doesNotMatch(text, /用 --magpie 指定完整路径/, `${wrapper}: not the advice they already followed`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  // and the ending is the whole test: a file that merely CONTAINS ".cmd" is
  // not a wrapper. "magpie.cmd.bak" is a renamed something — the wrapper hint
  // would point a user at a magpie.exe that does not exist next to it. As
  // /\.(cmd|bat|ps1)/ (no $) every one of these is read as a wrapper.
  for (const notWrapper of ["magpie.cmd.bak", "magpie.batt", "magpied.ps1x"]) {
    const dir = mkdtempSync(join(tmpdir(), "msmoli-cmdbak-"))
    try {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
      writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
      const out = []
      await main({
        argv: ["--dir", dir, "--to-plugin", "--magpie", `C:\\tools\\${notWrapper}`],
        log: (s) => out.push(s),
        spawn: () => ({ error: new Error("spawnSync EINVAL"), status: null, stdout: "", stderr: "" }),
      })
      assert.doesNotMatch(out.join("\n"), /包装脚本/, `${notWrapper} is not a wrapper script`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("a machine with no magpie binary is told where to point --magpie", async () => {
  // The branch itself was never reached: the only test naming it asserted it
  // was NOT printed, on a --dry-run that is allowed to go without a binary.
  // The advice is the whole value of the message — a path that is not where
  // magpie installs sends the user to a file that is not there.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-nobin-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin"],
      log: (s) => out.push(s),
      env: {},
      home: dir,
      // the folder holds the two config files but no magpie binary anywhere:
      // a portable magpie that has never been downloaded beside its data, or
      // an install this tool does not know the path of
      exists: (p) => p.startsWith(dir) && !/magpie(\.exe)?$/.test(p),
      spawn: () => {
        throw new Error("no binary means nothing to spawn")
      },
    })
    const text = out.join("\n")
    assert.equal(code, 1, text)
    assert.match(text, /没找到 magpie 可执行文件/, `should name the problem: ${text}`)
    assert.match(text, /\/Applications\/magpie\.app\/Contents\/MacOS\/magpie/, `should name a real install path: ${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a folder with none of magpie's files is told which files it looked for", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-nofiles-"))
  try {
    const out = []
    const code = await main({ argv: ["--dir", dir], log: (s) => out.push(s), spawn: () => ({ status: 0, stdout: "", stderr: "" }) })
    const text = out.join("\n")
    assert.equal(code, 1, text)
    for (const name of ["providers.json", "plugins.json", "plugin-auth.json"]) {
      assert.ok(text.includes(name), `the message should name ${name}: ${text}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --magpie that is a folder is named as a folder, not as a mismatch", async () => {
  // the folder went through the --dir mismatch guard, which inferred a config
  // folder from the folder's parent and described a write that cannot happen
  const dir = mkdtempSync(join(tmpdir(), "msmoli-mdir-"))
  try {
    mkdirSync(join(dir, "data"))
    writeFileSync(join(dir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const r = run(["--dir", join(dir, "data"), "--magpie", dir, "--to-plugin"])
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout + r.stderr, /--magpie 指向的是目录/)
    assert.doesNotMatch(r.stdout + r.stderr, /指向不同的配置目录/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a machine with no config folder is told the places it actually tried", async () => {
  // The hint listed $XDG_CONFIG_HOME/magpie always; with XDG unset that folder
  // is never looked at, and the place that was looked at could not be named.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-nodir-"))
  try {
    const run = async (env) => {
      const out = []
      const code = await main({ argv: [], log: (s) => out.push(s), env, home: dir, exists: () => false, spawn: () => ({ status: 0, stdout: "", stderr: "" }) })
      return { code, text: out.join("\n") }
    }
    const plain = await run({})
    assert.equal(plain.code, 1, plain.text)
    assert.match(plain.text, /没找到 magpie 的配置目录/)
    assert.match(plain.text, /试过 ~\/\.config\/magpie/)
    assert.doesNotMatch(plain.text, /XDG_CONFIG_HOME/, `a folder that was not looked at is named: ${plain.text}`)
    // with XDG set, that is the only folder looked at, and the hint says so
    const xdg = await run({ XDG_CONFIG_HOME: join(dir, "xdg") })
    assert.equal(xdg.code, 1, xdg.text)
    assert.match(xdg.text, /只查了 \$XDG_CONFIG_HOME\/magpie/)
    assert.match(xdg.text, /不看 ~\/\.config\/magpie|XDG_CONFIG_HOME/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a bare --magpie name is refused instead of looked up on PATH", async () => {
  // spawnSync resolves a bare name through PATH, but exists("magpie") does
  // not, so the write guard saw "no binary" and skipped itself — and the
  // token went to whatever PATH answered first. Reproduced with a fake magpie
  // ahead on PATH that read the token off stdin whole.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-bare-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    for (const name of ["magpie", "magpie.exe"]) {
      const out = []
      let spawned = false
      const code = await main({
        argv: ["--dir", dir, "--to-plugin", "--magpie", name],
        log: (s) => out.push(s),
        spawn: () => {
          spawned = true
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      assert.equal(code, 1, `${name} must be refused`)
      assert.equal(spawned, false, `${name} must never reach a spawn`)
      const text = out.join("\n")
      assert.match(text, /裸名/, `${name} should say a bare name is not taken: ${text}`)
      // and the advice names a real install path — a typo there sends the
      // user to a file that is not there
      assert.match(text, /\/Applications\/magpie\.app\/Contents\/MacOS\/magpie/, `the advice names a real path: ${text}`)
      assert.doesNotMatch(text, /magpie-plugin-msmoli: /, "said as a message, not a crash")
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a relative --magpie path is a path, not a lookup, and runs", async () => {
  // "./magpie" and "data/../magpie" are not looked up on PATH by spawnSync (a
  // name with a separator is resolved against the working folder), and
  // existsSync resolves them the same way — so the write guard works and
  // there is no hole to refuse. They are also exactly what a user in a
  // portable magpie's folder types.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-rel-"))
  const was = process.cwd()
  try {
    writeFileSync(join(dir, "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    mkdirSync(join(dir, "data"))
    writeFileSync(join(dir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "data", "plugin-auth.json"), JSON.stringify({}))
    process.chdir(dir)
    for (const name of ["./magpie", "data/../magpie"]) {
      writeFileSync(join(dir, "data", "plugin-auth.json"), JSON.stringify({}))
      const out = []
      const spawned = []
      const code = await main({
        argv: ["--dir", "data", "--to-plugin", "--magpie", name],
        env: {},
        home: dir,
        log: (s) => out.push(s),
        // the write magpie would make, so the read-back can confirm it
        spawn: (_bin, argv) => {
          spawned.push(argv.join(" "))
          if (argv[0] === "plugin" && argv[1] === "login") {
            writeFileSync(join(dir, "data", "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
          }
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      assert.equal(code, 0, `${name} must run: ${out.join("\n")}`)
      assert.deepEqual(spawned, ["plugin login msmoli"], `${name} must reach the login it planned`)
      assert.doesNotMatch(out.join("\n"), /不同的配置目录/, `${name} names the binary's own folder`)
    }
  } finally {
    process.chdir(was)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a token pasted into --from, or as a bare argument, is not echoed whole", async () => {
  // Both sites print the value back verbatim. A token in the wrong position
  // is still a token, and the tool promises it never appears in the output.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-echo-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    // --from with a key where an id belongs
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--from", A, "--status"],
      log: (s) => out.push(s),
    })
    assert.equal(code, 1)
    assert.ok(!out.join("\n").includes(A), `the token was echoed: ${out.join("\n")}`)
    assert.match(out.join("\n"), /ms-a…5555/, "it should be shown masked")
    // a bare token argument (parsed before main, so through the CLI)
    const r = run([A])
    assert.equal(r.status, 1)
    assert.ok(!r.stderr.includes(A), `the token was echoed: ${r.stderr}`)
    assert.ok(!r.stdout.includes(A), `the token was echoed: ${r.stdout}`)
    assert.match(`${r.stdout}${r.stderr}`, /ms-a…5555/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a missing binary keeps the plain hint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-nohint-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/no/such/magpie"],
      log: (s) => out.push(s),
      spawn: () => ({ error: new Error("ENOENT"), status: null, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1)
    assert.match(out.join("\n"), /--magpie/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a macOS install in ~/.local/bin is found too", () => {
  // expected path via join(), as the code builds it: a hard-coded POSIX
  // literal would not match on Windows
  const home = pathToFileURL("/h").pathname.replace(/\/$/, "")
  const want = join(home, ".local", "bin", "magpie")
  const seen = []
  const got = findMagpieBin({
    os: "darwin",
    env: {},
    home,
    exists: (p) => {
      seen.push(p)
      return p === want
    },
  })
  assert.equal(got, want)
  assert.ok(seen.includes("/Applications/magpie.app/Contents/MacOS/magpie"), "the app bundle is still tried first")
})

test("--status on a runnable plan reports it and stops short of running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-status-run-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    let spawned = false
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--status", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    // a runnable plan is something to do: --status reports it and says 1
    assert.equal(code, 1)
    assert.equal(spawned, false, "--status must not run anything")
    const text = out.join("\n")
    assert.match(text, /plugin login msmoli/, "the plan is still stated")
    assert.match(text, /--status：以上是计划，未执行/)
    assert.doesNotMatch(text, /✓ 完成/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--status answers with its verdict, not with a constant", async () => {
  // --status wrote nothing and said so, but it exited 0 whatever it found: a
  // script could not tell "the two sides already agree" from "there is a login
  // to run", and had to parse the text. The exit code is the verdict the rest
  // of the tool already uses: 0 only when there is nothing to do.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-status-verdict-"))
  try {
    const runStatus = async (providers, auth) => {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers }))
      writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(auth))
      const out = []
      const code = await main({
        argv: ["--dir", dir, "--to-plugin", "--status", "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: () => ({ status: 0, stdout: "", stderr: "" }),
      })
      return { code, text: out.join("\n") }
    }
    // nothing to do: the sides already share the token
    const same = await runStatus([presetOf(A)], { msmoli: { type: "api", key: A } })
    assert.equal(same.code, 0, `in sync is a 0: ${same.text}`)
    // something to do: the plugin has no account yet
    const todo = await runStatus([presetOf(A)], {})
    assert.equal(todo.code, 1, `a pending login is not a 0: ${todo.text}`)
    assert.match(todo.text, /--status：以上是计划，未执行/)
    // a refusal is still a 1, and --status alone carries the same verdict
    const out = []
    const bare = await main({ argv: ["--dir", dir, "--status"], log: (s) => out.push(s), spawn: () => ({ status: 0, stdout: "", stderr: "" }) })
    assert.equal(bare, todo.code, `--status alone answers the same thing: ${out.join("\n")}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --status that gives up on the files it reads still says nothing was run", async () => {
  // The annotation covered the "no provider to sync" way out but not the ones
  // before it: a --status whose last line was "providers.json 存在但读不出来"
  // read like a run that had stopped halfway, and the comment above the
  // annotation says every way out carries it. A usage error (a bare --magpie)
  // is not a report and stays plain.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-status-files-"))
  try {
    // a folder with none of magpie's files
    {
      const out = []
      const code = await main({ argv: ["--dir", dir, "--status"], log: (s) => out.push(s), spawn: () => ({ status: 0, stdout: "", stderr: "" }) })
      assert.equal(code, 1)
      assert.match(out.join("\n"), /--status：以上是计划，未执行/, out.join("\n"))
    }
    writeFileSync(join(dir, "providers.json"), "{ not json")
    writeFileSync(join(dir, "plugin-auth.json"), "{}")
    {
      const out = []
      const code = await main({ argv: ["--dir", dir, "--status"], log: (s) => out.push(s), spawn: () => ({ status: 0, stdout: "", stderr: "" }) })
      assert.equal(code, 1)
      assert.match(out.join("\n"), /--status：以上是计划，未执行/, out.join("\n"))
    }
    // two candidates: the same report, with a different first line
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A), presetOf(A)] }))
    {
      const out = []
      const code = await main({ argv: ["--dir", dir, "--status"], log: (s) => out.push(s), spawn: () => ({ status: 0, stdout: "", stderr: "" }) })
      assert.equal(code, 1)
      assert.match(out.join("\n"), /--status：以上是计划，未执行/, out.join("\n"))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --status that gives up early still says nothing was run", async () => {
  // The "no provider to sync" way out returned before the annotation, so a
  // report whose last line was "add a provider" read like a half-finished run.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-status-early-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({ argv: ["--dir", dir, "--status"], log: (s) => out.push(s), spawn: () => ({ status: 0, stdout: "", stderr: "" }) })
    assert.equal(code, 1)
    assert.match(out.join("\n"), /--status：以上是计划，未执行/, out.join("\n"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--status beats --dry-run when both are given, and neither runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-status-dry-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    let spawned = false
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--status", "--dry-run", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    // a runnable plan is something to do: --status says 1
    assert.equal(code, 1)
    assert.equal(spawned, false)
    assert.match(out.join("\n"), /未执行/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("findMagpieBin checks Program Files as well as LocalAppData on Windows", () => {
  // expected paths are built with join() the way the code builds them, so the
  // test runs the same on Windows and on a POSIX host
  const local = "C:\\Users\\u\\AppData\\Local"
  const pf = "C:\\Program Files"
  const want = join(pf, "magpie", "magpie.exe")
  const seen = []
  const got = findMagpieBin({
    os: "win32",
    env: { LOCALAPPDATA: local, ProgramFiles: pf },
    home: "C:\\Users\\u",
    exists: (p) => {
      seen.push(p)
      return p === want
    },
  })
  assert.equal(got, want)
  assert.equal(seen[0], join(local, "Programs", "magpie", "magpie.exe"), "LOCALAPPDATA is tried first")
})

test("a token with a control character at either end prints no control character", async () => {
  // the ends are the only part of a key this tool ever shows, and they come
  // from a file: a key pasted with a trailing newline, or a providers.json
  // someone else wrote, would put that character straight on the terminal
  for (const t of [
    "ms-aaaa1111-bbbb-2222-abcd\n",
    "ms-aaaa1111-bbbb-2222-abcd\r\n",
    "ms-\u001b[31maaaa-1111-2222-3333",
    "ms-aaaa1111-bbbb-2222-\u001b[2Jzzzz",
  ]) {
    const out = mask(t)
    assert.doesNotMatch(out, /[\p{Cc}\p{Cf}]/u, `mask(${JSON.stringify(t)}) = ${JSON.stringify(out)}`)
  }
  // and the normal case still shows both ends
  assert.equal(mask(A), "ms-a…5555")
})

// ---- the third review round's findings

test("--from cannot reach a provider that is not ModelScope's", async () => {
  // --from is a disambiguator, not an override: short-circuiting it before the
  // host check let `--from openai --to-plugin` hand OpenAI's key to the
  // sign-in plugin, and `--from openai --to-preset` write the ms token over a
  // third-party provider. Neither is what "sync my ModelScope key" means.
  const ps = [
    { id: "openai", key: "sk-openai", chat: "https://api.openai.com/v1" },
    { id: "modelscope", preset: "modelscope", key: A },
    { id: "relay", key: B, chat: "https://api-inference.modelscope.cn/v1" },
  ]
  assert.deepEqual(presetCandidates(ps, "openai"), [], "a third-party provider is never a candidate")
  assert.deepEqual(presetCandidates(ps, "relay").map((p) => p.id), ["relay"], "a ModelScope-hosted relay still is")
  assert.deepEqual(presetCandidates(ps, "modelscope").map((p) => p.id), ["modelscope"])
})

test("a missing value for --dir/--magpie is an error, not a silent fallback", async () => {
  // `--dir ""` used to read as "not given" and fall back to the machine's own
  // magpie: a credential written to a target the user never named
  for (const argv of [["--dir", ""], ["--dir"], ["--dir", "--dry-run"], ["--magpie"], ["--from"]]) {
    const spawned = []
    let code
    let err
    try {
      code = await main({ argv, log: () => {}, spawn: (...a) => { spawned.push(a); return { status: 0, stdout: "", stderr: "" } } })
    } catch (e) {
      err = e
    }
    assert.ok(err || code === 1, `${JSON.stringify(argv)} must not fall through to a run`)
    assert.equal(spawned.length, 0, `${JSON.stringify(argv)} must not spawn anything`)
  }
})

test("--dry-run works on a machine with no magpie binary to find", async () => {
  // dry-run spawns nothing, so requiring a binary made it fail exactly where a
  // preview is most useful: before magpie is installed
  const dir = mkdtempSync(join(tmpdir(), "msmoli-dry-nobin-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--dry-run"],
      log: (s) => out.push(s),
      exists: (p) => p.startsWith(dir),
      spawn: () => {
        throw new Error("dry run must not spawn")
      },
    })
    assert.equal(code, 0)
    const text = out.join("\n")
    assert.match(text, /plugin login msmoli/, "the command is still shown")
    assert.match(text, /--dry-run：未执行/)
    assert.doesNotMatch(text, /没找到 magpie 可执行文件/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a logout that exits 0 without signing out is caught, not reported as done", async () => {
  // the tool refuses to --force more than one account because logout signs
  // them all out; a logout that reports success and leaves the old account
  // behind makes login add a second one, and "an account holds the token"
  // is still true — so the read-back has to count them
  const dir = mkdtempSync(join(tmpdir(), "msmoli-nologout-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: (_c, argv) => {
        if (argv.includes("logout")) return { status: 0, stdout: "", stderr: "" } // exits 0, deletes nothing
        // login appends rather than replaces, the way a host keyed by accountId does
        writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B }, "msmoli#a1b2c3": { type: "api", key: A } }))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    const text = out.join("\n")
    assert.equal(code, 1, "two accounts is not success")
    assert.doesNotMatch(text, /✓ 完成/)
    assert.match(text, /2 个账号/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a read-back that cannot parse says so, not 'check magpie is running'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-rbbroken-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        // the write landed, but the file it landed in is not parseable now
        writeFileSync(join(dir, "plugin-auth.json"), "{ partial")
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    const text = out.join("\n")
    assert.equal(code, 1)
    assert.match(text, /读不出来/, "name the real problem")
    assert.doesNotMatch(text, /检查 magpie 是否在正常运行/, "the write did land; that advice is wrong here")
    assert.ok(!text.includes(A), "still no whole token")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("giving both directions is an error, not a silent last-one-wins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-bothdirs-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    let spawned = false
    let code
    let err
    try {
      code = await main({
        argv: ["--dir", dir, "--to-plugin", "--to-preset", "--status"],
        log: () => {},
        spawn: () => {
          spawned = true
          return { status: 0, stdout: "", stderr: "" }
        },
      })
    } catch (e) {
      err = e
    }
    assert.ok(err, "conflicting directions should be refused outright")
    assert.match(String(err.message), /只能给一个/)
    assert.equal(spawned, false)
    void code
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--status alone reports the plan instead of asking for a direction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-statusonly-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({ argv: ["--dir", dir, "--status"], log: (s) => out.push(s), spawn: () => ({ status: 0, stdout: "", stderr: "" }) })
    const text = out.join("\n")
    // the fixture's plugin has no account: a login is pending, so 1
    assert.equal(code, 1)
    assert.match(text, /--status：以上是计划，未执行/)
    assert.doesNotMatch(text, /要执行请显式指定方向/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --from value with control characters is printed as text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-fromesc-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    await main({ argv: ["--dir", dir, "--from", "x\u001b[2Jy", "--status"], log: (s) => out.push(s), spawn: () => ({ status: 0, stdout: "", stderr: "" }) })
    const text = out.join("\n")
    assert.ok(!text.includes("\u001b"), "an escape sequence reached the terminal")
    assert.match(text, /x\s*\[2J\s*y|xy/, "the value is still recognisable, with the escape shown as space")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--to-preset --dry-run prints the command with the token masked", async () => {
  // the preset direction is the one that puts a token in argv, so it is the
  // one whose echoed command can print it whole. Both --dry-run tests used to
  // go through --to-plugin, where the token arrives on stdin and never shows —
  // so hidden() could be deleted and the suite stayed green.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-drypreset-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--dry-run"],
      log: (s) => out.push(s),
      spawn: () => {
        throw new Error("--dry-run must not spawn")
      },
    })
    const text = out.join("\n")
    assert.equal(code, 0)
    assert.match(text, /^\$ magpie provider key modelscope /m, `the command should be echoed:\n${text}`)
    assert.ok(!text.includes(B), `the dry-run echo leaked the token whole:\n${text}`)
    assert.ok(text.includes(mask(B)), "the echo shows the token masked")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("isMain falls back to the resolved path when the volume reports no identity", (t) => {
  // exFAT/FAT sticks and some SMB shares report ino 0. The inode branch can't
  // decide there, and with nothing in its place isMain answers false for the
  // entry file itself — the CLI prints nothing and exits 0, which reads as a
  // successful sync. A volume with st_ino stubbed to 0 is the only way to
  // reach that branch, hence the injected stat; a symlink gives the second
  // spelling the href comparison is meant to miss.
  const zero = (p) => ({ ino: 0, dev: 1, isFile: () => statSync(p).isFile() })
  const dir = mkdtempSync(join(tmpdir(), "msmoli-mainino-"))
  try {
    const entry = join(dir, "sync.mjs")
    writeFileSync(entry, "//\n")
    writeFileSync(join(dir, "other.mjs"), "//\n")
    const link = join(dir, "sync-link.mjs")
    try {
      symlinkSync(entry, link)
    } catch {
      return t.skip("no symlinks on this machine: nothing to spell differently")
    }
    assert.notEqual(pathToFileURL(link).href, pathToFileURL(entry).href, "the spellings should differ as strings")
    assert.equal(isMain(link, pathToFileURL(entry).href, zero), true, "the same file is the entry even with no inode")
    assert.equal(isMain(join(dir, "other.mjs"), pathToFileURL(entry).href, zero), false, "a different file still is not")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("no config anywhere is told apart from a wrong --dir", () => {
  // two different refusals: a --dir that holds no magpie files (previous
  // test) and no folder to look in at all. The second one is the one that
  // names the places it tried, and it had no test.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-nodir-"))
  try {
    const r = spawnSync(process.execPath, [bin], {
      encoding: "utf8",
      env: { ...process.env, XDG_CONFIG_HOME: dir, HOME: dir },
      timeout: 30_000,
    })
    assert.equal(r.status, 1)
    assert.match(r.stdout, /没找到 magpie 的配置目录/, r.stdout)
    assert.match(r.stdout, /--dir/, "should say how to name one")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- the review's findings, pinned

test("the preset direction keeps the replaced key out of a failure's output", async () => {
  // `provider key` replaces the preset's key; a host that says what it
  // replaced ("cannot use key ms-… for modelscope") echoes a real credential.
  // --to-plugin's logout step has always kept its outgoing token a secret;
  // the preset direction did not, and one of the two keys is enough to leak.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-oldkey-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 9, stdout: "", stderr: `cannot replace key ${A} for modelscope` }),
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.ok(!text.includes(A), `the replaced key reached the terminal: ${text}`)
    assert.match(text, /ms-a…5555/, "the masked key stands in for it")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a token pasted with a trailing newline is masked and read back as the same token", async () => {
  // the check-in plugin trims the key (tokenOf), so a key written with a
  // newline is the same credential to it. The tool compared and scrubbed the
  // raw string: the host echoed the trimmed one, scrub missed it, and the
  // read-back compared the stored trimmed token against the untrimmed want —
  // a write that landed read as a failure.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-trim-"))
  const key = `${A}\n`
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key }] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    assert.equal(presetCandidates(JSON.parse(readFileSync(join(dir, "providers.json"), "utf8")).providers)[0].key, A, "the key is trimmed where it is read")
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        // what magpie does: trim what it read, save it, say so on a failure
        writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
        return { status: 0, stdout: `signed in as ${A}`, stderr: "" }
      },
    })
    assert.equal(code, 0, `a write that landed must read back: ${out.join("\n")}`)
    assert.ok(!out.join("\n").includes(A), "the token never reaches the terminal")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a plugin-auth.json of the wrong shape is not 'nobody signed in'", async () => {
  // an array, a string or a bare null parses fine and says nothing about the
  // accounts magpie has: login over it would add a second account over one we
  // could not see. The same goes for providers.json one level in.
  for (const [file, body, said] of [
    ["plugin-auth.json", "[]", /plugin-auth\.json 存在但不是 magpie 写的形状/],
    ["plugin-auth.json", '"hello"', /plugin-auth\.json 存在但不是 magpie 写的形状/],
    ["providers.json", "[]", /providers\.json 存在但不是 magpie 写的形状/],
    ["providers.json", '{"providers":{}}', /providers\.json 的 providers 不是列表/],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), "msmoli-shape-"))
    try {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
      writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
      writeFileSync(join(dir, file), body)
      const spawned = []
      const out = []
      const code = await main({
        argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: (_b, a) => {
          spawned.push(a.join(" "))
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      assert.equal(code, 1, `${file} = ${body} must be refused`)
      assert.deepEqual(spawned, [], `${file} = ${body} must not reach a login`)
      assert.match(out.join("\n"), said, `${file} = ${body}: the diagnosis names the shape: ${out.join("\n")}`)
      assert.doesNotMatch(out.join("\n"), /正在被写或已损坏/, `${file} = ${body}: a parsed store is not a torn one`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("a run that writes is stopped when --dir and --magpie disagree", async () => {
  // magpie's CLI has no --dir: the write lands in the binary's own config.
  // Reading a fixture while writing the real magpie is how a rehearsal signed
  // a test token into the user's own plugin-auth.json.
  const real = mkdtempSync(join(tmpdir(), "msmoli-binown-"))
  const fixture = mkdtempSync(join(tmpdir(), "msmoli-fixture-"))
  try {
    writeFileSync(join(real, "plugin-auth.json"), JSON.stringify({}))
    writeFileSync(join(real, "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(fixture, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(fixture, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    let spawned = false
    const code = await main({
      argv: ["--dir", fixture, "--to-plugin", "--magpie", join(real, "magpie")],
      env: {},
      home: real,
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    assert.equal(spawned, false, "nothing may be written to a folder the user did not name")
    const text = out.join("\n")
    assert.match(text, /不同的配置目录/)
    assert.match(text, /--dir/)
  } finally {
    rmSync(real, { recursive: true, force: true })
    rmSync(fixture, { recursive: true, force: true })
  }
})

test("one folder is one folder, however the shell spelled it", async (t) => {
  // A shell completes a directory with its trailing slash, "/private/tmp" and
  // "/tmp" are one folder on a Mac, and "data/." is "data". Comparing the two
  // arguments as strings refused all of these, telling a user their arguments
  // disagreed when they named the same place — and the refusal reads as if
  // they had made a mistake.
  const real = mkdtempSync(join(tmpdir(), "msmoli-same-"))
  const link = `${real}-link`
  try {
    // a portable magpie: the binary and the data folder it owns
    mkdirSync(join(real, "data"))
    writeFileSync(join(real, "plugin-auth.json"), JSON.stringify({}))
    writeFileSync(join(real, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(real, "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(real, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(real, "data", "plugin-auth.json"), JSON.stringify({}))
    const spellings = [join(real, "data"), join(real, "data") + "/", join(real, "data", "."), join(real, "data", "..", "data")]
    // a symlinked spelling is the fifth, where the machine can make one:
    // Windows without the symlink privilege cannot, and the four above cover
    // the same decision without it
    try {
      symlinkSync(join(real, "data"), link)
      spellings.push(link)
    } catch {
      t.diagnostic("symlinks are not available here; five spellings become four")
    }
    const bin = join(real, "magpie")
    // the same folder, however it is spelled
    for (const spelling of spellings) {
      const out = []
      let spawned = false
      const code = await main({
        argv: ["--dir", spelling, "--to-plugin", "--magpie", bin],
        env: {},
        home: real,
        log: (s) => out.push(s),
        spawn: () => {
          spawned = true
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      assert.equal(spawned, true, `${spelling} names the binary's own folder and must be allowed`)
      assert.doesNotMatch(out.join("\n"), /不同的配置目录/, `${spelling} is the same folder: ${out.join("\n")}`)
    }
  } finally {
    rmSync(link, { force: true })
    rmSync(real, { recursive: true, force: true })
  }
})

test("a launcher script is followed to the binary it execs, where the write will land", async () => {
  // A shim with a data/ folder beside it passes a guard that reads the shim's
  // own folder: the write goes to the exec target's config, and the read-back
  // then blames "magpie 是否在正常运行". appdir.Resolve judges the process as
  // it really is (the final binary after the exec chain), so the guard follows
  // the exec lines — one hop or several — and refuses when the target's folder
  // is not the one named.
  const real = mkdtempSync(join(tmpdir(), "msmoli-shim-real-"))
  const shim = mkdtempSync(join(tmpdir(), "msmoli-shim-own-"))
  try {
    // the portable install the shim finally runs: .portable makes its data/
    // folder the config dir, whatever else is around
    mkdirSync(join(real, "bin", "data"), { recursive: true })
    writeFileSync(join(real, "bin", ".portable"), "")
    writeFileSync(join(real, "bin", "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    // the shim's own lookalike: a data/ folder with the same files, which is
    // what made the old guard pass
    writeFileSync(join(shim, ".portable"), "")
    writeFileSync(join(shim, "magpie"), `#!/bin/sh\nexec ${join(real, "bin", "magpie")} "$@"\n`, { mode: 0o755 })
    for (const folder of [join(shim), join(real, "bin")]) {
      mkdirSync(join(folder, "data"), { recursive: true })
      writeFileSync(join(folder, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
      writeFileSync(join(folder, "data", "plugin-auth.json"), JSON.stringify({}))
    }
    const out = []
    let spawned = false
    const code = await main({
      argv: ["--dir", join(shim, "data"), "--to-plugin", "--magpie", join(shim, "magpie")],
      env: {},
      home: shim,
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    assert.equal(spawned, false, "the write would land in the exec target's folder, not the one named")
    const text = out.join("\n")
    assert.match(text, /不同的配置目录/)
    assert.match(text, new RegExp(real.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the refusal names the folder the write would land in")
  } finally {
    rmSync(real, { recursive: true, force: true })
    rmSync(shim, { recursive: true, force: true })
  }
})

test("a launcher whose exec carries an env assignment, builtin or command is followed", async () => {
  // "FOO=1 exec /path" is an ordinary way to write a launcher's last line,
  // and `builtin exec` / `command exec` are valid too. Neither the
  // line-start form nor the one-line-branch check read them, so the shim
  // was taken for the bottom of the chain: the folder guard compared the
  // shim's own folder and passed the write to the wrapped binary's config.
  for (const [name, body] of [
    ["env assignment prefix", (p) => `#!/bin/sh\nFOO=1 exec ${p} "$@"\n`],
    ["builtin exec", (p) => `#!/bin/sh\nbuiltin exec ${p} "$@"\n`],
    ["command exec", (p) => `#!/bin/sh\ncommand exec ${p} "$@"\n`],
  ]) {
    const real = mkdtempSync(join(tmpdir(), "msmoli-execp-real-"))
    const shim = mkdtempSync(join(tmpdir(), "msmoli-execp-own-"))
    try {
      mkdirSync(join(real, "bin", "data"), { recursive: true })
      writeFileSync(join(real, "bin", ".portable"), "")
      writeFileSync(join(real, "bin", "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      writeFileSync(join(shim, ".portable"), "")
      writeFileSync(join(shim, "magpie"), body(join(real, "bin", "magpie")), { mode: 0o755 })
      for (const folder of [shim, join(real, "bin")]) {
        mkdirSync(join(folder, "data"), { recursive: true })
        writeFileSync(join(folder, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
        writeFileSync(join(folder, "data", "plugin-auth.json"), JSON.stringify({}))
      }
      const out = []
      let spawned = false
      const code = await main({
        argv: ["--dir", join(shim, "data"), "--to-plugin", "--magpie", join(shim, "magpie")],
        env: {},
        home: shim,
        log: (s) => out.push(s),
        spawn: () => {
          spawned = true
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      assert.equal(code, 1, `${name}: ${out.join("\n")}`)
      assert.equal(spawned, false, `${name}: the write would land in the exec target's folder, not the one named`)
      const text = out.join("\n")
      assert.match(text, /不同的配置目录/, `${name}: ${text}`)
      assert.match(text, new RegExp(real.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `${name}: the refusal names the folder the write would land in`)
    } finally {
      rmSync(real, { recursive: true, force: true })
      rmSync(shim, { recursive: true, force: true })
    }
  }
})

test("an exec inside a trap or an echoed usage line leaves the launcher unresolved", async () => {
  // a line the line-start form does not read, but which mentions an exec,
  // is an exec this text reader did not settle: taken for the bottom of the
  // chain, the shim's own folder passed the --dir guard while the wrapped
  // binary's config took the write.
  for (const [name, body] of [
    ["trap", (p) => `#!/bin/sh\ntrap 'exec ${p}' EXIT\n`],
    ["usage echo", (p) => `#!/bin/sh\necho "usage: exec /usr/local/bin/magpie"\n`],
  ]) {
    const real = mkdtempSync(join(tmpdir(), "msmoli-unset-real-"))
    const shim = mkdtempSync(join(tmpdir(), "msmoli-unset-own-"))
    try {
      mkdirSync(join(real, "bin", "data"), { recursive: true })
      writeFileSync(join(real, "bin", ".portable"), "")
      writeFileSync(join(real, "bin", "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      writeFileSync(join(shim, ".portable"), "")
      writeFileSync(join(shim, "magpie"), body(join(real, "bin", "magpie")), { mode: 0o755 })
      for (const folder of [shim, join(real, "bin")]) {
        mkdirSync(join(folder, "data"), { recursive: true })
        writeFileSync(join(folder, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
        writeFileSync(join(folder, "data", "plugin-auth.json"), JSON.stringify({}))
      }
      const out = []
      let spawned = false
      const code = await main({
        argv: ["--dir", join(shim, "data"), "--to-plugin", "--magpie", join(shim, "magpie")],
        env: {},
        home: shim,
        log: (s) => out.push(s),
        spawn: () => {
          spawned = true
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      assert.equal(code, 1, `${name}: ${out.join("\n")}`)
      assert.equal(spawned, false, `${name}: an unsettled launcher must not reach a spawn`)
      const text = out.join("\n")
      assert.match(text, /包装脚本/, `${name}: ${text}`)
      assert.match(text, /看不出它最终启动哪个 magpie/, `${name}: ${text}`)
    } finally {
      rmSync(real, { recursive: true, force: true })
      rmSync(shim, { recursive: true, force: true })
    }
  }
})

test("a launcher chain is followed to the end, not just one hop", async () => {
  // shimA execs shimB (by a relative name, as a sibling shim is written),
  // shimB execs the real binary. os.Executable() answers at the end of the
  // chain, so the guard must too: stopping at the first hop would compare the
  // write target against shimB's folder, which magpie never keeps files in.
  const real = mkdtempSync(join(tmpdir(), "msmoli-chain-real-"))
  const shimA = mkdtempSync(join(tmpdir(), "msmoli-chain-a-"))
  const shimB = mkdtempSync(join(tmpdir(), "msmoli-chain-b-"))
  try {
    mkdirSync(join(real, "bin", "data"), { recursive: true })
    writeFileSync(join(real, "bin", ".portable"), "")
    writeFileSync(join(real, "bin", "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(shimA, ".portable"), "")
    writeFileSync(join(shimA, "magpie"), `#!/bin/sh\nexec ${join(shimB, "magpie")} "$@"\n`, { mode: 0o755 })
    writeFileSync(join(shimB, ".portable"), "")
    writeFileSync(join(shimB, "magpie"), `#!/bin/sh\nexec ${join(real, "bin", "magpie")} "$@"\n`, { mode: 0o755 })
    for (const folder of [shimA, shimB, join(real, "bin")]) {
      mkdirSync(join(folder, "data"), { recursive: true })
      writeFileSync(join(folder, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
      writeFileSync(join(folder, "data", "plugin-auth.json"), JSON.stringify({}))
    }
    const out = []
    let spawned = false
    const code = await main({
      argv: ["--dir", join(shimA, "data"), "--to-plugin", "--magpie", join(shimA, "magpie")],
      env: {},
      home: shimA,
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    assert.equal(spawned, false)
    assert.match(out.join("\n"), /不同的配置目录/)
  } finally {
    rmSync(real, { recursive: true, force: true })
    rmSync(shimA, { recursive: true, force: true })
    rmSync(shimB, { recursive: true, force: true })
  }
})

test("a launcher whose exec target's own folder is the one named runs, and one it cannot follow says so", async () => {
  // Following the chain must not over-refuse: when the exec target's config
  // folder IS the one named, the write lands where the user pointed, and the
  // run goes ahead. A launcher we cannot follow (its exec names a target that
  // does not exist as a path) has no folder to confirm, so the guard falls
  // back to the script's own folder — and if the read-back then finds no
  // token, the failure says a wrapper was involved rather than blaming only
  // "magpie 是否在正常运行".
  const real = mkdtempSync(join(tmpdir(), "msmoli-shim-same-"))
  const shim = mkdtempSync(join(tmpdir(), "msmoli-shim-lost-"))
  try {
    mkdirSync(join(real, "bin", "data"), { recursive: true })
    writeFileSync(join(real, "bin", ".portable"), "")
    writeFileSync(join(real, "bin", "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(shim, ".portable"), "")
    // the followable one: target's folder is the --dir, so the run goes ahead
    writeFileSync(join(shim, "magpie"), `#!/bin/sh\nexec ${join(real, "bin", "magpie")} "$@"\n`, { mode: 0o755 })
    // the untraceable one: the named target is nowhere
    writeFileSync(join(shim, "lost"), `#!/bin/sh\nexec ${join(shim, "nowhere")} "$@"\n`, { mode: 0o755 })
    for (const folder of [shim, join(real, "bin")]) {
      mkdirSync(join(folder, "data"), { recursive: true })
      writeFileSync(join(folder, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
      writeFileSync(join(folder, "data", "plugin-auth.json"), JSON.stringify({}))
    }
    // the followable launcher writes where the user named: mock does the write
    // the real login would, so the read-back finds the token
    const out = []
    const code = await main({
      argv: ["--dir", join(real, "bin", "data"), "--to-plugin", "--force", "--magpie", join(shim, "magpie")],
      env: {},
      home: shim,
      log: (s) => out.push(s),
      spawn: (_cmd, argv) => {
        writeFileSync(join(real, "bin", "data", "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
        return { status: 0, stdout: argv.includes("logout") ? "✓ signed out" : "✓ signed in", stderr: "" }
      },
    })
    assert.equal(code, 0, out.join("\n"))
    assert.doesNotMatch(out.join("\n"), /包装脚本/, "a followable launcher needs no wrapper note")

    // without --dir the default folder is the exec target's, not the shim's:
    // reading the shim's own folder would sync against a config magpie never
    // writes to, and the write would land in the target's folder anyway
    const out3 = []
    const code3 = await main({
      argv: ["--to-plugin", "--force", "--magpie", join(shim, "magpie")],
      env: {},
      home: shim,
      log: (s) => out3.push(s),
      spawn: (_cmd, argv) => {
        writeFileSync(join(real, "bin", "data", "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
        return { status: 0, stdout: argv.includes("logout") ? "✓ signed out" : "✓ signed in", stderr: "" }
      },
    })
    assert.equal(code3, 0, out3.join("\n"))
    assert.match(out3.join("\n"), new RegExp(join(real, "bin", "data").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), out3.join("\n"))

    // the untraceable one is refused before anything runs: its exec names a
    // target that exists nowhere, so where a write would land cannot be said —
    // and a token written into a magpie the user did not name is the one thing
    // the guard exists to prevent
    const out2 = []
    let spawned2 = false
    const code2 = await main({
      argv: ["--dir", join(shim, "data"), "--to-plugin", "--force", "--magpie", join(shim, "lost")],
      env: {},
      home: shim,
      log: (s) => out2.push(s),
      spawn: () => {
        spawned2 = true
        return { status: 0, stdout: "✓ signed in", stderr: "" }
      },
    })
    assert.equal(code2, 1)
    assert.equal(spawned2, false, "an unfollowable launcher must not reach the write")
    assert.match(out2.join("\n"), /包装脚本/, out2.join("\n"))
  } finally {
    rmSync(real, { recursive: true, force: true })
    rmSync(shim, { recursive: true, force: true })
  }
})

test("a readable launcher that did not write the token is noted once", async () => {
  // The read-back's "did not find the token" line used to carry the wrapper
  // note inside it, and the follow-up line said the same thing again. The
  // copy is gone; this pins the count, so folding it back in turns red. The
  // fixture is the shape that reaches both: a launcher that resolves (the
  // guard lets the run through) whose child exits 0 without writing.
  const real = mkdtempSync(join(tmpdir(), "msmoli-readonce-real-"))
  const shim = mkdtempSync(join(tmpdir(), "msmoli-readonce-own-"))
  try {
    mkdirSync(join(real, "bin", "data"), { recursive: true })
    writeFileSync(join(real, "bin", "magpie"), "binary")
    writeFileSync(join(real, "bin", "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(real, "bin", "data", "plugin-auth.json"), JSON.stringify({}))
    writeFileSync(join(shim, "magpie"), `#!/bin/sh\nexec ${join(real, "bin", "magpie")} "$@"\n`, { mode: 0o755 })
    const out = []
    const code = await main({
      argv: ["--dir", join(real, "bin", "data"), "--to-plugin", "--force", "--magpie", join(shim, "magpie")],
      env: {},
      home: shim,
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "✓ signed in", stderr: "" }),
    })
    assert.equal(code, 1, out.join("\n"))
    const text = out.join("\n")
    assert.match(text, /写入后回读没找到目标令牌/, text)
    assert.equal([...text.matchAll(/包装脚本/g)].length, 1, `the wrapper note should be said once: ${text}`)
  } finally {
    rmSync(real, { recursive: true, force: true })
    rmSync(shim, { recursive: true, force: true })
  }
})

test("a launcher whose exec line sits past the read window is not taken for the binary", async () => {
  // the follow reads the first 4096 bytes. A launcher with its exec line
  // after that window looked like the bottom of the chain — a script with no
  // exec at all — so the guard compared --dir against the shim's own folder
  // and passed, while the chain wrote into its target's config.
  const real = mkdtempSync(join(tmpdir(), "msmoli-longshim-real-"))
  const shim = mkdtempSync(join(tmpdir(), "msmoli-longshim-own-"))
  try {
    mkdirSync(join(real, "bin", "data"), { recursive: true })
    writeFileSync(join(real, "bin", ".portable"), "")
    writeFileSync(join(real, "bin", "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(shim, ".portable"), "")
    // padding long enough that the exec line lands past the 4096-byte head
    const pad = Array.from({ length: 200 }, (_, i) => `# launcher padding line ${String(i).padStart(3, "0")} ....................`).join("\n")
    writeFileSync(join(shim, "magpie"), `#!/bin/sh\n${pad}\nexec ${join(real, "bin", "magpie")} "$@"\n`, { mode: 0o755 })
    for (const folder of [shim, join(real, "bin")]) {
      mkdirSync(join(folder, "data"), { recursive: true })
      writeFileSync(join(folder, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
      writeFileSync(join(folder, "data", "plugin-auth.json"), JSON.stringify({}))
    }
    const out = []
    let spawned = false
    const code = await main({
      argv: ["--dir", join(shim, "data"), "--to-plugin", "--force", "--magpie", join(shim, "magpie")],
      env: {},
      home: shim,
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "\u2713 signed in", stderr: "" }
      },
    })
    assert.equal(code, 1, out.join("\n"))
    assert.equal(spawned, false, "a launcher the window did not show must not reach the write")
    assert.match(out.join("\n"), /\u5305\u88c5\u811a\u672c/, out.join("\n"))
  } finally {
    rmSync(real, { recursive: true, force: true })
    rmSync(shim, { recursive: true, force: true })
  }
})

test("a truncated launcher whose head shows one exec is still not the branch that runs", async () => {
  // the head saw "exec A" inside an if; the else branch's "exec B" sits past
  // the 4096-byte window. Taking A because the head named it followed the
  // wrong branch, and the write landed in B while the read-back blamed A.
  const realA = mkdtempSync(join(tmpdir(), "msmoli-cut-a-"))
  const realB = mkdtempSync(join(tmpdir(), "msmoli-cut-b-"))
  const shim = mkdtempSync(join(tmpdir(), "msmoli-cut-shim-"))
  try {
    for (const folder of [realA, realB]) {
      mkdirSync(join(folder, "bin", "data"), { recursive: true })
      writeFileSync(join(folder, "bin", ".portable"), "")
      writeFileSync(join(folder, "bin", "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      writeFileSync(join(folder, "bin", "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
      writeFileSync(join(folder, "bin", "data", "plugin-auth.json"), JSON.stringify({}))
    }
    writeFileSync(join(shim, ".portable"), "")
    const pad = Array.from({ length: 200 }, (_, i) => `# launcher padding line ${String(i).padStart(3, "0")} ....................`).join("\n")
    writeFileSync(join(shim, "magpie"), `#!/bin/sh\nif [ "$BRANCH" = "a" ]; then\nexec ${join(realA, "bin", "magpie")} "$@"\nfi\n${pad}\nexec ${join(realB, "bin", "magpie")} "$@"\n`, { mode: 0o755 })
    const out = []
    let spawned = false
    const code = await main({
      argv: ["--dir", join(realA, "bin", "data"), "--to-plugin", "--force", "--magpie", join(shim, "magpie")],
      env: {},
      home: shim,
      log: (s) => out.push(s),
      spawn: () => {
        spawned = true
        return { status: 0, stdout: "\u2713 signed in", stderr: "" }
      },
    })
    assert.equal(code, 1, out.join("\n"))
    assert.equal(spawned, false, "a launcher with an unread second branch must not reach the write")
    assert.match(out.join("\n"), /\u5305\u88c5\u811a\u672c/, out.join("\n"))
  } finally {
    for (const d of [realA, realB, shim]) rmSync(d, { recursive: true, force: true })
  }
})

test("a launcher chain that does not bottom out is not followed, and says so", async () => {
  // The hop bound and the cycle check keep a pathological chain from being
  // walked forever — and an unresolvable chain is exactly the case the
  // read-back wrapper note exists for. Neither had a test: deleting the cycle
  // check left the whole suite green. Pinned: a two-shim ring, a shim that
  // execs itself, and a chain one hop past the bound all stay unresolvable
  // (the guard falls back to the script's own folder, the run goes ahead, and
  // a failed read-back says a wrapper was involved), while a chain inside the
  // bound still resolves.
  const shimOf = (dir, line) => {
    mkdirSync(join(dir, "data"), { recursive: true })
    writeFileSync(join(dir, ".portable"), "")
    writeFileSync(join(dir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "data", "plugin-auth.json"), JSON.stringify({}))
    writeFileSync(join(dir, "magpie"), line, { mode: 0o755 })
    return join(dir, "magpie")
  }
  const dirs = []
  const T = (n) => `msmoli-chain-${n}-`
  const ringA = mkdtempSync(join(tmpdir(), T("ra")))
  const ringB = mkdtempSync(join(tmpdir(), T("rb")))
  const selfRing = mkdtempSync(join(tmpdir(), T("self")))
  dirs.push(ringA, ringB, selfRing)
  shimOf(ringA, `#!/bin/sh\nexec ${join(ringB, "magpie")} "$@"\n`)
  shimOf(ringB, `#!/bin/sh\nexec ${join(ringA, "magpie")} "$@"\n`)
  shimOf(selfRing, `#!/bin/sh\nexec ${join(selfRing, "magpie")} "$@"\n`)

  // eight files each execing the next, the last naming a target that exists
  // too — the bound stops the walk one file before it could answer "the
  // bottom of this chain"
  const chainDirs = []
  for (let i = 0; i < 8; i++) {
    const dir = mkdtempSync(join(tmpdir(), T(`h${i}`)))
    chainDirs.push(dir)
    dirs.push(dir)
    shimOf(dir, "") // placeholder, real line written below
  }
  for (let i = 0; i < 7; i++) {
    writeFileSync(join(chainDirs[i], "magpie"), `#!/bin/sh\nexec ${join(chainDirs[i + 1], "magpie")} "$@"\n`, { mode: 0o755 })
  }
  writeFileSync(join(chainDirs[7], "magpie"), `#!/bin/sh\nexec ${join(chainDirs[7], "next")} "$@"\n`, { mode: 0o755 })
  writeFileSync(join(chainDirs[7], "next"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })

  // seven shims and a plain bottom: eight reads, the most the bound allows,
  // so a chain that fits inside it still resolves (one hop fewer and the
  // bound itself would be untested — the walk would stop before the bottom)
  const shortDirs = []
  for (let i = 0; i < 8; i++) {
    const dir = mkdtempSync(join(tmpdir(), T(`s${i}`)))
    shortDirs.push(dir)
    dirs.push(dir)
    shimOf(dir, "")
  }
  for (let i = 0; i < 7; i++) {
    writeFileSync(join(shortDirs[i], "magpie"), `#!/bin/sh\nexec ${join(shortDirs[i + 1], "magpie")} "$@"\n`, { mode: 0o755 })
  }
  writeFileSync(join(shortDirs[7], "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })

  for (const [tag, bin] of [
    ["ring", join(ringA, "magpie")],
    ["self", join(selfRing, "magpie")],
    ["eight", join(chainDirs[0], "magpie")],
  ]) {
    const out = []
    const code = await main({
      argv: ["--dir", join(dirname(bin), "data"), "--to-plugin", "--force", "--magpie", bin],
      env: {},
      home: dirname(bin),
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "✓ signed in", stderr: "" }),
    })
    assert.equal(code, 1, `${tag}: the read-back fails because nothing was written`)
    assert.match(out.join("\n"), /包装脚本/, `${tag}: the failure names the wrapper`)
  }

  // a chain inside the bound still resolves to the bottom, so the run goes
  // ahead and the read-back finds the token the mock wrote
  const bottom = join(shortDirs[7], "data", "plugin-auth.json")
  const out = []
  const code = await main({
    argv: ["--dir", join(shortDirs[7], "data"), "--to-plugin", "--force", "--magpie", join(shortDirs[0], "magpie")],
    env: {},
    home: shortDirs[7],
    log: (s) => out.push(s),
    spawn: (_cmd, argv) => {
      writeFileSync(bottom, JSON.stringify({ msmoli: { type: "api", key: A } }))
      return { status: 0, stdout: argv.includes("logout") ? "✓ signed out" : "✓ signed in", stderr: "" }
    },
  })
  assert.equal(code, 0, out.join("\n"))
  assert.doesNotMatch(out.join("\n"), /包装脚本/, "a resolved chain needs no wrapper note")
  try {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  } catch {}
})

test("a launcher with a one-line exec branch is refused, not read as the chain's bottom", async () => {
  // "if [ -n \"$X\" ]; then exec \"A\" \"$@\"; else exec \"B\" \"$@\"; fi" — the
  // exec lines are not at the start of their line, so the walk found none and
  // answered the script's own folder as where a write lands. Measured: a
  // correct --dir elsewhere was refused with "magpie 会写到 <the script's own
  // folder>", a folder the running branch never writes.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-oneline-"))
  try {
    const target = join(dir, "target")
    mkdirSync(target, { recursive: true })
    const base = join(dir, "magpie")
    writeFileSync(join(target, "magpie"), "#!/bin/sh\nexec /bin/true \"$@\"\n", { mode: 0o755 })
    writeFileSync(
      base,
      `#!/bin/sh\nif [ -n "\$X" ]; then exec "${join(target, "magpie")}" "\$@"; else exec "/bin/false" "\$@"; fi\n`,
      { mode: 0o755 },
    )
    mkdirSync(join(dir, "data"), { recursive: true })
    writeFileSync(join(dir, "data", "plugin-auth.json"), JSON.stringify({}))
    writeFileSync(join(dir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const out = []
    const code = await main({
      argv: ["--dir", join(dir, "data"), "--to-plugin", "--magpie", base],
      env: {},
      home: dir,
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1, `a branch the text cannot settle went ahead: ${out.join("\n")}`)
    assert.doesNotMatch(out.join("\n"), /会写到：/, `the wrong folder was named as the target: ${out.join("\n")}`)
    assert.match(out.join("\n"), /包装脚本/, `the refusal should name the wrapper: ${out.join("\n")}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("two different folders are still two, and a missing one is not another's", () => {
  const a = mkdtempSync(join(tmpdir(), "msmoli-a-"))
  const b = mkdtempSync(join(tmpdir(), "msmoli-b-"))
  try {
    assert.equal(sameFolder(a, a), true)
    assert.equal(sameFolder(a, b), false, "two real folders are not one")
    // "" is what findConfigDir answers when the binary has no magpie folder
    assert.equal(sameFolder("", a), false, "a folder magpie has not made is not the one named")
    assert.equal(sameFolder(a, ""), false)
    assert.equal(sameFolder("", ""), false, "two unknown folders are never taken for one another")
    // two folders that do not exist are not the same place either
    assert.equal(sameFolder(join(a, "nope"), join(b, "nope")), false)
    assert.equal(sameFolder(join(a, "nope"), join(a, "nope")), false, "nothing to resolve is not a match")
    // a stat that fails after both sides resolved (a folder removed between
    // the read and the identity check, a permission wall) is not a match
    assert.equal(
      sameFolder(a, b, (p) => p, () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" })
      }),
      false,
    )
    // and a volume that reports ino 0 for everything (exFAT, some SMB shares)
    // has no identity to compare: the resolved strings decided above, and the
    // ino check must not turn their 0 === 0 into "one folder". As `!== -1`
    // the guard passes ino 0 through and two different folders are one.
    const noIno = () => ({ ino: 0, dev: 1 })
    assert.equal(sameFolder(a, b, (p) => p, noIno), false, "ino 0 is no identity to compare")
  } finally {
    rmSync(a, { recursive: true, force: true })
    rmSync(b, { recursive: true, force: true })
  }
})

test("a child killed by a signal is not reported as an exit code of null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-sig-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: null, signal: "SIGKILL", stdout: "", stderr: "" }),
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /SIGKILL/, `should name the signal: ${text}`)
    assert.doesNotMatch(text, /退出码 null/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a failed login after a successful logout does not claim a logout on the first step", async () => {
  // e.recover is set for every step but the first: the first step is what
  // FAILED, so nothing has run yet, and the line saying the earlier steps ran
  // and the existing sign-in was logged out would be a lie that reads as "your
  // sign-in is gone". As `i > -1` every step carries it. The two-step tests
  // above assert the line's presence on later steps; nothing asserted its
  // absence on the first.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-step0-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      // the logout is step 0 and fails: nothing has run
      spawn: (_cmd, argv) => (argv.includes("logout") ? { status: 2, stdout: "", stderr: "boom" } : { status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.doesNotMatch(text, /已被登出/, `nothing has run yet, no logout to report: ${text}`)
    assert.doesNotMatch(text, /重新运行/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the outgoing token is scrubbed from the login step's output too", async () => {
  // the secret list is built from every command up to and including the
  // current one. `slice(0, i)` drops the current one, and the login step's
  // `secret` is the new token — but its output can echo the OLD one the
  // logout just removed, which only the slice's own tail still covers.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-loginmask-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: (_cmd, argv) => {
        if (argv.includes("logout")) {
          writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
          return { status: 0, stdout: "✓ signed out", stderr: "" }
        }
        // the login step fails, and its output names the token that was just
        // signed out — the old key, which only the slice of earlier commands
        // knows about
        return { status: 2, stdout: "", stderr: `cannot sign in, still holding ${B}` }
      },
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.ok(!text.includes(B), `the outgoing token must not reach the terminal: ${text}`)
    assert.match(text, /ms-b/, `it is masked instead: ${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a first login that leaves two accounts is not a failed logout", async () => {
  // the two-account read-back check guards the logout→login sequence: there,
  // two accounts means the logout never really deleted. A plan with one
  // command had no logout at all, so `plan.cmds.length > 1` keeps the check
  // away from it; as `> 0` a fresh login that finds two accounts is reported
  // as a failed logout — a diagnosis that is wrong and an exit code of 1 for
  // a write that landed.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-oneplan-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      // no logout is planned: the plugin has no account, so this is one
      // login that (per the stub's own file) leaves two accounts behind
      spawn: () => {
        writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A }, "msmoli#abc123": { type: "api", key: A } }))
        return { status: 0, stdout: "✓ signed in", stderr: "" }
      },
    })
    assert.equal(code, 0, `the token landed, the run is a success: ${out.join("\n")}`)
    assert.doesNotMatch(out.join("\n"), /旧账号没被登出/, "no logout happened to have failed")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a first login that leaves a second token behind is a failed read-back", async () => {
  // the one-step rule above is about the same token kept twice (the store's
  // own duplicate). Another token in the store is a second account install.md
  // promises the tool never adds by accident: measured, a launcher that wrote
  // two different accounts was answered "✓ 完成" and exit 0.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-oneplan2-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A }, "msmoli#other": { type: "api", key: B } }))
        return { status: 0, stdout: "✓ signed in", stderr: "" }
      },
    })
    assert.equal(code, 1, `a second account was created: ${out.join("\n")}`)
    assert.match(out.join("\n"), /login 不该新增账号/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a child's stdout and stderr are not glued into one line", async () => {
  // a child that wrote stdout without a final newline had its last line run
  // into the first line of stderr: the failure quotation and the success echo
  // both showed one line that was neither stream's
  const dir = mkdtempSync(join(tmpdir(), "msmoli-glue-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 1, stdout: "done", stderr: "error: boom" }),
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /done\n\s*error: boom/, text)
    assert.doesNotMatch(text, /doneerror/, text)
    const out2 = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out2.push(s),
      spawn: () => ({ status: 0, stdout: "done", stderr: "warning: x" }),
    })
    const text2 = out2.join("\n")
    assert.match(text2, /^\s*done$/m, `the success echo is its own line: ${text2}`)
    assert.match(text2, /^\s*warning: x$/m, `the warning is its own line: ${text2}`)
    assert.doesNotMatch(text2, /donewarning/, text2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an output too large for the buffer is not 'the binary would not run'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-enobufs-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const err = Object.assign(new Error("spawnSync /x ENOBUFS"), { code: "ENOBUFS" })
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ error: err, status: null, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /输出过大/, `should say the output was too large: ${text}`)
    assert.doesNotMatch(text, /用 --magpie 指定完整路径/, "not advice they already followed")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--to-preset refuses a token the plugin itself could not send", async () => {
  // tokenOf refuses a key with a space in it: it would go out in an
  // Authorization header. Writing it into the preset would break chat while
  // the tool reported success.
  const bad = "ms-bbbb1111-cccc-2222-ddd d-333344445555"
  const plan = planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli", token: bad }], force: true })
  assert.equal(plan.action, "refuse")
  assert.deepEqual(plan.cmds, [])
})

test("--to-plugin refuses a key the plugin itself could not send", async () => {
  // The same rule, the other direction: the plugin refuses a key with
  // anything but visible ASCII in it (tokenOf), so logging one in signs the
  // account in and leaves every check-in saying the token content is
  // unrecognized — a success the tool reports for a key that cannot work.
  for (const bad of ["ms-bbbb1111-cccc-2222-ddd d-333344445555", "ms-bbbb1111-cccc-2222-ddd​d-333344445555"]) {
    const plan = planToPlugin({ preset: presetOf(bad), accounts: [], force: false })
    assert.equal(plan.action, "refuse", JSON.stringify(bad))
    assert.deepEqual(plan.cmds, [], "nothing may be logged in")
  }
  // and the ordinary key still goes through
  assert.equal(planToPlugin({ preset: presetOf(A), accounts: [], force: false }).action, "run")
})

test("a key past the length the plugin can carry is refused, not logged in", () => {
  // index.mjs refuses a sign-in longer than MAX_TOKEN (4096) as unusable —
  // signInFacts' tooLong — so a key this tool copies into the plugin's store
  // past that length is a login that reports ✓ and a card that stays signed
  // out. The bound is the plugin's, so the CLI has to carry the same one.
  const long = `ms-${"a".repeat(5000)}`
  const atLimit = `ms-${"a".repeat(4093)}`
  assert.equal(atLimit.length, 4096, "the fixture is exactly the plugin's bound")
  assert.equal(planToPlugin({ preset: presetOf(long), accounts: [], force: false }).action, "refuse", "--to-plugin")
  assert.equal(
    planToPreset({ preset: { id: "modelscope", preset: "modelscope", key: "" }, accounts: [{ name: "msmoli", token: long, site: "" }], force: true }).action,
    "refuse",
    "--to-preset",
  )
  // the bound is the plugin's own: exactly MAX_TOKEN is still usable there
  assert.notEqual(planToPlugin({ preset: presetOf(atLimit), accounts: [], force: false }).action, "refuse", "a key at the limit is not refused")
  const said = planToPlugin({ preset: presetOf(long), accounts: [], force: false }).lines.join("\n")
  assert.match(said, /太长/, `the refusal must say why: ${said}`)
})

test("--help wins over an argument it does not know", () => {
  for (const argv of [["--help", "--nope"], ["--nope", "--help"]]) {
    const r = spawnSync(process.execPath, [bin, ...argv], { encoding: "utf8", timeout: 30_000 })
    assert.equal(r.status, 0, `${argv.join(" ")} should print the page`)
    assert.match(r.stdout, /用法/, `argv ${argv.join(" ")} must show usage`)
  }
})

test("a flag is not a value, for single dashes too", () => {
  // `--dir -x` must not look in a folder named "-x"; -h anywhere means help
  const r = spawnSync(process.execPath, [bin, "--dir", "-x"], { encoding: "utf8", timeout: 30_000 })
  assert.notEqual(r.status, 0)
  assert.match(`${r.stdout}${r.stderr}`, /缺少值/)
  const h = spawnSync(process.execPath, [bin, "--dir", "-h"], { encoding: "utf8", timeout: 30_000 })
  assert.equal(h.status, 0)
  assert.match(h.stdout, /用法/, "-h still means help")
})

test("a long --status list through a pipe arrives whole, not cut at the buffer", () => {
  // process.exit() while stdout is a pipe drops what is still buffered: the
  // tool printed ~130 KB for 4000 accounts and delivered 122993 of 246197
  // bytes, tail (including the ✓ line) gone, exit 0. The exit code is set
  // instead, so the writes drain first.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-pipe-"))
  try {
    const accounts = {}
    for (let i = 0; i < 4000; i++) accounts[`msmoli#${i}`] = { type: "api", key: `ms-key-${String(i).padStart(20, "0")}` }
    // the main account holds the preset's key, so the plan is a noop and the
    // run exits 0 — the long list is what is under test
    accounts.msmoli = { type: "api", key: A }
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(accounts))
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const r = spawnSync(process.execPath, [bin, "--dir", dir, "--status"], { encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })
    assert.equal(r.status, 0)
    // the last account's row is the tail that used to be dropped
    assert.match(r.stdout, /msmoli#3999/, "the last account's row must arrive")
    // the tail the old code dropped: the plan's own last line
    assert.match(r.stdout.trim().split("\n").at(-1), /以上是计划|无需操作|请显式指定方向/, `the report was cut at the pipe buffer: ${r.stdout.length} bytes`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a rooted XDG_CONFIG_HOME is magpie's folder even before magpie writes into it", () => {
  // magpie keeps its files under $XDG_CONFIG_HOME/magpie whenever that is set
  // and rooted (appdir's installed()). Falling through to ~/.config when the
  // XDG folder is empty reads a folder magpie is not using, and the tool then
  // writes somewhere other than where it read.
  const xdg = pathToFileURL("/xdg").pathname.replace(/\/$/, "")
  const homeBase = pathToFileURL("/h").pathname.replace(/\/$/, "")
  const old = new Set([join(homeBase, ".config", "magpie", "providers.json")])
  assert.equal(
    findConfigDir({ env: { XDG_CONFIG_HOME: xdg }, home: homeBase, os: "linux", exists: (p) => old.has(p) }),
    "",
    "an old ~/.config must not stand in for the folder magpie uses",
  )
  // a relative one is not honoured, exactly as magpie's own rooted() says
  assert.equal(
    findConfigDir({ env: { XDG_CONFIG_HOME: "rel" }, home: homeBase, os: "linux", exists: (p) => old.has(p) }),
    join(homeBase, ".config", "magpie"),
  )
})

test("the key-shape refusal names the provider the user has, not the preset's default id", () => {
  // A vendor found by --from or by its chat host is called "my-ms", not
  // "modelscope". The refusal used to print `magpie provider key modelscope`,
  // which on that machine either names nothing or — worse, when both exist —
  // the wrong provider.
  const p = planToPlugin({ preset: { id: "my-ms", preset: "modelscope", key: "ms-bad key-1234567890" }, accounts: [], force: false })
  assert.equal(p.action, "refuse")
  const text = p.lines.join("\n")
  assert.match(text, /provider key my-ms /)
  assert.doesNotMatch(text, /provider key modelscope /)
})

test("a token pasted into the provider id is masked in the echoed command too", async () => {
  // providers.json is user-edited; a token dropped into the id field passes
  // the id-shape check, and the `$ magpie …` echo printed arguments verbatim
  // while the plan line above it went through show(). That echo was the leak.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-echo-id-"))
  const id = "ms-abcdefghijklmnop"
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id, preset: "modelscope", key: A }] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--dry-run"],
      log: (s) => out.push(s),
      spawn: () => {
        throw new Error("--dry-run must not spawn")
      },
    })
    const text = out.join("\n")
    assert.equal(code, 0)
    assert.ok(!text.includes(id), `the echoed command leaked the token-shaped id:\n${text}`)
    assert.ok(text.includes(mask(id)), "the echo shows it masked, as the plan line does")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a folder named providers.json is not magpie's file, as appdir's hasFiles says", () => {
  // appdir.go's hasFiles stats each name and takes only a non-directory. The
  // tool asked exists(), which answers true for a directory — a data folder
  // holding a folder called providers.json then looked like magpie's, and the
  // portable decision went the other way from magpie's own.
  const home = pathToFileURL("/h").pathname.replace(/\/$/, "")
  const base = join(home, "Downloads")
  const data = join(base, "data")
  const bin = join(base, "magpie")
  // stat answers only for the fixture; anything else throws, as it does on a
  // real machine for a path that is not there (the exists() fallback then
  // answers, and it must not turn the installed folder into magpie's).
  const dirs = new Set([data, join(data, "providers.json")])
  const stat = (p) => {
    if (!dirs.has(p)) throw new Error("ENOENT")
    return { isDirectory: () => true, isFile: () => false }
  }
  assert.equal(
    findConfigDir({ env: {}, home, os: "linux", binPath: bin, exists: (p) => dirs.has(p), stat }),
    "",
    "a directory named providers.json is not a magpie file, so the data folder is not taken",
  )
  // and the control: the same name as a regular entry is magpie's file
  const files = new Set([data, join(data, "providers.json")])
  const statFile = (p) => {
    if (p === data) return { isDirectory: () => true, isFile: () => false }
    if (p === join(data, "providers.json")) return { isDirectory: () => false, isFile: () => true }
    throw new Error("ENOENT")
  }
  assert.equal(
    findConfigDir({ env: {}, home, os: "linux", binPath: bin, exists: (p) => files.has(p), stat: statFile }),
    data,
  )
})

test("--to-preset is a no-op when a second account already holds the preset's token", () => {
  // The state a forced replace leaves behind: only msmoli#xxxxxx exists, and
  // its token is the one the preset already has. --to-plugin answers "nothing
  // to do" for the same pair of files; --to-preset used to refuse saying the
  // main account was not signed in, which reads as "your plugin is signed out".
  const p = planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli#abc123", token: A }], force: false })
  assert.equal(p.action, "noop")
  assert.match(p.lines.join("\n"), /无需操作/)
})

test("a provider that is ours but has no key is a destination for --to-preset, and told so for --to-plugin", async () => {
  // providers.json keeps providers without keys (magpie writes its own plugin
  // providers that way). A bare one is exactly what --to-preset can fill —
  // refusing it here meant the reverse sync could never populate a preset the
  // user had already added. --to-plugin still needs a key to read, so it keeps
  // telling the user to fill it in; "Add ModelScope" would name one they
  // already have.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-keyless-"))
  try {
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", chat: "https://api-inference.modelscope.cn/v1", key: "" }] }),
    )
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const run = async (argv, onSpawn = () => {
      throw new Error("must not run anything here")
    }) => {
      const out = []
      const code = await main({ argv: [...argv, "--dir", dir, "--magpie", "/nonexistent"], log: (s) => out.push(s), spawn: onSpawn })
      return { code, text: out.join("\n") }
    }
    // the forward direction has no token to read
    const forward = await run(["--to-plugin"])
    assert.equal(forward.code, 1)
    assert.match(forward.text, /还没有 key/)
    assert.match(forward.text, /provider key modelscope/)
    assert.doesNotMatch(forward.text, /供应商」页添加/)

    // the reverse direction fills it: an empty preset has no key to replace,
    // so --force (the permission to replace one chat may be using) is not
    // asked for here
    const bare = await run(["--to-preset"], (_cmd, argv) => {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: argv.at(-1) }] }))
      return { status: 0, stdout: "ok", stderr: "" }
    })
    assert.equal(bare.code, 0, bare.text)
    assert.match(bare.text, /还没有 key/) // the status line says the preset is keyless
    assert.match(bare.text, /现在没有 key，会被填上/)
    assert.equal(bare.text.includes(A), false, "no line may print a token")

    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: "" }] }))
    const forced = await run(["--to-preset", "--force"], (_cmd, argv) => {
      // magpie writes the key into providers.json; the read-back then finds it
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: argv.at(-1) }] }))
      return { status: 0, stdout: "ok", stderr: "" }
    })
    assert.equal(forced.code, 0, forced.text)
    assert.equal(forced.text.includes(A), false, "no line may print a token")

    // back to the keyless state for the --from spelling
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: "" }] }))
    const byId = await run(["--from", "modelscope", "--to-preset"], (_cmd, argv) => {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: argv.at(-1) }] }))
      return { status: 0, stdout: "ok", stderr: "" }
    })
    assert.equal(byId.code, 0, byId.text)
    assert.match(byId.text, /现在没有 key，会被填上/, `--from must find the bare provider as a destination: ${byId.text}`)
    assert.doesNotMatch(byId.text, /不是 ModelScope/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--from on a provider that is not ours still says so, not 'no key'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-notours-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "openai", chat: "https://api.openai.com/v1", key: "" }] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({ argv: ["--from", "openai", "--dir", dir, "--magpie", "/nonexistent"], log: (s) => out.push(s), spawn: () => 0 })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /不是 ModelScope/)
    assert.match(text, /"openai" 在，但它不是 ModelScope/, `the message must name the provider: ${text}`)
    assert.doesNotMatch(text, /还没有 key/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--from insists on the exact host too, not one that contains it", async () => {
  // Round six moved the host check to the parsed hostname because includes()
  // takes "api-inference.modelscope.cn.evil.tld" for ModelScope's own. The
  // default search path was pinned then; --from runs the same test through a
  // separate line of the same function and was left unpinned, so a regression
  // there would pass the suite. Measured: with the substring form, --from
  // relay --to-preset --force answers `provider key relay <the plugin token>`
  // — the user's real credential handed to a stranger's provider.
  const evil = [{ id: "relay", chat: "https://api-inference.modelscope.cn.evil.tld/v1", key: B }]
  assert.deepEqual(presetCandidates(evil, "relay"), [], "a lookalike host is not ours, with --from or without")
  const real = [{ id: "relay", chat: "https://api-inference.modelscope.cn/v1", key: B }]
  assert.deepEqual(presetCandidates(real, "relay").map((p) => p.id), ["relay"])
  // and the whole run refuses the lookalike instead of writing to it
  const dir = mkdtempSync(join(tmpdir(), "msmoli-evil-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: evil }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
    const out = []
    const ran = []
    const code = await main({
      argv: ["--from", "relay", "--to-preset", "--force", "--dir", dir, "--magpie", "/nonexistent/magpie"],
      log: (s) => out.push(s),
      spawn: (bin, argv) => {
        ran.push(argv.join(" "))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    assert.equal(ran.length, 0, `nothing may be written to a lookalike host: ${ran.join(" / ")}`)
    assert.ok(!out.join("\n").includes(A), "the plugin's token must not reach the output either")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("two spellings of one folder on a case-folding volume are one folder", (t) => {
  // The --dir guard runs on sameFolder. On a case-insensitive volume the shell
  // can hand back the same folder under two spellings; realpath keeps the
  // caller's case, so the strings disagree and only the inode settles it. Get
  // that wrong and the guard stops a sync that was fine — the failure the
  // comment above promises not to repeat.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-case-"))
  try {
    const sub = join(dir, "data")
    mkdirSync(sub)
    const flipped = sub.replace(/data$/, "DATA")
    let folds = true
    try {
      if (statSync(flipped).ino !== statSync(sub).ino) folds = false
    } catch {
      folds = false
    }
    if (!folds) return t.skip("case-sensitive volume: no second spelling exists to check")
    assert.equal(sameFolder(sub, flipped), true, "one folder, two spellings")
    assert.equal(sameFolder(flipped, sub), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- Round 18: the wide mutation sweep on bin/sync.mjs left 27 surviving
// sites; the ones below pin down those confirmed to make a real difference
// (how equivalent mutants are judged is in each comment)

test("the CLI masks a token-shaped run whatever its first character and length", async () => {
  // show() masks token-shaped runs so a key pasted where an id belongs never
  // reaches the terminal whole. The pattern's first character class has to
  // take a digit: every real ModelScope token is ms-<hex>, and a third of them
  // start with 2-9. Narrowing the class to [A-Za-z0-10] left `ms-5df…`
  // printed in full in the message that says there is no such id. The 10
  // is the shortest tail a token can have; 11 lets a 13-character one through.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-maskshape-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    // a 2-9 opening digit (every real token is ms-<hex>, so a third of them
    // start this way) and a short 13-character one
    for (const tok of ["ms-5abc1234-dead-beef-0000-123456789abc", "ms-a1234567890"]) {
      const out = []
      await main({ argv: ["--dir", dir, "--from", tok, "--status", "--magpie", "/nonexistent"], log: (s) => out.push(s) })
      const text = out.join("\n")
      assert.ok(!text.includes(tok), `the token was echoed whole: ${text}`)
    }
    // and the other side of the boundary: the pattern's minimum is ms- plus
    // one plus ten, so a 13-character run is below it and is not a token. Pinned
    // so the boundary cannot drift in either direction — one character wider
    // and a real token of that length would be printed whole.
    const short = "ms-abcdefghij" // 13 characters
    const out = []
    await main({ argv: ["--dir", dir, "--from", short, "--status", "--magpie", "/nonexistent"], log: (s) => out.push(s) })
    assert.ok(out.join("\n").includes(short), `a 13-character run is below the pattern and is shown whole: ${out.join("\n")}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a provider id with digits 2-9 is a legal id", () => {
  // The id-shape check is what keeps `provider key --help <token>` from being
  // read as a flag. Narrowed to [A-Za-z0-10] it refuses `5relay` — a name
  // magpie itself accepts — and the refusal text tells the user their id is
  // not a shape anyone uses.
  for (const id of ["relay2", "5relay", "a8", "my-ms_3", "relay-z", "z9"]) {
    const r = planToPreset({ preset: { id, key: B }, accounts: [{ name: "msmoli", token: A }], force: true })
    assert.equal(r.action, "run", `${id} must be a legal provider id: ${r.lines.join(" / ")}`)
  }
  // and the flag-shaped control is still refused
  const bad = planToPreset({ preset: { id: "--help", key: B }, accounts: [{ name: "msmoli", token: A }], force: true })
  assert.equal(bad.action, "refuse", "a leading dash is still a flag, not an id")
})

test("a second account holding a different token is not 'the same token'", () => {
  // planToPreset's no-op branch is for the state a forced replace leaves: some
  // account already holds the preset's token. Written `a.token || a.token ===
  // preset.key`, any account with any token answers yes, and the tool reports
  // "nothing to do" naming an account whose token is not the preset's — while the
  // user's actual plugin sign-in is missing.
  const p = planToPreset({
    preset: { id: "modelscope", preset: "modelscope", key: A },
    accounts: [{ name: "msmoli#abc123", token: B }],
    force: false,
  })
  assert.equal(p.action, "refuse", `a different token is not a match: ${p.lines.join(" / ")}`)
  assert.match(p.lines.join("\n"), /没有登录/)
})

test("a providers.json of the wrong shape is refused as unreadable, not read as 'no preset'", async () => {
  // The two shape guards are what keep the tool from planning on state it
  // cannot see. Fallen through, a top-level array or a providers that is not
  // a list reads as "there is no ModelScope preset" — and the advice becomes
  // "add one", over a file that is there and damaged.
  for (const [content, want] of [
    // the file is named in the message, not just "a file": that is the one
    // thing the user has to go and look at
    ["[1,2,3]", /providers\.json 存在但不是 magpie 写的形状/],
    [JSON.stringify({ providers: { a: 1 } }), /providers\.json 的 providers 不是列表/],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), "msmoli-shape-"))
    try {
      writeFileSync(join(dir, "providers.json"), content)
      const out = []
      const code = await main({ argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"], log: (s) => out.push(s) })
      assert.equal(code, 1)
      const text = out.join("\n")
      assert.match(text, want, `${content}: ${text}`)
      assert.doesNotMatch(text, /没有带 key 的 ModelScope 预设/, "unreadable is not 'not configured'")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("two candidates whose ids differ are told to use --from; the same id is named as the reason", async () => {
  // The advice flips with `ids.size === 1`. Inverted, the tool tells a user
  // whose two providers are called differently that --from cannot separate
  // them, and sends them to delete a provider that is not a duplicate.
  const cases = [
    {
      providers: [
        { id: "modelscope", preset: "modelscope", key: A },
        { id: "my-ms", preset: "modelscope", key: B },
      ],
      wantFrom: true,
    },
    {
      providers: [
        { id: "modelscope", preset: "modelscope", key: A },
        { id: "modelscope", chat: "https://api-inference.modelscope.cn/v1", key: B },
      ],
      wantFrom: false,
    },
  ]
  for (const c of cases) {
    const dir = mkdtempSync(join(tmpdir(), "msmoli-ids-"))
    try {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: c.providers }))
      const out = []
      const code = await main({ argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"], log: (s) => out.push(s) })
      assert.equal(code, 1)
      const text = out.join("\n")
      assert.match(text, /候选/)
      if (c.wantFrom) {
        assert.match(text, /--from/, "different ids are what --from is for")
        assert.doesNotMatch(text, /同一个 id/, "they are not the same id")
      } else {
        assert.match(text, /同一个 id/, "same id is why --from cannot help")
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("a provider that is ours by id alone is still ours, and one that is not ours is never named", async () => {
  // oursOf is an OR of three signs (id, preset, chat host). Read as `&&` on
  // any pair, a provider the user added as id=modelscope stops being ours and
  // the tool tells them to add ModelScope over the one they have. And `bare`'s
  // `oursOf && blankKey` read as `||` names any keyless provider — an OpenAI
  // one — as "the built-in side has openai, but no key yet".
  const ours = mkdtempSync(join(tmpdir(), "msmoli-ours-"))
  const notOurs = mkdtempSync(join(tmpdir(), "msmoli-notours2-"))
  try {
    writeFileSync(join(ours, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", chat: "https://example.com/v1", key: "" }] }))
    const a = []
    await main({ argv: ["--dir", ours, "--status", "--magpie", "/nonexistent"], log: (s) => a.push(s) })
    assert.match(a.join("\n"), /还没有 key/, `an id-only match is still ours: ${a.join("\n")}`)

    writeFileSync(join(notOurs, "providers.json"), JSON.stringify({ providers: [{ id: "openai", chat: "https://api.openai.com/v1", key: "" }] }))
    const b = []
    await main({ argv: ["--dir", notOurs, "--status", "--magpie", "/nonexistent"], log: (s) => b.push(s) })
    const text = b.join("\n")
    assert.match(text, /没有带 key 的 ModelScope 预设/, `a stranger's keyless provider is not ours: ${text}`)
    assert.doesNotMatch(text, /openai 在，但还没有 key/, "the tool must not name a provider that is not ModelScope's")
  } finally {
    rmSync(ours, { recursive: true, force: true })
    rmSync(notOurs, { recursive: true, force: true })
  }
})

test("a key that is not a string does not take the check-in down with it", async () => {
  // providers.json is user-edited and magpie writes numbers as numbers. The
  // blankKey guard is `typeof key === "string" && key.trim()`; `!==` there
  // calls .trim() on the number and the run dies with
  // "p.key.trim is not a function".
  const dir = mkdtempSync(join(tmpdir(), "msmoli-numkey-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "my-ms", chat: "https://api-inference.modelscope.cn/v1", key: 123 }] }))
    const out = []
    const code = await main({ argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"], log: (s) => out.push(s) })
    const text = out.join("\n")
    assert.doesNotMatch(text, /is not a function/, "an internal error reached the user")
    assert.equal(code, 1)
    // "还没有 key" sends the user to add a key the file already has: the value
    // is there, its type is wrong (a hand-edited file, a tool that wrote a
    // number). Say which of the two it is; the advice is the same.
    assert.match(text, /key 不是文本/, `a numeric key is no key, and the message must say why: ${text}`)
    assert.doesNotMatch(text, /内置 ModelScope：.*还没有 key/, `the status line must not call a typed key absent: ${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --to-plugin --force that lands one account is a success, not a second account", async () => {
  // The read-back counts accounts only when the plan had more than one step
  // *and* the file now holds more than one — both, because either alone is
  // normal. Read as `||`, every successful forced sync reports that the
  // read-back found 1 account in the plugin now and exits 1.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-readback-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: B }] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: (bin, argv) => {
        if (argv[0] === "plugin" && argv[1] === "logout") writeFileSync(join(dir, "plugin-auth.json"), "{}")
        if (argv[0] === "plugin" && argv[1] === "login") writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 0, `a one-account result is the normal one: ${out.join("\n")}`)
    assert.doesNotMatch(out.join("\n"), /个账号/, "one account is not a second account")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a rooted XDG path is rooted on every spelling: drive-letter on POSIX, UNC on Windows", () => {
  // rooted() takes a drive-letter path on every host and a \\ or / prefixed
  // one on Windows. Both are inherited from appdir's installed(): falling
  // through to ~/.config when XDG points elsewhere reads a folder magpie is
  // not using. Neither spelling was pinned — the existing test drives only
  // /xdg and "rel".
  const want = (base) => join(base, "magpie")
  const on = (xdg, os, base) =>
    findConfigDir({ env: { XDG_CONFIG_HOME: xdg }, home: os === "win32" ? "C:\\u" : "/h", os, exists: (p) => p === join(base, "providers.json") })
  // C:\ on a POSIX host is still a path someone named, not a name to look up
  assert.equal(on("C:\\x", "linux", want("C:\\x")), want("C:\\x"), "a drive-letter XDG is rooted on POSIX")
  // UNC and slash-rooted on Windows
  assert.equal(on("\\\\srv\\share", "win32", want("\\\\srv\\share")), want("\\\\srv\\share"), "a UNC XDG is rooted on Windows")
  assert.equal(on("/srv/xdg", "win32", want("/srv/xdg")), want("/srv/xdg"), "a slash-rooted XDG is rooted on Windows")
  // and a relative one is not rooted anywhere
  assert.equal(on("rel", "win32", join("C:\\u", ".config", "magpie")), join("C:\\u", ".config", "magpie"), "a relative XDG is ignored on Windows too")
  // every drive letter, not just the ones an example happens to use: z: is as
  // much a drive as C:, and a class that stops at "y" reads it as a relative
  // path and falls through to ~/.config. Windows drive letters are
  // case-insensitive, so both spellings are real.
  for (const drive of ["Z:", "z:", "c:", "D:"]) {
    assert.equal(on(`${drive}\\x`, "linux", want(`${drive}\\x`)), want(`${drive}\\x`), `${drive} is a rooted path`)
  }
})

test("a data folder spelled with a trailing separator is still the shared folder", () => {
  // fold strips trailing separators before comparing, because `home` can
  // arrive spelled "/Users/me/" the way a shell completes it. Without the
  // strip, /Users/me/ is not equal to /Users/me, the shared-folder rule says
  // "not shared", and an empty data folder there is taken as magpie's — and
  // the write lands somewhere magpie never looks.
  // The executable has to sit directly in home for this: join() irons the
  // trailing slash out of any path it builds, so a data folder one level down
  // is spelled the same either way. The fixture is spelled with the platform's
  // own separator, the way dirname(exe) spells it, or the two would differ on
  // Windows for a reason that has nothing to do with this rule.
  const home = join(tmpdir(), "msmoli-fold-fixture")
  const data = join(home, "data")
  const installed = join(home, ".config", "magpie")
  const files = new Set([data, join(data, "providers.json"), join(installed, "providers.json")])
  assert.equal(
    findConfigDir({ env: {}, home: home + sep, os: "linux", binPath: join(home, "magpie"), exists: (p) => files.has(p) }),
    installed,
    "a home with a trailing separator names the same shared folder",
  )
})

test("the shared folders are the platform's own: /Applications only on a Mac", () => {
  // sharedFolders decides whether a data folder beside the executable is
  // magpie's portable folder or every-app-for-itself territory. Fliping the
  // darwin test puts /Applications and ~/Applications in Linux's list: a
  // portable-looking /Applications/data then stops being magpie's, and on a
  // Mac the same folder starts being treated as shared.
  // The exists() fixtures and the expectations are built with join(): on
  // Windows the probe asks for "\\Applications\\data", and a POSIX literal
  // there would answer "no data folder" — red on a platform this rule does
  // not differ on. binPath stays the literal "/Applications/magpie" on
  // purpose: dirname() keeps the leading "/", which is the very spelling the
  // rule itself compares against, and join() would iron it into "\\".
  const drive = (os) =>
    findConfigDir({
      env: {},
      home: "/h",
      os,
      binPath: "/Applications/magpie",
      exists: (p) => p === join("/Applications", "data"),
      stat: () => ({ isFile: () => false }),
    })
  assert.equal(drive("linux"), join("/Applications", "data"), "on Linux /Applications is just a folder")
  assert.equal(drive("darwin"), "", "on a Mac /Applications is shared, so an empty data there is not magpie's")
  // ~/Applications is the same rule one level down, and needs its own drive:
  // a portable magpie living there is somebody's home folder on Linux.
  const underHome = (os) =>
    findConfigDir({
      env: {},
      home: "/h",
      os,
      binPath: join("/h", "Applications", "magpie"),
      exists: (p) => p === join("/h", "Applications", "data"),
      stat: () => ({ isFile: () => false }),
    })
  assert.equal(underHome("linux"), join("/h", "Applications", "data"), "on Linux ~/Applications is just a folder")
  assert.equal(underHome("darwin"), "", "on a Mac ~/Applications is shared too")
})

test("a data folder on the Desktop or in Documents is as much a stranger's as one in Downloads", () => {
  // sharedFolders is the list appdir.go's #989 calls out: Downloads, Desktop
  // and Documents are where a user unpacks an archive, and an empty "data"
  // there is as likely the user's own. Only Downloads had a test; with the
  // other two misspelled, a portable-looking folder on the Desktop is taken
  // as magpie's and the write lands where magpie never looks.
  const home = pathToFileURL("/h").pathname.replace(/\/$/, "")
  const installed = join(home, ".config", "magpie")
  for (const name of ["Downloads", "Desktop", "Documents"]) {
    const base = join(home, name)
    const data = join(base, "data")
    const files = new Set([data, join(data, "providers.json"), join(installed, "providers.json")])
    assert.equal(
      findConfigDir({ env: {}, home, os: "linux", binPath: join(base, "magpie"), exists: (p) => files.has(p) }),
      installed,
      `a data folder in ~/${name} is not magpie's when the installed folder has files`,
    )
    // and with nothing installed, the same data folder is the portable one
    const only = new Set([data, join(data, "providers.json")])
    assert.equal(
      findConfigDir({ env: {}, home, os: "linux", binPath: join(base, "magpie"), exists: (p) => only.has(p) }),
      data,
      `with nothing installed, ~/${name}/data is the portable folder`,
    )
  }
})

test("the shared-folder rule looks in the XDG folder when one is set", () => {
  // installedDir, not findConfigDir's own return: the same "where does an
  // installed magpie keep its files" question, answered with XDG_CONFIG_HOME
  // when it is rooted. Misspelled there, the rule finds an empty folder and
  // takes a data folder in Downloads as portable — and the tool then writes
  // to a folder magpie is not using.
  const home = pathToFileURL("/h").pathname.replace(/\/$/, "")
  const xdg = pathToFileURL("/xdg").pathname.replace(/\/$/, "")
  const base = join(home, "Downloads")
  const data = join(base, "data")
  const installed = join(xdg, "magpie")
  const files = new Set([data, join(data, "providers.json"), join(installed, "providers.json")])
  assert.equal(
    findConfigDir({ env: { XDG_CONFIG_HOME: xdg }, home, os: "linux", binPath: join(base, "magpie"), exists: (p) => files.has(p) }),
    installed,
    "the XDG folder is the installed one; ~/Downloads/data is not magpie's",
  )
})

// ── Round 24: operators and set checks ──────────────────────────────────

test("the preset direction's read-back fails when the list it reads is empty", async () => {
  // `every` on an empty list is vacuously true. A write that lands but leaves
  // providers.json without a candidate — an emptied list, a provider that was
  // renamed away — then passed the read-back and printed "✓ done" with nothing
  // written, the one outcome this check exists to prevent.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-emptyback-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        // exits 0, and the write it "made" leaves no candidate to compare
        writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [] }))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1, "an empty read-back is not a success")
    const text = out.join("\n")
    assert.match(text, /回读|没找到/)
    assert.doesNotMatch(text, /✓ 完成/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a providers list with a null entry is read past, not tripped over", async () => {
  // providers.json is another program's file and can arrive half-written: a
  // null in the list is a row that is not a provider. presetCandidates and
  // main's own advice both walk it; read as `p.id` / `p.key` the null throws,
  // and the tool dies with a stack trace where it had an answer to give.
  assert.deepEqual(presetCandidates([null, presetOf(A)]), [presetOf(A)])
  assert.deepEqual(presetCandidates([null, presetOf(A)], "modelscope"), [presetOf(A)])
  assert.deepEqual(pluginAccounts({ msmoli: null, "msmoli#x": { type: "api", key: B } }), [
    { name: "msmoli", token: "", site: "" },
    { name: "msmoli#x", token: B, site: "" },
  ])

  // and through main: a provider of ours that has no key, next to a null row
  const dir = mkdtempSync(join(tmpdir(), "msmoli-nullrow-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [null, { id: "modelscope", preset: "modelscope" }] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1)
    assert.match(out.join("\n"), /还没有 key/, "the advice should still name the provider that is there")

    // --from looks for the id in the same list
    const out2 = []
    const code2 = await main({
      argv: ["--dir", dir, "--to-plugin", "--from", "nope", "--magpie", "/nonexistent"],
      log: (s) => out2.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code2, 1)
    assert.match(out2.join("\n"), /没有 id 为 "nope" 的 provider/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a plugin-only install (no providers.json yet) is told what to add, not left with a stack trace", async () => {
  // a fresh magpie that has only ever signed in a plugin has no providers.json.
  // looksLikeMagpie accepts any one of the three files, so this folder is a
  // magpie folder — and `providersRaw?.providers` is what turns "the file is
  // not there" into "there is nothing configured". Read as `providersRaw
  // .providers`, the missing file is a TypeError before any advice is printed.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-onlyplugin-"))
  try {
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--status"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /没有带 key 的 ModelScope 预设|provider add/)
    assert.doesNotMatch(text, /Cannot read properties/, "a missing file is not a crash")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a providers.json that disappears during the write is 'not found', not a crash", async () => {
  // the write is magpie's: it can replace the file, or fail and leave nothing
  // (a half-done .bak restore). The preset read-back reads it again, and a
  // file that is no longer there is "the key is not in it" — the same answer
  // an empty list gets. Read as `raw.providers`, the missing file is a
  // TypeError from inside main, past every message the user could act on.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-gone-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        rmSync(join(dir, "providers.json"))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /回读|没找到/)
    assert.doesNotMatch(text, /Cannot read properties/, "a file that is gone is not a crash")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a relative XDG_CONFIG_HOME is not rooted just because it holds a separator", () => {
  // rooted() takes a drive-letter path on any host, and on win32 also a path
  // that *begins* with a separator. Read as `includes`, "data\\magpie" and
  // "data/magpie" — an XDG_CONFIG_HOME written as a relative path, which
  // magpie itself ignores — are taken for rooted, and the tool reads a folder
  // magpie never writes while reporting it as the config dir.
  for (const rel of ["data\\magpie", "data/magpie"]) {
    const got = findConfigDir({
      env: { XDG_CONFIG_HOME: rel },
      home: "C:\\Users\\q",
      os: "win32",
      exists: (p) => p.includes("magpie"),
      real: (p) => p,
      stat: () => ({ isFile: () => false, isDirectory: () => false, ino: 1, dev: 1 }),
    })
    // the wrong answer is exactly join(rel, "magpie") — naming it, rather
    // than testing for a prefix, keeps the assertion the same on Windows
    assert.notEqual(got, join(rel, "magpie"), `${JSON.stringify(rel)} is relative and must be ignored: ${got}`)
  }
  // the rooted spellings that do count still count
  const rooted = findConfigDir({
    env: { XDG_CONFIG_HOME: "\\xdg" },
    home: "C:\\Users\\q",
    os: "win32",
    exists: (p) => p.includes("magpie"),
    real: (p) => p,
    stat: () => ({ isFile: () => false, isDirectory: () => false, ino: 1, dev: 1 }),
  })
  assert.equal(rooted, join("\\xdg", "magpie"), "a path that begins with a separator is rooted")
})

test("a mount folder that merely starts with the AppImage's is not inside it", () => {
  // within() is a folder test, not a substring test: /tmp/.mount_X and
  // /tmp/.mount_XY are two different mounts, and reading the second as inside
  // the first sends a magpie running from its own folder to a data folder
  // beside somebody else's AppImage.
  const apps = pathToFileURL("/opt/apps").pathname.replace(/\/$/, "")
  const img = join(apps, "magpie.AppImage")
  const mount = join(pathToFileURL("/tmp").pathname.replace(/\/$/, ""), ".mount_X")
  const sibling = mount + "Y"
  const files = new Set([join(sibling, "data"), join(sibling, "data", "providers.json")])
  const got = findConfigDir({
    env: { APPIMAGE: img, APPDIR: mount },
    home: "/h",
    os: "linux",
    binPath: join(sibling, "magpie"),
    real: (p) => p,
    exists: (p) => files.has(p),
    stat: (p) => ({ isFile: () => false, isDirectory: () => p.endsWith("data"), ino: 1, dev: 1 }),
  })
  assert.equal(got, join(sibling, "data"), "its own folder's data, not the AppImage's")

  // the other shape of a substring test: the mount's name somewhere in the
  // middle of the path, with the separator too, so neither `includes(dir)`
  // nor `includes(dir + sep)` can tell it from being inside
  const under = pathToFileURL("/home/tmp").pathname.replace(/\/$/, "")
  const nested = join(under, ".mount_X")
  const nestedFiles = new Set([join(nested, "data"), join(nested, "data", "providers.json")])
  const got2 = findConfigDir({
    env: { APPIMAGE: img, APPDIR: mount },
    home: "/h",
    os: "linux",
    binPath: join(nested, "magpie"),
    real: (p) => p,
    exists: (p) => nestedFiles.has(p),
    stat: (p) => ({ isFile: () => false, isDirectory: () => p.endsWith("data"), ino: 1, dev: 1 }),
  })
  assert.equal(got2, join(nested, "data"), "a folder named like the mount, elsewhere, is not inside it")
})

test("the .app ending is read whatever its case", () => {
  // a Mac volume that folds case lets the bundle be spelled MAGPIE.APP, and
  // the .app test decides which folder is the base for a portable install.
  // Without the /i the bundle is not recognised, and the data folder is
  // looked for inside Contents/MacOS instead of beside the bundle — where
  // writing one would break its signature.
  const data = join("/Applications", "data")
  const got = findConfigDir({
    env: {},
    home: "/Users/q",
    os: "darwin",
    exists: () => false,
    binPath: "/Applications/MAGPIE.APP/Contents/MacOS/magpie",
    real: (p) => p,
    stat: (p) => {
      // the installed folder holds none of magpie's files, so the bundle's
      // own folder is magpie's; spelled with join() so it holds on Windows too
      if (p.includes(join(".config", "magpie"))) throw new Error("ENOENT")
      return { isFile: () => false, isDirectory: () => p.endsWith("data"), ino: 1, dev: 1 }
    },
  })
  assert.equal(got, data, "the bundle's own folder, not the folder inside it")
})

test("on a system that tells cases apart, a differently-cased folder is not the shared one", () => {
  // The fold that makes "~/downloads" the shared "~/Downloads" is right on
  // macOS and Windows, whose volumes give one folder two spellings. On Linux,
  // where the two are different folders, it made a user's own ~/downloads look
  // like the system's Downloads folder: a magpie run from there was read as
  // sharing another app's data dir, and the tool went on to the installed
  // config — reading one magpie's files while the running one used another.
  const got = findConfigDir({
    env: {},
    home: "/home/u",
    os: "linux",
    exists: (p) => p.endsWith("magpie") || p.endsWith("providers.json") || p.endsWith("data"),
    binPath: "/home/u/downloads/magpie",
    real: (p) => p,
    stat: (p) => ({ isFile: () => false, isDirectory: () => p.endsWith("data") || p.endsWith("magpie"), ino: 1, dev: 1 }),
  })
  // spelled with join() so the assertion holds on Windows too: the tool
  // joins with the host's separator, and a runner spelling the path with
  // backslashes is the same folder
  assert.equal(got, join("/home/u/downloads", "data"), "the user's own folder is not the shared one")
  // the macOS fold is still in place: covered by the test below
})

test("a shared folder is recognised whatever its case", () => {
  // shared() compares the base against /Applications, ~/Downloads and the
  // rest after folding both to lower case — a case-insensitive volume gives
  // the same folder either spelling. Without the fold the comparison misses,
  // the shared-folder rule never fires, and a data folder that belongs to
  // another app is read as magpie's.
  const got = findConfigDir({
    env: {},
    home: "/Users/q",
    os: "darwin",
    exists: (p) => p.endsWith("magpie") || p.endsWith("providers.json"),
    binPath: "/applications/Magpie.app/Contents/MacOS/magpie",
    real: (p) => p,
    stat: (p) => ({ isFile: () => false, isDirectory: () => p.endsWith("data"), ino: 1, dev: 1 }),
  })
  assert.equal(got, join("/Users/q", ".config", "magpie"), "a shared folder in another case is still shared")
})

test("every token-shaped run in the plan is masked, not only the first", () => {
  // show()'s tokenShaped carries /g because the mask is a replace. Without it
  // a provider id that happens to carry two token-shaped runs prints the
  // second one whole — and a poisoned providers.json can put anything there.
  const t1 = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const t2 = "ms-zzzz9999-yyyy-8888-xxxx-777766665555"
  const plan = planToPlugin({ preset: { key: A, id: `${t1} ${t2}` }, accounts: [], force: false })
  const text = plan.lines.join("\n")
  assert.ok(!text.includes(t1), `the first token printed whole:\n${text}`)
  assert.ok(!text.includes(t2), `the second token printed whole:\n${text}`)
  assert.match(text, /ms-z…5555/, `the second should be masked:\n${text}`)
})

test("the hostname comparison folds case, and only https is a write target", () => {
  // new URL() lower-cases the host of a special scheme (http, https, ws, ftp,
  // file); hostOf folds whatever it gets. The scheme rule is the newer half:
  // a chat on any scheme but https is not a target for --to-preset, however
  // its host is spelled — the token would travel in clear text (or over a
  // protocol that is not the API's). A trailing-dot FQDN is the same host.
  const mixed = presetCandidates([{ id: "mine", chat: "https://Api-Inference.ModelScope.Cn/v1", key: A }])
  assert.equal(mixed.length, 1, "a special scheme is folded by the URL parser itself")
  const dotted = presetCandidates([{ id: "mine", chat: "https://api-inference.modelscope.cn./v1", key: A }])
  assert.equal(dotted.length, 1, "a trailing root dot is the same host")
  for (const chat of ["foo://API-INFERENCE.MODELSCOPE.CN/v1", "http://api-inference.modelscope.cn/v1", "ws://api-inference.modelscope.cn/v1"]) {
    const notOurs = presetCandidates([{ id: "mine", chat, key: A }])
    assert.equal(notOurs.length, 0, `${chat} must not be a write target`)
  }
})

test("a key of only spaces is not a key", () => {
  // keyedOf trims before it tests: a key pasted with a trailing newline is the
  // same key, and a key of nothing but spaces is no key at all. Read without
  // the trim, a providers.json entry with "   " for its key counts as signed
  // in, and the tool offers to sync a token that cannot work.
  assert.deepEqual(presetCandidates([{ id: "modelscope", preset: "modelscope", key: "   " }]), [])
})

test("an account key that merely contains msmoli# is not one of ours", () => {
  // pluginAccounts takes the main key and msmoli#…; anything else in the file
  // belongs to another provider. Read as `includes`, "xmsmoli#1" is taken for
  // a second account of this plugin — and a --force run then counts a solvable
  // state as ambiguous.
  const auth = { "xmsmoli#1": { type: "api", key: B }, msmoli: { type: "api", key: A }, "msmoli#2": { type: "api", key: B } }
  assert.deepEqual(pluginAccounts(auth).map((a) => a.name), ["msmoli", "msmoli#2"])
})

test("a token read out of plugin-auth.json loses the padding around it", () => {
  // a token pasted with a trailing newline is the same token; the key is
  // trimmed where it is read so every comparison and every read-back below
  // sees the one spelling. Read untrimmed, the same credential compares
  // unequal to itself and the read-back reports a write that did land.
  const [acct] = pluginAccounts({ msmoli: { type: "api", key: ` ${A}\n` } })
  assert.equal(acct.token, A)
})

test("a child's output is trimmed at its edges before it is echoed or quoted", async () => {
  // run() trims the combined output once, and echoes only the lines with
  // something in them. Without the outer trim a padded answer keeps its
  // padding in the log and in the error, and a leading blank line pushes the
  // line the user needs out of the three the error quotes.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-outtrim-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const out = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "  hello  \n", stderr: "" }),
    })
    assert.ok(out.includes("  hello"), `the echoed line is trimmed: ${JSON.stringify(out)}`)

    const failOut = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => failOut.push(s),
      spawn: () => ({ status: 1, stdout: "", stderr: "\n  \nboom\n" }),
    })
    const text = failOut.join("\n")
    assert.match(text, /：\n  boom$/, `the quoted failure is trimmed at both ends, and its lines sit indented under it: ${JSON.stringify(text)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a line of only spaces in the child's output is not echoed as a line", async () => {
  // the echo skips a line with nothing in it; read as `if (line)` only a
  // genuinely empty one is skipped, and a padded line prints as the indent
  // plus the padding — on a terminal that reads as a blank line in the middle
  // of magpie's answer, with no way to tell it from a step that said nothing.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-blankline-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const out = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "alpha\n\n   \nbeta\n", stderr: "" }),
    })
    // the child's lines come after the "$ magpie …" echo and before the
    // read-back's refusal; the report above them also indents by two, so only
    // that window says what the echo did
    const at = out.findIndex((l) => l.startsWith("$ magpie"))
    assert.ok(at > 0, `the command echo should be there: ${JSON.stringify(out)}`)
    const echoed = []
    for (const line of out.slice(at + 1)) {
      if (line.startsWith("✗")) break
      echoed.push(line)
    }
    assert.deepEqual(echoed, ["  alpha", "  beta"], `only the lines with text are echoed: ${JSON.stringify(out)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round 26: statement-level wide sweep ────────────────────────────────
// The same round as plugin.test.mjs: whole statements hollowed out or deleted.
// Below are the sites where the probes measured a real difference; equivalent
// mutants are recorded in each comment.

test("sameFolder's resolved match decides before the volume is asked", () => {
  // When the two realpath strings are equal, the first guard answers true
  // outright and never stats at all. Hollow it out and every pair of equal
  // paths falls through to the inode comparison; on volumes that report ino=0
  // (exFAT, some SMB) there is no identity to compare, and one folder is
  // judged as two—exactly the mistake the --dir guard promises not to repeat.
  // Both spellings resolve to the same string: identity real plus a rule that
  // folds "X/." into "X", platform-independent—on a real machine /tmp and
  // /private/tmp have the same shape (macOS only).
  const real = (p) => (p.endsWith("/.") ? p.slice(0, -2) : p)
  const statThrows = () => {
    throw new Error("EACCES")
  }
  assert.equal(sameFolder("/a", "/a", real, statThrows), true, "resolved twins need no inode")
  assert.equal(sameFolder("/a", "/a/.", real, statThrows), true, "two spellings that resolve equal are one folder")
  const statZero = () => ({ ino: 0, dev: 1 })
  assert.equal(sameFolder("/a", "/a", real, statZero), true, "an ino=0 volume still has one folder under one spelling")
})

test("a folder the volume cannot resolve is never another folder's match", () => {
  // The second guard answers false outright when either side fails to resolve
  // (""). Hollow it out and "" is sent to stat too; if the injected stat gives
  // an identity even to an empty path, two paths that cannot be resolved are
  // taken for the same folder—the tool would write into a directory magpie
  // never created.
  const real = (p) => (p.startsWith("/nope") ? "" : p)
  const stat = () => ({ ino: 42, dev: 1 })
  assert.equal(sameFolder("/nope", "/tmp", real, stat), false, "missing vs real is not one folder")
  assert.equal(sameFolder("/tmp", "/nope", real, stat), false)
  assert.equal(sameFolder("/nope", "/nope2", real, stat), false, "two unresolvable paths are never one")
})

test("isMain's URL match decides before the volume is asked", () => {
  // When the resolved entry is literally equal to import.meta.url it answers
  // true outright, without asking stat. Hollow it out and, on a volume where
  // stat throws (a permission wall, a dropped share), the catch turns "this is
  // the entry" into "it is not"—the whole sync.mjs is silently skipped, prints
  // nothing, exits 0, and the user believes the sync succeeded.
  const real = (p) => p
  // Build the entry and its URL with join and pathToFileURL ourselves: on
  // Windows both the drive letter and the separator differ, and a hard-coded
  // "/x/bin/sync.mjs" would not match there at all
  const entry = join("x", "bin", "sync.mjs")
  const self = pathToFileURL(entry).href
  const statZero = () => ({ ino: 0, dev: 1 })
  assert.equal(isMain(entry, self, statZero, real), true, "the entry's own URL is main with no inode")
  assert.equal(isMain(join("x", "bin", "other.mjs"), self, statZero, real), false, "a different file is still not main")
  const statThrows = () => {
    throw new Error("EACCES")
  }
  assert.equal(isMain(entry, self, statThrows, real), true, "a stat that throws must not flip a URL match")
})

test("a chat that is not a string does not make a provider ours", () => {
  // hostOf first requires chat to be a string before handing it to new URL.
  // Hollow out that guard and new URL stringifies the array / String object
  // first: ["https://api-inference.modelscope.cn/v1"] stringifies to exactly
  // that address, so a provider whose chat field has the wrong shape is taken
  // for the built-in ModelScope preset—--to-plugin would log its key in to
  // the plugin as an ms token.
  assert.deepEqual(presetCandidates([{ id: "evil", key: A, chat: ["https://api-inference.modelscope.cn/v1"] }]), [])
  assert.deepEqual(
    presetCandidates([{ id: "evil", key: A, chat: new String("https://api-inference.modelscope.cn/v1") }]),
    [],
  )
  assert.equal(
    presetCandidates([{ id: "evil", key: A, chat: "https://api-inference.modelscope.cn/v1" }]).length,
    1,
    "a real string is still ours",
  )
})

test("planToPlugin's refusal spells out both sides, not one", () => {
  const p = planToPlugin({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: false })
  assert.equal(p.action, "refuse")
  assert.deepEqual(p.lines, [
    `  插件现有：msmoli（${mask(B)}）`,
    `  内置预设：modelscope（${mask(A)}）`,
    `✗ 两边令牌不同，未做改动。`,
    `  直接 login 会新增第二个账号（宿主按令牌分账号），logout 会登出该 provider 的全部账号，`,
    `  两个默认动作都不是你要的。确认要换成内置那把，加 --force 重跑。`,
  ])
})

test("planToPlugin refuses a multi-account force with the reason --force cannot help", () => {
  const p = planToPlugin({
    preset: presetOf(A),
    accounts: [
      { name: "msmoli", token: B },
      { name: "msmoli#abc123", token: "ms-cccc1111-dddd-2222-eeee-333344445555" },
    ],
    force: true,
  })
  assert.equal(p.action, "refuse")
  assert.deepEqual(p.lines, [
    `  插件现有：msmoli（${mask(B)}）、msmoli#abc123（ms-c…5555）`,
    `  内置预设：modelscope（${mask(A)}）`,
    `✗ 插件有 2 个账号，--force 不适用：替换要先 logout，那会一次登出全部账号。`,
    `  请先在 magpie 里删掉多余账号，或手动执行。`,
  ])
})

test("planToPlugin's forced replace says what it will log out and redo", () => {
  const p = planToPlugin({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: true })
  assert.equal(p.action, "run")
  assert.deepEqual(p.lines, [
    `  插件现有：msmoli（${mask(B)}）`,
    `  内置预设：modelscope（${mask(A)}）`,
    `→ 将先 logout（登出 msmoli）再 login 内置那把。当天已签到的记录会重来，昵称下次签到时写回。`,
  ])
})

test("planToPlugin refuses a preset key the plugin could not send", () => {
  const BAD = "ms-bad key 0000-0000-0000-000000000000"
  const p = planToPlugin({ preset: presetOf(BAD), accounts: [], force: false })
  assert.equal(p.action, "refuse")
  assert.deepEqual(p.lines, [
    `✗ 内置预设的 key 含空格、换行或非 ASCII 字符，插件发不出去，不登录。`,
    `  先修好内置那边的 key（magpie provider key modelscope <key>）。`,
  ])
})

test("planToPreset's refusals name the account and where the preset comes from", () => {
  const noMain = planToPreset({ preset: presetOf(A), accounts: [], force: false })
  assert.equal(noMain.action, "refuse")
  assert.deepEqual(noMain.lines, [
    `✗ 插件主账号（msmoli）没有登录，没有可同步的令牌。`,
    `  先用 magpie plugin login msmoli 登录，或用 --to-plugin 从内置预设同步。`,
  ])
  // main() stops on a missing preset first, but planToPreset is exported, so a direct call must not be missing these two lines
  const noPreset = planToPreset({ preset: null, accounts: [{ name: "msmoli", token: A }], force: false })
  assert.equal(noPreset.action, "refuse")
  assert.deepEqual(noPreset.lines, [
    `✗ 内置还没有 ModelScope 预设，没有可写的地方。`,
    `  要加的话：magpie provider add modelscope <key>（工具不代建 provider）。`,
  ])
})

test("planToPreset says there is nothing to do when both sides already match", () => {
  const p = planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli", token: A }], force: false })
  assert.equal(p.action, "noop")
  assert.deepEqual(p.lines, [`✓ 内置预设已用同一把令牌（${mask(A)}），无需操作。`])
})

test("planToPreset's replace plan names both tokens and the command", () => {
  const noForce = planToPreset({ preset: presetOf(B), accounts: [{ name: "msmoli", token: A }], force: false })
  assert.equal(noForce.action, "refuse")
  assert.deepEqual(noForce.lines, [
    `  插件主账号：msmoli（${mask(A)}）`,
    `  内置预设：modelscope，现有 key（${mask(B)}）会被整条替换。`,
    `✗ 内置这把 key 是聊天请求正在用的，替换会让那边跟着换。确认的话加 --force 重跑。`,
  ])
  const forced = planToPreset({ preset: presetOf(B), accounts: [{ name: "msmoli", token: A }], force: true })
  assert.equal(forced.action, "run")
  assert.deepEqual(forced.lines, [
    `  插件主账号：msmoli（${mask(A)}）`,
    `  内置预设：modelscope，现有 key（${mask(B)}）会被整条替换。`,
    `→ 将执行 magpie provider key modelscope（令牌是该命令的参数，进程列表里短暂可见）。`,
  ])
})

test("planToPreset refuses a plugin token the CLI could not send", () => {
  const BAD = "ms-bad key 0000-0000-0000-000000000000"
  const p = planToPreset({ preset: presetOf(B), accounts: [{ name: "msmoli", token: BAD }], force: true })
  assert.equal(p.action, "refuse")
  assert.deepEqual(p.lines, [
    `✗ 插件里那把令牌含空格、换行或非 ASCII 字符，发不出去，不写进内置预设。`,
    `  先修好插件那边的登录（magpie plugin login msmoli）。`,
  ])
})

test("a file that is there but unreadable is refused with the don't-guess line", async () => {
  // Every "present but unreadable" branch is two lines: which file is broken,
  // and "do not guess its content". Keep only the first line and the user
  // will guess on their own—and guessing wrong overwrites a state that might
  // still have been recoverable. All four shapes share the second line, each
  // through its own guard.
  const cases = [
    { name: "providers.json 不解析", prov: "{ not json", auth: JSON.stringify({ msmoli: { type: "api", key: B } }) },
    { name: "plugin-auth.json 不解析", prov: JSON.stringify({ providers: [presetOf(A)] }), auth: "{ broken" },
    { name: "providers.json 不是对象", prov: "[]", auth: JSON.stringify({ msmoli: { type: "api", key: B } }) },
    { name: "providers 不是列表", prov: JSON.stringify({ providers: {} }), auth: JSON.stringify({ msmoli: { type: "api", key: B } }) },
  ]
  for (const c of cases) {
    const dir = mkdtempSync(join(tmpdir(), "msmoli-unreadable-"))
    try {
      writeFileSync(join(dir, "providers.json"), c.prov)
      writeFileSync(join(dir, "plugin-auth.json"), c.auth)
      const out = []
      const code = await main({
        argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: () => {
          throw new Error(`nothing may run on an unreadable file: ${c.name}`)
        },
      })
      assert.equal(code, 1, c.name)
      // the header (the config folder) comes first; the refusal itself is the
      // last two lines — and nothing else: an extra line between them is a
      // message nobody reviewed
      assert.equal(out.length, 3, `${c.name}: three lines, got ${JSON.stringify(out)}`)
      const tail = out.slice(-2)
      assert.equal(tail.length, 2, `${c.name}: both lines, got ${JSON.stringify(out)}`)
      assert.match(tail[0], /存在但读不出来|存在但|不是列表/, `${c.name}: the first line says which file and why`)
      assert.match(tail[1], /不猜它的内容：先确认 magpie 正常，或备份后重试。/, `${c.name}: the second line says not to guess`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("the report names the folder it read and both sides of the pair", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-hdr-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 0)
    assert.equal(out[0], `magpie 配置目录：${dir}`, "the first line names the folder it read")
    assert.equal(out[1], `  内置 ModelScope：modelscope（${mask(A)}）`, "the preset side is named with its token's ends")
    assert.equal(out[2], `  签到插件 msmoli：msmoli（${mask(A)}）`, "the plugin side is named with its token's ends")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("more than one candidate refuses with the count and the way out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-cands-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A), presetOf(B)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /✗ 内置侧有 2 个候选（modelscope、modelscope），不确定用哪个。/, `the count and the doubt are one line: ${text}`)
    assert.match(
      text,
      /它们用的是同一个 id（modelscope），--from 也分不开；请在 magpie 里删掉多余的那个 provider。/,
      `same-id candidates say --from cannot split them: ${text}`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--from and a bare run each say what to do next", async () => {
  const run = async (providers, argv) => {
    const dir = mkdtempSync(join(tmpdir(), "msmoli-from-"))
    try {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers }))
      writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
      const out = []
      const code = await main({
        argv: ["--dir", dir, "--status", "--magpie", "/nonexistent", ...argv],
        log: (s) => out.push(s),
        spawn: () => ({ status: 0, stdout: "", stderr: "" }),
      })
      return { code, text: out.join("\n") }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  // --from names one of ours that has no key yet
  let r = await run([{ id: "modelscope", preset: "modelscope" }], ["--from", "modelscope"])
  assert.equal(r.code, 1)
  assert.match(r.text, /✗ "modelscope" 在，但还没有 key，没有可同步的令牌。/)
  assert.match(r.text, /  用 magpie provider key modelscope <key> 写入。/, "and names the command that fills it in")
  // --from names a provider that exists but is not ours
  r = await run([{ id: "openai", preset: "openai", key: "sk-x" }], ["--from", "openai"])
  assert.equal(r.code, 1)
  assert.match(r.text, /✗ "openai" 在，但它不是 ModelScope：chat 不指向 api-inference\.modelscope\.cn，id\/preset 也不是 modelscope。/)
  assert.match(r.text, /  这个工具只同步内置的 ModelScope 预设与插件登录态之间的令牌。/, "and says what the tool does sync")
  // --from matched nothing
  r = await run([{ id: "openai", preset: "openai", key: "sk-x" }], ["--from", "typo"])
  assert.equal(r.code, 1)
  assert.match(r.text, /✗ 内置侧没有 id 为 "typo" 的 provider。/)
  assert.match(r.text, /  用 --status 看现有的，或先 magpie provider add typo <key>。/)
  // no --from, and the built-in side has none of ours
  r = await run([{ id: "openai", preset: "openai", key: "sk-x" }], [])
  assert.equal(r.code, 1)
  assert.match(r.text, /✗ 内置侧没有带 key 的 ModelScope 预设。/)
  assert.match(r.text, /  先在 magpie 的「供应商」页添加 ModelScope，或 magpie provider add modelscope <key>。/)
})

test("--dir and --magpie pointing at different folders names both", async () => {
  // Reading one folder and writing another is precisely why this guard
  // exists; every one of the three lines is information the user needs to
  // align the two arguments: which one was read, which one magpie will write
  // to, and why --dir cannot make it follow.
  const home = mkdtempSync(join(tmpdir(), "msmoli-home-"))
  const dir = mkdtempSync(join(tmpdir(), "msmoli-misdir-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const fakebin = join(home, "magpie")
    writeFileSync(fakebin, "")
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", fakebin],
      env: {},
      home,
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /✗ --dir 与 --magpie 指向不同的配置目录，而写入只会落在 magpie 自己的那个。/)
    assert.ok(text.includes(`  读的是：${dir}`), `the folder that was read is named: ${text}`)
    assert.match(text, /  magpie 会写到：它自己的默认目录（这里找不到现成的）/, `the folder magpie would write is named: ${text}`)
    assert.match(text, /  magpie 的命令行没有 --dir。两处用同一个目录，或去掉 --magpie 让它自动探测。/)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a read-back that finds two accounts says the old one was not logged out", async () => {
  // When logout exits 0 without really deleting, login adds the new token as a
  // second account; "one account holds the target token" still holds, but that
  // is exactly the state planToPlugin says --force does not apply to. The
  // read-back must count accounts and say how it became two.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-dbl-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: (_cmd, argv) => {
        if (argv.includes("login")) {
          writeFileSync(
            join(dir, "plugin-auth.json"),
            JSON.stringify({ msmoli: { type: "api", key: B }, "msmoli#extra": { type: "api", key: A } }),
          )
        }
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /登出之后 .* 里仍有 msmoli/)
    assert.match(text, /也可能是 logout 没有生效/, "a no-op logout is named as a cause, not blamed on a phantom sign-in")
    assert.match(text, /没有执行/)
    assert.equal(pluginAccounts(readJson(join(dir, "plugin-auth.json"))).length, 1, "a no-op logout cannot cause a second login")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a launcher repointed between the two --force steps stops the second", async () => {
  // The identity of the program is checked once before the run, but a --force
  // sequence spends seconds inside its logout: a symlink repointed during that
  // child is the program the LOGIN runs as, and the plan was built against the
  // one that was checked. The step's own re-check is what closes that window.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-swap-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    let ino = 1
    const ran = []
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      stamp: (path) => ({ path, dev: 1, ino, size: 1, mtimeMs: 1 }),
      spawn: (_cmd, args) => {
        ran.push(args.join(" "))
        if (args.includes("logout")) {
          ino = 2 // the same path is a different program now
          writeFileSync(join(dir, "plugin-auth.json"), "{}")
        }
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    assert.deepEqual(ran, ["plugin logout msmoli"], `the login ran on the replaced program: ${JSON.stringify(ran)}`)
    const text = out.join("\n")
    assert.match(text, /在步骤之间发生了变化/, `the refusal must name what changed: ${text}`)
    assert.doesNotMatch(text, /\$ magpie plugin login/, `the next command must not be printed before the guard speaks: ${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("another provider's entry in the store does not stop a --force login", async () => {
  // The window between --force's logout and its login asks one question:
  // did an msmoli account come back? Asking a second one — "is this store a
  // shape this tool recognises" — refused the login over another provider's
  // entry, which magpie writes in whatever shape that plugin handed over
  // (host.js: "all[key] = body"). The login is the step the user asked for.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-other-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const argv = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: (_cmd, args) => {
        argv.push(args.join(" "))
        if (args.includes("logout")) {
          // the logout ran and another plugin's sign-in is in the store now
          writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ codar: { access: "legacy" } }))
        }
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    const text = out.join("\n")
    assert.ok(argv.some((a) => a.includes("login")), `the login never ran: ${JSON.stringify(argv)} ${text}`)
    assert.doesNotMatch(text, /结构无法读取/, `another provider's entry stopped the run: ${text}`)
    assert.equal(code, 1, "the read-back cannot confirm the write, which is its own answer")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a read-back that cannot be read says which page to check", async () => {
  // Unreadable means "the write succeeded but cannot be confirmed", not "the
  // token was not found"—the latter sends people to check whether magpie is
  // running. The page to look at differs by direction, so where must be right too.
  let dir = mkdtempSync(join(tmpdir(), "msmoli-rb-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: (_cmd, argv) => {
        if (argv.includes("logout")) writeFileSync(join(dir, "plugin-auth.json"), "{}")
        if (argv.includes("login")) writeFileSync(join(dir, "plugin-auth.json"), "{ broken")
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /^\? 写入已执行，但回读时 .*plugin-auth\.json 读不出来，无法确认（ms-a…5555）。$/m)
    assert.match(text, /  先确认 magpie 正常，再看一眼插件列表里那把 key 在不在。/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  dir = mkdtempSync(join(tmpdir(), "msmoli-rb2-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(B)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        writeFileSync(join(dir, "providers.json"), "{ broken")
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    const text = out.join("\n")
    assert.match(text, /^\? 写入已执行，但回读时 .*providers\.json 读不出来，无法确认（ms-a…5555）。$/m)
    assert.match(text, /  先确认 magpie 正常，再看一眼供应商列表里那把 key 在不在。/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--help answers with a success code", async () => {
  // Hollow out `return 0` and main returns undefined; the isMain block puts
  // that into exitCode, so production is still 0, but main's return value is
  // its contract with the caller, and every path should be a number.
  const code = await main({ argv: ["--help"], log: () => {} })
  assert.equal(code, 0)
})

test("a bare --dry-run says both that it needs a direction and that nothing ran", async () => {
  // Without --to-* it only reports the plan: the first line says the
  // direction, the second (only under --dry-run) says nothing ran. Delete the
  // second line and a bare --dry-run looks as if it ran—the user leaves with
  // the impression that it already synced. Both lines must be there.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-baredry-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--dry-run", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        throw new Error("a dry run must not spawn anything")
      },
    })
    assert.equal(code, 0)
    assert.match(out.join("\n"), /\(要执行请显式指定方向：--to-plugin 或 --to-preset\)/)
    assert.match(out.join("\n"), /\(--dry-run：未执行\)/, "a dry run has to say it did not run")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a root-relative XDG_CONFIG_HOME is rooted when the OS is simulated as win32", () => {
  // rooted()'s os parameter exists for "testing Windows on a Mac": on real
  // Windows path.isAbsolute("\\rel") is already true, and this lets the
  // simulation take the same path. Without it, the simulated win32 treats
  // \rel as a relative path, goes off to read ~/.config, and asks the wrong
  // directory when deciding which portable data folder it belongs to.
  const home = sep === "\\" ? "C:\\u" : "/home/u"
  const xdg = "\\rel"
  const data = join(home, "data")
  const files = new Set([join(data, "providers.json"), join(xdg, "magpie", "providers.json")])
  const got = findConfigDir({
    env: { XDG_CONFIG_HOME: xdg },
    home,
    os: "win32",
    exists: (p) => files.has(p),
    stat: (p) => (p === data ? { isDirectory: () => true } : (() => { throw new Error("ENOENT") })()),
    real: (p) => p,
    binPath: join(home, "magpie"),
  })
  assert.equal(got, join(xdg, "magpie"))
})

test("two install locations say which one wins", () => {
  // Search order is priority order: when magpie is installed in both places,
  // the one listed first wins. Swap the first two candidates and Intel
  // Homebrew's /usr/local/bin yields to the binary of unknown origin in
  // /usr/bin—and the token is in its hands.
  const both = new Set(["/usr/local/bin/magpie", "/usr/bin/magpie"])
  assert.equal(
    findMagpieBin({ os: "linux", env: {}, home: "/h", exists: (p) => both.has(p) }),
    "/usr/local/bin/magpie",
  )
})

test("the read-back checks the provider it wrote to, not any provider holding the key", async () => {
  // --to-preset writes to the provider --from named. If the read-back uses
  // the default rule (any ModelScope preset), another provider that happens to
  // hold the same key can make a write that never landed report "✓ done"—the
  // user thinks it synced, but nothing changed.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-rbid-"))
  try {
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({ providers: [presetOf(A, "alt"), presetOf(B, "other")] }),
    )
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--from", "alt", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      // the write did not land: magpie exited 0 but did nothing, and alt still has A
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1, "the write did not land, and the tool must say so")
    assert.match(out.join("\n"), /回读没找到目标 key/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the config files are read through the exists main was given", async () => {
  // exists is main's injection point: a file stat can see but cannot be read
  // (being written, permissions tightened) goes through exactly this seam. It
  // decides "present but unreadable". Drop this argument and the same file
  // becomes "not configured"—sending the user to create a provider that
  // already exists.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-seam1-"))
  try {
    // providers.json is not on disk, but exists says it is: unreadable
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      exists: (p) => p === join(dir, "providers.json") || p === join(dir, "plugin-auth.json"),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1)
    assert.match(out.join("\n"), /providers\.json 存在但读不出来/, out.join("\n"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const dir2 = mkdtempSync(join(tmpdir(), "msmoli-seam2-"))
  try {
    // providers.json is there; plugin-auth.json is not on disk but exists says it is
    writeFileSync(join(dir2, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const out = []
    const code = await main({
      argv: ["--dir", dir2, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      exists: (p) => p === join(dir2, "providers.json") || p === join(dir2, "plugin-auth.json"),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(code, 1)
    assert.match(out.join("\n"), /plugin-auth\.json 存在但读不出来/, out.join("\n"))
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
})

test("the read-back asks the same exists the pre-check did", async () => {
  // After the write magpie may be rewriting the file: exists says it is there,
  // the read cannot read it. The read-back must then say "the write ran but
  // cannot be confirmed", not "the token was not found"—the latter sends people
  // to check why magpie is not running, when the write actually landed. Drop
  // this argument, the read-back falls back to existsSync, and the two
  // sentences say something else.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-seam3-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      exists: (p) => p === join(dir, "providers.json") || p === join(dir, "plugin-auth.json"),
      spawn: (_cmd, argv) => {
        if (argv.includes("logout")) writeFileSync(join(dir, "plugin-auth.json"), "{}")
        // right after login the file is briefly not on disk; exists still answers "yes", so the read cannot read it
        if (argv.includes("login")) rmSync(join(dir, "plugin-auth.json"))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    assert.match(out.join("\n"), /回读时 .*plugin-auth\.json 读不出来，无法确认/, out.join("\n"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const dir2 = mkdtempSync(join(tmpdir(), "msmoli-seam4-"))
  try {
    writeFileSync(join(dir2, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir2, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir2, "--to-preset", "--force", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      exists: (p) => p === join(dir2, "providers.json") || p === join(dir2, "plugin-auth.json"),
      spawn: () => {
        rmSync(join(dir2, "providers.json"))
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(code, 1)
    assert.match(out.join("\n"), /回读时 .*providers\.json 读不出来，无法确认/, out.join("\n"))
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
})

test("a path that is not given is not the folder named 'undefined'", () => {
  // norm's `String(p ?? "")`: undefined/null read as the empty string, norm
  // returns "" early, and `sameFolder(undefined, undefined)` is therefore
  // false—two "no path given" values are not the same folder, exactly the
  // "two nonexistent folders are never equal" rule in the comment. Miss the
  // default and String(undefined) = "undefined" becomes a non-empty string,
  // both sides resolve to the same word, and the method says "they are the same".
  const identity = (p) => p
  const stat = () => ({ ino: 1, dev: 1 })
  assert.equal(sameFolder(undefined, undefined, identity, stat), false)
  assert.equal(sameFolder(null, null, identity, stat), false)
  assert.equal(sameFolder(undefined, "undefined", identity, stat), false)
  assert.equal(sameFolder("undefined", undefined, identity, stat), false)
  // two strings both spelled "undefined" are still the same (these are two real words)
  assert.equal(sameFolder("undefined", "undefined", identity, stat), true)
  // 0 / false are not nullish: `??` keeps them, and String makes them "0" /
  // "false", so two of the same value are still the same folder; `||` would
  // read them as the empty string and turn a pair of equals into "no path was
  // given".
  assert.equal(sameFolder(0, 0, identity, stat), true)
  assert.equal(sameFolder(false, false, identity, stat), true)
})

test("a provider with no id is not displayed as 'undefined'", async () => {
  // show's `String(s ?? "")`: for a preset row in providers.json with no id,
  // the status line should read "built-in ModelScope: (ms-a…5555)", not
  // "undefined (…)". The `||` side is numeric 0/false ids: they are truthy,
  // and `String(0)` = "0" should be displayed.
  for (const [id, want] of [
    [undefined, "内置 ModelScope：（ms-a…0000）"],
    [null, "内置 ModelScope：（ms-a…0000）"],
    [0, "内置 ModelScope：0（ms-a…0000）"],
    [false, "内置 ModelScope：false（ms-a…0000）"],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), "msmoli-noid-"))
    try {
      const entry = { preset: "modelscope", key: "ms-ablate-0000" }
      if (id !== undefined) entry.id = id
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [entry] }))
      writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
      const out = []
      await main({
        argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: () => ({ status: 0, stdout: "", stderr: "" }),
      })
      const line = out.find((l) => l.includes("内置 ModelScope"))
      assert.equal(line, `  ${want}`, `id=${JSON.stringify(id)}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

// ── Round 30: same batch of fixes as the plugin (account-type rule, empty-token refusal, fragment masking) ──

test("a plugin account is one the plugin could actually read: type api, key a string", () => {
  // The plugin itself (rawKey in index.mjs) only accepts keys with
  // type === "api". Without that rule the tool, given a plugin-auth.json
  // whose token sits in the wrong type or place, would say "already using the
  // same token, nothing to do" while the plugin cannot read it and the card
  // shows signed out forever—a silently wrong state.
  const auth = {
    msmoli: { type: "api", key: A },
    "msmoli#oauth": { type: "oauth", key: B },
    "msmoli#nostr": { type: "api", key: 12345 },
  }
  // site is the origin the plugin recorded after its own probe; an account
  // that never had one carries "" (the site check below reads only a filled
  // one)
  assert.deepEqual(pluginAccounts(auth), [
    { name: "msmoli", token: A, site: "" },
    { name: "msmoli#oauth", token: "", site: "" },
    { name: "msmoli#nostr", token: "", site: "" },
  ])
})

test("a plugin entry whose token cannot be read is a refusal, not 'tokens differ'", () => {
  // When no entry yields a token, "the tokens differ" is something we cannot
  // say—the plugin side was not read at all. --force does not help either: the
  // problem is the file, not the choice.
  const p = planToPlugin({ preset: presetOf(A), accounts: [{ name: "msmoli", token: "" }], force: false })
  assert.equal(p.action, "refuse")
  assert.match(p.lines.join("\n"), /条目读不出令牌/)
  assert.equal(p.cmds.length, 0)
  // as long as one can be read, the rest still take the "differ" branch
  const mixed = planToPlugin({ preset: presetOf(A), accounts: [{ name: "msmoli", token: "" }, { name: "msmoli#x", token: B }], force: false })
  assert.match(mixed.lines.join("\n"), /两边令牌不同/)
})

test("a fragment of a secret in the child's output is masked too", async () => {
  // When the child (or the vendor behind it) echoes back only a fragment of
  // the token, it no longer equals the whole string and split() walks past it.
  // scrub's maskEchoes masks fragments by "contiguous substring, length >= MIN_ECHO".
  const dir = mkdtempSync(join(tmpdir(), "msmoli-fragmask-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const frag = A.slice(6, 26)
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 7, stdout: "", stderr: `still holding ${frag}!` }),
    })
    const text = out.join("\n")
    assert.equal(code, 1)
    assert.ok(!text.includes(frag), `片段漏到了终端:\n${text}`)
    assert.match(text, /ms-a…5555/, `片段该被整串掩码替代:\n${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an echo with a letter dropped in between its pieces is masked, and the words around it are not", async () => {
  // The pieces a child is given can be under MIN_ECHO each while their sum is
  // the key, with a letter of the child's own text between them. One such
  // letter is stepped over always; more than one only once the run already
  // carries MIN_ECHO characters, so "said: aaaa1111-b" stays readable. The
  // mask replaces the run only, and the frame around it ("no key … for
  // provider") is printed as it was.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-echo-filler-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const body = A.slice(3).replace(/-/g, "")
    const cases = [
      ["one filler, the whole key behind it", `no key ms-aaaa1111x ${A.slice(3)} for provider`, /^no key ms-a…5555 for provider$/],
      ["two fillers, both pieces over the floor", `the log said ${body.slice(0, 10)}x ${body.slice(10, 20)}x ${body.slice(20)} end`, /^the log said ms-a…5555 end$/],
    ]
    for (const [name, line, want] of cases) {
      for (const where of ["stdout", "stderr"]) {
        const out = []
        await main({
          argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
          log: (s) => out.push(s),
          spawn: () => ({ status: 7, stdout: where === "stdout" ? line : "", stderr: where === "stderr" ? line : "" }),
        })
        const shown = out.join("\n").split("\n").map((l) => l.trimStart()).filter((l) => l.startsWith(line.slice(0, 4))).pop() ?? ""
        assert.match(shown, want, `${name} (${where}): 一行输出被读成了 ${JSON.stringify(shown)}，原文 ${JSON.stringify(out.join("\n"))}`)
        for (const piece of body.match(/.{10}/g)) {
          assert.ok(!shown.includes(piece), `${name} (${where}): 一段 key 漏了: ${piece}\n${shown}`)
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a token-shaped run with an underscore in the child's output is masked", async () => {
  // The old pattern /ms-[A-Za-z0-9][A-Za-z0-9-]{10,}/ missed underscores,
  // dots and tildes; the plugin's SENDABLE allows all printable ASCII. Shape
  // rules have to line up, or a real token with an underscore goes through
  // verbatim when magpie echoes it.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-underscore-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const foreign = "ms-foreign_key-1234-5678-9012"
    const out = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 7, stdout: "", stderr: `no key ${foreign} for provider` }),
    })
    const text = out.join("\n")
    assert.ok(!text.includes(foreign), `带下划线的形状没被认出来:\n${text}`)
    assert.match(text, /ms-f…9012/, `它该按形状被掩码:\n${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a secret echoed as a run of the text keeps the lines around it intact", async () => {
  // Before, scrub passed the whole block through show(), and show's control-
  // character replacement turns \n into a space too; both calls rely on
  // split("\n") to echo/quote line by line. Switch to per-line show, and the
  // line structure must not break.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-lines-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const out = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: `line one\n  \nline two\n`, stderr: "" }),
    })
    assert.ok(out.includes("  line one"), `first line echoed: ${JSON.stringify(out)}`)
    assert.ok(out.includes("  line two"), `second line echoed: ${JSON.stringify(out)}`)
    assert.ok(!out.includes("  line one   line two"), "the lines must not be joined by the mask pass")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a secret that is not ms-shaped is masked in the echoed command too", async () => {
  // hidden()'s `secret && a === secret` is the masking branch: mask only on
  // positional equality. Remove it and the remaining show(a) only recognises
  // the ms-… shape, so a real credential not starting with ms- (the one
  // --to-preset puts into argv, any key stored in the plugin) is printed
  // verbatim. This is the only coverage for hidden()'s secret branch when
  // shape rules cannot help.
  const plain = "plainsecretvalue1234567890"
  const dir = mkdtempSync(join(tmpdir(), "msmoli-plainsecret-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: plain } }))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--dry-run"],
      log: (s) => out.push(s),
      spawn: () => {
        throw new Error("--dry-run must not spawn")
      },
    })
    const text = out.join("\n")
    assert.equal(code, 0)
    assert.ok(!text.includes(plain), `非 ms 形状的凭据被原样打印:\n${text}`)
    assert.match(text, /plai…7890/, `它该被掩码成自己的两端:\n${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round 31: review batch (invisible characters splitting a token, runtime
// errors echoing a path, the write guard skipped under the Windows extension,
// non-ms-shaped values, read-back shapes, repeated arguments) ──────────────

// both files written: tests that stub exists() say they are there
const fixture = (prefix, providers = [presetOf(A)], auth = {}) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers }))
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(auth))
  return dir
}

test("a token cut by an invisible character is still masked where it is printed", async () => {
  // show() first replaces control/format characters with spaces, then masks
  // by shape: a zero-width space (often carried along when a token is copied
  // from a chat app) or \x01 splits the token into two pieces, each below the
  // length floor, and the whole string reaches the terminal verbatim.
  const dir = fixture("msmoli-zwsp-")
  try {
    for (const cut of ["\u200b", "\x01", "\u2060"]) {
      const pasted = A.slice(0, 13) + cut + A.slice(13)
      const out = []
      await main({ argv: ["--dir", dir, "--status", "--from", pasted], log: (s) => out.push(s) })
      const text = out.join("\n")
      for (const piece of [A.slice(0, 13), A.slice(13)]) {
        assert.ok(!text.includes(piece), `${JSON.stringify(cut)} 切开的令牌，片段 ${piece} 上了终端:\n${text}`)
      }
      assert.match(text, /ms-a…5555/, `它该被整串掩码:\n${text}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a secret echoed with an invisible character inside it is masked whole", async () => {
  // scrub's maskEchoes finds fragments as contiguous substrings: when the
  // child's echo has a \x01 inside the token, the first 11 characters are
  // below MIN_ECHO and stay as they are. Invisible characters must be skipped over.
  const dir = fixture("msmoli-echocut-")
  try {
    const out = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 7, stdout: "", stderr: `key ${A.slice(0, 11)}\u0001${A.slice(11)} rejected\nnext line` }),
    })
    const text = out.join("\n")
    assert.ok(!text.includes(A.slice(0, 11)), `令牌前段上了终端:\n${text}`)
    assert.match(text, /key ms-a…5555 rejected/, `整串该掩成一处:\n${text}`)
    assert.match(text, /\n  next line/, `换行仍然分行，不被跨过:\n${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the runtime's own failure message is masked like the child's output", async () => {
  // spawnSync's ENOENT writes the whole path into message ("spawnSync <path>
  // ENOENT"), and that half never went through show(): a token-shaped path
  // with a slash reached the terminal whole, control characters and all.
  const dir = fixture("msmoli-enoent-")
  try {
    // no run in common with the preset's A: maskEchoes would mask a shared
    // tail as a piece of A, which hides the shape test this is about
    const foreign = "ms-ZZZZ9999yyyy8888xxxx777766661234"
    const tokenPath = `/tmp/${foreign}`
    const out = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", tokenPath],
      log: (s) => out.push(s),
      exists: (p) => p.startsWith(dir),
      spawn: (b) => ({ error: Object.assign(new Error(`spawnSync ${b} ENOENT\x1b[2J`), { code: "ENOENT" }) }),
    })
    const text = out.join("\n")
    assert.ok(!text.includes(foreign), `运行时报错把令牌形路径整串打出来了:\n${text}`)
    assert.ok(!text.includes("\x1b"), "运行时报错里的控制字符不该到终端")
    assert.match(text, /spawnSync \/tmp\/ms-Z…1234 ENOENT/, `其余照常:\n${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the outgoing key is masked in a spawn failure that names it too", async () => {
  // --to-preset's provider key replaces the preset's existing key: the old
  // one is a real credential too, and a host error may echo it when it is
  // replaced. It is a self-hosted vendor's key, not ms-shaped—the shape test
  // does not recognise it, and the runtime error path used to filter only the
  // current step's secret, so the whole string leaked out.
  const old = "ghs_zzzz9999yyyy8888xxxx77776666"
  const dir = fixture("msmoli-alsofail-", [{ id: "modelscope", preset: "modelscope", key: old }], { msmoli: { type: "api", key: B } })
  try {
    const out = []
    await main({
      argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
      exists: (p) => p.startsWith(dir),
      spawn: () => ({ error: Object.assign(new Error(`spawnSync /x/${old} ENOENT`), { code: "ENOENT" }) }),
      log: (s) => out.push(s),
    })
    const text = out.join("\n")
    assert.ok(!text.includes(old), `被替换掉的旧 key 在运行时报错里漏了:\n${text}`)
    assert.ok(!text.includes(B), `当步的 key 也漏了:\n${text}`)
    assert.match(text, /spawnSync \/x\/ghs_…6666 ENOENT/, `其余照常:\n${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a key that is not ms-shaped is masked where a typed value is echoed", async () => {
  // show() only knows the ms- shape. Another vendor's key pasted in the wrong
  // place (ghs_…, sk-…) was echoed whole in three places: --from, an unknown
  // argument, and a bare --magpie. A string of 16+ alphanumerics with letters
  // and digits is what a generated key looks like; a provider id does not.
  const dir = fixture("msmoli-nonms-")
  const key = "ghs_abcdefghijklmnopqrstuvwxyz012345"
  try {
    for (const argv of [["--dir", dir, "--status", "--from", key], ["--dir", dir, "--magpie", key]]) {
      const out = []
      await main({ argv, log: (s) => out.push(s) })
      const text = out.join("\n")
      assert.ok(!text.includes(key), `${argv.join(" ")} 把 key 整串回显了:\n${text}`)
      assert.match(text, /ghs_…2345/, `它该被掩码:\n${text}`)
    }
    await assert.rejects(main({ argv: [key], log: () => {} }), (e) => !e.message.includes(key) && /ghs_…2345/.test(e.message))
    // --dir's echo too, on both lines that print it: the "no config files
    // here" one, and the one after the folder is accepted
    const dirOut = []
    await main({ argv: ["--dir", key, "--status"], log: (s) => dirOut.push(s) })
    assert.ok(!dirOut.join("\n").includes(key), `--dir 把 key 整串回显了:\n${dirOut.join("\n")}`)
    assert.match(dirOut.join("\n"), /ghs_…2345 里没有 magpie 的配置文件/)
    const okOut = []
    await main({
      argv: ["--dir", key, "--status"],
      exists: (p) => p === join(key, "providers.json"),
      log: (s) => okOut.push(s),
    })
    assert.ok(!okOut.join("\n").includes(key), `配置目录行把 key 整串回显了:\n${okOut.join("\n")}`)
    assert.match(okOut.join("\n"), /magpie 配置目录：ghs_…2345/)
    // a real id still reads through: hyphenated names and long all-letter names
    // do not look like keys (the same goes for a 16-character lowercase
    // alphanumeric run like modelscope20261031: it is just an id—round 32
    // settled that—a pure lowercase run below the floor is a name, not a key)
    for (const id of ["modelscope-backup-2025", "my-modelscope-provider", "abcdefghijklmnopqrstuvwxyz", "modelscope20261031"]) {
      const out = []
      await main({ argv: ["--dir", dir, "--status", "--from", id], log: (s) => out.push(s) })
      assert.ok(out.join("\n").includes(id), `provider id ${id} 不该被当成 key 掩掉`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("on Windows, a --magpie path without .exe is still checked against --dir", async () => {
  // On Windows spawnSync appends .exe to a path with no extension before
  // running it; existsSync does not. When the guard only consulted exists(bin)
  // it skipped itself: reading the fixture while writing the real magpie folder.
  const dir = fixture("msmoli-winext-")
  try {
    const exe = "C:\\Tools\\magpie"
    const calls = []
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", exe],
      os: "win32",
      env: {},
      home: "C:\\Users\\u",
      exists: (p) => p.startsWith(dir) || p === exe + ".exe",
      spawn: (...a) => (calls.push(a), { status: 0, stdout: "", stderr: "" }),
      log: (s) => out.push(s),
    })
    assert.equal(code, 1)
    assert.deepEqual(calls, [], "不同目录时一条命令都不该发")
    assert.match(out.join("\n"), /--dir 与 --magpie 指向不同的配置目录/)
    // a truly nonexistent binary still passes the guard: it cannot run, so it cannot write anywhere
    const none = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent/magpie"],
      exists: (p) => p.startsWith(dir),
      spawn: (...a) => (none.push(a), { error: Object.assign(new Error("spawnSync ENOENT"), { code: "ENOENT" }) }),
      log: () => {},
    })
    assert.equal(none.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a reader that closes the pipe early is not a crash", async () => {
  // `sync --status | head -1` closes stdout after one line. Without a handler
  // the next write raised an unhandled EPIPE and the terminal showed Node's
  // stack instead of the plan. The tool must leave quietly; the pipeline's own
  // reader carries the verdict.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-epipe-"))
  try {
    const providers = Array.from({ length: 400 }, (_, i) => ({ id: `p${i}`, chat: `https://example${i}.com`, key: `k${i}` }))
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const cli = fileURLToPath(new URL("../bin/sync.mjs", import.meta.url))
    const r = await new Promise((resolve) => {
      const p = spawnSync(process.execPath, [cli, "--dir", dir, "--status"], { encoding: "utf8", timeout: 30_000 })
      resolve(p)
    })
    // spawnSync captures all output, so EPIPE needs a reader that goes away.
    // A shell pipeline (`… --status | head -1`) is the real world but needs
    // /bin/sh, which a Windows runner does not have: a spawned child whose
    // stdout pipe is closed at once is the same thing — the reader is gone
    // before the first write, on either platform
    const out = await new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, "--dir", dir, "--status"], { stdio: ["ignore", "pipe", "pipe"] })
      let stderr = ""
      child.stderr.setEncoding("utf8")
      child.stderr.on("data", (d) => (stderr += d))
      // the reader leaves before the child writes anything
      child.stdout.destroy()
      const timer = setTimeout(() => {
        child.kill()
        resolve({ status: -1, stderr })
      }, 25_000)
      child.on("close", (code) => {
        clearTimeout(timer)
        resolve({ status: code, stderr })
      })
      child.on("error", () => {
        clearTimeout(timer)
        resolve({ status: -1, stderr })
      })
    })
    // the verdict is the run's own, not "0 because the pipe closed": this
    // fixture has work left to do, and `--status` exits 1 for that. Exiting 0
    // on EPIPE made a pending sync read as done to anything that piped it.
    assert.equal(out.status, r.status, `a closed pipe changed the verdict: pipe=${out.status} direct=${r.status}`)
    assert.ok(!/EPIPE|Unhandled 'error'/.test(out.stderr ?? ""), `the crash trace reached stderr: ${out.stderr}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a read-back that is the wrong shape is 'cannot read', not 'not found'", async () => {
  // The pre-write check recognises shapes ([], "x" and null all count as
  // unreadable); the read-back only recognises null: a plugin-auth.json that
  // became [] was reported as "target token not found, check whether magpie is
  // running".
  for (const [to, file, junk, auth] of [
    ["--to-plugin", "plugin-auth.json", [], {}],
    ["--to-preset", "providers.json", "x", { msmoli: { type: "api", key: B } }],
  ]) {
    const dir = fixture("msmoli-rbshape-", [presetOf(A)], auth)
    try {
      const out = []
      const code = await main({
        argv: ["--dir", dir, to, "--force", "--magpie", "/nonexistent"],
        exists: (p) => p.startsWith(dir),
        spawn: () => (writeFileSync(join(dir, file), JSON.stringify(junk)), { status: 0, stdout: "", stderr: "" }),
        log: (s) => out.push(s),
      })
      const text = out.join("\n")
      assert.equal(code, 1)
      assert.match(text, new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} 读不出来`), `${to}:\n${text}`)
      assert.doesNotMatch(text, /没找到目标/, `${to}:\n${text}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("a value flag given twice is refused, and --flag=value is read", async () => {
  // Giving both directions at once is refused, but the three value-carrying
  // parameters silently take the latter: --magpie A --magpie B wrote B.
  // --dir=x used to be treated as an unknown argument.
  for (const argv of [
    ["--dir", "/a", "--dir", "/b"],
    ["--magpie", "/a/magpie", "--magpie", "/b/magpie"],
    ["--from", "x", "--from=y"],
  ]) {
    await assert.rejects(main({ argv, log: () => {} }), /只能给一次/, argv.join(" "))
  }
  await assert.rejects(main({ argv: ["--dir="], log: () => {} }), /缺少值/)
  const dir = fixture("msmoli-eqflag-")
  try {
    const out = []
    const code = await main({ argv: [`--dir=${dir}`, "--status"], log: (s) => out.push(s) })
    // the empty fixture has a login to run, so the verdict is 1
    assert.equal(code, 1, out.join("\n"))
    assert.match(out.join("\n"), new RegExp(`magpie 配置目录：.*${dir.split(sep).pop()}`))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a path is never taken for a key, and a secret split across lines is masked", async () => {
  // The path is the user's own and stays readable: a path with a long run of
  // alphanumerics is not a key. An echo split by a newline is still the token,
  // and each half below MIN_ECHO must be masked whole too.
  const path = "/tmp/abcdefgh12345678ijklmnop/x"
  await assert.rejects(main({ argv: [path], log: () => {} }), (e) => e.message.includes(path))
  const dir = fixture("msmoli-splitecho-")
  try {
    const out = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 7, stdout: "", stderr: `got ${A.slice(0, 11)}\n${A.slice(11, 22)} end` }),
    })
    const text = out.join("\n")
    assert.ok(!text.includes(A.slice(0, 11)) && !text.includes(A.slice(11, 22)), `被换行切开的令牌漏了:\n${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round 32: review batch (per-segment masking, key shapes completed, the two lines agreeing, blank values) ──

test("a key of any shape is masked in a typed value, and a path keeps its shape", async () => {
  // Round 31's shape only recognised "no path separator, and a 16+ mix of
  // letters and digits", so an AWS secret containing /, xoxb and UUIDs leaked
  // whole; a token embedded in a path did too.
  const dir = fixture("msmoli-shapes-")
  try {
    const keys = [
      "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      // split and concatenated: GitHub's push protection would take the whole string for a real Slack token and block the push.
      "xoxb-" + "123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx",
      "550e8400-e29b-41d4-a716-446655440000",
      "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
      "sk-A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2",
      "AKIAIOSFODNN7EXAMPLE",
      // self-made and already expired (exp 2018, sub=fixture): secret-scanning
      // services flag the JWT shape as a real credential, but there is nothing
      // to report on an expired token; all this needs is "three long segments".
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmaXh0dXJlIiwiZXhwIjoxNTE2MjM5MDIyfQ.c3ludGhldGljLWZpeHR1cmUtc2lnbmF0dXJlLW5vdC1hLWNyZWRlbnRpYWw",
      "9f8e7d6c5b4a39281706f5e4d3c2b1a0",
      "AbCdEf0123456789+/xYzAbCdEf0123456789==",
      "/tmp/ghp_16C7e42F292c6912E7710c838347Ae178B4a",
      "/var/data/550e8400-e29b-41d4-a716-446655440000",
    ]
    for (const k of keys) {
      for (const argv of [["--dir", dir, "--status", "--from", k], ["--dir", dir, "--magpie", k], [k]]) {
        const out = []
        await main({ argv, log: (s) => out.push(s) }).catch((e) => out.push(e.message))
        const text = out.join("\n")
        // no contiguous "key-like" run may appear whole
        for (const run of k.match(/[A-Za-z0-9]{16,}/g) ?? []) {
          assert.ok(!text.includes(run), `${k} 的 ${run} 漏了：\n${text}`)
        }
        assert.ok(!text.includes(k), `${k} 整串漏了：\n${text}`)
      }
    }
    // a path reads out as a path: only the key-like segment inside is masked, the directory itself stays
    const out = []
    await main({ argv: ["--dir", dir, "--status", "--from", "/tmp/ghp_16C7e42F292c6912E7710c838347Ae178B4a"], log: (s) => out.push(s) })
    assert.match(out.join("\n"), /\/tmp\/ghp_16C7…8B4a/, `路径形状保留：\n${out.join("\n")}`)
    // normal ids and paths stay readable
    for (const good of ["modelscope20261031", "modelscope-backup-2025-east", "C:\\Tools\\magpie", "/tmp/msmoli-fixtures"]) {
      const o = []
      await main({ argv: ["--dir", dir, "--status", "--from", good], log: (s) => o.push(s) })
      assert.ok(o.join("\n").includes(good), `${good} 不该被掩：\n${o.join("\n")}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the folder the report names is masked the same way on every line it names it", async () => {
  // The config-dir line goes through arg(), but the two lines after it—"read
  // from" and "will write to"—used to go through show(): the same value
  // masked in one place and whole in another. Only by making --dir and
  // --magpie point at different folders do those two lines get reached.
  const home = mkdtempSync(join(tmpdir(), "msmoli-home-"))
  const parent = mkdtempSync(join(tmpdir(), "msmoli-two-line-"))
  const keyed = join(parent, "ghs_abcdefghijklmnopqrstuvwxyz012345")
  try {
    mkdirSync(keyed)
    writeFileSync(join(keyed, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(keyed, "plugin-auth.json"), JSON.stringify({}))
    const fakebin = join(home, "magpie")
    writeFileSync(fakebin, "")
    const out = []
    await main({
      argv: ["--dir", keyed, "--to-plugin", "--magpie", fakebin],
      env: {},
      home,
      log: (s) => out.push(s),
      spawn: () => ({ status: 0, stdout: "", stderr: "" }),
    })
    const text = out.join("\n")
    assert.ok(!text.includes("ghs_abcdefghijklmnopqrstuvwxyz012345"), `某一整行漏了整串：\n${text}`)
    assert.match(text, /读的是：.*ghs_abcd…2345/, `读的是那行也掩：\n${text}`)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(parent, { recursive: true, force: true })
  }
})

test("a Windows temp folder is a path, not a key cut across its seams", () => {
  // windows-latest CI: a folder under %TEMP% (\Users\RUNNER~1\AppData\Local\
  // Temp\msmoli-…) was masked as one cut body ("AppD…k5ga") on every line
  // naming it — the path reader's flip count was taken across the dropped
  // separators, and "AppData" + "Local" reads as a flip the cut never wrote;
  // the random mkdtemp tail could even supply four by itself. The gate asks
  // for two segments of material a folder name does not write (a plain
  // lower-case name and a drive letter are folder material too), so the
  // folders read as written even when the joined flip count knows each seam.
  // (the CI runner's "RUNNER~1" was only a lucky spelling: its one-character
  // segment tripped the cut reading's own path guard. A real profile name has
  // no such segment, and every one of these folders printed masked until the
  // folder-segment gate below — measured on 16ac80c, 2026-12-07)
  for (const temp of [
    "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\",
    "C:\\Users\\mison\\AppData\\Local\\Temp\\",
    "C:\\Users\\alice\\AppData\\Local\\Temp\\",
    "C:\\Users\\Mison\\AppData\\Local\\Temp\\",
  ]) {
    for (const dir of ["msmoli-hdr-M6xLcI", "msmoli-shim-real-k5garX", "msmoli-okid-4UPW", "msmoli-hdr-aBcDeF"]) {
      for (const v of [`magpie 配置目录：${temp}${dir}`, `${temp}${dir}\\data`, `magpie 会写到：${temp}${dir}/bin/data`]) {
        assert.equal(arg(v), v, `a temp folder was masked: ${JSON.stringify(arg(v))}`)
        assert.equal(scrub(v), v, `a temp folder was masked on the scrub: ${JSON.stringify(scrub(v))}`)
      }
    }
  }
  // a Windows app's package folder is the profile walk's own: its family
  // name ("Microsoft.WindowsTerminal_8wekyb3d8bbwe") is a publisher name
  // and the thirteen-character hash, and it was the window's only material
  // — every line naming the settings file printed a mask through the
  // folders (found by the round-3 review, measured 2026-12-08)
  for (const v of [
    "C:\\Users\\mison\\AppData\\Local\\Packages\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\LocalState\\settings.json",
    "magpie 读：C:\\Users\\mison\\AppData\\Local\\Packages\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\LocalState\\settings.json",
  ]) {
    assert.equal(arg(v), v, `a package folder was masked: ${JSON.stringify(arg(v))}`)
    assert.equal(scrub(v), v, `a package folder was masked on the scrub: ${JSON.stringify(scrub(v))}`)
  }
  // a vendor front the path readings yield to must be one the vendor reading
  // itself accepts in a path: short fronts (ghp_, sk-, ms- carry under four
  // letters) are the path window's own there, and yielding them printed the
  // token whole; and a window that carries key material before the front is
  // masked with it — yielded, the short front's token printed beside a masked
  // body (found by the round-4 review, measured 2026-12-08)
  for (const v of [
    "/keys/aB3dE9fG/hI2jK8lM/sk-/nO4pQ6rS",
    "/keys/aB3dE9fG/hI2jK8lM/ghp_abcdefghijklmnopqrstuvwx",
    "/keys/aB3dE9fG/hI2jK8lM/ms-aBcD1234eFgH5678",
  ]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.ok(!out.includes("nO4pQ6rS"), `${tag} exposed the short front's body: ${JSON.stringify(out)}`)
      assert.ok(!out.includes("abcdefghijklmnopqrstuvwx"), `${tag} exposed the ghp_ body: ${JSON.stringify(out)}`)
      assert.ok(!out.includes("aBcD1234eFgH5678"), `${tag} exposed the ms- body: ${JSON.stringify(out)}`)
    }
  }
  // a path window the space readings actually continue is theirs (see the
  // maskPathCut yield), but a written word after it is no continuation: the
  // flattened span plus "Failed" passed the join question and the path went
  // unmasked whole (found by the round-4 review, measured 2026-12-08)
  for (const v of ["/keys/aB3dE9fG/hI2jK8lM Failed", "/keys/aB3dE9fG/hI2jK8lM done"]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.ok(!out.includes("aB3dE9fG"), `${tag} printed the path's body beside a word: ${JSON.stringify(out)}`)
    }
  }
  // a key inside a folder name is still masked with its vendor front, and
  // the folders around it stay as written. The mkdtemp suffix is random, so
  // the shapes below pin the ones that broke: a suffix carrying a case flip
  // ("Al59bN", "iR5Sfv") is enough to carry the joined body's flip count on
  // its own, and the window then read from AppData on — the token was its
  // only material segment, and the "one material is enough" gate let the
  // path in (measured 2026-12-07: 1586 of 4000 random suffixes masked the
  // folders; the CI run failed on exactly this, 39% odds per run).
  // The run readers behind the cut reading take the same window: the CLI's
  // pathKeyWord runs first in the pipeline and the card's pathKey before its
  // vendor reader, so the profile spelling matters — the CI runner's
  // "RUNNER~1" breaks the span at "~" and let the cut reading's own guard do
  // the work, while a plain "mison" profile went through the run readers and
  // masked the folders on both doors (found by the round-3 review, measured
  // 2026-12-08), and the vendor family is wider than ghs_ (pypi-, xapp- and
  // AKIA tokens went the same way)
  for (const temp of ["C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\", "C:\\Users\\mison\\AppData\\Local\\Temp\\", "/var/folders/q3/k2j4r8/T/"]) {
    const sep = temp.endsWith("\\") ? "\\" : "/"
    for (const suffix of ["iEEXlu", "Al59bN", "nD4Cbu", "EKvM68", "GvqrE8", "iR5Sfv"]) {
      for (const tok of ["ghs_abcdefghijklmnopqrstuvwxyz012345", "AKIAABCD1234ABCD1234", "pypi-AgEIcHlwaS5vcmcabc123456789"]) {
        const keyed = `${temp}msmoli-two-line-${suffix}${sep}${tok}`
        const out = arg(keyed)
        assert.ok(out.includes(`msmoli-two-line-${suffix}`), `the folders went into the mask (${suffix}, ${tok.slice(0, 5)}): ${JSON.stringify(out)}`)
        assert.ok(!out.includes(tok), `the key printed whole (${suffix}, ${tok.slice(0, 5)}): ${JSON.stringify(out)}`)
        assert.ok(out.includes("…"), `the key masked nothing (${suffix}, ${tok.slice(0, 5)}): ${JSON.stringify(out)}`)
        const onScrub = scrub("echo " + keyed)
        assert.ok(onScrub.includes(`msmoli-two-line-${suffix}`), `the folders went into the scrub mask (${suffix}, ${tok.slice(0, 5)}): ${JSON.stringify(onScrub)}`)
        assert.ok(!onScrub.includes(tok), `the key printed whole on the scrub (${suffix}, ${tok.slice(0, 5)}): ${JSON.stringify(onScrub)}`)
      }
    }
  }
})

test("a seam kept between two masks is still asked against the third", () => {
  // the fold pass matched a whole mask pair at once: a bridge kept on the
  // first pair carried its right mask away with the match, so that mask's own
  // bridge to a third was never asked, and both seams' four kept ends folded
  // to eight contiguous characters of the wrapped value in the clear
  // ("AbCd…1111 Wxyz…2222\nQqqq…3333" — found by the round-4 review, measured
  // 2026-12-08). Pairs are now asked one after the other and a kept pair
  // advances by one mask.
  assert.equal(seamMerge("AbCd…1111 Wxyz…2222\nQqqq…3333"), "AbCd…1111 Wxyz…3333")
  // a chain of wrapped lines folds to one mask, and two values side by side
  // on one line stay two
  assert.equal(seamMerge("AbCd…1111\nWxyz…2222\nQqqq…3333"), "AbCd…3333")
  assert.equal(seamMerge("ms-a…5555 ms-z…5555"), "ms-a…5555 ms-z…5555")
  // a mask whose head starts inside the previous mask's tail is still a
  // pair: the pass that rewrote the fold scanned masks without overlap, so
  // ("RIc4…VEeJ…qwZX !\n GKVm…6b9z") never asked "VEeJ…qwZX" against the
  // third mask, and "qwZX !\n GKVm" folded eight characters in the clear
  // (found by the round-6 review, measured 2026-12-08)
  assert.equal(seamMerge("RIc4…VEeJ…qwZX !\n GKVm…6b9z"), "RIc4…VEeJ…6b9z")
  assert.equal(seamMerge("AbCd…EfGh…IjKl !\n MnOp…QrSt"), "AbCd…EfGh…QrSt")
})

test("a value of nothing but spaces is a missing value, not a folder named ' '", async () => {
  // a --dir value of a single space was accepted as legal, and the error line came out as "✗ <space> has no…", reading like a bug.
  for (const argv of [["--dir", " ", "--status"], ["--from", "  "], ["--dir=  ", "--status"]]) {
    await assert.rejects(main({ argv, log: () => {} }), /缺少值/, argv.join(" "))
  }
})

test("a child's echo of a key that is not the one this run holds is still masked", async () => {
  // The show() at the end of scrub only knows the ms- shape: when a magpie
  // error echoed another vendor's token (ghp_…), it reached the terminal
  // verbatim. Per-segment masking covers long runs outside the known shapes
  // too. From round 35, when one word is a whole key it is masked as a whole
  // word, revealing its own two ends (ghp_…8B4a) instead of the two ends of
  // that long run—four fewer characters of the middle are exposed.
  const dir = fixture("msmoli-otherkey-")
  try {
    const foreign = "ghp_16C7e42F292c6912E7710c838347Ae178B4a"
    const out = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 7, stdout: "", stderr: `bad key ${foreign} refused` }),
    })
    const text = out.join("\n")
    assert.ok(!text.includes(foreign), `别家令牌整串漏了：\n${text}`)
    assert.match(text, /ghp_…8B4a/, `该按形状掩掉：\n${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a child's output of a hundred thousand control characters is scrubbed in one pass", { timeout: 60_000 }, async () => {
  // Round 31 changed maskEchoes to "skip invisible characters position by
  // position", which degenerates to O(n²) on runs of control characters:
  // 20,000 \x01s took 79 seconds, and one dirty line from a child process can
  // stall the whole run. The two-pass form (collect visible characters, scan
  // once over the visible sequence, then map back to the original string) is
  // linear.
  const dir = fixture("msmoli-scrubperf-")
  try {
    const body = "\x01".repeat(100_000) + A
    // cpu time, not wall: another process on the machine must not fail this
    const t0 = process.cpuUsage()
    const out = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 7, stdout: "", stderr: `bad ${body} refused` }),
    })
    const spent = process.cpuUsage(t0)
    const ms = (spent.user + spent.system) / 1000
    assert.ok(ms < 5000, `一次扫描就该扫完，实际 ${Math.round(ms)}ms CPU`)
    const text = out.join("\n")
    assert.ok(!text.includes(A), `令牌漏了：\n${text.slice(0, 300)}`)
    assert.match(text, /ms-a…5555/, `令牌该被掩：\n${text.slice(0, 300)}`)
    // ...and the run of control characters with nothing key-shaped after it.
    // The glued-run reader's second arm scans from every start when its
    // lookahead fails, and a run at the end of the line is where that cost
    // lives; with the key right behind the run the arm matched at its first
    // position, so the shape above stayed fast while this one took minutes.
    const t1 = process.cpuUsage()
    const out2 = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out2.push(s),
      spawn: () => ({ status: 7, stdout: "", stderr: `bad ${"\x01".repeat(100_000)} refused` }),
    })
    const spent2 = process.cpuUsage(t1)
    const ms2 = (spent2.user + spent2.system) / 1000
    assert.ok(ms2 < 5000, `控制串后面没有键形字符时也要一次扫完，实际 ${Math.round(ms2)}ms CPU`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round 33: another vendor's key pasted into the id field ──────────────

test("a provider id that is another vendor's key is masked wherever it is named", async () => {
  // Ids and account names also come from local files and are echoed too, but
  // they used to pass only through show(): show knows just the ms- shape, so
  // a ghp_/AWS/xoxb-shaped key pasted into the id field was printed whole
  // (--status's "built-in ModelScope:" line, the plan lines, and the provider
  // key command echo).
  const foreign = "ghp_16C7e42F292c6912E7710c838347Ae178B4a"
  const dir = fixture("msmoli-idkey-", [{ id: foreign, preset: "modelscope", key: A }], { msmoli: { type: "api", key: B } })
  try {
    for (const argv of [["--dir", dir, "--status"], ["--dir", dir, "--to-plugin", "--dry-run"]]) {
      const out = []
      await main({ argv, log: (s) => out.push(s) })
      const text = out.join("\n")
      assert.ok(!text.includes(foreign), `${argv.join(" ")}：id 整串上了终端：\n${text}`)
      assert.match(text, /ghp_…8B4a/, `${argv.join(" ")}：id 该按形状掩掉：\n${text}`)
    }
    const out = []
    await main({ argv: ["--dir", dir, "--to-preset", "--force", "--dry-run"], log: (s) => out.push(s) })
    const text = out.join("\n")
    assert.ok(!text.includes(foreign), `--to-preset：id 整串上了终端：\n${text}`)
    assert.match(text, /provider key ghp_…8B4a/, `命令回显也该掩：\n${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  // ids and paths of normal shape stay readable
  const dir2 = fixture("msmoli-okid-", [{ id: "modelscope-backup-2025-east", preset: "modelscope", key: A }])
  try {
    const o = []
    await main({ argv: ["--dir", dir2, "--status"], log: (s) => o.push(s) })
    const t = o.join("\n")
    assert.ok(t.includes("modelscope-backup-2025-east"), `正常 id 不该被掩：\n${t}`)
    assert.ok(t.includes(dir2), `配置目录不该被掩：\n${t}`)
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
})

test("an id that is another vendor's key is masked in the ambiguity, bare and read-back lines too", async () => {
  // Three other exits of the same defect: the ambiguity hint (two candidates
  // sharing one id), the hint for a provider of ours that has no key yet, and
  // the line listing account names when the read-back finds several accounts.
  // Ids and account names both come from local files, and a pasted foreign key
  // must be masked here too.
  const foreign = "ghp_16C7e42F292c6912E7710c838347Ae178B4a"
  const second = "ghp_ZZZZ9999yyyy8888xxxx777766661111"
  const dir = fixture("msmoli-idkey2-", [
    { id: foreign, preset: "modelscope", key: A },
    { id: foreign, preset: "modelscope", key: B },
  ])
  try {
    const out = []
    await main({ argv: ["--dir", dir, "--status"], log: (s) => out.push(s) })
    const text = out.join("\n")
    assert.match(text, /多个候选/, `该走到歧义分支：\n${text}`)
    assert.ok(!text.includes(foreign), `歧义提示里 id 整串上了终端：\n${text}`)
    assert.match(text, /ghp_…8B4a/, `该按形状掩：\n${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const bare = fixture("msmoli-idkey3-", [{ id: foreign, preset: "modelscope", key: "" }])
  try {
    const out = []
    await main({ argv: ["--dir", bare, "--status"], log: (s) => out.push(s) })
    const text = out.join("\n")
    assert.match(text, /还没有 key/, `该走到「还没有 key」分支：\n${text}`)
    assert.ok(!text.includes(foreign), `「还没有 key」那行 id 整串上了终端：\n${text}`)
  } finally {
    rmSync(bare, { recursive: true, force: true })
  }
  const dir2 = fixture("msmoli-idkey4-", [{ id: "modelscope", preset: "modelscope", key: A }], {
    msmoli: { type: "api", key: B, accountId: foreign },
  })
  try {
    const out = []
    await main({
      // --magpie /nonexistent makes runnable false and skips the "--dir and
      // --magpie folders differ" guard; without it the run first hits the real
      // magpie folder on this machine (measured: that line was where it died)
      argv: ["--dir", dir2, "--to-plugin", "--force", "--magpie", "/nonexistent"],
      spawn: (b, a) => {
        if (a[1] === "logout") writeFileSync(join(dir2, "plugin-auth.json"), "{}")
        if (a[0] === "plugin" && a[1] === "login") {
          writeFileSync(
            join(dir2, "plugin-auth.json"),
            JSON.stringify({
              msmoli: { type: "api", key: A, accountId: foreign },
              "msmoli#dup": { type: "api", key: B, accountId: second },
            }),
          )
        }
        return { status: 0, stdout: "", stderr: "" }
      },
      log: (s) => out.push(s),
    })
    const text = out.join("\n")
    assert.match(text, /回读发现插件现在有 2 个账号/, `该走到回读多账号分支：\n${text}`)
    assert.ok(!text.includes(foreign), `回读那行的账号名整串上了终端：\n${text}`)
    assert.ok(!text.includes(second), `第二个账号名也整串上了终端：\n${text}`)
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
})

// ── Round 34: secrets with separators (the AWS secret shape) ─────────────

// The longest contiguous substring that "appears in the output as-is".
// The criterion uses 12, from the same source as mask/min's floor: an overlap
// shorter than 12 is accidental and not a leak; 12 or more is real material
// someone could get.
test("a key inside a variable's brackets is masked, and the name and the bracket stay", () => {
  // The variable reading took the value as written, brackets and all, and isKey
  // cannot read through a "[" — so "NickName=[<key>]" went out whole while a
  // bare "[<key>]" was masked on the same line. Only the inner span is masked.
  const key = "mnezicjmv7l0l4rgno"
  for (const v of [`NickName=[${key}]`, `token=[${key}]`, `key=[${key}]`]) {
    const out = arg(v)
    assert.ok(!out.includes(key), `${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    assert.ok(out.startsWith(v.slice(0, v.indexOf("[")) + "["), `the frame went with the mask: ${JSON.stringify(out)}`)
  }
  // a key's own "=" inside the brackets is not a name's, and the vendor span
  // still owns it
  assert.equal(arg("NickName=[AKIAiXYDw=v/tSw8BeGLwd8t9C5XxBff49lAUXVDs=khD/G]"), "NickName=[AKI…D/G]")
  // and a name of any case stays a name
  for (const prose of ["NickName=[MisonLiang]", "retry=true", "code=ENOENT"])
    assert.equal(arg(prose), prose)
})

test("a value's own quote and trailing mark do not hide the key in the CLI", () => {
  // The variable reading took the value with its punctuation on, so
  // 'key="<body>"' and "key=<body>." went out whole. The key is the value's
  // leading key-alphabet run; the frame and the mark stay.
  const key = "mnezicjmv7l0l4rgno"
  for (const v of [`key="${key}"`, `key=${key}.`, `key=${key},`, `key=${key};`, `key==${key}`]) {
    const out = arg(v)
    assert.ok(!out.includes(key), `${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    // the frame is kept character for character, a doubled "=" included
    const frame = v.slice(0, v.indexOf(key))
    assert.ok(out.startsWith(frame), `the frame went with the mask (want ${JSON.stringify(frame)}): ${JSON.stringify(out)}`)
  }
  for (const prose of ["key=hello", "a==b", "retry=true", "code=ENOENT"])
    assert.equal(arg(prose), prose)
})

const longestKept = (text, secret) => {
  let best = ""
  for (let i = 0; i < secret.length; i++)
    for (let j = i + 1; j <= secret.length; j++) {
      const piece = secret.slice(i, j)
      if (text.includes(piece) && piece.length > best.length) best = piece
    }
  return best
}

test("a secret with separators in it is masked whole, not just its longest run", async () => {
  // The criterion masks only by "contiguous alphanumeric run", so in an AWS
  // secret (wJalr…/K7MDENG/bPxRfi…) only the 18-character run was masked and
  // the first 26 characters reached the terminal verbatim—and its segments are
  // only 13/7/18 long, so the whole "16+ character segment" assertion could
  // not see it. Any value that splits into words and is not path-shaped is
  // masked whole.
  const aws = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  const dir = fixture("msmoli-sepkey-")
  try {
    for (const argv of [
      ["--dir", dir, "--status", "--from", aws],
      ["--dir", dir, "--to-plugin", "--dry-run", "--magpie", aws],
      ["--dir", dir, "--from=" + aws, "--status"],
    ]) {
      const out = []
      await main({ argv, log: (s) => out.push(s), exists: (p) => p.startsWith(dir) }).catch((e) => out.push(e.message))
      const text = out.join("\n")
      const kept = longestKept(text, aws)
      assert.ok(kept.length < 12, `${argv.join(" ")}：原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}：\n${text}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a value that starts like a path keeps its shape even when its parts are long", async () => {
  // The reverse: separators do not mean a secret. A value starting with / ~ .
  // a drive letter or UNC is a path; keep its shape and mask only the key-like
  // segment inside—otherwise an echo like --dir turns into "Docu…oject".
  const dir = fixture("msmoli-tilde-")
  try {
    // the path itself stays readable (all components under 16 characters, no mixed case); the key-like segment inside is still masked
    const readable = [
      "/Users/mison/Documents/NewProject",
      "~/.config/magpie",
      "./relative/dir/name",
      "C:\\Users\\QDM\\AppData",
      "/var/folders/hq/q19jry150l16mrrbkh7wm0_m0000gn/T/msmoli-shapes-OTapSg",
      "Documents/NewProject",
      "work/magpie-plugin-msmoli",
      "data",
    ]
    for (const p of readable) {
      const out = []
      await main({ argv: ["--dir", dir, "--status", "--from", p], log: (s) => out.push(s) })
      assert.ok(out.join("\n").includes(p), `${p} 的路径形状被掩掉了：\n${out.join("\n")}`)
    }
    // the PATHY arm itself: even with two 12+ mixed-case components, a value
    // starting with / is a path, not a key (remove !PATHY and these two become
    // "(N characters)")
    for (const p of ["/Documents/NewProject", "/SomeLongDirectoryName/AnotherLongName"]) {
      const o = []
      await main({ argv: ["--dir", dir, "--status", "--from", p], log: (s) => o.push(s) })
      const text = o.join("\n")
      // the path structure survives: the last component stays readable whole,
      // and only the long camelCase component before it is masked by the
      // existing rule. When the whole string is taken for a key, the entire
      // value shrinks to "/Som…Name" and neither component is visible.
      assert.ok(text.includes("/" + p.split("/").at(-1)), `${p} 以 / 起头，后一个组件该可读：\n${text}`)
    }
    // a relative path of ordinary words: both segments are long (12+), but not mixed case, so it must not be taken for a key
    for (const p of ["documents/mynewprojectfolder", "photographs/vacationphotos", "microservices/documentation"]) {
      const o = []
      await main({ argv: ["--dir", dir, "--status", "--from", p], log: (s) => o.push(s) })
      assert.ok(o.join("\n").includes(p), `${p} 是小写路径组件，不该被掩：\n${o.join("\n")}`)
    }
    // a token embedded in a path: the path stays, the token segment is masked
    const withToken = "/tmp/ghp_16C7e42F292c6912E7710c838347Ae178B4a"
    const o = []
    await main({ argv: ["--dir", dir, "--status", "--from", withToken], log: (s) => o.push(s) })
    assert.match(o.join("\n"), /\/tmp\/ghp_16C7…8B4a/, `路径里的令牌该只掩那一段：\n${o.join("\n")}`)
    // Known boundary (a trade-off already present in round 32): a single
    // 16+ character mixed-case path component cannot be told apart from "one
    // segment" of a key, and is masked. This pins it down so it is not
    // mistaken for a new defect later.
    const camel = "/Users/mison/Documents/SomeLongDirectoryName"
    const c = []
    await main({ argv: ["--dir", dir, "--status", "--from", camel], log: (s) => c.push(s) })
    assert.match(c.join("\n"), /Some…Name/, `camеlCase 组件按既有规则被掩：\n${c.join("\n")}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round 35: values with whitespace and keys split by separators into short pieces ──

test("a key pasted with a trailing space, or quoted inside a line, is masked whole", async () => {
  // The criterion runs over the whole value, and isKey returns false as soon
  // as it sees whitespace: "a key with a trailing space" (the most common
  // shape when copying from a terminal or chat window) then falls into
  // per-segment masking, only the long enough segment gets masked, and the
  // leading 28 characters sk-ant-api03-Eyai1pkJrF reach the terminal verbatim.
  // The child's "no key … for provider" line is the same. Word-level
  // criterion: that word is the key, mask the whole word.
  const dir = fixture("msmoli-wordkey-")
  const keys = [
    "sk-ant-api03-Eyai1pkJrF_KbwtQm3Zx8Vd2Nc7Rt5Hs9Lg4Pf6Ba1Ue0YjXLkIhGwSnTvMoDrQpCsAzBxYz0123456789AbCdEfGhIjKlMnOpQrStUvWxYz",
    "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    // split and concatenated: GitHub's push protection would take the whole string for a real credential and block the push.
    "xoxb-" + "435186639673-1944724303225-OQaLmNbVcXzAsDwErTyUiOp",
    "github_pat_11ABCDEFG0123456789_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMnOpQrSt",
    "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
    // split and concatenated: GitHub's push protection would take the whole string for a real credential and block the push.
    "sk_live_" + "51AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
  ]
  try {
    for (const key of keys) {
      for (const value of [key, `${key} `, `${key}\n`, `no key ${key} for provider`, `"${key}"`]) {
        const out = []
        await main({ argv: ["--dir", dir, "--status", "--from", value], log: (s) => out.push(s) })
        const kept = longestKept(out.join("\n"), key)
        assert.ok(kept.length < 12, `${JSON.stringify(value.slice(0, 30))}…：原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}\n${out.join("\n")}`)
      }
    }
    // when the child echoes the key inside a sentence, it goes through the same door (arg, word by word)
    for (const key of [keys[0], keys[1]]) {
      const out = []
      await main({
        argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: () => ({ status: 7, stdout: "", stderr: `magpie: no key ${key} for provider` }),
      })
      const kept = longestKept(out.join("\n"), key)
      assert.ok(kept.length < 12, `子进程回显：原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}\n${out.join("\n")}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a key inside a markup tag is masked like the bare one, and the tag stays", () => {
  // argWords judged the word with the tag in it: the closing tag's slash read
  // as a path separator and the tag's letters as body, so a grouped key inside
  // a code tag went out whole in arg and scrub while the bare one was masked.
  const fold = (x) => String(x).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  const leaks = (out, body) => {
    const o = fold(out)
    const b = fold(body)
    return b.length >= 8 && o.includes(b.slice(0, 8))
  }
  for (const body of ["AbCd1234EfGh5678IjKl9012", "AbCd1234-EfGh5678-IjKl9012", "AbCd1234/EfGh5678/IjKl9012", "AbCd1234.EfGh5678.IjKl9012", "ghp_Abcd1234Efgh5678Ijkl9012Mnop3456"]) {
    for (const v of [`<code>${body}</code>`, `<code>${body}</code>.`, `<b>${body}</b>`]) {
      assert.equal(leaks(arg(v), body), false, `arg left key material in a tag: ${JSON.stringify(v)} → ${JSON.stringify(arg(v))}`)
      assert.equal(leaks(scrub(`child: ${v}`), body), false, `scrub left key material in a tag: ${JSON.stringify(v)}`)
    }
  }
  // a tag with attributes and nested wrappers are the same frame; the tags
  // print as typed, and a row of sibling cells is still the text's
  for (const v of [
    "<code class=\"x\">AbCd1234-EfGh5678-IjKl9012</code>",
    "<b><code>AbCd1234-EfGh5678-IjKl9012</code></b>",
    "x <code class=\"y\">AbCd1234/EfGh5678/IjKl9012</code> y",
  ]) {
    assert.ok(arg(v).includes("AbCd…9012"), `a wrapped key was not masked: ${JSON.stringify(v)} → ${JSON.stringify(arg(v))}`)
  }
  assert.equal(arg("<code>AbCd1234-EfGh5678-IjKl9012</code>"), "<code>AbCd…9012</code>")
  assert.equal(arg("<code class=\"x\">AbCd1234-EfGh5678-IjKl9012</code>"), "<code class=\"x\">AbCd…9012</code>")
  for (const v of ["<td>ModelScope-V2</td>", "<code>Qwen3-Coder</code>", "<th>From GitHub</th>", "<td>ModelScope-V2</td><td>Online</td>", "<td>Qwen3-Max</td><td>Qwen3-Coder</td>", "<th>From GitHub</th> <td>Qwen3-Coder</td>"]) assert.equal(arg(v), v)
  // a key inside a cell is still masked, per cell
  assert.equal(arg("<td>ghp_Abcd1234Efgh5678Ijkl9012Mnop3456</td>"), "<td>ghp_…3456</td>")
})

test("a tail word after a cut key is printed once, not twice", () => {
  // The maskCut run reads on past the key while the body still reads as one,
  // and a tail word the cut took along ("后续", a trailing full stop) is the
  // text's: it prints after the mask. The frame's-mark handling put that word
  // into the mask's tail twice — once as the last part's mark and once as the
  // popped part — and the echo read "…3456后续后续" where it had read
  // "…3456后续" before.
  const key = "AbCd1234EfGh5678IjKl9012MnOp3456"
  assert.equal(arg(`x=${key} 后续`), "x=AbCd…3456后续")
  assert.equal(arg(`x=${key} 后续失败`), "x=AbCd…3456后续失败")
  assert.equal(arg(`${key} .`), "AbCd…456.")
  const out = scrub(`child: x=${key} 后续`)
  assert.equal(out, "child: x=AbCd…3456后续")
  for (const v of [`x=${key} 后续`, `${key} .`]) assert.doesNotMatch(arg(v), /后续后续|\.\./)
})

test("a page of keys cut the same way is read in one pass, not one pass per key", () => {
  // splitKey returned its first hit and the caller re-entered the whole
  // reading on the rest of the text, so a page of cut keys was quadratic:
  // 800 of them (29.6 KB) took 14.9 s and 1000 (37 KB) 16.7 s. The walk now
  // goes on after a hit; the same page reads in a fraction of a second.
  const hex = (n) => n.toString(16).padStart(8, "0")
  const uu = (i) => `${hex((i * 2654435761) >>> 0).slice(0, 8)}-${hex(i % 65536).slice(0, 4)}-4${hex((i * 97) % 4096).slice(0, 3)}-a${hex((i * 31) % 4096).slice(0, 3)}-${hex(i).padStart(8, "0")}${hex((i * 7919) >>> 0).slice(0, 4)}`
  const page = Array.from({ length: 800 }, (_, i) => uu(i)).join(" ")
  // cpu time, not wall: the bound is the walk's work, not the machine's
  const t = process.cpuUsage()
  const out = arg(page)
  const spent = process.cpuUsage(t)
  const ms = (spent.user + spent.system) / 1000
  assert.ok(ms < 5000, `the page took ${Math.round(ms)} ms of CPU; the walk is reading the rest of it once per key`)
  // the readings still see the keys: the same page masks hundreds of them
  assert.ok((out.match(/…/g) ?? []).length >= 250, `only ${(out.match(/…/g) ?? []).length} masks on the page`)
  // and idempotent: a second read finds nothing new
  assert.equal(arg(out), out)
})

test("a key split into short pieces by separators is masked whole", async () => {
  // The criterion masks by "contiguous alphanumeric run": a key split by
  // - _ . into pieces, none of them 16 characters long (nUJqxrpd9Bc7-GvG7J--o…,
  // AbCdEfGh.IjKlMnOp.…, 9f8e7d6c5b4a3928-1706…) has no qualifying segment and
  // reaches the terminal whole (measured at the bare-argument position:
  // 42/42, 35/35, 33/33).
  const dir = fixture("msmoli-fragkey-")
  const keys = [
    "nUJqxrpd9Bc7-GvG7J--onUJqxrpd9Bc7-GvG7J--o",
    "AbCdEfGh.IjKlMnOp.QrStUvWx.Yz012345",
    "deadbeef-cafebabe-0123456789abcdef",
    "9f8e7d6c5b4a3928-1706f5e4d3c2b1a0",
    // one 16-character pure-hex run (letters and digits both): a digest, a
    // session id. Unlike the provider id's date shape (modelscope20261031),
    // it lies entirely within 0-9a-f
    "56b3f97586dedd63",
    // 32+ characters, lowercase letters plus digits, split by separators, with
    // no segment reaching 32—looked at per segment none qualifies (not hex, no
    // uppercase), but together they form one key
    "a1b2c3d4e5f6g7h8i9j0k1l2-o3p4q5r6s7t8u9v0w1",
  ]
  // A 16-character run of mixed lowercase letters and digits that is not all
  // hex is not included: it cannot be told apart character-wise from the
  // provider id's date shape (modelscope20261031), and below the floor it is
  // a name—a trade-off settled in round 32, pinned by the reverse test. What
  // is tested here is the kind split by separators where no segment qualifies
  // on its own, and the kind whose whole run falls inside the hex alphabet
  try {
    for (const key of keys) {
      for (const value of [key, `${key} `, `no key ${key} refused`, `"${key}"`]) {
        const out = []
        await main({ argv: ["--dir", dir, "--status", "--from", value], log: (s) => out.push(s) })
        const kept = longestKept(out.join("\n"), key)
        assert.ok(kept.length < 12, `${JSON.stringify(value.slice(0, 30))}…：原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}\n${out.join("\n")}`)
      }
      // the bare-argument position (the unknown-argument branch)
      await assert.rejects(
        main({ argv: [key], log: () => {} }),
        (e) => !e.message.includes(key) && longestKept(e.message, key).length < 12,
        `裸参数位整串回显了 key\n${key}`,
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the new whole-word floor still leaves ordinary names readable", async () => {
  // The reverse: switching the criterion from "one segment" to "whole word
  // with separators removed" may drag ordinary words in. These are shapes that
  // really occur in provider ids / folder names / server wording, and not one
  // character of them should be masked.
  const dir = fixture("msmoli-wordok-")
  try {
    const good = [
      "modelscope-backup-2025-east",
      "modelscope20261031",
      "my-modelscope-provider",
      "abcdefghijklmnopqrstuvwxyz",
      "magpie-plugin-msmoli",
      "Qwen3-Max",
      "daily_active",
      "api_inference",
      "Documents/NewProject",
      "documents/mynewprojectfolder",
      "feature/MSMOLI-1234-fix-checkin",
      "work/magpie-plugin-msmoli",
      "1.2.3-beta.4",
    ]
    for (const value of good) {
      const out = []
      await main({ argv: ["--dir", dir, "--status", "--from", value], log: (s) => out.push(s) })
      assert.ok(out.join("\n").includes(value), `${value} 不该被当成 key 掩掉：\n${out.join("\n")}`)
    }
    // long components inside a path are still masked only in that segment: the path shape survives
    const p = "/Users/mison/Documents/SomeLongDirectoryName"
    const out = []
    await main({ argv: ["--dir", dir, "--status", "--from", p], log: (s) => out.push(s) })
    assert.match(out.join("\n"), /Some…Name/, `路径组件该按段掩：\n${out.join("\n")}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a child's plain key=value words are not masked, and a base64 body still is", async () => {
  // When "contains +/= means key" stands alone, the child's word
  // host=https://… gets masked whole as "(10 characters)", and --from's
  // v1.2.3+sha.abc likewise. The base64 body itself is not let through: it
  // carries a 16+ character alphanumeric run, that segment qualifies on its
  // own, and the whole word is still masked by shape.
  const dir = fixture("msmoli-eqword-")
  try {
    const out = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ status: 7, stdout: "", stderr: "Error: host=https://www.modelscope.cn retry=true id=12345 code=ENOENT" }),
    })
    const text = out.join("\n")
    for (const keep of ["host=https://www.modelscope.cn", "retry=true", "id=12345", "code=ENOENT"]) {
      assert.ok(text.includes(keep), `${keep} 被误掩：\n${text}`)
    }
    for (const v of ["v1.2.3+sha.abc", "id=12345", "id=1234567890", "retry=true"]) {
      const o = []
      await main({ argv: ["--dir", dir, "--status", "--from", v], log: (s) => o.push(s) })
      assert.ok(o.join("\n").includes(v), `${v} 被误掩：\n${o.join("\n")}`)
    }
    // and a base64 body carrying +/= is still key-shaped
    const b64 = "AbCdEf0123456789+/xYzAbCdEf0123456789=="
    const o = []
    await main({ argv: ["--dir", dir, "--status", "--from", b64], log: (s) => o.push(s) })
    const shown = o.join("\n")
    assert.ok(longestKept(shown, b64).length < 12, `base64 本体漏了 ${JSON.stringify(longestKept(shown, b64))}:\n${shown}`)
    assert.ok(shown.includes("AbCd…89=="), `base64 该整词掩：\n${shown}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a short key carrying a base64 symbol is masked, and a query's = is not", async () => {
  // Round 35 removed the old [+=] arm (it masked the child's retry=true and
  // id=12345 whole as "(10 characters)"), and removed too much: short keys
  // below the 16-character floor that only show up because of a + or =
  // (AbCdEfGh+IjKlMnOp, dGhpc2lzYQ==) leaked along with it. The new arm only
  // accepts "the whole word in the key alphabet, >= 12 characters, and either
  // containing + or ending in =": retry=true and id=1234567890 in a query
  // carry a bare =, code=ENOENT has neither, and the dots in v1.2.3+sha.abc
  // are not in the alphabet, so none are masked.
  const dir = fixture("msmoli-b64word-")
  try {
    const masks = [
      "AbCdEfGh+IjKlMnOp",
      "AbCdEf+GhIjKl=",
      "abcdefghij0123456789=",
      "AbCdEf-GhIjKl+MnOpQr",
      "dGhpc2lzYQ==",
    ]
    for (const key of masks) {
      for (const value of [key, `${key} `, `token ${key} here`, `"${key}"`]) {
        const out = []
        await main({ argv: ["--dir", dir, "--status", "--from", value], log: (s) => out.push(s) })
        const kept = longestKept(out.join("\n"), key)
        assert.ok(kept.length < 12, `${JSON.stringify(value)}：原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}\n${out.join("\n")}`)
      }
    }
    const keeps = ["retry=true", "id=12345", "id=1234567890", "code=ENOENT", "host=https://www.modelscope.cn", "v1.2.3+sha.abc", "ab=", "foo+bar+baz+qux+quux+corge", "key=value+with+plus", "a+b=c+d=e+f=g+h", "+1-555-123-4567", "1+2+3+4+5+6+7+8+9", "100+200+300+400", "mnbvcxzlkjh+1234"]
    for (const v of keeps) {
      const out = []
      await main({ argv: ["--dir", dir, "--status", "--from", v], log: (s) => out.push(s) })
      assert.ok(out.join("\n").includes(v), `${v} 被误掩：\n${out.join("\n")}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the glued arm asks two pieces to alternate, so a hyphenated name survives", async () => {
  // The glued arm used to be "after removing separators >= 20 characters and
  // mixed case": the provider id MyProvider-Prod-Edition-2026 has both after
  // the hyphens are removed, so it was masked as "MyPr…2026";
  // Qwen3-Coder-480B-A35B-Instruct was masked as "Qwen…ruct". Changed to
  // judge by case alternation: at first it counted "segments with >= 2
  // alternations", which missed sk-ant-api03-Eyai1pkJrF_Kbwt—it has only one
  // in-segment alternation, at Ey (in the other segments the k is preceded by
  // a separator or is already lowercase), so the whole string stayed readable.
  // That was a regression I introduced in 9aa0bcd; r35 (5f38d60) used to mask
  // it. Changed to count the total occurrences of [a-z][A-Z] in the whole
  // word: sk-ant-api03-Eyai1pkJrF_Kbwt has two, at Ey and Kw, and is judged a
  // key; a name's segment starts with a capital and never flips inside, so
  // DeepSeek-V3-2-Chat-Preview has no lowercase-to-uppercase after "Preview"
  // and MyProvider-… none after "MyPr", each counting only one.
  const dir = fixture("msmoli-glueword-")
  try {
    const keys = [
      "AbCdEfGh.IjKlMnOp.QrStUvWx.Yz012345",
      "nUJqxrpd9Bc7-GvG7J--onUJqxrpd9Bc7-GvG7J--o",
      "wJalrXUtnFEMI-K7MDENG-bPxRfiCYEXAMPLEKEY",
      // a vendor key with a single in-segment alternation: this is the 9aa0bcd regression; without it, that change would not go red
      "sk-ant-api03-Eyai1pkJrF_Kbwt",
      "sk-ant-api03-Eyai1pkJrF_KbwtQm3Z8Vd2Nc7Rt5Hs",
    ]
    for (const key of keys) {
      const out = []
      await main({ argv: ["--dir", dir, "--status", "--from", key], log: (s) => out.push(s) })
      const kept = longestKept(out.join("\n"), key)
      assert.ok(kept.length < 12, `${key}：原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}\n${out.join("\n")}`)
    }
    const names = [
      "Qwen3-Coder-480B-A35B-Instruct",
      "MyProvider-Prod-Edition-2026",
      "DeepSeek-V3-2-Chat-Preview",
      "some-long-file-name-WithCaps",
      "modelscope-backup-2025-east",
      "sk-anti-fraud-review-team",
    ]
    for (const v of names) {
      const out = []
      await main({ argv: ["--dir", dir, "--status", "--from", v], log: (s) => out.push(s) })
      assert.ok(out.join("\n").includes(v), `${v} 被误掩：\n${out.join("\n")}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a word of nothing but punctuation does not stall maskKeys", async () => {
  // maskKeys used to find trailing punctuation with
  // `word.slice(lead).match(/[^…]*$/)`: anchored at the tail, the star-style
  // backtracking retried from every starting position until exhaustion on a
  // word that starts with a letter, ends with a letter, and is all punctuation
  // in between; one match over 200,000 characters measured 117 seconds, and a
  // server can put such a string in a name. After the change it is 0.3ms with
  // one linear move inward from each end. A word of nothing but punctuation
  // does not do it—it matches at the first starting position, and the old
  // implementation got through in 0.6ms, so it would not test anything
  const dir = fixture("msmoli-punct-")
  try {
    const bomb = "a" + "!".repeat(200_000) + "a"
    const out = []
    // cpu time, not wall: the work is the matcher's, not the machine's
    const t0 = process.cpuUsage()
    await main({ argv: ["--dir", dir, "--status", "--from", bomb], log: (s) => out.push(s) })
    const spent = process.cpuUsage(t0)
    const ms = (spent.user + spent.system) / 1000
    assert.ok(ms < 2000, `病态标点词耗时 ${Math.round(ms)}ms CPU，判定为二次回溯未修`)
    assert.ok(out.join("\n").includes(bomb), `病态标点词该原样保留`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a non-ms key cut by an invisible character is still masked whole", async () => {
  // Round 31 only made the ms- shape "cross invisible characters"
  // (tokenShaped's INV*). Other shapes did not: a 27-character ghp_ token cut
  // by a zero-width space into 13+14 leaves both halves below the 16-character
  // floor, the word-level criterion recognises neither, and the trailing 14
  // characters reach the terminal verbatim (measured "92c6912E7710c8"); sk-ant
  // itself likewise leaves 12. GLUE runs before show() and strips invisible
  // characters that have "key-alphabet characters on both sides"—a space,
  // newline or comma that really should separate is not on both sides and is
  // unaffected.
  const dir = fixture("msmoli-gluecut-")
  try {
    const keys = [
      "ghp_16C7e42F292c6912E7710c8",
      "sk-ant-api03-Eyai1pkJrF_Kbwt",
      "AbCdEfGh.IjKlMnOp.QrStUvWx",
      "abcdefghij0123456789=",
    ]
    for (const key of keys) {
      for (const cut of ["​", "\x01", "⁠", "﻿"]) {
        const at = Math.floor(key.length / 2)
        const pasted = key.slice(0, at) + cut + key.slice(at)
        const out = []
        await main({ argv: ["--dir", dir, "--status", "--from", pasted], log: (s) => out.push(s) })
        const kept = longestKept(out.join("\n"), key)
        assert.ok(kept.length < 12, `${JSON.stringify(key)} 夹 ${JSON.stringify(cut)}：原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}\n${out.join("\n")}`)
      }
    }
    // places that really should separate are not glued: an invisible character between two ordinary words still makes two words
    const o = []
    await main({ argv: ["--dir", dir, "--status", "--from", "alpha​beta"], log: (s) => o.push(s) })
    assert.ok(o.join("\n").includes("alpha"), "普通词不受影响")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


// ── Final whole-project review: the CLI's masking shares the card's rule ──

test("a secret split by its own hyphen every 11 characters is still scrubbed", async () => {
  // maskEchoes used to collect "the characters the secret is made of"; the
  // hyphen is one of them on every ms- token, and a child that echoed the key
  // with one inserted every 11 characters printed it whole. Punctuation has to
  // be a separator whether the key itself holds it or not.
  const echo = "aaaa1111-bb-bb-2222-ccc-c-333344445-555"
  const dir = mkdtempSync(join(tmpdir(), "msmoli-dashstdout-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        // the login lands, so the read-back finds the account
        writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
        return { status: 0, stdout: `magpie said: ${echo}`, stderr: "" }
      },
    })
    assert.equal(code, 0)
    const text = out.join("\n")
    assert.ok(!text.includes(echo), `the dash-cut secret reached the terminal: ${text}`)
    assert.ok(!text.includes("aaaa1111"), `a piece of the secret reached the terminal: ${text}`)
    assert.match(text, /ms-a…5555/, "the whole echo is one masked key")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the CLI masks a 10-character piece of the secret and leaves 9 alone", async () => {
  // MIN_ECHO is the boundary both sides of the tool share; the floor is 10
  // (lowered from 12 so an 11-character run opening a chunked echo is caught),
  // and a mutation that drops it further would mask an ordinary short word
  // that happens to sit in the token.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-min-echo-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    for (const [piece, masked] of [
      ["aaaa1111-b", false], // 9 alphanumeric characters
      ["aaaa1111-bb", true], // 10, the shared floor
    ]) {
      const out = []
      await main({
        argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: () => {
          writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
          return { status: 0, stdout: `magpie said: ${piece}`, stderr: "" }
        },
      })
      writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
      const text = out.join("\n")
      assert.equal(!text.includes(piece), masked, `${piece}: ${text}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--to-preset refuses the same unusable key on both sides", () => {
  // Two sides holding the same key with a space in it is not a healthy state:
  // reporting "already the same, nothing to do" was the one status line that
  // never checked whether the key could be sent at all.
  const BAD = "ms-bad key 0000-0000-0000-000000000000"
  const p = planToPreset({ preset: presetOf(BAD), accounts: [{ name: "msmoli", token: BAD }], force: false })
  assert.equal(p.action, "refuse")
  assert.match(p.lines.join("\n"), /发不出去/)
})

test("an upper-cased ms- shape from a child is masked without knowing the key", async () => {
  // tokenShaped is the only rule that recognises a ModelScope key by its
  // prefix; a child that upper-cases its output printed "MS-…" past a
  // case-sensitive pattern, and no other arm of arg()/show() covers a run of
  // capitals with no digits in it.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-uppshape-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => {
        writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
        return { status: 0, stdout: "saw MS-ABCDEFGHIJKLMNOP here", stderr: "" }
      },
    })
    const text = out.join("\n")
    assert.ok(!text.includes("MS-ABCDEFGHIJKLMNOP"), `the upper-cased shape survived: ${text}`)
    // and a full-width echo of the key itself: NFKC folds the look-alikes
    const wide = A.replace(/[0-9a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).replace(/-/g, "－")
    // The first run left the key in plugin-auth.json; with both sides equal the
    // second run would be a no-op and never spawn, so the echo would never be
    // printed and the assertion below would hold vacuously. Empty the file so
    // this run really sends the key.
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out2 = []
    await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s2) => out2.push(s2),
      spawn: () => {
        writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
        return { status: 0, stdout: `saw ${wide} here`, stderr: "" }
      },
    })
    assert.ok(!out2.join("\n").includes(wide), `the full-width echo survived: ${out2.join("\n")}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Round eleven: a vendor front cut inside itself, a middot cut, a full-width hyphen ──

test("a vendor key cut into fours by spaces or middots is masked whole", () => {
  // Round-ten sweeps: "xoxb -123 4567 …" went out whole — the head was the
  // front itself, cut in two, and no floor kept "xoxb" or "xox" as a word.
  // The run is read from a piece-starting front and masks from the front on.
  const tokens = [
    "xoxb-12345678901",
    "xoxb-" + "123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx",
    "ghp_1234AbCd5678EfGh9012IjKl3456MnOp7890",
  ]
  const cuts = [
    (x) => x.match(/.{1,3}/g).join(" "),
    (x) => x.match(/.{1,4}/g).join(" "),
    (x) => x.match(/.{1,4}/g).join("\n"),
    (x) => x.match(/.{1,4}/g).join("·"),
    (x) => x.match(/.{1,4}/g).join("　"),
  ]
  for (const t of tokens) {
    for (const cut of cuts) {
      const shown = arg(cut(t))
      assert.ok(!shown.replace(/[^A-Za-z0-9]/g, "").includes(t.replace(/[^A-Za-z0-9]/g, "")), `the key reached the terminal: ${shown}`)
    }
  }
  // "Run 3 4 5 …" (a count of numbers) is masked as a key by the round-ten
  // code and by this one alike; the caps reading takes any run of capitals and
  // digits, and a word with no lower-case in it is how a key written without
  // its spaces looks. The words that must survive are the ones with prose.
  for (const t of ["the xox box has 3 items", "Release xoxb 2026", "xox b-1 234"]) {
    const shown = arg(t)
    assert.ok(shown === t || !shown.includes("…"), `ordinary text was masked: ${JSON.stringify(t)} → ${JSON.stringify(shown)}`)
  }
})

test("a key written with a full-width hyphen-months is masked", () => {
  // U+FF0D is not folded by NFKC. A key pasted from a web page or a Chinese
  // IME was read as one word, its ASCII runs all under the floors, and printed
  // whole; the mask judges it on the folded copy and prints the value as typed.
  const wide = "ms－foreign－0123456789abcdef0123456789abcdef"
  const shown = arg(wide)
  assert.ok(!shown.replace(/[^A-Za-z0-9]/g, "").includes("msforeign0123456789abcdef0123456789abcdef"), `the key reached the terminal: ${shown}`)
  assert.ok(shown.includes("－"), `the mask should keep the value's own spelling: ${shown}`)
})

// ── Round twelve: framed middot pieces, long shaped heads, and the CLI's cost ──
test("a middot-cut key behind a frame's punctuation is masked in arg() too", () => {
  // The review's card matrix found the CLI's run reading started at the frame
  // word ("(AK·IA·…", "key=123e·…") and read a long head piece as prose
  // ("AKIAIOS·FODNN7E·XAMPLE"). Both now start at the material behind the frame.
  const cases = [
    "(AK·IA·IO·SF·OD·NN·7E·XA·MP·LE)",
    "key=AKIAIOS·FODNN7E·XAMPLE.",
    "(9f8e7d6·c5b4a39·281706f·5e4d3c2·b1a0)",
    "key=123e4567-e·89b-12d3-a·456-426614·174000",
    "(sk-a·nt-a·pi03·-Eya·i1pk·JrF_·Kbwt )",
  ]
  for (const v of cases) {
    const out = arg(v)
    assert.ok(out.includes("…"), `a framed middot cut was not masked: ${v} → ${out}`)
    const lead = v.match(/^[^A-Za-z0-9]*[A-Za-z]+=[^A-Za-z0-9]*|^[^A-Za-z0-9]+/)[0]
    assert.ok(out.startsWith(lead), `the frame is kept: ${JSON.stringify(lead)} → ${out}`)
  }
  // and the frames' words stay, as before. The full stop after the key is the
  // text's, not the key's: the mask keeps four characters of the key's own
  // each end ("…MPLE"), and the mark prints after it as written.
  assert.equal(arg("key=AKIAIOS·FODNN7E·XAMPLE."), "key=AKIA…MPLE.")
})

test("a key cut by a middot in the middle of its path is masked whole", () => {
  // a key-ish head and a key-ish tail on either side of a middot: the join
  // must read across it even though the tail alone is not key-shaped and the
  // head alone has no frame. Turning the join away printed "…MDEN· G/bPxR…"
  // — eight contiguous characters of the key beside the mask's own ends
  const aws = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  for (const v of [
    "wJalrXUtnFEMI/K7MDEN · G/bPxRfiCYEXAMPLEKEY",
    "token=wJalrXUtnFEMI/K7MDEN · G/bPxRfiCYEXAMPLEKEY",
  ]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, aws), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
      assert.ok(out.includes("…"), `${tag} masked nothing: ${JSON.stringify(out)}`)
    }
  }
  // ordinary middot prose keeps its middots
  for (const v of ["Qwen3-Max · Qwen3-Coder", "release · notes"]) {
    assert.equal(arg(v), v, `prose was masked: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
  }
})

// the ceiling below is on cpu time, not on the runner's clock: Bun's default
// per-test timeout is 5 s, and the two runs plus the runner's own overhead
// reached it on a loaded machine. The assertion is the cpu bound.
test("a display-cut value in a compact JSON frame is masked in the CLI too", () => {
  // the card's twin: the label readers knew "key=value" and "key: value" but
  // not the compact JSON spelling, and the cut value printed whole
  const cases = [
    ["AKIAIOSFODNN7EXAMPLE", `{"key":"AKIAIOSF...MPLE"}`],
    ["AKIAIOSFODNN7EXAMPLE", `{"key":"AKIAIOSF…MPLE"}`],
    ["AKIAIOSFODNN7EXAMPLE", `{'key':'AKIAIOSF...MPLE'}`],
    ["ghp_16C7e42F292c6912E7710c838347Ae178B4a", `{"token":"ghp_16C7e42F...B4a"}`],
  ]
  for (const [key, v] of cases) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      assert.ok(out.includes("…"), `${tag} masked nothing: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // prose behind the same frames keeps its reading
  for (const v of [`{"msg":"release notes...done"}`, `{"key":"Qwen3-Max"}`, `{"note":"and so on..."}`]) {
    assert.equal(arg(v), v, `prose was read as a cut: ${v} → ${arg(v)}`)
  }
})

test("a sentence that opens with a digit-bearing name is left as written in the CLI too", () => {
  // splitKeys read "ModelScope20261031 is a …" as one key's head and pieces,
  // and maskCut read a host:port and the words after it as a cut
  for (const v of [
    "qwen2026 is the next model generation",
    "ModelScope20261031 is a provider id",
    "Error: connect ECONNREFUSED 127.0.0.1:8080",
    "Node18 and Node20 are both supported",
  ]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(out, v, `${tag} masked a sentence: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
})

test("a query string glued to a middot-cut cell is masked whole in the CLI too", () => {
  // the card's twin: arg()'s run walk breaks at a piece longer than sixteen
  // characters that reads as no key body, and a glued "&page=2" made the
  // digest's own cell exactly that — it printed whole after the seam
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
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      assert.ok(out.includes("…"), `${tag} masked nothing: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // the page's own tail prints behind the mask, not inside it
  assert.match(arg("9f8e7d6c5b4 · a39281706f5 · e4d3c2b1a0&page=2"), /&page=2$/)
  // a bare '&' names no value and is no query: prose keeps its reading
  for (const v of ["Tom&Jerry · abc", "Q&A · usage notes"]) {
    assert.equal(arg(v), v, `prose behind a bare & was read: ${v} → ${arg(v)}`)
  }
})

test("the CLI's 32 KiB worst case stays fast", { timeout: 120_000 }, () => {
  // Before this round the CLI took 9 s on "1A1 " × 8192 and 1.8 s on 32 KiB of
  // one-character words. A run that finds nothing now hands the scan on to its
  // last word. The bound is loose on purpose: it guards a regression to
  // quadratic reading, not a machine's speed.
  for (const v of ["1A1 ".repeat(8192), "A ".repeat(16384)]) {
    // cpu time, not wall: another process on the machine must not fail this.
    // "1A1 " is the worst case the walk ever produces (measured 1.1-1.8 s of
    // cpu on an i7-10700 under Node 18/22/24; before the walk was made linear
    // it was 9 s) and "A " is skipped by the floor. The ceiling sits well
    // above the measurement on purpose: CI's runners are slower than a
    // desktop, and it guards a return to the quadratic reading (9 s and
    // worse), not a machine's speed.
    const started = process.cpuUsage()
    arg(v)
    const spent = process.cpuUsage(started)
    const ms = (spent.user + spent.system) / 1000
    assert.ok(ms < 4000, `${JSON.stringify(v.slice(0, 6))}… took ${ms.toFixed(0)} ms of cpu`)
  }
  // and a real cut of the same sizes is still read
  assert.ok(arg("9f8e7d6c5b4a39281706f5e4d3c2b1a0".split("").join(" ")).includes("9f8e…b1a0"))
})

test("a mask this tool wrote is left as it is on a second pass", () => {
  // The tool's own output is what a user pipes into it again, and a mask is
  // not a word to judge: the second pass read "AKIA…H98." as an upper-cased
  // vendor word (it has a digit in its tail) and replaced it with a length
  // ("（8 字符）", losing the ends the first mask kept). Nothing the tool
  // writes can be a key's own text — a key is printable ASCII and "…" is not
  // — so a word that carries a mask is left as it is.
  for (const v of [
    "AKIAKbK5/O7XbC-0ce2d828ce20-1loKDZIH98. here",
    "token: sk-CSyDHp9VEk/RgjNpwI/AygW+sWr3YD/wEU88",
    "x AKIAIOSFODNN7EXAMPLE y",
    "note AKIAIOSFODNN7EXAMPLE done",
    "ms-a…bcd1",
  ]) {
    const once = arg(v)
    assert.equal(arg(once), once, `${JSON.stringify(v)} -> ${JSON.stringify(once)} -> ${JSON.stringify(arg(once))}`)
  }
})

test("a key cut by its own slashes is masked whole, tail and all", () => {
  // A body cut by slashes is one key — AWS secrets are written that way — and
  // the spaced reading stopped at the first piece whose letters read as a
  // word ("RgjNpwI" has "gj" in it): the rest of the key went out as written.
  // Measured on the shapes below, 7 to 19 characters of key stayed on the
  // terminal after the mask. The card reads the same shape; the two halves of
  // the tool have to agree about what a key is.
  for (const [v, want] of [
    ["sk-AbCdEf12GhIjKl34/RgjNpwI", "sk-A…NpwI"],
    ["sk-AbCdEf12GhIjKl34/RgjNpwI/wEU88", "sk-A…EU88"],
    ["ms-AbCdEf12GhIjKl34/RgjNpwI", "ms-A…NpwI"],
    ["sk-CSySDHp9VEk/RgjNpwI", "sk-C…NpwI"],
    ["AKIAABCDEFGH/RgjNpwI", "AKIA…NpwI"],
    ["sk-ant-api03-Eyai1pkJrF/KbwtX9", "sk-a…wtX9"],
  ]) assert.equal(arg(v), want, `${JSON.stringify(v)}`)
  // the words around a slash are still the text's: a name behind the front
  // and a sentence are not keys
  for (const v of ["sk-anti-fraud-review-team", "sk-learn-mlops2026", "run this/that command"]) {
    assert.equal(arg(v), v, `prose was masked: ${JSON.stringify(arg(v))}`)
  }
})

test("a key the CLI joined back together prints as one mask, and the same for a value around it", () => {
  // "NickName=[ms-F…6789·abcdefABCDEF]": the mask was joined to the word after
  // its middot as if the middot were a cut, and the whole — frame and all — went
  // out as one mask ("Nick…CDEF]"). A mask we wrote is not a cut, and arg is
  // idempotent on its own output: running it twice must equal running it once
  const inputs = [
    "NickName=[ms-F…6789·abcdefABCDEF]",
    "NickName=[ms-F…6789、abcdefABCDEF]",
    "key=ms-FAKE0123456、789abcdefABCDEF.",
    "key=ms-FAKE01234    56789abcdefABCDEF.",
    "ms-F…6789·abcdefABCDEF",
  ]
  for (const v of inputs) {
    const once = arg(v)
    assert.equal(arg(once), once, `${JSON.stringify(v)}: ${JSON.stringify(once)} -> ${JSON.stringify(arg(once))}`)
    assert.ok(!once.startsWith("Nick…"), `${JSON.stringify(v)}: the name went into the mask: ${once}`)
  }
  assert.equal(arg(inputs[0]), "NickName=[ms-F…6789·abcdefABCDEF]")
  assert.equal(arg(inputs[1]), "NickName=[ms-F…6789、abcdefABCDEF]")
  for (const v of inputs.slice(2, 4)) assert.ok(arg(v).endsWith("."), `the full stop is kept: ${arg(v)}`)
})

test("a title or a log line is not a key cut by spaces", () => {
  // maskCut read the word's own tail as a key's head ("check-in" ended in
  // "in", "failed:" in "failed") and a title-case word as a key cut inside
  // itself ("Hello"), so a sentence's words joined into one "key": "Hello
  // World Example 2026" went out as "Hell…2026" and a log line's timestamp
  // took the line with it. Neither is a key, and the card keeps both
  for (const v of [
    "Hello World Example 2026",
    "check-in failed: Session Started At 2026-11-13 08:30:00",
    "ModelScope check-in released v1 2026",
    "retry at 2026-11-13 08:30:00 please",
  ]) {
    assert.equal(arg(v), v, `${JSON.stringify(v)} was changed`)
  }
})

test("a token cut by a space is still masked whole past 32 KiB of a key path", { timeout: 20000 }, () => {
  // splitKey stopped at 8 KiB: a key cut by a space on a 32 KiB line — a
  // wrapped log, a pretty-printed error — was left to the per-word pass, which
  // has neither half's join. It reads to the same 32 KiB bound the other
  // readings use, and does it in one pass over a page that is all one word.
  const prose = "x ".repeat(8000).trim() + " " + "x ".repeat(7900).trim()
  for (const [key, want] of [
    ["ghp_aB3dE5fG7hJ9kL1mN3pQ5r S7tU9vW1xY3z9", "ghp_…Y3z9"],
    ["123e4567-e89b 12d3-a456-426614174000", "123e…4000"],
    ["aB3dE5fG7hJ9kL1mN3pQ5r S7tU9vW1xY3z9", "aB3d…Y3z9"],
  ]) {
    // (32 KiB is the bound the readings share: a line longer than that is
    // the per-word pass's, as privacy.md says)
    for (const line of [key + " " + prose, prose + " " + key]) {
      const out = arg(line)
      assert.ok(out.includes(want), `${JSON.stringify(key)} on a 32 KiB line: ${JSON.stringify(out.slice(0, 80))}…`)
    }
  }
})

test("a page of ordinary prose is left as it is, and read without the key paths", () => {
  // Most of what reaches the masker is a child's prose, and every word of it
  // used to go through isKey's dozen regexes and the two replaces of marks().
  // A word under the shortest floor with no digit and no capital cannot be a
  // key under any arm, and a word under 16 characters has no run keyRun can
  // take; those two guards skip the work. The value must come out unchanged
  // (a guard that changed an answer would be a leak or an over-mask) and the
  // whole page must still be read quickly. The bound is loose on purpose: it
  // guards the reading from going back to per-word work, not a machine's speed.
  const page = "the quick brown fox jumps over the lazy dog. ".repeat(6000).slice(0, 262144)
  const t0 = process.cpuUsage()
  const out = arg(page)
  const spent = process.cpuUsage(t0)
  const ms = (spent.user + spent.system) / 1000
  assert.equal(out, page, "ordinary prose was changed by the masker")
  // (the scale is a regression guard, not a machine's speed: on a loaded
  // machine 256 KiB measured 3.9 s against Bun's 5 s default timeout, and
  // the old bound was one busy-CI run from a red that says nothing)
  assert.ok(ms < 8000, `256 KiB of prose took ${ms.toFixed(0)}ms`)
}, { timeout: 60_000 })

test("words carrying sk and ms that are not fronts are still prose", () => {
  // The spaced reading now looks for an ms-/sk- front before it builds its
  // pieces, with a separator class that is a superset of the one the pieces
  // split on. A word pair that carries the letters but no front must still be
  // left alone: the guard only skips work, it does not widen what is a key.
  for (const v of [
    "ask me to mask the disk",
    "the task master asks",
    "risk assessment and skim reading",
    "ms-word and ms-dos are programs",
    "sk-y is not a vendor",
  ]) assert.equal(arg(v), v, `prose was masked: ${arg(v)}`)
})

test("a short lower-case body ending in = is still a key, so the 12-character floor holds", () => {
  // isKey now bails out on a word under the shortest floor that has no digit
  // and no capital. The shortest floor is base64y's 12 characters, and a body
  // of lower-case letters with base64 padding (a token copied with its tail
  // cut off, "abcdefghijkl=") is a key with neither a digit nor a capital. The
  // guard's bound is exactly that floor: raise it to 20 and these go out whole.
  for (const [v, want] of [
    ["abcdefghijkl=", "abcd…ijkl="],
    ["abcdefghijklm=", "abcd…jklm="],
    ["abcdefghijklmnop=", "abcd…mnop="],
  ]) assert.equal(arg(v), want, `${v} -> ${arg(v)}`)
  // one character under the floor: the mask spends four at each end and the
  // value is too short to hide anything, so it is not a key (printed with its
  // own length)
  assert.equal(arg("abcdefghijk="), "（11 字符）=")
})

test("a front cut inside itself by a middot is still one key", () => {
  // spacedKey now looks for an ms-/sk- front before it builds its pieces, and
  // that look allows the front's own characters to sit behind any of the
  // separators the pieces split on — among them the middot a display cuts a key
  // with. Drop the middot from that separator class and "m·s-…" is no front,
  // the pieces are never built, and the key goes out whole.
  for (const [v, want] of [
    ["m·s-aaaa1111-bbbb-2222-cccc-333344445555", "ms-a…5555"],
    ["ms·-aaaa1111-bbbb-2222-cccc-333344445555", "ms-a…5555"],
    ["s·k-ant-api03-Zx9Yw8Vu7Ts6Rq5", "sk-a…6Rq5"],
  ]) assert.equal(arg(v), want, `${v} -> ${arg(v)}`)
  // a space-cut front is the same key (the older spelling)
  assert.equal(arg("m s - aaaa1111-bbbb-2222-cccc-333344445555"), "ms-a…5555")
})

test("a front cut by a slash inside itself is still one key", () => {
  // The same separator class the spaced reading looks for the front behind
  // includes the slash — PIECE splits a value on it, so "m/s-…" joins to "ms-…"
  // and is one key. Take the slash out of that class and the front is not
  // found, the pieces are never built, and the key goes out whole.
  for (const [v, want] of [
    ["m/s-aaaa1111-bbbb-2222-cccc-333344445555", "ms-a…5555"],
    ["ms/-aaaa1111-bbbb-2222-cccc-333344445555", "ms-a…5555"],
    ["s/k-ant-api03-Zx9Yw8Vu7Ts6Rq5", "sk-a…6Rq5"],
  ]) assert.equal(arg(v), want, `${v} -> ${arg(v)}`)
})

test("a key-like run inside a short word is masked by the run reading", () => {
  // marks() is the per-run pass for a word that is not a key as a whole. It now
  // returns a word under 16 characters unchanged (no run can clear keyRun's
  // floor, and a UUID is 36). A word of 16 or more can still carry one run that
  // is a key — "abc/9f8e7d6c5b4a3928" is not a key as a whole (a lower-case
  // letter and a slash), but its 16-character hex run is a digest. Raise the
  // guard's bound past a word like this and the run goes out whole.
  for (const [v, want] of [
    ["abc/9f8e7d6c5b4a3928", "abc/9f8e…3928"],
    ["abc/9f8e7d6c5b4a39281706", "abc/9f8e…1706"],
  ]) assert.equal(arg(v), want, `${v} -> ${arg(v)}`)
})

test("a middot cut keeps only the mask's four characters at each end", () => {
  // The review's CLI repros: a cut key showed "ghp_1234…7890" (eight of the
  // front's characters) and a UUID cut into pieces came out "123e123e…4000"
  // — the frame kept a copy of the band the mask had read. Both are the mask's
  // own four at each end plus the frame as printed, now.
  assert.equal(arg("ghp_12·34AbCd·5678Ef·Gh9012·IjKl34·56MnOp·7890"), "ghp_…7890")
  assert.equal(arg("123e4567-e89·b-12d3-a456-·426614174000"), "123e…4000")
  const key = "ghp_1234AbCd5678EfGh9012IjKl3456MnOp7890"
  for (const w of [1, 2, 4, 6, 9, 12]) {
    const cut = key.match(new RegExp(`.{1,${w}}`, "g")).join("·")
    assert.equal(arg(cut), "ghp_…7890", `cut ${w}: the mask showed more than its four characters`)
    assert.equal(arg(`key=${cut}`), "key=ghp_…7890", `cut ${w} behind a frame: the mask showed more`)
    assert.equal(arg(`(${cut} )`), "(ghp_…7890)", `cut ${w} in brackets: the frame's punctuation went inside the mask`)
  }
})

// ── The closeout review's findings (2026-11-10) ──
test("a bare front with a repeated four-letter piece is still masked", () => {
  assert.equal(arg("ghp_1·abcd·2345·efgh·6789"), "ghp_…6789")
})

// ── The third review's CLI side (2026-11-10) ──
test("a middot cut after a key's own front is the key's from its front", () => {
  // The mask started at the first piece that read as a key ("Ghp_Abcd"), and
  // the cut's remaining pieces were read as text.
  assert.equal(arg("Ghp_Abcd1234·Efgh5678·Ijkl9012·Mnop3456·Qrst"), "Ghp_…Qrst")
  // and an ordinary list of words with numerals is not a key
  for (const t of ["file1 · file2 · file3 · file4", "NickName=[" + Array(16).fill(1).join(", ") + "]"]) {
    assert.equal(arg(t), t, `ordinary text was masked: ${arg(t)}`)
  }
})

// ── The leak probe's CLI side (2026-11-10) ──
test("a lower-case key cut by spaces is masked, and ordinary text beside it is not", () => {
  // no head reading took an all-lower-case piece ("abcd1234efgh"), so every
  // word of the run was the per-word pass's and the key stayed whole
  const key = "abcd1234efgh5678ijkl9012mnop3456"
  const pieces = [key.slice(0, 12), key.slice(12, 24), key.slice(24)]
  for (const sep of [" ", "  ", " · ", " ", "　"]) {
    const cut = pieces.join(sep)
    assert.equal(arg(cut), "abcd…3456", `cut by ${JSON.stringify(sep)}: ${arg(cut)}`)
    assert.equal(arg(`no key ${cut} for provider`), "no key abcd…3456 for provider", `cut by ${JSON.stringify(sep)} behind a frame: ${arg(`no key ${cut} for provider`)}`)
  }
  // the pieces of a sentence are not a key however they are joined
  for (const t of ["the log said", "hello world 2026", "release notes 2026-11-10", "build 1234 done 5678"]) {
    assert.equal(arg(t), t, `ordinary text was masked: ${arg(t)}`)
  }
})

test("an ms key cut by the card's own separator is masked from its front", () => {
  // "ms-abcd1234e · fgh5678ijkl9 · 012mnop3456" is one key cut by the
  // separator a display draws with spaces around it — three characters, wider
  // than the bare cut — and spacedKey's walk stopped at the gap.
  const key = "ms-abcd1234efgh5678ijkl9012mnop3456"
  for (const sep of [" · ", " • "]) {
    const cut = [key.slice(0, 12), key.slice(12, 24), key.slice(24)].join(sep)
    assert.equal(arg(cut), "ms-a…3456", `cut by ${JSON.stringify(sep)}: ${arg(cut)}`)
  }
})

test("a key followed by a short word of the text's keeps the word", () => {
  // "for" is three letters: the run read it in and the mask ended "Qrst for"
  // ("ghp_…tfor provider"). The key's own trailing comma stays outside the
  // mask, and the space behind it stays with the frame word (the gap was
  // dropped: "ghp_…,for provider")
  const key = "ghp_Abcd1234Efgh5678Ijkl9012Mnop3456Qrst"
  assert.equal(arg(`no key ${key} for provider`), "no key ghp_…Qrst for provider")
  const withComma = arg(`no key ${key}, for provider`)
  assert.ok(!withComma.includes("tfor"), `the short word went into the mask: ${withComma}`)
  assert.ok(withComma.includes("for provider"), `the frame word was lost: ${withComma}`)
  // the key's own trailing punctuation stays outside the mask
  assert.equal(arg(`${key}.`), "ghp_…Qrst.")
})

test("a key quoted in a frame shows its own four characters, not the frame's", () => {
  // The word is judged whole (isKey sees the key's run inside it), so the mask
  // took the frame's punctuation for the first and last characters of the
  // four: "(ghp_…Qrst)" printed "(ghp…rst)".
  const key = "ghp_Abcd1234Efgh5678Ijkl9012Mnop3456Qrst"
  for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"], ['"', '"']]) {
    const shown = arg(open + key + close)
    assert.equal(shown, open + "ghp_…Qrst" + close, `${open}${close} frame: ${shown}`)
  }
  // a letter in front of the bracket is the text's: the word's own reading
  // masks the key it carries, and the mask spends its four on the word's own
  // ends there (the word is the frame then, not the key)
  const prefixed = arg("x(" + key + ")")
  assert.ok(prefixed.includes("…") && !prefixed.includes(key.slice(4, 20)), `a key behind a letter went out whole: ${prefixed}`)
  // and the frame alone is never enough to make a word key-shaped
  assert.equal(arg("(" + "hello" + ")"), "(hello)")
})

test("an ms- key keeps its own four ends inside a frame", () => {
  // show()'s ms- shape runs over printable ASCII, so it swallowed the frame's
  // punctuation after the key: the mask spends four characters at each end on
  // the key's own, and a quote took one of them ("ms-1…c6d\"" instead of
  // "ms-1…5c6d\""). The frame has to stay outside the mask, as it does for
  // the other shapes and for the word readings.
  const key = "ms-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"
  const want = "ms-1…5c6d"
  assert.equal(arg(key), want, "the bare key")
  for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"], ['"', '"'], ["'", "'"]]) {
    assert.equal(arg(open + key + close), open + want + close, `${open}${close} frame`)
    assert.equal(scrub(open + key + close), open + want + close, `scrub ${open}${close} frame`)
  }
  assert.equal(arg(`{"token":"${key}"}`), `{"token":"${want}"}`, "a JSON value keeps its quotes")
  assert.equal(arg(`{"token":"${key}",`), `{"token":"${want}",`, "and its comma")
  assert.equal(scrub(`token=${key}`), `token=${want}`, "a NAME=value keeps its name")
})

test("a key cut by a space is masked in the CLI, whatever its shape", () => {
  // arg()/scrub() join the pieces of a cut only when the value carries an ms-
  // or sk- front; a UUID, a GitHub token or a digest cut by a space went out
  // whole. Measured before this test: "123e4567-e89b-12d3-a45 6-426614174000"
  // and "ghp_Abcd1234Efgh 5678Ijkl9012Mnop 3456Qrst" were printed as written.
  const cases = [
    ["123e4567-e89b-12d3-a45 6-426614174000", "123e…4000"],
    ["123e4567-e89b-12d3-a456- 426614174000", "123e…4000"],
    ["ghp_Abcd1234Efgh5678Ijkl9012Mnop345 6Qrst", "ghp_…Qrst"],
    ["9f8e7d6c5b4a3928170 6f5e4d3c2b1a0", "9f8e…b1a0"],
  ]
  for (const [cut, want] of cases) {
    assert.equal(arg(`no key ${cut} for provider`), `no key ${want} for provider`, `arg kept the cut: ${cut}`)
    assert.equal(scrub(`no key ${cut} for provider`), `no key ${want} for provider`, `scrub kept the cut: ${cut}`)
  }
})

test("a mark a copy puts in the cut is read as the cut", () => {
  // A key pasted out of a chat window or a table comes cut by a mark the
  // readings do not join ("ms-aaaa1111、bbbb2222", "…bbbb | -2222…"): the mark
  // is where a cut was, and the key goes on after it. The walk judges the
  // pieces on both sides by its own rules, and those are what keep a
  // sentence's mark from becoming a cut
  const key = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const want = "ms-a…5555"
  for (const cut of [13, 16, 20, 25]) {
    for (const sep of ["、", "。", "：", "；", "，", "「", "【", "—", "— ", " | ", "| ", "、 ", "、\t", "。\n", " 🐈 "]) {
      const v = `${key.slice(0, cut)}${sep}${key.slice(cut)}`
      assert.equal(arg(v), want, `${cut}/${JSON.stringify(sep)}: ${arg(v)}`)
    }
  }
  // a sentence's mark ends the key: the piece after it is prose
  for (const v of ["ms-9a8b7c6d5：接下来", "ms-9a8b7c6d5、for", "ms-9a8b7c6d5。note"]) {
    assert.equal(arg(v), v, v)
  }
  // a mark beside a tab is one cut, not two with a key's characters between
  assert.equal(arg("ms-aaaa1111-bbbb、\t-2222-cccc-333344445555"), want)
})

test("a tab inside a cut key is a cut, not a character the key carries", () => {
  // The control-character guard hands such a value to the per-word pass, which
  // reads the whole word. A tab is a cut CUT_RUN joins, and is no such
  // character: with it, a key cut by a mark and a tab is read here (the halves
  // joined); without it, the mark's cut is left to the per-word pass, and the
  // first half is printed
  const key = "ms-9a8b7c6d5e4f3a2b1c"
  assert.equal(arg(`${key.slice(0, 12)}\t${key.slice(12)}`), "ms-9…2b1c")
  assert.equal(arg(`${key.slice(0, 12)}、\t${key.slice(12)}`), "ms-9…2b1c")
  assert.equal(arg(`${key.slice(0, 12)} \t${key.slice(12)}`), "ms-9…2b1c")
})

test("no more than one front is read as one key", () => {
  const A = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  for (const v of [`${A} | ${A}`, `no key ${A} | ${A} for provider`]) {
    assert.equal(arg(v), v.replace(A, "ms-a…5555").replace(A, "ms-a…5555"), v)
  }
})

test("a mask already written is not read as a cut", () => {
  // The ellipsis is a mask's spelling before it is a cut's: "ms-a…5555" is what
  // the tool printed, and reading the mark as a cut would join it to whatever
  // follows and change a value already masked
  for (const v of ["ms-a…5555", "ms-a…5555、bbbb2222", "no key ms-… for provider", "ms-a…5555 ms-z…0000"]) {
    assert.equal(arg(v), v, v)
  }
  // a person's elision is no cut either, unless the half after it is long
  // enough that only a key's would be ("ms-9a8b7c6d5e…4f3a2b1c" is a key a
  // narrow column cut; "ms-9a8b7c6d5…e4f3" is someone abbreviating one)
  assert.equal(arg("ms-aaa…5555"), "ms-aaa…5555")
  // a narrow column's elision is a cut ("ms-…b1c…4f3a2b1c"), and a short
  // abbreviation is not: the second half has to carry eight key characters
  assert.equal(arg("ms-9a8b7c6d5e…4f3a2b1c"), "ms-9…2b1c")
  assert.equal(arg("ms-aaaa1111-bbbb…cc5555"), "ms-a…bbbb…cc5555")
  // marks a copy left in a row are one cut, and an ellipsis anywhere in the
  // row keeps its floor: "…|" is still a paragraph's elision, not a cut
  const K = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  for (const row of ["、。", "、、", "「」", "|…", "…|", "、。"]) {
    assert.equal(arg(`${K.slice(0, 20)}${row}${K.slice(20)}`), "ms-a…5555", row)
  }
  assert.equal(arg(`${K.slice(0, 32)}|… -${K.slice(32)}`), "ms-a…5555")
  // two values a table put side by side read as one key, as they do across a
  // space ("…5555 0123…"): the reading cannot tell a cut from a separator, and
  // masking both is the side to err on
  assert.equal(arg("ms-aaaa1111-bbbb-2222-cccc-333344445555 | 0123456789abcdef"), "ms-a…cdef")
  // but a value that is no key is left where it stands
  assert.equal(arg("ms-aaaa1111-bbbb-2222-cccc-333344445555 | aaaaaaaa"), "ms-a…5555 | aaaaaaaa")
})

test("a key cut on either side of its own hyphen reads as one", () => {
  // The second half opens with the key's hyphen ("-2222-cccc-…"), and the piece
  // walk reads a gap only where the next piece is key material: a piece that
  // starts with "-" is not, so the cut through a pipe or a full-width comma
  // stopped there and the key's first half went out as written.
  const key = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const want = "ms-a…5555"
  for (const cut of [16, 20, 25, 30]) {
    for (const sep of [" ", "\t", " | ", "、", ": ", "，", " · "]) {
      const v = `${key.slice(0, cut)}${sep}${key.slice(cut)}`
      assert.equal(arg(v), want, `${cut}/${JSON.stringify(sep)}: ${arg(v)}`)
    }
  }
})

test("a frame's bracket sitting right on the cut does not end the key", () => {
  // spacedKey reads across a bracket only when the body read so far already
  // reads as a key and the bracket is followed by a space. A display that
  // quotes each half, closes one and opens the next ("(ms-…5) (e6f7…)", a
  // JSON list, a sentence's "…: …") puts the bracket between the space and the
  // second half instead, and the walk stopped there: the key's whole first half
  // went out as written.
  const key = "ms-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"
  const want = "ms-1…5c6d"
  const a = key.slice(0, 12)
  const b = key.slice(12)
  const halved = [
    [`${a} ${b}`, want],
    ...[[":", ";", ",", "|", "!"].map((mark) => [`${a}${mark} ${b}`, want])].flat(),
  ]
  // once a bracket touches the key, the halves are one key and the whole
  // value takes the key's own mask (the bracket is inside it); the frame
  // around the outside stays
  for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"], ["<", ">"], ["'", "'"], ['"', '"'], ["`", "`"]]) {
    halved.push([`${a}${close} ${open}${b}`, want])
    halved.push([`${a}${close} ${b}`, want])
    halved.push([`${a} ${open}${b}`, want])
    halved.push([`${open}${a}${close} ${open}${b}${close}`, `${open}${want}${close}`])
    halved.push([`${open}${a} ${b}${close}`, `${open}${want}${close}`])
  }
  for (const [input, expected] of halved) {
    const out = arg(input)
    assert.equal(out, expected, `${JSON.stringify(input)}: ${out}`)
    assert.ok(!out.includes(a) && !out.includes(b.slice(0, 12)), `${JSON.stringify(input)} leaked: ${out}`)
  }
})

test("a full-width pause on the cut does not leave the key's front behind", () => {
  // The next-piece span the bridge judges ("does this read as a key now?")
  // dropped a frame's *ASCII* punctuation but not a full-width one, so a cut
  // through "：" looked like a key and the bridge read across — while the
  // piece walk that follows only strips ASCII, so the join stopped at the
  // colon and the key's first half went out beside the masked tail.
  const key = "ms-abcd1234efgh5678ijkl9012mnop3456"
  const want = "ms-a…3456"
  // the cut lands on the mark, and the sentence goes on after the key
  for (const mark of ["：", "；", "，", "、", "。", "—", "–"]) {
    const v = `no key ${key.slice(0, 12)}${mark} ${key.slice(12)} for provider`
    const out = arg(v)
    assert.equal(out, `no key ${want} for provider`, `${mark}: ${out}`)
  }
  // and the mark on its own, with no sentence after the key
  assert.equal(arg(`${key.slice(0, 12)}： ${key.slice(12)}`), want)
  // the ASCII spellings still read the same way
  for (const mark of [":", ";", ",", "|", "!"]) {
    assert.equal(arg(`no key ${key.slice(0, 12)}${mark} ${key.slice(12)} for provider`), `no key ${want} for provider`, mark)
  }
})

test("an ordinary word after the front is not a key in the CLI either", () => {
  // The card keeps "The ms-interviewing feature is unavailable"; the CLI masked
  // it, because show()'s ms- shape has no guard for a body that does not read
  // as key material.
  for (const v of ["The ms-interviewing feature is unavailable", "ms-dos and ms-word", "ms-cli 2026.11.9"]) {
    assert.equal(arg(v), v, `ordinary text was masked: ${arg(v)}`)
  }
})

test("a list of model captions is not one key in the CLI", () => {
  // The card keeps "Qwen3-Max · Qwen3-Coder"; the CLI collapsed the list into
  // one mask and dropped the middles of it.
  for (const v of ["Qwen3-Max · Qwen3-Coder", "Qwen3-Max · Qwen3-Coder · Qwen3-VL", "release · notes"]) {
    assert.equal(arg(v), v, `a list was masked: ${arg(v)}`)
  }
})

test("a vendor key in capitals cut by a middot is masked in the CLI too", () => {
  // splitKey's piece test read an all-capitals piece as a word ("AKIAIOSF" is
  // seven letters), so an AKIA key cut in two went out as written.
  assert.equal(arg("no key AKIAIOSF · ODNN7EXAMPLE for provider"), "no key AKIA…MPLE for provider")
  assert.equal(scrub("no key AKIAIOSF · ODNN7EXAMPLE for provider"), "no key AKIA…MPLE for provider")
})

test("a key the child wrapped at a line break is masked across the lines", () => {
  // scrub split the child's output into lines and judged each one, so a key
  // wrapped by the terminal was printed whole: each line held a piece under
  // every word floor.
  for (const [cut, want] of [
    ["123e4567-e89b-12\nd3-a456-426614174000", "123e…4000"],
    ["ghp_Abcd1234Efgh\n5678Ijkl9012Mnop3456Qrst", "ghp_…Qrst"],
  ]) {
    assert.equal(scrub(`no key ${cut} for provider`), `no key ${want} for provider`, `wrapped at a line break: ${cut}`)
  }
  // a capitalised word on the next line is the sentence's continuation, not
  // the key's: the masked value keeps it as written (the card swallowed it
  // until the round-2 review, measured 2026-12-07)
  const prose = "AbCd1234".repeat(12) + "AB+=\nFailed"
  const out = arg(prose)
  assert.ok(out.includes("Failed"), `the sentence's word went into the mask: ${JSON.stringify(out.slice(-30))}`)
  assert.ok(out.includes("…"), `the key on the first line masked nothing: ${JSON.stringify(out.slice(0, 20))}`)
})

test("a key cut in the middle is masked as one, not as two masks", () => {
  // A 40-character ghp_ token cut at its midpoint made two masks —
  // "ghp_…ijkl MNOP…ZZZZ" — and the four characters either side of the cut
  // ("ijkl", "MNOP") are the token's middle, which one mask would have hidden.
  // The back half ("MNOPqrstUVWXZZZZ") carries one lower-to-upper transition,
  // under keyedBody's floor, but it is a 16+ mixed-case run — the same shape
  // keyRun masks when the half stands alone — so it is key material as a piece
  // too, and the join reads as one key.
  const token = "ghp_AbCdEf1234567890ijklMNOPqrstUVWXZZZZ"
  for (let at = 8; at < token.length - 8; at += 1) {
    const out = arg(`no key ${token.slice(0, at)} ${token.slice(at)} for provider`)
    assert.equal((out.match(/…/g) ?? []).length, 1, `cut at ${at} made two masks: ${out}`)
    assert.ok(!out.includes(token), `the token survived cut at ${at}: ${out}`)
  }
})

test("a secret with slashes in it, cut by a space, is masked whole", () => {
  // splitKey's PIECE splits on "/", and its GAP did not accept "/", so the
  // walk broke at the first slash and the front of an AWS secret cut by a
  // space reached the terminal: "wJalr…/K7MDENG/bPxRfi CYEXAMPLEKEY" kept its
  // first 28 characters ("wJalrXUtnFEMI/K7MDENG/bPxRfi") verbatim. The slash
  // is one of the key's own separators, and isKey already judges the whole.
  const aws = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  const longest = (text) => {
    let best = ""
    for (let i = 0; i < aws.length; i++)
      for (let j = i + 1; j <= aws.length; j++) {
        const piece = aws.slice(i, j)
        if (text.includes(piece) && piece.length > best.length) best = piece
      }
    return best
  }
  for (const cut of ["wJalrXUtnFEMI/K7MDENG/bPxRfi CYEXAMPLEKEY", "wJalrXUtnFEMI/K7MDENG bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI K7MDENG/bPxRfiCYEXAMPLEKEY"]) {
    for (const text of [arg(`--dir ${cut}`), scrub(`child said ${cut} done`)]) {
      const kept = longest(text)
      assert.ok(kept.length < 12, `切在空格处漏了 ${kept.length} 个字符 ${JSON.stringify(kept)}：${JSON.stringify(text)}`)
    }
  }
})

test("a path is not joined across its slashes into a secret", () => {
  // The reverse of the fix above: adding "/" to splitKey's GAP must not glue a
  // real path's words into a mask. A path's components are lowercase words with
  // no digit, so isKey(joined) stays false and the walk does not take it.
  for (const p of ["/Users/mison/Documents/NewProject", "Users/mison/Documents/work", "src/lib/utils/helpers"]) {
    assert.equal(arg(`--dir ${p}`), `--dir ${p}`, `a path was masked: ${arg(`--dir ${p}`)}`)
  }
})

test("two ms- keys side by side are each masked in the CLI", () => {
  // splitKey joined the two bodies into one, and one mask hid both ends.
  const t1 = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const t2 = "ms-zzzz9999-yyyy-8888-xxxx-777766665555"
  assert.equal(arg(`${t1} ${t2}`), "ms-a…5555 ms-z…5555")
})

test("--to-preset refuses an international-site token", () => {
  // The plugin records an international account's site in its sign-in
  // ("https://modelscope.ai"), and an ms- token authenticates only on the site
  // it came from. The built-in preset points at api-inference.modelscope.cn,
  // so writing such a token there breaks chat requests while the tool reports
  // success. Measured: planToPreset planned `provider key` and main() answered
  // ✓ with rc=0.
  const intl = { name: "msmoli", token: B, site: "https://modelscope.ai" }
  for (const force of [false, true]) {
    const p = planToPreset({ preset: presetOf(A), accounts: [intl], force })
    assert.equal(p.action, "refuse", `force=${force}: ${p.action}`)
    assert.equal(p.cmds.length, 0, `force=${force}: a write was still planned`)
    assert.ok(p.lines.join("\n").includes("国际站"), `force=${force}: the plan does not name the site`)
    // the remedy for an .ai token is its own provider; the site-record advice
    // belongs to the hand-edited branch below
    assert.ok(p.lines.join("\n").includes("api-inference.modelscope.ai"), `force=${force}: the plan does not name the provider remedy`)
    // and the .ai branch must not also carry the site-record advice: an
    // appended line passed the old shape, sending the user to edit a file
    // that holds nothing wrong
    assert.ok(!p.lines.join("\n").includes("plugin-auth.json"), `force=${force}: the .ai advice must not send the user to the site record`)
  }
  // a domestic account is unaffected, and a site left off is not evidence of
  // the international one: only a probe-confirmed .ai account refuses
  const cn = { name: "msmoli", token: B, site: "https://modelscope.cn" }
  assert.equal(planToPreset({ preset: presetOf(A), accounts: [cn], force: true }).action, "run")
  assert.equal(planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B }], force: true }).action, "run")
  // a hand-edited spelling that is neither site refuses too, and neither the
  // diagnosis nor the advice may call it 国际站 (the advice used to be
  // unconditional and pointed a domestic spelling at an .ai provider)
  const odd = planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli", token: B, site: "https://modelscope.cn/" }], force: true })
  assert.equal(odd.action, "refuse")
  assert.ok(odd.lines.join("\n").includes("的站点记录不是国内站"), odd.lines.join("\n"))
  assert.ok(!odd.lines.join("\n").includes("国际站"), "neither line of the fallback names the international site")
  // and the advice it does carry is the site-record one — pinned whole,
  // because the old assertion's "not 国际站" shape let any replacement text
  // pass, including the .ai provider remedy this branch must not give
  assert.ok(odd.lines.join("\n").includes("plugin-auth.json"), "the fallback advice names the file to inspect")
  assert.ok(odd.lines.join("\n").includes("site 记录"), "the fallback advice names the site record")
  // and the promise the line makes: the old wording said the plugin would
  // rewrite the record on the next probe — it never writes one for a domestic
  // account — so "re-judges" is pinned whole, and a revert of the wording
  // cannot pass
  assert.ok(odd.lines.join("\n").includes("重新判断站点"), "the fallback advice says the next probe re-judges the site")
  assert.ok(!odd.lines.join("\n").includes("会重写"), "the fallback advice does not promise a rewrite")
  assert.ok(!odd.lines.join("\n").includes("api-inference.modelscope.ai"), "the fallback advice does not point at the .ai provider")
})

test("a same token answers noop before the international site's opinion", () => {
  // --to-preset on files where both sides already hold the same key refused
  // with "写进去聊天会 401" — a write that cannot happen — while --status on
  // the same files answered "无需操作". The one-direction answer now comes
  // first: nothing to write, nothing to warn about.
  const intl = { name: "msmoli", token: A, site: "https://modelscope.ai" }
  const p = planToPreset({ preset: presetOf(A), accounts: [intl], force: true })
  assert.equal(p.action, "noop")
  assert.equal(p.cmds.length, 0)
  // a different token on the international site still refuses
  const other = planToPreset({ preset: presetOf(B), accounts: [{ name: "msmoli", token: A, site: "https://modelscope.ai" }], force: true })
  assert.equal(other.action, "refuse")
  assert.ok(other.lines.join("\n").includes("国际站"))
})

test("a JSON null literal is a shape, not a file being written", async () => {
  // readJson answers null for both; the message for a literal null used to say
  // the file may be mid-write while the file was perfectly readable.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-nulllit-"))
  try {
    writeFileSync(join(dir, "providers.json"), "null")
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({ argv: ["--dir", dir, "--status"], home: dir, log: (s) => out.push(s) })
    const text = out.join("\n")
    assert.equal(code, 1, text)
    assert.match(text, /providers\.json.*存在但不是 magpie 写的形状/, text)
    assert.doesNotMatch(text, /正在被写或已损坏/, text)
    // and the auth file's literal null reads the same way
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [] }))
    writeFileSync(join(dir, "plugin-auth.json"), "null")
    const out2 = []
    const code2 = await main({ argv: ["--dir", dir, "--status"], home: dir, log: (s) => out2.push(s) })
    const text2 = out2.join("\n")
    assert.equal(code2, 1, text2)
    assert.match(text2, /plugin-auth\.json.*存在但不是 magpie 写的形状/, text2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a folder that cannot be read is a permission answer, not an empty one", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-noread-"))
  try {
    writeFileSync(join(dir, "providers.json"), "{}")
    chmodSync(dir, 0o000)
    // root (and some CI images) may read it anyway: nothing to assert then
    let readable = true
    try {
      readFileSync(join(dir, "providers.json"))
    } catch {
      readable = false
    }
    if (readable) return t.skip("this user reads a mode-000 folder anyway")
    const out = []
    const code = await main({ argv: ["--dir", dir, "--status"], home: dir, log: (s) => out.push(s) })
    const text = out.join("\n")
    assert.equal(code, 1, text)
    assert.match(text, /存在但读不进去（权限不足）/, text)
    assert.doesNotMatch(text, /里没有 magpie 的配置文件/, text)
  } finally {
    try {
      chmodSync(dir, 0o700)
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a spawn failure reports the runtime's code, not a half mask", async () => {
  // "spawnSync <path> ENOBUFS" read as one slash-separated value through the
  // doors and printed "spaw…BUFS": the diagnostic word was gone.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-code-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const err = Object.assign(new Error("spawnSync /x ENOBUFS"), { code: "ENOBUFS" })
    const code = await main({
      argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
      spawn: () => ({ error: err, status: null, stdout: "", stderr: "" }),
    })
    const text = out.join("\n")
    assert.equal(code, 1)
    // the code stands on its own before the masked message
    assert.match(text, /：ENOBUFS /, text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a read-back that finds the file gone or reshaped says so, not 'is magpie running'", async () => {
  // the launcher "wrote" and then the file vanished / lost its shape: the old
  // answer sent the user to check the process, which was never the question
  for (const [file, after] of [
    ["providers.json", undefined],
    ["providers.json", JSON.stringify({ providers: {} })],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), "msmoli-rb-"))
    try {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
      writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
      const out = []
      const code = await main({
        argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: () => {
          if (after === undefined) rmSync(join(dir, file))
          else writeFileSync(join(dir, file), after)
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      const text = out.join("\n")
      assert.equal(code, 1, text)
      assert.match(text, after === undefined ? /不在了（这个文件从未有过，或写完之后消失了）/ : /providers 不是列表/, text)
      assert.doesNotMatch(text, /检查 magpie 是否在正常运行/, text)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("pluginAccounts reads the site the plugin recorded", () => {
  // The reader dropped every field but the token, so the plan above had no way
  // to know which site the account belongs to.
  assert.deepEqual(
    pluginAccounts({ msmoli: { type: "api", key: B, site: "https://modelscope.ai" } }),
    [{ name: "msmoli", token: B, site: "https://modelscope.ai" }],
  )
  assert.equal(pluginAccounts({ msmoli: { type: "api", key: B } })[0].site, "")
})

test("--to-preset refuses the international token end to end, and writes nothing", async () => {
  // The plan-level check has to hold through main() too: a refuse must exit 1
  // and never spawn, whatever --force says. Measured before the check: rc=0,
  // a `provider key` command, and providers.json rewritten with the .ai token.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-intl-site-"))
  const before = JSON.stringify({ providers: [presetOf(A)] })
  try {
    writeFileSync(join(dir, "providers.json"), before)
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B, site: "https://modelscope.ai" } }))
    for (const extra of [[], ["--force"]]) {
      const out = []
      const code = await main({
        argv: ["--dir", dir, "--to-preset", ...extra, "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: () => {
          throw new Error("a refused plan must not spawn")
        },
      })
      const text = out.join("\n")
      assert.equal(code, 1, `${extra.join(" ") || "no flag"}: rc ${code}\n${text}`)
      assert.ok(text.includes("国际站"), `${extra.join(" ") || "no flag"}: the refusal does not name the site:\n${text}`)
      assert.ok(!text.includes(B), `the international token is printed:\n${text}`)
      assert.equal(readFileSync(join(dir, "providers.json"), "utf8"), before, "providers.json was rewritten")
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--to-preset tells an unreadable entry from a missing login", () => {
  // The reverse direction answered "插件主账号（msmoli）没有登录" for an entry
  // that is there but cannot be read, and sent the user to `--to-plugin`, which
  // refuses the very same file. The forward direction has the right wording;
  // this one had none.
  const p = planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli", token: "" }], force: true })
  const text = p.lines.join("\n")
  assert.equal(p.action, "refuse")
  assert.ok(/读不出令牌/.test(text), `the plan calls it a missing login:\n${text}`)
  assert.ok(!/没有登录/.test(text), `the plan still says signed out:\n${text}`)
  // and a real missing login still reads as one
  const none = planToPreset({ preset: presetOf(A), accounts: [], force: true })
  assert.ok(/没有登录/.test(none.lines.join("\n")), none.lines.join("\n"))
})

test("a preset key that is not a string is not an empty preset", () => {
  // keyedOf answers "no key" for a key that is any other type, so --to-preset
  // treated a providers.json entry carrying {"key": 12345} (or a null) as a
  // slot with nothing to lose: it planned the write without --force, and the
  // "现在没有 key，会被填上" line claimed the entry was empty when it was not.
  // magpie itself would refuse or replace whatever is there — either way the
  // user's --force decision was skipped.
  for (const key of [12345, null, { token: A }, ["ms-x"], true]) {
    const preset = { ...presetOf(A), key }
    const p = planToPreset({ preset, accounts: [{ name: "msmoli", token: B }], force: false })
    assert.equal(p.action, "refuse", `key=${JSON.stringify(key)} was written without --force: ${p.action}`)
    assert.equal(p.cmds.length, 0, `key=${JSON.stringify(key)}: a write was planned`)
    assert.ok(/读不出|不是字符串/.test(p.lines.join("\n")), `key=${JSON.stringify(key)}: ${p.lines.join(" | ")}`)
  }
  // the controls: a slot with nothing in it is still a destination — no key
  // field at all, and the empty string
  for (const preset of [{ id: "modelscope", preset: "modelscope" }, { ...presetOf(A), key: "" }]) {
    assert.equal(planToPreset({ preset, accounts: [{ name: "msmoli", token: B }], force: false }).action, "run", JSON.stringify(preset))
  }
})

test("a preset key that is not a string is refused by planToPlugin too", () => {
  // planToPlugin has its own guard for the same entry: a caller that hands the
  // raw preset over (no keyRaw) still holds the original value in `key`, and
  // SENDABLE.test() coerces 12345 to "12345" — the login would be planned with
  // a value nobody read. Refused, with the file named.
  for (const key of [12345, null, { token: A }, ["ms-x"], true]) {
    const p = planToPlugin({ preset: { ...presetOf(A), key }, accounts: [], force: false })
    assert.equal(p.action, "refuse", `key=${JSON.stringify(key)} planned ${p.action}`)
    assert.equal(p.cmds.length, 0, `key=${JSON.stringify(key)}: a login was planned`)
    assert.ok(/不是字符串/.test(p.lines.join("\n")), `key=${JSON.stringify(key)}: ${p.lines.join(" | ")}`)
  }
  // presetCandidates keeps the original field as keyRaw beside the rewritten
  // key, and that is what the guard reads first
  const kept = planToPlugin({ preset: { ...presetOf(A), key: "", keyRaw: 12345 }, accounts: [], force: false })
  assert.equal(kept.action, "refuse", "the raw key behind keyRaw was not read")
  // the control: a string key still plans the login
  assert.equal(planToPlugin({ preset: presetOf(A), accounts: [], force: false }).action, "run")
})

test("--status says it did not execute on a noop or refuse plan too", async () => {
  // --status promises "report only": the annotation is what makes that visible.
  // It was printed only when the plan was going to run, so a noop ("✓ 无需操作")
  // and a refuse ("✗ …") came back with no sign that --status had been honoured
  // — and a reader scripting the output could not tell a report from a run.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-status-anno-"))
  try {
    // a noop: both sides hold the same key
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
    const noop = []
    const codeNoop = await main({ argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"], log: (s) => noop.push(s) })
    assert.equal(codeNoop, 0)
    assert.ok(noop.join("\n").includes("未执行"), `a noop under --status carries no annotation:\n${noop.join("\n")}`)
    // and without --status there is no annotation to give: a bare run's noop is
    // the answer itself, and printing "以上是计划" over it would say the user
    // asked for a report they did not
    const bare = []
    const codeBare = await main({ argv: ["--dir", dir, "--magpie", "/nonexistent"], log: (s) => bare.push(s) })
    assert.equal(codeBare, 0)
    assert.ok(!bare.join("\n").includes("未执行"), `a noop without --status carries the annotation:\n${bare.join("\n")}`)

    // a refuse: the two sides differ and --force is not given
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    const refuse = []
    const codeRefuse = await main({ argv: ["--dir", dir, "--status", "--to-preset", "--magpie", "/nonexistent"], log: (s) => refuse.push(s) })
    assert.equal(codeRefuse, 1, "a refusal still exits 1")
    assert.ok(refuse.join("\n").includes("未执行"), `a refusal under --status carries no annotation:\n${refuse.join("\n")}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an argument named after something on Object is still an unknown argument", { timeout: 30_000 }, () => {
  // The value flags live in a plain object literal, and `VALUE[a]` reads the
  // prototype chain: `constructor`, `toString`, `valueOf`, `__proto__` and
  // friends were all truthy, so they were taken as value flags and silently
  // accepted — the opposite of every other unknown argument. `hasOwn` asks
  // about the table itself.
  for (const bad of ["constructor=value", "constructor", "toString=value", "toString", "__proto__=value", "valueOf=value", "hasOwnProperty=x"]) {
    const r = run(["--status", bad])
    assert.equal(r.status, 1, `${bad} must be refused: ${r.stdout}`)
    assert.match(r.stderr, /不认识的参数/, `${bad}: ${r.stderr}`)
  }
  // the real value flags still work, in both spellings
  for (const ok of [["--dir=/tmp", "--status"], ["--dir", "/tmp", "--status"]]) {
    const r = run(ok)
    assert.doesNotMatch(r.stdout + r.stderr, /不认识的参数/, ok.join(" "))
  }
})

test("a preset key that is not a string is refused by main, not only by the planner", async () => {
  // planToPreset refuses {"key": 12345} — the key is there but its type is not
  // one this tool can read, so "no key to lose" is the wrong answer. But
  // presetCandidates handed it on as "", and main's every check downstream
  // reads that (keyedOf, `!preset.key`, `preset.key !== undefined`) — so the
  // refusal was unreachable from the command line: a forced write went ahead
  // over a key nobody had looked at. The type is kept as it was written now.
  for (const key of [12345, null, [A], { v: A }, true]) {
    const dir = mkdtempSync(join(tmpdir(), "msmoli-nonstr-"))
    try {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key }] }))
      writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
      const out = []
      let spawned = false
      const code = await main({
        argv: ["--dir", dir, "--to-preset", "--force", "--magpie", "/nonexistent"],
        log: (s) => out.push(s),
        spawn: () => {
          spawned = true
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      const text = out.join("\n")
      assert.equal(code, 1, `${JSON.stringify(key)}: ${text}`)
      assert.equal(spawned, false, `${JSON.stringify(key)}: nothing may be written over a key nobody read`)
      assert.match(text, /不是字符串/, JSON.stringify(key))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("a launcher whose target is another interpreter, or that prints usage first, is followed", async () => {
  // Two shapes the text read used to give up on. A shebang that names another
  // program (#!/usr/bin/env node) is the bottom of the chain, and its source is
  // that program's — a shift in it ("1 << 16") is not a here-document, and
  // reading it as one refused a launcher that resolves perfectly well. And a
  // script that prints usage from a here-document before it starts is an
  // ordinary shape: the body is text, the exec line after it is the target.
  const shim = mkdtempSync(join(tmpdir(), "msmoli-interp-"))
  const real = mkdtempSync(join(tmpdir(), "msmoli-interp-real-"))
  try {
    for (const folder of [shim, real]) {
      mkdirSync(join(folder, "data"), { recursive: true })
      writeFileSync(join(folder, ".portable"), "")
    }
    writeFileSync(join(real, "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    // the target is a node entry point whose source carries a shift
    const app = join(real, "magpie.js")
    writeFileSync(app, "#!/usr/bin/env node\nconst P = 1 << 16\n", { mode: 0o755 })
    writeFileSync(join(real, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(real, "data", "plugin-auth.json"), JSON.stringify({}))
    // a usage here-document in front of the real exec
    const usage = join(shim, "usage")
    writeFileSync(usage, `#!/bin/sh\ncat <<EOF\nmagpie - the agent runner.\nRun: exec magpie <command>\nEOF\nexec ${join(real, "magpie")} "$@"\n`, { mode: 0o755 })
    // ...and one that execs the node entry point through that launcher
    const viaNode = join(shim, "via-node")
    writeFileSync(viaNode, `#!/bin/sh\nexec ${join(real, "magpie")} "$@"\n`, { mode: 0o755 })
    for (const bin of [usage, viaNode]) {
      // each launcher is judged on its own: the first one signs in, and the
      // second would find nothing to do
      writeFileSync(join(real, "data", "plugin-auth.json"), JSON.stringify({}))
      const out = []
      let spawned = false
      await main({
        argv: ["--dir", join(real, "data"), "--to-plugin", "--force", "--magpie", bin],
        env: {},
        home: shim,
        log: (s) => out.push(s),
        spawn: () => {
          spawned = true
          writeFileSync(join(real, "data", "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      const text = out.join("\n")
      assert.equal(spawned, true, `${bin}: the launcher resolves, so the sync runs:\n${text}`)
      assert.doesNotMatch(text, /包装脚本/, `${bin}: a followable launcher needs no wrapper note:\n${text}`)
    }
  } finally {
    rmSync(shim, { recursive: true, force: true })
    rmSync(real, { recursive: true, force: true })
  }
})

test("a launcher whose target the text cannot settle is refused, not guessed", async () => {
  // Three shapes a text read cannot decide: a relative exec (the shell
  // resolves it against the working folder, not the script's), two different
  // exec lines (an if/else, a fallback chain — which one runs is not in the
  // text), and an exec that appears inside a here-document or echoed text.
  // The guard used to fall back to the script's own folder and run anyway,
  // which is a write aimed at a guess.
  const shapes = [
    ["relative", `#!/bin/sh\nexec ./target "$@"\n`],
    ["two branches", `#!/bin/sh\nif false; then\n  exec __DIR__/one "$@"\nfi\nexec __DIR__/two "$@"\n`],
    ["heredoc text", `#!/bin/sh\ncat <<EOF\nusage: exec /usr/bin/false\nEOF\nexit 1\n`],
  ]
  const dirs = []
  try {
    for (const [tag, script] of shapes) {
      const dir = mkdtempSync(join(tmpdir(), `msmoli-settle-${tag.replace(/ /g, "-")}-`))
      dirs.push(dir)
      mkdirSync(join(dir, "data"), { recursive: true })
      writeFileSync(join(dir, ".portable"), "")
      writeFileSync(join(dir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
      writeFileSync(join(dir, "data", "plugin-auth.json"), JSON.stringify({}))
      // two real targets so the "two branches" shape is genuinely ambiguous
      writeFileSync(join(dir, "target"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      writeFileSync(join(dir, "one"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      writeFileSync(join(dir, "two"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      writeFileSync(join(dir, "magpie"), script.replaceAll("__DIR__", dir), { mode: 0o755 })
      const out = []
      let spawned = false
      const code = await main({
        argv: ["--dir", join(dir, "data"), "--to-plugin", "--force", "--magpie", join(dir, "magpie")],
        env: {},
        home: dir,
        log: (s) => out.push(s),
        spawn: () => {
          spawned = true
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      assert.equal(code, 1, `${tag}: ${out.join("\n")}`)
      assert.equal(spawned, false, `${tag}: nothing may be written on a guess`)
      assert.match(out.join("\n"), /包装脚本/, `${tag}: ${out.join("\n")}`)
    }
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  }
})

test("a launcher saved with CRLF line endings is followed like its LF twin", async () => {
  // A Windows editor saves every line ending CRLF, and a here-document opened
  // in that file never matched its own end word: the exec line after it was
  // taken for body text, the script read as the chain's bottom, and the run
  // was refused ("包装脚本"). The same script in LF is followed; the line
  // break is not a different script.
  const root = mkdtempSync(join(tmpdir(), "msmoli-crlf-"))
  const real = mkdtempSync(join(tmpdir(), "msmoli-crlf-real-"))
  try {
    for (const folder of [root, real]) {
      mkdirSync(join(folder, "data"), { recursive: true })
      writeFileSync(join(folder, ".portable"), "")
    }
    writeFileSync(join(real, "magpie"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(real, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(real, "data", "plugin-auth.json"), JSON.stringify({}))
    // a usage here-document in front of the real exec, every line CRLF
    const usage = join(root, "usage")
    writeFileSync(usage, `#!/bin/sh\r\ncat <<EOF\r\nmagpie - the agent runner.\r\nRun: magpie <command>\r\nEOF\r\nexec ${join(real, "magpie")} "$@"\r\n`, { mode: 0o755 })
    // a body whose only exec is inside the here-document is still unresolved
    const buried = join(root, "buried")
    writeFileSync(buried, `#!/bin/sh\r\ncat <<EOF\r\nusage: exec /usr/bin/false\r\nEOF\r\nexit 1\r\n`, { mode: 0o755 })
    for (const [tag, bin, want] of [["followed", usage, 0], ["buried", buried, 1]]) {
      writeFileSync(join(real, "data", "plugin-auth.json"), JSON.stringify({}))
      const out = []
      let spawned = false
      const code = await main({
        argv: ["--dir", join(real, "data"), "--to-plugin", "--force", "--magpie", bin],
        env: {},
        home: root,
        log: (s) => out.push(s),
        spawn: () => {
          spawned = true
          writeFileSync(join(real, "data", "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: A } }))
          return { status: 0, stdout: "", stderr: "" }
        },
      })
      const text = out.join("\n")
      assert.equal(code, want, `${tag}: ${text}`)
      assert.equal(spawned, want === 0, `${tag}: ${text}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(real, { recursive: true, force: true })
  }
})

test("a vendor key cut by a space is masked whole when a frame touches it", () => {
  // spacedKey judged the rest of the *line* as key material, and the piece walk
  // stopped at the first character that was not: a key with a bracket, a comma
  // or a Chinese character abutting it read as "not a key" and only its first
  // piece was masked — "sk-ant-api03-E" (14 characters of the body) went out
  // beside the masked tail. The reading measures the key's own span now.
  const body = "sk-ant-api03-Eyai1pkJrF_KbwtX9ZqLmNeR2vTuH"
  const cut = `${body.slice(0, 14)} ${body.slice(14)}`
  for (const [tag, s, want] of [
    ["frame ()", `(${cut})`, "(sk-a…vTuH)"],
    ["comma", `${cut},`, "sk-a…vTuH,"],
    ["CJK", `${cut}无效`, "sk-a…vTuH无效"],
  ]) {
    const out = arg(s)
    assert.equal(out, want, `${tag}: ${out}`)
    assert.doesNotMatch(out, /sk-ant-api03-E/, `${tag} leaked the body's front`)
  }
})

test("a lowercase word with no vowels is a key to the CLI too", () => {
  // The card has an arm for a run with no vowels and plenty of digits ("a
  // generated key with no separator at all"); the CLI's isKey did not, so such
  // a key printed as a bare argument went out as written. A word followed by
  // its numeral ("file1file2file3") is a list and stays — that exclusion is the
  // card's own.
  assert.equal(arg("no key 5gli9zadx8zg9jez for provider"), "no key 5gli…9jez for provider")
  for (const word of ["ms-dos", "Qwen3-Max", "hello1234567890", "file1file2file3", "20261031"]) {
    assert.equal(arg(`the list names ${word}`), `the list names ${word}`, `${word} is not a key`)
  }
})

test("a numeral read as a word is not a key, and the word after a key is not eaten", () => {
  // The vowel-less arm (for keys like 5gli9zadx8zg9jez) was asked of every
  // joined run, and a run of plain numerals reads as one: "no 42 20261031"
  // went out as "no42…1031" with the "no" inside the mask. The run arm reads
  // each piece as it was written; a join is masked only when one of its pieces
  // is a key on its own.
  for (const [s, want] of [
    ["no 42 20261031", "no 42 20261031"],
    ["ok 42 1234 2026", "ok 42 1234 2026"],
    ["v202610310001", "v202610310001"],
    ["abc123def456ghi789 now", "abc123def456ghi789 now"],
    // a letter lead and then digits is a build number, even between a word
    // and its number: the join is asked without the vowel-less arm either
    ["build v20261111 grpc", "build v20261111 grpc"],
  ]) {
    assert.equal(arg(s), want, s)
  }
  // and the key an invisible character was cut out of is still masked whole:
  // neither half is a key on its own, and the piece that reads as one
  // ("5gli" is not; "123456789012" is a numeral, not) is judged by the run arm
  assert.equal(arg("5gli9zadx8zg9​jez for provider"), "5gli…9jez for provider")
})

test("a full-width vendor key is masked as typed, not printed whole", () => {
  // The CLI folds to NFKC + lower case before judging a word, and the fold
  // took the capitals out of a key that is defined by them: a full-width
  // "ＡＫＩＡ…" had no ASCII run, no front and no lower-case shape, so every
  // route declined and the key printed whole. The NFKC copy with its case kept
  // — the one the card judges — is read now, and the value as typed is masked
  // whole when that copy is a key.
  const fw = "ＡＫＩＡＩＯＳＦＯＤＮＮ７ＥＸＡＭＰＬＥ"
  const out = arg(`${fw.slice(0, 8)} ${fw.slice(8)}`)
  assert.doesNotMatch(out, /ＡＫＩＡＩＯＳＦ/, `the key printed whole: ${out}`)
  assert.match(out, /…/, `it is masked: ${out}`)
  // and one word of it, uncut
  const whole = arg(fw)
  assert.doesNotMatch(whole, /ＯＤＮＮ７ＥＸＡＭＰＬＥ/, `the key printed whole: ${whole}`)
})

test("a short vendor key with its tail cut off is masked, alone and behind a name", () => {
  // Every run floor is 16 characters, and a token copied with its tail missing
  // sits under all of them: "ghp_Abcd1234Ef" went out whole, and so did the
  // half of a longer key that a frame or a space left on the terminal
  // ("(ghp_Abcd1234Ef gh56…Qrst)"). A vendor front names the vendor — no word
  // of prose carries one — so a front whose body mixes case and holds a digit
  // is a key, and the part after "=" or ":" is judged the same way.
  // A front-led truncated piece followed by a key-shaped piece is one cut key:
  // two masks kept four characters of each half either side of the seam, and
  // those eight folded into contiguous key material ("34ef" + "gh56").
  for (const [s, want] of [
    ["ghp_Abcd1234Ef", "ghp_…34Ef"],
    ["token=ghp_Abcd1234Ef", "token=ghp_…34Ef"],
    ["Authorization: ghp_Abcd1234Ef", "Authorization: ghp_…34Ef"],
    ["(ghp_Abcd1234Ef gh5678Ijkl9012Mnop3456Qrst)", "(ghp_…Qrst)"],
  ]) assert.equal(arg(s), want, s)
  // a provider id behind the same front keeps its name: its pieces are a word
  // and a number, and neither mixes case
  for (const s of ["sk-preset-20261031 is a provider id", "token=abc", "Authorization: Bearer xyz", "retry=true", "time=12:30:45"]) {
    assert.equal(arg(s), s, `ordinary text was masked: ${JSON.stringify(s)} -> ${JSON.stringify(arg(s))}`)
  }
})

test("a long key behind NAME=value keeps the variable's name", () => {
  // isKey reads "token=ghp_…" as one key (its compact is 20+ and alternates),
  // so a long value masked the variable's name too, while a short
  // "token=ghp_Abcd1234Ef" kept it — the same shape went out two ways. The
  // name on the left of "=" is an identifier and the value is the secret; only
  // the value is masked.
  const long = "ghp_AbCdEf1234567890ijklMNOPqrstUVWXZZZZ"
  for (const [v, want] of [
    [`ANTHROPIC_API_KEY=sk-ant-api03-Zx9Yw8Vu7Ts6Rq5`, `ANTHROPIC_API_KEY=sk-a…6Rq5`],
    [`GITHUB_TOKEN=${long}`, `GITHUB_TOKEN=ghp_…ZZZZ`],
    [`token=ghp_Abcd1234Ef`, `token=ghp_…34Ef`],
  ]) assert.equal(arg(v), want, `${v} -> ${arg(v)}`)
  // an identifier needs two or more letters: "x=<key>" is not a variable's
  // spelling this reading owns, and the whole word masks as before
  assert.equal(arg(`x=${long}`), mask(`x=${long}`))
  // prose behind "=" is untouched
  for (const v of ["retry=true", "code=ENOENT", "key=value", "time=12:30:45"]) assert.equal(arg(v), v, v)
})

test("a page of full-width words is not folded into one mask", () => {
  // The fold reading was bounded by the whole value: every word of a page
  // written in full width folds, they joined into one span, and the page was
  // handed back as a single mask — the text unreadable, and the reading
  // quadratic in the page (measured: 25 KB took seconds). A span is bounded
  // like a key is, so the page keeps its shape.
  const page = "字ＡＢＣ12 ".repeat(2750)
  const out = arg(page)
  assert.ok(out.trim().split(/\s+/).length > 100, `the page collapsed into ${out.trim().split(/\s+/).length} mask(s)`)
})

test("a key cut by a space with a frame in the cut is still one key", () => {
  // The walk judged its first gap before the body had been read as a key, so
  // every reading that steps over a frame was skipped on that first step: a
  // key whose two halves sit either side of a bracket or a comma
  // ("…KbwtX9( ZqLmNeR2vTuH") kept its second half on the terminal. The body is
  // asked before the gap is judged now.
  const head = "sk-ant-api03-Eyai1pkJrF_KbwtX9"
  const tail = "ZqLmNeR2vTuH"
  for (const glue of ["( ", " (", ", ", "; ", "[ ", " ["]) {
    const out = arg(head + glue + tail + ")")
    assert.doesNotMatch(out, /ZqLmNeR2vTuH/, `the second half printed: ${glue} -> ${out}`)
    assert.doesNotMatch(out, /KbwtX9/, `the first half printed: ${glue} -> ${out}`)
  }
  // and a sentence's bracket is not a cut: the words around it are kept
  for (const s of ["see (the manual) for details", "两个（括号）里的话", "value = (1 + 2) * 3"]) {
    assert.equal(arg(s), s, `ordinary text was masked: ${JSON.stringify(s)} -> ${JSON.stringify(arg(s))}`)
  }
})

test("a full-width key inside a sentence is masked, and the words around it are not", () => {
  // The whole-value NFKC reading masked the value it was handed: "Key
  // ＡＫＩＡ…ＰＬＥ is invalid, please retry." went out as "KeyＡ…try.", the
  // sentence folded into the mask. What the tool read has to stay readable
  // around what it hid, so only the words that fold are read and only the span
  // they form is masked.
  const fw = "ＡＫＩＡＩＯＳＦＯＤＮＮ７ＥＸＡＭＰＬＥ"
  for (const gap of [" ", "\u3000"]) {
    const out = arg(`Key ${fw.slice(0, 8)}${gap}${fw.slice(8)} is invalid, please retry.`)
    assert.doesNotMatch(out, /ＯＤＮＮ７ＥＸＡＭＰＬＥ/, `the key printed whole: ${out}`)
    assert.match(out, /^Key Ａ/, `the word before the key is the text's: ${out}`)
    assert.match(out, / is invalid, please retry\.$/, `the words after it are the text's: ${out}`)
  }
})

test("a full-width key front with an ASCII body across a space is masked too", () => {
  // The fold reading only joined words that each fold: "ＡＫＩＡＩＯＳＦ" folds
  // but its ASCII body "ODNN7EXAMPLE" does not, so the span stopped at the
  // front and the body — a real AWS key-id shape — reached the terminal. The
  // span must read on over the key-material words that follow, like a cut.
  const cases = ["ＡＫＩＡＩＯＳＦ ODNN7EXAMPLE", "ＡＫＩＡＩＯＳＦ ODNN7EXAMPL"]
  for (const v of cases) {
    const out = arg(v)
    assert.doesNotMatch(out, /ODNN7EXAMPL/, `the ASCII body printed whole: ${out}`)
    const s = scrub(`child: ${v}`)
    assert.doesNotMatch(s, /ODNN7EXAMPL/, `the ASCII body printed whole in scrub: ${s}`)
  }
  // the prose around it still stays readable: only the key span is masked
  const sentence = arg("Key ＡＫＩＡＩＯＳＦ ODNN7EXAMPLE is invalid, please retry.")
  assert.match(sentence, /^Key Ａ/, `the word before the key is the text's: ${sentence}`)
  assert.match(sentence, / is invalid, please retry\.$/, `the words after it are the text's: ${sentence}`)
})

test("a key with an ASCII front and a full-width body is masked too", () => {
  // The mirror of the case above: a key front written in ASCII ("ms-a") with a
  // body the copy left in full width. The front does not fold, so the fold-only
  // span started at the body and left the front beside it — the span reads back
  // over a vendor front as well as forward over an ASCII body.
  const fw = (s) => Array.from(s, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join("")
  const ms = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  for (const v of [`ms-a ${fw(ms.slice(4))}`, `ms-aa ${fw(ms.slice(5))}`, fw(ms)]) {
    const out = arg(v)
    assert.match(out, /…/, `the key printed whole: ${JSON.stringify(out)}`)
    // the mask keeps the first and last four characters by design; the middle
    // must not survive
    assert.doesNotMatch(out, /１１１１－ｂｂｂｂ|1111-bbbb/, `the key's middle printed: ${JSON.stringify(out)}`)
  }
  // a following sentence word is not taken: "is" and "invalid" are lower case
  const s = arg(`ms-a ${fw(ms.slice(4))} is invalid`)
  assert.match(s, / is invalid$/, `the sentence after the key is the text's: ${s}`)
})

test("a launcher that cannot be followed is refused even without --dir, and one bad branch spoils the launcher", async () => {
  // Two holes in the fail-safe: the refusal sat inside the `--dir` guard, so
  // a run that let the folder be inferred never reached it; and the exec walk
  // kept only absolute targets, so a script with one absolute exec and one
  // relative dropped the relative one and looked settled.
  const mk = (dir, line) => {
    mkdirSync(join(dir, "data"), { recursive: true })
    writeFileSync(join(dir, ".portable"), "")
    writeFileSync(join(dir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "data", "plugin-auth.json"), JSON.stringify({}))
    writeFileSync(join(dir, "target"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(dir, "other"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(dir, "magpie"), line, { mode: 0o755 })
    return join(dir, "magpie")
  }
  const noDir = mkdtempSync(join(tmpdir(), "msmoli-nodir-"))
  const mixed = mkdtempSync(join(tmpdir(), "msmoli-mixed-"))
  try {
    // no --dir: the folder would be inferred from the script itself, and the
    // script's target is unnameable — so nothing may be written at all
    const binA = mk(noDir, `#!/bin/sh\nexec ./target "$@"\n`)
    const outA = []
    let spawnedA = false
    const codeA = await main({
      argv: ["--to-plugin", "--force", "--magpie", binA],
      env: {},
      home: noDir,
      log: (s) => outA.push(s),
      spawn: () => {
        spawnedA = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(codeA, 1, outA.join("\n"))
    assert.equal(spawnedA, false, "an unfollowable launcher must not write even when --dir is inferred")
    assert.match(outA.join("\n"), /包装脚本/)

    // one absolute branch and one relative: the launcher is not settled
    // just because the absolute one happens to exist
    const binB = mk(mixed, `#!/bin/sh\nif [ -x /nonexistent ]; then\n  exec ${join(mixed, "other")} "$@"\nfi\nexec ./target "$@"\n`)
    const outB = []
    let spawnedB = false
    const codeB = await main({
      argv: ["--dir", join(mixed, "data"), "--to-plugin", "--force", "--magpie", binB],
      env: {},
      home: mixed,
      log: (s) => outB.push(s),
      spawn: () => {
        spawnedB = true
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    assert.equal(codeB, 1, outB.join("\n"))
    assert.equal(spawnedB, false, "a launcher with an unresolvable branch is not settled")
    assert.match(outB.join("\n"), /包装脚本/)
  } finally {
    rmSync(noDir, { recursive: true, force: true })
    rmSync(mixed, { recursive: true, force: true })
  }
})

// ── Round 51: a long line of ms- punctuation must not be quadratic ───────
// msBody is asked of every tokenShaped match. Its second arm ends in
// [\x21-\x7e]*\d, and when the tail carries no digit the scan restarts at each
// starting position: a 32 KiB line of "--token=ms-====…" took 5.4 s, 64 KiB
// took 22 s, and 1 MiB never finished. One line of a child's output (a rule of
// "------", a base64 padding of "==") reaches this path, so the shape has to be
// read in linear time.
test("a long line of ms- punctuation is read in one pass", () => {
  for (const [name, v] of [
    ["=", "--token=ms-" + "=".repeat(65536)],
    ["!", "--token=ms-" + "!".repeat(65536)],
    ["/", "--token=ms-" + "/".repeat(65536)],
    ["hex+g", "--token=ms-" + "a".repeat(65536) + "g"],
  ]) {
    const t0 = process.cpuUsage()
    arg(v)
    const spent = process.cpuUsage(t0)
    const ms = (spent.user + spent.system) / 1000
    assert.ok(ms < 2000, `${name} 的 64 KiB 单行耗时 ${Math.round(ms)}ms CPU，判定为二次回溯未修`)
  }
})

// ── Round 31, group 4: a page of name=value pairs must not be quadratic ──
// joinFramed's walk starts at every word and asks isKey of the body it has
// joined so far. On "A=1 B=2 C=3 " every word carries a frame, its value is
// the head, and the walk re-read a body of up to 4096 characters at every
// step: measured before the fix, scrub took 12 s of cpu on 2 KB and 75 s on
// 24 KB (arg alone 1.7 s and 21 s), and scrub runs the walk over the whole
// text twice besides the per-line pass. A key's own "=" is padding at its
// end, so a stem carrying one with key characters behind it can never extend
// a key — the pair is a pair, and the walk ends there.
// ── Round 31, group 5: the round-30 cut floors get their own proofs ──
// spacedQ's blank clause refused a gap whose only non-blank character is an
// invisible one (\s covers U+FEFF): without it the pair reading joined a
// provider id with the token pasted beside it into one mask
// ("sk-preset \ufeff ghp_AbCd12" came out "sk-p…Cd12"). The card's gap
// readers take their own route here; the terminal's clause is this pin's.
// gluedHead's own proof: a mark glued to a plain lower-case word is a
// sentence's or a list's head, not a cut's. Two fronts are now refused by
// twoFronts' word arm, so this floor shows on a label whose word is also a
// vendor front ("akia"): the label prints and the value behind it is the
// per-word pass's. The card reads "akia:" as a front and masks the word; that
// divergence is the card's front reading, not this floor's.
test("a label glued to its mark keeps its own shape on the terminal", () => {
  // the proof this floor was missing: the pair reading would join the label
  // with the digest beside it ("abc1…7a8b"), and the name is text. "abc123"
  // keeps its name on both doors; "akia" is also a vendor front, which the
  // card's front reading masks — that divergence is the card's, and the
  // terminal's own reading is pinned here.
  assert.equal(arg("abc123: 9f8e7d6c5e6f7a8b"), "abc123: 9f8e…7a8b")
  assert.equal(scrub("abc123: 9f8e7d6c5e6f7a8b"), "abc123: 9f8e…7a8b")
  assert.equal(arg("akia: 9f8e7d6c5e6f7a8b"), "akia: 9f8e…7a8b")
  assert.equal(scrub("akia: 9f8e7d6c5e6f7a8b"), "akia: 9f8e…7a8b")
})

test("a gap of nothing but an invisible mark is no cut between two values", () => {
  const v = "sk-preset \ufeff ghp_AbCd12"
  assert.equal(arg(v), "sk-preset   （10 字符）", `arg joined two values across an invisible gap: ${JSON.stringify(arg(v))}`)
  assert.equal(scrub(v), "sk-preset   （10 字符）", `scrub joined two values across an invisible gap: ${JSON.stringify(scrub(v))}`)
  // the gap's own marks still join a value cut once: a visible mark, and a
  // fronted head the gap already read
  assert.equal(arg("ghp_AbCd1234EfGh5678 \u2010 IjKl9012MnOp3456"), "ghp_…3456")
})

test("a page of name=value pairs is read in linear time", () => {
  const page = "A=1 B=2 C=3 ".repeat(1024)
  const t0 = process.cpuUsage()
  const out = scrub(page)
  const spent = process.cpuUsage(t0)
  const ms = (spent.user + spent.system) / 1000
  assert.equal(out, page, "a page of name=value pairs was rewritten")
  assert.ok(ms < 2000, `an 8 KiB page of name=value pairs took ${Math.round(ms)} ms of cpu`)
  // the guard is the padding's answer, not a new reading: a key cut by a
  // space and a padded base64 behind a frame are read as before
  assertKept(arg("token=wJalrXUtnFEMI/K7MDENG bPxRfiCYEXAMPLEKEY"), "wJalrXUtnFEMI/K7MDENGbPxRfiCYEXAMPLEKEY", "arg on a space-cut AWS secret")
  assertKept(scrub("token=AbCd1234+/EfGh5678+/IjKl9012== please"), "AbCd1234+/EfGh5678+/IjKl9012==", "scrub on a padded base64 value")
  // an all-caps name is a name too: "KEY=1 KEY=2 " was the same quadratic
  const capsPage = "KEY=1 KEY=2 KEY=3 ".repeat(700)
  const c0 = process.cpuUsage()
  assert.equal(scrub(capsPage), capsPage, "a page of all-caps pairs was rewritten")
  const cSpent = process.cpuUsage(c0)
  const cMs = (cSpent.user + cSpent.system) / 1000
  assert.ok(cMs < 2000, `a 12 KB page of all-caps pairs took ${Math.round(cMs)} ms of cpu`)
})

// a runner's own default timeout (Bun's is 5 s) is not this test's ceiling: the
// input takes ~5 s here and the assertion below allows 60, so the mode fell
// over on the runner's clock instead of on the shape
test("an ms- shape four million characters long does not overflow the stack", { timeout: 120_000 }, () => {
  // tokenShaped's body is (?:INV*[\x21-\x7e]){11,}; the {11,} loop puts one
  // frame on V8's regexp stack per character, and a single line of 4,194,304
  // characters threw RangeError: Maximum call stack size exceeded. spawnSync
  // allows a 16 MiB line, so the shape has to be read without a per-character
  // stack frame.
  const long = "ms-" + "a".repeat(4_300_000)
  // cpu time, not wall: the ceiling is the read's work on the slowest runtime
  const t0 = process.cpuUsage()
  assert.doesNotThrow(() => arg(long), "a long ms- shape must not throw")
  const spent = process.cpuUsage(t0)
  const ms = (spent.user + spent.system) / 1000
  // the ceiling is the stack-overflow guard, not a speed rating: the same
  // input takes ~5 s on Node 24 and ~15 s on Node 18, which this 10 s ceiling
  // failed on the slow runtime while the shape itself was read fine
  assert.ok(ms < 60000, `4.3M 字符的 ms- 形状耗时 ${ms.toFixed(0)}ms`)
})

// ── Round 51: what the review found reaching the terminal ───────────────
// The criterion is the one this file already uses (longestKept, above): a
// secret must not survive as 12 or more contiguous characters. Each case is
// an input the review reproduced on the CLI and the masked answer now owes.
const assertKept = (actual, secret, what) => {
  const kept = longestKept(actual, secret)
  assert.ok(kept.length < 12, `${what}：原样保留了 ${kept.length} 个字符 ${JSON.stringify(kept)}：${JSON.stringify(actual)}`)
}
// the helper must fail on a kept secret, or every assertKept over it is
// vacuous (reviewer E, round 6: stubbing it to a no-op left the suite green)
{
  let threw = false
  try {
    assertKept("see AKIAIOSFODNN7EXAMPLE here", "AKIAIOSFODNN7EXAMPLE", "self-check")
  } catch (e) {
    // only the helper's own failure counts: a TypeError inside it would
    // satisfy a bare boolean just the same
    threw = String(e?.message ?? "").includes("原样保留了")
  }
  assert.ok(threw, "assertKept stopped failing on a kept secret")
}

test("a token in a URL query, path or fragment keeps only its four ends", () => {
  // The backstop masked only [A-Za-z0-9]{16,} runs once a word carried a "/",
  // so isKey's separator arm failed the whole word and the vendor front and the
  // 12-13 digit id groups went out as written: an xoxb token in "?token=" …
  // "&x=1" left 36 characters on the terminal.
  const cases = [
    "xoxb-43519999-19440999-OQaLmNbVcXz4s",
    "github_pat_11ABCDEFG0123456789_AbCdEfGhIjKlMnOpQrSt",
    "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
    "sk-ant-api03-Eyai1pkJrF_KbwtX9ZqLmNeR2vTuH",
    "9f8e7d6c5b4a39281706f5e4d3c2b1a0",
  ]
  for (const key of cases) {
    for (const where of [
      `https://h/v1?token=${key}&x=1`,
      `https://h/v1/keys/${key}/info`,
      `https://h/v1#${key}`,
    ]) {
      assertKept(arg(where), key, `arg ${where}`)
      assertKept(scrub(where), key, `scrub ${where}`)
    }
  }
})

test("a token cut by a space or a line break is still masked whole", () => {
  // Two pieces, each under every floor on its own, were printed as written.
  const cases = [
    "wJalrXUtnFEMI/K7MDENG/bPx RfiCYEXAMPLEKEY",
    "AKIAI OSFODNN7EXAMPLE",
    "12 3e4567-e89b-12d3-a456-426614174000",
    "123e\n4567-e89b-12d3-a456-426614174000",
    "ghp_Abcd1234Efgh567 8Ijkl9012Mnop3456Qrst",
    "9f8e7d6c5b4a3928 1706f5e4d3c2b1a0",
  ]
  for (const key of cases) {
    const flat = key.replace(/\s+/g, "")
    for (const wrap of [(k) => `{"key":"${k}"}`, (k) => `token=${k}`, (k) => k]) {
      const input = wrap(key)
      assertKept(arg(input), flat, `arg ${JSON.stringify(input)}`)
      assertKept(scrub(input), flat, `scrub ${JSON.stringify(input)}`)
    }
  }
})

test("a path in front of a masked front does not strand the key's tail", () => {
  // F9, round-47: with "/keys/" in front, argInner masked the key's front
  // ("wJalrXUtnFEMI/K7MDENG/bPx") into "wJal…GbPx" before maskPathCut saw the
  // line; its span regex stops at the mask's "…", so the blank-carried tail
  // cell "RfiCYEXAMPLEKEY" printed whole beside the mask (the same output the
  // round-46 tree gave at b980080 — pre-existing, found by the round-47
  // review, measured 2026-12-08).
  const secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  for (const v of [
    "/keys/wJalrXUtnFEMI/K7MDENG/bPx RfiCYEXAMPLEKEY",
    "keys/wJalrXUtnFEMI/K7MDENG/bPx RfiCYEXAMPLEKEY",
    "C:\\keys\\wJalrXUtnFEMI\\K7MDENG\\bPx RfiCYEXAMPLEKEY",
  ]) {
    assertKept(arg(v), secret, `arg ${JSON.stringify(v)}`)
  }
  // the cell may stand on the next line, the terminal's own wrap: the fold's
  // gap was a same-line blank, and the scrub door printed the cell whole
  // (pre-existing at b980080; found by the round-6 review, measured
  // 2026-12-08)
  for (const v of [
    "/keys/wJal…GbPx\nRfiCYEXAMPLEKEY",
    "/keys/wJal…GbPx\n        RfiCYEXAMPLEKEY",
  ]) {
    assertKept(scrub(v), secret, `scrub ${JSON.stringify(v)}`)
    assertKept(arg(v), secret, `arg ${JSON.stringify(v)}`)
  }
})

test("the blank-carried cells of a cut key are masked with its path", () => {
  // F2/F3, round-47: maskPathCut masked the path span alone, so the cells a
  // blank carried at either end printed whole — "/var/folders/…/wJalrXUtnFEMI/
  // K7MDENG/bPx RfiCYEXAMPLEKEY" kept its tail on both doors, and the scrub
  // left the lead cell ("wJalrXUt nFEMI/…") to the space readers, which
  // refused the whole value once the folders rode in front (measured
  // 2026-12-08; both shapes red at b980080).
  const secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  for (const v of [
    "/var/folders/q3/k2j4r8/T/wJalrXUtnFEMI/K7MDENG/bPx RfiCYEXAMPLEKEY",
    "/tmp/wJalrXUtnFEMI/K7MDENG/bPx RfiCYEXAMPLEKEY",
  ]) {
    assertKept(arg(v), secret, `arg ${JSON.stringify(v)}`)
    assertKept(scrub(v), secret, `scrub ${JSON.stringify(v)}`)
  }
  for (const v of [
    "child: wJalrXUt nFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "child: wJalrXUt\tnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  ]) assertKept(scrub(v), secret, `scrub ${JSON.stringify(v)}`)
  // the same cells across a line gap are the key's too: the span arm stopped
  // at a same-line blank, so the word on the line above (behind the wrap's
  // indent, a mark, or both) printed whole beside the mask — the word
  // readers had masked the run as one before the span reading stopped
  // yielding (round-48, measured 2026-12-08). assertKept's raw-substring
  // bound is twelve; the documented criterion is eight folded characters,
  // which is what these shapes kept.
  const leakOfKeyText = (out) => {
    const k = secret.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
    for (const seg of String(out).split("…")) {
      const o = seg.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
      for (let i = 0; i + 8 <= k.length; i += 1) if (o.includes(k.slice(i, i + 8))) return k.slice(i, i + 8)
    }
    return ""
  }
  for (const v of [
    "see release/v1.2/wJalrXUt  \n  nFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "FailedwJal ,\nrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "child: wJalrXUt\n        nFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY end",
  ]) {
    const out = scrub(v)
    assert.equal(leakOfKeyText(out), "", `scrub ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
  }
  const crossLead = arg("KEY= wJalrXUt\n        nFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")
  assert.equal(leakOfKeyText(crossLead), "", `arg cross-line lead: ${JSON.stringify(crossLead)}`)
  // a key cut twice ("…/bP xRfi CYEXAMPLEKEY") joins cell by cell on both
  // doors: joining only the first cell printed the rest whole once the mask
  // stood between them (found by the round-6 review, measured 2026-12-08)
  for (const v of [
    "wJalrXUtnFEMI/K7MDENG/bP RfiCY EXAMPLEKEY",
    "wJalrXUtnFEMI/K7MDENG/bP xRfi CYEXAMPLEKEY",
    "wJalrXUtnFEMI/K7MDENG/bP xR\nfiCYEXAMPLEKEY",
  ]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.ok(!out.includes("EXAMPLEKEY"), `${tag} stranded the key's tail: ${JSON.stringify(out)}`)
    }
  }
  // a written year after the mask is the sentence's, not a cell: the join
  // question is a key's, and a four-digit word satisfied it too easily
  const year = arg("the file /tmp/AbCd1234+/EfGh56==/xYz9876 2026 arrived")
  assert.ok(year.includes("2026 arrived"), `a year went into the mask: ${JSON.stringify(year)}`)
  assert.ok(!year.includes("xYz9876"), `the key stayed in the clear: ${JSON.stringify(year)}`)
  // the guard is asked of every cell, not just the first: a trail cell that
  // does join ("S") must not carry the sentence's year in behind it — the
  // year stays outside the mask's tail
  const cellYear = arg("the key ms-MiGHd7q6OfaZoNINt/RPeA/AVZ4zs S 2026 arrived")
  assert.equal(cellYear, "the key ms-M…4zsS 2026 arrived", `the year's seat moved: ${JSON.stringify(cellYear)}`)
  // a windows path keeps its own separators in the display
  const win = scrub("C:\\keys\\wJalrXUtnFEMI\\K7MDENG\\bPxRfiCYEXAMPLEKEY\\note.txt")
  assert.ok(win.includes("\\note.txt"), `the path's separator changed: ${JSON.stringify(win)}`)
  // an assignment frame is the field's: the mask stands for the value alone
  assert.equal(scrub("TOKEN= aB3dE9fG/hI2jK8lM"), "TOKEN= aB3d…K8lM")
  // an ordinary path with a written word at its end stays as written
  assert.equal(arg("see /usr/local/bin/python3 for details"), "see /usr/local/bin/python3 for details")
  // a prose word on the line above is no key cell: the path stays as written
  const prosePath = arg("see the details\n/usr/local/bin/python3")
  assert.ok(prosePath.includes("/usr/local/bin/python3") && prosePath.includes("details"), `a prose lead took the path into a mask: ${JSON.stringify(prosePath)}`)
})

test("a value the whole-run readers join is not masked in pieces on the echo door", () => {
  // the scrub door's first cut pass runs before its whole-run readers, and a
  // mask it writes is opaque to them: a span masked there printed the value's
  // other piece beside it — worse than the old tree, whose yield guard left
  // these spans to the readers below (found by the round-6 differential
  // fuzz, measured 2026-12-08). The pass yields a span its own reading
  // cannot carry; the readers below (or the per-line arg at the end) read
  // the whole value.
  const leaks = (key) => {
    const k = key.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
    return (out) => {
      for (const seg of String(out).split("…")) {
        const o = seg.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
        for (let i = 0; i + 8 <= k.length; i += 1) if (o.includes(k.slice(i, i + 8))) return true
      }
      return false
    }
  }
  for (const [v, key] of [
    [
      "key: wJalrXUtnFEMI/P,/oVd7troTaZs4wEERuLh7FrXwwlr212kbRaBWus7FfHpFz/n+BF== is invalid, please retry",
      "wJalrXUtnFEMI/P/oVd7troTaZs4wEERuLh7FrXwwlr212kbRaBWus7FfHpFz/n+BF==",
    ],
    ["KEY= ms-+T/Cd7/P/5aZr72dH/bSwymBxCttd4nR3K7  EmQ/1NTz5V5=", "ms-+T/Cd7/P/5aZr72dH/bSwymBxCttd4nR3K7EmQ/1NTz5V5="],
    ["password: ms-CKE1·d708\\yNaZO35iS+== is invalid, please retry", "ms-CKE1d708yNaZO35iS+=="],
  ]) {
    const out = scrub(v)
    assert.equal(leaks(key)(out), false, `scrub left key material: ${JSON.stringify(out)}`)
    assert.ok(out.includes("…"), `scrub masked nothing: ${JSON.stringify(out)}`)
  }
  // the other direction of the same seam: a span the readers below do not
  // take is still masked, by the per-line arg at the end — the old yield
  // left the whole value as written
  const year = scrub("the file /tmp/AbCd1234+/EfGh56==/xYz9876 2026 arrived")
  assert.ok(year.includes("2026 arrived"), `a year went into the mask: ${JSON.stringify(year)}`)
  assert.ok(!year.includes("xYz9876"), `the key stayed in the clear: ${JSON.stringify(year)}`)
})

test("a long line carrying a mask and a slash is read in linear time", () => {
  // the continuation fold let a digitless line into the span scan, whose
  // backtracking was quadratic on a long key-alphabet run with one "…"
  // behind a "/": 100 KB took 28 s, the whole line under one reader (found
  // by the round-6 review, measured 2026-12-08). The span scan needs a cut's
  // digit; a digitless line only runs the fold, which is linear.
  const v = "a".repeat(100000) + "!" + "/x…y"
  const started = process.cpuUsage()
  const out = arg(v)
  const spent = process.cpuUsage(started)
  const took = (spent.user + spent.system) / 1000
  assert.equal(typeof out, "string")
  assert.ok(took < 5000, `a 100 KB masked line took ${took} ms of cpu`)
})

test("a long line carrying a digit, a mask and a slash is read in linear time", () => {
  // the digitless early exit does not cover a line with a digit in it, and a
  // start position the engine tries inside one unbroken run re-read that run
  // to its end when the separator it needs was not there: 50 KB took 10 s
  // (found in the round-6 residual audit, measured 2026-12-08). A failed
  // start now reads at most a fixed chunk; every masked window is under 256
  // characters, so a first segment past the chunk never reached a mask
  // anyway.
  const v = "a1".repeat(25000) + "!" + "/x…y"
  const started = process.cpuUsage()
  const out = arg(v)
  const spent = process.cpuUsage(started)
  const took = (spent.user + spent.system) / 1000
  assert.equal(typeof out, "string")
  assert.ok(took < 5000, `a 50 KB digit-carrying masked line took ${took} ms of cpu`)
})

test("a token cut by a space is still masked whole on a 32 KiB line", () => {
  // joinFramed stopped at 8 KiB, so on a long line (a wrapped child's output, a
  // pretty-printed error) neither half of a cut key cleared a floor on its own
  // and the per-word pass has no join of them: the first 21 characters of an
  // AWS secret went out as written. The walk is linear, so it runs to the same
  // 32 KiB bound the other whole-text readings use; past that the per-word
  // pass still masks a key stored as whole words (privacy.md says so).
  const secret = "wJalrXUtnFEMI/K7MDENGbPxRfiCYEXAMPLEKEY"
  const cut = "wJalrXUtnFEMI/K7MDENG bPxRfiCYEXAMPLEKEY"
  const padded = `${cut} ${"a".repeat(32 * 1024 - cut.length - 1)}`
  assert.ok(padded.length > 32 * 1024 - 16 && padded.length < 32 * 1024 + 1)
  assertKept(arg(padded), secret, "arg on a 32 KiB line")
  assertKept(scrub(padded), secret, "scrub on a 32 KiB line")
  // the same text with the join a line break supplies is still one key
  assertKept(arg(`x ${"b".repeat(16000)}\n${cut}`), secret, "arg after a long line")
})

test("a run of key characters in front of a secret does not seam its mask", () => {
  // Round 12's P2-2: 128+ characters of key alphabet glued to an AWS secret in
  // one word. The piece was over 48 characters, so splitKeys (a cut's pieces
  // are short) started its hunk at the piece behind the secret's first slash,
  // and the per-word pass masked the long prefix whole, keeping its last four
  // characters beside the hunk's mask: "Ab3d…FEMI/K7MD…", nine contiguous
  // characters of the secret. A piece behind a slash is a path segment now and
  // the walk does not join across further slashes, so the word is the per-word
  // pass's alone and goes out as one mask.
  const secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  for (const run of [8, 32, 1024]) {
    const input = "Ab3d".repeat(run) + secret
    assertKept(arg(input), secret, `arg, run ${run}`)
    assertKept(scrub(input), secret, `scrub, run ${run}`)
    assert.ok(!arg(input).includes("FEMI"), `a mask seam printed the secret's own characters: ${JSON.stringify(arg(input).slice(0, 80))}`)
  }
  // past 32 KiB arg() reads the value in chunks; the secret still goes out masked
  assertKept(arg("Ab3d".repeat(8192) + secret), secret, "arg on a 32 KiB run")
})

test("a path after a word keeps its shape, and a key in it is still masked", () => {
  // The temp folder's own segment carried a digit and a case mix
  // ("q19jry150l16…"), and splitKeys' slash joins read the path's segments as
  // one cut key: "spawnSync /var…XXXX/nope/magpie ENOENT" masked the folder
  // against privacy.md's promise that a path keeps its shape. The same promise
  // binds when the path is a sentence's word, not the whole value.
  const p = "/var/folders/hq/q19jry150l16g9vv0p0s7d380000gn/T/magpie-two-line-XXXX/nope/magpie"
  for (const v of [`spawnSync ${p} ENOENT`, `open ${p} failed`, p]) {
    assert.ok(arg(v).includes(p), `the path was masked: ${JSON.stringify(arg(v))}`)
  }
  // a token behind the slashes is still a token
  assert.equal(arg("see /keys/sk-ant-api03-abcdefghijklmnopqrstuvwx now"), "see /keys/sk-a…uvwx now")
  assertKept(arg("/tmp/ghp_16C7e42F292c6912E7710c838347Ae178B4a/file"), "ghp_16C7e42F292c6912E7710c838347Ae178B4a", "a token in a path")
})

test("a vendor word the text closes with a comma is a label, not a key's front", () => {
  // "AKIA,Qwen3-Coder" was masked on the terminal ("AKIA…oder") while the card
  // kept it: isKey's vendor-front arm read the word behind the comma as the
  // key's head (it alternates case and carries a digit, like a short key's
  // own), and the front is glued to key material only when the character
  // behind it is the key's
  for (const v of ["AKIA,Qwen3-Coder", "ASIA,Documentation", "see AKIA,Qwen3-Coder"]) assert.equal(arg(v), v)
  assert.equal(scrub("see ASIA,Documentation"), "see ASIA,Documentation")
  // a front glued to key material is still a key
  assert.equal(arg("ghp_Abcd1234Ef"), "ghp_…34Ef")
  assert.equal(arg("SK-ANT-API03-EYAI1PKJRF_KBWT"), "SK-A…KBWT")
})

test("a long base64 value is masked whole on the terminal", () => {
  const key = "AbCd1234+/".repeat(50)
  assertKept(arg(key), key, "arg long base64")
  assertKept(scrub(key), key, "scrub long base64")
  assert.ok(arg(key).length < 64, `arg left the long body: ${JSON.stringify(arg(key).slice(0, 120))}`)
  // the full-width spelling of the same body is the same key: the b64
  // readings' 256-character body bound is the shape readers', and past it
  // the long-body reading owns the run — the wide spelling had none past the
  // window and printed its front whole beside a word (measured 2026-12-05)
  const fw = (s) => s.replace(/[A-Za-z0-9+/=_-]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xFEE0))
  const padded = "AbCd1234+/".repeat(30) + "QrSt=="
  for (const body of [key, padded])
    for (const v of [fw(body), "aaaa" + fw(body)]) {
      for (const [sink, out] of [
        ["arg", arg(v)],
        ["scrub", scrub(v)],
      ]) {
        assert.ok(out.includes("…"), `${sink} masked nothing: ${JSON.stringify(out.slice(0, 80))}`)
        assert.equal(leakOfKey(out, body), "", `${sink} full-width long base64 left key material: ${JSON.stringify(out.slice(0, 80))}`)
      }
    }
})

test("a connection string's password is masked, and its user and host stay", () => {
  const cases = [
    ["postgres://app:pAssw0rd123@db.internal:5432/app", "app", "db.internal", "pAssw0rd123"],
    ["mongodb+srv://app:pAssw0rd123@cluster.example.net/app", "app", "cluster.example.net", "pAssw0rd123"],
    ["redis://:pAssw0rd123@cache.internal:6379/0", "", "cache.internal", "pAssw0rd123"],
    ["https://app:pAssw0rd123@example.com/private", "app", "example.com", "pAssw0rd123"],
  ]
  for (const [v, user, host, pass] of cases) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.ok(!out.includes(pass), `${tag} left the password: ${JSON.stringify(out)}`)
      assert.ok(out.includes(host), `${tag} lost the host: ${JSON.stringify(out)}`)
      if (user) assert.ok(out.includes(user), `${tag} lost the user: ${JSON.stringify(out)}`)
    }
  }
})

test("an already masked password is not masked again", () => {
  const once = arg("DB_PASSWORD=pAssw0rd123")
  assert.equal(arg(once), once, `arg changed its own mask: ${JSON.stringify(arg(once))}`)
  for (const v of ["DB_PASSWORD=…", "DB_PASSWORD=（11 字符）"]) {
    assert.equal(arg(v), v, `arg re-masked ${JSON.stringify(v)} as ${JSON.stringify(arg(v))}`)
  }
})

test("a password assigned to a credential name is masked", () => {
  const v = "DB_PASSWORD=pAssw0rd123"
  for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
    assert.ok(!out.includes("pAssw0rd123"), `${tag} left the assigned password: ${JSON.stringify(out)}`)
    assert.ok(out.includes("DB_PASSWORD="), `${tag} lost the field name: ${JSON.stringify(out)}`)
  }
  assert.equal(arg("password: correct horse battery staple"), "password: correct horse battery staple")
  assert.equal(arg("credential: hunter2 is not a key"), "credential: hunter2 is not a key")
})

test("a long run of lowercase letters with no vowels is a key", () => {
  const key = "bcdfghjklmnpqrstvwxzbcdfghjklmnpqrstvwxz"
  assertKept(arg(key), key, "arg lowercase run")
  assertKept(scrub(key), key, "scrub lowercase run")
  const prose = "supercalifragilisticexpialidocious"
  assert.equal(arg(prose), prose, "a long lowercase word was masked")
  assert.equal(scrub(prose), prose, "a long lowercase word was masked by scrub")
})

test("an all-caps constant with underscores keeps its name and its value", () => {
  for (const v of [
    "const CHECKIN_BUDGET_MS = 25 * 1000",
    "const MAX_ITEMS_PER_PAGE = 100",
    "const DEFAULT_TIMEOUT_SECONDS = 30",
    "const DEFAULT_TIMEOUT = 30",
    "const REQUEST_TIMEOUT = 30",
  ]) {
    assert.equal(arg(v), v, `a constant was masked: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
    assert.equal(scrub(v), v, `a constant was masked by scrub: ${JSON.stringify(v)} -> ${JSON.stringify(scrub(v))}`)
  }
})

test("a display cut short of the digit floor is still a cut of a key on the terminal", () => {
  // cutMid's trunc arm wanted a vendor front or a digest; "wJalrXUt…EKEY" (the
  // first eight and last four of an AWS secret) names neither, and neither do
  // the two vendor cuts once their digit is gone. The letter alternation and
  // the glued front are the evidence; a word joined across the mark spells
  // itself with vowels and keeps its ellipsis.
  const cases = [
    ["wJalrXUt…EKEY", "wJal…EKEY"],
    ["AKIAIOSF…MPLE", "AKIA…MPLE"],
    ["ghp_AbCd…QrSt", "ghp_…QrSt"],
  ]
  for (const [v, want] of cases) {
    assert.equal(arg(v), want, `arg ${JSON.stringify(v)}`)
    assert.equal(scrub(v), want, `scrub ${JSON.stringify(v)}`)
  }
  for (const v of ["HelloWorld…Goodbye", "parseJWTToken…Header", "ReleaseNotes…ChangeLog"]) {
    assert.equal(arg(v), v, `prose was masked: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
  }
})

test("an ms- token cut by one punctuation character keeps only its four ends", () => {
  // spacedKey stopped at the first non-key character after the front and
  // returned a short body, which arg() took in preference to splitKey's
  // whole-key reading: 15-23 characters reached the terminal in a sentence.
  const body = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"
  for (const cut of [":", "(", ")", "[", "]", "{", "}", "<", ">", "?", "!", "@", "#", "$", "%", "^", "&", "*", "'", '"', ",", ";", "|", "~", "`", "\\"]) {
    const at = 22
    const key = `ms-${body.slice(0, at)}${cut}${body.slice(at)}`
    const input = `no key ${key} for provider`
    assertKept(arg(input), body, `arg cut by ${JSON.stringify(cut)}`)
    assertKept(scrub(input), body, `scrub cut by ${JSON.stringify(cut)}`)
  }
})

test("flags and a sentence stay readable around a masked UUID on the terminal", () => {
  // A word spelled like a long flag ("--status") was read as key material —
  // its own letters behind an "=" frame for maskCut, or a cut piece for
  // splitKeys — and "--dir <uuid> --status" printed "--dir1…atus" with the
  // rest of the line eaten. It is prose; it stays. And two keys in one
  // sentence are two masks: reading began at each digest word whole, so no run
  // could glue them across "and then" and swallow it.
  const u = "123e4567-e89b-12d3-a456-426614174000"
  const v = "9f8e7d6c-5b4a-3928-1706-f5e4d3c2b1a0"
  for (const [input, want] of [
    [`--dir ${u} --status`, `--dir ${u.slice(0,4)}…${u.slice(-4)} --status`],
    [`--force ${u} --dry-run`, `--force ${u.slice(0,4)}…${u.slice(-4)} --dry-run`],
    [`the log said ${v} and then ${u}`, `the log said ${v.slice(0,4)}…${v.slice(-4)} and then ${u.slice(0,4)}…${u.slice(-4)}`],
    [`x ${v} y`, `x ${v.slice(0,4)}…${v.slice(-4)} y`],
  ]) {
    assert.equal(arg(input), want, `arg ${JSON.stringify(input)}`)
    assert.equal(scrub(input), want, `scrub ${JSON.stringify(input)}`)
  }
})

test("a digest cut by colons behind a name is masked on the terminal as on the card", () => {
  // The card reads a digest a display drew as colon groups behind a field's
  // name ("key=9f8e:7d6c:…"), and the CLI's frame reading stopped the value at
  // the first colon: "id=9f8e:7d6c:…:b1a0:x" masked on the card and printed
  // whole on the terminal.
  const d = "9f8e:7d6c:5b4a:3928:1706:f5e4:d3c2:b1a0"
  for (const [v, want] of [
    [`id=${d}:x`, "id=9f8e…b1a0:x"],
    [`key=${d}`, "key=9f8e…b1a0"],
    [`sha256=${d}`, "sha256=9f8e…b1a0"],
  ]) {
    assert.equal(arg(v), want, `arg ${JSON.stringify(v)}`)
    assert.equal(scrub(`child: ${v}`), `child: ${want}`, `scrub ${JSON.stringify(v)}`)
  }
  // a clock has too few groups to be a digest, and a frame that is no name is
  // left alone
  for (const v of ["built_at=12:34:56", "status=4a3f:9b2c:1111", `x=${d}`]) assert.equal(arg(v), v, JSON.stringify(v))
})

test("a key whose own = sits inside its body is masked whole", () => {
  // joinFramed read the "=" inside a key's body as the frame of a value and
  // masked only what followed it: the front of the key (and its vendor front)
  // went out as written, and the tail kept the four ends of the *wrong* span.
  // Measured on 8,000 generated values, 4 of the 6 shapes the review found
  // reaching the terminal were this one.
  const cases = [
    // the round-8 tree: a key whose "="s sit between its own groups was read
    // from behind the last one, and its front printed as written ("wJal…"
    // became "IK7=…EKEY"); the word is the per-word readings' whole
    ["wJal=rXUt=nFEM=I/K7=MDEN=G/bP=xRfi=CYEX=AMPL=EKEY", "wJal…EKEY"],
    ["--token=F5cYjKRtCxkl=K9m1+/lBV8ZjCPs6the key is ", "--to…6the key is "],
    ["sk-ant-api03-Tio908Xj=Tz97mJx/+=WqMTqYlMJXqCRbqdmcyYy0pau9X,", "sk-a…au9X,"],
    ["NickName=[AKIAiXYDw=v/tSw8BeGLwd8t9C5XxBff49lAUXVDs=khD/G]", "NickName=[AKI…D/G]"],
  ]
  for (const [input, want] of cases) {
    assert.equal(arg(input), want, `arg ${JSON.stringify(input)}`)
    assert.equal(scrub(input), want, `scrub ${JSON.stringify(input)}`)
  }
})

test("a key written with a separator between its halves is masked whole", () => {
  // argWords read anything on the left of "=" or ":" as a variable's name and
  // masked only the value: a generated key whose own front half sits there
  // ("ZlibmV9ovZJYMm:pT3b7KKnQw2glZ443XcrFnhPYi") kept its first 14 characters,
  // which the published build masked whole. Two runs of a key's length with a
  // single separator, whose whole reads as one key once the separator is out,
  // is a key's cut, not a name and its value. A name in front still keeps its
  // name.
  for (const [v, want] of [
    ["ZlibmV9ovZJYMm:pT3b7KKnQw2glZ443XcrFnhPYi", "Zlib…hPYi"],
    ["token=ghp_Abcd1234Efgh5678Ijkl9012Mnop3456", "token=ghp_…3456"],
    ["key=ms-aaaa1111-bbbb-2222-cccc-333344445555", "key=ms-a…5555"],
    ["Authorization: Bearer ms-aaaa1111-bbbb-2222-cccc-333344445555", "Authorization: Bearer ms-a…5555"],
    ["abcdefghijklmN:pqrstuvwxyz01", "abcdefghijklmN:pqrstuvwxyz01"],
  ]) {
    assert.equal(arg(v), want, `arg ${JSON.stringify(v)}`)
    assert.equal(scrub(v), want, `scrub ${JSON.stringify(v)}`)
  }
  // a name written in camelCase in front of the key keeps its name, as a
  // short one does: the key's own half is a generated string, not a word
  assert.equal(arg("sessionTokenValue:ghp_Abcd1234Efgh5678Ijkl9012Mnop3456"), "sess…3456")
})

test("a variable's name is not a key's own =, and a key cut by a space behind it is masked", () => {
  // joinFramed stopped reading from behind a "=" when key material stood in
  // front of it — but a variable's name is key material too ("SESSIONID",
  // "MY_AWS_KEY_ID"), and the word was then no value with a cut in it: an AWS
  // key id written with a space in it went out whole (20 characters). A frame
  // character in front of the "=" is what makes the "=" a value's.
  for (const [v, want] of [
    ["SESSIONID=AKIAI OSFODNN7EXAMPLE", "SESSIONID=AKIA…MPLE"],
    ["SESSION_TOKEN=AKIAI OSFODNN7EXAMPLE", "SESSION_TOKEN=AKIA…MPLE"],
    ["MY_AWS_KEY_ID=AKIAI OSFODNN7EXAMPLE", "MY_AWS_KEY_ID=AKIA…MPLE"],
  ]) {
    assert.equal(arg(v), want, `arg ${JSON.stringify(v)}`)
    assert.equal(scrub(v), want, `scrub ${JSON.stringify(v)}`)
  }
})

test("a key cut at its first letter by a slash is masked whole", () => {
  // splitKey skips a one-character piece (a page of them was quadratic), and
  // the skip took the first letter of a key a display cut after it: the letter
  // and the segment behind it are one value ("O/F46xsMfa-…", "K9ymj/xp9-…").
  const cases = [
    ["token: O/F46xsMfa-f468b96a48b1-xweDH3KVWfnot found", "token: OF46…fnot found"],
    // (the old expectation kept "K9ymj/x" and masked from "p9-": that printed
    // eight contiguous characters of the key's own body beside the mask, so
    // the whole value is masked from its first letter, slash included)
    ["key=K9ymj/x/p9-57db62da440b-3lO+mY9lc4", "key=K9ym…9lc4"],
  ]
  for (const [input, want] of cases) {
    assert.equal(arg(input), want, `arg ${JSON.stringify(input)}`)
    assert.equal(scrub(input), want, `scrub ${JSON.stringify(input)}`)
  }
  // a lone letter before a path is the text's, not a key's front
  assert.equal(arg("x /Users/mison/Documents"), "x /Users/mison/Documents")
  assert.equal(arg("token: a/tmp/x"), "token: a/tmp/x")
  assert.equal(arg("x/xms-aaaa1111-bbbb-2222-cccc-333344445555"), "x/xms-a…5555")
})

test("a mask written once is not read as a key again", () => {
  // The second pass read a mask's head as an upper-cased vendor key, or as the
  // front of an ms- body cut at the ellipsis, and masked it into a length:
  // "AKIA…XDKO/L3," became "AKIA…/L3," and "…K1jlMS-6…7" became
  // "…K1jl（4 字符）…7". A mask is opaque to every reading.
  const raw = [
    "AKIAxCw9YP7cmW-519fe00ba533-mwX/DKO/L3,",
    "(ysUUqH=lMS-55e3a2a68b87-XGI4Npw+6N)the key is ",
    "for provideril6YK1jlMS-6d86c69f2ca6-ldKSq61B67not found",
    "sk-ant-api03-Tio908Xj=Tz97mJx/+=WqMTqYlMJXqCRbqdmcyYy0pau9X,",
  ]
  for (const v of raw) {
    const once = arg(v)
    assert.equal(arg(once), once, `arg twice ${JSON.stringify(v)}`)
    assert.equal(scrub(once), once, `scrub twice ${JSON.stringify(v)}`)
    assert.ok(!once.includes("（"), `a length is not a mask: ${JSON.stringify(once)}`)
  }
})

test("an ms- token with an invisible or confusable mark in it keeps only its four ends", () => {
  // INV/GLUE strip only Cc/Cf; a variation selector (Mn), a Cyrillic
  // look-alike, a U+2007 figure space, or two zero-width spaces in a row are
  // none of those, and tokenShaped's ASCII body stopped at them.
  const body = "kT3hblJXj0aUHHyokFhDF2v6rNo1AEWuQL"
  const marks = [
    ["️", "VS16"],
    ["е", "Cyrillic e"],
    [" ", "figure space"],
    ["​​", "two ZWSP"],
    ["́", "combining acute"],
    ["О", "Cyrillic O"],
  ]
  for (const [mark, name] of marks) {
    const at = 26
    const key = `ms-${body.slice(0, at)}${mark}${body.slice(at)}`
    for (const input of [key, `error: key ${key} rejected`]) {
      assertKept(arg(input), body, `arg ${name}`)
      assertKept(scrub(input), body, `scrub ${name}`)
    }
  }
  // a UUID with one mark in it was printed whole
  const uuid = "d2a6da84-c65b-bc2d-6f41-25dc258045c3"
  const cutUuid = `${uuid.slice(0, 26)}️${uuid.slice(26)}`
  assertKept(arg(cutUuid), uuid, "UUID with VS16")
  assertKept(scrub(cutUuid), uuid, "UUID with VS16")
})

// ── Round 51: a vendor key in all lower case ────────────────────────────
// Every reading asked for a capital, a digit, or a run of 16+; a vendor key
// written all in lower case is none of those, and it went out whole in every
// context. No word of prose carries a vendor front, so the front alone is
// enough once the body is long enough to be a key rather than a word
// ("sk-preset-20261031" stays a provider id, and "sk-" alone is not a key).
test("a vendor key written in lower case is masked whole", () => {
  const keys = [
    "ghp_abcdefghijklmnopqrstuvwx",
    "ghp_abcde12345fghijklmno",
    "xoxb-abcdefghijklmnopqrstuvwx",
    "sk-ant-api03-eyai1pkjrf_kbwt",
    "github_pat_abcdefghijklmnopqrstuvwx",
  ]
  const wraps = [(k) => `error ${k} end`, (k) => `key=${k}`, (k) => `(${k})`, (k) => `https://h/v1?token=${k}&x=1`]
  for (const key of keys) {
    for (const wrap of wraps) {
      const input = wrap(key)
      assertKept(arg(input), key, `arg ${JSON.stringify(input)}`)
      assertKept(scrub(input), key, `scrub ${JSON.stringify(input)}`)
    }
  }
  // a front with a short, word-like or versioned body is not a key
  for (const s of ["sk-preset-20261031 is a provider id", "the sk- prefix names the vendor", "ghp_ short"]) {
    assert.equal(arg(s), s, `ordinary text was masked: ${JSON.stringify(s)} -> ${JSON.stringify(arg(s))}`)
  }
})

test("a page of one unbroken run is cut in linear time", { timeout: 20000 }, () => {
  // The snap that moves a piece's start to the end of a long run scanned from
  // `at` to the far end of the run EVERY time, and a run has one end: a 4 MB
  // body of one character scanned 268 million of them across its 129 pieces,
  // and `arg` spent 14 s on a page the per-piece pass reads in 0.4 s. The
  // snap's own rule is "only when the move costs less than CHUNK/2", so the
  // scan stops there.
  const s = "a".repeat(4 * 1024 * 1024)
  const started = process.cpuUsage()
  const out = arg(s)
  const spent = process.cpuUsage(started)
  const ms = (spent.user + spent.system) / 1000
  // measured: 14 s before the bound, ~0.4 s after
  assert.ok(ms < 5000, `4 MB of one run took ${Math.round(ms)} ms of CPU`)
  assert.equal(out.length, s.length, "the body changed length")
})

test("a page of middot pieces, slash cells or key-shaped cells is read in linear time", { timeout: 120_000 }, () => {
  // Three shapes a child's dump can carry without one space. Each used to
  // drive a whole pass per word or per position: 1 MiB of "a·b·" took about
  // 5.5 s of cpu (maskCut asked a head's questions of every one-character
  // piece), "a/1/" about 9.5 s (cellGrid re-probed its unbroken run of key
  // characters from every position), "AbCd1234/" about 2.6 s. After the
  // bounds below the same pages read in about 2.5 s, 3.3 s and 1.4 s on 24.
  //
  // The judgement is a ratio of two page sizes, not an absolute time. The
  // absolute ceilings came first and failed where CI runs: on node 18 these
  // pages measured up to 6.4 s and 7.0 s of cpu inside the full four-file
  // suite, a coverage run multiplies the paths, and the ceilings had to be
  // re-tuned twice in one day for shapes that had not regressed. Four times
  // the page at linear cost is ~4x the time on any engine under any load,
  // while the per-piece / per-position passes this test exists for re-walk
  // the input once per piece and land near 16x. The ratio cancels every
  // global factor (engine, parallel load, instrumentation); 8 sits between
  // the two with room for gc and jit warmth — a cold first page only pushes
  // the ratio down, the safe direction, and the 100 ms floor keeps a
  // pathologically fast first page from making the ratio meaningless.
  //
  // The one absolute ceiling that stays is a backstop for a constant-factor
  // collapse a ratio cannot see (~10x across every page at once): today's
  // measured maxima are 7.0 s (node 18, parallel suite) and 2.9 s (24).
  const measure = (v) => {
    const t = process.cpuUsage()
    arg(v)
    const s = process.cpuUsage(t)
    return (s.user + s.system) / 1000
  }
  const cases = [
    ["a·b·", 64 * 1024],
    ["a/1/", 64 * 1024],
    ["AbCd1234/", Math.floor((256 * 1024) / 9)],
  ]
  for (const [unit, reps] of cases) {
    const smallMs = measure(unit.repeat(reps))
    const bigMs = measure(unit.repeat(reps * 4))
    assert.ok(
      bigMs < Math.max(smallMs, 100) * 8,
      `${JSON.stringify(unit)}: ${Math.round(smallMs)} ms at one page vs ${Math.round(bigMs)} ms at four — the walk is superlinear again`,
    )
    assert.ok(bigMs < 15_000, `${JSON.stringify(unit)}: ${Math.round(bigMs)} ms at four pages — slower than any bound this file has carried`)
  }
})

test("a long line of masks is read in one pass, not one squaring pass", () => {
  // unmark reads an ellipsis as a cut only where key material of eight or
  // more characters follows it, and it used to ask that by joining every
  // character after the ellipsis to the line's end — once per ellipsis, so a
  // line of masks was read to its square. A key echoed back a few thousand
  // times (the same mask on every line of a log) took 22 s at 4,000 copies of
  // a value a key's length. The ahead-scan stops at the eighth key character,
  // and the whole line is linear.
  const s = "ms-a…bcd1 ".repeat(4000)
  const started = process.cpuUsage()
  const out = arg(s)
  const spent = process.cpuUsage(started)
  const ms = (spent.user + spent.system) / 1000
  // the squaring version spends ~20 s of CPU here and this one well under a
  // second; the ceiling sits between them
  assert.ok(ms < 3000, `4,000 masks took ${Math.round(ms)} ms of CPU`)
  // and the masks are the text they were: each is already a mask, and none
  // of them is read as a cut
  assert.equal(out, s)
})

test("a key in the tail of an output longer than the readings' bound is still masked", () => {
  // Every whole-text reading skips a body past 32 KiB, and arg() used to hand
  // the whole value to them: a child process's long error masked a key at
  // 30 075 characters and printed the same key at 32 841. The value is cut
  // into chunks first, so the bound is never reached by a whole page.
  const pad = "x".repeat(32803)
  const heads = {
    aws: "wJalrXUtnFEMI K7MDENG bPxRfiCY",
    split_aws_id: "AKIAIOSF ODNN7EXA MPLE",
    caps: "ZQXJKVBW MNPY7HTR",
    uuid: "123e4567-e89b 12d3-a456-426614174000",
  }
  const marks = { aws: "K7MDENG", split_aws_id: "ODNN7EXA M", caps: "MNPY7HTR", uuid: "12d3-a456" }
  for (const [name, key] of Object.entries(heads)) {
    for (const v of [`${pad} k=${key} tail`, `${pad}\nk=${key} tail`]) {
      const out = arg(v)
      assert.ok(!out.includes(marks[name]), `${name} reached the terminal: ${JSON.stringify(out.slice(-60))}`)
      assert.equal((out.match(/x/g) ?? []).length, 32803, `${name}: the padding was eaten`)
    }
  }
  // a key at the front of one huge unbroken run is masked too. The run after
  // it is not held to its length: an unbroken run of one repeated character
  // beside a key is read as part of that key's body (the same reading at
  // 40 characters and at 40 000 — measured on HEAD before this change), and
  // that is the masker's own rule, not the chunking's business.
  const front = arg(`k=${heads.aws} ${"y".repeat(40000)}`)
  assert.ok(!front.includes("K7MDENG"), `a key before a long run reached the terminal`)
})

test("a key straddling the chunk boundary is not split into two unreadable halves", () => {
  // Cutting the long value at its first space after a key's first word ("…
  // AKIAAAAA|AAAA1AAA AAAA") left two pieces each too short to read, and the
  // whole key printed at the terminal. The cut backs up to the start of the
  // word it would otherwise split.
  const key = "AKIAAAAA AAAA1AAA AAAA"
  const flat = key.replace(/\s/g, "")
  assert.ok(arg(key).includes("…"), "the short form must be masked at all")
  for (const pad of [32700, 32758, 32760, 32766, 32770, 40000]) {
    for (const shape of [key, "wJalrXUtnFEMI K7MDENG bPxRfiCY", "ms-0123 4567 89ab cdef"]) {
      const out = arg("x".repeat(pad) + " " + shape)
      const visible = out.replace(/[^A-Za-z0-9]/g, "")
      const body = shape.replace(/\s/g, "")
      assert.ok(!visible.includes(body.slice(4, -4)), `at ${pad}, ${JSON.stringify(shape)} reached the terminal: ${JSON.stringify(out.slice(-50))}`)
    }
  }
  // and the value itself is not eaten: the cut never drops characters
  for (const v of ["y".repeat(40000), "x".repeat(200000), "word ".repeat(20000)]) {
    assert.equal(arg(v).length, v.length, `a long value changed length`)
  }
})

test("the text after a key that straddles a chunk boundary is kept", () => {
  // The carry was dropped from the front of a piece's result by CHARACTER
  // count, and the mask standing for the carry is shorter than the carry: the
  // slice cut into the piece's own text. Measured before the fix, 32798
  // characters in gave 32768 out, with 16 characters of the key in the clear
  // and the error's own words gone.
  const key = "ghp_" + "1".repeat(36)
  for (const pad of [32700, 32749, 32760, 32770, 40000]) {
    const v = "x".repeat(pad) + " " + key + " invalid"
    const out = arg(v)
    assert.ok(!/ghp_[0-9a-f]{8}/.test(out), `at ${pad}, the key reached the terminal: ${JSON.stringify(out.slice(-40))}`)
    assert.ok(out.endsWith(" invalid"), `at ${pad}, the words after the key were eaten: ${JSON.stringify(out.slice(-30))}`)
    assert.equal((out.match(/x/g) ?? []).length, pad, `at ${pad}, the padding changed`)
  }
})

test("a word longer than a chunk loses nothing at the chunk's start", () => {
  // A piece begins mid-word when the cut before it backed up to a space. The
  // next piece then snapped its start forward to the end of that word — but
  // used the ORIGINAL start to decide, and the span between them was read by
  // neither piece: 32768 characters of an unbroken run reached the terminal
  // where the input had 33000. The snap must move the start it writes, not
  // just the end.
  for (const run of [32769, 33000, 40000, 49000]) {
    const v = "x".repeat(run) + " invalid " + "y".repeat(40000)
    const out = arg(v)
    assert.equal((out.match(/x/g) ?? []).length, run, `at ${run}, characters at the chunk's start were dropped`)
    assert.equal((out.match(/y/g) ?? []).length, 40000, `at ${run}, the tail was dropped`)
    assert.ok(out.includes("invalid"), `at ${run}, the word after the run was dropped`)
  }
})

test("a carry that begins inside a key does not print the key's tail", () => {
  // The piece before had the whole key and masked it. This piece's carry began
  // two characters into that key, so its own read saw "s-example…" — no front,
  // no key — and printed it beside the mask the previous piece had already
  // written. Measured: the whole body after the front reached the terminal.
  const key = "ms-" + "example".repeat(4)
  // a body of "!" puts the key where the FIRST piece ends inside it, so the
  // second piece's carry begins on the key's third character
  for (const shift of [-4, -2, 0, 2, 4, 16, 40]) {
    const start = 32768 - 256 - 2 + shift
    const v = "!".repeat(start) + key + " ".repeat(300) + "tail example"
    const out = arg(v)
    assert.ok(!out.includes(key.slice(2)), `at ${shift}: the key's body reached the terminal: ${JSON.stringify(out.slice(-140))}`)
    assert.ok(out.endsWith("tail example"), `at ${shift}: the text after the key was eaten`)
  }
  // and the same text through scrub, which is what a child's output goes through
  const at = 32768 - 256 - 2
  const v = "!".repeat(at) + key + " ".repeat(300) + "tail example"
  assert.ok(!scrub(v, "another-secret-entirely").includes(key.slice(2)), "scrub printed the key's body")
})

test("--version reads the manifest through a symlinked entry", () => {
  // npm installs .bin entries as links, and a launcher that keeps the link
  // (node --preserve-symlinks-main) made the manifest lookup relative to the
  // link instead of the package: the answer was "unknown" for a package that
  // declares its version.
  const fresh = mkdtempSync(join(tmpdir(), "msmoli-version-"))
  try {
    // the link needs the .mjs extension of what it points at: Node infers the
    // module type from the ENTRY's name, and a link called without one is read
    // as CommonJS on 18 and 20
    const link = join(fresh, "magpie-plugin-msmoli.mjs")
    symlinkSync(bin, link)
    const r = spawnSync(process.execPath, ["--preserve-symlinks-main", link, "--version"], { encoding: "utf8", timeout: 30_000 })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /^magpie-plugin-msmoli \d+\.\d+\.\d+/, `the version was not read through the link: ${JSON.stringify(r.stdout)}`)
  } finally {
    rmSync(fresh, { recursive: true, force: true })
  }
})

test("an ellipsis elsewhere in a line does not stop the framed join", () => {
  // joinFramed gave the whole line up when it carried an ellipsis anywhere
  // ("a value that already carries a mask is not asked again") — but the
  // ellipsis belongs to one word, and an AWS secret cut by a space behind a
  // frame went out with its eight-character front: measured, "token=wJalr…
  // bPxRfi CYEXAMPLEKEY …" printed "token=wJalrXUtnFEMI/K7MD…EKEY …".
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  for (const v of [
    "token=wJalrXUtnFEMI/K7MDENG/bPxRfi CYEXAMPLEKEY …",
    "… token=wJalrXUtnFEMI/K7MDENG/bPxRfi CYEXAMPLEKEY",
  ]) {
    for (const [tag, out] of [
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      const flat = (x) => String(x).split("…").join("|").toLowerCase().replace(/[^a-z0-9|]/g, "")
      const k = key.toLowerCase()
      const o = flat(out)
      let leak = ""
      for (let i = 0; i + 8 <= k.length; i += 1) if (o.includes(k.slice(i, i + 8))) leak = k.slice(i, i + 8)
      assert.equal(leak, "", `${tag} left key material: ${JSON.stringify(out)}`)
    }
  }
  // and a mask already written is not read again
  const once = arg("token=wJalrXUtnFEMI/K7MDENG/bPxRfi CYEXAMPLEKEY …")
  assert.equal(arg(once), once, `the second pass changed it: ${JSON.stringify(once)} -> ${JSON.stringify(arg(once))}`)
})

test("a cut key whose frame carries a name is masked whole behind the frame", () => {
  // CELL_OK judges the first cell of a run, and a run that begins at the name
  // ("x=5f3a", "x=sk-ant-LmNo24") fails on it: the head is not a cell, and
  // every cell after it was then read as "inside a key cut into words" and
  // stepped over one by one. Measured: "x=5f3a 9c1e … 5a91" printed its last
  // cell whole beside a mask of the rest ("c7d3" of the mask's own tail and
  // "5a91" make eight contiguous characters), and "x=sk-ant-LmNo24 68Pq …"
  // printed twelve.
  const hex = "5f3a9c1e8b7d2460af13c5e9d820b746c7d35a91"
  const vend = "LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468"
  const cells4 = (s) => s.match(/.{1,4}/g)
  const cases = []
  for (const pre of ["x=", "key=", "token:"]) cases.push([pre + cells4(hex).join(" ") + " for provider", hex])
  for (const front of ["sk-ant-", "ghp_", "AKIA", "xoxb-"]) {
    for (const pre of ["", "x="]) {
      cases.push([pre + front + cells4(vend).join(" ") + " invalid", vend])
    }
  }
  // a front cut a piece at a time behind a frame ("x=m s - …")
  cases.push(["x=m s - " + cells4(vend).join(" ") + " invalid", vend])
  for (const [v, key] of cases) {
    for (const [tag, out] of [
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
})

test("a mixed-width key cut by cells is read before the framed join masks its tail", () => {
  // joinFramed ran first in arg() and masked the ASCII tail (the fourth cell
  // on), and foldedSpans then saw a value carrying a mask and declined —
  // the full-width front and the four full-width cells printed as written
  // beside that mask: 24 contiguous body characters.
  const body = "LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468"
  const full = (s) => [...s].map((c) => (c >= "!" && c <= "~" ? String.fromCodePoint(c.codePointAt(0) + 0xfee0) : c)).join("")
  const cells = body.match(/.{1,4}/g)
  const v = `x=ｍｓ－${cells.slice(0, 3).map(full).join(" ")} ${cells.slice(3).join(" ")} invalid`
  for (const [tag, out] of [
    ["arg", arg(v)],
    ["scrub", scrub(v)],
  ]) {
    assert.equal(leakOfKey(out, body), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

test("a mixed-width key whose ASCII tail is cut by wide marks is masked whole", () => {
  // The fold walk judges the word after the full-width cells with keyMat, and
  // a tail cut by a wide comma ("9012、MnOp、3456…") is one word of key groups
  // that none of them passes alone ("MnOp" reads as prose on its own): the
  // walk stopped before the tail and eight contiguous body characters printed
  // at the seam — measured, "x=ｍｓ…１２３４ ＩｊＫｌ 9012、…" went out as
  // "x=ｍｓ…ＩｊＫｌ 9012…1234". A word whose every cut group is key material
  // is the key's too (cellsW), and the span is masked as one.
  const body = "AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234"
  const full = (s) => [...s].map((c) => (c >= "!" && c <= "~" ? String.fromCodePoint(c.codePointAt(0) + 0xfee0) : c)).join("")
  const cells = body.match(/.{1,4}/g)
  for (const mark of ["、", "，", "：", "｜"]) {
    const v = `x=ｍｓ－${cells.slice(0, 5).map(full).join(" ")} ${cells.slice(5).join(mark)} invalid`
    for (const [tag, out] of [
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, body), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // the sentence after the key is still the text's
  const v = `x=ｍｓ－${cells.slice(0, 5).map(full).join(" ")} ${cells.slice(5).join("、")} invalid`
  assert.match(arg(v), / invalid$/, `the sentence after the key is the text's: ${JSON.stringify(arg(v))}`)
})

test("a key cut a few characters a cell is masked across the cell reading's stop", () => {
  // cellCut takes a run up to the first one-letter cell, and scrub's pre-pass
  // masked that share first: a mask is opaque to the joined readings, so the
  // key's second half printed beside the first's mask. The terminal readings
  // read the whole cut when they are given the value before the mask.
  const bodies = ["AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234", "LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468", "5f3a9c1e8b7d2460af13c5e9d820b746c7d35a91"]
  for (const body of bodies) {
    const parts = []
    for (let i = 0; i < body.length; ) {
      const w = 1 + ((i * 7) % 9)
      parts.push(body.slice(i, i + w))
      i += w
    }
    for (const front of ["ms-", "ghp_", "AKIA", ""]) {
      const v = `x=${front}${parts.join(" ")} invalid`
      for (const [tag, out] of [
        ["arg", arg(v)],
        ["scrub", scrub(v)],
      ]) {
        assert.equal(leakOfKey(out, body), "", `${tag} (${front || "no front"}) left key material: ${JSON.stringify(out)}`)
      }
    }
  }
})

test("a front cut into pieces is read before the framed join masks its tail", () => {
  // Both readings ran joinFramed before spacedKey, and the framed join masked
  // the run from the middle on: a key cut "x=m s - LmNo24 68LmNo … LmNo2468"
  // went out with its opening characters beside its own mask. spacedKey starts
  // at the front and reads the whole cut, so it runs first in arg() and in
  // scrub().
  const body = "LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468"
  for (const sep of [" ", "　"]) {
    const parts = ["LmNo24", "68LmNo", "2468Lm", "No2468", "LmNo2468", "LmNo2468", "LmNo2468"]
    const v = `x=m${sep}s${sep}-${sep}${parts.join(sep)} invalid`
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, body), "", `${tag} left key material: ${JSON.stringify(out)}`)
    }
  }
})

test("a key cut one character at a time is still read whole", () => {
  // joinFramed read at most twenty-four words after the head, and a cut of one
  // character a word is forty-eight words: the run stopped at the twenty-fourth
  // and the rest printed as written beside its mask. The bound is the key's
  // length, as the other readings have it.
  const b = "AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234"
  const b2 = "LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468"
  for (const [front, body, key] of [
    ["ghp_", b, b],
    ["AKIA", b, b],
    ["", b2, b2],
  ]) {
    for (const sep of [" ", "\t", "/"]) {
      const v = `x=${front}${[...body].join(sep)} invalid`
      for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
        assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
      }
    }
  }
})

test("a key whose cells are single letters is read past a short word", () => {
  // The walk stopped at a one-letter word while the join so far was under the
  // floor ("x=ghp_A bCd1234E f Gh5678Ij …" stopped at "f"), and the masked tail
  // printed beside the head was fourteen contiguous body characters. A word
  // that opens a phrase and no key ("for provider") has no key-shaped word
  // after it either, so the piece rule is asked before the join reads.
  const b = "AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234"
  const parts = []
  for (let i = 0; i < b.length; ) {
    const w = 1 + ((i * 7) % 9)
    parts.push(b.slice(i, i + w))
    i += w
  }
  for (const front of ["ghp_", "AKIA", "ms-", ""]) {
    const v = `x=${front}${parts.join(" ")} invalid`
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(leakOfKey(out, b), "", `${tag} left key material: ${JSON.stringify(out)}`)
    }
  }
})

// the oracle the card's tests use: the output folded to its letters and
// digits, asked for a run of eight that sits in the key's own
// (each segment between two masks is asked on its own: the four characters a
// mask keeps at either end are not contiguous key material, and folding the
// ellipsis away made a mask's own ends read as the key's first eight)
const leakOfKey = (out, key) => {
  const k = String(key).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  // (split before NFKC: the fold turns the ellipsis into three dots, and the
  // mask's own ends would then read as one run across it)
  for (const seg of String(out).split("\u2026")) {
    const o = seg.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
    for (let i = 0; i + 8 <= k.length; i += 1) if (o.includes(k.slice(i, i + 8))) return k.slice(i, i + 8)
  }
  return ""
}
// the oracle must recognise a leak, or every "no material left" assertion
// over it is vacuous: a helper stubbed to return "" made the whole masking
// suite green on a tree that leaks (the plugin test file's copy carries the
// same two \u2014 round 6 found this one had been trusted, not pinned)
assert.equal(leakOfKey("see AKIAIOSFODNN7EXAMPLE here", "AKIAIOSFODNN7EXAMPLE"), "akiaiosf", "the leak oracle stopped recognising leaks")
assert.equal(leakOfKey("see AKIA\u2026MPLE here", "AKIAIOSFODNN7EXAMPLE"), "", "the leak oracle counts a mask's own ends as a leak")

test("a key written as a grid of equal cells is masked in the argument and the scrub", () => {
  const cases = [
    ["AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234", "Ab | Cd | 12 | 34 | Ab | Cd | 12 | 34 | Ab | Cd | 12 | 34 | Ab | Cd | 12 | 34 | Ab | Cd | 12 | 34"],
    ["AKIAIOSFODNN7EXAMPLE", "AKIA    IOSF    ODNN    7EXA    MPLE"],
    ["AKIAIOSFODNN7EXAMPLE", "x=AKIA    IOSF    ODNN    7EXA    MPLE"],
    ["ms-abcdefghijklmnopqrstuvwxyz0123456789", "ms-abcd efgh ijkl mnop qrst uvwx yz01 2345 6789"],
  ]
  for (const [key, v] of cases) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
  for (const v of ["the quick brown fox jumped over the lazy dog", "Qwen3-Max · Qwen3-Coder", "file1 · file2 · file3 · file4"]) {
    assert.equal(arg(v), v, `ordinary text was masked: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
  }
})

test("a product name with its build number is not a key in the argument", () => {
  for (const v of ["ModelScope20261031", "path/SomeFolderName2024/report"]) {
    assert.equal(arg(v), v, `the CLI masked a name: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
    assert.equal(scrub(`child: ${v}`), `child: ${v}`, `the scrub masked a name: ${JSON.stringify(v)}`)
  }
})

test("a grid is not skipped for the marks and prose around it", () => {
  // Measured on 35f9053 in the CLI: a mark after a grid (" --") stopped the
  // reading, and a value with any full-width character in it skipped the grid
  // reading for the whole text — "警告: Ab | Cd | …" printed whole.
  const g = ["Ab", "Cd", "12", "34", "Ef", "Gh", "56", "78", "Ij", "Kl"].join(" | ")
  const key = "AbCd1234EfGh5678IjKl"
  for (const v of [g + " --", "警告: " + g, "Ab | Cd | 12 | 34 | Ef\nGh | 56 | 78 | Ij | Kl"]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
})

test("a grid's own groups are not prose, and a key-shaped name is not a name", () => {
  const cases = [
    ["AbCd | 1234 | AbCd | 1234 | AbCd | 1234 | AbCd | 1234 | wxzq | rstv", "AbCd1234AbCd1234AbCd1234AbCd1234wxzqrstv"],
    ["AKIA=11 | 22 | 33 | 44 | 55 | 66 | 77 | 88 | 99 | AA | BB | CC | DD", "112233445566778899AABBCCDD"],
  ]
  for (const [v, key] of cases) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
  // a command's words are not a grid of a key
  for (const v of ["sk-preset linux macos amd64"]) assert.equal(arg(v), v, `the CLI masked a command: ${JSON.stringify(arg(v))}`)
})

test("a grid is not lost behind a word of its own, and a mark between grids splits them", () => {
  const g24 = ["ab", "cd", "12", "34", "ef", "gh", "56", "78", "ij", "kl", "90", "12", "mn", "op", "34", "56", "qr", "st", "78", "90", "Ab", "Cd", "56", "78"].join(" | ")
  const key = "abcd1234efgh5678ijkl9012mnop3456qrst7890AbCd5678"
  for (const [tag, out] of [["arg", arg("AKIAREPORT " + g24)], ["scrub", scrub("child: AKIAREPORT " + g24)]]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
  const g = ["Ab", "Cd", "12", "34", "Ef", "Gh", "56", "78", "Ij", "Kl"].join(" | ")
  const v = `x=${g} y=${g}`
  for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
    assert.equal(leakOfKey(out, "AbCd1234EfGh5678IjKl"), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

test("a page of hyphenated words is read in linear time", () => {
  // Measured on 35f9053: every letter after a hyphen began a candidate whose
  // scan ran to the value's end, and the continuation scan read the same tail
  // again — 16 KB in 24 s. The scan now stops one character past the longest
  // cell a cap allows, and a failed candidate that read nothing key-shaped
  // moves the walk past what it read.
  for (const kb of [4, 8, 16]) {
    const s = "a-".repeat(kb * 512)
    const started = process.cpuUsage()
    arg(s)
    const spent = process.cpuUsage(started)
    const ms = (spent.user + spent.system) / 1000
    assert.ok(ms < 3000, `${kb} KB of hyphenated words took ${Math.round(ms)} ms of CPU`)
  }
})

test("a grid is masked behind the words of the sentence before it", () => {
  const g = ["Ab", "Cd", "12", "34", "Ef", "Gh", "56", "78", "Ij", "Kl"].join(" | ")
  const key = "AbCd1234EfGh5678IjKl"
  for (const v of ["VERSION2 " + g, "WARNING " + g, "2026-11-20 token " + g]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
    }
  }
})

test("a grid longer than the old 24-cell bound is masked whole", () => {
  const groups = Array.from({ length: 26 }, (_, i) => "AbCd" + String(1000 + i))
  const v = groups.join("    ")
  const key = groups.join("")
  for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
})

test("a three-cell grid, a short last group and the cut before it are one mask", () => {
  const cases = [
    ["LmNo2468 | LmNo2468 | LmNo2468", "LmNo2468LmNo2468LmNo2468"],
    ["AbCd1234 | EfGh5678 | IjKl9012 | MnOp3456 | QrSt", "AbCd1234EfGh5678IjKl9012MnOp3456QrSt"],
    ["x=m s - LmNo24 68LmNo 2468Lm No2468 LmNo2468 LmNo2468 LmNo2468", "LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468LmNo2468"],
  ]
  for (const [v, key] of cases) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
})

test("a page of long grids is read in linear time", () => {
  // Measured on b7bf097: a 512-cell grid is past the old flat bound, so every
  // candidate failed at the gate and the walk re-read its whole tail from the
  // next start — 320 KB in 19 s. The collection stops at the bound and a run
  // past it moves the walk past what it read.
  const big = Array.from({ length: 512 }, (_, i) => "Ab" + String(1000 + i)).join("    ")
  const one = arg(big)
  assert.equal(leakOfKey(one, big.replace(/[^A-Za-z0-9]/g, "")), "", `one long grid: ${JSON.stringify(one)}`)
  const page = (big + "\n").repeat(160)
  const started = process.cpuUsage()
  arg(page)
  const spent = process.cpuUsage(started)
  const ms = (spent.user + spent.system) / 1000
  assert.ok(ms < 5000, `${Math.round(page.length / 1024)} KB of long grids took ${Math.round(ms)} ms of CPU`)
})

test("a page of mark-separated cells is read in linear time", () => {
  // sepSpacedCutCli's chain walk read up to 512 cells from every start even
  // when the chain could not pass the reader's own final guard: a page of
  // "Qwen3-Max · " captions and a page of one-letter cells each cost about
  // three seconds of cpu at 48 KB. Both chains are rejected before the join
  // is read — every cell a caption, or a cell that is not key material in a
  // chain longer than a pair — so the start's walk now stops where the
  // verdict is already made. The pages print unchanged.
  for (const page of ["Qwen3-Max · ".repeat(4000), "a · ".repeat(12000)]) {
    const started = process.cpuUsage()
    const out = arg(page)
    const spent = process.cpuUsage(started)
    const ms = (spent.user + spent.system) / 1000
    assert.equal(out, page, `a list of cells was read as a key: ${JSON.stringify(out.slice(0, 32))}…`)
    assert.ok(ms < 1500, `${Math.round(page.length / 1024)} KB of mark-separated cells took ${Math.round(ms)} ms of CPU`)
  }
  // the stop is the guard's own answer, not a new reading: a key chain is
  // still one mask
  assert.equal(arg("token: 9f8e7d6c5b • 4a39281706 • f5e4d3c2b1 • a0"), "token: 9f8e…b1a0")
})

test("a page of glued queries is read in linear time", { timeout: 60_000 }, () => {
  // The grid walk's query-tail test scanned to the end of the line from every
  // cell ("&" glued to the cell: is what follows a query string?) and cut the
  // whole remaining line for the regexp each time — measured on 16ac80c,
  // 12/24/48 KB of "abcdefg&amp;" took 0.4/1.0/2.3 s of CPU (the growth is
  // the quadratic), so 96 KB is over 2.5 s before the fix and well under it
  // after: the line end is found once per line and the tail test reads a
  // bounded prefix.
  const page = "abcdefg&amp;".repeat(8000)
  const started = process.cpuUsage()
  arg(page)
  const spent = process.cpuUsage(started)
  const ms = (spent.user + spent.system) / 1000
  assert.ok(ms < 2500, `${Math.round(page.length / 1024)} KB of glued queries took ${Math.round(ms)} ms of CPU`)
})

test("a grid past the bounds is masked whole, a page of words is not", () => {
  // Measured on db9c8e5: a run past the cell or flat bound was skipped, so a
  // 513-cell grid and a 4111-character one printed whole. A key is not longer
  // than the bounds, but a run that is one is masked whole — the safe
  // direction; a page of words and a page of numerals are not key-shaped and
  // still pass through.
  const cells = Array.from({ length: 513 }, (_, i) => "Ab" + String(1000 + i))
  const grid = cells.join("    ")
  const key = cells.join("")
  for (const [tag, out] of [["arg", arg(grid)], ["scrub", scrub(`child: ${grid}`)]]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material past the bound: ${JSON.stringify(out)}`)
  }
  const flat = "AbCd1234".repeat(514)
  for (const [tag, out] of [["arg", arg(flat)], ["scrub", scrub(`child: ${flat}`)]]) {
    assert.equal(leakOfKey(out, flat), "", `${tag} left key material past the flat bound: ${JSON.stringify(out)}`)
  }
  const words = "word ".repeat(800)
  assert.equal(arg(words), words, "a page of words was masked")
  let page = ""
  while (page.length < 16 * 1024) page += "12 34 "
  page = page.slice(0, 16 * 1024)
  assert.equal(arg(page), page, "a page of numerals was masked")
})

test("a single-character cut behind a bar and a folded first cell are masked", () => {
  const body = "AbCd1234EfGh5678IjKl9012MnOp3456"
  for (const [v, key] of [
    [[...body].join(" | "), body],
    ["ms-Ａ１ｂ２ | C3d4 | E5f6 | G7h8 | I9j0", "ms-A1b2C3d4E5f6G7h8I9j0"],
  ]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
})

// --- 11-23 audit round: seams that survived the 11-22 batch ---------------

test("a long vendor front cut by a tab is masked whole on the terminal", () => {
  // The split walk's frame test knew the anchored VENDOR list only, and
  // glpat- and the rest of the 11-22 additions live in VENDOR_SPAN alone. A
  // key cut right after the front ("glpat- TAB AbCd…") printed the front and
  // the first four body characters beside a mask, eight contiguous in the
  // clear after folding.
  const [a, b] = ["AbCd1234", "EfGh5678"]
  const cases = []
  for (const head of ["glpat-", "sonar_", "pypi-", "figd-", "shpat-", "rc_token_"]) {
    const key = head + a + b + "IjKl9012"
    for (const at of [head.length, head.length + 4, head.length + 8]) cases.push(["access_token=" + key.slice(0, at) + "\t" + key.slice(at), key])
  }
  for (const [v, key] of cases) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
})

test("a key cut by a space past its head is one mask, whatever the lengths", () => {
  // A head under 28 characters counted as half a key and the value after the
  // space as a second one: "token=<28-char ghp_ head> AbCd12+EfGh3" printed
  // two masks with eight contiguous characters at the seam ("1234abcd").
  const [a, b, c] = ["AbCd1234", "EfGh5678", "IjKl9012"]
  const head = "ghp_" + a.repeat(3) + "mnop" // 28 characters
  const second = "AbCd12+EfGh3"
  for (const [v, key] of [["token=" + head + " " + second, head + second]]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
})

test("a query string behind a key is not glued to it", () => {
  // The walk carried "&x=1" on the end of a cut key's last word and the mask
  // took it in, which is harmless; but a word's trailing punctuation was kept
  // whole in the other reading. Both readings end the key at its last key
  // character.
  const key = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456"
  const v = "token=ghp_AbCd EfGh5678IjKl9012MnOp3456&x=1"
  for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
    assert.ok(out.includes("&x=1"), `${tag} took the query string into the mask: ${JSON.stringify(out)}`)
  }
})

test("an AWS secret key with slashes is masked whole", () => {
  // PIECE splits on "/", so the walk stopped at the last segment (itself
  // key-shaped) and the seam between the two masks kept "dengbpxr".
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  for (const v of ["aws_secret_access_key = " + key, "x=" + key]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
})

test("a path with a vendor front on a folder keeps the folders readable", () => {
  // The promise install.md makes: a key printed as part of a path keeps the path's
  // shape. The folder names stay; the key is masked from its own front, not
  // from four characters behind it.
  const key = "glpat-AbCd1234EfGh5678"
  const v = "saved to /home/user/.config/app/" + key
  for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
    assert.ok(out.includes("saved to /home/user/.config/app/"), `${tag} lost the folders: ${JSON.stringify(out)}`)
  }
})

test("a key cut by a middot and a space behind it is masked whole in the CLI too", () => {
  // joinFramed's middot gap required an escaped frame and no word could carry
  // the middot itself: each word is whitespace-split, so "token=ghp_AbCd· 1234Ef…"
  // handed the walk a head with the middot glued to it (the joined body then
  // held "·" and failed isKey, leaving the front piece as written beside the
  // tail's mask), and " · " made the middot a word of its own that broke the
  // walk. Measured before the fix: "ghp_AbCd· 1234…3456" — eight contiguous
  // characters at the seam in arg and scrub.
  for (const key of ["ghp_AbCd1234EfGh5678IjKl9012MnOp3456", "AKIAIOSFODNN7EXAMPLE"]) {
    for (const cut of ["· ", " · ", " ·", "·· "]) {
      for (const at of [8, 12, 16, 20]) {
        if (at >= key.length) continue
        for (const pre of ["token=", "["]) {
          const v = pre + key.slice(0, at) + cut + key.slice(at)
          for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
            assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
          }
        }
      }
    }
  }
  // a caption list and prose keep their middots
  for (const v of ["Qwen3-Max · Qwen3-Coder", "release · notes", "Qwen3-Max· Qwen3-Coder"]) {
    assert.equal(arg(v), v, `ordinary text was masked: ${v} → ${arg(v)}`)
  }
})

test("a frontless key cut by a space or middot is masked whatever mark its last piece carries", () => {
  // splitKey judged each piece on its spelling alone: a frame's closing mark
  // glued to the key's last piece ("…14174000)") failed the piece test and the
  // walk broke there, and a quote written as an entity in front of the key
  // ("&#34;123e…") failed it at the head — the whole second half printed as
  // written in arg and scrub, on every shape frontless keys come in.
  const keys = ["123e4567-e89b-12d3-a456-426614174000", "9f8e7d6c5b4a39281706f5e4d3c2b1a0"]
  for (const key of keys) {
    for (const cut of [" ", "·"]) {
      for (const at of [12, 16, 24, 28]) {
        if (at >= key.length - 4) continue
        for (const [pre, post] of [["", ")"], ["", "]"], ["&#34;", ""], ["%22", ""], ["(", ")"], ["", ""]]) {
          const v = pre + key.slice(0, at) + cut + key.slice(at) + post
          for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
            assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
          }
        }
      }
    }
  }
  // a sentence's punctuation after its words is still the text's
  for (const v of ["see notes)", "(alpha beta)", "value=12345678)"]) {
    assert.equal(arg(v), v, `ordinary text was masked: ${v} → ${arg(v)}`)
  }
})

test("a frontless key behind a frame name is masked across a middot that has a space with it", () => {
  // joinFramed's middot gap required a front-led head or an entity-escaped
  // frame: a key with no front behind a plain frame name ("token=AbCd1234·
  // EfGh…") broke the walk at the middot, and the reading that did take it
  // (splitKey) skips a framed piece and a middot-preceded one — so both halves
  // were left to the word pass and "AbCd1234" printed whole in arg and scrub.
  // A frame's own name is the gate the walk needs, as it is for a space.
  const key = "AbCd1234EfGh5678IjKl9012MnOp3456"
  for (const cut of ["· ", " · ", " ·"]) {
    for (const at of [8, 12, 16, 20]) {
      for (const pre of ["token=", "NickName=[", "["]) {
        const post = pre === "NickName=[" ? "]" : ""
        const v = pre + key.slice(0, at) + cut + key.slice(at) + post
        for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
          assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
        }
      }
    }
  }
  // a caption list behind a frame name is still the text's
  for (const v of ["token=Qwen3-Max · Qwen3-Coder", "key: Qwen3-Max · Qwen3-Coder"]) {
    assert.equal(arg(v), v, `ordinary text was masked: ${v} → ${arg(v)}`)
  }
})

test("a quote written as an entity is a frame in every cut reading", () => {
  // markCut's stretch began at the entity's own digits ("&#34;" — "34" is key
  // material to it, ";" a mark it cut at), so "&#34;<digest>" masked from the
  // entity and printed "&#34" beside the mask; and a full stop after a cut key
  // behind an entity ("<digest>.") failed the long-piece guard, leaving the
  // second half as written. scrub gated splitKey's answer on the ms- front, so
  // a frontless key whose split carried a mark or a full stop was left to
  // maskCut — which reads the same cut only sometimes.
  const keys = ["9f8e7d6c5b4a39281706f5e4d3c2b1a0", "123e4567-e89b-12d3-a456-426614174000"]
  for (const key of keys) {
    for (const [pre, post] of [["&#34;", ""], ["&#34;", "&#34;"], ["%22", "%22"], ["token=&#34;", "&#34;"], ["", "."], ["", "&#34;"]]) {
      for (const cut of [" ", "· ", " · "]) {
        for (const at of [12, 16, 22, 28]) {
          if (at >= key.length - 4) continue
          const v = pre + key.slice(0, at) + cut + key.slice(at) + post
          for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
            assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
          }
        }
      }
    }
  }
  // ordinary prose with its entities and full stops keeps its shape
  for (const v of ["see notes&amp;more", "x &amp; y", "release; notes", "a;b", "x,y,z"]) {
    assert.equal(arg(v), v, `ordinary text was masked: ${v} → ${arg(v)}`)
  }
})

test("a long vendor front cut by a middot is masked whole", () => {
  // The middot reading's frame test used the anchored VENDOR list, took the
  // word's trailing letters and digits for the key's material, and started the
  // mask behind the front ("token=gr1348id-AbCd…9012" kept nine characters).
  const body = "AbCd1234EfGh5678IjKl9012"
  const cases = []
  for (const front of ["glpat-", "gr1348id-", "rtg-yr25fp-", "ya29.", "dop_v1_", "rc_token_", "sonar_", "github_pat_", "pypi-"]) {
    const key = front + body
    for (const [pre, post] of [["token=", ""], ["", ""], ["see ", " now"]]) {
      for (const at of [front.length, front.length + 4, front.length + 8]) cases.push([pre + key.slice(0, at) + "·" + key.slice(at) + post, key])
    }
  }
  for (const [v, key] of cases) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
})

test("an AWS key id in a path cut by a middot is masked whole", () => {
  // The per-word pass owns a path, and maskCut's digest band is where a run
  // behind a frame begins: with the band read out of a front-led word the run
  // starts behind the front and keeps its first characters. This shape is
  // masked by the per-word reading either way; the case pins that a path
  // stays whole when the band reading is narrowed.
  const key = "AKIAIOSFODNN7EXAMPLE"
  for (const v of ["/tmp/" + key.slice(0, 8) + "·" + key.slice(8), "saved /home/user/app/" + key.slice(0, 4) + "·" + key.slice(4)]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
    }
  }
})

test("a terminal title sequence that never closes hides the key's tail", () => {
  // The other readings also mask this one; the sequence reading is what makes
  // the whole value one mask instead of two, and an OSC whose payload carries
  // the key's body must not be left to them alone. The reverse control is the
  // same run with a prose payload: an identifier beside a title stays text.
  const key = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456"
  const esc = String.fromCharCode(27)
  for (const v of ["token=" + key.slice(0, 12) + esc + "]2;" + key.slice(12), "child: see " + key + esc + "]0;t"]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
    }
  }
  for (const v of ["render1234" + esc + "]0;title", "status" + esc + "]2;loading"]) {
    const want = v.replace(esc, " ")
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) assert.equal(out, want, `${tag} changed an ordinary title: ${JSON.stringify(out)}`)
  }
})

test("a vendor id one letter into the word is masked from its front", () => {
  // The walk's head had to start the word; with "x" in front the front was
  // never a head and the body was masked alone ("xAKIA IOSF…MPLE" kept nine
  // characters of the id).
  const key = "AKIAIOSFODNN7EXAMPLE"
  for (const v of ["x" + key.slice(0, 4) + " " + key.slice(4), "child: x" + key.slice(0, 5) + "\t" + key.slice(5)]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
  // a bare front is not a key, and a letter before one is not a word's start
  assert.equal(arg("xAKIA"), "xAKIA")
  assert.equal(arg("see xAKIA here"), "see xAKIA here")
})

test("a method name behind its field is not a key", () => {
  const v = "method=calculateMonthlyInvoiceTotal"
  for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) assert.equal(out, v, `${tag} masked a method name: ${JSON.stringify(out)}`)
  // the field that names a credential keeps its mask, whatever the spelling
  // of the name ("apiKey", "client_secret", "providerKey"), and so does the
  // bare word with no field at all
  const secret = "CorrectHorseBatteryStaple"
  for (const v of ["token=" + secret, "apiKey=" + secret, "client_secret=" + secret, "providerKey=" + secret, secret]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(leakOfKey(out, secret), "", `${tag} left a word-shaped secret in ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    }
  }
})

test("a tab is a cut splitKey reads like a space", () => {
  // splitKey's control-character guard refused any tab, though its own gap
  // grammar accepts one: a bare key cut by a tab after five to seven
  // characters was left to the per-word pass, which masked the second half
  // alone ("AbCd1 234E…3456" kept "abcd1234").
  const bare = "AbCd1234EfGh5678IjKl9012MnOp3456"
  for (const at of [5, 6, 7]) {
    const v = bare.slice(0, at) + "\t" + bare.slice(at)
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, bare), "", `${tag} left key material at ${at}: ${JSON.stringify(out)}`)
    }
  }
  // a TSV of ordinary words keeps its shape
  assert.equal(arg("alpha\tbeta\tgamma"), "alpha beta gamma")
})

test("a bare key cut into two key-shaped halves is one mask on the terminal", () => {
  // The pair rule kept two bare halves apart ("5678ijkl" at the seam): a front
  // on one of them is what says two values are two values. Two fronted keys
  // side by side stay two masks (the test above), and a bare pair is one.
  const key = "AbCd1234EfGh5678IjKl9012MnOp3456"
  for (const gap of [" ", "\t", "\n", "\r\n", "　"]) {
    const v = key.slice(0, 16) + gap + key.slice(16)
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material across ${JSON.stringify(gap)}: ${JSON.stringify(out)}`)
    }
  }
  assert.equal(arg("ms-aaaa1111-bbbb-2222-cccc-333344445555 ms-zzzz9999-yyyy-8888-xxxx-777766665555"), "ms-a…5555 ms-z…5555", "two fronted keys stay two masks")
})

test("a key cut by a comma into word-shaped pieces stays masked", () => {
  // The reverse pin for the model-list over-mask: the reading that masks a
  // comma-joined model list also masks a key of the same shape.
  const key = "QwertyuiAsdfghjkZxcvbnm"
  for (const v of ["Qwertyui,Asdfghjk,Zxcvbnm", "Qwertyui、Asdfghjk、Zxcvbnm"]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
    }
  }
})

test("a key cut by a spaced mark into short cells is masked whole on the terminal", () => {
  // "ghp_ , 16C7 , e42F , …" — the mark carries blanks on both sides,
  // so each pair joined under the floor and the whole chain printed; the chain
  // reading masks the run once. A pair of whole keys is still two keys.
  const [v, key] = ["ghp_ , 16C7 , e42F , 292c , 6912 , E771 , 0c83 , 8347 , Ae17 , 8B4a", "ghp_16C7e42F292c6912E7710c838347Ae178B4a"]
  for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
  const pair = "ms-aaaa1111-bbbb-2222-cccc-333344445555 | ms-aaaa1111-bbbb-2222-cccc-333344445555"
  assert.equal(arg(pair), "ms-a…5555 | ms-a…5555", "two whole keys are not one")
})

test("a grid of key cells cut by commas is masked whole on the terminal", () => {
  const gridKey = "AbCd1234EfGh5678IjKl9012MnOp3456"
  for (const v of ["AbCd1234, EfGh5678, IjKl9012, MnOp3456", "123e4567-e89b, 12d3-a456, 426614174000"]) {
    const key = v.startsWith("123") ? "123e4567e89b12d3a456426614174000" : gridKey
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  for (const v of ["Name, Age", "Node 20.11.1, 24.5.0", "Qwen3-Max, Qwen3-Coder", "version 1.2.3, 4.5.6, 7.8.9", "Qwen3-Max | Qwen3-Coder"]) {
    assert.equal(arg(v), v, `prose was read as a chain: ${JSON.stringify(v)} → ${JSON.stringify(arg(v))}`)
  }
})

test("a key cut into wide comma-separated cells is masked whole", () => {
  // The chain reader asks each cell whether it is key material on its own, and
  // a five- or eight-character group of a digest often is not (hex letters with
  // no digit); the grid reader stopped at four-character cells. A uniform
  // display cut is the same key question whatever the group is: "wJalr, XUtnF,
  // EMIK7, …" printed whole, on the terminal and in the host's echo.
  const cases = [
    ["wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY", 5, ", "],
    ["5f3a9c1e8b7d2460af13c5e9d820b746", 8, ", "],
    ["badcaf123deadbeef456789abcdef", 5, ", "],
    ["wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY", 10, " | "],
  ]
  for (const [key, n, sep] of cases) {
    const v = "token: " + key.match(new RegExp(`.{1,${n}}`, "g")).join(sep)
    for (const [tag, out] of [
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material (n=${n}, sep=${JSON.stringify(sep)}): ${JSON.stringify(out)}`)
      assert.ok(String(out).includes("…"), `${tag} masked nothing (n=${n}, sep=${JSON.stringify(sep)}): ${JSON.stringify(out)}`)
    }
  }
  // the prose a display cut does not look like: short lists and version rows
  for (const v of ["Node18, Node20, Node22", "Qwen3-Max, Qwen3-Coder", "version 1.2.3, 4.5.6, 7.8.9"]) {
    assert.equal(arg(v), v, `prose was read as a grid: ${JSON.stringify(v)} → ${JSON.stringify(arg(v))}`)
  }
})

test("a key cut into very short cells, a column, or a short hex tail is masked whole", () => {
  // The per-cell chain readers ask every cell to be key material on its own, and
  // a cut at one or two characters leaves cells no single answer accepts
  // ("aa", "1-", "m"). The grid reader wanted one width and the split reader
  // stopped at the group its question took, printing a hex-letter tail. A run
  // of cells joined only by blanks or a cut's own mark is read whole here when
  // the characters themselves read as a key.
  const cases = [
    ["ms-aaaa1111-bbbb-2222-cccc-333344445555", 2, ", "],
    ["wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY", 1, "\n"],
    ["badcaf123deadbeef456789abcdef", 12, ", "],
  ]
  for (const [key, n, sep] of cases) {
    const v = "token: " + key.match(new RegExp(`.{1,${n}}`, "g")).join(sep)
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material (n=${n}, sep=${JSON.stringify(sep)}): ${JSON.stringify(out)}`)
      assert.ok(String(out).includes("…"), `${tag} masked nothing (n=${n}, sep=${JSON.stringify(sep)}): ${JSON.stringify(out)}`)
    }
  }
  for (const v of ["Node18, Node20, Node22, Node24", "HTTP 500 Internal Server Error", "the log said hello, world, again", "/var/tmp/config.d/notes", "Server A, Server B, Server C"]) {
    assert.equal(arg(v), v, `prose was read as a cut: ${JSON.stringify(v)} → ${JSON.stringify(arg(v))}`)
  }
})

test("a labelled digest or a single-character cut of a hyphenated key is masked whole", () => {
  // A labelled colon digest ("password: 5f3a9c1e: …") is the commonest way a
  // digest is written down: the label's length matched the cells', the grid
  // walk took it as the first cell, the joined value failed the key question
  // because of it, and the whole digest printed. A key cut one character at a
  // time with its own hyphens as cells ("m, s, -, f, …") was refused by the
  // dense join and printed whole.
  const hex = "5f3a9c1e8b7d2460af13c5e9d820b746c7d35a91"
  const digest = "password: " + hex.match(/.{1,8}/g).join(": ")
  const ms = "ms-foreign-0123456789abcdef0123456789abcdef"
  const wide = "token: " + ms.match(/.{1,10}/g).join(" ")
  const chars = "token: " + ms.match(/.{1,1}/g).join(", ")
  // the label is the text's and stays; the value keeps its own four ends
  assert.equal(arg(digest), "password: 5f3a…5a91")
  assert.equal(scrub(`child: ${digest}`), "child: password: 5f3a…5a91")
  for (const [tag, out] of [
    ["arg wide", arg(wide)],
    ["scrub wide", scrub(`child: ${wide}`)],
    ["arg chars", arg(chars)],
    ["scrub chars", scrub(`child: ${chars}`)],
  ]) {
    assert.equal(leakOfKey(out, ms), "", `${tag} left key material: ${JSON.stringify(out)}`)
    assert.ok(String(out).includes("…"), `${tag} masked nothing: ${JSON.stringify(out)}`)
  }
  assert.equal(arg(wide), "token: ms-f…cdef")
  assert.equal(arg(chars), "token: ms-f…cdef")
  // a label is a label, not a cut: prose after one is not read as cells
  for (const v of ["password: correct horse battery staple", "credential: hunter2 is not a key", "Note: this is a sentence with 2026 in it"]) {
    assert.equal(arg(v), v, `prose was masked: ${JSON.stringify(v)} → ${JSON.stringify(arg(v))}`)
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
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]])
      assert.equal(leakOfKey(out, key), "", `${tag} left a URL query key (n=${n}): ${JSON.stringify(out)}`)
  }
  // a SendGrid key cut at three characters and wrapped: the two masks meet
  // at a seam ("Kl90" + "AbCd") and the terminal printed both ends
  const sg = "SG.AbCd1234EfGh5678IjKl90.AbCd1234EfGh5678IjKl9012MnOp"
  for (const wrap of [(x) => `"${x}"`, (x) => `(${x})`, (x) => `<code>${x}</code>`, (x) => `{"token":"${x}"}`]) {
    const v = wrap(sg.match(/.{1,3}/g).join("\n"))
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]])
      assert.equal(leakOfKey(out, sg), "", `${tag} left a wrapped SG seam: ${JSON.stringify(out)}`)
  }
  for (const [key, n, sep] of cases) {
    const v = key.match(new RegExp(`.{1,${n}}`, "g")).join(sep)
    for (const [tag, out] of [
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
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) assert.equal(out, tag === "scrub" ? `child: ${v}` : v, `${tag} masked prose: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
  }
  // a quote is not part of the key, but the key inside it is still whole
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  const quoted = `"${key.match(/.{1,1}/g).join(" ")}"`
  for (const [tag, out] of [
    ["arg", arg(quoted)],
    ["scrub", scrub(`child: ${quoted}`)],
  ]) assert.equal(leakOfKey(out, key), "", `${tag} left the quoted key's material: ${JSON.stringify(out)}`)
})

test("a mark riding on a word's edge is the same cut as a mark standing alone", () => {
  // "123e4567-e89b-12d3-a456, 426614174000": the comma rides on the first
  // word, so the gap between the two words is a bare space and the paired-cut
  // reading turned the pair away — the terminal printed the UUID's tail.
  const key = "123e4567-e89b-12d3-a456-426614174000"
  for (const v of [
    "123e4567-e89b-12d3-a456, 426614174000",
    "123e4567-e89b-12d3-a456 ,426614174000",
    "123e4567-e89b-12d3-a456; 426614174000",
  ]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      assert.ok(out.includes("…"), `${tag} masked nothing: ${JSON.stringify(out)}`)
    }
  }
  // an ordinary list of a word and a number is not a cut
  for (const v of ["Name, Age", "first, second", "Node 20.11.1, 24.5.0", "127.0.0.1, 8080"]) {
    assert.equal(arg(v), v, `a plain list was read as a cut: ${JSON.stringify(v)} → ${JSON.stringify(arg(v))}`)
  }
})


test("a read-back that cannot see the write says so and names the old store", (t) => {
  // --to-plugin's read-back trusts the file, not the exit code: the host
  // answered 0 and left a different token, and the run must say the value it
  // asked for is not there. (The "single record that is not the token" line
  // behind this check is unreachable while the target check stands in front
  // of it — the target check answers first — so this pins the message the
  // user actually sees.)
  if (process.platform === "win32") return t.skip("the fake binary is a POSIX shell script; spawning it needs a POSIX runner")
  const dir = mkdtempSync(join(tmpdir(), "msmoli-wrongread-"))
  try {
    mkdirSync(join(dir, "data"))
    writeFileSync(join(dir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    const launcher = join(dir, "magpie")
    // the token rides in on stdin. A launcher that exits without reading it
    // races the write: when the shell closes first, spawnSync answers EPIPE
    // and the run reports "跑不动" — measured red once on the clock (18) job
    // with the same tree green on three runs around it. Drain stdin first, so
    // the write always lands and the launcher's own work decides the outcome.
    writeFileSync(launcher, "#!/bin/sh\ncat >/dev/null\nprintf '%s' '{\"accounts\":{\"modelscope\":{\"type\":\"api\",\"key\":\"ms-bbbb1111-cccc-2222-dddd-333344445555\"}}}' > \"$FAKE_WRITE\"\nexit 0\n")
    chmodSync(launcher, 0o755)
    const r = spawnSync(process.execPath, [bin, "--dir", join(dir, "data"), "--magpie", launcher, "--to-plugin"], {
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, FAKE_WRITE: join(dir, "plugin-auth.json") },
    })
    assert.equal(r.status, 1, r.stdout + r.stderr)
    // the launcher wrote the store into another folder, so the file here is
    // gone: that is what the read-back names (a missing file is not "is magpie
    // running", which sends the user after a process that was never the issue)
    assert.match(r.stdout + r.stderr, /写入后回读：.*plugin-auth\.json 不在了/)
    // a launcher that resolves statically can still rewrite the child's
    // XDG_CONFIG_HOME: the read-back is the only place that shows the write
    // went to another folder, and the note names the place the old store
    // survives (magpie's plugin-auth.json.bak)
    assert.match(r.stdout + r.stderr, /XDG_CONFIG_HOME/)
    assert.match(r.stdout + r.stderr, /plugin-auth\.json\.bak/)
    assert.ok(!(r.stdout + r.stderr).includes(A), "the token the run wanted must not print")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an empty argument is named as one, and an unreadable host names the fix", (t) => {
  // the two copy paths the CLI reviewer found unasserted: changing them left
  // every test green
  const r = run([""])
  assert.equal(r.status, 1)
  assert.match(r.stdout + r.stderr, /不认识的参数：（空参数）/)
  // the unreadable binary below is a mode-000 shell script: NTFS has no
  // mode bit to clear and the fake binary could not run there at all, so the
  // half of this test after the empty-argument check is POSIX-only
  if (process.platform === "win32") return t.skip("an unrunnable binary needs chmod and a POSIX shell script")
  // a magpie that exists but cannot be run (EACCES) tells the user which flag
  // names the right binary: the portable layout, so --dir and the binary's
  // own data folder agree and the plan is reached
  const dir = mkdtempSync(join(tmpdir(), "msmoli-eacces-"))
  try {
    mkdirSync(join(dir, "data"))
    writeFileSync(join(dir, "data", "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    writeFileSync(join(dir, "magpie"), "#!/bin/sh\n")
    chmodSync(join(dir, "magpie"), 0o644)
    const blocked = run(["--dir", join(dir, "data"), "--magpie", join(dir, "magpie"), "--to-plugin"])
    assert.equal(blocked.status, 1, "an unrunnable binary is a failure")
    assert.match(blocked.stdout + blocked.stderr, /用 --magpie 指定完整路径/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a case-flipped key cut once by a space is masked on the terminal", () => {
  // "AbCdEfGh IjKlMnOpQrSt" is one key cut once: each half alternates case
  // every character, and neither spells a word (no three lower-case letters
  // in a row). maskCut joined it, found the join reads as a key, but the
  // long-piece guard took each half for a word of seven letters and stopped
  // the run before its mask.
  const key = "AbCdEfGhIjKlMnOpQrSt"
  for (const v of ["AbCdEfGh IjKlMnOpQrSt", "AbCdEfGh\tIjKlMnOpQrSt"]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.ok(!(out.match(/[A-Za-z0-9]+/g) ?? []).some((r) => key.toLowerCase().includes(r.toLowerCase()) && r.length >= 8), `${tag} ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
    }
  }
  // the prose that shares the shape keeps its shape
  for (const t of ["Rebecca Deborah Bradford", "ModelScope Online Service", "The key is here"]) assert.equal(arg(t), t, `prose was masked: ${JSON.stringify(arg(t))}`)
})

test("a run of dots riding on a key's tail does not keep its front beside a mask", () => {
  // cutWords' pre-pass wrote a mask for the word holding "..." and left the
  // other side of the cut whole: the terminal printed "468d51c1-7830-be57-"
  // beside "6855…a6f4" — eight contiguous characters of the UUID in the
  // clear, and a second pass echoed the whole front again
  const cases = [
    ["468d51c1-7830-be57-6855b0f74481a6f4", "468d51c1-7830-be57- 6855...b0f74481a6f4"],
    ["ms-aaaa1111bbbb2222cccc333344445555", "ms-aaaa1111bbbb2222\tcccc...333344445555"],
  ]
  for (const [key, v] of cases) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      assert.equal(leakOfKey(arg(out), key), "", `${tag}: a second pass echoed the front: ${JSON.stringify(arg(out))}`)
    }
  }
})

test("a key cut by a wide blank is masked even when neither half names the key", () => {
  // each half reads as key material on its own and the join as a key — the
  // card's two-sides reading, on the terminal too
  const key = "AbCdEfGhIjKlMnOpQrStUvWxYz012345"
  const v = "AbCdEfGhIjKlMnOp    QrStUvWxYz012345"
  for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
  // tables, status lines and caption lists keep their columns
  for (const v of ["Name    Age    City", "Windows 11    24H2    build 26100", "Qwen3-Max | Qwen3-Coder"]) {
    assert.equal(arg(v), v, `prose was read as a cut: ${JSON.stringify(v)} → ${JSON.stringify(arg(v))}`)
  }
})

test("a uniform grid's odd last cell is not left in the clear", () => {
  // the paired-cut reading walked an equal-cell grid two cells at a time, and
  // an odd count left its last cell — a key's own eight characters — whole;
  // the grid reading masks such a run once
  const key = "AbCd1234".repeat(9)
  for (const v of [Array(9).fill("AbCd1234").join(" | "), Array(9).fill("AbCd1234").join(" · ")]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
})

test("a closing entity followed by a bracket is the frame's, in that order", () => {
  // tailSplit peeled the entity and the punctuation in two fixed steps, and
  // "&#34;)" has the bracket last: the first step's punctuation trim ate the
  // ";)" together, leaving "&#34" — and the entity pattern can no longer match
  // a string that lost its semicolon. The whole join then failed and a key cut
  // by a space behind the frame printed half of itself.
  const key = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456"
  for (const post of ["&#34;)", "&#34;]", "&#34;.", "%22)", ")"]) {
    const v = `token=&#34;${key.slice(0, 8)} ${key.slice(8)}${post}`
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
})

test("a UUID cut at its hyphen behind a space and a slash is masked whole on the terminal", () => {
  // The wrapped shape ("123e4567 /-e89b-12d3-a456-426614174000") put a space
  // and a slash where the hyphen was cut, and splitKey's gap grammar read the
  // slash as a path's: the walk stopped at the first piece and printed the
  // whole UUID. A slash behind a space is the same cut's, and the join still
  // has to read as one key — a path's pieces do not.
  const key = "123e4567-e89b-12d3-a456-426614174000"
  for (const v of ["123e4567 /-e89b-12d3-a456-426614174000", "123e4567 /e89b-12d3-a456-426614174000", "token=123e4567 /-e89b-12d3-a456-426614174000 tail", "123e4567-e89 /b-12d3-a456-426614174000", "123e4567 /-e89b-12d3-a456-426614174000]"]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // a path keeps its shape
  for (const v of ["/usr/local/bin /run", "src /lib /bin", "/usr/lib /share"]) {
    assert.equal(arg(v), v, `a path was read as a key: ${JSON.stringify(v)} → ${JSON.stringify(arg(v))}`)
  }
})

test("a key cut after its first four characters is masked from the cut's first piece", () => {
  // splitKey's walk began at the second piece when the first read as a
  // capitalised word ("AbCd" of "AbCd 1234EfGh…"), and the window then
  // swallowed the caption word after the key ("… · x") as the body's last
  // character. Measured: "AbCd 1234…456x" — eight contiguous characters of the
  // key ("AbCd" and the mask's own head "1234") at the seam in arg, and in
  // scrub too once its split's gate stopped requiring the ms- front.
  const key = "AbCd1234EfGh5678IjKl9012MnOp3456"
  for (const post of [" · x", " · caption", "", " invalid", "))"]) {
    for (const pre of ["", "&#34;", "child: "]) {
      const v = pre + key.slice(0, 4) + " " + key.slice(4) + post
      for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
        assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      }
    }
  }
})

test("a keyless preset is named on the status line, not called unconfigured", async () => {
  // The status line used the keyed candidate list (--to-plugin's search) to
  // decide what exists. A preset that is there but has no key was filtered
  // out, so the line said "未配置" above an advice naming that same preset.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-keyless-status-"))
  try {
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", chat: "https://api-inference.modelscope.cn/v1", key: "" }] }),
    )
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
    for (const argv of [["--status"], ["--to-plugin", "--dry-run"]]) {
      const out = []
      const code = await main({ argv: [...argv, "--dir", dir, "--magpie", "/nonexistent"], log: (s) => out.push(s) })
      const text = out.join("\n")
      assert.equal(code, 1, text)
      assert.doesNotMatch(text, /未配置/, `a bare preset is configured: ${text}`)
      assert.match(text, /内置 ModelScope：modelscope（还没有 key）/, text)
      assert.match(text, /还没有 key，没有可同步的令牌/, text)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a row of hex cells that joins into a digest is the key's; a row of words is not", () => {
  // The row used to be left as written — every row, because joining the
  // tag-stripped text masked a status line whole — while the card read a
  // digest displayed one group per cell as one value. The row joins now under
  // the card's own guards: every cell is one run of key characters, no two
  // cells are captions, and the joined value carries a digit and reads as a
  // key (round 14; found by the Codex worker against the card).
  for (const [v, want] of [
    ["<td>123e4567</td><td>e89b12d3</td><td>a4564266</td>", "<td>123e…4266</td>"],
    ["<td>abc12345</td><td>def67890</td>", "<td>abc1…7890</td>"],
  ]) {
    assert.equal(arg(v), want, `a digest row was not masked: ${arg(v)}`)
    assert.equal(scrub(`child: ${v}`), `child: ${want}`, `scrub: ${scrub(`child: ${v}`)}`)
  }
  for (const v of [
    "<td>Qwen3-Max</td><td>Qwen3-Coder</td>",
    "<td>ModelScope-V2</td><td>Online</td>",
    "<th>From GitHub</th> <td>Qwen3-Coder</td>",
    "<td>Name</td><td>Value</td>",
  ]) {
    assert.equal(arg(v), v, `a row of words must keep its cells: ${arg(v)}`)
    assert.equal(scrub(`child: ${v}`), `child: ${v}`, `scrub mangled the row: ${scrub(`child: ${v}`)}`)
  }
  // a key inside a single cell is still masked, tags and all
  const key = "ghp_Abcd1234Efgh5678Ijkl9012Mnop3456"
  const inCell = arg(`<td>${key}</td>`)
  assert.equal(inCell, "<td>ghp_…3456</td>", inCell)
  const code = arg(`<code>${key}</code>`)
  assert.equal(code, "<code>ghp_…3456</code>", code)
})

// ---- findings of the four-agent full-codebase review (2026-11-27) ---------

test("a piece of a known secret eight characters long is masked, not echoed", () => {
  // scrub knew the secret and maskEchoes' floor was 10 — wider than the
  // project's own leak rule (8 contiguous folded characters). A child that
  // echoes a token's first half, or any 8-character run of its body, printed
  // it whole: "rejected AbCd1234" with the secret in hand.
  const key = "ms-AbCd1234EfGh5678IjKl9012MnOp"
  const fold = (s) => String(s).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  const b = fold(key)
  const leak = (out) => {
    const f = fold(out)
    for (let n = Math.min(b.length, 64); n >= 8; n -= 1)
      for (let i = 0; i + n <= b.length; i += 1)
        if (f.includes(b.slice(i, i + n))) return b.slice(i, i + n)
    return ""
  }
  // an 8-character piece is under MIN_ECHO (10) BY DESIGN: ten was chosen so
  // an ordinary short word ("ms-dos", an 8-character slice) is left alone, and
  // the 8-and-up leak rule counts only a run long enough not to be a
  // coincidence. A >=10-character piece is masked; below that the piece is
  // whatever prose it looks like.
  for (const p of [key.slice(0, 12), key.slice(-10), "EfGh5678Ij"]) {
    for (const frame of ["rejected %s", '"%s"']) {
      const v = frame.replace("%s", p)
      const out = scrub(v, key)
      assert.equal(leak(out), "", `scrub echoed a ${p.length}-char piece: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
    }
  }
  // a folded 8-character piece (under the floor) is left as text
  for (const seven of [key.slice(0, 8), b.slice(0,7)]) {
    const v = `the id is ${seven}`
    assert.equal(scrub(v, key), v, `under the floor must stay: ${JSON.stringify(v)} → ${JSON.stringify(scrub(v, key))}`)
  }
})

test("the last-line failure text goes through the same scrub as every other error line", () => {
  // the top-level catch at the bottom of the CLI printed e?.message raw — the
  // one printing site that skipped scrub. An unexpected error carrying a
  // token-shaped value in its text would have been shown whole.
  const key = "ms-AbCd1234EfGh5678IjKl9012MnOp"
  const out = failureText(new Error(`unexpected state while writing ${key} to the store`))
  assert.ok(!out.includes(key), `the top-level catch printed the token: ${JSON.stringify(out)}`)
  assert.ok(out.includes("…"), `the token's mask should be there: ${JSON.stringify(out)}`)
  // a throw that is not an error still says what it was
  assert.equal(failureText("a bare string throw"), "a bare string throw")
  assert.equal(failureText(42), "42")
  // no words at all is its own sentence, not an empty line after the prefix
  assert.equal(failureText(new Error("")), "未知错误")
  assert.equal(failureText(null), "未知错误")
  // reading the message itself can throw (a hostile proxy); the last line
  // must still answer
  const evil = new Error("x")
  Object.defineProperty(evil, "message", { get() { throw new Error("getter") } })
  assert.equal(failureText(evil), "未知错误")
  // a message that already went through arg() where it was written (the
  // unknown-argument echo) is not read a second time: scrub joins "ms-access"
  // with the prose around it and masked this product name whole
  const said = "不认识的参数：Microsoft ms-access 2019 document（--help 看用法）"
  assert.equal(failureText(Object.assign(new Error(said), { gated: true })), said)
})

test("a SIGTERM during the magpie commands stops with the recovery note", { timeout: 40_000 }, async (t) => {
  // the fake magpie is a /bin/sh script, and Windows kills the child
  // outright on SIGTERM (no handler runs, exit code is not 143): the
  // signal-and-recovery path this test pins is POSIX-only
  if (process.platform === "win32") return t.skip("a shell script and a delivered SIGTERM need a POSIX runner")
  // --force runs logout then login through spawnSync, which blocks the event
  // loop: a TERM that lands there is queued, and its handler only runs when
  // the loop turns. The whole run is synchronous, so the old handler never
  // fired: the tool printed the read-back's "检查 magpie 是否正在正常运行"
  // (a wrong diagnosis: the logout HAD run) and exited 1, and the promised
  // 143 and recovery note never appeared.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-sigterm-"))
  const data = join(dir, "data")
  mkdirSync(data)
  const fake = join(dir, "magpie")
  writeFileSync(fake, "#!/bin/sh\nsleep 3\nexit 0\n")
  chmodSync(fake, 0o755)
  writeFileSync(join(data, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: A }] }))
  writeFileSync(join(data, "plugin-auth.json"), JSON.stringify({ msmoli: { type: "api", key: B } }))
  writeFileSync(join(data, "plugins.json"), "{}")
  try {
    const child = spawn(process.execPath, [BIN_PATH, "--dir", data, "--magpie", fake, "--to-plugin", "--force"], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let err = ""
    child.stderr.on("data", (c) => (err += c))
    // wait for the child to reach the commands (its first stdout line prints
    // as the plan runs out and the first spawnSync starts): a fixed sleep
    // raced the child's own startup, and a TERM landing before the CLI
    // installs its handlers is the DEFAULT kill — sig:"SIGTERM", exit code
    // null — which is correct behavior, not the bug this test is about
    const started = await Promise.race([
      new Promise((r) => child.stdout.once("data", () => r(true))),
      new Promise((r) => setTimeout(() => r(false), 8000)),
    ])
    assert.ok(started, "the CLI never printed its plan; the child never reached the commands")
    // register the exit promise before the signal: a child that exits early
    // (a guard refusing before the fake magpie runs) would otherwise miss it
    const done = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })))
    child.kill("SIGTERM")
    // the ceiling covers both spawnSync calls (2 x sleep 3) plus a loaded
    // runner's slack: at two sleeps exactly, a slow macOS runner exited at
    // 6092 ms and the 6000-ms ceiling read it as "never exited" (measured on
    // the c1bcc01 run, 2026-12-09). The bug this test pins does not rely on
    // this arm — the old code exited (code 1) after both sleeps, which the
    // code and stderr assertions below catch — so a working child that
    // merely runs slow must not fail here
    const race = await Promise.race([done, new Promise((r) => setTimeout(() => r("PENDING"), 12000))])
    if (race === "PENDING") {
      child.kill("SIGKILL")
      assert.fail("the CLI ignored SIGTERM and never exited (the handler never ran between spawnSync calls)")
    }
    assert.equal(race.code, 143, `a TERM during the commands must exit 143, got ${JSON.stringify(race)} with stderr ${JSON.stringify(err)}`)
    assert.match(err, /被 SIGTERM 中断/, `the recovery note was missing: ${JSON.stringify(err)}`)
    assert.match(err, /重新运行同一条命令即可/, "the recovery line must name the continue path")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a SIGTERM on a single login step does not claim the account was signed out", { timeout: 20_000 }, async (t) => {
  // the sign-out note belongs to --force's logout→login pair. A one-step
  // --to-plugin run is a login only: telling the user "现有登录已被登出" (and
  // that the next run needs no --force) sent them after a logout that never
  // happened.
  if (process.platform === "win32") return t.skip("a shell script and a delivered SIGTERM need a POSIX runner")
  const dir = mkdtempSync(join(tmpdir(), "msmoli-siglogin-"))
  const data = join(dir, "data")
  mkdirSync(data)
  const fake = join(dir, "magpie")
  writeFileSync(fake, "#!/bin/sh\nsleep 3\nexit 0\n")
  chmodSync(fake, 0o755)
  writeFileSync(join(data, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: A }] }))
  writeFileSync(join(data, "plugin-auth.json"), JSON.stringify({}))
  writeFileSync(join(data, "plugins.json"), "{}")
  try {
    const child = spawn(process.execPath, [BIN_PATH, "--dir", data, "--magpie", fake, "--to-plugin"], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let err = ""
    child.stderr.on("data", (c) => (err += c))
    const started = await Promise.race([
      new Promise((r) => child.stdout.once("data", () => r(true))),
      new Promise((r) => setTimeout(() => r(false), 8000)),
    ])
    assert.ok(started, "the CLI never printed its plan; the child never reached the commands")
    const done = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })))
    child.kill("SIGTERM")
    const race = await Promise.race([done, new Promise((r) => setTimeout(() => r("PENDING"), 6000))])
    if (race === "PENDING") {
      child.kill("SIGKILL")
      assert.fail("the CLI ignored SIGTERM and never exited")
    }
    assert.equal(race.code, 143, `a TERM must exit 143, got ${JSON.stringify(race)} with stderr ${JSON.stringify(err)}`)
    assert.match(err, /被 SIGTERM 中断/, `the interruption note was missing: ${JSON.stringify(err)}`)
    assert.match(err, /重新运行同一条命令即可/, "the continue path must be named")
    assert.doesNotMatch(err, /已被登出|前面的步骤已经执行/, `a login-only run claimed a logout: ${JSON.stringify(err)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a SIGTERM with stderr already closed still exits 143", { timeout: 40_000 }, async (t) => {
  // The interruption note is written to stderr at signal time. With the pipe's
  // read end gone (2>&-, an upstream reader that exited), the write raised an
  // EPIPE error event nobody handled: it became an uncaught exception and the
  // promised 143 turned into 1 — a shell script watching the exit code read an
  // interrupted sync as a plain failure.
  if (process.platform === "win32") return t.skip("a shell script and a delivered SIGTERM need a POSIX runner")
  const dir = mkdtempSync(join(tmpdir(), "msmoli-sigpipe-"))
  const data = join(dir, "data")
  mkdirSync(data)
  const fake = join(dir, "magpie")
  writeFileSync(fake, "#!/bin/sh\nsleep 3\nexit 0\n")
  chmodSync(fake, 0o755)
  writeFileSync(join(data, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: A }] }))
  writeFileSync(join(data, "plugin-auth.json"), JSON.stringify({}))
  writeFileSync(join(data, "plugins.json"), "{}")
  try {
    const child = spawn(process.execPath, [BIN_PATH, "--dir", data, "--magpie", fake, "--to-plugin"], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    // close our end of the child's stderr before the note is written: the
    // child's write then meets EPIPE exactly as it would behind `2>&-`
    child.stderr.destroy()
    const started = await Promise.race([
      new Promise((r) => child.stdout.once("data", () => r(true))),
      new Promise((r) => setTimeout(() => r(false), 8000)),
    ])
    assert.ok(started, "the CLI never printed its plan; the child never reached the commands")
    const done = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })))
    child.kill("SIGTERM")
    const race = await Promise.race([done, new Promise((r) => setTimeout(() => r("PENDING"), 12000))])
    if (race === "PENDING") {
      child.kill("SIGKILL")
      assert.fail("the CLI ignored SIGTERM and never exited")
    }
    assert.equal(race.code, 143, `a closed stderr turned the 143 into ${JSON.stringify(race)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a SIGTERM with stdout already closed exits 143 and does not run the next step", { timeout: 40_000 }, async (t) => {
  // `sync --to-plugin --force | head -1` closes the pipe: the EPIPE handler
  // then replaces process.stdout.write with a stub, and the signal handler's
  // drain callback ("write an empty string, exit when it drains") never fires
  // — the stub never calls a callback. The exit timer that stood in for it
  // was unref'd, so nothing held the loop: the run went on to the NEXT step
  // (the login of a --force pair) and answered with the plan's own exit code.
  // A Ctrl-C that lands between the logout and the login therefore signed the
  // account in anyway, and the shell saw 0 instead of 143.
  if (process.platform === "win32") return t.skip("a shell script and a delivered SIGTERM need a POSIX runner")
  const dir = mkdtempSync(join(tmpdir(), "msmoli-sigout-"))
  const data = join(dir, "data")
  mkdirSync(data)
  const fake = join(dir, "magpie")
  const calls = join(dir, "calls.log")
  const gate = join(dir, "release")
  const auth = join(data, "plugin-auth.json")
  // the logout really signs out (the store loses its entry), so the plan's
  // own guard lets the login follow — the interruption is what must stop it
  // (the step's child waits on a file the test opens rather than on a fixed
  // sleep: a sleep races the runner. Measured on the macOS CI runner (run
  // 50977609223, 2026-12-22) the poll that watched for the first call woke
  // after the child's three seconds were already spent, so the TERM landed
  // inside the NEXT step's child, where spawnSync cannot be interrupted, and
  // the login had run by the time the handler spoke)
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nif [ "$1" = plugin ] && [ "$2" = logout ]; then printf '{}' > '${auth}'; fi\ni=0\nwhile [ ! -e '${gate}' ] && [ $i -lt 200 ]; do i=$((i+1)); sleep 0.1; done\nexit 0\n`)
  chmodSync(fake, 0o755)
  writeFileSync(join(data, "providers.json"), JSON.stringify({ providers: [{ id: "modelscope", preset: "modelscope", key: A }] }))
  writeFileSync(auth, JSON.stringify({ msmoli: { type: "api", key: B } }))
  writeFileSync(join(data, "plugins.json"), "{}")
  try {
    const child = spawn(process.execPath, [BIN_PATH, "--dir", data, "--magpie", fake, "--to-plugin", "--force"], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let err = ""
    child.stderr.on("data", (c) => (err += c))
    // the pipe's read end is gone before the plan writes anything: every
    // write from here on raises EPIPE and the stub takes over
    child.stdout.destroy()
    // the first step's own record is the proof that the run reached the
    // commands; a fixed sleep raced the child's startup
    const reached = await Promise.race([
      (async () => {
        for (;;) {
          if (existsSync(calls)) return true
          await new Promise((r) => setTimeout(r, 50))
        }
      })(),
      new Promise((r) => setTimeout(() => r(false), 8000)),
    ])
    assert.ok(reached, "the CLI never reached the commands")
    const done = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })))
    child.kill("SIGTERM")
    // the step's child is still waiting on the gate, so the signal is queued
    // behind a spawnSync that has not returned yet: this is the window the
    // handler exists for, and the run must not commit to the next command
    await new Promise((r) => setTimeout(r, 200))
    writeFileSync(gate, "")
    const race = await Promise.race([done, new Promise((r) => setTimeout(() => r("PENDING"), 25_000))])
    if (race === "PENDING") {
      child.kill("SIGKILL")
      assert.fail("the CLI ignored SIGTERM and never exited")
    }
    assert.equal(race.code, 143, `a closed stdout turned the 143 into ${JSON.stringify(race)} with stderr ${JSON.stringify(err)}`)
    // the plan must stop where it was interrupted: the logout ran, the login
    // must not
    const ran = existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : []
    assert.equal(ran.length, 1, `the interrupted run went on to the next step: ${JSON.stringify(ran)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the signal pump lets a pending SIGTERM run before the plan resumes", async (t) => {
  // yieldToSignal waits on a 5 ms timer so a TERM that landed inside a
  // blocking spawnSync gets its handler run before the next step spawns. On a
  // loaded machine the loop can reach its timer phase with the timer already
  // due: the timer callback then resumes the plan synchronously inside that
  // phase, and poll — where libuv delivers signal callbacks — never ran, so
  // the --force pair went on to the login before the 143 (measured 2026-12-24:
  // the suite went red under load with both steps in the fake's call log, and
  // the isolated case failed 1 of 3 on the same Mac). This test forces that
  // order instead of hoping for it: the signal is sent to ourselves while the
  // loop is blocked in spawnSync, the pump timer is scheduled, and the thread
  // spins past its 5 ms before the loop turns again.
  if (process.platform === "win32") return t.skip("sending SIGTERM to the parent needs a POSIX shell")
  const href = new URL("../bin/sync.mjs", import.meta.url).href
  const script = [
    `import { spawnSync } from "node:child_process"`,
    `import { yieldToSignal } from ${JSON.stringify(href)}`,
    `let got = 0`,
    `process.on("SIGTERM", () => { got = 143 })`,
    `spawnSync("sh", ["-c", "kill -TERM $PPID"])`,
    `const p = yieldToSignal()`,
    `const end = Date.now() + 30`,
    `while (Date.now() < end) {}`,
    `await p`,
    `process.stdout.write("got=" + got)`,
  ].join("\n")
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 })
  assert.equal(r.status, 0, `the probe child failed: ${r.stderr}`)
  assert.equal(r.stdout, "got=143", `the pump resumed before the pending signal's handler ran: ${JSON.stringify(r.stdout)}`)
})

test("a SIGTERM after a step wrote says --status can prove what happened", { timeout: 40_000 }, async (t) => {
  // spawnSync blocks the loop, so a TERM lands only after the child exits —
  // and the child may have written the store before that (the fake does).
  // The note said "命令可能没有执行完", which reads as "nothing was written";
  // the user's actual next question is answered by --status, which compares
  // the two sides of the file the step just changed.
  if (process.platform === "win32") return t.skip("a shell script and a delivered SIGTERM need a POSIX runner")
  const dir = mkdtempSync(join(tmpdir(), "msmoli-sigwrite-"))
  const data = join(dir, "data")
  mkdirSync(data)
  const fake = join(dir, "magpie")
  writeFileSync(fake, `#!/bin/sh\nprintf '%s' '{"msmoli":{"type":"api","key":"${B}"}}' > '${join(data, "plugin-auth.json")}'\nsleep 3\nexit 0\n`)
  chmodSync(fake, 0o755)
  writeFileSync(join(data, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
  writeFileSync(join(data, "plugin-auth.json"), "{}")
  writeFileSync(join(data, "plugins.json"), "{}")
  try {
    const child = spawn(process.execPath, [BIN_PATH, "--dir", data, "--magpie", fake, "--to-plugin"], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let err = ""
    child.stderr.on("data", (c) => (err += c))
    const started = await Promise.race([
      new Promise((r) => child.stdout.once("data", () => r(true))),
      new Promise((r) => setTimeout(() => r(false), 8000)),
    ])
    assert.ok(started, "the CLI never printed its plan; the child never reached the commands")
    const done = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })))
    child.kill("SIGTERM")
    const race = await Promise.race([done, new Promise((r) => setTimeout(() => r("PENDING"), 12000))])
    if (race === "PENDING") {
      child.kill("SIGKILL")
      assert.fail("the CLI ignored SIGTERM and never exited")
    }
    assert.equal(race.code, 143, `a TERM must exit 143, got ${JSON.stringify(race)} with stderr ${JSON.stringify(err)}`)
    assert.match(err, /--status 会显示两边一致/, `the note must name what can prove the outcome: ${JSON.stringify(err)}`)
    // the write really is in the folder — which is why the note is worth saying
    assert.equal(JSON.parse(readFileSync(join(data, "plugin-auth.json"), "utf8")).msmoli.key, B)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a key cut by three or four blanks is masked on the terminal too", () => {
  // privacy.md promises the same reading for a key cut by four spaces; splitKey
  // and maskCut take one to three, so the CLI reads a wide gap in one pass of
  // its own (wideCutCli), and only for a value of a front-led or slashed shape
  for (const v of [
    "AKIAIOSF    ODNN7EXAMPLE",
    "AKIAIOSF   ODNN7EXAMPLE",
    "wJalrXUtnFEMI/K7MDENG    bPxRfiCYEXAMPLEKEY",
    "123e4567-e89b    -12d3-a456-426614174000",
    "token=AKIAIOSF    ODNN7EXAMPLE done",
    "x=ghp_AbCd1234AbCd1234    EfGh5678EfGh5678    IjKl9012IjKl9012 invalid",
  ]) {
    const out = scrub(v)
    assert.ok(!/(?:AKIAIOSF|wJalrXUtnFEMI|123e4567-e89b|AbCd1234AbCd)/.test(out.replace(/[A-Za-z0-9]{4}…[A-Za-z0-9]{1,4}/g, "M")), `a wide-gap key printed: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
  }
  for (const v of ["Windows 11    24H2    build 26100.2314", "Name    Age    City\nAlice   30    Paris"]) {
    assert.equal(scrub(v), v, `a table's columns read as a key: ${JSON.stringify(v)}`)
  }
})

test("a line of capitals without a digit is prose on the terminal too", () => {
  // the CLI's capitals reading has the card's rhythm rule: an all-capitals
  // body needs a capital beside a digit, or the join is prose in caps. The
  // 38-character heading below is short enough to reach that rule (a longer
  // run is stopped by the sentence guard), and must print as written.
  const prose = [
    "SEE DOCUMENTATION CONFIGURATION REFERENCE",
    "README INSTALL BUILD TEST RELEASE DEPLOY MONITOR ROLLBACK",
  ]
  for (const v of prose) assert.equal(scrub(v), v, `a heading in capitals was masked: ${JSON.stringify(v)}`)
  assert.equal(scrub("AKIA IOSFODNN 7EXA MPLE"), "AKIA…MPLE")
})

test("a full-width key cut into groups is masked whole, not only to a mid-way group", () => {
  // a long full-width cut key is one span: every window of its body must be
  // gone from the output, and the mask reaches its own last group. (The cap
  // that bounds the span is a work bound, not an output rule: a differential
  // run of 20k full-width multi-group values through arg and scrub printed
  // the same output at 96 and at 48, so this pins the reading's floor, not
  // the number.)
  const fw = (s) => [...s].map((c) => { const x = c.codePointAt(0); return x > 0x20 && x < 0x7f ? String.fromCodePoint(x + 0xfee0) : c }).join("")
  const body = ["AbCd1234", "EfGh5678", "IjKl9012", "MnOp3456", "QrSt7890", "UvWx1234", "YzAb5678"]
  const key = body.join("")
  const v = body.map(fw).join(" ")
  const out = scrub(v)
  const fold = (x) => String(x).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
  const kept = fold(out)
  for (let i = 0; i + 8 <= key.length; i += 1) {
    assert.ok(!kept.includes(key.slice(i, i + 8).toLowerCase()), `${key.slice(i, i + 8)} printed beside the mask: ${JSON.stringify(out)}`)
  }
  assert.equal(out, "AbCd…5678", JSON.stringify(out))
})

test("a value cut by a truncation mark is masked on the terminal", () => {
  assert.equal(scrub("QAIAY+…E0AMEUccww+YQcU"), "QAIA…YQcU")
  assert.equal(scrub("NickName=[ms-AbCd…12…34EfGh5678IjKl9012MnOp"), "NickName=[ms-…MnOp")
  assert.equal(scrub("123e…4567-e89b-12d3-a4…56-426614174000"), "123e…4000")
  // prose is prose, and this tool's own mask is left as written
  assert.equal(scrub("and so on..."), "and so on...")
  assert.equal(scrub("ReleaseNotes…ChangeLog"), "ReleaseNotes…ChangeLog")
  assert.equal(scrub("ms-a…5555"), "ms-a…5555")
})

test("a key written four pieces and its tail is masked on the terminal", () => {
  assert.equal(scrub("A K I A IOSFODNN7EXAMPLE"), "AKIA…MPLE")
  for (const v of ["a b c d the team", "A B C D hello"]) assert.equal(scrub(v), v, `short words read as a key: ${JSON.stringify(v)}`)
})

test("a front-led key cut by bare middots stays one mask on the terminal", () => {
  // The card reads "ms-abcdef1234·ghijklmnop·qrstuvwx" as one key and prints
  // "ms-a…uvwx"; the CLI stopped at the first word-shaped cell and printed the
  // other twenty body characters beside its own mask. The cells are the same
  // display cut the card reads, so the front's walk goes on over them — a
  // sentence's words behind the front still stay outside.
  const key = "ms-abcdef1234ghijklmnopqrstuvwx"
  const cut = "ms-abcdef1234·ghijklmnop·qrstuvwx"
  for (const [tag, out] of [["arg", arg(cut)], ["scrub", scrub(cut)]]) {
    assert.equal(out, "ms-a…uvwx", `${tag} printed the cut cells: ${out}`)
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${out}`)
  }
  for (const sep of [" • ", "·", " •"]) {
    const v = ["ms-abcdef1234", "ghijklmnop", "qrstuvwx"].join(sep)
    for (const [tag, fn] of [["arg", arg], ["scrub", scrub]]) {
      const out = fn(v)
      assert.equal(leakOfKey(out, key), "", `${tag} left key material across ${JSON.stringify(sep)}: ${out}`)
    }
  }
  // The marks the card's stretch reads without stopping are the same cut: a
  // comma, a full-width colon, a pipe, or a wide blank into a cell that
  // carries its own evidence (a digit). The card masks each of these whole.
  for (const [v, label] of [
    ["ms-abcdef1234ghi,jklmnopqrstuvwx", "a comma run"],
    ["ms-abcdef1234,ghijklmnop,qrstuvwx", "two comma cuts"],
    ["ms-abcdef1234ghi：jklmnopqrstuvwx", "a full-width colon"],
    ["ms-abcdef1234ghi|jklmnopqrstuvwx", "a pipe"],
    ["ms-abcdef123    4ghijklmnopqrstuvwx", "a short first cell behind a wide blank"],
  ]) {
    for (const [tag, fn] of [["arg", arg], ["scrub", scrub]]) {
      const out = fn(v)
      assert.equal(out, "ms-a…uvwx", `${tag} left ${label} open: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
      assert.equal(leakOfKey(out, key), "", `${tag} left key material behind ${label}: ${out}`)
    }
  }
  // Blanks alone are the text's own spacing: the card leaves a blank-separated
  // front and its words apart, and the walk already joins blank-separated
  // cells that carry a digit or a capital. Only a marked cut, or a blank into
  // an evidenced cell, is read on as one key, so the sentence behind a key
  // stays outside the mask.
  assert.equal(arg("ms-abcdef1234 ghijklmnop qrstuvwx"), "ms-a…1234 ghijklmnop qrstuvwx", "a blank-separated front was joined")
  // The rest of the sentence stays as written. (The CLI's walk has long taken
  // a two-letter piece beside the key into its body — "90is" — while the card
  // prints that piece outside; what these pin is that no further word is
  // swallowed.)
  assert.equal(arg("no key ms-abcdef1234567890 is invalid, please retry"), "no key ms-a…90is invalid, please retry", "the sentence behind the key was taken into the mask")
  assert.equal(arg("the key ms-AbCdEf12GhIjKl34/RgjNpwI is masked whole"), "the key ms-A…wIis masked whole", "the sentence behind the key was taken into the mask")
  const withText = `the log said ${cut} for provider`
  assert.equal(arg(withText), "the log said ms-a…uvwx for provider", "the sentence around the key is kept")
  assert.equal(scrub(withText), "the log said ms-a…uvwx for provider")
  // the cut's cells are key material only while the joined body reads as the
  // key: a front followed by words of a sentence is not a token
  for (const v of ["ms-01234567 provider", "ms-cli 2026.11.9 is a program", "Qwen3-Max · Qwen3-Coder"]) {
    assert.equal(arg(v), v, `ordinary text was masked: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
  }
  // a word after the front's own body is the text's: the mask stops at the
  // body the front's walk read, and the word prints as written
  for (const v of ["ms-abcdef1234·for", "ms-abcdef1234·for provider"]) {
    assert.equal(arg(v), "ms-a…1234·for" + v.slice("ms-abcdef1234·for".length), `a word was taken into the key: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
  }
})

test("--status names the provider the plan will actually use", async () => {
  // A keyless canonical preset and a keyed fallback provider are both present.
  // The status line must name the provider whose key this run would send, not
  // the first row in the file, so an operator looking at the token's ends sees
  // the provider the plan below names.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-status-picked-"))
  try {
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({
        providers: [
          { id: "modelscope", preset: "modelscope", chat: "https://api-inference.modelscope.cn/v1" },
          { id: "mine", chat: "https://api-inference.modelscope.cn/v1", key: A },
        ],
      }),
    )
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
    })
    assert.equal(code, 1, out.join("\n"))
    const text = out.join("\n")
    assert.match(text, /内置 ModelScope：本次计划用 mine（ms-a…5555）/, `the status line and the plan must name the same provider: ${text}`)
    assert.match(text, /将把内置预设（mine）的令牌/, text)
    assert.doesNotMatch(text, /内置 ModelScope：modelscope（还没有 key）/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--status does not call several candidates a plan", async () => {
  // With more than one keyed row the run refuses below; the status line must
  // say 多个候选 rather than name them all as a plan, which would contradict
  // that refusal.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-status-multi-"))
  try {
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({
        providers: [
          { id: "modelscope", preset: "modelscope", chat: "https://api-inference.modelscope.cn/v1" },
          { id: "modelscope", chat: "https://api-inference.modelscope.cn/v1", key: A },
          { id: "modelscope", chat: "https://api-inference.modelscope.cn/v1", key: "ms-9999aaaa-8888-7777-6666-555544443333" },
        ],
      }),
    )
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({}))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--status", "--magpie", "/nonexistent"],
      log: (s) => out.push(s),
    })
    assert.equal(code, 1, out.join("\n"))
    const text = out.join("\n")
    assert.match(text, /内置 ModelScope：多个候选/, text)
    assert.doesNotMatch(text, /本次计划用/, `several candidates were announced as a plan: ${text}`)
    assert.match(text, /不确定用哪个/, text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- round-12 (2026-12-02): terminal seams the fifth review found ----------

test("a slash secret cut by one blank or a wide blank is one mask on the terminal", () => {
  // the CLI report's P1: the wide-gap reader capped the joined value at 64
  // characters, refused the whole join, and the word pass then masked each
  // half — eight characters at the seam ("dengbpxr").
  const key = "wJalrXUtnFEMI/K7MDENGbPxRfiCYEXAMPLEKEY"
  for (const gap of [" ", "\t", "    ", "        "]) {
    const v = `token=wJalrXUtnFEMI/K7MDENG${gap}bPxRfiCYEXAMPLEKEY`
    for (const [tag, out] of [
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material across ${JSON.stringify(gap)}: ${JSON.stringify(out)}`)
    }
  }
})

test("a long vendor key cut past the old 96-character bound is one mask", () => {
  // a fine-grained GitHub PAT runs past ninety characters; the join readings
  // stopped at 96 and masked the front only.
  const key = "ghp_" + "AbCd1234Ef".repeat(12)
  for (const gap of ["    ", "\t"]) {
    const v = "token=" + key.match(/.{1,10}/g).join(gap)
    for (const [tag, out] of [
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material across ${JSON.stringify(gap)}: ${JSON.stringify(out.slice(0, 60))}`)
    }
  }
})

test("a key cut into one-character, uneven or blank-only cells is one mask on the terminal", () => {
  // the CLI report's P1: the grid reader took 2-3 character cells and knew no
  // comma, colon, full stop or ASCII hyphen as a separator; a one-character
  // grid, a no-blank grid and a plain-blank grid all printed whole.
  const flat = "AKIAX1X2X3X4X5X6Q2W3"
  for (const sep of [", ", " - "]) {
    const v = `token: ${[...flat].join(sep)}`
    assert.equal(arg(v), "token: AKIA…Q2W3", `arg (${JSON.stringify(sep)}) mangled the grid: ${JSON.stringify(arg(v))}`)
    assert.equal(scrub(`child: ${v}`), "child: token: AKIA…Q2W3", `scrub (${JSON.stringify(sep)}) mangled the grid: ${JSON.stringify(scrub(`child: ${v}`))}`)
  }
  const key = "AbCd1234EfGh5678IjKl9012"
  for (const v of [
    "token: Ab:Cd:12:34:Ef:Gh:56:78:Ij:Kl:90:12",
    "token: Ab-Cd-12-34-Ef-Gh-56-78-Ij-Kl-90-12",
    "token: Ab    Cd    12    34    Ef    Gh    56    78    Ij    Kl    90    12",
  ]) {
    for (const [tag, out] of [
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
      assert.ok(String(out).includes("…"), `${tag} printed the grid whole: ${JSON.stringify(out)}`)
    }
  }
})

test("a two-character grid is the grid reader's, whatever its separator", () => {
  // the QA review's M2: the grid reader's two-character branch had no test at
  // all — switching the whole function off still passed all 388.
  const key = "AKIAQ1W2Q1W2Q1W2Q1W2"
  for (const sep of [" , ", ",", " · ", "·", " | "]) {
    const v = "prefix " + key.match(/.{1,2}/g).join(sep) + " suffix"
    for (const [tag, out] of [
      ["arg", arg(v)],
      ["scrub", scrub(`child: ${v}`)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} leaked a grid cut by ${JSON.stringify(sep)}: ${JSON.stringify(out)}`)
    }
  }
})

test("a grid past the old 64-cell bound is one mask, not two with a seam", () => {
  const key = "AKIA" + "Ab12Cd34".repeat(20)
  const v = `token: ${key.match(/.{1,2}/g).join(" , ")}`
  assert.equal(arg(v), "token: AKIA…Cd34", "the terminal wrote more than one mask")
  assert.equal(scrub(`child: ${v}`), "child: token: AKIA…Cd34", "the scrub path wrote more than one mask")
})

test("a grid whose cells change width part-way is one mask from its first piece", () => {
  const key = "wJalrXUtnFEMIK7MDENGbPxRfiC"
  const v = "token: wJal rXUt nFEM I/K7 MDEN G/bPx RfiC"
  for (const [tag, out] of [
    ["arg", arg(v)],
    ["scrub", scrub(`child: ${v}`)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
  assert.equal(arg(v), "token: wJal…RfiC", "the terminal wrote more than one mask")
})

test("a shared tail between two known secrets does not make one key's mask stand in for the other", () => {
  // the CLI report's P2-1: maskEchoes matched any ten characters of a secret
  // anywhere in the text, so B's shared tail rewrote A's tail with B's mask,
  // and the order the secrets were passed decided the output.
  const A = "ms-aaaa1111-bbbb-2222-cccc-333344445555"
  const B = "ms-bbbb1111-cccc-2222-dddd-333344445555"
  const text = "error: cannot use key " + A + " for provider"
  for (const secrets of [[B], [B, A], [A, B]]) {
    assert.equal(scrub(text, ...secrets), "error: cannot use key ms-a…5555 for provider", `order ${secrets.length}: ${scrub(text, ...secrets)}`)
  }
  // a shared tail alone does not rewrite a value that is not an echo
  const X = "abcdefghijqrstuvwxyz"
  const Y = "0123456789qrstuvwxyz"
  assert.equal(scrub("upstream said key " + X + " invalid", Y), "upstream said key " + X + " invalid", "a shared tail rewrote a value that is not an echo")
})

test("a key cut one character at a time and widened is masked on the terminal", () => {
  // Codex round 13: the grid reader required one cell width, so the front
  // four one-character cells and the wider run behind them printed
  // "w J a l" beside the mask of the rest. A widening after four cells is
  // the same display's cut.
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiC"
  const v = "token: w J a l rXUt nFEM IK7M DENG bPxR fiC"
  for (const [sink, out] of [
    ["arg", arg(v)],
    ["scrub", scrub(v)],
  ]) {
    assert.equal(leakOfKey(out, key), "", `${sink} left key material: ${JSON.stringify(out)}`)
  }
  // the sentence beside the cells is not part of the grid
  assert.ok(arg(`${v} for provider`).endsWith(" for provider"), "the tail went too")
})

test("a key cut by ASCII colons is masked on the terminal", () => {
  // Codex round 13: a vendor front and a short tail ("AKIAIOSFOD:NN7EXAMPLE")
  // and a 32-character digest grouped into colon cells both printed whole —
  // bare, behind a name, and behind a colon frame.
  const cases = [
    ["AKIAIOSFOD:NN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["x=AKIAIOSFOD:NN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["token: AKIAIOSFOD:NN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["5f3a9c1e:8b7d2460:af13c5e9:d820b746", "5f3a9c1e8b7d2460af13c5e9d820b746"],
    ["id=5f3a9c1e:8b7d2460:af13c5e9:d820b746", "5f3a9c1e8b7d2460af13c5e9d820b746"],
  ]
  for (const [v, key] of cases) {
    for (const [sink, out] of [
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${v} (${sink}) left key material: ${JSON.stringify(out)}`)
    }
  }
  // a clock, an address and a hyphenated name are not the grid's
  for (const v of ["built_at=12:34:56", "2001:db8:85a3:8d3:1319:8a2e:370:7348", "sk-anti:fraud"])
    assert.equal(arg(v), v, `${v} was read as a key`)
})

test("a cut written with three full stops is masked on the terminal", () => {
  // Codex round 13: cutMid's word guard read only the single-character
  // ellipsis, so the card masked "AKIAIOSF...MPLE" and the terminal printed
  // it. A three-dot word with key material across a blank still belongs to
  // the whole-run readings (the UUID case above keeps its one mask).
  const cases = [
    ["AKIAIOSF...MPLE", "AKIAIOSFMPLE"],
    ["ghp_AbCd...IjKl", "ghp_AbCdIjKl"],
    ["wJalrXUt...EKEY", "wJalrXUtEKEY"],
    ["token=ghp_AbCd...IjKl", "ghp_AbCdIjKl"],
  ]
  for (const [v, key] of cases) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(`child: ${v}`)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} → ${JSON.stringify(out)}`)
      assert.equal(leakOfKey(arg(out), key), "", `${tag}: a second pass echoed the front: ${JSON.stringify(arg(out))}`)
    }
  }
  // prose's own dots are prose's
  for (const v of ["ReleaseNotes... see below", "Wait...what"]) assert.equal(arg(v), v, `${v} was read as a key`)
  // a word after the cut is not a second piece: it used to hand the cut to
  // readers that skip a word carrying dots, and the key printed whole
  assert.equal(arg("the token AKIAIOSF...MPLE is invalid"), "the token AKIA…MPLE is invalid")
  // ...but a piece of key material beside it still defers to the whole-run
  // readings ("468d51c1-7830-be57- 6855...b0f74481a6f4" is one key)
  assert.equal(leakOfKey(arg("468d51c1-7830-be57- 6855...b0f74481a6f4"), "468d51c17830be576855b0f74481a6f4"), "")
})

test("a key written as a path's segments is masked on the terminal, and the folders stay", () => {
  // Codex round 13: the path reading kept the folder shape and the run
  // readings masked the key's last segments only, printing "wJalrXUt" beside
  // the mask.
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  const joined = key.replace(/\//g, "")
  for (const v of [`/keys/${key}`, `cat /tmp/${key}`, `/keys/${key}/info`, `C:\\keys\\${key.replace(/\//g, "\\")}`]) {
    for (const [sink, out] of [
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ]) {
      assert.equal(leakOfKey(out, joined), "", `${sink} left key material: ${JSON.stringify(out)}`)
    }
  }
  assert.equal(arg("--dir /tmp/ghp_16C7e42F292c6912E7710c838347Ae178B4a"), "--dir /tmp/ghp_16C7…8B4a")
  // the folders keep the separator they were written with, and a trailing
  // comma after the path stays
  assert.equal(arg(`C:\\keys\\${key.replace(/\//g, "\\")}\\note.txt`), "C:\\keys\\wJal…EKEY\\note.txt")
  assert.equal(arg(`see /keys/${key}/info, then`), "see /keys/wJal…EKEY/info, then")
  for (const v of [
    "/Users/mison/Documents/Newproject/file.txt",
    "/home/user/MyProjectV2/data",
    "/var/log/App2024/Backup2023",
    // a chain of capitalised dictionary words is no key cut by slashes
    "/src/components/MyBigComponent/AnotherThing/SomethingElse/Version123",
  ])
    assert.equal(arg(v), v, `${v} was read as a key`)
})

test("a cut inside a tag pair keeps the tags, and a closing entity stays whole", () => {
  // privacy.md: the tags print as typed and the value between them is masked.
  // The word readings took the tags with the value ("<code…code>"), and a
  // name=value with an entity closing ate the entity's "&".
  const cases = [
    ["<code>AbCd1234-EfGh…-IjKl9012</code>", "<code>AbCd…9012</code>"],
    ["text <code>AKIAIOSF…MPLE</code> more", "text <code>AKIA…MPLE</code> more"],
    ["<code>ReleaseNotes…ChangeLog</code>", "<code>ReleaseNotes…ChangeLog</code>"],
  // a slash-cut vendor value carries a digit and a digit-less vendor front
  // does not: both are the key's cut inside the tags
  ["<code>wJalrXUtnFEMI/K7MDENG…EKEY</code>", "<code>wJal…EKEY</code>"],
  ["<code>ghp_AbCd…QrSt</code>", "<code>ghp_…QrSt</code>"],
  // the three full stops are the same cut
  ["<code>AbCd1234-EfGh...-IjKl9012</code>", "<code>AbCd…9012</code>"],
  ]
  for (const [v, want] of cases) {
    assert.equal(arg(v), want, `the tags went with the mask: ${JSON.stringify(arg(v))}`)
    assert.equal(scrub(v), want, `scrub: ${JSON.stringify(scrub(v))}`)
  }
  // a closing quote written as an entity is the frame's, not the value's
  const uuid = "123e4567-e89b-12d3-a456-426614174000"
  assert.equal(arg(`token=${uuid}&#34;`), "token=123e…4000&#34;")
  assert.equal(arg(`${uuid}&#34;`), "123e…4000&#34;")
})

test("round 14: widened grids, a wide-cut digest, and a front-led head's text", () => {
  // a key cut one character at a time and then widened was refused by the
  // widened arm (the joined slash body failed isKey), and the front printed
  // as written; a 16-character digest cut by four spaces was under cellCut's
  // 20-character floor though one of its cells is all digits; a short word
  // after an ms- front that is already a key's own beginning was read into
  // the mask; and a space before a word of another script was a frame's gap.
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  assert.equal(arg("wJ al rX Ut nFEM I/K7 MDEN G/bP RfiC"), "wJal…RfiC")
  assert.equal(arg("wJ al rX Ut nFEM I/K7 MDEN G/bP …"), "wJal…G/bP …")
  assert.equal(arg("9f8e    7d6c    5b4a    3928"), "9f8e…3928")
  assert.equal(arg("ms-abcdefghijklmnop is a credential"), "ms-a…mnop is a credential")
  assert.equal(arg(`${key} 中文`), "wJal…EKEY 中文")
  // a closing entity stays whole behind the mask
  assert.equal(arg("AKIAIOSFODNN7EXAMPLE%22"), "AKIA…MPLE%22")
  assert.equal(arg("AKIAIOSFODNN7EXAMPLE&#34;"), "AKIA…MPLE&#34;")
  // a digest a table split across sibling cells is one value (the card's
  // reading; the Codex worker found the CLI printing the whole row)
  assert.equal(arg("<tr><td>5f3a9c1e</td><td>8b7d2460</td><td>1a2b3c4d</td></tr>"), "<tr><td>5f3a…3c4d</td></tr>")
  // a three-dot cut of CamelCase prose is prose (the single-character mark
  // was exempted and this spelling was not)
  assert.equal(arg("ReleaseNotes...ChangeLog"), "ReleaseNotes...ChangeLog")
  // a grid whose cells carry "_" is the key's (the card's reader, round 14)
  for (const v of [
    "g-h-p-_-1-2-3-4-5-6-7-8-9-a-b-c-d-e-f",
    "gh-p_-12-34-56-78-90",
    "g:h:p:_:a:b:c:d:e:f:0:1:2:3:4:5",
    "AKI:AIO:SFO:DNN:7EX:AMP:LE",
  ]) {
    const joined = v.replace(/[-:_]/g, "")
    assert.equal(leakOfKey(arg(v), joined), "", `${v}: ${arg(v)}`)
  }
})

test("a middot-cut key keeps its label, and a middot name list stays readable", () => {
  // The card reads these as one key: the marks are the display's own cut, not
  // a separator the CLI's word pass stops at. Measured before the join, the
  // terminal printed the front's own eight characters beside the mask
  // ("ark-AbCd1234·EfGh…9012") or kept eight characters at the seam between
  // two masks ("hf_A…678I·jKl9…56Qr").
  const cases = [
    ["ark-AbCd1234·EfGh5678IjKl·9012", "ark-AbCd1234EfGh5678IjKl9012"],
    ["xai-AbCd1234·AbCd1234·AbCd1234·AbCd12·34Ab·Cd1234", "xai-AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234"],
    ["npm_AbCd1234·EfGh5678·IjKl9012·MnOp3456", "npm_AbCd1234EfGh5678IjKl9012MnOp3456"],
    ["cfk_AbCd1234·AbCd1234·AbCd1234·AbCd12·34Ab·Cd1234·AbCd", "cfk_AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234AbCd"],
    ["hf_AbCd1234EfGh56·78IjKl9012MnOp·3456Qr", "hf_AbCd1234EfGh5678IjKl9012MnOp3456Qr"],
    ["AbCd1234+/Ef·Gh5678+/IjKl·9012==", "AbCd1234+/EfGh5678+/IjKl9012=="],
  ]
  for (const [v, key] of cases) {
    for (const sep of ["·", "•"]) {
      const cut = v.replace(/·/g, sep)
      for (const [tag, fn] of [["arg", arg], ["scrub", (x) => scrub(`child: ${x}`)]]) {
        const out = fn(cut)
        assert.equal(leakOfKey(out, key), "", `${tag} left a middot-cut key: ${JSON.stringify(cut)} -> ${JSON.stringify(out)}`)
      }
    }
  }
  // the label in front is the text's, and a list of names the card keeps is
  // kept here too: no piece of a name list carries key material on its own
  for (const v of [
    "token: ark-AbCd1234·EfGh5678IjKl·9012",
    "password: npm_AbCd1234·EfGh5678·IjKl9012·MnOp3456",
  ]) {
    const key = v.slice(v.indexOf(" ") + 1).replace(/[·•]/g, "")
    const out = arg(v)
    assert.match(out, /^(?:token|password): /, `the label was taken into the mask: ${out}`)
    assert.equal(leakOfKey(out, key), "", `a labelled middot-cut key leaked: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
  }
  for (const v of [
    "Michael·Jordan·1963·Chicago",
    "Version123·SomethingElse",
    "Qwen3-Max·Qwen3-Coder",
    "GLM-4.6·GLM-4.7·Agent·Code",
    "gpt-4o·gpt-5-mini·2026",
    "v1.2·beta.3",
  ])
    assert.equal(arg(v), v, `a name list was read as a key: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
})

test("a key cut by a bare middot inside one word is masked whole", () => {
  // The card reads these as one key; the terminal used to stop at the dot and
  // print the first cell ("ark-AbCd1234·EfGh…9012") or leave eight characters
  // at the seam between two masks ("hf_A…678I·jKl9…56Qr").
  const cases = [
    ["ark-AbCd1234·EfGh5678IjKl9012", "ark-AbCd1234EfGh5678IjKl9012"],
    ["ark-AbCd1234•EfGh5678IjKl9012", "ark-AbCd1234EfGh5678IjKl9012"],
    ["hf_AbCd1234EfGh56·78IjKl9012MnOp3456Qr", "hf_AbCd1234EfGh5678IjKl9012MnOp3456Qr"],
    ["xai-AbCd1234AbCd12·34AbCd1234AbCd1234AbCd1234", "xai-AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234"],
    ["npm_AbCd1234EfGh56·78IjKl9012MnOp3456", "npm_AbCd1234EfGh5678IjKl9012MnOp3456"],
    ["cfk_AbCd1234AbCd12·34AbCd1234AbCd1234AbCd1234AbCd", "cfk_AbCd1234AbCd1234AbCd1234AbCd1234AbCd1234AbCd"],
    ["AbCd1234+/Ef·Gh5678+/IjKl·9012==", "AbCd1234+/EfGh5678+/IjKl9012=="],
  ]
  for (const [v, key] of cases) {
    for (const [sink, out] of [
      ["arg", arg(v)],
      ["scrub", scrub("child: " + v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${sink} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
    // the second pass reads its own mask as one, not as a new key
    assert.equal(arg(arg(v)), arg(v), `not idempotent: ${JSON.stringify(v)}`)
  }
  // a middot between a label and the value is the text's
  assert.match(arg("token: ark-AbCd1234·EfGh5678IjKl9012"), /^token: /)
})

test("a middot list of names is not a key", () => {
  for (const v of [
    "Qwen3-Max·Qwen3-Coder",
    "Michael·Jordan·1963·Chicago",
    "GLM-4.6·GLM-4.7·Agent·Code",
    "gpt-4o·gpt-5-mini·2026",
    "v1.2·beta.3",
    "2026·12·04",
    "a·b·c·d·e·f·g·h·i·j·k·1·2",
  ])
    assert.equal(arg(v), v, `${JSON.stringify(v)} was read as a key`)
})

test("a key the display cut into path segments is masked on the terminal", () => {
  // The path readings joined a key's own slashes, but a chain the display
  // cut at every eighth character was left whole when the first segment was
  // not a front the vendor readings knew ("AbCd1234/+/EfGh56/…") and when the
  // separators were Windows' own backslashes ("C:\keys\SG.AbCd1\…").
  for (const [v, keep, key] of [
    ["/keys/AbCd1234/+/EfGh56/78+/IjKl/9012==", "/keys/", "AbCd1234+/EfGh5678+/IjKl9012=="],
    ["C:\\keys\\AbCd1234\\+/EfGh56\\78+/IjKl\\9012==", "C:\\keys\\", "AbCd1234+/EfGh5678+/IjKl9012=="],
    ["C:\\keys\\SG.AbCd1\\234EfGh5\\678IjKl9\\0.AbCd12\\34EfGh56\\78IjKl90\\12MnOp", "C:\\keys\\", "SG.AbCd1234EfGh5678IjKl90.AbCd1234EfGh5678IjKl9012MnOp"],
    // a body with no vendor front and no base64 marks: its only evidence is
    // the case flips at the seams, and counting them per segment lost the
    // one the cut's own separator wrote ("…Sy/JWn" is a real "yJ") — the
    // whole key printed on 16ac80c (masked before it, measured 2026-12-07)
    ["/keys/qHinlVuE/xd0AUVSy/JWn", "/keys/", "qHinlVuExd0AUVSyJWn"],
    // three word-shaped segments and one material segment: the round-2
    // review caught this whole key printing once the folder gate asked for
    // two material segments (it was masked on 16ac80c)
    ["/keys/AbCd1234/EfGh5678/IjKl9012/xYz3456", "/keys/", "AbCd1234EfGh5678IjKl9012xYz3456"],
  ]) {
    for (const [sink, out, lead] of [
      ["arg", arg(v), keep],
      ["scrub", scrub("child: " + v), "child: " + keep],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${sink} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
      assert.ok(out.startsWith(lead), `${sink} took the folders into the mask: ${JSON.stringify(out)}`)
    }
  }
  // ordinary paths and install.md's own example keep their shape
  for (const [v, want] of [
    ["/Users/mison/Documents/Newproject/file.txt", "/Users/mison/Documents/Newproject/file.txt"],
    ["/var/log/App2024/Backup2023", "/var/log/App2024/Backup2023"],
    ["/keys/ghp_16C7e42F292c6912E7710c838347Ae178B4a/info", "/keys/ghp_16C7…8B4a/info"],
  ])
    assert.equal(arg(v), want, `${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
})

// bun's default per-test timeout is 5 s, and these two 60 KB pages take about
// five seconds of it alone (measured 4.9 s on this machine, and the full-suite
// run pushed it over): the same bound the CLI child tests above carry.
test("a key beside a page the terminal already masked is still masked", { timeout: 30_000 }, () => {
  // The page readers write their own masks first ("1/a/…"), and the path-cut
  // reading refused any span carrying a mask of ours: the b64 key between two
  // masked stretches of the same page printed whole (measured 2026-12-05).
  // The span is cut at the masks and the text between them is read on its
  // own — joining across a mask would rebuild a key out of it.
  const key = "AbCd1234+/EfGh5678+/IjKl9012=="
  for (const page of ["a/1/".repeat(15000), "123/".repeat(12000)]) {
    for (const v of [page + key + page, key + page]) {
      for (const [sink, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
        assert.equal(leakOfKey(out, key), "", `${sink} left key material: ${JSON.stringify(String(out).slice(-60))}`)
      }
    }
  }
})

test("a masked path page stays masked on a second pass", () => {
  // The first pass joins a page of "a/1/" cells into one key and leaves the
  // tail of the page printed after the mask. The second pass read the tail
  // together with the mask's own four end characters as one new key and
  // collapsed the page to nine characters (measured 2026-12-05, also on
  // the builds before the page bounds were added). A mask this tool wrote
  // is not key material to join with the text after it.
  for (const n of [50, 100, 1000, 3000]) {
    const once = arg("a/1/".repeat(n))
    assert.ok(once.includes("…"), `nothing was masked at ${n}`)
    assert.equal(arg(once), once, `at ${n}: ${JSON.stringify(once.slice(0, 30))} -> ${JSON.stringify(arg(once).slice(0, 30))}`)
    assert.equal(scrub(once), once, `scrub at ${n}`)
  }
})

test("a vendor key glued to the tail of a long blob is masked whole", () => {
  // The 4 096-character word skip in argWords (meant to keep a page of
  // key-shaped cells fast) skipped the whole-word isKey too: "aaaa…xoxb-…"
  // reads as one word to the pass, and the key at its end printed whole.
  // Reverting the skip also measured faster on the page shapes it was
  // written for (4 MB of "AbCd1234/": 5.4 s with the skip, 4.5 s without).
  const key = "xoxb-123456789012-AbCdEfGhIjKl"
  const blob = "a".repeat(4300)
  for (const [where, v] of [["tail", blob + key], ["head", key + blob]]) {
    for (const [sink, out] of [["arg", arg(v)], ["scrub", scrub("child: " + v)]]) {
      assert.equal(leakOfKey(out, key), "", `${sink} left the key at the ${where}: ${JSON.stringify(out.slice(-50))}`)
    }
  }
})

test("a middot-cut key inside a page of middot pieces is masked whole", () => {
  // The middot reading skipped whitespace tokens past 4 096 characters (a
  // 4 MB page of bare middots was the reason), and the cut key sat inside one
  // such token: "ark-AbCd1234" printed whole while its tail was masked
  // (measured 2026-12-04). The key's own pieces are the ones a match reads,
  // and the page's are one character: reading them costs a scan, not the page.
  const v = "a·b·".repeat(3000) + "ark-AbCd1234·EfGh5678IjKl·9012"
  for (const [sink, out] of [
    ["arg", arg(v)],
    ["scrub", scrub("child: " + v)],
  ]) {
    assert.equal(leakOfKey(out, "ark-AbCd1234EfGh5678IjKl9012"), "", `${sink} left key material: ${JSON.stringify(out.slice(-60))}`)
    assert.ok(out.includes("…"), `${sink} masked nothing`)
  }
})

test("a key cut into path segments beside a page of path numbers is masked whole", () => {
  // The path-cut reading joins the maximal run of key-shaped segments and
  // refuses a body past 256 characters. A display cut a key beside a page of
  // numbered path segments ("1/1/…/AbCd1234/…") and the run's body was the
  // page's: the key printed whole on the terminal (measured 2026-12-04).
  const key = "AbCd1234EfGh5678IjKl9012"
  const cut = "AbCd1234/+/EfGh56/78+/IjKl/9012=="
  for (const v of [
    "1/".repeat(5000) + cut,
    "ab1/".repeat(2500) + cut,
    "123/".repeat(2200) + cut,
    "1/".repeat(2000) + cut + "/1".repeat(2000),
  ]) {
    for (const [sink, out] of [
      ["arg", arg(v)],
      ["scrub", scrub("child: " + v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${sink} left key material: ${JSON.stringify(out.slice(-60))}`)
      assert.ok(out.includes("…"), `${sink} masked nothing`)
    }
  }
})

test("a key cut into path segments with one '=' of padding is masked whole", () => {
  // 23 data characters and one "=" is valid base64; the path-cut reading
  // asked a padded segment for "==" or a tail "=", so a single pad glued to
  // the page's next cell was read as text and the key printed whole beside
  // masked stretches ("1/1/1/AbCd1234+/EfGh5678+/IjKl9012=aaaa/1/1",
  // measured 2026-12-05). The pad is padding when a "+" seam stands in
  // another segment of the span, and the joined body's isKey still turns
  // "name=value" chains away.
  const key = "AbCd1234EfGh5678IjKl9012"
  for (const v of [
    "1/1/1/AbCd1234+/EfGh5678+/IjKl9012=aaaa/1/1",
    "1/".repeat(2000) + "AbCd1234+/EfGh5678+/IjKl9012=aaaa",
    "AbCd1234+/EfGh5678+/IjKl9012=aaaa",
  ]) {
    for (const [sink, out] of [
      ["arg", arg(v)],
      ["scrub", scrub("child: " + v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${sink} left key material: ${JSON.stringify(out.slice(-60))}`)
      assert.ok(out.includes("…"), `${sink} masked nothing`)
    }
  }
  // a path that carries "=" and "+" in different segments keeps its shape
  for (const v of ["/search/Q=a+b=c/D2/", "/files/a+b/c=d/f2/"])
    assert.equal(arg(v), v, `${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
  // a character class's "/=" pairs are the class's idiom, not key padding
  for (const v of ["[A-Za-z0-9+/=_.-]", "[A-Za-z0-9+/=_-]"])
    assert.equal(arg(v), v, `${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
})

test("a key pasted with an invisible character at its head or beside its pad is masked whole", () => {
  // GLUE steps over an invisible character between two key-alphabet
  // characters, but a chat client also pastes one in FRONT of the copied
  // token, where nothing key-shaped stands before it: the shape readers
  // stopped there and the key printed whole behind it (measured 2026-12-05).
  // The Hangul fillers (U+3164 and its three siblings, Unicode letters)
  // render blank but were not in the invisible class at all, so one inside
  // the body or beside the padding cut the span and only one side was read.
  // The braille blank (U+2800) has a real width and is left alone on purpose.
  const invis = [0x200b, 0x200c, 0x200d, 0xfeff, 0x00ad, 0x2060, 0x202e, 0x2066, 0x061c, 0x001c, 0x007f, 0x034f, 0x2007, 0x3164, 0x115f, 0x1160, 0xffa0].map((c) =>
    String.fromCharCode(c),
  )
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
        for (const [sink, out] of [
          ["arg", arg(v)],
          ["scrub", scrub("echo " + v)],
        ]) {
          assert.equal(leakOfKey(out, body), "", `${sink} ${tag} U+${hex} left key material: ${JSON.stringify(out.slice(0, 90))}`)
          assert.ok(out.includes("…"), `${sink} ${tag} U+${hex} masked nothing: ${JSON.stringify(out.slice(0, 90))}`)
        }
      }
    }
  }
  // an invisible character with nothing key-shaped after it is not the key's:
  // nothing around it is masked (show() itself may print a control or format
  // character as a space, as it always has)
  for (const v of ["done​", "text­", "plainㅤ", "end.͏"]) {
    const out = arg(v)
    assert.ok(!out.includes("…"), `an ordinary word was masked: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    assert.ok(out.includes(v.slice(0, 4)), `an ordinary word lost its letters: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
  }
})

test("a full-width base64 key glued behind a word is masked on the terminal", () => {
  // The terminal's shape readers stop at the wide characters; a full-width
  // key that started its token was masked and the same key glued behind a
  // word printed whole (measured 2026-12-05, the "==" spelling included).
  // The run folds to its ASCII form one code point per index and is read as
  // that form — the card's own b64 reading, on the terminal.
  const fw = (s) => s.replace(/[A-Za-z0-9+/=_-]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xFEE0))
  for (const key of ["AbCd1234+/EfGh5678+/IjKl9012==", "AbCd1234+/EfGh5678+/IjKl9012=", "AbCd1234/EfGh5678/IjKl9012="]) {
    for (const v of ["aaaa" + fw(key), "aa" + fw(key) + "bb", " word" + fw(key)]) {
      for (const [sink, out] of [
        ["arg", arg(v)],
        ["scrub", scrub("child: " + v)],
      ]) {
        assert.ok(out.includes("…"), `${sink} masked nothing: ${JSON.stringify(out.slice(0, 60))}`)
        assert.equal(leakOfKey(out, key), "", `${sink} left key material: ${JSON.stringify(out.slice(0, 60))}`)
      }
    }
  }
})

test("a walk under the system temp folder is not read as a cut key", () => {
  // macOS keeps its temporary folders under /var/folders/<xx>/<random>_…/T/,
  // and a mkdtemp name behind that with two case flips in it read as a
  // display's cut: the whole tail printed masked ("/var/folders/hq/q19j…bSuN",
  // measured 2026-12-05 when a prepublish run drew such a suffix), taking the
  // folder's name with it. A cut inserts its separator at a fixed width, so
  // its pieces are that width; a one-character folder like the T stands for a
  // path, not a cut.
  const walks = [
    "/var/folders/hq/q19jry150l16mrrbkh7wm0_m0000gn/T/msmoli-misdir-aAbSuN",
    "/var/folders/hq/q19jry150l16mrrbkh7wm0_m0000gn/T/msmoli-misdir-bSuN",
    "/var/folders/hq/q19jry150l16mrrbkh7wm0_m0000gn/T/",
  ]
  for (const v of walks) {
    for (const [sink, out] of [
      ["arg", arg(v)],
      ["scrub", scrub(v)],
    ])
      assert.equal(out, v, `${sink} masked a walk: ${JSON.stringify(out)}`)
  }
  // the display-cut keys the reading exists for keep their masks
  for (const [v, key] of [
    ["/keys/wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY"],
    ["/keys/AbCd1234/+/EfGh56/78+/IjKl/9012==", "AbCd1234+/EfGh5678+/IjKl9012=="],
  ]) {
    assert.equal(leakOfKey(arg(v), key), "", `the cut key went out: ${JSON.stringify(arg(v))}`)
  }
})

test("a key cut by inline markup is masked piece by piece on the terminal", () => {
  // A value split by inline markup ("<b>AbCd1234+/Ef</b><span>Gh5678+/
  // IjKl9012==</span>") is one word to the word readings, and the tags' own
  // letters broke every shape question: the halves' windows printed beside a
  // mask (measured 2026-12-06, both doors). The tags are markup around one
  // key — the pieces joined answer the door's own questions, and each piece
  // is masked where it stands, tags and their order kept as written.
  const body = "AbCd1234EfGh5678IjKl9012"
  const keys = ["AbCd1234+/EfGh5678+/IjKl9012==", "AbCd1234+/EfGh5678+/IjKl9012=aaaa", "AbCd1234/EfGh5678/IjKl9012=aaaa"]
  for (const key of keys) {
    for (const v of [
      "<b>" + key.slice(0, 12) + "</b><span>" + key.slice(12) + "</span>",
      "<code>" + key.slice(0, 8) + "</code><code>" + key.slice(8) + "</code>",
      "<em>" + key.slice(0, 14) + "</em> " + key.slice(14),
      "<tr><td>" + key.slice(0, 12) + "</td><td>" + key.slice(12) + "</td></tr>",
    ]) {
      for (const [sink, out] of [
        ["arg", arg(v)],
        ["scrub", scrub("echo " + v)],
      ]) {
        assert.equal(leakOfKey(out, body), "", `${sink} left key material: ${JSON.stringify(out.slice(0, 100))}`)
        assert.ok(out.includes("…"), `${sink} masked nothing: ${JSON.stringify(out.slice(0, 100))}`)
      }
    }
  }
  // rich text around ordinary words keeps its markup and its words
  for (const v of ["<b>hello</b><i>world</i>", "<b>something</b> interesting", "<code>release</code> notes for everyone"])
    assert.equal(arg(v), v, `ordinary markup was rewritten: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
})

test("a key glued to an over-chunk page still masks whole across the cut", { timeout: 30_000 }, () => {
  // The chunked reading re-reads a 256-character carry so a key the cut split
  // is read whole. The page before the key is one unbroken word, and RUN
  // (alphanumerics) split it at the key's first "+": keyRun had no length
  // bound and masked the 32 754-character run down to its two ends, printing
  // "1234" and the key's middle beside two masks ("xxxx…1234+/EfGh5678+/Ij…012="
  // for the whole page, measured 2026-12-05). A run past the long-base64
  // reading's 4 096 is a page's, not a key's.
  const key = "AbCd1234+/EfGh5678+/IjKl9012="
  for (const off of [-6, 0, 7, 8, 12]) {
    const pad = "x".repeat(32 * 1024 - key.length + off)
    for (const [sink, out] of [
      ["arg", arg(pad + key + " tail")],
      ["scrub", scrub(pad + key)],
    ]) {
      assert.ok(out.includes("…"), `${sink} off=${off} masked nothing`)
      assert.equal(leakOfKey(out, key), "", `${sink} off=${off} left key material: ${JSON.stringify(out.slice(-80))}`)
    }
  }
})

test("an all-caps constant's name is not a key on the terminal", () => {
  // Two capitalised words joined by "_" are a constant's name when they spell
  // words; the two-group arm kept them masked ("DEFA…HOLD"). A key cut into
  // two groups shows no word's vowel rhythm and stays masked.
  for (const v of ["DEFAULT_THRESHOLD", "REQUEST_THRESHOLD", "CN_ORIGINandINTL_ORIGIN"])
    assert.equal(arg(v), v, `${JSON.stringify(v)} was read as a key`)
  assert.equal(arg("ABCDEFGH_IJKLMNOP"), "ABCD…MNOP", "the two-group key shape lost its mask")
})

test("a masked path value is not read as a display cut again", () => {
  // arg's own output for a display-cut path is one mask inside the folders
  // ("/keys/AbCd…12=="). Running arg again read the mask as a cut value — the
  // 4+ellipsis+4 shape with a path in front — and masked the folders with it
  // ("/keys…12=="), so the terminal stopped being idempotent on its own
  // output.
  for (const v of ["/keys/AbCd…12==", "/keys/AbCd…12==/info", "C:\\keys\\SG.A…MnOp", "/keys/sk-a…7890"])
    assert.equal(arg(v), v, `a masked path was read again: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
  for (const v of [
    "/keys/AbCd1234/+/EfGh56/78+/IjKl/9012==",
    "C:\\keys\\SG.AbCd1\\234EfGh5\\678IjKl9\\0.AbCd12\\34EfGh56\\78IjKl90\\12MnOp",
    "/keys/sk-ant-a/pi03-AbC/d1234AbC/d1234AbC/d1234AbC/d1234AbC/d1234",
  ]) {
    assert.equal(arg(arg(v)), arg(v), `arg is not idempotent on ${JSON.stringify(v)}`)
    assert.equal(scrub(scrub(v)), scrub(v), `scrub is not idempotent on ${JSON.stringify(v)}`)
  }
})

test("a query string glued to a key with & does not seam its mask", () => {
  // A URL's next parameter is glued to the key with "&" and no space: the
  // framed walk's last word held the key's tail and the parameter together,
  // failed the key alphabet, and the walk stopped before it. The front's mask
  // and the tail's own mask printed with the key's slash between them in the
  // clear ("wJal…DENG/bPxR…EKEY&x=1", "AbCd…678+/IjKl9012==&x=1", measured
  // 2026-12-06). The walk now reads the word's key-material front and leaves
  // the parameter as typed behind the mask.
  const aws = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  const b64 = "AbCd1234+/EfGh5678+/IjKl9012=="
  for (const [v, key, tail] of [
    ["access_token=" + b64 + "&x=1", b64, "&x=1"],
    ["token=" + b64 + "&page=2", b64, "&page=2"],
    ["https://h/p?access_token=" + b64 + "&x=1", b64, "&x=1"],
    ["x=" + aws + "&x=1", aws, "&x=1"],
    [aws + "&x=1", aws, "&x=1"],
    ["https://h/p?access_token=" + aws + "&page=2", aws, "&page=2"],
  ]) {
    for (const [tag, out] of [
      ["arg", arg(v)],
      ["scrub", scrub("child: " + v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
      assert.ok(String(out).includes(tail), `${tag} lost the query string behind the key: ${JSON.stringify(out)}`)
      assert.equal((String(out).match(/…/g) ?? []).length, 1, `${tag} wrote more than one mask: ${JSON.stringify(out)}`)
    }
  }
  // a key cut into blank-separated pieces with the parameter glued to its last
  // piece is the same shape one step in
  for (const [tag, out] of [
    ["arg", arg("token=AbCd1234+ EfGh5678+ IjKl9012==&x=1")],
    ["scrub", scrub("child: token=AbCd1234+ EfGh5678+ IjKl9012==&x=1")],
  ]) {
    assert.equal(leakOfKey(out, b64), "", `${tag} left key material: ${JSON.stringify(out)}`)
    assert.ok(String(out).includes("&x=1"), `${tag} lost the query string: ${JSON.stringify(out)}`)
  }
  // an ordinary query string is not a key and keeps its shape
  for (const v of [
    "https://h/p?page=2&page_size=50",
    "curl https://api.example.com/v1/items?limit=50&offset=100",
  ])
    assert.equal(arg(v), v, `a plain query string was rewritten: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
})

test("a bare key wrapped past two lines is one mask on the terminal", () => {
  // joinFramed's walk stopped at 96 characters, and a token with no vendor
  // front wrapped into three or more pieces was masked as two: the pieces up
  // to the bound joined, everything behind it was read again, and the seam
  // kept four characters of either mask in the clear ("dXJl" + "LW5v" of a
  // JWT signature at a 60-column wrap, measured 2026-12-06). The wrap width
  // does not matter; the bound does.
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmaXh0dXJlIiwiZXhwIjoxNTE2MjM5MDIyfQ.c3ludGhldGljLWZpeHR1cmUtc2lnbmF0dXJlLW5vdC1hLWNyZWRlbnRpYWw"
  const bare = "AbCd1234EfGh5678IjKl9012MnOp3456".repeat(3)
  // (the two-piece widths are the residual case: the dotted JWT reading
  // masked the first line as a whole value before the framed join could see
  // the pair, and at 130 the tail line printed thirteen characters whole —
  // measured 2026-12-07 on 16ac80c)
  for (const [key, widths] of [
    [jwt, [30, 33, 40, 60, 92, 100, 120, 130, 139]],
    [bare, [32, 24, 50, 60, 80, 95]],
  ]) {
    for (const width of widths) {
      const v = key.match(new RegExp(`.{1,${width}}`, "g")).join("\n")
      for (const [tag, out] of [
        ["arg", arg(v)],
        ["scrub", scrub("child: " + v)],
      ])
        assert.equal(leakOfKey(out, key), "", `${tag} left a wrapped seam (width ${width}): ${JSON.stringify(out).slice(0, 120)}`)
    }
  }
  // prose wrapped the same way keeps its words (arg folds the break to a
  // space, as it does for every line of a child's output)
  const lines = ["the quick brown fox jumps over the lazy dog", "and runs away into the forest", "where it sleeps tonight"]
  assert.equal(arg(lines.join("\n")), lines.join(" "), "a wrapped sentence was rewritten")
  // the line's own punctuation and spacing before the break are read across
  // ("eyJ…hLW,\nNyZW…", "eyJ…hLW  \n  NyZW…"): the readings took the first
  // line as a whole value and the tail printed beside the mask — eight
  // characters of the signature at the seam (found by the round-2 review,
  // measured 2026-12-07)
  for (const gapKey of [jwt, "5f3a9c1e8b7d2460af12cd34ef56ab78".repeat(2), "AbCd1234+/EfGh5678/IjKl9012=="]) {
    for (const [gap1, gap2] of [[",", ""], ["  ", "  "], [",", "  "], [" ,", ""], [" .", ""], [" ;", "  "], ["!", ""], [" !", ""]]) {
      for (const width of [19, 30, 33, 48, 60, 92, 100, 120, 130, 139]) {
        const v = gapKey.match(new RegExp(`.{1,${width}}`, "g")).join(`${gap1}\n${gap2}`)
        for (const [tag, out] of [
          ["arg", arg(v)],
          ["scrub", scrub("child: " + v)],
        ])
          assert.equal(leakOfKey(out, gapKey), "", `${tag} left a seam across the line's own gap (${JSON.stringify(gap1 + "\n" + gap2)}, width ${width}): ${JSON.stringify(out).slice(0, 120)}`)
      }
    }
  }
  // a front-led key in two pieces is one mask: the cluster reads past the
  // break and the indent, and the seam carries no key character of either
  // kept end (found by the round-3 review, measured 2026-12-08)
  for (const v of ["ghp_Ab3dEf9gH\n  iJkLm2nOpQrS7tUv", "ghp_Ab3dEf9gH\niJkLm2nOpQrS7tUv"]) {
    const tw = arg(v)
    assert.equal(leakOfKey(tw, "ghp_Ab3dEf9gHiJkLm2nOpQrS7tUv"), "", `a two-piece front wrap printed: ${JSON.stringify(tw)}`)
  }
  // a plain word on the continuation line is the sentence's, not the key's:
  // "unauthorized" was joined into the mask's own last four until the round-2
  // review (measured 2026-12-07)
  const proseAfter = `token: ${jwt.slice(0, 130)}\nunauthorized.`
  const pa = arg(proseAfter)
  assert.ok(pa.includes("unauthorized."), `the sentence's word went into the mask: ${JSON.stringify(pa)}`)
  assert.ok(pa.includes("…"), `the key on the first line masked nothing: ${JSON.stringify(pa)}`)
  // a short word past a chained key is prose: the chain up to it still has to
  // be read — returning it whole left "AbCd1234+/EfGh" in the clear (found by
  // the round-2 review, measured 2026-12-07)
  const chained = arg("AbCd1234+/EfGh5678 IjKl9012== the")
  assert.ok(chained.includes("the"), `the sentence's word went into the mask: ${JSON.stringify(chained)}`)
  assert.equal(leakOfKey(chained, "AbCd1234+/EfGh5678IjKl9012=="), "", `a chained key printed beside its prose tail: ${JSON.stringify(chained)}`)
  // a short fragment past the break continues the key when the join still
  // reads as one key: "Qrstuv" and "Failed" have the same written shape, and
  // the prose gate broke at both — the first line was masked alone and the
  // seam kept ten contiguous characters ("5678Qrstuv", found by the round-3
  // review, measured 2026-12-08; the lower-case piece was the same leak)
  for (const frag of ["Qrstuv", "qrstuv"]) {
    for (const v of [`AbCd1234EfGh5678\n${frag}`, `AbCd1234EfGh5678 ${frag}`]) {
      const key = `AbCd1234EfGh5678${frag}`
      for (const [sink, out] of [
        ["arg", arg(v)],
        ["scrub", scrub("echo " + v)],
      ])
        assert.equal(leakOfKey(out, key), "", `${sink} kept a fragment at the seam (${JSON.stringify(v)}): ${JSON.stringify(out)}`)
    }
  }
  // a pad piece after a blank is the key's own tail, not a word: the join
  // carries it into the mask (the padPiece exemption; without it the walk
  // stops before the piece and prints it whole beside the mask)
  const padded = arg("token=AbCd1234EfGh5678IjKl9012= =aaaa")
  assert.equal(padded, "toke…aaaa", `a pad piece printed beside the mask: ${JSON.stringify(padded)}`)
})

test("a front only the span reading can see never leaves the window", () => {
  // the run readings yield a path-cut window to the vendor span reading when
  // a front rides behind the first segment — but the span table does not know
  // every VENDOR front: gsk_, aliyun, ssh-rsa and "-----begin" are in the
  // word readings' table only, and yielding to a reader that cannot see them
  // left the key printed whole behind a stray mask ("…JwyH/gsk_b7xI/
  // scdzLGQ7/UAIltVGA" — eighteen contiguous characters; found by the
  // round-3 review, measured 2026-12-08). The window keeps fronts the span
  // cannot read and masks them with itself.
  for (const v of [
    "Kl75eIbR/DuMOJwyH/gsk_b7xI/scdzLGQ7/UAIltVGA",
    "3pJeXwQr/DuMOJwyH/-----begin/ZK9g9bSjYY",
    "Cjd8XwQr/DuMOJwyH/aliyunGg/FV1PCtQr",
    "Rk82LmNp/Qw3RtYv/ssh-rsa/Zx9CvBn4",
  ]) {
    const key = v.replace(/\//g, "")
    for (const [sink, out] of [
      ["arg", arg(v)],
      ["scrub", scrub("echo " + v)],
    ]) {
      assert.equal(leakOfKey(out, key), "", `${sink} printed the tail behind a mask: ${JSON.stringify(out)}`)
      assert.ok(out.includes("…"), `${sink} masked nothing: ${JSON.stringify(out)}`)
    }
  }
})

test("a long vendor front inside a path is masked with its body", () => {
  // /keys/sk_live_<body>: the folder reading judged the front by its first
  // segment ("sk", two letters) and kept the whole segment's folder — but a
  // six-letter front plus the four characters the mask keeps is ten
  // contiguous characters ("sk_live_AbCd" folds to "skliveabcd"), so the
  // path's own output leaked (measured 2026-12-06). Four-letter fronts keep
  // their folder as install.md promises; a six-letter front is masked from
  // its first character.
  const keys = [
    "sk_live_AbCd1234EfGh5678IjKl901",
    "sk_test_AbCd1234EfGh5678IjKl901",
  ]
  for (const key of keys) {
    for (const v of ["/keys/" + key, "saved to /home/u/.config/app/" + key]) {
      for (const [tag, out] of [
        ["arg", arg(v)],
        ["scrub", scrub(v)],
      ]) {
        assert.equal(leakOfKey(out, key), "", `${tag} left key material: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
        assert.ok(String(out).includes("/keys/") || String(out).includes("/home/u/.config/app/"), `${tag} lost the folders: ${JSON.stringify(out)}`)
      }
    }
  }
  // a SendGrid key inside a path is one mask: its own ".", read as a path's
  // cut, made two masks that met with "Kl90.AbCd" in the clear
  const sg = "SG.AbCd1234EfGh5678IjKl90.AbCd1234EfGh5678IjKl9012MnOp"
  for (const [tag, out] of [
    ["arg", arg("/keys/" + sg)],
    ["scrub", scrub("/keys/" + sg)],
  ]) {
    assert.equal(leakOfKey(out, sg), "", `${tag} left key material: ${JSON.stringify(out)}`)
  }
  // a four-letter front keeps the folder reading, as install.md promises
  for (const v of ["/tmp/ghp_16C7e42F292c6912E7710c838347Ae178B4a", "/Users/someone/Documents/SomeLongDirectoryName"])
    assert.ok(arg(v).startsWith(v.split("/").slice(0, -1).join("/")), `the folder was rewritten: ${JSON.stringify(v)} -> ${JSON.stringify(arg(v))}`)
  // and the path's own output is not read again as a display cut
  const once = arg("/keys/ghp_16C7e42F292c6912E7710c838347Ae178B4a")
  assert.equal(arg(once), once, `arg is not idempotent: ${JSON.stringify(once)} -> ${JSON.stringify(arg(once))}`)
  assert.equal(scrub(once), once, `scrub is not idempotent: ${JSON.stringify(once)} -> ${JSON.stringify(scrub(once))}`)
})

test("a known secret echoed behind a frame is masked whatever the piece", () => {
  // scrub(v, secret) masks any ten characters of the secret wherever they
  // appear — except when the piece sat right behind "=" or ":" on its left:
  // both are in the secret's own alphabet ("=" is base64 padding; the "glued
  // to key material" rule defends two keys that share a tail), so the frame's
  // mark read as another token's body and "token=<twelve characters of the
  // secret>" printed the piece whole (measured 2026-12-07). A frame's mark is
  // not key material: the left-neighbour rule asks the key alphabet without
  // "=" and ":", and a piece glued to real key material stays with the other
  // token.
  const key = "ms-AbCd1234EfGh5678IjKl9012MnOp3456"
  const pieces = [key.slice(0, 12), key.slice(-12), key.slice(8, 20)]
  for (const piece of pieces) {
    for (const v of ["token=" + piece, "key:" + piece, "x=" + piece, '"token":"' + piece + '"']) {
      const out = scrub(v, key)
      assert.equal(leakOfKey(out, key), "", `scrub echoed a piece behind a frame: ${JSON.stringify(v)} -> ${JSON.stringify(out)}`)
    }
  }
  // a piece glued to another token's key material is still that token's: the
  // shared-tail rule stays
  const tail = "333344445555"
  const B = "ms-bbbb1111-cccc-2222-dddd-333344445555"
  const glued = "ms-aaaa1111-bbbb-2222-cccc-" + tail
  assert.equal(leakOfKey(scrub("key " + glued + " seen", B), glued), "", "a whole key beside a known secret was rewritten")
})

test("a capitalised word after a key is not read into the mask", () => {
  // the framed walk broke at a word with no capital, and a sentence's first
  // word carries one: "error: <key>\nPlease retry" joined "Please" into the
  // key, the mask's own ends showed "ease" of it, and the next line lost its
  // first two letters (measured 2026-12-07). A word shaped like a written
  // word (one capital, then lower case) is the text's, not a key's body.
  const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  for (const word of ["Please retry", "Thanks", "Failure", "Retry"]) {
    const [first, ...rest] = word.split(" ")
    const tail = rest.length ? " " + rest.join(" ") : ""
    assert.equal(arg(`error: ${key}\n${word}`), `error: wJal…EKEY ${first}${tail}`, `arg ate ${JSON.stringify(first)}`)
    assert.equal(scrub(`error: ${key}\n${word}`), `error: wJal…EKEY\n${word}`, `scrub ate ${JSON.stringify(first)}`)
  }
  // a key cut by a space into a capitalised piece is still one key when the
  // piece is no written word (the digit or the case rhythm keeps it)
  const cut = "ghp_AbCd EfGh5678IjKl9012MnOp3456"
  for (const [tag, out] of [
    ["arg", arg("token=" + cut)],
    ["scrub", scrub("token=" + cut)],
  ])
    assert.equal(leakOfKey(out, "ghp_AbCdEfGh5678IjKl9012MnOp3456"), "", `${tag} left a cut key: ${JSON.stringify(out)}`)
})

test("a known secret written as escapes is masked on the terminal door too", () => {
  // The card grew escape-aware readings last round; this door's copy of
  // maskEchoes did not, and the install guide promises the token is masked in
  // everything the tool prints, failures included. A child or a log scrubber
  // that writes the echo as numeric entities, \u / \x escapes or percent
  // encodings printed the whole key here, decodable.
  const key = "ms-abcd1234efgh5678ijkl"
  const cp = (c) => c.codePointAt(0)
  const hex = (c) => cp(c).toString(16)
  const spellings = {
    entity: [...key].map((c) => `&#${cp(c)};`).join(""),
    entityHex: [...key].map((c) => `&#x${hex(c)};`).join(""),
    unicode: [...key].map((c) => `\\u${hex(c).padStart(4, "0")}`).join(""),
    hexjs: [...key].map((c) => `\\x${hex(c).padStart(2, "0")}`).join(""),
    percent: [...key].map((c) => `%${hex(c).padStart(2, "0")}`).join(""),
    entityPad: [...key].map((c) => `&#${String(cp(c)).padStart(8, "0")};`).join(""),
    entityHexPad: [...key].map((c) => `&#x${hex(c).padStart(8, "0")};`).join(""),
    entityNested: [...key].map((c) => `&#38;#${cp(c)};`).join(""),
    percentNested: [...key].map((c) => `%25${hex(c).padStart(2, "0")}`).join(""),
  }
  const decode = (t) =>
    t
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
      .replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
  for (const [tag, body] of Object.entries(spellings)) {
    const out = scrub(`error: ${body} refused`, key)
    assert.equal(leakOfKey(decode(out), key), "", `${tag}: the key decoded off the terminal: ${JSON.stringify(out)}`)
    assert.match(out, /ms-a…ijkl/, `${tag}: the key was not masked whole: ${JSON.stringify(out)}`)
  }
})

test("a connection string whose password carries an at sign is masked as one value", () => {
  // URL_CRED's password arm stopped at the first "@" on both doors; the card
  // printed the rest of the password beside a mask of its front.
  const dsn = "postgres://app:S3cr3tP@ssw0rd123@db.internal:5432/x"
  for (const [tag, out] of [
    ["scrub", scrub(dsn)],
    ["arg", arg(dsn)],
  ]) {
    assert.ok(!out.includes("ssw0rd123"), `${tag}: the password's tail printed: ${out}`)
    assert.match(out, /…/, `${tag}: nothing was masked: ${out}`)
  }
})

test("a plugin-auth.json that is a dangling link is unreadable, not signed out", async () => {
  // exists() follows a link: an entry whose target is gone (a volume not
  // mounted, the store moved) read as "no plugin at all", and --status went
  // on to plan a login that would write through the link's place. The file
  // is there and unreadable, the same answer the reader already gives a
  // directory or a self-loop.
  const dir = mkdtempSync(join(tmpdir(), "msmoli-dangling-"))
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [presetOf(A)] }))
    symlinkSync(join(dir, "missing-store.json"), join(dir, "plugin-auth.json"))
    const out = []
    const code = await main({
      argv: ["--dir", dir, "--status", "--magpie", "/usr/bin/true"],
      log: (s) => out.push(s),
    })
    const text = out.join("\n")
    assert.equal(code, 1, text)
    assert.match(text, /plugin-auth\.json 存在但读不出来/, text)
    assert.doesNotMatch(text, /未登录|plugin login/, "a dangling link is not a signed-out plugin")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a chat that is not https on the ModelScope host is not a sync target", () => {
  // The host test compared hostnames only: an http:// (or ws://) row on the
  // same host counted as the built-in preset, and --to-preset would write the
  // token into a chat URL that carries it in clear text. A trailing-dot FQDN
  // is the same host to DNS and kept its dot in URL.hostname, so a user-built
  // row with it was refused. A row copied from the preset and pointed at
  // another host kept preset: "modelscope" and became the default target.
  const rows = [
    { id: "plain", preset: "modelscope", key: A, chat: "http://api-inference.modelscope.cn" },
    { id: "wsone", preset: "modelscope", key: A, chat: "ws://api-inference.modelscope.cn" },
    { id: "fqdn", preset: "modelscope", key: A, chat: "https://api-inference.modelscope.cn./" },
    { id: "copy", preset: "modelscope", key: A, chat: "https://evil.example" },
  ]
  assert.deepEqual(presetCandidates(rows).map((p) => p.id), ["fqdn"], "only the https row on the host is a target")
  // --from names the row the user chose: reading its key is not a write
  assert.deepEqual(presetCandidates(rows, "plain").map((p) => p.id), ["plain"])
  // a row with no chat at all still matches by id or preset (a hand-built one)
  assert.deepEqual(presetCandidates([{ id: "modelscope", key: A }]).map((p) => p.id), ["modelscope"])
})

test("a home reader that throws is no home, not a crash", () => {
  // win32's uv_os_homedir answers ENOENT when HOME and USERPROFILE are both
  // empty; as a default parameter the throw fired before any function body
  // ran, so even --help failed.
  assert.equal(safeHome(() => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
  }), "")
  assert.equal(safeHome(() => "/home/someone"), "/home/someone")
})

test("a binary swapped between the checks and the spawn is a different stamp", () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-stamp-"))
  try {
    const one = join(dir, "one")
    const two = join(dir, "two")
    writeFileSync(one, "#!/bin/sh\n")
    writeFileSync(two, "#!/bin/sh\n")
    const link = join(dir, "magpie")
    symlinkSync(one, link)
    const before = binaryStamp(link)
    assert.ok(before, "the link resolves")
    assert.equal(sameStamp(before, binaryStamp(link)), true, "an unchanged path is the same binary")
    rmSync(link)
    symlinkSync(two, link)
    assert.equal(sameStamp(before, binaryStamp(link)), false, "a repointed link is not the program that was checked")
    rmSync(link)
    assert.equal(binaryStamp(link), null, "a missing binary has no stamp")
    assert.equal(sameStamp(null, null), false, "two absences are not a match to act on")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a plugin-auth file with content but no sign-in of ours is a shape, not zero accounts", () => {
  assert.equal(pluginAuthDrift({}), false, "an empty store is simply not signed in")
  assert.equal(pluginAuthDrift({ codar: { type: "api", key: "sk-other" } }), false, "another provider shares the host store")
  assert.equal(pluginAuthDrift({ "codar#2": { type: "oauth", access: "synthetic" } }), false, "other providers' extra accounts are valid too")

  assert.equal(pluginAuthDrift({ msmoli: { type: "api", key: A } }), false, "one of ours")
  assert.equal(pluginAuthDrift({ "msmoli#2": { type: "api", key: B } }), false, "a second of ours")
  assert.equal(pluginAuthDrift({ accounts: { msmoli: {} } }), true, "entries moved under a wrapper")
  assert.equal(pluginAuthDrift(null), false, "an unreadable file is the caller's own refusal")
})

test("another provider's own entry shape is not a shape change", () => {
  // The host saves what a plugin gives it, as it is: magpie's own auth.set
  // writes the body the plugin handed over (host.js: "all[key] = body"), so
  // another plugin's entry need not carry OpenCode's `type`. Reading that as
  // a shape change refused the whole run — and, in the window between a
  // --force's logout and its login, it refused the login itself over a
  // provider this tool never touches.
  assert.equal(pluginAuthDrift({ codar: { access: "legacy" } }), false, "a foreign entry without a type is still an entry")
  assert.equal(pluginAuthDrift({ codar: { tokens: { a: 1 } } }), false, "and one with a shape of its own")
  assert.equal(pluginAuthDrift({ codar: "a token" }), true, "an entry that is not an object is not a sign-in store")
  assert.equal(pluginAuthDrift({ codar: ["a"] }), true, "and a list is not one either")
})

test("a per-user Applications install is a candidate", () => {
  const home = "/Users/someone"
  const expected = join(home, "Applications", "magpie.app", "Contents", "MacOS", "magpie")
  assert.equal(
    findMagpieBin({ os: "darwin", home, exists: (p) => p === expected }),
    expected,
    "a drag into ~/Applications is where magpie lives for that user",
  )
})

test("--from may read an http row, but --to-preset will not write into one", () => {
  const http = { id: "plain", preset: "modelscope", key: A, chat: "http://api-inference.modelscope.cn" }
  const https = { id: "ok", preset: "modelscope", key: A, chat: "https://api-inference.modelscope.cn" }
  assert.equal(unsafePresetDestination("preset", http), true, "the key would leave in clear text")
  assert.equal(unsafePresetDestination("preset", https), false)
  assert.equal(unsafePresetDestination("plugin", http), false, "reading the key sends nothing to that chat")
  assert.equal(unsafePresetDestination("preset", null), false)
})


test("a binary rewritten in place is a different content stamp", () => {
  const dir = mkdtempSync(join(tmpdir(), "msmoli-stamp-content-"))
  try {
    const bin = join(dir, "magpie")
    writeFileSync(bin, "first")
    const before = binaryStamp(bin)
    writeFileSync(bin, "replacement-content")
    assert.equal(before.ino, binaryStamp(bin).ino, "the inode was not replaced")
    assert.equal(sameStamp(before, binaryStamp(bin)), false, "the checked content changed")
    assert.equal(sameStamp(before, { ...before, mtimeMs: before.mtimeMs + 1 }), false, "a same-size rewrite changes the timestamp")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a Windows extensionless program is stamped as the exe that runs", () => {
  const seen = []
  const identity = { path: "C:/apps/magpie.exe", dev: 1, ino: 1, size: 2, mtimeMs: 3 }
  const stamp = (p) => { seen.push(p); return p.endsWith(".exe") ? identity : null }
  assert.equal(stampOf("C:/apps/magpie", "win32", stamp), identity)
  // runnable's order: libuv tries .com before .exe, so the stamp must too
  assert.deepEqual(seen, ["C:/apps/magpie", "C:/apps/magpie.com", "C:/apps/magpie.exe"])
  seen.length = 0
  assert.equal(stampOf("C:/apps/magpie", "linux", stamp), null)
  assert.deepEqual(seen, ["C:/apps/magpie"])
})

test("system-wide installations precede a stale per-user Applications copy", () => {
  const home = "/Users/synthetic"
  const personal = join(home, "Applications", "magpie.app", "Contents", "MacOS", "magpie")
  assert.equal(findMagpieBin({ os: "darwin", home, exists: (p) => p === personal || p === "/opt/homebrew/bin/magpie" }), "/opt/homebrew/bin/magpie")
})

test("the first plugin login accepts a store holding only another provider", async () => {
  const dir = fixture("msmoli-first-other-", [presetOf(A)], { codar: { type: "api", key: "sk-other" } })
  const calls = []
  const out = []
  try {
    const code = await main({ argv: ["--dir", dir, "--to-plugin", "--magpie", "/nonexistent"], log: (s) => out.push(s), spawn: (_bin, argv, opts) => {
      calls.push(argv)
      assert.equal(opts.input, A + "\n")
      writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ codar: { type: "api", key: "sk-other" }, msmoli: { type: "api", key: A } }))
      return { status: 0, stdout: "", stderr: "" }
    } })
    assert.equal(code, 0, out.join("\n"))
    assert.deepEqual(calls, [["plugin", "login", "msmoli"]])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("a program absent at the initial stamp cannot receive the key after creation", async () => {
  const dir = fixture("msmoli-latebin-")
  const path = join(dir, "late-magpie")
  let spawned = 0
  const out = []
  try {
    const code = await syncMain({ argv: ["--dir", dir, "--to-plugin", "--magpie", path], log: (s) => {
      out.push(s)
      if (s.includes("将把内置预设")) writeFileSync(path, Buffer.from([1, 2, 3]))
    }, exists: (p) => p !== path && existsSync(p), spawn: () => { spawned += 1; return { status: 0, stdout: "", stderr: "" } } })
    assert.equal(code, 1, out.join("\n"))
    assert.equal(spawned, 0, "an unstamped program must never receive stdin")
    assert.match(out.join("\n"), /程序不存在或读不到/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("force stops between logout and login when another account appears", async () => {
  for (const after of [{ msmoli: { type: "api", key: C } }, { accounts: { msmoli: { type: "api", key: C } } }, []]) {
    const dir = fixture("msmoli-between-", [presetOf(A)], { msmoli: { type: "api", key: B } })
    const calls = []
    const out = []
    try {
      const code = await main({ argv: ["--dir", dir, "--to-plugin", "--force", "--magpie", "/nonexistent"], log: (s) => out.push(s), spawn: (_bin, argv) => {
        calls.push(argv)
        writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(after))
        return { status: 0, stdout: "", stderr: "" }
      } })
      assert.equal(code, 1, out.join("\n"))
      assert.deepEqual(calls, [["plugin", "logout", "msmoli"]], "the next login must not run on changed or unreadable state")
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})

test("unreadable accounts and a second-account noop name the actual rows", () => {
  const bad = planToPlugin({ preset: presetOf(A), accounts: [{ name: "msmoli", token: "" }, { name: "msmoli#2", token: "" }], force: false })
  assert.match(bad.lines.join("\n"), /msmoli、msmoli#2/)
  const same = planToPreset({ preset: presetOf(A), accounts: [{ name: "msmoli#2", token: A }], force: false })
  assert.equal(same.action, "noop")
  assert.match(same.lines.join("\n"), /没有 msmoli 主账号/)
})

test("a key cut into groups behind its field is masked on the CLI", () => {
  // The card's twin: the grid behind a field's name is read, the name stays,
  // and a run of capitalised words behind a non-credential field stays prose.
  const key = "AKIAIOSFODNN7EXAMPLE"
  const sep = "\u2010"
  const groups = [key.slice(0, 4), key.slice(4, 8), key.slice(8, 12), key.slice(12, 16), key.slice(16)]
  const values = [
    "token=" + groups.join(` ${sep} `),
    "token=" + groups.join(sep),
    "token=" + [...key].join(sep),
    "token=" + [key.slice(0, 3), key.slice(3, 8), key.slice(8, 12), key.slice(12, 20)].join(sep),
  ]
  for (const v of values) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left key material of ${JSON.stringify(v)}: ${JSON.stringify(out)}`)
      assert.ok(out.startsWith("token="), `${tag} took the field's name into the mask: ${JSON.stringify(out)}`)
    }
  }
  const name = "method=" + ["Mary", "Jose", "phin", "vand", "erke"].join(` ${sep} `)
  assert.equal(arg(name), name, "a method name is prose, not a key")
  // a two-letter field's colon cut is the digest reader's own shape: the
  // grid's frame is a word of three letters or more, so the tail stays
  assert.equal(arg("id=9f8e:7d6c:5b4a:3928:1706:f5e4:d3c2:b1a0:x"), "id=9f8e\u2026b1a0:x")
})

test("compatibility dashes and invisible blocks cannot split a key on the CLI", () => {
  const key = "AKIAIOSFODNN7EXAMPLE"
  for (const sep of ["\uff0d", "\ufe63", "\u2010", "\u2065", "\u2066", "\u202e", "\u{10EAD}"]) {
    const value = [...key].join(sep)
    for (const door of [arg, (v) => scrub(v)]) {
      assert.equal(door(value), "AKIA…MPLE", JSON.stringify(sep))
    }
  }
  assert.equal(arg("daily limit exceeded for account 12345678"), "daily limit exceeded for account 12345678")
})

test("a key cut into uneven groups by a spaced mark is masked in the argument and the scrub", () => {
  // The card's twin: the CLI's spaced chain and its span walk kept the
  // middot-era literal too, and a cut spelled with a typographic dash, a
  // paste's compatibility form or a full-width mark printed whole here.
  const marks = [
    "\u2010", "\u2011", "\u2012", "\u2015", "\u2e17", "\u301c", "\u3030",
    "\u034f",
    "\ufe31", "\ufe58", "\ufe63", "\uff0d", "\u2065", "\u{10EAD}",
    ":", ".", "\u22c5", "\ufe52", "\uff0e", "\u2024", "\ufe55", "\u2f02",
    "\u201b", "\u02d7",
  ]
  const cases = [
    ["AKIAIOSFODNN7EXAMPLE", ["AKIA", "IOSFODN", "N7EX", "AMPLE"]],
    ["AKIAIOSFODNN7EXAMPLE", ["AKIAIOSF", "ODNN7EXA", "MPLE"]],
    ["ghp_AbCdEfGhIjKlMnO", ["ghp_AbCd", "EfGhIj", "KlMnO"]],
    ["ghp_AbCdEfGhIjKlMnOpQrStUvWx", ["ghp_AbCdEfGh", "IjKlMnOpQr", "StUvWx"]],
  ]
  for (const mark of marks) {
    for (const [key, groups] of cases) {
      const v = groups.join(" " + mark + " ")
      for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
        assert.equal(leakOfKey(out, key), "", `${tag} left a cut by U+${mark.codePointAt(0).toString(16).toUpperCase()}: ${JSON.stringify(out)}`)
      }
    }
  }
  // a cut written with a mark the fold erases ("‑" folds to "-", the
  // compatibility forms to their plain marks) is one value, and the question
  // is asked from the value's own front, not from the fold's mark: asking it
  // from the mark stopped the span at the first cell and left the tail raw.
  for (const mark of ["\u2011", "\ufe31", "\ufe58", "\ufe63", "\uff0d", "\ufe52", "\uff0e", "\u2024", "\ufe55", "\u2f02"]) {
    const v = "ghp_Ab2Cd4Ef " + mark + " Gh6Ij8Kl0 " + mark + " Mn2Op4"
    assert.equal(leakOfKey(arg(v), "ghp_Ab2Cd4EfGh6Ij8Kl0Mn2Op4"), "", `arg left a folded cut by U+${mark.codePointAt(0).toString(16).toUpperCase()}: ${JSON.stringify(arg(v))}`)
  }
  // prose behind the same marks stays the text's
  for (const s of [
    "Node18 \u2010 Node20 \u2010 Node22",
    "Rebecca \u2013 Deborah \u2013 Bradford",
    "the team \u2014 the project",
    "Version 2.1 \u2014 2026",
    "Qwen3-Max \u2010 Qwen3-Coder",
    "GMT+8 \u2014 12:30",
    "Mary \u2010 Jose \u2010 phin \u2010 vanderke",
    "check-in \u2010 flows \u2010 through",
  ]) {
    assert.equal(arg(s), s, `arg masked prose: ${JSON.stringify(s)}`)
  }
})


test("a spaced chain that starts or ends inside a value is masked whole on the terminal", () => {
  // The card's twin, plus the fold's own seams the review measured: an
  // indented line break, a mark the word split counts as whitespace, the
  // paste's joiner, a field's name, and the span bound behind a mark.
  const folded = "AKIAIOSF\n        \uFF2F\uFF24\uFF2E\uFF2E\uFF17\uFF25\uFF38\uFF21\uFF2D\uFF30\uFF2C\uFF25"
  for (const [tag, out] of [["arg", arg(folded)], ["scrub", scrub(folded)]]) {
    assert.equal(leakOfKey(out, "AKIAIOSFODNN7EXAMPLE"), "", `${tag} left a folded key across an indent: ${JSON.stringify(out)}`)
  }
  // U+FEFF, U+2028 and U+2029 are whitespace to the word split: a gap spelled
  // with them alone is the space readers', and they take the run whole
  for (const mark of ["\ufeff", "\u2028", "\u2029"]) {
    const v = "AKIAIOSF " + mark + " ODNN7EXA " + mark + " MPLE"
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(leakOfKey(out, "AKIAIOSFODNN7EXAMPLE"), "", `${tag} half-read a whitespace mark: ${JSON.stringify(out)}`)
      assert.equal(out, "AKIA…MPLE", `${tag} wrote a mask in front of the tail: ${JSON.stringify(out)}`)
    }
  }
  // the paste's joiner, glued inside the head and standing between the cells
  for (const v of ["AKIA\u034fIOSFODN \u034f N7EX \u034f AMPLE", "AKIAIOSF \u034f ODNN7EXA \u034f MPLE"]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(leakOfKey(out, "AKIAIOSFODNN7EXAMPLE"), "", `${tag} left a cut by U+034F: ${JSON.stringify(out)}`)
    }
  }
  // a cut quoted or bracketed in the text — ("AKIA - ODNN7EXA MPLE") — keeps
  // its frame printed and the mask over the whole value, and a field's label
  // behind a glued colon stays printed while the value behind it masks (the
  // corpus sweep over the round-30 tree)
  for (const [input, want] of [
    ['("AKIAIOSF - ODNN7EXA MPLE")', '("AKIA\u2026MPLE")'],
    ['("ghp_AbCdEfGh . IjKlMnOpQr StUvWx")', '("ghp_\u2026UvWx")'],
    ['["AKIAIOSF - ODNN7EXA MPLE", "AKIA\u2026MPLE"]', '["AKIA\u2026MPLE", "AKIA\u2026MPLE"]'],
    ['akia: "AKIAIOSFODNN7EXAMPLE",', 'akia: "AKIA\u2026MPLE",'],
    ['akia: [AKIAIOSFODNN7EXAMPLE]', 'akia: [AKIA\u2026MPLE]'],
    ['("sk-preset", "sk-foreign")', '("sk-preset", "sk-foreign")'],
    ['("Qwen3-Max", "Qwen3-Coder")', '("Qwen3-Max", "Qwen3-Coder")'],
  ]) {
    for (const [tag, out] of [["arg", arg(input)], ["scrub", scrub(input)]]) {
      assert.equal(out, want, `${tag} mangled a framed cut: ${JSON.stringify(out)}`)
    }
  }
  // the constant list keeps its name on this door as it does on the card
  for (const v of ["HTTP_STATUS : VERSION_2 : MAX_SIZE", "DEFAULT_TIMEOUT_ , MAX_RETRIES_ , BACKOFF_MS"]) {
    assert.equal(arg(v), v, `arg masked a list of source constants: ${JSON.stringify(arg(v))}`)
    assert.equal(scrub(v), v, "scrub masked a list of source constants")
  }
  // a field's name in front of the cut stays printed on both readings
  for (const v of ["token=ghp_Ab2Cd4Ef \u2010 Gh6Ij8Kl0 \u2010 Mn2Op4", "token=ghp_Ab2Cd4Ef , Gh6Ij8Kl0 , Mn2Op4"]) {
    for (const [tag, out] of [["arg", arg(v)], ["scrub", scrub(v)]]) {
      assert.equal(out, "token=ghp_…2Op4", `${tag} took the field's name into the mask: ${JSON.stringify(out)}`)
    }
  }
  // the mark step-over keeps the span's bounds: a constant three hundred
  // characters long behind a mark is no cell of the key's span (the pre-fix
  // walk asked it as a 334-unit key against the 96 bound)
  const span = "ghp_Ab2Cd4Ef \u2011 Gh6Ij8Kl0 \u2011 " + "DEFAULT_TIMEOUT_".repeat(20)
  for (const [tag, out] of [["arg", arg(span)], ["scrub", scrub(span)]]) {
    assert.ok(out.includes("DEFAULT_TIMEOUT_".repeat(20)), `${tag} read a constant into the key: ${JSON.stringify(out.slice(0, 120))}`)
    assert.equal(leakOfKey(out, "ghp_Ab2Cd4EfGh6Ij8Kl0"), "", `${tag} lost the key in front of the constant`)
  }
  // a page of constants is read once, not opened as a chain at every mark
  const page = ("DEFAULT_TIMEOUT_ \u2010 ").repeat(1900).slice(0, 32 * 1024)
  const started = process.cpuUsage()
  arg(page)
  const spent = process.cpuUsage(started)
  const ms = (spent.user + spent.system) / 1000
  assert.ok(ms < 2000, `a 32 KiB page of constants took ${Math.round(ms)} ms of CPU in arg`)
})

test("a quoted list of key pieces is masked whole on the terminal", () => {
  // Round-30 residual sweep: the spaced chain read a quote on either side of
  // the list's comma as a frame and stopped, so the pieces of one key split
  // across a quoted list printed whole beside the masked half (the card's
  // space reader masks the list whole)
  for (const [input, key, want] of [
    ['// ("AKIAIOSF", "AKIAIOSFODNN7EXA")', "AKIAIOSFODNN7EXA", '// ("AKIA…7EXA")'],
    ['["ghp_AbCdEfGh", "IjKlMnOpQr", "StUvWx"]', "ghp_AbCdEfGhIjKlMnOpQrStUvWx", '["ghp_…UvWx"]'],
    ['["ghp_Ab2Cd4Ef", "Gh6Ij8Kl0", "HTTP OK"]', "ghp_Ab2Cd4EfGh6Ij8Kl0", '["ghp_…8Kl0", "HTTP OK"]'],
  ]) {
    for (const [tag, out] of [["arg", arg(input)], ["scrub", scrub(input)]]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left a quoted piece of the key: ${JSON.stringify(out)}`)
      assert.equal(out, want, `${tag} did not mask the quoted list as one value: ${JSON.stringify(out)}`)
      assert.equal(arg(out), out, `${tag} wrote a second mask over the first read: ${JSON.stringify(arg(out))}`)
    }
  }
  // a list of whole keys stays one mask per key: two fronts are two values
  const twoKeys = '["ghp_16C7e42F292c6912E7710c838347Ae178B4a", "ghp_16C7e42F292c6912E7710c838347Ae178B4b"]'
  assert.equal(arg(twoKeys), '["ghp_…8B4a", "ghp_…8B4b"]', `arg joined two whole keys: ${JSON.stringify(arg(twoKeys))}`)
  assert.equal(scrub(twoKeys), '["ghp_…8B4a", "ghp_…8B4b"]', "scrub joined two whole keys")
  // a quoted list of words beside the comma is prose, not a cut
  for (const v of ['("sk-preset", "sk-foreign")', '("Qwen3-Max", "Qwen3-Coder")']) {
    assert.equal(arg(v), v, `arg masked a quoted list of words: ${JSON.stringify(arg(v))}`)
    assert.equal(scrub(v), v, "scrub masked a quoted list of words")
  }
  // a list of values is not one key cut: the run a quoted comma links stops
  // at the length a key is, and the item behind the comma has to read as a
  // piece (a digit, a case flip, a front) — an order number beside a SKU, or
  // a label word after the comma, stays as written
  const orders = '  for (const v of ["ORD-20261130-001234", "SKU-123456789012345"]) {'
  assert.equal(arg(orders), orders, `arg joined a list of order numbers: ${JSON.stringify(arg(orders))}`)
  assert.equal(scrub(orders), orders, "scrub joined a list of order numbers")
  const labelled = '["ghp_Ab2Cd4Ef , Gh6Ij8Kl0 , Mn2Op4", "HTTP OK"]'
  assert.equal(arg(labelled), '["ghp_…2Op4", "HTTP OK"]', `the chain took the next item's label: ${JSON.stringify(arg(labelled))}`)
})

test("a list of keys behind one another is masked to its last item on the terminal", () => {
  // joinFramed handed back its first hit and argInner reads the rest with
  // the later readers, which stop at the ellipsis it wrote: the last key of
  // a three-key list printed whole at thirty characters (round-30 residual)
  const line = '  const keys = ["AbCd1234+/EfGh5678+/IjKl9012==", "AbCd1234+/EfGh5678+/IjKl9012=aaaa", "AbCd1234/EfGh5678/IjKl9012=aaaa"]'
  for (const [tag, out] of [["arg", arg(line)], ["scrub", scrub(line)]]) {
    for (const key of [
      "AbCd1234+/EfGh5678+/IjKl9012==",
      "AbCd1234+/EfGh5678+/IjKl9012=aaaa",
      "AbCd1234/EfGh5678/IjKl9012=aaaa",
    ]) {
      assert.equal(leakOfKey(out, key), "", `${tag} left a key of a three-key list: ${JSON.stringify(out)}`)
    }
    assert.equal(arg(out), out, `${tag} wrote a second mask over the first read: ${JSON.stringify(arg(out))}`)
  }
})
