// A shape grid over the two masking doors, run by hand, not by CI.
//
// The plugin masks twice: the card reads a line through index.mjs (cardText,
// hostText, nameText, maskAll) and the terminal reads it through bin/sync.mjs
// (arg, scrub). A round of fixes ends with a claim like "the two doors agree on
// label-value shapes, N divergences, none of them a leak", and that claim needs
// a machine behind it. Tests pin the shapes we thought of; this file walks the
// shapes we did not, by crossing a label list with a value list and a tail list,
// so every label meets every value.
//
// It is a measurement, not a gate: it prints counts and families and always
// exits 0. A grid that fails CI would be re-run only when it is already green,
// and the point of a grid is to be read on the day something is wrong. What it
// is worth is being here the next time, so the numbers a report cites can be
// produced again by anyone who doubts them.
//
//   node tools/parity-corpus.mjs              counts, grouped by family
//   node tools/parity-corpus.mjs --list 20    the biggest families, with outputs
//   node tools/parity-corpus.mjs --only span  one kind only
//   node tools/parity-corpus.mjs --list 20 --only cli
//                                             only the terminal's self-disagreement
//
// Every value carries an intent, because "the secret survived" and "the path
// survived" are opposite findings. LEAK means a door handed a secret back whole
// where the other door did not; OVER means a door ate a shape that should have
// been left alone; SPAN means both doors masked and disagree about where the
// mask starts or stops, which is ugliness rather than exposure.
import { arg, scrub } from "../bin/sync.mjs"
import { testables } from "../index.mjs"

// A label is what a log line writes before a value. The set covers the frames
// the two doors read differently: an ASCII colon, a fullwidth colon, an equals
// sign, a JSON member, upper case, spaces before the label, a bare front ("sk"
// with no separator at all), and no label, which is the control row for values.
// The CJK and compatibility forms are here because a Chinese log line writes
// them, and they are the marks this engine's tables forgot (round-31: "token：
// wJalrXUtnFEMI/K7MDENG" printed the secret whole in the terminal).
const LABELS = [
  "",
  "token: ",
  "token：",
  "token=",
  "token＝",
  "TOKEN: ",
  "api_key: ",
  '"api_key":"',
  "key=",
  "secret: ",
  "access_key_id: ",
  "sk",
  "Bearer ",
  "  token: ",
  "token :",
  "TOKEN =",
  "token;",
  "token；",
  "token，",
  "token、",
  "token（",
  "密钥：",
]

// want is what should happen to the value itself, not to the line.
const VALUES = [
  { v: "wJalrXUtnFEMI/K7MDENG", want: "secret" },
  { v: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", want: "secret" },
  { v: "AKIAIOSFODNN7EXAMPLE", want: "secret" },
  { v: "AKIAIOSFODNN7EX", want: "secret" },
  { v: "sk_live_AbCdEfGh1234", want: "secret" },
  { v: "ghp_AbCdEfGhIjKl", want: "secret" },
  { v: "xoxb-123456789012-abcdef", want: "secret" },
  { v: "AbCdEfGh1234IjKlMnOp", want: "secret" },
  { v: "q19jry150l16", want: "secret" },
  { v: "tkx5y0cs2vrn4bpsktexha", want: "secret" },
  { v: "AbCd1234+/EfGh5678+/IjKl9012==", want: "secret" },
  { v: "K7MDENG", want: "secret" },
  { v: "src/components", want: "keep" },
  { v: "Documents/Projects", want: "keep" },
  { v: "home/user", want: "keep" },
  { v: "release/v1.2.3", want: "keep" },
  { v: "2024/SomeFolderName", want: "keep" },
  { v: "MyDirectory/SomeFolderName2024", want: "keep" },
  { v: "https://modelscope.cn/api/v1", want: "keep" },
  { v: "hello world", want: "keep" },
  { v: "version1", want: "keep" },
  { v: "abcdefghij", want: "keep" },
  { v: "1234567890", want: "keep" },
  { v: "请更新你的令牌", want: "keep" },
  { v: "苹果，香蕉，橙子", want: "keep" },
  { v: "第 12 页，共 3 段", want: "keep" },
  { v: "/home/user/docs", want: "keep" },
  { v: "10:30", want: "keep" },
  { v: "a=1;b=2", want: "keep" },
  { v: "for (let i = 0; i < n; i++)", want: "keep" },
  { v: "第一、第二、第三", want: "keep" },
  { v: "SET x=1; token=2", want: "keep" },
  { v: "Error: bad; retry later 12", want: "keep" },
  { v: "编号、订单号 1234567890", want: "keep" },
]

// The tail decides whether a value sits at the end of a run. " end" and a comma
// are how a real line continues; an empty tail is how a pasted value arrives.
const TAILS = ["", " end", ","]

const CARD_DOORS = [
  ["card", (s) => testables.cardText(s, "")],
  ["host", (s) => testables.hostText(s)],
  ["name", (s) => testables.nameText(s, "")],
  ["maskAll", (s) => testables.maskAll(s, true)],
]
const CLI_DOORS = [
  ["arg", (s) => arg(s)],
  ["scrub", (s) => scrub(s)],
]

// How much of the value a door handed back: the longest stretch of it that is
// still readable, contiguous, in the output. A door printing wJal…DENG kept 4,
// one printing the whole thing kept all of it. This is not a prefix test — the
// label usually stands in front, so the run to measure starts wherever the value
// starts inside the line, and wJal…DENG has to score 4 rather than 0.
const keptContiguous = (value, out) => {
  let best = 0
  for (let i = 0; i + best < value.length; i += 1) {
    let len = best + 1
    while (i + len <= value.length && out.includes(value.slice(i, i + len))) len += 1
    if (len - 1 > best) best = len - 1
  }
  return best
}

// The JSON member label opens a quote, so it closes one too, otherwise the value
// is not inside a shape either door has a reason to read.
const lineOf = (label, value, tail) =>
  `${label}${value}${label === '"api_key":"' ? `"${tail}` : tail}`

const runDoors = (line) => {
  const card = Object.fromEntries(CARD_DOORS.map(([tag, fn]) => [tag, fn(line)]))
  const cli = Object.fromEntries(CLI_DOORS.map(([tag, fn]) => [tag, fn(line)]))
  return { line, card, cli }
}

const readLine = (label, value, tail) => runDoors(lineOf(label, value, tail))

const doors = (r) => ({ ...r.card, ...r.cli })

const shapes = () => {
  const out = []
  for (const label of LABELS) {
    for (const { v, want } of VALUES) {
      for (const tail of TAILS) {
        out.push({ label, v, want, tail, ...readLine(label, v, tail) })
      }
    }
  }
  return out
}

// A door that disagrees with its own side is a bug inside that side, before any
// comparison between the two. Four card doors printing four strings for one line
// is not a parity question, it is the card reading itself twice.
//
// The display paths trim the line and maskAll does not, so a shape whose only
// difference is blanks is the card's own design, not a disagreement about
// masking. That is counted apart from the real ones, and counted twice: the
// plain trim-only number, and how much of it is only the label's own leading
// indentation with the other three card doors printing one string. Measured on
// today's doors, all 102 trim-only shapes are of that kind and come from the one
// label that opens with blanks ("  token: "), which is why the second number is
// worth printing: a shape the card trims on three doors is not work, and a shape
// where the display doors stop agreeing with each other is.
const blankOnly = (side, group) => {
  if (side !== "card") return false
  const display = new Set([group.card, group.host, group.name])
  return display.size === 1 && new Set(Object.values(group)).size === 2
}
const intraSide = (rows) => {
  const bad = []
  let trimOnly = 0
  let blank = 0
  for (const r of rows) {
    for (const [side, group] of [["card", r.card], ["cli", r.cli]]) {
      const variants = [...new Set(Object.values(group))]
      if (variants.length < 2) continue
      if (variants.every((s) => s.trim() === variants[0].trim())) {
        trimOnly += 1
        if (blankOnly(side, group)) blank += 1
        continue
      }
      bad.push({ ...r, side, variants })
    }
  }
  return { bad, trimOnly, blank }
}

const classify = (r) => {
  const kept = (group) => Math.max(...Object.values(group).map((o) => keptContiguous(r.v, o)))
  const cardKept = kept(r.card)
  const cliKept = kept(r.cli)
  const whole = r.v.length
  const alike = new Set(Object.values(doors(r))).size === 1
  if (r.want === "secret") {
    if (cardKept === whole && cliKept < whole) return "CARD-LEAK"
    if (cliKept === whole && cardKept < whole) return "CLI-LEAK"
    if (cardKept === whole && cliKept === whole) return "BOTH-LEAK"
    return alike ? "masked-alike" : "SPAN"
  }
  const cardMasked = cardKept < whole
  const cliMasked = cliKept < whole
  if (cardMasked && !cliMasked) return "CARD-OVER"
  if (cliMasked && !cardMasked) return "CLI-OVER"
  if (cardMasked && cliMasked) return alike ? "masked-alike" : "SPAN"
  return alike ? "kept-alike" : "SPAN"
}

const families = (hits, list) => {
  const groups = new Map()
  for (const r of hits) {
    const key = `${r.want} ${r.v}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(r)
  }
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length)
  for (const [key, rows] of sorted.slice(0, list)) {
    console.log(`    ${String(rows.length).padStart(3)} x ${key}`)
    const r = rows[0]
    console.log(`      line ${JSON.stringify(r.line)}`)
    for (const [tag, out] of Object.entries(doors(r))) {
      console.log(`      ${tag.padEnd(8)} ${JSON.stringify(out)}`)
    }
  }
  if (sorted.length > list) console.log(`    … ${sorted.length - list} more families`)
}

const report = (rows, list, only) => {
  const by = new Map()
  for (const r of rows) {
    const kind = classify(r)
    if (!by.has(kind)) by.set(kind, [])
    by.get(kind).push(r)
  }
  const order = [
    "CARD-LEAK",
    "CLI-LEAK",
    "BOTH-LEAK",
    "CARD-OVER",
    "CLI-OVER",
    "SPAN",
    "masked-alike",
    "kept-alike",
  ]
  console.log(`shapes ${rows.length}: ${LABELS.length} labels x ${VALUES.length} values x ${TAILS.length} tails`)
  // the same leading blanks that split the card's own doors also stop six doors
  // from being "alike", so a shape can sit in SPAN for nothing but indentation.
  // Counted here because the SPAN number is otherwise read as masking work; the
  // class itself is left alone -- a real span whose doors also differ by blanks
  // stays a span, this only says how many are nothing but blanks.
  const spanRows = by.get("SPAN") || []
  const spanBlank = spanRows.filter((r) => {
    const outs = Object.values(doors(r))
    return new Set(outs).size > 1 && new Set(outs.map((s) => s.replace(/^ +/, ""))).size === 1
  }).length
  for (const kind of order) {
    const hits = by.get(kind) || []
    console.log(`${kind.padEnd(13)} ${String(hits.length).padStart(5)}`)
    if (kind === "SPAN" && spanBlank) console.log(`              ${String(spanBlank).padStart(5)} of them differ only by a label's leading blanks`)
    if (list > 0 && hits.length && (only === "" || only === kind.toLowerCase())) {
      families(hits, only === "" ? Math.min(list, 6) : list)
    }
  }
  // a secret that survives on every door is not a parity gap, it is a hole both
  // doors agree on. Worth its own number, because parity is otherwise green.
  const keepsWhole = (r) => {
    const group = { ...r.card, ...r.cli }
    return Object.values(group).every((o) => keptContiguous(r.v, o) === r.v.length)
  }
  const anyKeeps = (group, r) => Object.values(group).some((o) => keptContiguous(r.v, o) === r.v.length)
  const secrets = rows.filter((r) => r.want === "secret")
  const cardHoles = secrets.filter((r) => anyKeeps(r.card, r)).length
  const cliHoles = secrets.filter((r) => anyKeeps(r.cli, r)).length
  const shared = secrets.filter((r) => keepsWhole(r)).length
  console.log(`secret shapes ${secrets.length}: card prints one whole ${cardHoles}, terminal prints one whole ${cliHoles}, both ${shared}`)
  const { bad, trimOnly, blank } = intraSide(rows)
  console.log(`intra-card trim-only ${trimOnly} (maskAll alone, display doors agree: ${blank})`)
  // a side that disagrees with itself, listed by side: --only card and --only cli
  // pick one of the two, the same way --only span picks one class above
  const cardBad = bad.filter((b) => b.side === "card").length
  console.log(`intra-side real     ${bad.length} (card ${cardBad}, terminal ${bad.length - cardBad})`)
  const shown = only === "card" || only === "cli" ? bad.filter((b) => b.side === only) : bad
  for (const b of shown.slice(0, list)) {
    console.log(`  ${b.side}: ${JSON.stringify(b.line)} -> ${JSON.stringify(b.variants)}`)
  }
}

// The frame family: the same values the grid above walks, written inside a quote frame. The
// grid holds one quoted label ('"api_key":"') and every other label leaves the value bare, so
// a member is all the frame it can spell: no assignment, flag, single-quoted, CJK-marked or
// two-member frame is in it. Batch 14 is
// framedFolder, and the number this stage exists to keep in view is the last one: how many
// secret shapes a frame buys an escape from. Batch 14 measured that on its eight frames:
// 3 / 3 / 3 of 288 secret shapes on the rule's own commit and on its parent alike, which is
// what "the frame reads a path, it does not hand a key back" means in numbers. The three
// frames added after it (the glued label, the flag and the header) reach the readers that
// judge a key standing in the name position, and they are what moved that count: both
// readings of the eleven-frame stage are in the batch's entry in CHANGELOG.md. --only filters the classes above; this
// stage always prints its totals and its --list rows are the frames' own divergences.
const FRAME_LABELS = [
  { at: "", q: '"' },
  { at: "token: ", q: '"' },
  { at: '"api_key": ', q: '"' },
  { at: '"api_key":', q: '"' },
  { at: '"api_key":', q: "'" },
  { at: "密钥：", q: '"' },
  // a member whose own value is a folder path, followed by the shape under test: this is a
  // request body printed on one line, and it is where a rule about frames could hand a real
  // key back in the clear while still reading the path correctly
  { at: '"api_key":"MyDirectory/SomeFolderName2024", "token":', q: '"' },
  { at: '[{"path":"Documents/Projects"},{"token":', q: '"', end: "}]}" },
  // a label glued to the frame with no space, and a flag: both reach the batch 14 rule and
  // neither the grid nor the eight frames above spelled them
  { at: "token:", q: '"' },
  { at: "--api-key=", q: '"' },
  // a header's dashed name, the same spelling behind no flag: the card's field reading knew
  // underscore names only and the grid never spelled a dashed one, so "x-api-key=wJal…"
  // printed whole on the card beside a terminal mask on every run of this file
  { at: "x-api-key=", q: '"' },
]

const frameShapes = () => {
  const out = []
  for (const { at, q, end = "" } of FRAME_LABELS) {
    for (const { v, want } of VALUES) {
      for (const tail of TAILS) {
        const line = `${at}${q}${v}${q}${end}${tail}`
        out.push({ line, v, want, tail, ...runDoors(line) })
      }
    }
  }
  return out
}

const frameReport = (list) => {
  const rows = frameShapes()
  let kept = 0
  let masked = 0
  const span = []
  for (const r of rows) {
    const outs = Object.values(doors(r))
    if (new Set(outs).size > 1) span.push(r)
    else if (outs[0] === r.line) kept += 1
    else masked += 1
  }
  const wholeAny = (r, group) => Object.values(group).some((o) => keptContiguous(r.v, o) === r.v.length)
  const wholeAll = (r) => {
    const group = { ...r.card, ...r.cli }
    return Object.values(group).every((o) => keptContiguous(r.v, o) === r.v.length)
  }
  const secrets = rows.filter((r) => r.want === "secret")
  const cardHoles = secrets.filter((r) => wholeAny(r, r.card)).length
  const cliHoles = secrets.filter((r) => wholeAny(r, r.cli)).length
  const shared = secrets.filter(wholeAll).length
  console.log(`frame shapes ${rows.length}: ${FRAME_LABELS.length} frames x ${VALUES.length} values x ${TAILS.length} tails`)
  console.log(`frame kept      ${String(kept).padStart(5)}`)
  console.log(`frame masked    ${String(masked).padStart(5)}`)
  console.log(`frame diverge   ${String(span.length).padStart(5)}`)
  console.log(`frame secrets ${secrets.length}: card whole ${cardHoles}, terminal whole ${cliHoles}, every door whole ${shared}`)
  for (const r of span.slice(0, list)) {
    const d = doors(r)
    console.log(`  ${JSON.stringify(r.line)} -> ${Object.entries(d).map(([k, o]) => `${k} ${JSON.stringify(o)}`).join(" | ")}`)
  }
}

// The name-side family: the token stands where the line names its own field, not where it
// writes a value. The grid and the frame stage both put the secret on the right of the mark,
// so a vendor token on the left of "=" or inside a JSON member name was measured only by the
// suite's cases -- and a case is what a rule remembers. This stage crosses vendor names (and
// six ordinary field names as the control, dashed and underscore-opening ones among them) with
// the two quotes, JSON, three ordinary values and a key-shaped one on the right, and the tails.
// The numbers to keep in view are the leak line -- a door that hands the name back whole while
// the other one masks it -- and the three NAME-*-OVER classes, where a door ate a field's own
// name. --only does not filter this stage (it is a class table, not a door list); --list groups
// by name and frame only, so a family line counts the values that qualify as well as the three
// tails: "6 x secret ghp_AbCdEfGh \"" is two values in three tails, "3 x name content-type \""
// (the first cut's NAME-CLI-OVER) one value in three. It shows at most eight families per
// class, and a line is that family's count, not the class total.
const NAME_SIDE = [
  { n: "xoxb-123456789012-abcdef", want: "secret" },
  { n: "xoxb-2918273645-2837465023-aBcDeFg", want: "secret" },
  { n: "ghp_AbCdEfGhIjKl9012MnOp", want: "secret" },
  { n: "ghp_AbCdEfGhIjKl", want: "secret" },
  { n: "ghp_AbCdEfGh", want: "secret" },
  { n: "AKIAIOSFODNN7EXAMPLE", want: "secret" },
  { n: "AKIAIOSFODNN7EX", want: "secret" },
  { n: "sk-ant-api03-AbCdEfGh1234", want: "secret" },
  { n: "token", want: "name" },
  { n: "api_key", want: "name" },
  // the dashed spellings are controls of their own: the field reading took dashes this batch,
  // and a stage that walks only underscore names cannot see a dashed name eaten by a mask
  { n: "x-api-key", want: "name" },
  { n: "content-type", want: "name" },
  { n: "MyDirectory", want: "name" },
  // a name that opens on an underscore: the dashed shape this batch admitted first lost the
  // "_" from the name question ("_private_key=Ab1C…" read as one key, found in review)
  { n: "_private_key", want: "name" },
]
// a key-shaped value belongs in the set as well: whether a field keeps its name is only
// asked where a mask wants to eat it, and a folder or a word value is kept by every door
const NAME_VALUES = ["Notes/Data", "MyDirectory/SomeFolderName2024", "plain", "Ab1Cd2Ef3Gh4Ij5K"]
const NAME_FRAMES = [
  { q: '"', json: false },
  { q: "'", json: false },
  { q: '"', json: true },
]
const NAME_TAILS = ["", " end", ","]

const nameShapes = () => {
  const out = []
  for (const { n, want } of NAME_SIDE) {
    for (const { q, json } of NAME_FRAMES) {
      for (const v of NAME_VALUES) {
        for (const tail of NAME_TAILS) {
          const line = json ? `{"${n}":${q}${v}${q}}${tail}` : `${n}=${q}${v}${q}${tail}`
          out.push({ line, n, v, want, tail, json, q, ...runDoors(line) })
        }
      }
    }
  }
  return out
}

const nameSideReport = (list) => {
  const rows = nameShapes()
  const by = new Map()
  const add = (kind, r) => {
    if (!by.has(kind)) by.set(kind, [])
    by.get(kind).push(r)
  }
  for (const r of rows) {
    const whole = (group) => Object.values(group).some((o) => keptContiguous(r.n, o) === r.n.length)
    const alike = new Set(Object.values(doors(r))).size === 1
    const cardWhole = whole(r.card)
    const cliWhole = whole(r.cli)
    if (r.want === "secret") {
      if (cardWhole && cliWhole) add("NAME-BOTH-LEAK", r)
      else if (cardWhole) add("NAME-CARD-LEAK", r)
      else if (cliWhole) add("NAME-CLI-LEAK", r)
      else add(alike ? "name-masked-alike" : "name-SPAN", r)
      continue
    }
    // an ordinary field name: a door that masks it ate the word that says what the value
    // is named, which is the over-mask side of the same question. Both doors doing it is a
    // class of its own and not the agreement bucket, where an agreement is the failure doubled.
    // The three NAME-*-OVER classes are the reading to watch on a "name" row: a name is
    // visible there, and what happened to the value behind it is the same question the secret
    // rows ask. So an agreement is split by whether the row came out as typed: a control name
    // over a key-shaped value is agreed AND masked, and calling that "kept" would read as a
    // door that did nothing.
    if (!cardWhole && !cliWhole) add("NAME-BOTH-OVER", r)
    else if (!cardWhole) add("NAME-CARD-OVER", r)
    else if (!cliWhole) add("NAME-CLI-OVER", r)
    else if (!alike) add("name-SPAN", r)
    else add(Object.values(doors(r))[0] === r.line ? "name-kept-alike" : "name-masked-alike", r)
  }
  const order = [
    "NAME-CARD-LEAK",
    "NAME-CLI-LEAK",
    "NAME-BOTH-LEAK",
    "NAME-CARD-OVER",
    "NAME-CLI-OVER",
    "NAME-BOTH-OVER",
    "name-SPAN",
    "name-masked-alike",
    "name-kept-alike",
  ]
  console.log(`name-side shapes ${rows.length}: ${NAME_SIDE.length} names x ${NAME_FRAMES.length} frames x ${NAME_VALUES.length} values x ${NAME_TAILS.length} tails`)
  for (const kind of order) {
    const hits = by.get(kind) || []
    console.log(`${kind.padEnd(17)} ${String(hits.length).padStart(5)}`)
    if (list > 0 && hits.length) {
      const groups = new Map()
      for (const r of hits) {
        const key = `${r.want} ${r.n} ${r.json ? "json" : r.q}`
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(r)
      }
      const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length)
      for (const [key, rs] of sorted.slice(0, Math.min(list, 8))) {
        const r = rs[0]
        console.log(`    ${String(rs.length).padStart(3)} x ${key}`)
        console.log(`      line ${JSON.stringify(r.line)}`)
        for (const [tag, out] of Object.entries(doors(r))) {
          console.log(`      ${tag.padEnd(8)} ${JSON.stringify(out)}`)
        }
      }
      if (sorted.length > Math.min(list, 8)) console.log(`    … ${sorted.length - Math.min(list, 8)} more families`)
    }
  }
  const { bad, trimOnly } = intraSide(rows)
  console.log(`name-side intra real ${bad.length} (trim-only ${trimOnly})`)
}

const main = () => {
  const argv = process.argv.slice(2)
  const at = argv.indexOf("--list")
  const list = at >= 0 ? Number(argv[at + 1]) : 0
  const oAt = argv.indexOf("--only")
  const only = oAt >= 0 ? String(argv[oAt + 1] || "").toLowerCase() : ""
  report(shapes(), Number.isFinite(list) ? list : 0, only)
  frameReport(Number.isFinite(list) ? list : 0)
  nameSideReport(Number.isFinite(list) ? list : 0)
}

main()
