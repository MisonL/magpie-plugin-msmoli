// ModelScope credits check-in for magpie — one provider that serves both
// modelscope.cn and modelscope.ai, each account on the site its token is from.
//
// magpie calls auth.checkin once a Beijing day per signed-in account while the
// provider's check-in switch is on, and again later that day after a failure.
// Hooks here: checkin, usage.
//
// How the claim works: ModelScope's OpenAPI has no check-in endpoint. What it
// has is a side effect — GET /api/v1/users/login/info counts as a website
// sign-in, and the server grants that day's credits with it (200 for the
// "register-and-sign-in" daily grant, 50 for a bound Aliyun account), once per day.
// modelscope.ai is the same backend with the same paths and the same
// daily_active rule, but separate accounts and separate tokens: measured, an
// ms- token authenticates only on the site it came from.
//
// The plugin serves no chat models: inference keeps using the API-key modelscope
// preset in providers.json. This provider exists only to carry the sign-in the
// check-in runs as.

import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

// One provider serves both sites: a token's site is a fact about the token,
// not about the card, so the plugin finds it per account instead of asking the
// user to pick a provider. A profile carries what differs between the sites —
// the origin, the plan line the card shows, and the word a 401 uses.
const CN = {
  site: "https://modelscope.cn",
  plan: "魔搭社区",
  where: "国内站",
}
const INTL = {
  site: "https://modelscope.ai",
  plan: "魔搭社区（国际版）",
  where: "国际站",
}
const SITES = [CN, INTL]

// The provider's id and name: one card, whatever mix of accounts it holds.
const ID = "msmoli"
const NAME = "ModelScope 魔粒"

// sites remembers which site each token signs in to, for the life of the
// process. Finding it costs one of the reads the hook was about to make anyway
// — a 401 is the only answer that rules a site out — and asking again on every
// poll would double every read. Bounded like `names`: a host is long-lived, and
// tokens come and go.
const sites = new Map()
const SITES_MAX = 256
const rememberSite = (token, profile) => {
  sites.delete(token)
  sites.set(token, profile)
  while (sites.size > SITES_MAX) sites.delete(sites.keys().next().value)
}

// profileForSite maps a value kept on a sign-in back to its site. Anything
// else — an older host's field, a hand-edited file — is ignored and the token
// probed again rather than trusted.
const profileForSite = (v) => (typeof v === "string" ? SITES.find((p) => p.site === v) : undefined)
// keptSiteOf reads a sign-in's remembered site. The sign-in is the host's own
// object, and a getter that throws on `site` used to escape both hooks before
// their network try (the read sat between the hand-over and the reads): the
// hook rejected instead of answering. A site that cannot be read is a site
// that was not remembered.
const keptSiteOf = (auth) => {
  try {
    return profileForSite(auth?.site)
  } catch {
    return undefined
  }
}

const LOGIN_INFO = "/api/v1/users/login/info"
const BALANCE = "/openapi/v1/magicubes/balance"
const TXNS = "/openapi/v1/magicubes/transactions"

// The sign-in is the site's own web session, so every request carries a
// browser's UA rather than a bare fetch one — a bare UA is the one shape
// measured to get a different answer. The string is fixed on purpose (the
// suite pins it whole): it names a browser version rather than pretending to
// be one, and nothing here fingerprints beyond it.
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"

// originOf is the answer's shape, when the runtime gives it one: the host's
// injected fetch may not honor `redirect: "error"` the way the built-in one
// does, and an answer from another origin would mean the session cookie went
// with the request. An unreadable or absent url is no evidence either way.
const originOf = (url) => {
  try {
    return new URL(url).origin
  } catch {
    return ""
  }
}

// The daily-grant rules. This kind of credits expires in 24 hours; they do not
// accumulate.
const DAILY_RULES = ["daily_active", "aliyun_bindlogin"]

const TIMEOUT_MS = 8000
// PAGE_SIZE is one ledger page per read. The ledger is aggregated — one row
// per (day, type, rule_key, model_tier), with a `count` on each — and sorted
// newest first, so today's rows are at the front of page 1. Measured on a live
// account: 3–7 rows a day, i.e. one page reaches back a fortnight or so, not
// 50 days. When a page cannot answer for the whole day the read goes on to
// the next page (bounded by DAY_PAGES and the hook's budget): a day's rows
// running past page 1 would otherwise give the day's totals short, and a
// claim whose `daily_active` fell past the cut would read as "nothing
// granted". The server caps page_size at 50 (asking for 200 answers with
// page_size 50), so there is no headroom to buy by asking for more.
const PAGE_SIZE = 50

// A hook's whole budget, not one request's. magpie runs a check-in round for
// every provider's accounts under one 2-minute context and asks them one
// account at a time, so a slow account that spent its own 4×8s would take the
// budget from the accounts after it. Capping the hook keeps one account from
// doing that; a hook cut short answers failed, which the host retries in half
// an hour, and that retry reads the ledger first — so nothing is lost.
const CHECKIN_BUDGET_MS = 25 * 1000
// the hook's budget is a wait, not a date: an NTP step or a VM resume that
// rolls the wall clock back gave the check-in a fresh 25 seconds per step and
// ran it past the host's budget (measured: a 60-second rollback let one
// check-in run 34.5 seconds and send five requests). monoNow() never moves
// backward — it is the largest reading since the hook began — and each hook
// starts from a fresh peak, so the budget only ever counts down. The day
// and the hour still read Date.now(): a rollback that crosses midnight is a
// calendar problem, not one a countdown can fix.
//
// The peak restarts at a hook's entry only when no other hook is in flight.
// It is one module-level value, and a second hook's reset while the first was
// still running handed the first its budget again (measured: a usage ask
// between two of a check-in's reads let the check-in send a request past its
// 25 s). With the count, a hook that starts mid-flight shares the peak the
// running hook already reached — which for the running hook changes nothing.
// The host asking two hooks at once is not a documented contract; this makes
// the countdown hold whichever way it answers.
let monoPeak = -Infinity
let monoHooks = 0
const monoNow = () => {
  const t = Date.now()
  if (t > monoPeak) monoPeak = t
  return monoPeak
}
const withMono = (fn) => async (...args) => {
  if (monoHooks === 0) monoPeak = Date.now()
  monoHooks += 1
  try {
    return await fn(...args)
  } finally {
    monoHooks -= 1
  }
}
// A usage read is one balance and one ledger read under an 18s budget, so two
// 8s requests at the per-request cap still fit.
const USAGE_BUDGET_MS = 18 * 1000

// SENDABLE is what a key may consist of and still go out: visible ASCII and
// nothing else. A key outside it would put the whole value into a fetch error
// message ("…is an invalid header value"), which magpie logs and shows. One
// rule, one place — signInFacts reads it once for the token and for the
// message, or a key one of them accepts and the other refuses has no single
// answer to give the user.
const SENDABLE = /^[\x21-\x7e]+$/
// MAX_TOKEN bounds what a sign-in can hand over. A ModelScope key is tens of
// characters; a store that carries a megabyte (a paste, a corrupted file)
// would otherwise be sent as a header and, worse, kept as a map key until the
// entry was evicted. Past this, the key is refused as unusable rather than
// sent, and the refusal says so.
const MAX_TOKEN = 4096
// A key that is not a string is not a key: String() on an array or a number
// turns it into text that passes SENDABLE, and the sign-in's key then goes out
// as a Cookie — measured, `key: [token]` sent the token and `key: 1234…` sent
// the number. The host writes a string; anything else is a file this plugin
// could not read, and it is refused the way an unsendable key is, not sent.
// (read by signInFacts below, which answers with a token only for a string)

// signInFacts reads what the hooks need from the host's sign-in once, inside
// the guard that answers a throwing hand-over: the key it carries, and the two
// facts the "no token" message is chosen by. The host's object is the host's —
// a getter can throw, and one that answers once and throws after that rejected
// both hooks when the message asked auth.type and auth.key a second time.
const signInFacts = (auth) => {
  let type, key
  try {
    type = auth?.type
    key = auth?.key
  } catch {
    return { type: undefined, key: undefined, threw: true }
  }
  const api = type === "api"
  const text = typeof key === "string" ? key.trim() : ""
  const tooLong = api && text.length > MAX_TOKEN
  const token = api && text && !tooLong && SENDABLE.test(text) ? text : ""
  // a key of the wrong type is a store this plugin cannot read, not an absent
  // one: reported as unusable so the message says the token is unreadable
  const notText = api && key !== undefined && key !== null && typeof key !== "string"
  const unusable = api && key !== undefined && key !== null && typeof key === "string" && Boolean(text) && !SENDABLE.test(text)
  return { type, key, token, notText, unusable, tooLong, threw: false }
}
const tokenOf = (auth) => {
  try {
    return signInFacts(auth).token
  } catch {
    return ""
  }
}
// the "no token" cases, named once each: which of them a hook reports is
// decided from the facts signInFacts read, never by asking the host again
const noTokenMessage = (facts, { usage = false } = {}) => {
  if (facts.threw) return usage ? "登录信息读取失败，稍后再试" : "登录信息读取失败，稍后再试。若反复出现，请重新登录"
  if (facts.notText) return "令牌内容无法识别（存储里的值不是文本），请重新登录"
  if (facts.tooLong) return "令牌过长，无法使用（请检查是否粘贴了错误的内容）"
  if (facts.unusable) return usage ? "令牌内容无法识别，请重新登录" : "令牌内容无法识别（含空格、换行或非 ASCII 字符），请重新登录"
  return usage ? "没有登录信息" : "没有登录信息，请先登录"
}

// handleOf is a short, non-reversible stand-in for the token: the check-in
// target is derived from it so the per-day moment can be recomputed without
// anything on disk. It is only a seed — the caches below are keyed by the
// token itself, since two tokens sharing a 32-bit hash would share a name.
const fnv = (text) => {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

const handleOf = (token) => fnv(token).toString(16)

// json asks one of ModelScope's web endpoints as the account. Each request is
// capped at 8s, and at what is left of the hook's own budget when that is
// less: magpie runs every provider's check-ins under one 2-minute context and
// asks accounts one at a time, so a hook must not overrun its share. When the
// budget is gone the request is not sent at all — a spent Cookie could still
// be recorded upstream, and the answer would never be reconciled.

// saidFailure is what a request's failure becomes before it reaches the card.
// Both halves of the call can fail and neither speaks for itself: fetch's own
// failures are a bare English "fetch failed" that covers a dead network, a
// proxy, a captive portal and the redirect this call refuses, and a body that
// dies after the headers came — the socket dropped, the reply cut short —
// raises from the read, worded by each runtime its own way ("terminated" on
// Node, a whole sentence about passing `verbose: true` on Bun; both measured
// against a real socket). An error of our own — a budget spent, a body over
// the cap — is already in the user's words and passes through.
//
// magpie's own fetch, behind a proxy, fails in Go's words — a plain Error
// "proxyconnect tcp: dial tcp 127.0.0.1:7890: i/o timeout" (host.js), not a
// TypeError — so it is named before the timeout test: its "i/o timeout" is the
// proxy's dial, and the "request timed out (8 s)" wording would send the user
// after the network
// when the proxy is what is down.
function saidFailure(e, ctl, budget) {
  if (e !== ctl.signal.reason && /^proxyconnect\b/i.test(String(e?.message ?? ""))) {
    return new Error("请求失败：代理连不上（检查 magpie 的代理设置）")
  }
  if (e === ctl.signal.reason || /timeout/i.test(String(e?.message ?? ""))) {
    // Ceiling, not round: the budget can be down to a few hundred
    // milliseconds when the hook's own deadline is what cut it short, and
    // "request timed out (0 s)" tells the user nothing about which of the two
    // it was. siteRead treats every thrown read alike — it moves on to the
    // other site and keeps this error as the last thing reported — so nothing
    // reads a flag off this error.
    return new Error(`请求超时（${Math.max(1, Math.ceil(budget / 1000))} 秒）`)
  }
  // a fetch failure is a TypeError that carries its cause (the socket's own
  // error sits in it), or the runtimes' wording for one; a TypeError from
  // this plugin's own code — a property read on nothing, a shape we did not
  // expect — is a bug, not the network, and its message is the one that says
  // where. Classified by everything a TypeError could be, every bug wore the
  // "network is down" line.
  // a body that dies half-read is the transport too, worded by each runtime:
  // "terminated" on Node, a sentence about verbose: true on Bun, "other side
  // closed" from a proxy
  if (
    /fetch failed|failed to fetch|terminated|other side closed|socket hang up|verbose: true/i.test(String(e?.message ?? "")) ||
    (e?.name === "TypeError" && e?.cause !== undefined)
  ) {
    return new Error("请求失败：网络不通、被代理拦截，或遇到了重定向")
  }
  return e
}

// siteRead is how the plugin learns a token's site: the remembered site is
// asked first, then the other one. Only a usable answer — a 200 that parses
// and does not say it failed — chooses a site and is remembered. A 401 drops
// the memory (another site may hold the token). Every other failure — a
// transport error, a proxy's 200 page, a 5xx, a 200 whose body denies the
// token, a 2xx that is not 200 (a 202 means accepted-and-not-done; gate()
// refuses it too) — moves the probe on to the other site: the remembered
// site being wrong (a re-keyed token), unreachable, or broken must not strand
// the account on it, and the domestic site can be broken on a network where
// the international one works. An API-level refusal (403 risk control, a 400
// on the request) is final: this site accepted the token and the answer is
// what the caller must report. A 429 is not that answer — a rate limit is the
// site's, not the token's — so the probe moves on and keeps it as the
// fallback, the way it treats a 5xx. The first failure is the one reported
// when neither site gives a usable answer, because it is the one the user was
// closest to (their token most often comes from the domestic site).
// awaitsSignIn: a 401 is the site refusing the token only when its answer
// reads as such — a bare "unauthorized" in the words ModelScope's login and
// API layers use, an empty object (the token read, nothing said), or a
// status-only answer. Anything else is the path answering: a proxy's
// "proxy authentication required", a gateway's title, an HTML page, some
// other object with no such word in it. Measured: a proxy's JSON 401 had the
// card tell the user the sign-in expired, and a re-login would not have
// changed the answer. A refusal is the default because it is what the site
// itself sends; the answer has to excuse it to be read as the path's.
const pathWords = /proxy|gateway|www-authenticate|re-?authenticate/i
// a path naming itself, as a whole word: in the words of a body or in a field
// name ("proxy": "upstream"). The 401's words and the 403's envelope both ask.
// an upstream's "Upstream returned status 401" is not a path naming itself: a
// site reads the body above it, and what a proxy puts there is its own words
// (a 403's envelope can name the challenge instead of the path: a proxy that
// answers "WWW-Authenticate: Basic realm=corp" said the path is refusing, and
// the card then told the user ModelScope's risk control had blocked them.
// "basic" is matched only as the scheme of such a challenge, not as a word of
// prose: "basic plan" is ModelScope's own)
const PATH_MARK = /(?<![a-z])(?:(?:proxy|gateway|re-?authenticate)(?![a-z])|www-authenticate|(?<![a-z])basic realm)/i
const signInWords = /unauthori[sz]ed|invalid (?:access )?token|token (?:is )?(?:invalid|expired|revoked)|invalid authentication|authorization header|not (?:logged|signed) in|unauthenticated|auth(?:entication)? (?:failed|required)|\b(?:expired|revoked)\b|\b401\b|登录|未登录|失效|过期|令牌|凭证|鉴权|认证/i
const awaitsSignIn = (body) => {
  if (body === null || typeof body !== "object") return false
  // an empty object is a refusal: a site that answers 401 with nothing in it
  // has refused the token, and both sites refusing is a dead token (pinned by
  // "a forgotten site is dropped from memory when the other site refuses
  // too"). A proxy answering 401 with `{}` is indistinguishable from that; the
  // cost of reading it as a refusal is a re-login prompt, not the token
  // (a body that only names a path — {"message":"unauthorized","proxy":
  // "upstream"} — is the path's: its names count as its words, and a field
  // called "proxy" said "proxy" whatever its value)
  const keys = Object.keys(body)
  // a JSON ARRAY answering 401 is not ModelScope's shape — the site's
  // envelopes are objects — and some gateways answer "401 []" to every
  // request that is not theirs. An array carries no field that can say who
  // refused, so it is read as the path answering, like a non-object body
  // (17, "busy") is; signing the account out over it would cost a session
  // for a middlebox that a re-login cannot change.
  if (Array.isArray(body)) return false
  // an empty OBJECT is a refusal: a site that answers 401 with nothing in it
  // has refused the token, and both sites refusing is a dead token (pinned by
  // "a forgotten site is dropped from memory when the other site refuses
  // too"). A proxy answering 401 with `{}` is indistinguishable from that; the
  // cost of reading it as a refusal is a re-login prompt, not the token (a
  // body that only names a path — {"message":"unauthorized","proxy":
  // "upstream"} — is the path's: its names count as its words, and a field
  // called "proxy" said "proxy" whatever its value)
  if (keys.length === 0) return true
  if (/proxy|gateway/i.test(keys.join(" "))) return false
  // ModelScope's login layer answers in Pascal case ({"Code":401,"Success":false,
  // "Message":"…"}), the OpenAPI layer in lower case, and some messages are
  // Chinese; all of them are read (a numeric or string code of 401 included)
  // once a body that names a path has been set aside: a proxy's 401 carries a
  // code of its own, and a code is not evidence about who answered
  const said = [...keys.flatMap((k) => (typeof body[k] === "string" ? [k, body[k]] : [k])), body.error_description, body.detail, body.Detail, body.title, body.Title]
    .filter((x) => typeof x === "string")
    .join(" ")
  if (pathWords.test(said) || PATH_MARK.test(said)) return false
  const code = body.code ?? body.Code
  if (String(code ?? "") === "401") return true
  return said !== "" && signInWords.test(said)
}
// A cancel is marked so a layer above can tell it from a failure that merely
// happened while the signal was already aborted: relabelling a real error as
// "cancelled" hides what the site or the read actually said, and letting a
// cancel fall into a failure path hides that the poll was cancelled at all.
const cancelError = () => Object.assign(new Error("用量查询已取消"), { cancelled: true })
// abortedBy is the host's abort flag read without trusting it: the signal is
// the host's object and a getter that throws is a poll that was not cancelled
// (the usage hook's own guard says the same; these reads sit inside entry
// points the hook's first try does not wrap).
const abortedBy = (signal) => {
  try {
    return signal?.aborted === true
  } catch {
    return false
  }
}
async function siteRead(token, path, deadline = Infinity, { signal = null, remember = true, validate = null } = {}) {
  const known = sites.get(token)
  const order = known ? [known, ...SITES.filter((p) => p !== known)] : SITES
  // A parsed 4xx/429/5xx that is not an answer is still the site *saying
  // something*, and it beats a transport error from the other site ("risk
  // control" is more useful than "check your proxy"). It is kept as `answer`
  // while the loop goes on: the site that gave it may not be the one holding
  // this token (a stale `site`, a re-keyed sign-in, a middlebox's 404).
  // The priority when no site answers, in one place: a ModelScope-shaped 403
  // (`riskAnswer`) first — it is the one failure that says the site knows the
  // token; then this 4xx (`answer`); then `said`; then the transport error;
  // and expiry is only said when every site refused the token with a 401. A
  // stale remembered site's refusal is not proof (see the 401 branch).
  let answer
  let riskAnswer
  // `said` is a parsed reply that is not an answer (429, 5xx, a 200 that says
  // it failed); `down` is a transport error. They are kept apart so the
  // promise above holds in both directions: whatever the site said beats the
  // link failing, whichever order the two arrive in. `first` is then always a
  // parsed reply (or nothing), and the dead link is the last thing reported.
  let said
  let down
  // refusals met so far: a401 or a200 whose envelope says401 is the
  // sign-in refused only when every site said it (every token answers it
  // on the site it does not belong to)
  let refused = 0
  // the first non-refusal word the walk heard: kept apart so a lone refusal
  // beside it cannot be upgraded to an expiry (the card still has something
  // honest to say: the other site's service error or link failure)
  let other
  // a site that answered 200 success with a payload the caller cannot use
  // (a renamed field, a success envelope with no data) is not this token's
  // site: the walk goes on to the other one, and this answer is kept only as
  // the last resort -- it beats the link being down, because the site did
  // answer.
  let invalid
  for (const profile of order) {
    // A cancelled poll's answer is thrown away, so neither site is worth
    // asking: the first read's own cancel is the answer, and probing the
    // other site after it would send a request for nothing.
    if (abortedBy(signal)) throw cancelError()
    let got
    try {
      got = await json(profile.site, token, path, deadline, { signal })
    } catch (e) {
      // a cancel this hook's own signal took is the caller's answer, not a
      // reason to move on: kept as `down`, it was overruled by an earlier
      // site's failure at the end of the walk, and a cancelled poll answered
      // with that failure instead of saying it was cancelled
      if (e?.cancelled === true) throw e
      // A timeout is the link, not the site, and the remembered site may be
      // the stale half of a re-keyed sign-in — the same state the 401 branch
      // exists for. The second read is bounded by the hook's own deadline, so
      // a dead network costs at most the budget it would have spent anyway;
      // giving up here left an account on a wrong or unreachable site all day.
      // a parsed answer from the other site outranks this (see below): the
      // link being down says nothing about the account
      // a rejection that is not an Error (a bare string from a proxy, an
      // object from a host) still has the words that say why: dropping it to
      // an empty message replaced the reason with the generic "check-in
      // failed". A string is wrapped as an Error carrying its text; anything
      // else keeps the empty-message fallback (whyOf reads it safely, and a
      // Proxy or a throwing getter must not throw out of this catch).
      down ??= { error: e instanceof Error ? e : new Error(typeof e === "string" ? e : "") }
      continue
    }
    if (got.res.status === 401 && got.parsed && awaitsSignIn(got.body)) {
      // A 401 where the token was accepted before: the sign-in may have been
      // re-keyed with a token of the other site, or the remembered site may be
      // stale (a kept `site` value, a proxy's 200 cached as an answer). A 401
      // that is not ModelScope's own answer is a middlebox's challenge, not
      // the token being refused — it falls through like any other non-answer.
      // Measured: a proxy that answered 401 with its own JSON had the card
      // tell the user the sign-in expired, and a re-login would not have
      // changed the answer.
      // A 401 is not evidence the token is dead by itself: every token answers
      // 401 on the site it does not belong to, so a stale `site` value or a
      // re-keyed sign-in looks exactly like a revoked token. The walk's own
      // end says it (no site answered); this branch only forgets the site and
      // lets the other one answer.
      //
      // A sibling read of the same token may have finished in between: this
      // one captured its order before the other site was known, and its 401
      // arrives after the sibling confirmed a site. Deleting then drops that
      // confirmation — the token reads as unknown for a probe it already paid
      // for, and an expiry decision can land on a live sign-in. The site is
      // forgotten only while it is still the one in memory.
      if (profile === known && sites.get(token) === profile) sites.delete(token)
      refused += 1
      continue
    }
    if (got.parsed && got.res.status === 200) {
      if (okOf(got.body)) {
        // The caller's validator is the payload's shape, read here so a site
        // that answers success with something unusable (a proxy's {success:
        // true}, a renamed data field) does not become this token's site:
        // the walk goes on to the other one instead.
        if (validate) {
          let bad = null
          try {
            validate({ profile, ...got })
          } catch (e) {
            bad = e instanceof Error ? e : new Error(typeof e === "string" ? e : "")
          }
          if (bad) {
            invalid ??= { error: bad }
            other ??= { answer: { profile, ...got } }
            continue
          }
        }
        // A caller that still has to read the payload passes remember:false
        // and caches the site only after its own shape check: a 200 that says
        // success but carries no data was cached as this token's site, and
        // every later ask started there and failed, never trying the other.
        if (remember) rememberSite(token, profile)
        return { profile, ...got }
      }
      // a200 that says401 is the same refusal gate reads below, and it
      // counts with the status ones: one site saying it is not the sign-in
      const refusedBody = String(got.body?.Code ?? got.body?.code ?? "") === "401" && awaitsSignIn(got.body)
      if (refusedBody) refused += 1
      if (!said) said = { answer: { profile, ...got }, refused: refusedBody }
      if (!refusedBody) other ??= { answer: { profile, ...got } }
      continue
    }
    // A 4xx is the site answering — but a 404/405/451 from a middlebox, or a
    // 400/403 from the site that does not hold this token, is no better
    // evidence than a 5xx. Keep it as the best answer and let the other site
    // answer too; a genuine risk-control 403 on the right site still ends up
    // as the report when the other site has nothing better to say.
    if (got.parsed && got.res.status >= 400 && got.res.status < 500 && got.res.status !== 429) {
      // A 403 in ModelScope's own shape is the one failure that says this site
      // knows the token and refused it by policy (gate's risk control). It is
      // kept apart so it outranks every other failure below however the sites
      // were ordered: a token remembered on one site probes that one first, and
      // first-wins made the card's message depend on that history (a plain 404
      // from the remembered site hid the other site's risk control).
      if (got.res.status === 403 && riskShaped(got.body)) riskAnswer ??= { profile, ...got }
      else answer ??= { profile, ...got }
      continue
    }
    said ??= { answer: { profile, ...got } }
    other ??= { answer: { profile, ...got } }
  }
  // a refusal beside a site that never answered is not proof: measured,
  // CN embedded401 with INT unreachable was called an expiry, though the
  // walk only got one refusal and the other site said nothing
  if (said?.refused && refused < order.length) said = other
  // every site refused the token, whatever shape each refusal arrived in (an
  // HTTP 401 or a 200 whose envelope carries Code 401): naming the site that
  // answered first would tell the user the token works on the other one,
  // which is exactly what both answers deny
  if (refused >= order.length) throw deadToken("任一站点", token)
  if (riskAnswer) return riskAnswer
  if (answer) return answer
  if (said) return said.answer
  if (invalid) throw invalid.error
  if (down) throw down.error
  throw deadToken("任一站点", token)
}

async function json(site, token, path, deadline = Infinity, { signal = null } = {}) {
  // the host's signal is the host's: reading `aborted` or attaching a listener
  // can throw, and both happen after the timer below is set — outside the try,
  // a throw left the timer running (the process stayed alive for its 8 seconds
  // after the hook answered). Read and attached inside the guard, before the
  // timer exists.
  let abortedNow = false
  const attach = (fn) => {
    try {
      signal?.addEventListener?.("abort", fn, { once: true })
      return true
    } catch {
      return false
    }
  }
  try {
    abortedNow = signal?.aborted === true
  } catch {
    abortedNow = false
  }
  if (abortedNow) throw cancelError()
  const left = deadline - monoNow()
  if (left <= 0) throw new Error("预算已用完，本次请求未发出")
  const budget = Math.min(TIMEOUT_MS, left)
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(new Error("timeout")), budget)
  // A cancelled poll takes the request with it: the wait is for an answer
  // nobody will read, and left alone it runs to the read's own deadline with
  // the socket still open. The host's signal aborts this request instead, and
  // the abort reason is not "timeout" — a cancel reported as a timeout would
  // send siteRead on to the other site for a second wasted request. A signal
  // that cannot be listened to is a signal that cannot cancel: the read runs
  // on the timer, which is its own deadline.
  const onCancel = () => ctl.abort(cancelError())
  const listening = attach(onCancel)
  // the host can abort between the check above and the listener: the event
  // fired before it was attached, and nothing else would ever ask again — the
  // request went out and ended as a timeout, a second wasted request for the
  // other site's probe on top. The flag is read once more now that the
  // listener is in place; a request cancelled here does not go out at all.
  if (listening) {
    let cancelledLate = false
    try {
      cancelledLate = signal?.aborted === true
    } catch {
      cancelledLate = false
    }
    if (cancelledLate) {
      clearTimeout(timer)
      try {
        signal?.removeEventListener?.("abort", onCancel)
      } catch {}
      throw cancelError()
    }
  }
  // the abort race below listens on ctl.signal, and a listener of the host's
  // that fires synchronously *while being attached* aborts ctl before that
  // race exists: the abort event it would have heard has already gone by, and
  // a fetch that does not read its signal left the read pending to no timer
  // at all (measured: usage still pending past 18 s). ctl's only other writer
  // is the timer, which cannot fire before this line, so an aborted ctl here
  // is that listener's own cancel and the request does not go out.
  if (ctl.signal.aborted) {
    clearTimeout(timer)
    if (listening) {
      try {
        signal?.removeEventListener?.("abort", onCancel)
      } catch {}
    }
    throw ctl.signal.reason ?? cancelError()
  }
  // The cap holds even for a fetch that does not listen to its signal: magpie
  // puts its own fetch in when a proxy is set, and its CONNECT dial runs on a
  // timer of its own (host.js's proxyRefuses). Raced against the abort, the
  // hook answers at the budget whatever the fetch underneath is still doing.
  const aborted = new Promise((_, reject) => {
    ctl.signal.addEventListener("abort", () => reject(ctl.signal.reason), { once: true })
  })
  aborted.catch(() => {})
  let res
  let pending
  try {
    // kept so a request the timer abandoned can still be closed: a host fetch
    // that ignores its signal answers later into a body nobody holds
    pending = fetch(site + path, {
      // every redirect is refused, the site's own included: one that left
      // the origin would carry the session cookie off-site (the runtimes
      // happen not to forward it), and ModelScope's endpoints answer in place
      redirect: "error",
      headers: {
        Cookie: "m_session_id=" + token,
        "User-Agent": UA,
        Referer: site + "/",
        Accept: "application/json",
      },
      signal: ctl.signal,
    })
    res = await Promise.race([aborted, pending])
    // `redirect: "error"` is the built-in fetch's promise; a host that injects
    // its own may follow one. An answer whose origin is not this site is not
    // this site's answer, whatever the body says.
    const answered = originOf(res?.url)
    if (answered && answered !== originOf(site)) throw new Error("请求失败：遇到了重定向")
    // The read is inside the same try on purpose: the request answering is not
    // the same as its body arriving, and the timer above covers both.
    const text = await Promise.race([aborted, readBounded(res, ctl.signal)])
    let body = null
    try {
      body = text ? JSON.parse(text) : {}
    } catch {}
    // an empty body is not an answer at all: a bare 401 from a proxy is the
    // path, not the site saying the token is refused, and reading it as "{}"
    // (parsed, an object) signed the account out over a middlebox's refusal
    return { res, body, parsed: body !== null && (text !== "" || res.status === 200) }
  } catch (e) {
    // An answer we stopped reading is still live: a declared length over the
    // cap is refused before a byte is read, and the socket keeps streaming
    // into a body nobody consumes once the timer is cleared — the plugin has
    // no hold on the transport at all. Cancel the unconsumed body and abort
    // the request, so it ends with this call.
    // The abort does NOT carry e: saidFailure reads "e is the abort reason" as
    // a timeout, and aborting with "响应过大" would relabel the refusal.
    if (res) {
      // The cancel is asked for and not waited on: a Web ReadableStream's
      // cancel() may return a promise that never settles, and awaiting it held
      // the hook past its budget while the host's own request stayed pending.
      // Its rejection is observed (an unobserved one is a process-level
      // failure in Node); its completion is not needed for anything here.
      try {
        Promise.resolve(res.body?.cancel?.()).catch(() => {})
      } catch {}
      try {
        ctl.abort(new Error("read abandoned"))
      } catch {}
    } else if (pending) {
      // the timer ended the wait before the request did: a fetch that ignores
      // its signal still answers later, and the body nobody holds would keep
      // the host's socket and buffer alive. Cancel it when it arrives; a
      // rejection on the way is observed and dropped, nothing waits on it.
      Promise.resolve(pending)
        .then((late) => {
          try {
            Promise.resolve(late?.body?.cancel?.()).catch(() => {})
          } catch {}
        })
        .catch(() => {})
    }
    throw e?.cancelled === true ? e : saidFailure(e, ctl, budget)
  } finally {
    // the answer is here: the timer has nothing left to guard, and one left
    // pending would hold the host's event loop open after the work is done
    clearTimeout(timer)
    // the host's signal outlives this read; a listener kept on it would fire
    // into every later request the hook makes (only one attached here, and a
    // signal whose listener could not be attached has none to remove)
    if (listening) {
      try {
        signal?.removeEventListener?.("abort", onCancel)
      } catch {}
    }
  }
}

// MAX_BODY is how much of a response is read. ModelScope's answers are a few
// kilobytes; a proxy's error page or a hostile endpoint must not be able to
// take the plugin host's memory with it (magpie itself caps its own upstream
// reads at 1MiB).
const MAX_BODY = 256 * 1024

// readBounded reads a response's text, refusing one that is too large.
async function readBounded(res, signal = null) {
  const declared = Number(res.headers?.get?.("content-length") ?? NaN)
  if (Number.isFinite(declared) && declared > MAX_BODY) throw new Error(`响应过大（${declared} 字节）`)
  if (!res.body || typeof res.body.getReader !== "function") {
    // a response object without a readable body is not one this reader can
    // read (a host that injects its own fetch): `res.body.getReader` or
    // `res.text` throwing said "not a function" in English, past every reader
    // that classifies a failure
    if (typeof res.text !== "function") throw new Error("响应无法读取")
    // byteLength, not length: the streaming branch below counts bytes, and
    // text.length counts UTF-16 units — 256 KiB of Chinese would pass here as
    // 85K "characters" and let a third of a megabyte past the cap.
    const text = await res.text()
    if (new TextEncoder().encode(text).byteLength > MAX_BODY) throw new Error("响应过大")
    return text
  }
  const reader = res.body.getReader()
  // A body read that the hook abandons (the request's budget ran out while
  // the body was still arriving) must close the transport with it. Cancelling
  // the *stream* from the outside does not work once a reader holds it -- a
  // locked ReadableStream rejects cancel() and the read stays pending -- so
  // the abort cancels through the reader this function owns. Its rejection is
  // observed and dropped, and the read below ends with it.
  const abandon = () => {
    try {
      Promise.resolve(reader.cancel()).catch(() => {})
    } catch {}
  }
  let off = () => {}
  if (signal) {
    try {
      signal.addEventListener("abort", abandon, { once: true })
      off = () => {
        try {
          signal.removeEventListener("abort", abandon)
        } catch {}
      }
    } catch {}
    try {
      if (signal.aborted === true) abandon()
    } catch {
      // a signal whose flag throws is not an abort this read can act on
    }
  }
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY) {
        // The read is abandoned either way, so a cancel that fails has nothing
        // to add: its own error ("terminated", a runtime's sentence about
        // sockets) would replace the one sentence the user can act on. Not
        // awaited at all, that rejection is unobserved, and an unobserved
        // rejection is a process-level failure in Node — so it is observed and
        // dropped, and the wait is not taken: a cancel may never settle.
        try {
          Promise.resolve(reader.cancel()).catch(() => {})
        } catch {}
        throw new Error("响应过大")
      }
      chunks.push(value)
    }
  } finally {
    off()
    reader.releaseLock?.()
  }
  const merged = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    merged.set(chunk, at)
    at += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

// okOf reads either envelope ModelScope uses: {success} or {Code: 200}. A
// body with neither is not an answer we understand — a proxy's error page, a
// captive portal, an empty reply — and must not pass for a success.
const okOf = (body) => {
  if (typeof body?.success === "boolean") return body.success
  if (typeof body?.Success === "boolean") return body.Success
  const code = body?.Code ?? body?.code
  return code !== undefined && String(code) === "200"
}

// text makes a string from the server safe to put in a message. What the
// server says (an error's message, a grant's title) ends up in the account
// card, in magpie's log and on the terminal, and a remote answer is not
// trusted with control characters: a newline forges a log line, an escape
// sequence drives the terminal, and a bidi override can turn a name inside
// out. Visible characters are kept, up to a length that fits a card.
//
// The classes, not a hand-listed range: \p{Cc} is C0/C1, \p{Cf} covers the
// bidi controls, the zero-width joiners, the word joiner and the tag
// characters (U+E0000-E007F) that can carry hidden data — the earlier list
// left U+200B-U+200D, U+2060-U+2064 and U+061C through, so two accounts could
// be made to look like the same name. Truncation counts code points, so it
// cannot cut a surrogate pair in half.
const text = (value, max = 120) => {
  const cleaned = String(value ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .trim()
  // A UTF-16 unit is one code point or half of a surrogate pair, never the
  // reverse, so a string no longer than max in units is no longer than max
  // in code points either: the array and the join are only needed to cut.
  if (cleaned.length <= max) return cleaned
  const points = Array.from(cleaned)
  return points.length > max ? points.slice(0, max).join("") : cleaned
}


// saidOf is a server's own words for a failure, masked and sanitized. The
// token is split out before the length cut: a server (or a proxy in front of
// it) that echoes the session back would otherwise put it on the card whole,
// and a cut token is no longer one to split() on.
const saidOf = (body, token, max = 120) => cardText(body?.message ?? body?.Message ?? body?.msg ?? body?.code ?? "", token, max)

const dataOf = (body) => body?.data ?? body?.Data ?? {}

// dataObjectOf is the strict read of the same field: a body with no data at
// all, or a data that is not an object (a list of rows, a string, a number)
// is one we did not understand, not one with nothing in it. typeof null is
// "object", so the null check is the one the type test alone cannot make.
// Both readers of the field carry their own words for the failure; the test
// itself lives here once so the two cannot drift.
const dataObjectOf = (body, message) => {
  const data = body?.data ?? body?.Data
  if (data === undefined || data === null || typeof data !== "object" || Array.isArray(data)) throw new Error(message)
  return data
}

// recordsOf is the ledger's entries. `records` missing under a data object is
// an empty ledger (the keys are optional in ModelScope's answers), but a body
// with no data at all, a data that is a list rather than an object (the rows
// themselves, unlabelled), or a records that is there and is not a list, is a
// body we do not understand — a proxy's rewrite, a changed API — and must
// fail: read as empty it would report "claimed 0 today", and the check-in
// would answer `inactive`, which ends the day.
const recordsOf = (body) => {
  const data = dataObjectOf(body, "账单格式不认识：没有 data")
  // a ledger that renamed the key to `Records` for the login layer's own
  // spelling is read the same way, and the lower-case key wins when both are
  // there — unless it is null, which `??` reads as absent the way dataOf and
  // dataObjectOf do, so `records: null` beside a `Records` list reads the
  // list. The envelope is read in both cases too (okOf, dataObjectOf) — the
  // login API really answers in Pascal case — and a record list this plugin
  // did not look at read as an empty ledger, which is the answer that settles
  // the day (`inactive`). A body that changed the rows as well still fails
  // below: the shape check runs on whichever list was found.
  const records = data.records ?? data.Records
  if (records === undefined || records === null) {
    // `records` missing is an empty ledger, but a ledger that was renamed is
    // not: ModelScope's rows name their kind and the day they were written,
    // and a data object carrying a list of such objects under another key is
    // a body this plugin did not understand. Read as empty, it answered
    // "claimed 0 today" and the check-in settled the day as `inactive` — the
    // one answer that ends the day. Only a list of row-like objects counts:
    // balance answers carry other arrays (or none), and a data object with no
    // ledger at all is still the empty ledger the keys being optional allows.
    const rowLike = (r) =>
      r !== null &&
      typeof r === "object" &&
      !Array.isArray(r) &&
      (typeof r.gmt_created === "string" || typeof r.type === "string")
    const rowList = (v) => Array.isArray(v) && v.some(rowLike)
    // One level down as well: a ledger wrapped in another object
    // ("data.ledger.rows", "data.page.records") is the same foreign body as
    // one renamed at the top. The nested arm asks for the day field alone:
    // other arrays under other names carry a `type` of their own (a balance's
    // daily rules, a promotion list), and one of those must not turn a
    // readable page into a refusal.
    const rowDay = (r) => r !== null && typeof r === "object" && !Array.isArray(r) && typeof r.gmt_created === "string"
    // Bounded deeper than one level: a ledger wrapped twice
    // ("data.result.page.records") read as an empty one just the same, and
    // the empty answer is the one that settles the day. The test is the
    // strict one at every depth (the day field alone — a balance's own lists
    // carry a `type`), and the walk is bounded so a deep page is not scanned
    // to its leaves. Past the bound the answer is "not understood", not
    // "empty": the body is refused like a renamed one, because an empty
    // ledger is the answer that settles the day and this walk cannot vouch
    // for it.
    const rowDayDeep = (v, depth) => {
      if (depth > 3) return true
      if (Array.isArray(v)) return v.some(rowDay)
      if (v !== null && typeof v === "object") return Object.values(v).some((w) => rowDayDeep(w, depth + 1))
      return false
    }
    const renamed = Object.values(data).some((v) => rowList(v) || rowDayDeep(v, 0))
    if (renamed) throw new Error("账单格式不认识：没有 records")
    return []
  }
  if (!Array.isArray(records)) throw new Error("账单格式不认识：records 不是列表")
  // A member that is not an object is not a row, and a null among real rows is
  // skipped by every sum and every day test (the card walks `r?.field`). What
  // must not pass is a list with NO row in it: read as an empty ledger, a page
  // of [17, null, {}] settled the day with `inactive` beside a total of 3. An
  // empty list is still the empty ledger — the keys are optional in
  // ModelScope's answers — but a list of things that are not rows is a body
  // this plugin does not understand.
  // A row of this ledger names its kind and the day it was written, and every
  // read here keys on exactly those two: requires both, not either. Accepting
  // any one of four names let a body renamed down to `rule_key` alone pass the
  // shape check, and every day lookup then answered "no row" — the check-in
  // settled the day as `inactive` beside a ledger it could not read, which is
  // the answer that ends the day. A row without both is a body we do not
  // understand and must be retried, not read as an empty day.
  const isRow = (r) =>
    r !== null &&
    typeof r === "object" &&
    !Array.isArray(r) &&
    typeof r.gmt_created === "string" &&
    typeof r.type === "string"
  if (records.length > 0 && !records.some(isRow)) {
    throw new Error("账单格式不认识：records 里没有可读的行")
  }
  return records
}

function todayCN(now = Date.now()) {
  return new Date(now + 8 * 3600e3).toISOString().slice(0, 10)
}

// onDay says whether a ledger row was recorded on the Beijing day `day`.
// ModelScope answers "2026-10-26" today, but the same API answers other
// fields of the same row in "2026-10-26 09:13:40", and a change to the
// column's format would turn every row into "not today": the ledger would
// read as empty, the check-in would answer `inactive`, and `inactive` settles
// the day with "the account may not be in the campaign". Comparing the date
// part is right for both spellings and wrong for neither.
const onDay = (stamp, day) => stampDay(stamp) === day

// cnTime turns ModelScope's "2026-10-22 15:35:35" (Beijing time, no zone) into
// RFC 3339. Handed to new Date() as is, it would be read in the host's own
// zone, which is 8 hours off on a machine set anywhere else.
function cnTime(value) {
  // The whole string, with nothing after the seconds but a fraction: a
  // server that writes milliseconds ("…09:13:40.123") names the same second,
  // and refusing it dropped the countdown while stampDay still counted the
  // day. ModelScope writes
  // "2026-10-26 09:13:40" with no zone, and the shift below is right for
  // exactly that. A reply that grew a zone ("…T00:00:24Z", "…+00:00") would
  // match the first 19 characters and then have its zone ignored, moving the
  // card's countdown a full 8 hours; failing to a "" is the honest answer.
  // a stamp is a string: String() on an array (["2026-10-26 09:13:40"])
  // spelled the whole stamp and read an expiry the row never carried
  if (typeof value !== "string") return ""
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?\s*$/.exec(value)
  if (!m) return ""
  const [, y, mo, d, h, mi, s] = m
  // Date.UTC normalizes rather than rejects: month 13 becomes January of the
  // next year, Feb 30 becomes March, "99:99:99" rolls over days. The card
  // would then count down to a moment that looks perfectly reasonable and is
  // not when the grant expires. Ranges first, then the day is checked by
  // asking the date that came out: a real calendar day is the one that comes
  // back. (+8h undoes the Beijing shift below, so the check is on the date
  // the server wrote, not the UTC one it maps to.)
  // a year below 1000 is not a stamp ModelScope writes, and Date.UTC reads
  // 0-99 as 19xx (a two-digit year), so the card could count down to a
  // moment the server never said; 100-999 read literally, and are no date
  // ModelScope writes either
  if (+y < 1000 || +mo < 1 || +mo > 12 || +d < 1 || +d > 31 || +h > 23 || +mi > 59 || +s > 59) return ""
  const at = Date.UTC(+y, +mo - 1, +d, +h - 8, +mi, +s)
  const back = new Date(at + 8 * 3600e3)
  if (back.getUTCMonth() !== +mo - 1 || back.getUTCDate() !== +d) return ""
  return Number.isFinite(at) ? new Date(at).toISOString() : ""
}

// ── Check-in window ───────────────────────────────────────────────────────
// magpie asks once at the Beijing-day rollover and retries a failure every 30
// minutes; the plugin has no timer of its own. So before today's target
// moment for this account arrives, the only answer is failed — that is the
// one outcome the host retries; every other outcome ends the day there and
// then. That overnight ask-and-answer sends no request; the claim itself is
// left to the ask during working hours.
const WINDOW_DEFAULT = ["08:30", "10:00"]

// LAST is the latest minute the window's end is capped at. The host asks
// again 30 minutes after a failure, and a new Beijing day starts afresh with
// a new target, so what a target needs is an ask *after* it landing on the
// same day. The host does not ask at the target's minute: its look runs every
// 30 minutes on a phase of its own, so the first ask past a target can come up
// to half an hour late, and the retry after a failure half an hour after that.
// Capping the end at 23:00 keeps both inside the day for any target before it;
// a later cap could leave a target with one ask, or none.
const LAST = 23 * 60
const DEFAULT_START = 8 * 60 + 30
const DEFAULT_END = 10 * 60

const CONFIG_ENV = "MAGPIE_MSMOLI_CONFIG"

// configPath is where the user's overrides live: beside magpie's own files,
// which is ~/.config/magpie for an installed magpie and the data folder for a
// portable one. The host hands that folder over as input.directory; guessing
// ~/.config/magpie here would silently ignore the file on a portable magpie.
function configPath(dir) {
  // The env override has to be absolute for the same reason XDG_CONFIG_HOME
  // does: a relative one is resolved against whatever folder magpie was
  // started in, so the user's file silently does nothing (or, worse, a
  // different file of the same name is read).
  const envPath = process.env[CONFIG_ENV]
  if (envPath && isAbsolute(envPath)) return envPath
  // A set-but-relative XDG_CONFIG_HOME is ignored by magpie itself (appdir's
  // rooted() in env.go), so joining it would read a file magpie never keeps:
  // "./magpie/msmoli.json", resolved against whatever folder magpie happened
  // to be started in. The user's real window then silently does nothing,
  // because the plugin read a different file. Only an absolute one counts.
  const xdg = process.env.XDG_CONFIG_HOME
  const rooted = Boolean(xdg) && isAbsolute(xdg)
  // A HOME that is set but empty (a stripped env, some service managers) made
  // homedir() answer "" and the join a RELATIVE path -- ".config/magpie/
  // msmoli.json" resolved against whatever folder magpie was started in,
  // which is not the user's config. Answer with no path; the reader treats it
  // as no file, the same way the CLI's rooted() refuses a relative home.
  // win32's uv_os_homedir goes further and THROWS (ENOENT) when the home
  // variables are empty; a home lookup that cannot answer is no home either.
  let home = ""
  try {
    home = homedir()
  } catch {}
  const base = dir || (rooted ? join(xdg, "magpie") : home && isAbsolute(home) ? join(home, ".config", "magpie") : "")
  return base ? join(base, "msmoli.json") : ""
}

// stateText is the synchronous read behind the user's own files (msmoli.json,
// providers.json). Only a regular file is read: readFileSync on a FIFO waits
// for a writer that may never come, and these reads sit inside the host's
// hook — a named pipe where the config file should be hung the whole check-in
// with the 25-second budget never firing (measured: a FIFO answered both a
// 3 s and a 28 s probe with a timeout and no object). Anything that is not a
// regular file is reported as EISDIR — there, and never going to be JSON —
// which the callers already treat as "unreadable state, do not guess".
const STATE_MAX = 4 * 1024 * 1024
// stateBufferText decodes a state file the way the tools that write one do.
// The UTF-8 BOM was handled; Notepad and Windows PowerShell 5.1's Out-File
// write UTF-16LE with its own BOM by default, and that file decoded as
// replacement characters, failed to parse, and was silently replaced by the
// default window on every ask.
const stateBufferText = (buf) => {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le")
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2))
    if (swapped.length % 2 === 0) swapped.swap16()
    return swapped.toString("utf16le")
  }
  return buf.toString("utf8")
}
const stateText = (path) => {
  // opened first and asked what it is through the descriptor it is read from,
  // the way bin/sync.mjs's config reader does: a stat in front of the read
  // left a window where a regular file was swapped for a named pipe and the
  // read then waited for a writer that may never come — inside the host's
  // hook, where the 25-second budget cannot fire. O_NONBLOCK makes a
  // swapped-in pipe answer at once (refused just below), and nothing can be
  // exchanged between the check and the read. The size ceiling matches the
  // CLI reader's: a state file is a few kilobytes, and this read happens in
  // the host's own process.
  let fd
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
    const st = fstatSync(fd)
    if (!st.isFile()) throw Object.assign(new Error(`${path} is not a regular file`), { code: "EISDIR" })
    if (st.size > STATE_MAX) throw Object.assign(new Error(`${path} is larger than any magpie state file`), { code: "EFBIG" })
    // The ceiling is read, not only stat'd: fstat is a snapshot, and a writer
    // growing the file between it and the read made the whole file land in the
    // host's process whatever the stat said. One byte past the ceiling is
    // enough to tell the file is over it.
    const chunks = []
    const chunk = Buffer.alloc(64 * 1024)
    let size = 0
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null)
      if (n === 0) break
      size += n
      if (size > STATE_MAX) throw Object.assign(new Error(`${path} is larger than any magpie state file`), { code: "EFBIG" })
      chunks.push(Buffer.from(chunk.subarray(0, n)))
    }
    return stateBufferText(Buffer.concat(chunks))
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

// configOf reads the user's overrides, hot each call so a change reaches the
// next ask without restarting magpie. Anything unreadable or not an object
// is nothing — and the BOM is stripped first, the way aliasOf does it: a file
// written by Notepad or PowerShell's Out-File starts with one, JSON.parse
// rejects it, and the user's `checkinWindow: false` would be read as "no
// setting at all" and replaced by the default window, with nothing said.
function configOf(dir) {
  try {
    const raw = JSON.parse(stateText(configPath(dir)).replace(/^\uFEFF/, ""))
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  } catch (e) {
    // "no file" and "a file with nothing readable in it" are both no
    // overrides, and so is a hand-edit that is still half-written: the default
    // is what a person fixing one expects to see. Everything else — a file
    // that is there and cannot be read — is a different answer: the user
    // wrote `checkinWindow: false` and meant it, and replacing it with the
    // default window moved the claim to a time they never named, with
    // nothing said, on every ask, for as long as the problem stayed.
    // `undefined` says "not known", and the caller keeps the window off
    // rather than inventing one. A directory in the file's place, a link
    // that points at itself, a socket whose open() errno is
    // platform-specific, a file past the reader's ceiling: each is there and
    // never going to be JSON, and so is every errno this reader has not met
    // yet. That is why this is a whitelist of the two "no file" codes and a
    // parse failure — a denylist of known-bad codes let a socket through as
    // "no overrides" and the default window came back (measured 2026-12-10).
    if (e instanceof SyntaxError) return {}
    const code = e && typeof e === "object" ? e.code : undefined
    // ENOENT is also what a symlink whose target is gone answers when it is
    // opened (a volume not mounted, the file moved): the entry is there and
    // unreadable, which is the answer a directory or a self-loop already
    // gets, not "no file". lstat sees the link itself; only a path that is
    // absent for real is the fresh install this returns no overrides for.
    // (The CLI's readJson has told the two apart since round 25; this reader
    // was left opening first and could not.)
    if (code === "ENOENT") {
      try {
        lstatSync(configPath(dir))
        return undefined
      } catch {
        return {}
      }
    }
    return code === "ENOTDIR" ? {} : undefined
  }
}

// minuteOf reads "HH:MM" as minutes after midnight, null for anything else.
// The colon may be full width: U+FF1A is what a Chinese IME produces for that
// key, so "13：00" is the shape a user in that layout actually types. Read as
// a bad value it fell back to the default window with no sign, and the claim
// then went out at a time the user never named.
function minuteOf(text) {
  // the value comes from a file a person can edit: an object with no usable
  // toString ("{\"toString\": null}") made String() throw out of the hook
  // before its network try — checkin rejected instead of answering. A value
  // that cannot be read as text is a bad clock time like any other.
  let s
  try {
    s = String(text ?? "").trim()
  } catch {
    return null
  }
  const m = /^(\d{1,2})\s*[:：]\s*(\d{2})$/.exec(s)
  if (!m) return null
  const h = +m[1]
  const mi = +m[2]
  // 24:00 is midnight at the day's end: a window that ends there
  // ("22:00-24:00") is a person naming the whole evening, and reading it as a
  // bad clock time fell back to the morning default. windowOf's cap still
  // holds it to 23:00, which is what the documented cap says.
  if (h === 24 && mi === 0) return 24 * 60
  return h < 24 && mi < 60 ? h * 60 + mi : null
}

// windowOf is the check-in window as [start, end] minutes after Beijing
// midnight, or null when it is off. Both `["08:30", "10:00"]` and
// `"08:30-10:00"` are read, and a single bound (`["09:00"]`, `"09:00"`) names
// the minute itself; an unworkable value (bad clock time, an end before the
// start) is not honoured, the documented default applying instead of a window
// that would never come due. A window of one minute is claimable: the host's
// ask lands on or after the minute.
//
// Kept out of the module's exports on purpose. magpie's plugin loader takes
// *every* function a module exports as a plugin entry (host.js's servers():
// with `default` a function, it iterates Object.values(mod)), calls it with
// the plugin input, and reads the hooks off what comes back. An exported
// helper is therefore run as a second plugin: today it answers an object with
// no hooks and nothing happens, but a throw there is caught by the loader's
// per-plugin try/catch and the whole package is listed as failed to load. It
// is reachable for tests through `testables` below, which is an object and so
// not a plugin entry.
// windowIn is the window as the config file names it. A file that is there
// and cannot be read is not "no window configured" and not the morning default
// either: it reads as no window — the claim goes out on the next ask — because
// inventing a time the user never wrote, with nothing said on every ask, is
// the worse of the two silent directions. docs/checkin.md carries the same row.
const windowIn = (dir) => {
  const cfg = configOf(dir)
  return cfg === undefined ? null : windowOf(cfg)
}
function windowOf(cfg) {
  const raw = cfg?.checkinWindow
  if (raw === false) return null
  // "～" (U+FF5E) is the full-width tilde a Chinese IME produces for the "~"
  // key; it is a different code point from the ASCII one and was falling
  // through to the default window instead of being read. U+301C (Japanese
  // IME's wave dash) and U+2212 (a minus sign rather than a hyphen, which
  // some editors substitute) are the same hazard, one code point further out.
  // A Chinese IME writes the whole window in full-width characters past a
  // switch: "１３：００－１５：００" (full-width digits and hyphen) or
  // "13:00‐15:00" (the hyphen a word processor substitutes) read as no clock
  // time and the window fell back to the default with nothing said — the claim
  // then went out at a time the user never named. NFKC folds the full-width
  // digits, the full-width hyphen-minus and the colon to their ASCII forms
  // before the split, the same remedy the full-width colon got one arm at a
  // time; the tilde/em-dash spellings below are left as they are (NFKC does
  // not touch them, and they are listed explicitly).
  const fold = (v) => (typeof v === "string" ? v.normalize("NFKC") : v)
  const folded = Array.isArray(raw) ? raw.map(fold) : fold(raw)
  // "off" written as a string is the same intent as false; read as anything
  // else it would silently fall back to the default window instead. The test
  // runs after the fold, the same way the times do: a full-width "ＯＦＦ" is
  // the same intent typed past a Chinese IME, and it used to fall through to
  // the default window at a time the user never named.
  const flat = Array.isArray(folded) && folded.length === 1 && typeof folded[0] === "string" ? folded[0] : folded
  if (typeof flat === "string" && /^(off|false|no)$/i.test(flat.trim())) return null
  // a one-element list holding the whole window (["13:00-15:00"]) is the
  // string spelling in a list; read as a pair it had one bound and no clock,
  // and fell back to the default
  const pair = Array.isArray(flat) ? flat : typeof flat === "string" ? flat.split(/[-–—−~～〜至到]/) : WINDOW_DEFAULT
  let start = minuteOf(pair[0])
  let end = minuteOf(pair[1])
  if (start === null) return { start: DEFAULT_START, end: DEFAULT_END }
  // One bound names the minute itself: ["09:00"], "09:00", "09:00-" — the
  // second value missing, not unreadable — is a user asking for 09:00. Read as
  // a bad pair it fell back to 08:30–10:00, and the claim could go out an hour
  // before the minute named. A bound that is there and cannot be read
  // (["09:00", "24:30"]) is still a bad pair: the user wrote a time the parser
  // does not honour, and guessing what they meant is worse than the default.
  const missing = pair[1] === undefined || pair[1] === null || (typeof pair[1] === "string" && !pair[1].trim())
  if (missing) {
    end = start
    // "24:00" alone names the day's end, and the cap's 23:00 is where a claim
    // still lands inside the day. Left to the inequality below it was a
    // "start past the cap" and fell back to 08:30-10:00, a time the user
    // never named. A single 23:30 keeps its old answer (past the cap, the
    // default), because there the user did name a minute inside the day and
    // the cap is not what moved it.
    if (end === 24 * 60) {
      end = LAST
      start = LAST
    }
  } else if (end === start && end > LAST) {
    // a pair naming the cap twice ("24:00"–"24:00") is the cap's doing, not
    // a hand-written equal pair: both bounds land on 23:00, one minute
    start = LAST
    end = LAST
  } else if (end === null || end <= start) return { start: DEFAULT_START, end: DEFAULT_END }
  if (end > LAST) {
    end = LAST
    // the cap is the one place equality is kept, not defaulted: a window the
    // user wrote for real (23:00–23:30) that the cap truncates onto its own
    // start claims at 23:00 — the same answer a single 23:00 gets — rather
    // than being replaced by the morning default at a time the user never
    // named. The pre-cap `>=` guard above still turns a hand-written equal
    // pair into the default; this one is the cap's doing, not the user's.
    if (start > end) return { start: DEFAULT_START, end: DEFAULT_END }
  }
  return { start, end }
}

// minuteCN reads the clock in Beijing, the day ModelScope grants in, whatever
// zone the host runs in.
function minuteCN(now = Date.now()) {
  const d = new Date(now + 8 * 3600e3)
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}

const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`

// plan is the account's check-in for `day`: the moment in the window it
// claims at (fixed per day and account, so the 30-minute re-asks agree) and
// whether that moment has passed. token only feeds the hash.
function plan(win, token, day, nowMs = Date.now()) {
  // A window with one bound (`["09:00"]`) is the minute itself, and its width
  // is zero: `hash % 0` is NaN, `minuteCN() >= NaN` is false forever, and the
  // account never claimed while the card read "NaN:NaN 后自动领取". The
  // minute is the only target such a window names; every wider window keeps
  // the hash that spreads its accounts out.
  const span = win.end - win.start
  const target = span > 0 ? win.start + (fnv(day + "|" + handleOf(token)) % span) : win.start
  // nowMs is the moment the caller read `day` at, when it has one: at the
  // midnight edge the card used to pair yesterday's day with the new minute
  // and print yesterday's target for today (the check-in's own paths re-read
  // the day; the card's hint did not).
  return { target, due: minuteCN(nowMs) >= target }
}

// names holds the display name read at check-in, by token. login/info is also
// the check-in trigger, so the usage poll (the menu bar asks every few
// minutes) must never reach it. The name is empty for a while after the host
// restarts and comes back with the next check-in; it is not worth keeping the
// token on disk for. The map is keyed by the token itself, not by its hash:
// two tokens colliding in 32 bits would otherwise share a name and the card
// would show one account under the other's name.
// NAMES_MAX bounds the map, not the accounts: at 8 a ninth signed-in account
// pushed the first one's name out, and its card went back to the key's tail.
// At 64 a 65th did the same to the first, and the "asked once a day" and
// name-shortcut promises failed silently for accounts past the bound; a
// token is capped at MAX_TOKEN, so 256 entries stay a few megabytes at the
// worst and a few kilobytes for real keys.
const names = new Map()
const NAMES_MAX = 256

function rememberName(token, name) {
  // An empty name is remembered too. "The server gave no usable name" is a
  // fact as much as a name is: before this, `names` never held it, so the
  // "claimed and the name is known" shortcut never took and every provisional
  // re-ask in a morning touched login/info again — the dozen extra sign-ins
  // the shortcut exists to prevent. A read that failed does not come here, so
  // a later ask still tries once more.
  names.delete(token)
  names.set(token, name)
  while (names.size > NAMES_MAX) names.delete(names.keys().next().value)
}

// named holds when this process last wrote a name back, by token, so a name is
// not written on every ask. It is a time, not a flag: signing out and in again
// with the same token gives a sign-in with no accountId, and a flag kept for
// the life of the process left that account showing "API key …" until magpie
// restarted. A name the sign-in already carries is never written; one it lacks
// is written again once NAME_AGAIN_MS has passed.
const named = new Map()
const NAME_AGAIN_MS = 60 * 60 * 1000

// labelOf is what magpie shows this account as now, which is the string an
// alias is kept under: the accountId already on the sign-in, else the key's
// last four.
function labelOf(auth, token) {
  if (typeof auth?.accountId === "string" && auth.accountId) return auth.accountId
  return token.length >= 12 ? "API key …" + token.slice(-4) : "API key"
}

// cardName is the name a card shows. `names` is only filled by a check-in's
// login/info read, so a usage poll that runs before the first check-in (or
// after the map dropped this token) used to show the key's tail even when the
// sign-in already carried the user's own accountId. The sign-in's field is
// the host's, and nameText judges it like any name.
const cardName = (token, auth) => {
  const cached = names.get(token)
  if (cached) return cached
  // the sign-in is the host's object and a getter on it can throw (keptSiteOf
  // documents the same hazard): a name is not worth the card it is printed on
  try {
    const id = auth?.accountId
    return typeof id === "string" ? id : ""
  } catch {
    return ""
  }
}

// aliasOf is the name the user gave this account in magpie's own
// providers.json — "" when they haven't, undefined when the file could not be
// understood. The distinction matters: an alias is kept under the account's
// label of the moment, so a write-back that renames the account would leave
// the user's name keyed to a label nothing carries any more — it would stop
// showing, with no sign of why. A file that is mid-write, unreadable, or not
// the shape we know must therefore count as "don't write", not as "no alias".
//
// `id` is the provider's own: both sites keep their accounts in the same
// providers.json, and an alias is only this plugin's when the row's id says so.
function aliasOf(id, dir, label) {
  // no directory is not "the user has no alias": it is having nowhere to look
  if (!dir || !label) return undefined
  const path = join(dir, "providers.json")
  let raw
  try {
    raw = JSON.parse(stateText(path).replace(/^\uFEFF/, ""))
  } catch (e) {
    // a file that is missing is a fresh install, where there is no user state
    // to clobber -- treat it as "no alias" and write. A file that is there but
    // cannot be read is state we must not write over blindly. A symlink whose
    // target is gone opens as ENOENT exactly like a missing file; lstat sees
    // the link, so the two get the answers they deserve instead of a fresh
    // install's write over a state file that is only unreachable.
    if (e?.code === "ENOENT") {
      try {
        lstatSync(path)
        return undefined
      } catch {
        return ""
      }
    }
    return undefined
  }
  // `null` and `[1,2,3]` parse but say nothing about this account, and a
  // lookup against them finds no alias. Reading that as "the user has none"
  // would write the nickname over state we never saw -- the same mistake as
  // for an unreadable file, so it gets the same answer.
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
  // The two containers this reader knows. A file with content but neither of
  // them is a shape this plugin does not understand (a renamed container, a
  // wrapper), and a known name holding the wrong type is a shape it cannot
  // read: both are "could not look", never "no alias" -- the alias may sit in
  // the container that is no longer where it used to be, and writing the
  // nickname over the entry would re-key the user's name to a label nothing
  // carries. An empty object stays writable: a fresh store has no containers
  // and nothing to lose.
  const hasProviders = Object.prototype.hasOwnProperty.call(raw, "providers")
  const hasLeft = Object.prototype.hasOwnProperty.call(raw, "pluginLeft")
  if (!hasProviders && !hasLeft && Object.keys(raw).length > 0) return undefined
  if (hasProviders && !Array.isArray(raw.providers)) return undefined
  if (hasLeft && !Array.isArray(raw.pluginLeft)) return undefined
  const key = label.trim().toLowerCase()
  const lists = [raw?.providers]
  // pluginLeft is magpie's own: [{package, provider: {…one Provider…}}]
  // (plugin_left.go's LeftRecord). Each record carries a single provider, so
  // it is wrapped back into a list here; reading it as a list already
  // skipped every record, and an alias kept there went unseen.
  if (Array.isArray(raw?.pluginLeft)) {
    for (const l of raw.pluginLeft) if (l?.provider && typeof l.provider === "object") lists.push([l.provider])
  }
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const p of list) {
      if (p?.id !== id) continue
      const names = p.accountNames
      if (!names || typeof names !== "object") continue
      const mine = names[key]
      if (typeof mine === "string" && mine) return mine
    }
  }
  return ""
}

// proseTailWord answers whether the run's last word is the sentence's rather than
// the key's own tail: plain lower-case letters, two to six of them, and the body in
// front of it already long enough to be a key. Gluing such a word in took the key's
// own last characters out of what the mask shows: "wJalrXUtnFEMI/K7MDENG end"
// printed "wJal…Gend", and "2024/SomeFolderName end" printed the glued tail.
// The two bounds are what the reading costs and what it risks: a longer prose word
// stays glued today ("wJalrXUtnFEMI/K7MDENG explanation" prints "wJal…tion"), and
// dropping either bound peeled words that a wrapped key ends with, printing them in
// the clear (measured: "XyZ123456789012 authentication" gave back "9012").
const proseTailWord = (w, bodyLength) => {
  const core = w.replace(/[^A-Za-z0-9]+$/g, "")
  return bodyLength - core.length >= 12 && /^[a-z]{2,6}$/.test(core) ? core : null
}

// maskToken hides all but the ends of a token, for messages that mention one.
// The log is magpie's own, but a token has no business in it whole.
const maskToken = (token) =>
  typeof token === "string" && token.length >= 12 ? `${token.slice(0, 4)}…${token.slice(-4)}` : "…"

// two masks with a short bridge are one value cut twice (the CLI's seamMerge,
// word for word): the bridge was separator-adjacent key material
// ("xxx…yyy/zzz…www"), or it was no key material at all — marks and a line
// break ("eyJ…hLW ,\njoxN…"): the two masks' kept ends then fold to eight
// contiguous characters with only whitespace between them, whatever reader
// wrote the two masks (found by the round-3 review, measured 2026-12-08).
// Merging hides the bridge with them, which is the safe direction for both
// spellings, and a mark is a cut's evidence of one value.
// A bridge of nothing but blanks is no cut's separator: two keys printed side
// by side ("ms-aaaa…5555 ms-zzzz…5555") are two values, each masked by its own
// ends, and merging them printed one mask over both (found by the round-3
// review, measured 2026-12-08). Only a line break in the blanks still merges
// — that is a wrapped value's own spelling.
const seamKept = (bridge) => {
  const alnum = bridge.replace(/[^A-Za-z0-9]/g, "").length
  return (
    /…/.test(bridge) ||
    (alnum > 0 && !/[.,:;][A-Za-z0-9]|[A-Za-z0-9][.,:;]/.test(bridge)) ||
    alnum > 4 ||
    (alnum === 0 && !/[\r\n]/.test(bridge) && (/\s/.test(bridge) || !/[^\s]/.test(bridge)))
  )
}
const MASK_PAIR = /([A-Za-z0-9_+\/=.-]{4})…([A-Za-z0-9_+\/=.-]{4})/g
const seamMerge = (s) => {
  if (typeof s !== "string" || !s.includes("…")) return s
  let prev = ""
  while (s !== prev) {
    prev = s
    // pairs are asked one after the other, and a kept pair does not swallow
    // its right mask: the replace pass matched two whole masks at once, so a
    // kept first pair carried the second mask away with it and that mask's
    // own bridge to a third was never asked
    // ("AbCd…1111 Wxyz…2222\nQqqq…3333" printed "1111 Wxyz" and "2222 Qqqq"
    // across the wrap — found by the round-4 review, measured 2026-12-08).
    // A kept pair advances by one mask, so the next pair starts at its tail.
    MASK_PAIR.lastIndex = 0
    const masks = []
    let m
    let guard = 0
    // every position is a start: a mask's head may begin inside the tail of
    // the one before it ("RIc4…VEeJ…qwZX"), and the pass that consumed each
    // match whole never saw the overlapping reading — "VEeJ…qwZX" was never
    // asked against the next mask, and the seam's kept ends folded eight
    // characters in the clear (found by the round-6 review, measured
    // 2026-12-08)
    while ((m = MASK_PAIR.exec(s)) && guard < 8192) {
      masks.push({ at: m.index, end: m.index + m[0].length, h: m[1], t: m[2] })
      MASK_PAIR.lastIndex = m.index + 1
      guard += 1
    }
    let out = ""
    let pos = 0
    let i = 0
    let changed = false
    while (i + 1 < masks.length) {
      const a = masks[i]
      const b = masks[i + 1]
      if (a.at >= pos && b.at >= a.end && b.at - a.end <= 8 && !seamKept(s.slice(a.end, b.at))) {
        out += s.slice(pos, a.at) + a.h + "…" + b.t
        pos = b.end
        changed = true
        i += 2
      } else {
        i += 1
      }
    }
    s = changed ? out + s.slice(pos) : s
  }
  return s
}

// A password between a scheme's user and its host is a secret the shape
// readers do not reach: "postgres://app:pAssw0rd123@db" is one word to them,
// and the value has no key's shape. Mask only the password, keeping the
// scheme, user and host readable.
//
// The password arm runs to the last "@" before the separator, not the first:
// a pasted DSN whose password itself carries an "@"
// ("app:S3cr3tP@ssw0rd123@db") stopped at the first one and printed the rest
// of the password beside a mask of its front. A URL's own userinfo cannot
// hold a bare "@", but a hand-edited or copied-and-retyped connection string
// routinely does.
const URL_CRED = /([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s\/:@]*:)([^\s\/]+)(@[^\s\/@]+)/g
const maskUrlCreds = (s) =>
  typeof s === "string" && s.includes("://") && s.includes("@")
    ? s.replace(URL_CRED, (m, head, pass, at) => `${head}${maskToken(pass)}${at}`)
    : s

// An assignment whose field name says it holds a credential ("DB_PASSWORD=…")
// is the structural form the prose label tests leave alone; mask only the
// value, keeping the field name readable. The label parts are bounded so a
// long token without "=" never makes the engine backtrack.
const CRED_ASSIGN = /([A-Za-z0-9_]{0,64}(?:PASSWORD|PASSWD)[A-Za-z0-9_]{0,64}\s*=\s*)(?!（\d+ 字符）)([^\s"'`]+)/gi
// The label is the evidence: a credential label names the value behind it as
// key material. The shape floors keep a short run whole on its own - "K7MDENG"
// is seven characters, and no bare seven-character id can be told from a
// product code. Behind "token=", "Bearer " or "密钥：" the label is the
// evidence the run lacks, and the value alone is masked while the label
// prints as written. The run still has to read as key material - letters and
// digits both, a vowel share no word carries, letters and digits alternating
// - so "token: version1", "token: 1234567890" and "token: hello1234567890"
// stay. A field's name needs a mark before its value (": = ： ＝ ; ； , ， 、 （");
// bare prose ("no key abcd… for provider", "the bearer of this note") is no
// label, and a blank alone is the separator only behind "Bearer".
const LABEL_RUN = /(^|[^A-Za-z0-9_])(["']?)(access[_-]?key[_-]?id|access[_-]?key|api[_-]?key|secret|bearer|token|key|密钥)(["']?)([ \t:=：＝;；,，、。（(\["'`]{1,4})([A-Za-z0-9]+)/gi
const LABEL_SK = /(^|[^A-Za-z0-9_])sk([A-Za-z0-9]+)/g
const labelValueShape = (v) => {
  if (v.length < 7 || v.length > 40) return false
  if (!/[A-Za-z]/.test(v) || !/[0-9]/.test(v)) return false
  if (/^[A-Za-z]{1,3}\d{8,}$/.test(v)) return false
  if ((v.match(/[aeiouy]/gi) ?? []).length / v.length >= 0.2) return false
  if (/^(?:[a-z]+\d+)+$/.test(v)) {
    const runs = v.split(/\d+/)
    if (runs.some((p) => p.length >= 3) && runs.every((p) => p.length < 3 || /[aeiou]/.test(p))) return false
  }
  return (v.match(/(?=[a-z][0-9]|[0-9][a-z])/gi) ?? []).length >= 2
}
// a value whose key goes on past a gap ("token=123e4567 /-e89b-…",
// "token: 9f8e…\n        1706…", "token=AbCd…· 9012…") is the join readers'
// whole cut key, not a lone short run
const labelKeyGoesOn = (str, end) => {
  const next = str[end] ?? ""
  if (!next) return false
  if (/[+/=_…]/.test(next)) return true
  if (/[-.]/.test(next)) return /[A-Za-z0-9]/.test(str[end + 1] ?? "")
  let i = end
  while (i < str.length && /[ \t\r\n,，;；、。|·•∙‧・⋅]/.test(str[i])) i += 1
  if (i === end) return false
  const rest = str.slice(i)
  if (/^[+/=_/]/.test(rest)) return true
  if (/^[-.]/.test(rest)) return /[A-Za-z0-9]/.test(rest[1] ?? "")
  const w = /^[A-Za-z0-9]+/.exec(rest)?.[0] ?? ""
  return Boolean(w) && /[A-Za-z]/.test(w) && /[0-9]/.test(w)
}
// the card speaks the terminal's mask form for a value under the mask's
// twelve-character length ("（7 字符）"), so the two doors print one string
const maskLabelShort = (v) => (v.length >= 12 ? maskToken(v) : `（${v.length} 字符）`)
const maskLabelValue = (s) => {
  if (typeof s !== "string") return s
  const maskOf = (val, end, str) =>
    labelValueShape(val) && !labelKeyGoesOn(str, end) ? maskLabelShort(val) : null
  let out = s.replace(LABEL_RUN, (m, _p, _q1, label, _q2, sep, val, off, str) => {
    if (!/[^ \t]/.test(sep) && label.toLowerCase() !== "bearer") return m
    const masked = maskOf(val, off + m.length, str)
    return masked === null ? m : m.slice(0, m.length - val.length) + masked
  })
  out = out.replace(LABEL_SK, (m, pre, val, off, str) => {
    const masked = maskOf(val, off + m.length, str)
    return masked === null ? m : `${pre}sk${masked}`
  })
  return out
}
const maskCredLabels = (s) =>
  typeof s === "string" && s.includes("=") && /(?:PASSWORD|PASSWD)/i.test(s)
    ? s.replace(CRED_ASSIGN, (m, head, value) =>
        /…|\.{3,}/.test(value) || /^（\d+ 字符）$/.test(value) ? m : `${head}${maskToken(value)}`,
      )
    : s

// maskEchoes masks a piece of the token wherever the text carries one. The
// exact split in cardText catches a byte-for-byte echo; a server (or a proxy
// in front of it) that logged only the front of the session, or framed it
// with a prefix, is no longer equal to the key and split() walked past it. A
// piece is a run of the text that is a contiguous substring of the token, at
// least MIN_ECHO characters long — below that a coincidence is likelier than
// an echo, and a two-character nickname that sits inside a key ("ms") is not
// one. maskToken is length-preserving in neither direction here, which is
// fine: what it leaves behind (at most nine characters) is under MIN_ECHO, so
// the scan does not match its own output.
//
// A control or format character — which text() turns into a space — is
// stepped over: a zero-width space pasted into an echoed token (chat clients
// add them), or a \x01 inside one, cut it into pieces each under MIN_ECHO,
// and both pieces reached the card. A line break is stepped over too: what is
// matched is a piece of the real key, not a shape, so a key broken across two
// lines is still the key, and masking it whole is the point.
//
// The matching runs over the alphanumeric characters alone, in one pass, and
// against the token's own alphanumeric run. Collecting "the characters the
// token is made of" instead let a character the token genuinely holds — the
// "-" of every ms- key — be used as a cutter: a server echoing the key with a
// "-" every 11 characters produced runs that were each under MIN_ECHO, and
// the whole key reached the card. Punctuation is now a separator whether the
// token holds it or not, and only its letters and digits say "this is the
// key". Everything else — whitespace, a zero-width space, a comma, a middle
// dot, an emoji, or the key's own hyphen — is stepped over and the pieces on
// either side joined for the comparison. Skipping them is what keeps an echo
// broken into short chunks whole, and a chunk under MIN_ECHO from surviving
// on its own. A whitelist of separators cannot do this: the set is open, and
// the one character it misses is the one the server uses.
//
// Stepping over a character as the scan went — and restarting one position
// later when the run came up short — made a run of them cost its own length
// at every position it contained: a 256 KiB body of newlines (a proxy's page,
// or a server echoing one) took minutes, inside a hook whose whole budget is
// 25 seconds, and the plugin host's event loop with it. Collected first, the
// same text is scanned once and the spans are put back where they were.
// MIN_ECHO is how much of the key must sit together before the text is taken
// for an echo. Ten rather than twelve, so that "a piece of at least 11
// characters of the key" is masked: with the scan starting one character past
// a short run (see maskEchoes below), a floor of 12 missed a run of 11 that
// opened a chunked echo. Ten still leaves an ordinary short word ("ms-dos",
// an 8-character slice) alone. The final review then showed the echo split
// into 8-character groups joined by one letter: each group is under this
// floor, so the mask steps over a single filler inside a run instead of
// restarting, and the floor applies to the joined run.
const MIN_ECHO = 10
// fold is the form an echo is compared in: NFKC (a full-width "ｍｓ" is the
// same key typed on another keyboard), lower case (a server that upper-cases
// its log is still echoing the key), and letters and digits only (everything
// else is a separator the echo inserted). Case and compatibility are not a
// change of secret, and comparing byte for byte left the whole key on the
// card when either changed.
const fold = (s) => (typeof s === "string" ? s.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "") : "")
// escapeAt reads one character written as an escape at i: an HTML numeric
// entity ("&#109;" / "&#x6d;"), a JavaScript \u escape ("\u006d"), or a
// percent-encoding ("%6d"). A server -- or a log scrubber in front of it --
// that writes the echoed key this way is not a substring of the key any more
// (the fold below sees "&", "#", the digits and ";" as other characters), and
// the whole key printed on the card. Measured: all three spellings reached the
// card and the terminal unmasked. The span returned is the escape as written,
// so the mask that replaces the run removes every character of it.
const HEX = (c) => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1)
const DEC = (c) => (c >= 48 && c <= 57 ? c - 48 : -1)
// PCT_KEY is the set of characters a percent-encoded key byte may decode to:
// the visible token alphabet the masker already treats as key material.
const PCT_KEY = (v) => v > 0x20 && v < 0x7f && /[A-Za-z0-9+/=%_.~-]/.test(String.fromCharCode(v))
// digitsAt reads an escape's digits at i: up to `max` of them in `base`.
// Leading zeros are the escaper's padding, not a different spelling: a
// `padStart(8, "0")` hex entity ("&#x0000006d;") is the same "m", and the
// fixed run of 6 used to stop before the ";" and read the whole spelling as
// prose (measured: the card decoded 14 key characters off one).
const digitsAt = (s, i, base, read, max) => {
  let v = 0
  let digits = 0
  while (i < s.length && digits < max) {
    const d = read(s.charCodeAt(i))
    if (d < 0 || d >= base) break
    v = v * base + d
    digits += 1
    i += 1
  }
  return { v, digits, end: i }
}
// bodyAt reads one escape's body with its prefix already known: kind says
// which prefix the text before i carried ("ent" = "&#", "u" = "\u", "x" =
// "\x", "pct" = "%"). A numeric entity keeps its ";" terminator; the others
// are a fixed run of digits with none.
const bodyAt = (s, i, kind) => {
  if (kind === "ent") {
    let hex = false
    if (s[i] === "x" || s[i] === "X") {
      hex = true
      i += 1
    }
    const d = digitsAt(s, i, hex ? 16 : 10, hex ? HEX : DEC, 32)
    if (d.digits === 0 || s[d.end] !== ";") return null
    return { v: d.v, end: d.end + 1 }
  }
  const max = kind === "u" ? 4 : 2
  const d = digitsAt(s, i, 16, HEX, max)
  if (d.digits !== max) return null
  // A percent-encoded byte is decoded only when it is one a key can hold.
  // Every %XX in a sentence used to decode, and a "%20" between two words
  // joined them into one run the mask then read as key material -- the
  // display lost words that were never a key. A key's characters are the
  // visible token alphabet; a space, a newline or a CJK byte is prose.
  if (kind === "pct" && !PCT_KEY(d.v)) return null
  return { v: d.v, end: d.end }
}
const codePointOf = (v) => (v <= 0x10ffff && !(v >= 0xd800 && v <= 0xdfff) ? v : null)
const escapeAt = (s, i) => {
  const c = s.charCodeAt(i)
  let first
  if (c === 38 && s.charCodeAt(i + 1) === 35) first = bodyAt(s, i + 2, "ent")
  else if (c === 92 && s.charCodeAt(i + 1) === 117) first = bodyAt(s, i + 2, "u")
  else if (c === 92 && s.charCodeAt(i + 1) === 120) first = bodyAt(s, i + 2, "x")
  else if (c === 37) first = bodyAt(s, i + 1, "pct")
  else return null
  if (!first) return null
  let v = first.v
  let j = first.end
  // One more layer, for a scrubber that encoded the escape itself
  // ("&#38;#109;", "&#x26;#x6d;", "%256d", "&#109;"): the outer escape's
  // character is the next escape's prefix, so only its body is left in the
  // text. Deeper nesting is not read, and the comment says so.
  const ch = v <= 0x10ffff ? String.fromCodePoint(v) : ""
  let second = null
  if (ch === "&" && s[j] === "#") second = bodyAt(s, j + 1, "ent")
  else if (ch === "%") second = bodyAt(s, j, "pct")
  else if (ch === "\\" && s[j] === "u") second = bodyAt(s, j + 1, "u")
  else if (ch === "\\" && s[j] === "x") second = bodyAt(s, j + 1, "x")
  if (second) {
    v = second.v
    j = second.end
  }
  return codePointOf(v) === null ? null : [v, j - i]
}
const maskEchoes = (s, token) => {
  if (typeof token !== "string") return s
  const flat = fold(token)
  if (flat.length < MIN_ECHO) return s
  // at/end are the source text's bounds for each folded character. One source
  // code point can fold into more than one ("ﬁ" is "fi"), so the end is kept
  // per entry rather than derived from the folded length.
  const vis = []
  const at = []
  const end = []
  for (let i = 0; i < s.length; ) {
    const esc = escapeAt(s, i)
    if (esc) {
      // the escape's characters are the character it writes, over the span it
      // is written in, so the mask that replaces the run covers the escapes
      // whole
      for (const f of String.fromCodePoint(esc[0]).normalize("NFKC").toLowerCase()) {
        if (f >= "a" && f <= "z" || f >= "0" && f <= "9") {
          vis.push(f)
          at.push(i)
          end.push(i + esc[1])
        }
      }
      i += esc[1]
      continue
    }
    const c = String.fromCodePoint(s.codePointAt(i))
    for (const f of c.normalize("NFKC").toLowerCase()) {
      if (f >= "a" && f <= "z" || f >= "0" && f <= "9") {
        vis.push(f)
        at.push(i)
        end.push(i + c.length)
      }
    }
    i += c.length
  }
  let out = ""
  let from = 0
  for (let k = 0; k < vis.length; ) {
    let piece = ""
    let v = k
    let fillers = 0
    while (v < vis.length) {
      if (flat.includes(piece + vis[v])) {
        piece += vis[v]
        v++
        continue
      }
      // Characters the token does not hold at this point, between two pieces
      // of it: a server that prints "01234567x 89abcde0x …" writes
      // 8-character pieces under MIN_ECHO and a letter between them, and the
      // pieces together are the key. Up to as many characters as the run has
      // already matched are stepped over — an echo is mostly the key — and the
      // run resumes at the first of them that continues it. A filler may only
      // be stepped over *inside* a run: skipping a leading character before
      // anything matched swallowed the word in front of the key ("x ms-…" lost
      // its x). One filler was the first cut; two in a row then went through
      // ("01234567xx 89abcdefxx …" kept the whole body).
      if (piece.length === 0) break
      const stop = Math.min(vis.length, v + 1 + (piece.length - fillers))
      let hit = -1
      for (let j = v + 1; j < stop; j += 1) if (flat.includes(piece + vis[j])) { hit = j; break }
      // one character is stepped over however little has matched (a server's
      // single letter between pieces); more than one only when the run is
      // already long enough to be an echo under the lower floor. Without that
      // second half, "said: aaaa1111-b" matched the last s of "said" and then
      // skipped "id" to join the piece, and a 9-character slice that the floor
      // is meant to leave alone was masked as if it were longer. An echo that
      // repeats the key's front between every piece ("ms-7bc ms-d6e ms-6b8 …")
      // writes the front again before the run is that long, and the front is
      // the key's own opening: those characters are stepped over too, or each
      // piece under MIN_ECHO ended the run and the pieces after it printed.
      if (hit < 0) break
      if (hit - v > 1 && piece.length < MIN_ECHO - 2 && !flat.startsWith(vis.slice(v, hit).join(""))) break
      fillers += hit - v
      v = hit
    }
    // The floor counts the key's own characters, not the characters the echo
    // wrote them in: a slice carrying its own hyphens ("1-bbbb-2222-") is
    // twelve characters on the card and nine of the key, and nine is under the
    // floor by design — a fragment that short is not the key, and counting
    // punctuation would mask ordinary hyphenated text ("2026-11-08" is eight
    // of them). privacy.md says so.
    if (piece.length >= MIN_ECHO) {
      // The span of the whole run, the characters skipped between its pieces
      // included. What sat between the last character written and the run's
      // first one — whitespace skipped while matching — is written out first,
      // so masking does not join two words that the echo had apart.
      out += s.slice(from, at[k])
      out += maskToken(token)
      from = end[v - 1]
      k = v
    } else {
      out += s.slice(from, end[k])
      from = end[k]
      k++
    }
  }
  return out + s.slice(from)
}

// INV is the control or format class for the shape test, less the line breaks:
// a shape is all that is known there, and run on across a line it would mask
// the next line's words. maskEchoes no longer needs a separate predicate —
// it keeps the alphanumeric characters and skips everything else.
// (the class is the CLI's: a mark (Mn/Me), a no-break space or a thin space
// (Zs) pasted into a key is just as invisible as a control character, and
// leaving them out kept the halves of a key apart; a tab, a space, a no-break
// space and an ideographic space are the text's separators, not a key's own
// characters — the glue step used to delete a real tab between three words.
// The Hangul fillers (U+115F, U+1160, U+3164, U+FFA0) render blank but are
// letters (Lo), so no category names them; the braille blank (U+2800) is a
// visible-width cell and stays out.)
const INV = String.raw`(?:(?![\n\r\t \u00A0\u3000])[\p{Cc}\p{Cf}\p{Mn}\p{Me}\p{Zs}\u115F\u1160\u3164\uFFA0])`
// the one place a token-shaped run is turned into a mask is maskShaped, below:
// the shape alone found a run; the body it carries is what decides.

// A key of another shape with an invisible character inside it reaches the card
// as two words once that character is turned into a space, and neither half
// clears the word floor on its own: measured, a 27-character ghp_ token cut in
// two kept its 14-character back half, an sk-ant body its 12. tokenShaped steps
// over an invisible character only for the ms- shape. This removes one before
// the rest of the pipeline sees the text, in the two places it cuts a shape:
// between two key-alphabet characters, and in FRONT of the copied token. The
// head was the rule's blind side — a paste puts a mark there just as often,
// nothing key-shaped stands before it, every reading stopped there, and the
// key printed whole behind it (measured 2026-12-05). A head mark is stepped
// over only when eight or more key-alphabet characters follow: a key's body
// clears that, while a regular expression's character class (this project's
// own source holds several) keeps its invisible members, which sit in front of
// one punctuation mark. A real space, a line break or a comma in front is not
// removed with the run, so the words stay apart, and an invisible character
// with nothing key-shaped after it is left as written. One character wide at
// each side, so it is a linear pass. A run of them is taken together: two
// paste marks side by side cut a key just as well as one.
//
// The head arm is anchored to the run's first character: without the
// lookbehind, EVERY position inside a run that has nothing key-shaped after it
// restarted the scan inside the lookahead's check, and a run of 20,000 control
// characters took 11.6 s of cpu in maskAll and 23.4 s in the CLI's scrub --
// quadratic in the run, inside a hook whose whole budget is 25 seconds. With
// the anchor the engine starts once per run; the fields it matches are the
// same, measured byte for byte.
const GLUE = new RegExp(String.raw`(?:(?<=[A-Za-z0-9+\/=_.-])${INV}+(?=[A-Za-z0-9+\/=_.-])|(?<!${INV})(?:${INV}+)(?=[A-Za-z0-9+\/=_.-]{8}))`, "gu")

// cardValue is the text a card door starts from: the value as written, folded
// and glued. A value past WHAT_LEN is read through a bounded window of it,
// because every reading below is a scan with recursion in it and a host error
// of megabytes of one repeated character overflowed the stack — inside the
// hook's own catch, where the rejection escaped the "never reject" contract.
// Longer text is bounded before the pass that would drop a NUL: a UTF-16 NUL
// is three bytes in UTF-8, so a prefix of the array cut at a byte budget keeps
// the character count whole.
//
// The window is masked here and CUT later (the doors' doorCut), not the other
// way round: cutting at WHAT_LEN first lost a key that straddled the cut to
// every reading that follows — the exact-token split and the shape passes run
// on what this returns, and a token whose tail was cut off matches neither
// ("ms-AbCd123" was the card's answer at 4086 spaces, and the same text went
// out through hostText). Cutting after the masking also keeps a mask whole at
// the cut, which is why doorCut lands on a mask's own ellipsis.
const WHAT_LEN = 4096
const WHAT_BYTES = 16384
const cardValue = (value) => {
  // a value whose toString throws (a Proxy, a hostile getter) must not take
  // the hook down with it: every door answers text, never a rejection
  let raw = ""
  try {
    raw = String(value ?? "")
  } catch {
    raw = ""
  }
  let head = raw
  if (raw.length > WHAT_LEN) {
    const encoder = new TextEncoder()
    // only the first 2 * WHAT_LEN characters can survive the loop below, and
    // the array of a whole value is the value's own size again in memory: a
    // 32 MiB card input spent ~147 MiB of RSS and 2.2 s in this copy alone
    const points = Array.from(raw.slice(0, 2 * WHAT_LEN))
    let bytes = 0
    let n = 0
    while (n < points.length && n < 2 * WHAT_LEN) {
      const w = encoder.encode(points[n]).length
      if (bytes + w > WHAT_BYTES) break
      bytes += w
      n += 1
    }
    head = n > 0 ? points.slice(0, n).join("") : text(raw, WHAT_LEN)
    // a window ending inside a run leaves the key that straddles it unread,
    // and the cut after the masking can then land inside its surviving first
    // half whenever masking shrinks the text before it. Extend the window to
    // the run's end (bounded by a token's own ceiling: a key longer than 512
    // characters is not a key).
    if (head.length < raw.length) {
      const run = /^\S{0,1024}/.exec(raw.slice(head.length, head.length + 1024))[0]
      if (run) head += run
    }
  }
  // the blank-cut join runs before the first masking pass of every door: the
  // shape passes write masks over each half, and a half already masked is no
  // piece to join (cardText printed "AbCd1234 +EfG…12==" before this ran here)
  return maskStructured(maskCutJoin(maskTagJoin(head, true), true)).replace(GLUE, "")
}


// doorCut is the card doors' one cut after every pass over the whole text:
// a card shows 200 characters, and the doors read no more than WHAT_LEN of
// their input, so the cut agrees with what was read. It lands on a mask's own
// ellipsis when one is in reach, never between it and its characters, and the
// search starts near the end: a page of masks writes one every few
// characters, and walking each from 0 cost a page's worth of steps per call.
const doorCut = (s) => {
  if (s.length <= WHAT_LEN) return s
  const at = s.indexOf(MASKED, WHAT_LEN - 64)
  let cut = at === -1 ? WHAT_LEN : maskEnd(s, at)
  // a cut between the two halves of a surrogate pair would put a lone code
  // unit on the card (4095 spaces then an emoji landed it inside the pair):
  // back off one unit so the pair stays whole or goes whole
  if (cut > 0 && cut < s.length && /[\uD800-\uDBFF]/.test(s[cut - 1]) && /[\uDC00-\uDFFF]/.test(s[cut])) cut -= 1
  return s.slice(0, cut)
}
// the shape of a mask this tool wrote, as it sits inside a word: up to four
// key characters either side of the ellipsis. A word carrying one, and
// nothing else that reads as key material, is left alone on the second pass
// (reading across it rebuilds key material out of the mask and the text round
// it). An ellipsis the text itself wrote is not this shape — "x…<key>" has a
// whole key after it — and the word is read.
const WORD_MASK = /[A-Za-z0-9_+\/=-]{1,4}…[A-Za-z0-9]{1,4}(?![A-Za-z0-9_])/
// what is left of a word once a mask's shape is taken out of it, when that
// rest still reads as key material. The question is the word pass's own —
// isKeyWord over every run of key characters the rest holds — not a second
// set of shape rules beside it: a rest of mixed case ("AbCdEfGhIjKlMnOp"), of
// base64 ("dGhpc2lzYQ==") and of eleven hex digits are all keys to isKeyWord,
// and each was printed whole when this listed only vendor fronts and long
// runs with a digit in them. A name beside the mask ("providerNickName=[")
// reads as no key there either, so it stays skipped as before.
const REST_VENDOR = /sk-|sk_(?:live|test)_|gh[pousr]_|xox[abposr]-|ms-|akia|asia|aida|aliyun|ssh-rsa|sg\.|xapp-/i
// the value of a frame ("efg=" / "NickName=[") is the key's own span; the
// name in front of it is what made the run read as one word, and isKeyWord
// judges a word, so the name has to come off first
const REST_NAME = /^[A-Za-z_][A-Za-z0-9_]*["']?[=:[]["']?/
const REST_RUN = /[A-Za-z0-9_+\/=-]{8,}/g
// (a frame's own punctuation is not the key's: "=dGhpc2lzYQ==" is the value
// behind the "=" the cut fell on)
const restKey = (w, letters) =>
  REST_VENDOR.test(w) ||
  [...w.matchAll(REST_RUN)].some((m) => isKeyWord(m[0].replace(REST_NAME, "").replace(/^[=:\[]+/, ""), letters))
// the length at which a run is long enough to be a key: the floor every
// reading asks for, and all a mask needs to show
const RUNCUT = 20
// Every arm of isKeyWord asks for a key's length (12 is the shortest floor),
// and for a letter, a base64 "=" or a UUID's hyphens: a case mix is letters, a
// digest and a vendor key's numeral come beside their letters, base64 padding
// is `=` and `+` rides beside a case mix. Digits alone are never a key (a UUID
// of digits still has its hyphens), and the run readings ask about the growing
// body at every piece, so a page of "x x x …" or a page of "0 0 0 …" spent the
// hook's budget in answers the alphabet alone had already settled.
const MAYKEY = (w) => w.length >= 12 && /[A-Za-z=-]/.test(w)
// a middot or a bullet, one or two in a row, with at most one space on
// either side: a cut's other spelling, and the separator a display draws
// (the dot operator is a display's cut too: "1⋅0⋅0" is "100" spaced out)
const MIDDOT_GAP = /^(?:[ \t\u00a0\u3000]?[·•∙‧・⋅]){1,2}[ \t\u00a0\u3000]?$/
const MIDDOT_ONLY = /^[ \t\u00a0\u3000]?[·•∙‧・⋅][ \t\u00a0\u3000]?$/
// a capitalised word ("Qwen3-Max") is a caption, not a piece of a key: two of
// them either side of a middot are a list ("Qwen3-Max · Qwen3-Coder")
const caption = (w) => /^[A-Z][a-z]{2,}/.test(w)
// wordLike: a word a person wrote — letters only, a lower-case letter and a
// vowel ("release", "today"). The pieces of a cut usually are not ("AKIA",
// "qmjh", "ghp_", "NickName=[AKIA"), and a middot with a word on both sides
// is the card's own separator
const wordLike = (w) => /^[A-Za-z]+$/.test(w) && /[a-z]/.test(w) && /[aeiouy]/i.test(w)
// a piece written like a word a person would write: wordLike and no run of
// consonants a syllable cannot carry — "Failed" and "value" are words;
// "Qrstuv"/"qrstuv" carry the same letters but open with a "qrst" no English
// syllable carries, and they continue a wrapped or space-cut key (found by
// the round-3 review, measured 2026-12-08)
const wordShaped = (w) => wordLike(w) && !/[^aeiouy]{4,}/i.test(w)
// the letters and digits a word ends with: a key can follow a frame
// ("NickName=[AKIAIOSFODNN")
// (scanned from the end, not matched: `/[A-Za-z0-9]+$/` is unanchored, and on
// a long word ending in punctuation it re-read the run from every position —
// a 32 KB word took 1.3 s of cpu inside the 32 KiB guard; the walk calls
// this once per distinct spelling, so the scan is the whole cost, measured
// 2026-12-08)
const tailOf = (w) => {
  let i = w.length
  while (i > 0) {
    const c = w.charCodeAt(i - 1)
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) i -= 1
    else break
  }
  return w.slice(i)
}
// the same for a key-shaped head: "ms-" begins the key and a key may begin
// with its front
// the word's own key material: from a vendor front anywhere in it ("(ghp_1234",
// "key=sk-ant-…"), or its last letters and digits. A front carries an
// underscore or a hyphen, and a bare tail would cut "ghp_1234AbCd" at the
// underscore, keeping what the front does not
const FRONT_IN = /(?:sk-|sk_(?:live|test)_|gh[pousr]_|github_pat_|xox[abposr]-|ms-|akia|asia|aida|sg\.|xapp-|glpat-|gr1348id-|rtg-yr25fp-|ya29\.|atlassian[-_]|dop_v1_|figd-|glsa[-_]|tfpat[-_]|shpat[-_]|rc_token_|sonar_|pypi-)[\x21-\x7e]*$/i
// the same fronts, anchored: a front the display cut across a space is read from the joined word ("github_pa" + "t_…")
const FRONT_AT_JOIN = new RegExp("^" + FRONT_IN.source, FRONT_IN.flags)
// a page of tiny cells is key material's own only without a front: a key cut
// into one- or two-character cells starts with the key's front ("ms", "sk-…")
const PAGEY_FRONT = /^(?:ms-|ms_|sk-|sk_(?:live|test)_|gsk_|gh[pousr]_|github_pat_|xox[abposr]-|glpat-|akia|asia|aida|sg\.|xapp-)/i
// the terminal's vendorFrontKey (bin/sync.mjs), mirrored for the card: a front
// a value carries is the marker, not key material, and the body it introduces
// has to reach a key's strength on its own — one unbroken piece of 16+, 20+ of
// key alphabet with a numeral, or a 12+ single piece mixing both cases and
// carrying a digit. The card's keyRun counts the front's own characters toward
// the 16 a mixed-case body needs, so a short value behind a label masked on
// the card and printed on the terminal ("abcdef12: ghp_AbCdEfGhIjKl" is a
// twelve-character body). round-31 parity sweep, the recorded P3.
const FRONT_MARK = /^(?:sk-|sk_(?:live|test)_|gh[pousr]_|github_pat_|xox[abposr]-|ms-|akia|asia|aida|aliyun|sg\.|xapp-|glpat-|gr1348id-|rtg-yr25fp-|ya29\.|atlassian[-_]|dop_v1_|figd-|glsa[-_]|tfpat[-_]|shpat[-_]|rc_token_|sonar_|pypi-)/i
const frontedValueKey = (t) => {
  if (typeof t !== "string" || t.includes("…")) return false
  const stripped = t.replace(FRONT_MARK, "")
  const rest = stripped === t ? t.replace(VENDOR, "") : stripped
  if (!rest || !/^[A-Za-z0-9+/=.\_-]+$/.test(rest)) return false
  const pieces = rest.split(/[-_.\/]/).filter(Boolean)
  if (!pieces.length) return false
  return (
    pieces.some((p) => p.length >= 16) ||
    (rest.length >= 20 && pieces.length >= 3 && pieces.every((p) => /^[A-Za-z0-9]+$/.test(p)) && pieces.some((p) => /[0-9]/.test(p))) ||
    (pieces.length === 1 && rest.length >= 12 && /[0-9]/.test(rest) && /[a-z]/.test(rest) && /[A-Z]/.test(rest))
  )
}
const keyFrontOf = (w) => (VENDOR.test(w) || /^ms-/i.test(w) ? w : w.match(FRONT_IN)?.[0] ?? tailOf(w))
// the fronts the 11-22 batch added to the span lists (glpat-, sonar_, pypi-),
// read at a word's own start. Their front plus the four characters the mask
// keeps already make eight after folding ("glpat-AbCd…" folds to
// "glpatabcd"), so a run may begin here as it does at ghp_ — but only with key
// material behind the front: a vendor's own word ("sonar_host", "pypi-index")
// carries no digit and no capital there and stays the text's
const SPAN_FRONT = /^(?:glpat-|gr1348id-|rtg-yr25fp-|ya29\.|atlassian[-_]|dop_v1_|figd-|glsa[-_]|tfpat[-_]|shpat[-_]|rc_token_|sonar_|pypi-|github_pat_)/i
const spanFront = (w) => {
  const m = SPAN_FRONT.exec(w)
  if (!m) return false
  const rest = w.slice(m[0].length)
  return rest.length >= 4 && /[0-9A-Z]/.test(rest)
}
const frontLed = (w) => VENDOR.test(w) || /^ms-/i.test(w) || spanFront(w)
// a bare vendor stem cut off its punctuation ("ms", "sk", "ghp"): the key's
// front, with the rest of the front in the next piece ("ms -vqmjh…")
const STEM = /^(?:ms|sk|gh[opusr]|xox[a-z]?|akia|asia|aida)$/i
// (a piece of a front — "gh" of "ghp_", "xo" of "xoxb-" — opens a key cut a
// piece at a time: a word of prose it is not)
const FRONT_PART = /^(?:sk|gh|ghp|gho|ghs|ghu|ghr|ms|xox|xoxa|xoxb|xoxp|xoxo|xoxr|xoxs|aki|akia|asi|asia|aid|aida)$/i
const startProse = (w) => /^[a-z]{2,}$/.test(w) && !VENDOR.test(w) && !/^ms-/.test(w) && !STEM.test(w) && !FRONT_PART.test(w)
// a lower-case piece of a key cut into groups, and no word of the text: no
// vowel in it ("bcd", "gh"), or only hex characters ("cdef", "ef", "ab" —
// where a word and a piece can be the same string, "face", "cafe", a run that
// reads a key already keeps them, the safe direction). A run that began at a
// key's front reads on across one — the front is the evidence, as keyAt reads
// it — and whether there is a key to mask is still the cut's own check below.
// The card's frame after a key ("here", "for", "provider") carries a vowel and
// is no hex, so it stays the text's.
const piecey = (w) => /^[a-z]{2,6}$/.test(w) && (!/[aeiouy]/.test(w) || /^[0-9a-f]+$/.test(w))
// namePiece is a written name: an identifier a person named, not a group of a
// cut key. Its evidence is a spelled word inside it — three lower-case letters
// carrying a vowel and no consonant cluster a syllable cannot hold ("status",
// "retry", "code"; not "dcc" of a hex digest, not "ghp" of a front) — and
// capitals that are a name's: at most two in one run ("retryFalse",
// "ItemAlpha1"), or the piece's own first letter with a constant spelled after
// its word ("codeENOENT"). A key's group carries its capitals inside the run
// ("wJalrXUtn" is W, X, U) and no spelled word that long. A vendor's front is
// the key's own evidence whatever it spells behind it.
const namePiece = (w) => {
  if (frontLed(w)) return false
  // a letter, digits and a letter again is a key's own group ("e89b" of a
  // UUID, "3f3a" of a digest), not a word: a name's numeral sits at its end
  // ("status200") or behind its own separator ("Qwen3-Max")
  if (/[A-Za-z]\d+[A-Za-z]/.test(w)) return false
  // the piece carries a spelled word of its own: three lower-case letters
  // with a vowel and no consonant cluster a syllable cannot hold ("status",
  // "retry", "code"; not "alr" of a key's group, not "dcc" of a digest)
  if (!(w.match(/[a-z]{3,}/g) ?? []).some((r) => /[aeiouy]/i.test(r) && !/[^aeiouy]{4,}/i.test(r))) return false
  // the capitals are a name's: at most two in one run ("retryFalse",
  // "ItemAlpha1"), or the piece's own first letter with a constant spelled
  // after its word ("codeENOENT")
  const runs = w.match(/[A-Za-z]+/g) ?? []
  if (runs.every((r) => (r.match(/[A-Z]/g) ?? []).length <= 2)) return true
  return (w.match(/[A-Z]+/g) ?? []).every((c, ci) => (ci === 0 && c.length === 1) || c.length >= 2)
}
// namedList is a quoted list of written names ('["status200","retryFalse",
// "codeENOENT"]'): two or more quoted pieces with only brackets, commas and
// blanks around and between them, and every piece a name. Read as one word
// the compact is a key's shape — the case flips at the joins are what a
// key's alternation looks like — and the list went out as one mask (round-31
// audit, group 3). The spaced spelling is maskQuotedRun's own guard (named).
const namedList = (w) => {
  const items = [...w.matchAll(/(["'`])([^"'`\n]{1,64})\1/g)]
  if (items.length < 2) return false
  let at = 0
  for (const m of items) {
    if (!/^[\s,;:()[\]{}]*$/.test(w.slice(at, m.index))) return false
    at = m.index + m[0].length
  }
  if (!/^[\s,;:()[\]{}]*$/.test(w.slice(at))) return false
  return items.every((m) => namePiece(m[2]))
}
// framedFolder: a quoted folder path is a path somebody named, not a key the display
// cut at its slashes. The quotes are the frame's, so the tree question is asked of the
// value written inside them: '"api_key":"MyDirectory/SomeFolderName2024"' printed
// "api_…2024" on the card and "api…024" in the terminal, while the same value behind
// "api_key: " is kept whole. Like the terminal's folderTree this one declines a
// numeral-led tree — "2024/SomeFolderName" is the shape a key cut after its first
// group has, and the frame's quotes are no reason to call it a folder.
const framedName = (n) => !VENDOR.test(n) && !keyRun(n) && !isKeyWord(n, false)
// the word without the punctuation that frames it: both ends are found by walking to the
// first and the last character that can belong to the word, because a trailing run written
// as [^word]+$ backtracks once per character of that run — measured: with the peel written
// that way this batch's case spends 89551 ms of CPU on its punctuation title, against the
// 4000 ms bound it asserts, where the same line costs about 200 ms with both doors run —
// mask passes call this for every word.
const frameCore = (w) => {
  const open = /^[^A-Za-z0-9_'"`]*/.exec(w)[0].length
  const close = /[A-Za-z0-9_'"`][^A-Za-z0-9_'"`]*$/.exec(w)
  return close === null ? null : w.slice(open, close.index + 1)
}
const framedFolder = (w) => {
  // the word's outer punctuation is the frame's, so a member reads the same whether it
  // stands alone, inside an object, or behind a flag.
  const core = frameCore(w)
  if (core === null) return false
  // the arms read a frame, not a dialect: the value's two quotes have to match each other
  // (a backreference), the name's need not match them, and ":" and "=" are the same
  // statement to a reader — "a":"v", 'a':`v` and a="v" all ask the tree question of v
  const member = /^(?:(?<pf>[A-Za-z_][A-Za-z0-9_.-]*)=\{?)?["'`](?<n>[A-Za-z_][A-Za-z0-9_.-]*)["'`]\s*[:=]\s*(["'`])([^"'`\n]+)\3$/.exec(core)
  if (member) {
    // the name side is a field's name only if it is not itself key material:
    // "AKIAIOSFODNN7EXAMPLE":"Notes/2024" is a key with a path behind it, and the
    // readers around this one already say so ("the left of the ":" has to be a name,
    // not the key's own first half"). Without this gate the frame rule declines the
    // word and the key leaves whole on all six doors (measured, batch 14 review).
    if (!framedName(member.groups.n) || (member.groups.pf && !framedName(member.groups.pf))) return false
    return treeBehind(member[4])
  }
  const bare = /^(?:(?<pf>[A-Za-z_][A-Za-z0-9_.-]*)=\{?)?(["'`])([^"'`\n]+)\2$/.exec(core)
  if (!bare) return false
  // the same question of the name written in front of the frame: AKIAIOSFODNN7EXAMPLE="Notes/2024"
  if (bare.groups.pf && !framedName(bare.groups.pf)) return false
  return treeBehind(bare[3])
}
// a folder tree, as the frame reads it: at least two slash components, opening on a
// written name rather than a numeral, and no component carrying a digit inside it
const treeBehind = (value) => {
  const segs = value.split("/").filter((g) => g !== "")
  return segs.length >= 2 && /^[A-Za-z]/.test(segs[0]) && segs.every(folderName)
}
const framedMember = (w) => {
  // the word that carries its own field name: this guard keeps cells that spell the name
  // inside the frame ("api_key":"path", api_key="path", {"api_key":"path"}). A name glued
  // outside the frame fails the member arm (it wants the name quoted), so this door masks
  // that cell with the name inside the mask ('token:"MyDirectory/SomeFolderName2024"' ->
  // 'toke…2024"'), which the batch's case pins as the card's over-mask for the next batch to
  // carry; the terminal's reading of the same cell keeps the name and cuts the value.
  const core = frameCore(w)
  if (core === null) return false
  // what keeps a bare quoted value out of here is not this test — it is unanchored, and a
  // value written with a mark inside it ('"a=b/c=d"') is already refused by folderName's
  // component charset, so framedFolder is false before the name is asked. Widening that
  // charset has to bring this test along with it, or a value's own mark reads as a field name.
  return framedFolder(core) && /[A-Za-z_][A-Za-z0-9_.-]*(["'`]?\s*[:=]|=)/.test(core)
}
// frameValues gates the reading of a value behind a frame inside the head
// word ("token=AbCd1234 EfGh5678IjKl"). It runs in the pass after maskCut only:
// run first, it read a two-word prefix as the value, and the mask it wrote
// stopped maskCut from reading the whole run the way it always had — a card
// that printed "NickName=[ms01\u202689ab cdefghi jklmnop qrstuv]" where every
// door had hidden the run whole. (The two passes are the same function; this
// is the one thing that has to differ between them.)
function maskSpaced(s, letters, frameValues = true) {
  if (s.length > 32 * 1024) return s
  // (the ellipsis stays outside the word class: as a word character it glued a
  // mask to its neighbour and the second pass read them as one key —
  // "hereghp_…32pX:mTQKEUu09r7U here" printed "hereghp_…32pX…here" — and it
  // also stopped the pass from finding the run around a mask at all, where
  // "token: U38…6TO9" had been one run)
  const words = [...s.matchAll(/[\x21-\x7e]+/g)]
  if (words.length < 2) return s
  const at = (i) => words[i].index
  const end = (i) => words[i].index + words[i][0].length
  const gap = (i) => s.slice(end(i - 1), at(i))
  // (each gap judged once: a page of "1·1·1…" asked the same gap of three
  // readings at every word, and read itself to its square. Each reading keeps
  // its own table: one shared table answered a middot test with the space
  // test's result at the same index, and a space-joined key read as no run)
  const memo = (fn) => {
    const mem = new Map()
    return (i) => {
      let v = mem.get(i)
      if (v === undefined) mem.set(i, (v = fn(i)))
      return v
    }
  }
  const midOf = memo((i) => MIDDOT_GAP.test(gap(i)))
  const onlyMid = memo((i) => MIDDOT_ONLY.test(gap(i)))
  const sp = memo((i) => spaces(gap(i)))
  // the readings below ask the same pure questions of the same word again and
  // again (a page of "Ab - " asked keyFrontOf and tailOf of "Ab" 4096 times
  // each): each answer is computed once per spelling. The table is bounded —
  // a page of distinct words keeps the cost linear, not the memory
  const wordMemo = (fn) => {
    const m = new Map()
    return (w) => {
      if (typeof w !== "string") return fn(w)
      if (m.has(w)) return m.get(w)
      const v = fn(w)
      if (m.size < 4096) m.set(w, v)
      return v
    }
  }
  const keyFrontOfW = wordMemo(keyFrontOf)
  const tailOfW = wordMemo(tailOf)
  // a key the text quotes ("\"5d8cc72b7c0f6d5f\"") or frames with a mark on
  // both ends ("W/\"5d8cc72b7c0f6d5f\";") is the key inside them: the mask
  // stands for the key's own characters and the marks print as written. The
  // word's last letters and digits are the key, and they only count as one
  // when a frame mark opens the value — the quote in front of a digest was
  // no head the run scan could read, so the mask began at the label before it
  // and swallowed the whole header line ("ETag: W/…" came out "ETag…0GMT")
  // — round-31 audit, group 3.
  const quotedHeadOf = (w) => {
    const core = w.replace(/[^A-Za-z0-9]+$/, "")
    if (core === w || core === "") return null
    const body = core.match(/[A-Za-z0-9]+$/)?.[0] ?? ""
    const at = core.length - body.length
    if (!body || at === 0 || at >= core.length || !/[=:(\[{"'`]/.test(core[at - 1])) return null
    if (body.length < 8 || !keyAt(body, letters)) return null
    return { lead: w.slice(0, at), body, trail: w.slice(at + body.length) }
  }
  const spanFrontW = wordMemo(spanFront)
  const vendorW = wordMemo((w) => VENDOR.test(w))
  const msW = wordMemo((w) => /^ms-/i.test(w))
  const front = (w) => vendorW(w) || msW(w) || spanFrontW(w)
  // a gap a run is read across: blanks, a no-break or ideographic one, a line
  // break, in any length, or a middot or a bullet (one or two, with at most one
  // space each side). The middot is a cut's other spelling as well as a display's
  // own separator; which one it is, is decided by the words on either side —
  // a key's front or a piece that does not read as a word is key material, a
  // word on both sides is prose ("release · notes"), and the cut still has to
  // be key-shaped below
  // (the blank run within a line is not bounded: a key copied out of a column
  // layout keeps the padding its display drew, and the terminal reads across
  // it — the round-31 parity sweep measured "AKIAIOSF         ODNN7EXAMPLE"
  // masked in the log line and printed whole on the card. A gap with a line
  // break in it stays at two characters: the wrapped-line continuation is the
  // line readers' own, and the run reading taking it first wrote two masks
  // where seamMerge extends one ("a covered continuation extends the mask in
  // front", measured on the round-32 suite))
  const spaces = (g) => /^[ \t 　]+$/.test(g) || (/^[ \t 　\r\n]+$/.test(g) && g.length <= 2)
  // a capitalised word ("Qwen3-Max") is a caption, not a piece of a key: two of
  // them either side of a middot are a list ("Qwen3-Max · Qwen3-Coder"), which
  // the card drew as one key before this
  const partsCut = (k, i) => midOf(k) && (front(words[i][0]) || /^[0-9a-f]{12,}/i.test(words[i][0]) || !wordLike(words[i][0]) || !wordLike(words[k][0]))
  // (a middot joined to the head's own front is a cut from the first piece:
  // "Ghp_Abcd1234·Efgh5678" is one key, whatever its pieces would read as
  // alone; the separator is a cut's for a front, not the card's)
  // (a wrapped key's continuation is a piece of the key: a fresh short line
  // — "aa bb 0" and "aa bb 1" in a subprocess's error — is no continuation,
  // and the walk joined four of them across their breaks into one body
  // — round-31 audit, group 3)
  // (a wrapped key's line holds at most two words — "token wJ", then one
  // piece a line; a page's line is a phrase of three or more, "aa bb 0", and
  // its breaks are no continuation)
  const fewWords = (k) => {
    let n = 1
    for (let t = k - 1; t > 0 && n <= 2; t -= 1) {
      if (/[\r\n]/.test(gap(t))) break
      n += 1
    }
    return n
  }
  const runGap = (k, i, run = "") =>
    (sp(k) && (!/[\r\n]/.test(gap(k)) || words[k][0].length >= 4 || (run.length >= 12 && /[0-9A-Z]/.test(run)) || fewWords(k) <= 2)) ||
    partsCut(k, i) ||
    (k === i + 1 && midOf(k) && front(words[i][0]))
  // what a run needs before it can be a key: a letter (or a base64 "=" or a
  // UUID's hyphen), and a digit or both cases beside it. A page of one plain
  // word ("x x x …") has no digit and no capital; a page of numerals
  // ("0 0 0 …") has no letter. Both walks below would read either piece by
  // piece to answer no every time, so one pass up front answers for the whole
  // window and the walk is skipped.
  const nextHas = (re) => {
    const next = new Float64Array(words.length + 1).fill(Infinity)
    for (let i = words.length - 1; i >= 0; i -= 1) next[i] = re.test(words[i][0]) ? i : next[i + 1]
    return next
  }
  const nextLet = nextHas(/[A-Za-z=-]/)
  const nextDig = nextHas(/[0-9]/)
  const nextLow = nextHas(/[a-z]/)
  const nextUp = nextHas(/[A-Z]/)
  const mayRun = (i, n) => nextLet[i] <= i + n && (nextDig[i] <= i + n || (nextLow[i] <= i + n && nextUp[i] <= i + n))
  const out = []
  let from = 0
  for (let i = 0; i < words.length; i += 1) {
    // the gap is the line's own: a wrapped key carries its punctuation and
    // spacing before the break ("eyJ…hLW,\nNyZW…", "eyJ…hLW  \n  NyZW…") or
    // starts its tail behind an indent, and refusing either left eight
    // characters of the signature in plain sight (measured 2026-12-07). A
    // mark the tokenizer kept as a word of its own (",") stands between the
    // halves and is read past. The blanks come before the mark as readily
    // ("eyJ…hLW ,\n…": two masks with only a blank between their kept ends
    // folded to eight — found by the round-3 review, measured 2026-12-08).
    const lineGapRe = /^(?:[ \t]{0,8}[,.;:!?"'’”)\]}]{0,3}[ \t]{0,8})?\r?\n[ \t]{0,8}$/
    // a capitalised piece is a sentence's word only when it is written like
    // one: a vowel and no consonant run a syllable cannot carry. "Failed"
    // and "Please" are prose; "Qrstuv" is the same written shape by its
    // capital alone but no English word runs "Qrst", and it continues a
    // wrapped key — breaking at every capitalised piece kept the fragment
    // out of the mask and folded ten contiguous characters at the seam
    // ("5678Qrstuv", found by the round-3 review, measured 2026-12-08).
    // (the same syllable rule the constant-name reading above uses)
    const proseWord = (w) => /^[A-Z][a-z]{2,}$/.test(w) && wordShaped(w)
    const markOnly = (k) => /^[,.;:!?"'’”)\]}>]+$/.test(words[k][0])
    // the mark can stand as a word of its own with the blanks before it plain
    // spaces ("eyJ…hLW ,\nNyZW…"): the line break is then the next word's gap,
    // and the cluster has to take the pair the way it takes the glued comma —
    // leaving the mark to the run walk started a mask at it, and the next
    // line's cluster re-masked a line already masked, printing one mask's
    // first four beside another's last four ("LWNypeHR" folded eight, found
    // by the round-3 review, measured 2026-12-08)
    const lineGapAt = (k) =>
      lineGapRe.test(gap(k)) ||
      (markOnly(k) && /^[ \t]{1,8}$/.test(gap(k)) && k + 1 < words.length && lineGapRe.test(gap(k + 1)))
    const prev = i > 1 && markOnly(i - 1) ? i - 2 : i - 1
    // the material a cluster needs counted to the first line it would read:
    // with the mark standing as a word, the mark is no material, and a short
    // head ("AbCd1234Ef ,\neyJ…") kept the cluster from its own first line —
    // the head printed whole and ten folded characters stood at its edge
    // (found by the round-3 review, measured 2026-12-08)
    const spanEnd = markOnly(i) && i + 1 < words.length ? end(i + 1) : end(i)
    // a cluster never re-reads a line an earlier mask already covers: its
    // slice would be empty and the mask would print the covered line's own
    // first four characters (see lineGapAt). It still reads the line the
    // earlier mask did not cover: with the covered head skipped the wrapped
    // value's short last line printed whole ("…Ok6y !\nJV_adQssw5c" behind a
    // framed head — found by the round-4 review, measured 2026-12-08), so a
    // covered start masks its continuation from the first line the mask
    // leaves as written
    if (i > 0 && lineGapAt(i) && spanEnd - at(prev) >= 20) {
      // the line's punctuation at the joint is not key material: the cluster
      // is read from the words' own key characters ("eyJ…hLW," ends a line
      // and the comma used to fail the shape question)
      const first = words[prev][0].replace(/[^A-Za-z0-9+/=_.-]+$/, "")
      const covered = at(prev) < from
      let joint = first
      let tail = ""
      let firstTail = -1
      let last = prev
      // a wrapped key reads past two lines too: the cluster takes every
      // continuation whose word keeps the joined value a key. Masking the
      // pieces two at a time left two masks meeting across the line's own
      // mark — four characters of either mask in the clear ("…hwI," +
      // "joxN…" folded to eight, measured 2026-12-07) — so the whole cluster
      // is masked once. A word that stops the joined value from reading as
      // one ends the cluster where the key ends (the key's own prefix keeps
      // reading as a key at every step, and prose does not: "value" after a
      // whole JWT stays the sentence's).
      for (let k = i; k < words.length; k += 1) {
        // a mark between the lines holds no key material and the join does
        // not take it: the word behind it carries the line gap asked below.
        // (a mark inside a line skips here too, and the word behind it is
        // stopped by the same gap check it always was)
        if (markOnly(k)) continue
        if (k > i && !lineGapRe.test(gap(k))) break
        const word = words[k][0]
        // a written word after the line break is the sentence's, not the
        // key's continuation ("Failed" after a long key-shaped word was
        // joined into the mask's own last four; the same word ends the run
        // walk below and the framed join on the other door). A capitalised
        // piece that is no written word ("Qrstuv") falls through to the key
        // question below, which decides by the join — see proseWord
        if (proseWord(word)) break
        const piece = word.replace(/^[^A-Za-z0-9+/=_.-]+/g, "").replace(/[^A-Za-z0-9+/=_.-]+$/, "")
        if (!piece || piece.includes(MASKED)) break
        const next = joint + piece
        if (!MAYKEY(next) || !isKeyWord(next, letters)) break
        joint = next
        tail += piece
        if (firstTail < 0) firstTail = k
        last = k
      }
      if (last > prev) {
        // (when the head's own line is behind an earlier mask the continuation
        // is the covered value's own tail: the mask in front is extended with
        // its last four characters instead of a second mask being started —
        // two masks' kept ends sat four and four across the wrap's indent and
        // folded eight characters of the value in the clear, the seam merge's
        // bridge bound being eight while an eight-space indent is nine (the
        // round-5 review, measured 2026-12-08); the gap text in front of the
        // first continuation word stays as written)
        if (covered) {
          let extended = false
          if (tail.length >= 12) {
            for (let q = out.length - 1; q >= 0 && !extended; q -= 1) {
              const cut = out[q].lastIndexOf("…")
              if (cut < 0) continue
              out[q] = out[q].slice(0, cut + 1) + tail.slice(-4)
              extended = true
            }
          }
          out.push(s.slice(from, at(firstTail)))
          if (!extended) out.push(maskToken(tail))
        } else out.push(s.slice(from, at(prev)), maskToken(joint))
        from = end(last)
        i = last
        continue
      }
    }
    // a character cut: every piece one character ("A K I A …"), or a vendor
    // front cut in two and then one character at a time ("G H P _ 1 2 …").
    const w1 = words[i][0]
    const cutGap = (k) => midOf(k) || sp(k)
    // (a piece behind a frame — the "(ghp" of "(ghp·_·1·…" — is a piece too)
    const w1p = w1.replace(/^[^A-Za-z0-9]+/, "")
    const pieceGap = (k) => (cutGap(k) || onlyMid(k)) && words[k][0].length === 1
    const pieceHead = /^[A-Za-z_]{1,3}$/.test(w1p) || front(keyFrontOfW(w1))
    if ((w1.length === 1 || (pieceHead && i + 1 < words.length && pieceGap(i + 1))) && mayRun(i, 96)) {
      let k = i
      while (k + 1 < words.length && k - i <= 96 && pieceGap(k + 1)) k += 1
      // a mask is not key material: a character cut never runs across one,
      // and joining one made the second pass read a mask and the words round
      // it as a new key ("0a1b…4e5f 012345  abcdefgh·AKIA…" → "0a1b…4e5f…AKIA…")
      const joined = w1p + words.slice(i + 1, k + 1).map((w) => w[0]).join("")
      if (joined.includes(MASKED)) continue
      const capJoined = joined.replace(/[^A-Z0-9]/g, "")
      const rhythmic = /[A-Z][0-9]/.test(capJoined) || /[0-9][A-Z]/.test(capJoined)
      if (
        k > i &&
        // (a front that opens the run is the key's first piece, and a run of
        // one piece after it is the text's "· 4": the cut has two pieces more)
        (w1.length === 1 || k - i >= 2 || !front(keyFrontOfW(w1))) &&
        joined.length >= 20 &&
        ((MAYKEY(joined) && isKeyWord(joined, letters)) || (joined.match(/[A-Za-z0-9]+/g) ?? []).some((r) => keyRun(r, letters))) &&
        (!/^[A-Z0-9]+$/.test(joined) || rhythmic || /^AKIA[0-9A-Z]{16}$/.test(joined))
      ) {
        out.push(s.slice(from, at(i)), maskToken(joined.replace(/[·•∙‧・⋅]/g, "")))
        from = end(k)
        i = k
        continue
      }
    }
    // (a front behind a frame — "key=ghp_…", "(ghp_…" — is a word's start,
    // not a word of prose: the frame itself is the punctuation before it)
    const framedFront = /^[^A-Za-z0-9]+(?:sk-|sk_[a-z]+_|gh[pousr]_|xox[abposr]-|ms-|akia|asia|aida)/i.test(words[i][0])
    // a front split by the wrap itself ("glpa" then "/t-AbCd…"): the two
    // pieces fold back into a front the span list knows, and the key begins at
    // the first — reading the head past it printed the front's own letters
    // beside a mask over the body ("glpa /t-AbCd…XyZ9"). The short lowercase
    // head is not prose for the same reason: nobody writes "glpa" as a word
    // in front of a slashed secret.
    const refrontHead = (() => {
      if (!/^[A-Za-z]{1,5}$/.test(words[i][0]) || i + 1 >= words.length) return false
      if (!/^ +$/.test(gap(i + 1)) || !/^\/{1,3}[A-Za-z]/.test(words[i + 1][0])) return false
      const joined = words[i][0] + "/" + words[i + 1][0]
      const ref = joined.replace(/([A-Za-z])\/{1,3}(?=[A-Za-z])/g, "$1")
      return ref !== joined && (vendorW(ref) || SPAN_FRONT.test(ref)) && isKeyWord(ref, letters)
    })()
    if (startProse(words[i][0]) && !framedFront && !refrontHead) continue
    // two key-shaped words are two keys, and each is masked where it stands —
    // unless the two joined are one key cut once ("ghp_…EfG h9012…")
    // a ModelScope-fronted head followed by a short piece is not a pair: one
    // is the other's own body, and the run reads them as one key
    const msPair = /^ms-/i.test(words[i][0]) && !/^ms-[\x21-\x7e]{11,}$/i.test(words[i][0]) && i + 1 < words.length && words[i + 1][0].length <= 16
    // (two key-shaped pieces joined by a middot are one key's cut — "9f8e7d6c…
    // 7d6c·5b4a…" — and only two joined by a space are two keys)
    const pairOfKeys =
      i + 1 < words.length &&
      !msPair &&
      /^[ \t\u00a0\u3000]+$/.test(gap(i + 1)) &&
      keyAt(words[i][0], letters) &&
      keyAt(words[i + 1][0], letters) &&
      // a front on one of the two is what says they are two values; two bare
      // halves are a cut key read on ("AbCd1234EfGh5678 AbCd1234EfGh5678"
      // was masked apart, and the seam kept "5678ijkl")
      (front(words[i][0]) || front(words[i + 1][0])) &&
      !(front(keyFrontOfW(words[i][0])) && isKeyWord(words[i][0] + words[i + 1][0], letters))
    let j = i
    let last = i
    // the last word the run read into its body: a piece read to keep a key in
    // view is the key's ("…·789·0" lost its last "0"), while a word the run
    // stopped at is not
    let readTo = i
    let mixedCase = words[i][0].length >= 3 && /[a-z]/.test(words[i][0]) && /[A-Z]/.test(words[i][0])
    let body = words[i][0]
    let pieces = [body]
    // the wordyRun question ("every piece is a capitalised word") is kept
    // as pieces are read, not asked of the whole list at every step: with
    // the run cap at a key's length the per-step scan read a page of
    // id-like lines to its square (measured: an 8 KB "abcdef12" page took
    // 3.4 s of cpu, 2.1 s of it in these two scans, found by the round-2
    // review, measured 2026-12-07)
    const pieceKeyy = (w) => front(w) || vendorW(keyFrontOfW(w)) || STEM.test(w) || FRONT_PART.test(w)
    const pieceWordy = (w) => {
      const runs = w.match(/[A-Za-z]+/g) ?? []
      return runs.some((r) => /^[A-Z][a-z]{2,}/.test(r)) && runs.every((r) => (r.match(/[A-Z]/g) ?? []).length <= 2)
    }
    let pieceKeyyAny = pieceKeyy(body)
    let pieceWordyAll = pieceWordy(body)
    // a cut found with the head's own frame carrying key material behind it
    // ("token:AbCd1234 EfGh5678IjKl" reads as one key once the frame name is
    // taken off) is the run's from the head word: the scan below looks for a
    // key word behind a frame word and would have moved the mask's start into
    // the middle of it, printing "AbCd1234" beside a mask over the rest. It
    // only holds when nothing stands between the head and the pieces after it
    // that the run would have to read across: a frame word and a space gap
    // ("AbCd1234 EfGh…") is the value itself cut, and the run is the key's from
    // its head; a slash-led piece ("123e4567 /-e89b-…") is a path's or a
    // wrapped secret's, and the scan below still runs. The head scan also runs
    // when the frame word holds nothing but the frame ("error: ms-QaZx…").
    let frameHead = false
    // a value a frame names is read from behind the frame: the name's letters
    // ("token=", "NickName=[") are not key material, and a key cut by a space
    // behind one was judged on its name's prefix ("token=123e4567-…" never
    // read as the UUID it carries, and the whole second half printed beside a
    // mask that covered four characters on every card door)
    // a quote written as an entity sits between the frame and the value
    // ("token=&#34;123e…", "%22ghp_…"): it is the frame's, not the key's
    const ENT_LEAD = /^(?:&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});|%2[27])/i
    const ENT_TAIL = /(?:&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});|%2[27])$/i
    // (an angle bracket is a frame only when key material follows it: an
    // HTML tag line ("<th>From GitHub</th>…") has none, and reading its tags
    // as frames joined the whole line into one "key")
    const frameCutHere = (() => {
      let at = Math.max(0, ...'=:([{,"\'`'.split("").map((c) => words[i][0].lastIndexOf(c) + 1))
      const lt = words[i][0].lastIndexOf("<") + 1
      if (lt > 0 && /[0-9]/.test(words[i][0].slice(lt, lt + 24))) at = Math.max(at, lt)
      const ent = words[i][0].slice(at).match(ENT_LEAD)
      return at + (ent ? ent[0].length : 0)
    })()
    // a closing quote written as an entity is the frame's, not the key's
    // ("…14174000&#34;" is the UUID's end)
    // (a word that is only the frame — "error:", "NickName=[" — ends at the
    // frame; the key material is the rest of the run, and leaving the frame
    // word in the core made a 40-character value of it: the run failed the
    // length its own name had taken, and the key's second half printed beside
    // the first's mask)
    // (only a frame word that carries key material of its own opens the
    // reading — "token:AbCd1234 EfGh…" — where the name and the value sit in
    // one word. A word that is nothing but the frame ("error:", "note:") has
    // no value inside it: stripping the name there would judge the run by the
    // words after it and begin the mask at the frame word, which swallowed
    // "error:" into the mask and left the key's tail outside it
    // ("error: wJalrXUtnFEMI/K7MDENG/bPxRf iCYEXAMPLEKEY"). The run reading
    // reaches those words from the value's own word instead.)
    const frameInWord = frameValues && frameCutHere > 0 && frameCutHere < words[i][0].length
    const bodyCore = (b) => {
      const c = frameInWord ? words[i][0].slice(frameCutHere) + b.slice(words[i][0].length) : b
      return c.replace(ENT_TAIL, "")
    }
    let shapedBody = false
    // (a run of middots reads on to its cap, and whether a key is there is
    // asked of the body only once its length is a key's: a page of "1·1·1…"
    // answered it at every piece, and read itself to its square)
    let askedAt = 0
    let midKey = false
    // the run's pieces checked as they are read: every piece short enough or a
    // front, and none a word of seven or more letters (wordPieces)
    let okPieces = true
    let wordPieces = false
    // (a run of capitals and digits that reads as a key after one of its words
    // is read whatever it goes on to read: "A A A …" is a page, not a key cut
    // to its cap, and reading it on was a page of the card's budget)
    let found = false
    // a front written the way fronts are ("ghp_", "sk-", "ms-"): an upper-
    // cased vendor id ("AKIA…") is the key itself, and the words after it are
    // the text's — the prose rule below reads them as prose
    // (a middot-joined run is a key cut when the run reads as one whole:
    // "Ghp_Abcd1234·Efgh5678" is one, "file1 · file2 · …" is a list. A run
    // that is not one is read piece by piece from its head.)
    const joinedCut = (() => {
      let t = words[i][0]
      for (let q = i + 1; q < words.length && t.length < 64; q += 1) {
        if (!midOf(q) || words[q][0].length > 16) break
        t += words[q][0]
      }
      return t
    })()
    // (only a middot-joined run is asked: a whitespace run's "whole" reading is
    // the cut loop's own, piece by piece)
    const wholeRun = i + 1 < words.length && midOf(i + 1) && MAYKEY(joinedCut) && isKeyWord(joinedCut, letters)
    const headFront = wholeRun || front(keyFrontOfW(words[i][0])) || STEM.test(words[i][0])
    // a front's body at a key's short length is the terminal's reading
    // ("ms-vqmjh75qa 651i" joins to sixteen and masks there); the run floor
    // below asks twenty, and a ModelScope head's eleven characters are not
    // always what follows the front. The body after the front must be a key's
    // own alphabet with a numeral and no spoken word in it — "sk-preset-
    // 20261031 is a provider id" is a provider id, and "ms-cli 2026.11.9" is
    // a tool and a date. Behind a label the value is judged from its own word.
    const frontDigits = () => {
      if (!headFront) return false
      const rest = body.replace(FRONT_MARK, "")
      if (!rest || rest === body || !/^[A-Za-z0-9+/=_-]+$/.test(rest)) return false
      if (rest.length < 12 || !/\d/.test(rest)) return false
      return !(rest.match(/[a-z]{3,}/g) ?? []).some(wordShaped)
    }
    // (a run built of capitals and digits alone is read on only while it is no
    // key yet: a page of "A A A …" reads as one key's shape at every length)
    // (a run of one- and two-character capitals — "A A A …", a page of them —
    // is read on: there is no word of it to end the run, and reading every
    // one of them was a page of the card's budget)
    // (a head of capitals and digits alone, the first word too: a vendor id
    // is read to its front's end, and a page of short words is not one)
    // (a head that is a vendor front, the first word too, or that carries a
    // digit: a key's pieces after a front are its own)
    let capsy = (headFront || /[0-9]/.test(body)) && /^[A-Z0-9]{1,2}$/.test(body)
    let tinyCaps = capsy
    // a frame's carried fragment that is a plain lower-case word
    // ('{"err":"connect') names a value that begins with prose: the run's
    // "key" is only the case flip at the join with the word after it
    // ("connect"+"ECONNREFUSED"), which is what a key's alternation looks
    // like, and the mask ate the error's own words — round-31 audit,
    // group 3. A fragment with a digit or a capital is the frame's value
    // and is read as before.
    const frameProseWord = (() => {
      if (frameCutHere === 0 || frameCutHere >= words[i][0].length) return false
      const frag = words[i][0].slice(frameCutHere).replace(ENT_LEAD, "").replace(ENT_TAIL, "")
      return frag.length > 3 && wordLike(frag)
    })()
    for (let k = i + 1; mayRun(i, 96) && !pairOfKeys && k < words.length && k - i <= 96 && runGap(k, i, body); k += 1) {
      last = k
      // a run already long enough to be a key is not extended on a guess: 20
      // characters of key material is the floor every reading below asks for.
      // Once a cut is found the run does go on, because the key does — the
      // mask has to cover all of a 32-character digest, not its first 20 —
      // and it stops at a hard cap so a long run of tiny words stays linear.
      // A front-led run is the exception: a fine-grained GitHub PAT runs past
      // ninety characters on its own, and a cap there masked the front and
      // left the rest beside the mask.
      // (96 was this cap, and a bare key wrapped into three or more pieces
      // stopped there: the pieces up to the bound were masked as one and
      // everything behind it was read again — at a 33-column wrap of a JWT
      // the fourth line printed eight characters beside the mask and the
      // fifth printed whole, measured 2026-12-07. The cap is the key length
      // the framed join on the other door uses (4 096), and so is the word
      // count, so the two doors read the same wrap the same way.)
      if (body.length >= 4096 && !(headFront && okPieces)) break
      // (a run that has already read as a key goes on to its cap only over
      // the separator it read it with: a space-joined run that read as one key
      // is read on — "ms-abcd… efgh …" is one key cut by spaces — and a page
      // of "A A A …" is let go)
      // (the tiny-capitals cap is the one below, at each piece read: asking it
      // here as well only made the page of "A A A \u2026" end one piece sooner)
      // (a line break is a gap a run is read across, as it is for a run that
      // has not read a key yet: a found run continued only over plain spaces,
      // and the same key cut one piece per line printed whole on the card)
      if (found && !midOf(k) && !sp(k)) break
      const x = words[k][0]
      // a slash standing on its own between two pieces — "ghp_…678I / jKl…",
      // what a wrapped line leaves — is the cut's own separator: it is taken
      // into the body, and the piece behind it read like any other. Whether
      // the run is a key is still the cut's check below; a path's words are
      // not a key, and the pieces already joined decide that.
      // (and it only ever CONTINUES a run: a run that starts at the slash has
      // no key evidence before it, and "…MnOp / for provider" walked on into
      // the frame word — the slash joining "…MnOp"+"for" made one key-shaped
      // 17-character run and the mask ate the "f". A cut's slash has a piece
      // before it by definition: k > i. And a run that begins right behind a
      // mask's own ellipsis starts on the mask's tail piece — that material
      // is already inside the mask (maskEnd took it), and joining from it put
      // a second mask over the key's other half AND ate the frame word after
      // it; per-word readings still reach that half, as they did before this
      // branch existed.)
      if (k > i && (i === 0 || gap(i) !== MASKED) && sp(k) && /^\/{1,3}/.test(x)) {
        if (/^\/{1,3}$/.test(x)) {
          if (k + 1 < words.length && sp(k + 1)) {
            body += "/"
            pieces.push("/")
            pieceKeyyAny = pieceKeyyAny || pieceKeyy("/")
            pieceWordyAll = pieceWordyAll && pieceWordy("/")
            last = k
          }
          continue
        }
        // (a slash-led piece with three or more components of four letters is
        // a directory tree, not a wrapped key's tail: its slashes are what
        // joined the words, and read away they left one lowercase run that
        // said key — "Bearer /home/user/docs" masked whole on the card while
        // the terminal kept it, as its own PATHY guards do)
        if (/^[\\/]/.test(x) && x.split(/[\\/]/).filter((g) => g.length >= 4).length >= 3) break
        // the slash glued to the next word is the same cut (a wrapped line
        // breaks right before it): "…EfGh /56XyZ9" is one value, and the
        // slashes are the key's own
        body += x
        pieces.push(x)
        pieceKeyyAny = pieceKeyyAny || pieceKeyy(x)
        pieceWordyAll = pieceWordyAll && pieceWordy(x)
        last = k
        readTo = k
        // the run this piece completes is the key's to its end: the cut check
        // below is the same one, and taking the piece without moving `j` left
        // the mask over the front alone ("…glpa…EfGh /56XyZ9]")
        // (a slash standing inside the front — "glpa" / "/t-AbCd…" — is the
        // wrap's, not the key's: the refronted body is what says the run is a
        // key, and the mask still covers the pieces as written)
        const bodyKeyed = (b) => {
          if (b.length < 20 || b.includes(MASKED) || !MAYKEY(b)) return false
          const ref = b.replace(/([A-Za-z])\/{1,3}(?=[A-Za-z])/g, "$1")
          return [b, ref].some((t) => isKeyWord(t, letters) || (t.match(/[A-Za-z0-9]+/g) ?? []).some((r) => keyRun(r, letters)))
        }
        // (the run is judged as the key is, with the head's frame name taken
        // off: "token=123e4567 /-e89b-…" is the whole UUID behind its frame,
        // and read with "token=" in it no reading said yes — the pair printed
        // whole on the card)
        if (bodyKeyed(body) || bodyKeyed(bodyCore(body))) j = k
        continue
      }
      // a lone hyphen is a cut of its own ("ms - 0123"), not a break
      if (!/[A-Za-z0-9]/.test(x) && x !== "-") break
      const mid = midOf(k)
      // the card's own separator ("Qwen3-Max · Qwen3-Coder") joins a list, not
      // pieces of one key: a key cut by middots is a key whose pieces are not
      // captions. A caption piece is read as its own text.
      // (a head that carries a key's front behind a frame — "NickName=[ghp_…"
      // — begins with a capital and a lower-case run like a caption's, and is
      // not one: the run is the key's, and ending it here left the front and
      // its first piece on the card)
      if (
        mid &&
        caption(x) &&
        caption(words[i][0]) &&
        !front(words[i][0]) &&
        !front(keyFrontOfW(words[i][0])) &&
        !/^[0-9a-f]{12,}/i.test(words[i][0])
      )
        break
      mixedCase = mixedCase || (x.length >= 3 && /[a-z]/.test(x) && /[A-Z]/.test(x))
      // the readings below ask for a digit or a mixed-case word in the run, and
      // the key's own front decides the rest: a word of four or more lower-case
      // letters is prose ("sk-User joined the team") unless the run starts at a
      // key's front; a word of one to three is key material only while the run
      // has not yet read as a key ("ms-0123… for provider" keeps its frame)
      // a word of the run's own frame ("see … here", "the key … here"): four
      // letters or more, and nothing else — a word carrying digits or
      // capitals is key material, or a model's name ("Qwen3-Coder")
      // the run starts at a key's front written the way fronts are ("ghp_",
      // "sk-", "ms-"): an upper-cased vendor id ("AKIA…") is the key itself
      const frontHead = (vendorW(words[i][0]) || /^ms-/i.test(words[i][0])) && /^[a-z]/.test(words[i][0])
      // (a piece of exactly four is a piece of a key cut into fours when the
      // run started at a front — "ms-vqmjh 75qa 651i …")
      // a word carrying a lower-case letter and nothing else is prose, wherever
      // the run started ("sk-User joined the team", "ms-foreign-… here"); a
      // piece of a key carries digits or is written in capitals, and a piece
      // of exactly four is a piece of a key cut into fours ("ms-v qmjh 75qa …")
      // (four letters that a key piece follows are a piece of that key:
      // "ms-v qmjh 75qa …" — the piece after it carries a digit or a capital)
      const moreKey = k + 1 < words.length && /[0-9A-Z]/.test(words[k + 1][0])
      // a piece of a key cut after its own front — "ms-0123 4567 89ab cdef" —
      // is read on once the run has already read a key: a piece with no vowel,
      // of hex characters only, a piece the next piece carries (a cut's pieces
      // are its own whether a vowel landed in one — "mno" of "… 012 mno p34"),
      // or one a key-shaped word follows. What is masked is still the cut's own
      // check below.
      const readOn = piecey(x) || moreKey || (k + 1 < words.length && piecey(words[k + 1][0]))
      // (a middot's pieces are read whatever they would read as alone: the
      // separator is a cut's, and "sk-a·nt-a·pi03" is a key)
      // (a run that began at a key's front reads on before it has read a key:
      // "ms-foreign-0123 4567" cut into groups hides a word inside the body,
      // and the front plus a key-shaped piece after it is the evidence)
      // (a lower-case piece is a word only when it is spelled like one: no
      // English word runs four consonants together, and "qrstuv" after a key
      // is the key's tail with a consonant cluster in it — the prose break
      // here kept it out of the mask and folded ten characters at the seam
      // ("…5678 qrstuv", found by the round-3 review, measured 2026-12-08;
      // the same syllable rule proseWord and the framed join use))
      const prose = !mid && /^[a-z]{4,}$/.test(x) && (x.length > 4 || !frontHead || !moreKey) && !(readOn && (headFront || (j > i && MAYKEY(body)))) && !(!wordShaped(x) && isKeyWord(body + x, letters))
      const fronty = front(keyFrontOfW(x)) || STEM.test(x)
      // a word of the run's own text ends it once a cut has been read ("see
      // AKIA… here", "ms-foreign-… for provider"), and before that if the run
      // starts at a key's front
      if (prose && (headFront || j > i)) break
      // a sentence in capitals put down a column at a time ("CHRISTOPHER LEE
      // 2026" with two blanks): the run's pieces are words, not a key's, and
      // a key's long letters piece is joined by a space a display left, not two
      const reads = headFront || fronty
      // (a value behind a frame name is read on over a short lower-case
      // piece once the body already carries key material: a secret printed in
      // two-character groups ("token=wJ al rX … bP xR fi CY …") stopped at
      // "fi", and the rest printed whole while the space-cut spelling was
      // masked to its end)
      if (j > i && !reads && !/[0-9A-Z]/.test(x) && !mid && !(body.length >= 24 && /^[a-z]{1,3}$/.test(x)) && !(frameInWord && MAYKEY(bodyCore(body)))) break
      if (!headFront && prose && (x.length > 4 || !fronty)) break
      // a key that has already read as one ends at a short word ("ms-0123…
      // for provider" keeps its frame): the frame is not part of the mask
      // a short word after a run that already reads as a key ends it ("123e…-…
      // not found", "ms-0123 for provider"), unless it is a piece of the key
      // cut into groups — "ms-01 23 45 67 89 ab …" ("in", "of" are pieces by
      // the same reading; the safe direction is to keep them in the mask)
      const shapedNow = (b) => { tokenShaped.lastIndex = 0; const r = tokenShaped.test(b); tokenShaped.lastIndex = 0; return r }
      if (/^[a-z]{1,3}$/.test(x) && (j > i || (body.length >= 12 && MAYKEY(body) && (isKeyWord(body, letters) || shapedNow(body)))) && !(readOn && (headFront || (j > i && MAYKEY(body))))) break
      // (a middot's pieces are the key's: "9f8e·7d6c·…" is one key whatever
      // case its pieces are written in, and the run goes on to its end)
      if (j === i && body.length >= 4 * RUNCUT) break
      // a capitalised word ("Failed") is the sentence's, not a piece of the
      // run: the lower-case prose rule below never saw it, and once the cap
      // let a run read past ninety-six characters the word was joined into
      // the mask's own last four (found by the round-2 review, measured
      // 2026-12-07; the framed join on the other door has always ended at
      // such a word). The exceptions are the ones the run already knows: a
      // front-led head, a piece carrying its own front, and a key-shaped
      // word behind it ("Authorization: Bearer xoxb-…" — "Bearer" is the
      // frame's word, and the key behind it is the run's).
      // (a capitalised piece that is no written word — "Qrstuv" — is not
      // prose by shape; it falls through to the run's own key questions,
      // which decide by the join, as the cluster above does; see proseWord)
      if (!mid && x.length >= 3 && proseWord(x) && !(headFront || fronty || moreKey)) break
      // a word of four or more lower-case letters inside the run is prose
      // ("sk-User joined the team"), not a piece of a key. A run of exactly
      // four is a piece as readily as a word ("ms-v qmjh 75qa …" is a key cut
      // into fours), so it ends the run only when the run does not start at a
      // key's front
      if (x.length >= 4 && /^[a-z]{4,}$/.test(x) && !/\d/.test(body) && !mid && (x.length > 4 || !frontHead) && !(readOn && headFront)) break
      body += x
      pieces.push(x)
      pieceKeyyAny = pieceKeyyAny || pieceKeyy(x)
      pieceWordyAll = pieceWordyAll && pieceWordy(x)
      readTo = k
      if (!(x.length <= 16 || front(x) || (x.length <= 64 && /\d/.test(x) && /[A-Za-z]/.test(x)) || tailOfW(x) !== x)) okPieces = false
      // (a run of capitals and digits alone can be a key at any length, and is
      // read on: it is the one run that has no digit or case to go on)
      // (a piece of seven or more letters is a word only when it is spelled
      // like one: three letters in a row without a capital. A cut key's piece
      // alternating case every character ("IjKlMnOpQrSt") is not a word, and
      // reading it as one stopped the space-cut run before its own mask)
      // (a run that began at a vendor front is not prose's: "fGhExample" is a
      // cut key's piece beside "ghp_" — the body joined reads as a key the
      // same question every other reading asks — while the frontless run of
      // capitalised words ("Rebecca Deborah Bradford") still ends here)
      if (
        /^[A-Za-z]{7,}$/.test(x) &&
        /[a-z]{3,}/.test(x) &&
        !/^[A-Z]+$/.test(x) &&
        !(letters && MAYKEY(body) && isKeyWord(body, letters) && (headFront || pieces.some((w) => front(w) || vendorW(keyFrontOfW(w))) ||
          // a JWT's last line is base64 of the payload's own words and can be
          // pure letters ("…LWNyZWRlbnRpYWw" is base64 of "-credential"): it
          // read as a word piece and stopped the wrapped run one line short.
          // The three dot-separated segments are a token's spelling; prose
          // has none. The line's own marks are not the token's ("…XVC,\nJ9…"
          // glued a comma to every line), so the shape is asked of the body
          // with its marks taken off
          /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(body.replace(/[^A-Za-z0-9_.-]/g, "")))
      )) {
        wordPieces = true
      }
      // (a word of three or more capitals and digits alone is the key's own
      // piece: "AKIAIOSFODNN" — a page of "A A A …" has none, and a key
      // written without spaces keeps them)
      if (x.length >= 3 && /^[A-Z0-9]+$/.test(x) && /[A-Z][0-9]|[0-9][A-Z]/.test(body + x)) found = true
      capsy = capsy && /^[A-Z0-9]{1,2}$/.test(x)
      // (a page of "A A A …" reads as one key at every length, and is let go
      // after sixteen pieces — no key is cut into that many single capitals)
      if (capsy) tinyCaps += 1
      if (capsy && tinyCaps > 16) break
      // a ModelScope key written down before it was cut: its eleven
      // characters follow ms- at once, and the cut pieces are then read to
      // the end ("ms-vqmjh75qa 651i 9x8x …") however long the head is
      shapedBody = shapedBody || (headFront && letters && /^ms-\w{11}/i.test(body) && !/[\s\u3000]/.test(x))
      // a piece of seven or more letters on its own is a word, not a piece of
      // a key, and a run holding one is text ("Rebecca Deborah Bradford" is
      // mixed case and long enough to read as a key otherwise). A piece of 17
      // a ModelScope-shaped body ("ms-" and eleven characters) is a key the
      // moment it reads as one; the platform's own keys are shorter than the
      // twenty characters the other shapes need
      shapedBody =
        shapedBody ||
        headFront &&
        letters &&
        /^ms-/i.test(body) &&
        /\d/.test(body) &&
        body.length >= 14 &&
        !pieces.some((w) => /^[a-z]{1,3}$/.test(w))
      // (the pieces' join is the body: asked once here, not joined again for
      // every middot piece, which read a page of tiny pieces to its square)
      // (each piece's check is made when it is read — "okPieces" — so a body
      // that is no key of key length costs no second walk over its pieces)
      const mayKey = MAYKEY(body)
      const core = bodyCore(body)
      // the core is a second reading, not a wider one: a value that read as a
      // key whole keeps that answer (the frame's name is part of the word the
      // length and shape arms judge), and the frame behind the cut opens the
      // reading the name had hidden
      // (the length a key is judged under is its own: the frame's name in
      // front of it — "error: --token=" — is not part of the 40 a key is at
      // most, and counting it made a 33-character key read as one of 40. Only
      // the head's own name is taken off, once: stripping every frame mark in
      // a longer run let a line of HTML tags ("<th>From GitHub</th>…") pass
      // the 40-character cap as a four-character "key")
      const keyLen = (t) => {
        const m = /^-{0,2}[A-Za-z][A-Za-z0-9_.-]{0,23}[=:([{"'`<>]/.exec(t)
        return m ? t.length - m[0].length : t.length
      }
      // (the whole body is judged by the length it always had: keyLen is the
      // frame's name taken off, and applying it to a body whose frame word
      // holds no value made "error=ConnectionResetError ModelScope2026" — 40
      // characters with its name — pass the 40-character cap and be masked as
      // one key)
      const bodyKey = (frameInWord && MAYKEY(core) && keyLen(core) < 40 && isKeyWord(core, letters)) || (mayKey && body.replace(/\//g, "").length < 40 && isKeyWord(body, letters))
      // a run whose every piece is a capitalised word is the text's — a list,
      // a sentence, an HTML tag line ("<th>From GitHub</th> <td>Qwen3-Coder
      // </td>") — and not a key cut by spaces: the joined body's case flips at
      // the joins ("From"+"GitHub" is "mG") read as a key's alternation, where
      // a key's flips sit inside its own pieces. One piece that is not a word
      // (a token, a numeral, a fragment) keeps the run readable: "Authorization:
      // Bearer xoxb-1234567890" is two words and a token, and the token is the
      // key's
      // (asked per piece as it is read — pieceKeyyAny/pieceWordyAll above —
      // not of the whole list at every step: the list is the run's and the
      // scan was its square)
      const wordyRun =
        pieces.length >= 2 &&
        // a piece that fronts a key ("sk-ant-api03-…", "ghp_…") is key
        // material however many capitalised words the rest of the piece
        // spells: the guard's join evidence (a case flip at the joins) is only
        // evidence when no piece carries a front — without this exemption a
        // vendor key cut in two whose both halves hold a word
        // ("sk-ant-api03-Eyai1pkJr F_KbwtX9") printed whole on every door
        !pieceKeyyAny &&
        // ...and every piece is spelled like a word: a capitalised word
        // somewhere in it, and no alpha run carrying more than two capitals.
        // A random base62 group ("UxLjOMw", "GdtWRW") is full of capitals
        // inside its runs, where a word ("GitHub") keeps at most a proper
        // noun's one or two
        (pieceWordyAll ||
          // ...or every piece is a written name: a lower-case word inside it,
          // and capitals that are the name's own ("retryFalse", "status200",
          // "codeENOENT"). The run of names joins to a body that flips its
          // case at the joins, which is what a key's body looks like — and the
          // list went out as one mask ('["status200", "retryFalse",
          // "codeENOENT"]' came out '["stat…OENT"]') — round-31 audit, group 3
          pieces.every((p) => namePiece(p)))
      // a page's words and numbers ("aa bb 0 aa bb 1 aa bb 2 aa bb 3") is no
      // key cut: a key's own tiny pieces carry a capital, or one width — a
      // CLI line's fold turned four lines of a subprocess's error into
      // exactly this page — round-31 audit, group 3
      const pageyRun =
        pieces.length >= 4 &&
        pieces.every((p) => p.length <= 3) &&
        body === body.toLowerCase() &&
        !pieces.every((p) => p.length === pieces[0].length) &&
        !PAGEY_FRONT.test(body)
      const cut =
        (body.length >= 20 || shapedBody || digest16(body)) &&
        !body.includes(MASKED) &&
        (okPieces || bodyKey) &&
        !wordyRun &&
        !pageyRun &&
        !frameProseWord &&
        // a piece of seven or more letters is a word, unless it is written in
        // capitals: a vendor key's piece is ("AKIAIOSFOD · NN7EXAMPLE")
        // (a middot's piece is the key's whatever it reads as alone: a list of
        // words with numerals ("file1 · file2 · …") still has to read as one
        // key whole once its middots are read as spaces, and does not)
        !wordPieces &&
        !(mid && !bodyKey) &&
        // a front with a numeral in its body at a key's short length is the
        // terminal's reading ("ms-vqmjh75qa 651i" joins to sixteen and masks
        // there); the run floor above asks twenty, and a ModelScope head's
        // eleven characters are not always what follows the front — round-31
        // parity sweep, the card's leak
        (mayKey && (bodyKey || (core.match(/[A-Za-z0-9]+/g) ?? []).some((r) => keyRun(r, letters)) || frontDigits()))
      // an all-capitals run follows the same rule as the capitals reading
      if (cut) {
        // the same gap a run reads across (see runGap): a space, a no-break or
        // ideographic one, or a line break, up to two; a slash-led piece is not
        // one. (A line break is the wrap a copied value leaves as often as a
        // space is: read as no frame gap, the head scan moved the mask to the
        // word after the frame's short first half, and
        // "token=AbCd1234\nEfGh5678…" printed eight characters beside the
        // mask while the space-spelled cut was masked whole.)
        if (
          frameCutHere > 0 &&
          frameCutHere < words[i][0].length &&
          k >= i + 1 &&
          sp(i + 1) &&
          !/^[\/\\]/.test(words[i + 1][0])
        )
          frameHead = true
        const capRun = body
        if (!(/^[A-Z0-9]+$/.test(capRun) && !/^AKIA[0-9A-Z]{16}$/.test(capRun) && !/[A-Z][0-9]/.test(capRun) && !/[0-9][A-Z]/.test(capRun))) j = k
      }
      // a cut marked by a middot every few characters is a cut, and it goes on
      // to its cap ("ghp_12·34A·bC…" is a key the display drew a piece per
      // middot). It is the run's from its first piece when the head is a
      // key's front ("Ghp_Abcd1234·…": an upper-cased front is one too) — a
      // piece that does not read as a key on its own is still the key's —
      // and only from the cut it found otherwise ("…·p789": the pieces before
      // it are the text's, and the run there reads as one key before the
      // middot)
      // (the key begins at the head, as it does for a front, whatever the
      // middot did with the rest; the run still has to read as one key whole
      // once its middots are read as spaces — "file1 · file2 · …" is a list)
      // (a run of middots reads on to its cap. Without a front of its own, it
      // belongs to the mask once it reads as one key whole once — asked every
      // few characters, since a page of "1·1·1…" answers at every piece and
      // read itself to its square — and from there on to its end.)
      // (a middot every few characters is a cut's spelling, and it goes on to
      // its cap: five middots in a run is no text's "·" separator)
      if (mid && k - i >= 4) midKey = true
      if (mid && body.length >= RUNCUT && !body.includes(MASKED) && mayKey) {
        if (front(words[i][0])) j = k
        else {
          if (!midKey && (askedAt === 0 || body.length - askedAt >= 4)) {
            askedAt = body.length
            midKey = (mayKey && isKeyWord(body, letters)) || (body.match(/[A-Za-z0-9]+/g) ?? []).some((r) => keyRun(r, letters))
          }
          if (midKey) j = k
        }
      }
    }
    if (j === i) {
      continue
    }
    // A sentence that starts with a CamelCase name ("ModelScope has no
    // check-in API.") is text. wordPieces asks the pieces after the head and
    // never the head itself, so the run read the whole sentence into one
    // mask on the card while the CLI kept it as written. The guard asks the
    // whole run: a head of letters with a vowel and at most two capitals,
    // and every piece a word, a short word of letters, or a hyphenated word.
    // Key material carries digits or more case flips, and fails it.
    // (the head may carry a year or a version — "qwen2026",
    // "ModelScope20261031" — and the reading below is proseHead's)
    const head0 = proseHead(words[i][0])
    if (head0 && words.slice(i, j + 1).every((w) => prosePiece(w[0], head0))) {
      continue
    }

    // where the key starts: the run's own head, and the first key-shaped word
    // of a run that begins in a frame ("the key AKIAIOSFODNN 7EXAMPLE"). A
    // word key-shaped on its own and longer than 16 is the whole key
    // ("ghp_…EfG h9012…"), not a front with a second key behind it
    let head = i
    // a run starts at its first word unless that word is only the frame the
    // key was written in ("the ms-…", "no key ghp_"); a word key-shaped on its
    // own ("sk-ant-api03-Eyai1pkJrF") is where the key begins, not the pieces
    // after it
    // (a word in a frame is judged by its own key material: "(ghp_…" is where
    // the key begins, and reading it as a bare "(" moved the head past it)
    // a vendor front at the word's own start is the word's start, braces or not
    const iHead = front(words[i][0]) ? words[i][0] : keyFrontOfW(words[i][0])
    const iFrontAt = keyAt(iHead, letters) && !(letters === false && keyAt(words[i][0], letters))
    // the first piece of a front a display cut one character at a time
    // ("m·s·-·QaZx·…", "m s - LmNo …"), found from the pieces a cut may be
    // read with
    const frontCutAt = (q) => {
      // (the front's first piece can sit behind a frame — "x=m" — and the
      // frame is what prints outside the mask)
      const x = tailOfW(words[q][0]) || words[q][0]
      if (!/^[A-Za-z]{1,2}$/.test(x) || q + 1 >= words.length) return false
      // (the cut is a middot's or a space's: "m·s·-" and "m s -" are the same
      // front)
      const cutGapAt = (t) => MIDDOT_ONLY.test(gap(t)) || (/^[ \t 　]+$/.test(gap(t)) && gap(t).length <= 2)
      if (!cutGapAt(q + 1)) return false
      let k = q
      // (a front cut to letters then the hyphen — "m s -" is "ms-": the hyphen
      // is a piece of its own, and the piece after it is a cell of the body)
      while (k + 1 < words.length && k - q < 8 && cutGapAt(k + 1) && (/^-$/.test(words[k + 1][0]) || words[k + 1][0].length === 1)) k += 1
      const joined = x + words.slice(q + 1, k + 1).map((w) => w[0]).join("")
      if (!/^(?:ms|sk|gh[opusr]|xox[a-z]?|aki|akia|asi|asia|aid|aida)-?$/i.test(joined)) return false
      // and the cells behind the front are the key's, so a page of "a b c" is
      // not read as one: a cell short and key-shaped, or a join of the cells
      // with a digit in it
      const next = words[k + 1]?.[0]
      if (!next) return false
      if (keyAt(next, letters) || /\d/.test(next)) return true
      const cells = []
      for (let t = k + 1; t < words.length && t - k <= 8 && words[t][0].length <= 12; t += 1) cells.push(words[t][0])
      const join = cells.join("")
      return join.length >= 16 && /\d/.test(join) && /[A-Za-z]/.test(join)
    }
    // a head word that itself carries key material (a digit beside letters, and
    // no frame punctuation of its own) is the key's first piece, not the text
    // in front of the key: the scan below looks for the first key word and
    // began the mask after it. A frame word ("the key", "no key ghp_") is not
    // one, and a display's caption ("Qwen3-Max") is left to the scan.
    // (a word in front of a key that opens its own front — "error500 ghp_…" —
    // is the text's, and the scan below still has to run for it)
    const headMatter =
      /[0-9]/.test(words[i][0]) &&
      /[A-Za-z]/.test(words[i][0]) &&
      words[i][0].length >= 6 &&
      !/[=:([{,"'`<>]/.test(words[i][0]) &&
      !(i + 1 < words.length && front(words[i + 1][0]))
    const fcHead = frontCutAt(i)
    // a word that opens one of the span fronts is the key's beginning even
    // when its own rest is shorter than spanFront asks: the cut fell inside
    // the front's body ("glpat-Ab Cd1234…"), and reading the run's head past
    // it printed the front and four characters of the key beside the mask.
    // The run already reads as a key here — a vendor's own word ("sonar_host
    // dashboard") never got this far, because it is no key.
    const spanHead = SPAN_FRONT.test(keyFrontOfW(words[i][0])) && (() => {
      const b = words.slice(i, j + 1).map((w) => w[0]).join("")
      return MAYKEY(b) && (isKeyWord(b, letters) || (b.match(/[A-Za-z0-9]+/g) ?? []).some((r) => keyRun(r, letters)))
    })()
    // a quoted key inside a run that begins at a label ("ETag: W/\"…\";",
    // "token: \"…\"") is the head of its own mask: the label the value was
    // written behind prints as written, and the run's other words — the next
    // header's name, its date — are not this value's. (A run that does not
    // begin at a label keeps the old reading: a cut the chain found before it
    // is the value's.)
    const labelHead = /[:：]$/.test(words[i][0])
    // the mark a label ends on is not a spelling a key's front reads through:
    // a field named for a vendor front ("akia: AKIA…") is a label, and the key
    // begins at the value behind it — the scan below runs for a label word
    // even when its own start reads as a front. round-31 parity sweep, the
    // recorded P3.
    let quotedAt = null
    for (let q = i + 1; q <= j && (!headFront || labelHead) && !frameHead && !headMatter && !refrontHead && !shapedBody && !fcHead && !spanHead && (labelHead || !(iFrontAt || keyAt(words[i][0], letters))); q += 1) {
      if (labelHead) {
        const qq = quotedHeadOf(words[q][0])
        if (qq) {
          head = q
          quotedAt = qq
          break
        }
      }
      // a word carrying a key's front is where the key begins, whatever its
      // body reads as on its own: the scan below took the first piece that
      // looked shaped ("1357WsEd") and began the mask one cell late — the
      // front's own cell went out as the text's
      // (a front cut into one-character pieces — "m·s·-·QaZx·…" — is the
      // front too: its first piece is where the key begins)
      // (a span front whose own rest is shorter than spanFront asks — the cut
      // fell inside the front's body, "glpat- AbCd…" — is the key's beginning
      // here too: the run around it already reads as a key)
      if (front(keyFrontOfW(words[q][0])) || frontCutAt(q) || SPAN_FRONT.test(keyFrontOfW(words[q][0]))) {
        head = q
        break
      }
      const y = tailOfW(words[q][0])
      if (y.length <= 16 && (keyAt(y, letters) || (y.length >= 8 && /\d/.test(y) && /[A-Z]/.test(y)))) {
        head = q
        break
      }
    }
    const hp = words[head][0]
    // the quoted key's mask is its own characters': the marks round it — a
    // header's "W/", the quotes, the semicolon closing the value — are the
    // frame and print as written, and the run's other words are not this
    // value's (round-31 audit, group 3)
    if (quotedAt) {
      out.push(s.slice(from, at(head)), quotedAt.lead, maskToken(quotedAt.body), quotedAt.trail)
      from = end(head)
      i = head
      continue
    }
    // where the key's own text begins in the head word. A word with no frame
    // punctuation that reads as a key is the whole key — a UUID, an ms- key, a
    // slashed secret: the separators inside it are the key's ("123e4567-e89b-…"),
    // and cutting at the last letters-and-digits left most of it in the frame.
    // A frame's punctuation ("key=…", "(…)") hides the key behind it when the
    // frame carries no word of its own; a frame that does ("NickName=[") is
    // read from the word's letters and digits, as before.
    const frameCut = (() => {
      let at = Math.max(0, ...'=:([{,"\'`'.split("").map((c) => hp.lastIndexOf(c) + 1))
      const lt = hp.lastIndexOf("<") + 1
      if (lt > 0 && /[0-9]/.test(hp.slice(lt, lt + 24))) at = Math.max(at, lt)
      const ent = hp.slice(at).match(ENT_LEAD)
      return at + (ent ? ent[0].length : 0)
    })()
    const framed = hp.slice(frameCut)
    const frameWord = /[A-Za-z0-9]{2,}/.test(hp.slice(0, frameCut))
    // a piece of a hex key cut by whitespace — "123e4567-e89b", "9f8e7d6c5b4a3928"
    // — is the key's from its own first character, not from its last
    // letters-and-digits: reading it as a tail began the run at "e89b" and left
    // "123e4567-" on the card (measured: twelve characters of a UUID where the
    // mask allows four). The hex letters are what tells the piece from a date
    // ("2026-11-10" has digits and hyphens but no a–f) and from a word.
    const hexPiece = /^[0-9a-f]+(?:-[0-9a-f]+)*$/i.test(hp) && /\d/.test(hp) && /[a-f]/i.test(hp) && hp.length >= 8
    // the same piece behind a frame's name ("token=123e4567-e89b-…"): the
    // name's letters made the word a framed one, and the head was then read
    // from its last letters and digits — the run began at "…4266" and the rest
    // of the key printed beside a mask that covered four characters, on the
    // card and on the host's log line. A UUID read from its own start joins
    // across the space it was cut at.
    const hexFramed = /^[0-9a-f]+(?:-[0-9a-f]+)*$/i.test(framed) && /\d/.test(framed) && /[a-f]/i.test(framed) && framed.length >= 8
    // a framed value that is key material on its own ("token=wJalrXUtnFEMI/
    // K7MDENG/bPxRfi") begins where the frame ends: read from its last letters
    // and digits, the join across a space began at that half only, and the
    // card and the host's log line printed eight body characters of an AWS
    // secret beside the mask. A path keeps its shape: the slashes alone are
    // not enough, the piece has to carry a capital and a lower-case letter, be
    // key-alphabet only, and stand behind a frame's punctuation.
    const framedKey =
      frameCut > 0 && framed.length >= 12 && /^[A-Za-z0-9+/=_.-]+$/.test(framed) && /[/=+_.-]/.test(framed) && /[A-Z]/.test(framed) && /[a-z]/.test(framed)
    // ...and a run whose first piece is key material only with the piece after
    // it — an AWS secret wrapped before its last slash piece
    // ("wJalrXUtnFEMI/K7MDENG /bPxRfi…") — begins at its own first character:
    // the piece's tail began the mask at the wrap and the front stayed as
    // written. A path's own first piece is not key material at any length.
    const slashHead =
      frameCut === 0 && head === i && /\//.test(hp) && !PATHY.test(hp) && !/^[\\/]/.test(hp) && MAYKEY(body) && isKeyWord(body, letters)
    // a vendor front the display cut across a space ("github_pa t_AbCd…")
    // is the key's front whole: the head word is the key's first piece, not
    // a frame with a body behind it (round-31 audit, group 3)
    const frontAcross =
      head === i &&
      head + 1 <= j &&
      /^[ \t\u00a0\u3000]+$/.test(gap(head + 1)) &&
      FRONT_AT_JOIN.test(hp + words[head + 1][0])
    const ht = framedKey
      ? framed
      : frameCut === 0 && (keyAt(hp, letters) || hexPiece)
        ? hp
        : slashHead || frontAcross
          ? hp
          : hp.match(FRONT_IN)?.[0] ??
            (hexFramed ? framed : frameCut > 0 && !frameWord && keyAt(framed, letters) ? framed : tailOfW(hp) || hp)
    const hf = hp.slice(0, hp.length - ht.length)
    // the head is a stem of a front the run goes on with ("ms", "sk", "ms-":
    // the key begins at the stem), and its hyphen is the front's own
    // (a word that only starts a front — "(gh", "xa" of "xoxb-" — is one too)
    const stem = head === i && headFront && !front(hp) && !STEM.test(hp) && /^-*$/.test(hf) && FRONT_PART.test(hf)
    // the separators the key was cut by stay inside the mask (a digest is one
    // key, "9f8e·7d6c·…" as much as "9f8e 7d6c …"), but a middot or bullet
    // that is the card's own separator does not ("Qwen3-Max · 调用返还").
    // A run that begins in a frame ("ms-a 1A1…") starts at its head
    let rest = words.slice(head + 1, j + 1).map((w) => w[0])
    // a word after a middot that the run picked up only to keep reading is the
    // text's ("AKIA… · 4 次"): the mask stops at the last piece the key needed
    // (a head that is the text's last word has no word after it to read)
    // (the trim belongs to the card's own separator, "·" with a space on one
    // side: a bare middot is a cut's spelling and its pieces are the key's,
    // "12·3e·45·…·40·00" — trimming a piece dropped "00" from the mask and
    // left the head covering only the first piece)
    if (head + 1 < words.length && midOf(head + 1) && /^[ \t\u00a0\u3000]/.test(gap(head + 1))) {
      const endsText = s.slice(end(j)).trim() === ""
      // (a caption after a spaced middot is the card's own separator's next
      // entry — "Qwen3-Max · Qwen3-Coder", "qwen3-max · qwen3-max": a model's
      // name is no piece of a key, and the run is where it was)
      const text = (w) => caption(w) || (!endsText && w.length <= 2)
      // (every piece of the run must be read up to it, and the run still has
      /* eslint-disable-next-line no-irregular-whitespace */
      // to read as a key whole: "file1 · file2 · file3 · file4" is a list)
      while (rest.length > 1 && rest[rest.length - 1].length <= 4 && !isKeyWord([ht, ...rest].join(""), letters) && (text(rest[rest.length - 1]) || !isKeyWord(words.slice(i, j + 1).map((w) => w[0]).join(""), letters))) rest = rest.slice(0, -1)
      while (!endsText && rest.length > 0 && rest[rest.length - 1].length <= 2) rest = rest.slice(0, -1)
    }
    // a hyphen the cut left on the front's end ("ms-" then "0123") is the
    // front's own, and the key may begin with it
    if (stem && /^-$/.test(rest[0] ?? "")) rest[0] = ht + "-"
    const run = stem ? rest : [ht, ...rest]
    // the frame's closing punctuation is the frame's ("(ghp_…7890)", not
    // "(ghp_…90)"): the mask's last four characters are the key's own
    let whole = rest.length === words.slice(head + 1, j + 1).length
    // the run's last words can be the key's even when they added no shape of
    // their own ("…·789·0"): what the run read is masked. The mask is the
    // run's to its end — key-shaped from the head's own material ("ghp_") or
    // long enough to be a key — and the frame the run read past ("· 4 次") is
    // trimmed below. (A mask whose first twenty characters read as a key stops
    // at the cut it found; one that reads only at length is a piece that was
    // joined, and the pieces after it are the key's.)
    const head20 = ([ht, ...rest].join("").match(/[A-Za-z0-9]+/g) ?? []).some((r) => keyRun(r.length > 20 ? r.slice(0, 20) : r, letters))
    const long20 = [ht, ...rest].join("").length >= 20
    if (whole && readTo > j && !(head20 && long20) && isKeyWord([ht, ...rest].join(""), letters) && !/^[a-z]{3,}$/.test(words[readTo][0])) {
      rest = words.slice(head + 1, readTo + 1).map((w) => w[0])
      whole = rest.length === words.slice(head + 1, readTo + 1).length
    }
    // a middot-joined run of the head's own front is the key through every
    // piece it read ("Ghp_Abcd1234·Efgh5678·…"): the pieces are the key's, and
    // none of them is the text's. It still has to read as a key once whole —
    // seventeen characters of a word and a numeral ("file1·file2·file3",
    // "AKIA… · 4") is a list, not a key cut, and is read piece by piece.
    // The run stopped at is kept out of the mask: a word after a middot is the
    // text's. (A middot without a space is a cut's, and takes the last piece.)
    // (what the run read, its middots read as spaces: "file1 · file2 · …" is
    // a list of words with numerals, and together they read as a key)
    const fronted = headFront && run.length > 1 && midOf(head + 1) && wholeRun
    // (the head is the key's front even when the run began at a word in front
    // of it — "error: ms-QaZx•1357…" — and the run from the head reads as one
    // key whole: the pieces after the front are the key's, not the text's)
    const headLed = !fronted && run.length > 1 && front(keyFrontOfW(run[0])) && midOf(head + 1) && run.join("").length >= 20 && isKeyWord(run.join(""), letters)
    if (fronted || headLed) whole = readTo === j
    let tailP = ""
    if (whole && run.length > 0) {
      // the frame's marks at the run's end come off in the order they were
      // written, not in a fixed one: "…3456)&#34;" ends with the entity and
      // "…3456&#34;)" with the bracket, and gluing entity-first turned the
      // second into "&#34;)" — a closing mark reordered on the card
      const lastPiece = run[run.length - 1]
      let keep = lastPiece.length
      for (;;) {
        const head = lastPiece.slice(0, keep)
        const m = head.match(ENT_TAIL) ?? head.match(/[^A-Za-z0-9_+/=\-]+$/)
        if (!m || m[0].length === 0 || m[0].length >= keep) break
        keep -= m[0].length
      }
      const tail = lastPiece.slice(keep)
      if (tail && tail !== lastPiece) {
        tailP = tail
        run[run.length - 1] = lastPiece.slice(0, keep)
      }
    }
    // (a cut can leave a bare hyphen as a piece, "ms- 0123": dropped)
    // (a run of the head's own front keeps its cut's middots only when it is
    // one key whole: a mask over a list of pieces was "…" among the text's)
    // (a middot-joined run keeps its cut's middots only when it is one key
    // whole: a mask over a list of pieces was "\u2026" among the text's)
    const keepSep = !fronted && run.every((w) => /^\w+$/.test(w))
    const joinedRun = run.join("")
    // a mask inside the run is the text's own masking, not key material: the
    // second pass over "0a1b…4e5f 012345  abcdefgh·AKIA…" joined the mask and
    // the words round it into a new "key". A run that spans one is left as
    // written (the words inside it keep whatever reading they had).
    if (joinedRun.includes(MASKED)) {
      out.push(s.slice(from, end(head)))
      from = end(head)
      continue
    }
    const keyText = joinedRun.replace(keepSep ? /[·•∙‧・⋅]/g : /$^/g, "").replace(/^-+/, "")
    // a value behind a label is judged by the strength of its own body: the
    // label's characters and the value's front are not the value's own key
    // material ("abcdef12: ghp_AbCdEfGhIjKl" is a twelve-character body, and
    // the terminal leaves it as written). A value that reaches a key's floor
    // without its front still masks, and a body carrying a numeral is no
    // letter-only body a key's floor is asked of ("Bearer xoxb-1234567890"
    // stays masked) — round-31 parity sweep, the recorded P3
    if (head > i && labelHead && frontLed(ht) && !/\d/.test(keyText) && !frontedValueKey(keyText)) continue
    // (a folder path is no key head: "token、2024/SomeFolderName end" only read
    // as a key once the sentence's word behind the path was glued to its last
    // name, and the path's own components are written names with no digit
    // among them — the terminal keeps the line, and this reading does too)
    if (folderPath(hp) && !/[0-9]/.test(ht) && rest.length > 0 && rest.every((w) => /^[a-z]{2,}$/.test(w.replace(/[^A-Za-z0-9]+$/g, "")))) continue
    if (rest.some(folderTree) || folderFused(hf + keyText)) continue
    // a run that opens on a field's mark, or on an ordinary word, is not one key
    // cut into pieces: the name is the sentence's and the mask belongs to the
    // value behind it. Joining them spent the mask's four leading characters on
    // the name and printed "toke…MnOp" for "token: AbCdEfGh1234IjKlMnOp" and
    // "Bear…DENG" for "Bearer wJalrXUtnFEMI/K7MDENG", which is where the two
    // doors disagreed. A head carrying key material ("AbCd1234Ef" beside its
    // second half) is neither of those two shapes and still joins.
    const headNamed = head === i && rest.length > 0 &&
      (/[A-Za-z][A-Za-z0-9_-]*[:：=]+$/.test(hp) || /^[A-Z][a-z]{2,}$/.test(hp.replace(/[:：=]+$/, "")))
    if (headNamed) {
      out.push(s.slice(from, at(i + 1)), maskToken(rest.join("").replace(/^-+/, "")), tailP)
      from = whole ? end(j) : end(head + Math.max(rest.length, 0))
      i = j
      continue
    }
    out.push(s.slice(from, at(head)), hf, maskToken(keyText), tailP)
    // the mask ends at the last piece it kept; a word after a middot that the
    // run read past is text, and stays as written ("… · 4 次")
    from = whole ? end(j) : end(head + Math.max(rest.length, 0))
    i = j
  }
  return out.join("") + s.slice(from)
}

// keyShaped catches a key this plugin does not hold. tokenShaped knows only
// the ms- prefix, so a server — or a proxy in front of it — that echoes
// another vendor's credential into a message or a ledger title put it on the
// card whole. Measured before this was written: 34 of the 40 characters of a
// ghp_ token, all 20 of an AWS access-key id, all 32 of a hex digest. The
// card's promise is that a key never reaches it, and a key of somebody else's
// is still somebody's key.
//
// The shape rules are the ones bin/sync.mjs applies to a typed value, so the
// two halves of this tool agree about what "looks like a key" means: a run of
// 16+ characters mixing cases, 32+ mixing digits and letters, 16+ carrying
// digits and capitals, 16+ of hex holding both a letter and a digit; a UUID;
// and a word whose own separators cut it into pieces none of which is over the
// floor but which together are — a key written as nUJqxrpd9Bc7-GvG7J--o… or
// AbCdEfGh.IjKlMnOp… (measured on the card before that arm was added: all 34
// of the first, all 35 of the second). A word does not qualify — which is what
// keeps "Daily check-in", a model tier or a rule_key readable on the card.
const RUN = /[A-Za-z0-9]+/g
// the characters a key's word can be built from; punctuation outside this set is
// the frame around it ("…", a trailing full stop, a comma)
const IDCH = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=_.-")
// a digest or a key's hex half written in groups joined back: 16+ hex
// characters with a letter among the digits. The cut readings' 20-character
// floor is for a key's own length; a 16-character digest is one already
const digest16 = (b) => b.length >= 16 && /^[0-9a-f]+$/i.test(b) && /\d/.test(b) && /[a-f]/i.test(b)
const keyRun = (r, letters = true) =>
  // (a product name with its build number is a name here too:
  // "ModelScope20261031" reads as a mixed-case run beside a numeral, and the
  // caption guard in isKeyWord never saw it because this arm answers first)
  !/^[A-Z][a-z]{2,}(?:[A-Z][a-z]{2,})+\d{4,8}$/.test(r) &&
  ((letters && r.length >= 16 && /[a-z]/.test(r) && /[A-Z]/.test(r)) ||
  (r.length >= 32 && /\d/.test(r) && /[A-Za-z]/.test(r)) ||
  // (a nickname is judged without the case-mix arms — WangXiaoming2026 is a
  // word — but an all-caps id with a digit in it is still a key, and it is the
  // only shape those arms would have caught that the others do not)
  (r.length >= 16 && /\d/.test(r) && /[A-Z]/.test(r) && (letters || r === r.toUpperCase())) ||
  // 16+ of hex with both a letter and a digit in it: a digest, a session id, a
  // fragment of a key. Not a word (abcdefgh… carries letters that are not hex,
  // modelscope20261031 carries more than hex), and not a number
  (r.length >= 16 && /^[0-9a-fA-F]+$/.test(r) && /\d/.test(r) && /[a-fA-F]/.test(r)))
// a field that names a credential: a value of capitalised words behind it is
// still the secret (a passphrase), and keeps the mask. The test is a substring
// one on purpose — "providerKey", "clientSecret", "apiToken" all name one, and
// a field this reading does not know ("monkey") errs toward the mask
const CRED_NAME = /(?:token|key|secret|pass|auth|credential|session|sig)/i
// a run of capitalised words ("calculateMonthlyInvoiceTotal",
// "InventoryReconciliationService") is a method or a class name, not key
// material: every hump is a word of three letters or more with a vowel in it,
// the run carries no digit, and nothing but lower-case words stands between
// the humps. A key's case flips inside short groups ("AbCdEfGh"), and a
// product name with a build number is the existing exclusion's
const wordyCamel = (r) => {
  if (!/^[A-Za-z]+$/.test(r) || !/[A-Z]/.test(r)) return false
  const humps = r.match(/[A-Z][a-z]{2,}/g) ?? []
  if (humps.length < 2 || !humps.every((h) => /[aeiouy]/i.test(h))) return false
  return /^[a-z]*$/.test(r.replace(/[A-Z][a-z]{2,}/g, ""))
}

// a name a person wrote: a word, a camel run of words, such a name with a year
// glued on, or a bare year on its own
const folderName = (g) =>
  /^\d{1,4}$/.test(g) ||
  /^[a-z]{3,}$/.test(g) ||
  wordyCamel(g) ||
  (/^[A-Za-z]+$/.test(g) && (g.match(/[A-Z]/g) ?? []).length <= 2 && /[a-z]{3,}/.test(g) && /[aeiouy]/i.test(g) && !/[^aeiouy]{4,}/i.test(g)) ||
  (() => {
    const m = /^([A-Za-z]+)(\d{1,4})$/.exec(g)
    return m !== null && wordyCamel(m[1])
  })()
// a folder tree: every slash component one of those names, a bare year included. A
// component carrying a digit inside it is key material ("K7MDENG", "version1",
// "AbCdEfGh123456"), so a slashed secret never reads this way. Unlike the terminal's
// version this one does not hold a numeral-led tree back, because declining a
// reading here is not the end of the question: the word pass still reads the value
// on its own and masks it ("2024/SomeFolderName" and "key=2024/SomeFolderName" stay
// masked on all six doors), while the join readings mask whatever they glue round
// it, which is what made the card eat a field's name and the next word with it.
// The terminal asks the same question of its framed join (bin/sync.mjs'
// folderTree); the card asks it of the body its own readers produced, glue and
// all (folderFused below).
const folderTree = (b) => {
  const segs = b.split("/").filter((g) => g !== "")
  return segs.length >= 2 && segs.every(folderName)
}
// the same tree as a reader sees it: one may glue the field's name in front of the
// path ("token:MyDirectory/SomeFolderName2024") or leave the sentence's word
// stuck behind it ("MyDirectory/SomeFolderName2024end"), and the tree under that
// glue is still the tree
const folderFused = (b) => {
  const x = b.replace(/^[^A-Za-z0-9/]+/, "").replace(/[^A-Za-z0-9/]+$/, "")
  if (folderTree(x)) return true
  for (let k = 1; k < x.length; k += 1) {
    if (!/[A-Z]/.test(x[k]) || !/^[A-Za-z][A-Za-z0-9_]*[:：=＝;，、]?$/.test(x.slice(0, k))) continue
    if (folderTree(x.slice(k))) return true
  }
  const tailRun = (/[a-z]+$/.exec(x)?.[0] ?? "").length
  for (let m = 2; m <= tailRun; m += 1) if (folderTree(x.slice(0, x.length - m))) return true
  return false
}
// a folder path is a path, not a key cut by slashes: every component reads as
// a written name (a year-like numeral, a camel run of words, or a plain
// lowercase word). A component carrying a digit inside a name fails the test,
// so a slashed secret ("wJalrXUtnFEMI/K7MDENG/bPxRfi…") keeps its reading.
const folderPath = (b) => {
  if (!b.includes("/")) return false
  const segs = b.split("/").filter((g) => g !== "")
  return segs.length >= 2 && segs.every((g) => /^\d{1,4}$/.test(g) || wordyCamel(g) || /^[a-z]{3,}$/.test(g))
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// slashUuid is a UUID whose line was wrapped inside one of its groups and the
// display wrote the hyphen it was cut at as a slash ("123e4567-e89 /b-12d3-
// a456-426614174000"). The test is made group by group rather than with one
// pattern over the whole word: a nested quantifier over hex groups backtracked
// for minutes on a long run of hyphens. Every group is hex of one to four,
// there is exactly one slash (or the space-and-slash the wrap writes), and the
// groups together make the UUID's 32 characters across five hyphens.
const slashUuid = (w) => {
  // the frame's closing mark glued to the last group ("…4000]", "…4000)") is
  // the frame's: the UUID is what stands in front of it
  const core = w.replace(/[^A-Za-z0-9\/-]+$/, "")
  if (!/^[0-9a-f \/-]+$/i.test(core)) return false
  const bare = core.replace(/ +/g, "")
  if (!bare.includes("/")) return false
  const parts = bare.split("/")
  if (parts.length !== 2) return false
  // (the group test carries /i like the outer one: an upper-cased UUID is
  // the same UUID, and a test that folded only the outer read left
  // "123E4567-E89/B-12D3-…" whole while its lower-case form was masked)
  if (!parts.every((p) => /^-?[0-9a-f]{1,12}(?:-[0-9a-f]{1,12})*-?$/i.test(p))) return false
  if (compact(bare).length !== 32) return false
  const groups = bare.split(/[-/]/).filter((g) => g !== "")
  return groups.length >= 5 && groups.length <= 9 && groups.every((g) => g.length <= 12)
}
const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
// under 12 characters there is no key to hide and maskToken would have to
// print "…" for what is only a short word
const PATHY = /^(?:[~/.]|[A-Za-z]:[\\/]|\\\\)/
const compact = (w) => w.replace(/[^A-Za-z0-9]/g, "")
const splitDigest = (w, c) => {
  const pieces = w.match(RUN) ?? []
  // a hex digest cut into short groups by a display's mark or a log's
  // separators ("9f8e:7d6c:5b4a:…:b1a0", 8 groups of 4): no run is long, and
  // the arm below never saw it. The compact being all hex is what keeps a
  // version string ("Qwen3-Max-…) and a sentence's punctuation out: a key's
  // own characters are a-f and digits in this shape
  if (
    c.length >= 32 &&
    /^[0-9a-f]+$/i.test(c) &&
    /\d/.test(c) &&
    pieces.length >= 5 &&
    pieces.every((r) => r.length >= 2 && r.length <= 12)
  ) return true
  return (
    c.length >= 32 &&
    /\d/.test(c) &&
    /[A-Za-z]/.test(c) &&
    pieces.some((r) => r.length >= 12) &&
    pieces.every((r) => r.length < 32) &&
    // a line of JSON is not a value cut by separators: its compact is the
    // line's own words and numbers joined ("levelinfotime1734566400000msg…
    // checkin"), and the arm took the whole log line for a key (round-31
    // audit, group 3). Structure punctuation — a quote, a comma, a brace, a
    // semicolon — is no separator a key was cut by ("Authorization: Bearer
    // xoxb-1234567890" has none and keeps its reading). A URI's own marks are
    // not either: a query's "?", an "&", an at sign and a "%" escape put a
    // mailto line's words and numbers into that compact and masked it whole
    // ("mail…ment").
    !/["{},;\[\]?@&%]/.test(w)
  )
}
// a short key carried the base64 symbols + and = as part of its body
// (AbCdEfGh+IjKlMnOp, dGhpc2lzYQ==). The [+=] arm that used to run here masked
// a server's retry=true and an id=12345 with them; this arm keeps the symbols
// but demands one of them in a whole word that is at least 12 characters of the
// key alphabet. retry=true and id=1234567890 carry a bare =, code=ENOENT
// neither, and none of them is masked. The ends are stripped by the same
// alphabet — a card can put a full stop after the word, and a dot is not part
// of a base64 body even though IDCH keeps it for a path or a version
const B64CH = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=_-")
const stripB64 = (w) => {
  let a = 0
  while (a < w.length && !B64CH.has(w[a])) a += 1
  let b = w.length
  while (b > a && !B64CH.has(w[b - 1])) b -= 1
  return w.slice(a, b)
}
const base64y = (w) => {
  const c = stripB64(w)
  if (c.length < 12 || !/^[A-Za-z0-9+/=_-]+$/.test(c)) return false
  // a trailing = is base64 padding on its own. A + inside is the other sign,
  // but only beside a case mix: a phrase of lowercase words (foo+bar+baz+qux),
  // arithmetic and a phone number (+1-555-123-4567, 1+2+3+4+5) carry one too.
  // A generated key mixes cases; digits alone do not make it one
  if (c.endsWith("=")) return true
  // an internal == is base64 padding written before an appended body
  // ("dGhpc2lzYQ==AbCdEf12"): a generated key's own tail, not a phrase's
  if (c.includes("==")) return true
  return c.includes("+") && /[a-z]/.test(c) && /[A-Z]/.test(c)
}
// a word cut up by - _ . into pieces each under the run floor is one key when
// it flips case inside itself at least twice: a key does (AbCdEfGh.IjKlMnOp…,
// nUJqxrpd9Bc7-GvG7J--o…), and so does a vendor key whose front is lowercase
// words — sk-ant-api03-Eyai1pkJrF_Kbwt flips at Ey and at Kw. A name
// capitalises each piece and stops: MyProvider-Prod-Edition-2026 and
// Qwen3-Coder-480B-A35B-Instruct each flip at most once. Counting flips, not
// flipping pieces, is what keeps the vendor key (one flipping piece) from
// being lost
const alternates = (w) => (w.match(/[a-z][A-Z]/g) ?? []).length >= 2
// A slice of a generated key can be handed back with no known key to compare
// against — "no key 5gli9zadx8zg9jez for provider" from a host whose
// getAuth failed — and a 12–15-character lowercase run has no case mix, no
// digit by shape alone and no length floor to catch it. Its letters do not
// read as a word: a run of them has few vowels (usually none), letters and
// digits alternate, or digits make up much of it. A real word — "modelscope",
// "workbuddy", "trae-global" — carries vowels; a long provider id with a date
// in it sits under the length floor. The band is narrow on purpose: 40 and
// over is the other shapes' business, and under 12 the fragments a legitimate
// message carries (a version, a rule id) are short enough to stay.
const VOWELS = /[aeiouy]/g
const randomish = (r) => {
  if (r.length < 12 || r.length > 40 || !/[a-z]/.test(r)) return false
  // a short letter lead and then nothing but digits is a build number or a
  // serial (the CLI randomish has kept this shape since round 32; a
  // generated key spreads its letters through the run)
  if (/^[a-z]{1,3}\d{8,}$/.test(r)) return false
  if ((r.match(VOWELS) ?? []).length / r.length >= 0.2) return false
  const digits = (r.match(/\d/g) ?? []).length
  const transitions = (r.match(/[a-z][0-9]|[0-9][a-z]/g) ?? []).length
  return transitions >= 2 || digits >= 4
}
// (a run whose every piece is a word with a numeral — "file1file2file3…" — is
// a list: no key's word is a word, and a middot run of them was asked at every
// piece)
// (the pieces are lower-case words: a camel-cased body in groups
// ("LmNo2468PqRs1357…") is a key's, and the list this rejects is a run of
// ordinary words with numerals — "file1file2file3")
const LISTY = /^(?:[a-z]+\d+)+$/
// a list's pieces have to read as words: "file1file2file3" is a list of
// words with numerals, and "q19jry150l16" is a key whose groups happen to end
// in digits ("jry" carries no vowel a word would)
const listy = (w) => {
  if (!LISTY.test(w)) return false
  const runs = w.split(/\d+/)
  return runs.some((p) => p.length >= 3) && runs.every((p) => p.length < 3 || /[aeiou]/.test(p))
}
// The vendor fronts the CLI reads as evidence on their own, unanchored (a key
// can sit behind a frame or inside a URL). The span runs over key characters;
// what it stops at is whitespace or a character no key carries.
const VSPAN = /(?:sk_(?:live|test)_|sk-ant-|sk-proj-|sk-|gh[pousr]_|github_pat_|xox[abposr]-|akia|asia|aida|aiza|aliyun|ms-|(?:glpat-|gr1348id-|rtg-yr25fp-|ya29\.|atlassian[-_]|dop_v1_|figd-|glsa[-_]|tfpat[-_]|shpat[-_]|rc_token_|sonar_|pypi-)|sg\.|xapp-)[\p{L}\p{N}\p{M}_+\/=.\-\\]*/iu
// the front table of VSPAN, anchored, for asking how long a front is: a
// path's folder reading keeps short fronts ("ghp_", "ms-") and masks long
// ones ("sk_live_", "glpat-")
const VFRONT = /^(?:sk_(?:live|test)_|sk-ant-|sk-proj-|sk-|gh[pousr]_|github_pat_|xox[abposr]-|akia|asia|aida|aiza|aliyun|ms-|(?:glpat-|gr1348id-|rtg-yr25fp-|ya29\.|atlassian[-_]|dop_v1_|figd-|glsa[-_]|tfpat[-_]|shpat[-_]|rc_token_|sonar_|pypi-)|sg\.|xapp-)/i
// vendorSpanOf is the CLI's test, word for word where it can be: the body
// behind a vendor's front has to read as key material, not as a name's words.
// What it returns is the key's own span — from the front to the last key
// character — so a frame or a word in front of it ("key=…", "no key \"…\"")
// keeps as printed. A path keeps its shape (install.md: /tmp/ghp_16C7… leaves the
// folder readable), so a value that starts like a path is not read here either.
const vendorSpanOf = (w) => {
  const m = VSPAN.exec(w)
  if (!m) return null
  if (PATHY.test(w) || /^[\\/]/.test(w)) {
    // a key at the end of a path is still a key, and only the folders the
    // install.md promises to keep the reading away: a span that starts its own
    // path segment and whose front carries four letters of its own — its
    // front plus the four the mask keeps already make eight after folding
    // ("glpat-AbCd…" folds to "glpatabcd") — is masked from the front. A short
    // front ("ghp_16C7…", "ms-…") keeps the folder reading, because what the
    // mask leaves of a four-letter front can never make eight on its own.
    // The front is the whole vendor front, not its first piece ("sk_live_" is
    // six letters, "sk-ant-" five; judging "sk" alone kept them as folders and
    // printed ten contiguous characters of the key beside the mask, measured
    // 2026-12-06), and "sg." is read whatever its two letters: SendGrid's body
    // dots cut it into masks that meet with the seam in the clear
    const atSeg = m.index === 0 || /[\\/]/.test(w[m.index - 1])
    const front = (m[0].match(VFRONT) ?? [m[0].split(/[-_.\/]/)[0]])[0]
    const long = /^sg\./i.test(front) || front.replace(/[^A-Za-z0-9]/g, "").length >= 4
    if (!atSeg || !long) return null
  }
  let span = m[0]
  // a colon inside a key ("sk-2OHPYFCORWVX0:MR0MACVP0D7Z", "ms-jr5cd8:q4x0a65…")
  // is not in VSPAN's alphabet — it frames a value more often than it joins one
  // — and the span stopped at it. The tail is the key's when the two halves
  // together read as one: a scheme ("https:") and a time ("12:30") have no
  // key-shaped whole behind the colon.
  // (the span's own end, not its length: the front may start inside a larger
  // word — "key=sk-2OHPYFCORWVX0:MR0MACVP0D7Z" — and slicing by the length read
  // from the word's start took "YFCORWVX0:" for the tail and kept the colon)
  const after = w.slice(m.index + span.length)
  if (after.startsWith(":")) {
    // the tail runs over the key's own colons too ("AKIA…:…:…:…" is one key):
    // stopping at the second one left the rest as written, since the span
    // covers only what it matched
    const tail = after.slice(1).match(/^[A-Za-z0-9_+\/=.:-]*/)[0].replace(/[^A-Za-z0-9]+$/, "")
    const body = span.slice(span.search(/[-_]/) + 1) + tail
    // (a short tail is the key's too — "AKIAIOSFOD:NN7EXAMPLE" is twenty
    // characters joined and the twelve-character floor left it whole): the
    // joined body still has to pass the key test below, so a tail that makes
    // a word ("sk-anti:fraud") is no key
    if (tail.length >= 4 && /[0-9]/.test(tail) && /[A-Za-z]/.test(tail) && /[0-9A-Z]/.test(body)) span += ":" + tail
  }
  const body = span.slice(span.search(/[-_]/) + 1).replace(/[^A-Za-z0-9]+$/, "")
  if (!body) return null
  const pieces = body.split(/[-_.\/]/).filter(Boolean)
  if (!pieces.length) return null
  // "ms-" is the shortest front in the list and a common prefix on ordinary
  // words, so a 16+ run behind it is still a key only with a numeral or a
  // case mix in it. The card joins words across a space or a line break to
  // read a cut key, and the test that says a shape does not run on past one
  // hands it "ms-shortone" and "abcdefghijklmnop" on the next line: with the
  // plain 16+ floor the join was masked whole ("ms-shortoneabcdefghijklmnop"
  // came out "ms-s…mnop"). The CLI reads word by word and never saw the join.
  const shortFront = /^ms-/i.test(span)
  const runKey = (p) =>
    p.length >= 16 && (!shortFront || /[0-9]/.test(p) || /[A-Z]/.test(p))
  // three narrow readings of a body behind a vendor front, measured the same in
  // both doors:
  // - altKey: twelve or more that alternate case with no run of three either
  //   way — "ghp_AbCdEfGhIjKl" (a token whose body is letters alone) and
  //   "sk_live_AbCdEfGh1234" went out whole while their longer spellings masked.
  //   A name behind the same front keeps its words: "anti", "fraud", "review",
  //   "Configuration" each carry a lower-case run of three.
  // - digitRun: eleven or more digits — a Slack id's numeric piece, the middle
  //   of "xoxb-123456789012-abcdef", which no run floor reaches on its own.
  // - awsId: an access-key id written in one run, AKIA and its sixteen, with
  //   its tail cut ("AKIAIOSFODNN7EX" is fifteen characters).
  // "ms-" is not stood down behind these two, as it is behind the run floor:
  // the terminal masked "ms-AbCdEfGhIjKl" and "ms-202612231200" through its own
  // readings while the card printed them, and a ModelScope token is written
  // exactly that way. What the run floor guards is a long lower-case word, and
  // an alternating or numeric body is not one.
  const altKey = (p) => p.length >= 12 && /[a-z]/.test(p) && /[A-Z]/.test(p) && !/[a-z]{3,}/.test(p) && !/[A-Z]{3,}/.test(p)
  const digitRun = (p) => /^[0-9]{11,}$/.test(p)
  // one unbroken run of 16+ is a key's length in one piece; 20+ of key
  // alphabet is a key whose pieces are short; 12+ mixing both cases with a
  // numeral is a body copied with its tail cut off
  // (the id asked of the body, not the span: an assignment's "=" sits in the span's own
  // alphabet, so the run's anchor at the end failed on the mark — "AKIAIOSFODNN7EX" written
  // bare masked, glued to a mark it did not. The body is the span with the mark's tail off,
  // which is what the id run is.)
  const key =
    /^(?:akia|asia|aida)[A-Z0-9]{11,}$/i.test(body) ||
    pieces.some(runKey) || pieces.some(altKey) || pieces.some(digitRun) ||
    (body.length >= 20 && pieces.length >= 3 && pieces.every((p) => /^[A-Za-z0-9]+$/.test(p)) && pieces.some((p) => /[0-9]/.test(p))) ||
    (pieces.length === 1 && body.length >= 12 && /[0-9]/.test(body) && /[a-z]/.test(body) && /[A-Z]/.test(body))
  if (key) return { at: m.index, text: span }
  // a body cut by slashes is one key once the slashes are out
  // ("sk-CSyDHp9VEk/RgjNpwI"): a name carries no slash inside it, so the
  // reading is only taken for a body that has one, and only when the whole
  // reads as a key
  if (span.includes("/")) {
    const whole = w.replace(/[^A-Za-z0-9]+/g, "")
    if (whole.length >= 20 && isKeyWord(whole, true)) return { at: m.index, text: span }
    // the slashes out, a lower-case body with a numeral in it is one still
    // ("ghp_04ae1b2a74bb/d1a9a6faa5", "ms-abcdefghijklmnopqrstuvwx/abcdefghijklmnop"
    // were printed whole while the CLI masked both): isKeyWord can only answer
    // "no" here — the separators are already out and it has no case mix to
    // read — and a path's parts carry words, not alternating numerals
    if (whole.length >= 20 && /[0-9]/.test(whole)) return { at: m.index, text: span }
  }
  return null
}
const vendorBodyKey = (w) => vendorSpanOf(w) !== null
// the third argument names whose reading is being answered: "" is a body some
// other reading glued together, "word" is a word the text itself wrote, and
// "frame" is a value behind a frame the writer added ("key=<v>", "<v>") — the
// last two are the only ones the slash-pair reading below answers for
const isKeyWord = (w, letters = true, mode = "") => {
  if (w.length < 12) return false
  // a product or a path segment with its build number ("ModelScope20261031",
  // "SomeFolderName2024") is a name, not a key: two or more capitalised words
  // and then a four-to-eight digit number. Keys alternate case inside a few
  // characters and do not spell words. Measured: both were masked to
  // "Mode…1031" and "Some…2024" on the card and in the CLI while ordinary
  // names beside them stayed.
  if (/^[A-Z][a-z]{2,}(?:[A-Z][a-z]{2,})+\d{4,8}$/.test(w)) return false
  // one lower-case run inside an underscored all-caps identifier
  // ("CN_ORIGINandINTL_ORIGIN") is a line of code, not a key: the run spells
  // a word between two names, and the identifier carries no digit
  if (/^[A-Z][A-Z0-9_]*[a-z]{2,}[A-Z][A-Z0-9_]*$/.test(w) && !/[0-9]/.test(w)) return false
  // (a word followed by its numeral — "d8e3a6f0b5c9" — is no match: the
  // letters there are not a word)
  if (listy(w)) return false
  // an upper-cased vendor key is the same key, and its pieces are too short
  // for the run floors ("SK-ANT-API03-EYAI1PKJRF_KBWT"). A provider id in
  // lower case ("sk-preset-20261031") is not this arm's
  // (its letters and digits must alternate, as "SK-ANT-API03-EYAI1PKRF_KBWT"
  // does; a sentence in capitals has words without digits between them)
  if (VENDOR.test(w) && w === w.toUpperCase() && /[0-9]/.test(w) && !/[A-Z]{6,}/.test(w.toUpperCase().replace(/^[A-Z]+_[A-Z]+_/, ""))) return true
  // a key whose front is a vendor's is a key whatever its body's case and
  // whether or not the body carries a numeral: the front is the evidence. The
  // CLI has read the shape for a while (its vendor-span pass); the card read
  // only the upper-cased body with a digit, and printed
  // "ghp_ABCDEFGHIJKLMNOPQRSTUVWX" and "ghp_abcdefghijklmnopqrstu" whole
  // while the terminal masked them. A name behind the same front keeps its
  // words: the body has to be key material — one unbroken run of 16+, or 20+
  // of key alphabet with a numeral in it, or 12+ mixing both cases with a
  // numeral — so "sk-anti-fraud-review-team" stays. A body cut by slashes is
  // read with them out, as the CLI's spaced reading does: a key cut by its own
  // separator is still one key ("sk-ant-api03-Eyai1pkJrF/KbwtX9").
  if (vendorBodyKey(w)) return true
  // a run with no word in it (a slash of a key a host printed with no key in
  // hand) is judged by shape; the caller that knows a name from a key skips
  // this arm by passing `letters: false` (nameText, when a name is being shown)
  if (letters && /^[a-z0-9]+$/.test(w) && randomish(w)) return true
  // a long run of lowercase letters with no word's vowel share is a key's
  // alphabet without a prefix or a digit; randomish's band ends at 40 and
  // asks for digits, so this arm takes the longer run.
  if (letters && /^[a-z]{32,4096}$/.test(w) && new Set(w).size >= 12 && (w.match(VOWELS) ?? []).length / w.length < 0.25) return true
  // a UUID whose hyphen was replaced by a slash ("123e4567/-e89b-…", the
  // shape a wrapped line leaves when the cut landed after a hyphen): the
  // hyphens are the UUID's own separators, and the split reading below asks
  // for segments that are not words. The slashes stand in for the hyphens,
  // and the arm holds only when the whole is exactly the UUID's shape.
  if (/^[0-9a-f]{8}\/-?[0-9a-f]{4}\/?-?[0-9a-f]{4}\/?-?[0-9a-f]{4}\/?-?[0-9a-f]{12}$/i.test(w)) return true
  // a UUID cut inside one of its own groups, with the slash standing where a
  // hyphen would have been after the cut ("123e4567-e89 /b-12d3-…"): every
  // group is hex of at most four, the slashes stand in for hyphens, and the
  // whole carries 32 hex characters. A path's segments are not hex groups.
  if (/\//.test(w) && slashUuid(w)) return true
  if (!/[\\/]/.test(w)) {
    if (UUID.test(w) || base64y(w) || (w.match(RUN) ?? []).some((r) => keyRun(r, letters))) return true
    // the separators out: a key cut into pieces by - _ . is still one key, and
    // the pieces together are long and alternate case where a name's do not.
    // A word with no separator is not judged here — the run test above has
    // already seen all of it, and base64y the ones with + or =
    const c = compact(w)
    if (c === w) return false
    if (c.length >= 20 && alternates(w)) return true
    // a key cut by its own - or _ (a vendor id's groups: "AKIAIOSF-ODNN7EXA-
    // MPLE") is one value when the pieces together hold 16+ characters and
    // the cut is the key's, not a sentence's. A capitalised name's pieces
    // ("Model-Scope-V3") are words, and each of them carries its own vowel
    // share; a generated key's run does not. The digit alone is not asked
    // for: a 16-character all-letter run is a key's own alphabet, and a word
    // of that length under a vendor front ("AKIA…") is the key
    if (c.length >= 16 && (/[0-9]/.test(c) || /[A-Z]{8,}/.test(c)) && !/^[0-9a-f]{8}(?:-[0-9a-f]{1,4}){1,3}$/i.test(w)) {
      const segs = w.split(/[-_]/).filter(Boolean)
      // an all-caps identifier made of words ("DEFAULT_TIMEOUT_SECONDS") is a
      // constant's name, not a key cut: three or more capitalised words and no
      // digit anywhere.
      if (segs.length >= 3 && !/[0-9]/.test(c) && segs.filter((seg) => /^[A-Z]{3,}$/.test(seg) && /[AEIOUY]/.test(seg)).length >= 2) return false
      // two capitalised words are a constant's name too when they spell
      // words ("DEFAULT_THRESHOLD"): every group has vowels and no run of
      // consonants a syllable cannot carry. A key cut into two groups does
      // not ("ABCDEFGH_IJKLMNOP" keeps its mask)
      if (segs.length === 2 && !/[0-9]/.test(c) && segs.every((seg) => /^[A-Z]{3,}$/.test(seg) && /[AEIOUY]/.test(seg) && !/[^AEIOUY]{4,}/.test(seg))) return false
      // ...and the name stays a name when a number rides one of its groups
      // ("DEFAULT_TIMEOUT30000", "CHECKIN_BUDGET_MS25", "REQUEST_THRESHOLD5000"):
      // every group is an all-caps word, the digits only a short tail on some
      // of them. A key's group carries its digit inside
      // ("AKIAIOSF_ODNN7EXAMPLE" is not this shape) and its groups do not
      // spell words (round-31 audit, group 3).
      if (
        /[0-9]/.test(c) &&
        segs.every((seg) => /^[A-Z]{2,}(?:[0-9]{1,8})?$/.test(seg)) &&
        segs.filter((seg) => {
          const word = seg.replace(/[0-9]+$/, "")
          return /[AEIOUY]/.test(word) && !/[^AEIOUY]{4,}/.test(word)
        }).length >= Math.min(2, segs.length)
      ) return false
      if (
        segs.length >= 2 &&
        // a piece is a key's own when it is short with a capital or a digit,
        // or long without a word's vowels; a piece that is padding (8+ of one
        // character — "xxxx…" beside a token) is neither, and a lower-case
        // word piece ends the arm ("ms-dos-aaaaaaaa" is a sentence)
        segs.every(
          (seg, si) =>
            /^[A-Za-z0-9]+$/.test(seg) &&
            // an order or invoice number is a short prefix and pure numerals
            // ("ORD-20261130-001234", "SKU-123456789012345"): a key is not cut
            // into a prefix and nothing but digit groups
            !(si > 0 && /^\d+$/.test(seg)) &&
            !/^(.)\1{7,}/.test(seg) &&
            ((/[A-Z0-9]/.test(seg) && seg.length <= 12) ||
              (seg.length >= 12 && (seg.match(VOWELS) ?? []).length / seg.length < 0.24)),
        ) &&
        !segs.some((seg) => /^[A-Z][a-z]{2,}/.test(seg) && !/[0-9]/.test(seg))
      )
        return true
    }
    return splitDigest(w, c)
  }
  // with a separator it is one key only when it does not start like a path and
  // carries two parts of 12+ characters mixing cases: that is an AWS secret
  // (wJalr…/K7MDENG/bPxRfi…), and a pair of ordinary folder names is not
  const segs = w.split(/[\\/]/).filter((seg) => seg !== "")
  const parts = segs.filter((seg) => seg.length >= 12 && /[a-z]/.test(seg) && /[A-Z]/.test(seg))
  if (!PATHY.test(w) && parts.length >= 2) return true
  // a key cut into pieces by slashes ("ghp_1234Ab/Cd5678EfGh/9012IjKl34/…"):
  // many parts, each of them key material rather than a word, and the whole
  // reads as a key with the slashes taken out. A path's parts carry lower-case
  // words ("SomeLongDirName" is a name), and a key's parts do not. A slash at
  // the very start is a path's own, and a key behind a frame starts at its own
  // front
  const frontAt = w.search(/ms-|sk-|gh[pousr]_|xox[abposr]-|akia|asia|aida/i)
  const sub = frontAt > 0 ? w.slice(frontAt) : w
  if (PATHY.test(sub) || /^[\\/]/.test(sub)) return false
  const core = sub.replace(/[^A-Za-z0-9]+$/, "")
  const coreSegs = core.split(/[\\/]/).filter((seg) => seg !== "")
  // the front's own letters are not a word ("ghp_" opens a key)
  const frontLen = (core.match(/^(?:ms-|sk-|gh[pousr]_|xox[abposr]-|akia|asia|aida)/i)?.[0] ?? "").length
  const wordy = (seg, i) => /[a-z]{2,}/.test(i === 0 ? seg.slice(frontLen) : seg)
  if (!coreSegs.every((seg) => /^[A-Za-z0-9_+=.-]+$/.test(seg))) return false
  // a key's pieces are generated runs and a path's are words, and the vowel is
  // what tells them apart: "tkx5y0cs2vrn4bpsktexha" carries one in twenty-two,
  // "SomeFolderName2024" or "typescript" carries a word's share. Measured on
  // the card against the CLI, "9e2kd5vvkku3fiz9a1qbmx/tkx5y0cs2vrn4bpsktexha/
  // kz353ed/8nq6rpz707" went out whole — every piece tripped `wordy` — while
  // the CLI masked it. A piece has to be 12+ here (a folder name like "src"
  // carries no vowel either), and the key still has to be long enough to be
  // one: a run of such pieces is a key, a page of short ones is not. The
  // two-piece arm below takes its own floor of 10 — a key cut once leaves
  // halves of the same length as the key's pieces, and "395564d0b4a" is 11.
  const vowelLow = (seg, i, floor = 12) => {
    const s = i === 0 ? seg.slice(frontLen) : seg
    // a key's run is letters and digits; a path's file name carries its own
    // separators ("report_2024_quarterly", "app-bundle-2024"), which dilute the
    // vowel share a word has and read as key material once they are out
    return (
      /^[A-Za-z0-9]+$/.test(s) &&
      s.length >= floor &&
      (s.match(VOWELS) ?? []).length / s.length < 0.24
    )
  }
  // a secret cut once by its own slash, whose halves are the size a generated
  // run is: "wJalrXUtnFEMI/K7MDENG" is an AWS secret's first two pieces (13 and
  // 7 characters), and the card printed them whole while the terminal masked
  // them. This is the CLI's cut reading (splitKeys' piece test and its joined
  // body's evidence) asked of the same two pieces: neither of them a word that
  // spells nothing but letters ("src/AbCdEfGh123456" stays, a path's folder),
  // the join carrying a numeral and a run long enough to be a key's body (a page
  // of lowercase pieces like "v1/tkx5y0cs2vrn4bpsktexha" has none, and the
  // CLI's runs-off reading leaves it), a prose head whose every piece is prose
  // keeping its sentence ("version1/wJalrXUtnFEMI" stays, as the CLI leaves it),
  // and a framed pair of two written names staying framed ("key=wJalrXUtnFEMI/
  // version1" is the CLI's joinFramed wordy pair: the frame's reading, not the
  // cut's, is what answers for it). Only a forward slash cuts a secret here; a
  // backslash is a Windows path's separator, which the CLI's walk does not
  // join. The reading answers for a word the text wrote ("word"/"frame"), not
  // for a body the run reading glued: "PUT /v1/objects/src/AbCd…" joined is
  // "PUTv1/objectssrcAbCd" and "folder wJalrXUtnFEMI/release has 12 files" is
  // "wJalrXUtnFEMI/releasehas12" — both pass the two questions above and both
  // are the sentence's own, which is what the terminal prints.
  const slashPair = () => {
    if (core.includes("\\")) return false
    const pair = core.split("/")
    if (pair.length !== 2) return false
    if (!pair.every((seg) => /^[A-Za-z0-9]+$/.test(seg) && seg.length <= 48)) return false
    if (
      pair.some(
        (seg) =>
          /^[A-Za-z]{3,}$/.test(seg) &&
          !/^[A-Z]+$/.test(seg) &&
          !alternates(seg) &&
          !(seg.match(RUN) ?? []).some((r) => keyRun(r, letters)),
      )
    )
      return false
    const joined = pair[0] + pair[1]
    if (joined.length < 12 || !/[0-9]/.test(joined)) return false
    if (!(joined.match(RUN) ?? []).some((r) => keyRun(r, letters))) return false
    let mark = -1
    for (const c of "=:([{,\"'`") {
      const q = pair[0].lastIndexOf(c)
      if (q > mark) mark = q
    }
    const head = mark >= 0 ? pair[0].slice(mark + 1) : pair[0]
    if ((mode === "frame" || mark >= 0) && wordyPiece(head) && wordyPiece(pair[1])) return false
    const h0 = proseHead(head)
    if (h0 && prosePiece(head, h0) && prosePiece(pair[1], h0)) return false
    return true
  }
  // the CLI's wordyPiece (bin/sync.mjs): a piece written like a word or a name
  // ("wJalrXUtnFEMI" reads as a proper noun's shape, "version1" as a name with
  // its numeral), unless it fronts a vendor key's own
  const wordyPiece = (t) => {
    if (VENDOR.test(t) || VFRONT.test(t)) return false
    const alphaRuns = t.match(/[A-Za-z]+/g) ?? []
    if (
      alphaRuns.some((r) => /^[A-Z][a-z]{2,}/.test(r)) &&
      alphaRuns.every((r) => (r.match(/[A-Z]/g) ?? []).length <= 2)
    )
      return true
    return namePiece(t)
  }
  return (
    coreSegs.length >= 3 &&
    ((!coreSegs.some((seg, i) => wordy(seg, i)) && isKeyWord(compact(core), letters)) ||
      (compact(core).length >= 20 && coreSegs.some((seg, i) => vowelLow(seg, i)) && /[0-9]/.test(core)))
  ) ||
    // a key cut once is two pieces, and both of them are runs without a word's
    // vowels in them ("395564d0b4a/90568cf0dc87a2a4cfa25", 32 characters; the
    // first piece is 11). A path's two pieces carry a word's vowels, and a
    // file the card names ("SomeFolderName2024/report") has one of them a word.
    (coreSegs.length === 2 &&
      coreSegs.every((seg) => /^[A-Za-z0-9]+$/.test(seg)) &&
      coreSegs.every((seg, i) => vowelLow(seg, i, 10)) &&
      compact(core).length >= 24) ||
    (mode !== "" && slashPair())
}

// maskAll is the three readings a card's text gets, in order: the run reading
// (maskSpaced), the harder cut (maskCut), and then word by word (maskKeys) —
// whatever one of them finds is masked, and what it masked is left alone by
// the next two.
// maskCaps is the key written without its spaces ("AKIAIOSFODNN 7EXAMPLE"),
// after the run readings: a word mixing capitals and digits, or one from a
// vendor's front ("AKIA"), joined with the words after it where the join is
// all capitals and digits — the shape every vendor key keeps — and long
// enough to be one of them. The join only covers the pieces that are the
// key's own alphabet; a word outside it ("the key AKIAIOSFODNN7 EXAM PLES
// here") is where the join stops, and the joined part is what is masked.
const maskCaps = (s, letters) => {
  // a body with no capital in it has no vendor key written without its
  // spaces (every one of their shapes is all capitals and digits). A name
  // keeps its capitals: "CHRISTOPHER LEE 2026" is all-capitals and long
  // enough to read as a key without its spaces, and it is a name
  if (!letters || s.length > 32 * 1024 || !/[A-Z]/.test(s)) return s
  const words = [...s.matchAll(/[\x21-\x7e]+/g)]
  const at = (i) => words[i].index
  const end = (i) => words[i].index + words[i][0].length
  // a body of capitals and digits is at most 4*RUNCUT without its spaces: the
  // cap is what keeps a page of capitals from being joined from every start.
  // It bounds a FAILING join only — once a join reads as a key, the rest of
  // the contiguous run is that key's own material and is masked with it (cut
  // at the cap, a 102-character key printed every piece past its 80th).
  const CAP = 4 * RUNCUT
  // an upper-cased vendor shape ("AKIAIOSFODNN7 EXAMPLE") carries a piece of
  // an id's rhythm: a capital, a digit, short pieces. A word written out in
  // full ("DOCUMENTATION", "CONFIGURED") is prose in capitals
  const keyy = (body) => body.length >= 16 && !/[a-z]/.test(body) &&
    (/^AKIA[0-9A-Z]{16}$/.test(body) || /[A-Z][0-9]/.test(body) || /[0-9][A-Z]/.test(body))
  const out = []
  let from = 0
  let i = 0
  // a piece's own trailing punctuation is the text's ("{\"key\":\"…MPLE\"}"):
  // the join is judged and masked on the key's characters, and the mark after
  // them stays as written
  const TAIL = /[^A-Za-z0-9]+$/
  while (i < words.length) {
    const w = words[i][0]
    // a frame glued to the key's front is one word to this reading
    // ("key=AKIA …", "\"AKIA …", "/path/AKIA …", "_AKIA …"): the front starts
    // where it starts, and a word that read only whole masked the pieces after
    // it and left "AKIA IOSF" as written on the card, eight characters of the
    // id. What stays outside the mask is the word in front of the front.
    const at0 = REST_VENDOR.exec(w)
    const lead0 = at0 && at0.index > 0 && !/[A-Za-z0-9]/.test(w[at0.index - 1]) ? at0.index : 0
    const head = (lead0 ? w.slice(lead0) : w).replace(TAIL, "")
    if (!VENDOR.test(head) && !(/^[A-Z0-9]{4,}$/.test(head) && /[A-Z]/.test(head))) {
      i += 1
      continue
    }
    let j = i
    // `allCaps` is the same question `^[A-Z0-9]+$` asked of the grown body,
    // carried along as a boolean: re-testing the whole body at every join made
    // this cubic in the page length (a 20 KB page of "ABCD EFGH " took 71 s,
    // and the hook's budget is 25), and the answer only ever goes from true to
    // false as pieces are added.
    const pieces = [head]
    let allCaps = /^[A-Z0-9]+$/.test(head)
    let joined = head.length
    // the piece the join first read as a key at, and the piece the key begins
    // at. A word that is prose on its own ("ABCD") is not made part of the key
    // by what follows it, and a vendor front is the key's own ("AKIA" of
    // "AKIA IOSF ODNN 7EXA MPLE"): the key starts at the first vendor front of
    // the reading form, or where the form starts when it carries none.
    // Counting backwards from the grown join instead took a split key's front
    // off with the words in front of it and printed "AKIA IOSF…MPLE" — eight
    // characters of the id on the card, in the host's log line, and (through
    // the CLI's own capitals reading) on the terminal.
    let firstKey = -1
    let keyAt = -1
    while (
      j + 1 < words.length &&
      allCaps &&
      joined < CAP &&
      [...s.slice(end(j), at(j + 1))].length <= 2 &&
      /^[A-Z0-9]{2,}$/.test(words[j + 1][0].replace(TAIL, "")) &&
      // a word of three or more letters beside a word of five or more is the
      // text's ("CHRISTOPHER LEE 2026" is a name, and its words joined read
      // as a key without their spaces; a key cut into groups is cut into
      // pieces much shorter)
      !(/^[A-Z]{5,}$/.test(pieces[0]) && /^[A-Z]{3,}$/.test(words[j + 1][0].replace(TAIL, "")))
    ) {
      j += 1
      const piece = words[j][0].replace(TAIL, "")
      pieces.push(piece)
      joined += piece.length
      if (!/^[A-Z0-9]+$/.test(piece)) allCaps = false
      if (firstKey < 0 && pieces.length > 1 && keyy(pieces.join(""))) {
        firstKey = pieces.length
        keyAt = pieces.findIndex((p) => VENDOR.test(p))
        if (keyAt < 0) keyAt = 0
      }
    }
    // the part of the join that is the key: from where the shortest form of it
    // begins
    if (firstKey > 0 && firstKey <= pieces.length) {
      const lead = keyAt
      const core = pieces.slice(lead)
      let body = core.join("")
      const i0 = i + lead
      // the run past the cap is the same key's: read on to its end
      while (
        j + 1 < words.length &&
        [...s.slice(end(j), at(j + 1))].length <= 2 &&
        /^[A-Z0-9]{2,}$/.test(words[j + 1][0].replace(TAIL, ""))
      ) {
        j += 1
        core.push(words[j][0].replace(TAIL, ""))
      }
      if (core.length > 1) body = core.join("")
      // the word the front sits in keeps its own text in front of the mask,
      // and the last word keeps the mark after it
      out.push(s.slice(from, at(i0) + (lead === 0 ? lead0 : 0)), maskToken(body))
      from = at(j) + words[j][0].replace(TAIL, "").length
      i = j + 1
      continue
    }
    // the join is the pieces with the gap between them taken out, as before
    let body = pieces.length === 1 ? head : pieces.join("")
    if (j > i && keyy(body)) {
      // this arm keeps no "read on past the cap": a body that reads as a key
      // has already set firstKey when its pieces were added (that check runs
      // on every join), so the firstKey arm above owns those joins and this
      // one never runs — instrumented at 0 across the suite and the fuzz
      // corpora. The run past the cap lives there, in the one place the walk
      // does not reach the join's end on its own.
      out.push(s.slice(from, at(i) + lead0), maskToken(body))
      from = at(j) + words[j][0].replace(TAIL, "").length
      i = j + 1
      continue
    }
    // A failing join is not evidence about what follows it: a run of
    // capitals with no digit in it ("ABCD ABCD …") is prose by the rhythm
    // rule, and the key after it ("… 12ABCD EFGH") starts inside the same
    // run. Skipping the whole failed join put the next start past the key,
    // and 84 characters of it went out in the clear. Only a join that
    // MASKED is skipped whole; a failed one moves on by one word.
    i += 1
  }
  return out.join("") + s.slice(from)
}

// before maskCut: a middot-joined run of a key's shape is the key's own cut
// (maskSpaced reads it whole, maskCut reads each piece alone), and maskCut
// draws "·" as a mask's ellipsis when it is on the mask's own edge
// (maskCells runs before maskCut too: the wide-gap spellings — four spaces, a
// tab, a bar between the cells — are past the run walk's two-character gap,
// and its own floor of 20 would otherwise be met by the first three cells and
// mask only them)
// maskCellCut reads a key a display wrote as a grid of equal cells: three or
// more cells of the same width, separated by whitespace, a bar or a middle
// dot, whose joined text is a key by the same test every other reading uses.
// The cell reading after this one asks each cell for a digit or for the case a
// group of a key shows, and its run broke at the first cell with neither. An
// all-capitals AWS id cut in four-character cells ("AKIA    IOSF    ODNN
// 7EXA    MPLE"), an ms- body cut in lower-case groups, a key cut in
// two-character cells behind a bar and an AWS secret cut by bullets all went
// out whole on the card, in hostText and in the CLI. The grid's evidence is
// the sameness of its cells: a sentence's words have no one width, so its
// prose is not read (a trailing word that differs from the grid is left), and
// the joined run still has to prove itself key material — two cells with a
// digit, mixed case, hex or a vendor front on the first.
const CELLRUN_CH = /[A-Za-z0-9+/=_.-]/
const CELLRUN_GAPCH = /[ \t\u00a0\u3000|\u00b7\u2022\u2219\u2027\u30fb\u2223\u00a6\u2758\r\n]/
// a value a person wrote behind its name ("x=…", "MS_TOKEN=…") keeps the name:
// a run of letters, digits and underscores with a lower-case letter or an
// underscore in it. An all-capitals run ("AKIA=…") is not a name — it is the
// key's own front with an "=" after it, and the cells are read from there
const CELL_NAME = /^([A-Za-z_][A-Za-z0-9_]{0,23})=(\S.*)$/
const cellNamed = (cell) => {
  const m = CELL_NAME.exec(cell)
  return m && /[a-z_]/.test(m[1]) && /[A-Za-z0-9]/.test(m[2]) ? m[2] : ""
}
// a plain lower-case word ("for", "provider", "invalid", "not"): a vowel in
// it, and no hex — a piece of a key cut into groups has no vowel ("bcd",
// "wxyz", "qrst") or is hex ("cdef"), and stays a cell
const cellProse = (w) => /^[a-z]+$/.test(w) && /[aeiouy]/.test(w) && !/^[0-9a-f]+$/i.test(w)
// a candidate's neighbours: a full-width character beside the cells is the
// span foldedSpans owns, and a grid read on its ASCII pieces beside a mask
// split that span ("x=ｍｓ－ＬｍＮｏ ２４６８…")
const cellWide = (c) => c !== undefined && c.charCodeAt(0) > 0x7f
// a full-width character that is key material folded ("ｍｓ－ＬｍＮｏ"): the
// span foldedSpans reads, which a grid on its ASCII pieces would split
const cellWideKey = (c) => {
  if (!cellWide(c)) return false
  const n = c.normalize("NFKC")
  // a fold that is punctuation alone ("‥" is "..") is a break in the cut,
  // not material: kept, it swallowed the separators and no grid formed
  return n !== "." && (n.length === 1 ? /[A-Za-z0-9+/=_.-]/.test(n) : /[A-Za-z0-9]/.test(n) && /^[A-Za-z0-9+/=_.-]+$/.test(n))
}
// a wide key character near the candidate, across the cells and gaps before
// and after it ("… ＬｍＮｏ 2468 LmNo 2468 …" is one folded span)
// a cell character, wide or not: a value whose first cell is folded
// ("ms-Ａ１ｂ２") is one grid with the ASCII cells after it
const cellCh = (c) => c !== undefined && (CELLRUN_CH.test(c) || cellWideKey(c))
// the character at i as one code point: a non-BMP letter is two UTF-16
// units, and reading half of one said the cell was not key material
const cellAt = (s, i) => { const cp = s.codePointAt(i); return cp >0xffff ? String.fromCodePoint(cp) : s[i] }
// a cell body as the key test reads it: full-width characters fold to the
// ASCII key characters they stand for, and cells' gaps are dropped. Asking
// the raw text called a folded cut "not a key" (measured on cb26bb1: a key
// written entirely in full-width characters printed on all six outputs).
// a compatibility character that folds to several key characters ("ﬀ" is
// "ff") is the key's spelling too: dropping it left a cell of one unit
// beside cells of two, and the key was not a grid at all
const cellFold = (s) => /[^\x00-\x7f]/.test(s) ? Array.from(s, (c) => { const n = c.normalize("NFKC"); return /^[A-Za-z0-9+/=_.-]+$/.test(n) ? n : "" }).join("") : s.replace(/[^A-Za-z0-9+/=_.-]/g, "")
// whether a single character is key material once folded ("Ａ" is "A"): the
// walk's own start gate runs on every character of a page, so the ASCII case
// is decided without normalizing (measured: normalizing per character put a
// 32 KB punctuation page at 1.5 s)
const cellAlnum = (c) => {
  if (c === undefined) return false
  if (c.charCodeAt(0) < 0x80) return /[A-Za-z0-9]/.test(c)
  const n = c.normalize("NFKC")
  return n.length === 1 && /[A-Za-z0-9]/.test(n)
}
// a gap in either spelling: a full-width bar or dot is the cut's separator
// too (measured: "Ａｂ｜Ｃｄ｜…" and "Ａ｜ｂ｜Ｃ｜ｄ｜…" printed whole)
const cellGap = (c) => {
  if (c === undefined) return false
  // the mask watermark is a break, not a separator: read as a gap it made a
  // page of already-masked values one grid and masked the page whole
  if (c === "…") return false
  if (CELLRUN_GAPCH.test(c)) return true
  if (c.charCodeAt(0) <= 0x7f) return false
  const n = c.normalize("NFKC")
  return /^\.+$/.test(n) || CELLRUN_GAPCH.test(n)
}
// and whether a body holds any key material once folded: the ASCII answer
// decides without building the folded string
const cellHasAlnum = (s) => /[A-Za-z0-9]/.test(s) || /[^\x00-\x7f]/.test(s) && /[A-Za-z0-9]/.test(cellFold(s))
const cellWideBeside = (s, from, dir) => {
  for (let n = 0, i = from + dir; n < 64 && i >= 0 && i < s.length; n += 1) {
    const c = cellAt(s, i)
    if (cellGap(c) || CELLRUN_CH.test(c)) { i += dir; continue }
    return cellWideKey(c)
  }
  return false
}
// the front a first cell leads with, unless what follows it is a plain word
// ("sk-preset", "sk-foreign"): a front carries a body, not a word
const cellFront = (cell) => {
  const m = CELL_FRONT.exec(cell) || VENDOR.exec(cell)
  if (!m) return null
  const tail = cell.slice(m[0].length)
  return /^[a-z]+$/.test(tail) && /[aeiouy]/.test(tail) && !/^[0-9a-f]+$/i.test(tail) ? null : m
}
const maskCellCut = (s, letters = true) => {
  if (typeof s !== "string" || s.length < 20) return s
  // a key a display cut one character at a time and then widened ("w J a l
  // rXUt …") is read first: the cell reading writes a partial mask from the
  // wider cells, and a mask is opaque to every reading after it, so the short
  // front printed beside the mask (round 13)
  // dense cells are joined before any of the cell readings writes a mask:
  // a mask is opaque to the join, and a cut one character at a time printed
  // its front beside a tail mask from the mixed grid
  s = denseJoin(s, letters)
  s = pathKey(colonGrid(mixedGrid(s, letters)), letters)
  let out = ""
  let at = 0
  let k = 0
  while (k < s.length) {
    if (!cellAlnum(cellAt(s, k)) || (k > 0 && cellAlnum(cellAt(s, k - 1)))) {
      k += 1
      continue
    }
    const cells = []
    const ends = []
    let p = k
    // a value behind its name ("x=AKIA    IOSF …") is cut there: the name is
    // kept as written and the cells are read from what follows the "="
    let bodyAt = k
    // a run past the length bound is no key at any start inside it: the walk
    // stops collecting at the bound and skips what it read (a 4 KB run of
    // equal cells rescanned its own tail from every start: 20 s at 320 KB)
    let flatLen = 0
    let over = false
    // a head written entirely in full-width characters may be followed by
    // cells of another width: the two spellings of one key do not share a
    // cell width ("ＡｂＣｄ1234EfGh…" printed its first eight characters)
    let wide0 = false
    // strength counted as the run is read: past the cell bound the cells
    // are no longer kept, and a key whose only digits or mixed case sit
    // there was dropped whole (measured:511 plain cells, then two strong)
    let strongRun = 0
    let runEnd = k
    for (;;) {
      // the scan stops one character past the longest cell any cap allows: a
      // run of hyphens ("a-a-a-…") made each candidate read to the value's end
      // at every start, 16 KB in 27 s (measured)
      let q = p
      while (q < s.length && q - p <= 25 && cellCh(cellAt(s, q))) q += cellAt(s, q).length
      let body = s.slice(p, q)
      if (cells.length === 0 && q - p <= 26) {
        const named = cellNamed(body)
        if (named) { body = named; bodyAt = q - body.length }
      } else if (cells.length > 0 && cellNamed(body)) {
        // a second value behind its own name ("x=… y=…") ends the grid: its
        // "=" joined the cell and the widths no longer matched
        break
      }
      // the first cell may carry the front plus one cell of the grid
      // ("x=AKIA" + eight characters); eight is every other cell's limit
      const fr = cells.length === 0 ? cellFront(body) : null
      if (cells.length === 0) wide0 = [...body].length > 0 && [...body].every((c) => cellWideKey(c))
      const cap = fr ? 24 : wide0 ? 26 : 8
      // a cut one character at a time is cells of one, and a lone mark of the
      // cut ("m s - f o r e i g n - 0 1 …") bridges only when an alnum cell
      // follows it
      let bridged = false
      if (!cellHasAlnum(body) && cells.length > 0 && body.length <= 2) {
        let e = q
        while (e < s.length && e - q <= 8 && cellGap(s[e])) e += 1
        let e2 = e
        while (e2 < s.length && e2 - e <= 25 && cellCh(cellAt(s, e2))) e2 += cellAt(s, e2).length
        bridged = cellHasAlnum(s.slice(e, e2))
      }
      if (body.length < 1 || body.length > cap || (!cellHasAlnum(body) && !bridged)) break
      const foldedCell = cellFold(body)
      if (/\d/.test(foldedCell) || CELL_CASEY(foldedCell) || (cells.length === 0 && (CELL_FRONT.test(foldedCell) || VENDOR.test(foldedCell)))) strongRun += 1
      if (!over) {
        cells.push(body)
        ends.push(q)
      }
      flatLen += body.length
      runEnd = q
      if (!over && (cells.length >= 512 || flatLen > 4096)) over = true
      let g = q
      while (g < s.length && g - q <= 8 && cellGap(s[g])) g += 1
      if (g === q || g >= s.length || !cellCh(cellAt(s, g))) {
        // a run that goes on without a gap is one cut, not a grid's next cell:
        // a wide-headed key's run is masked whole, so the walk keeps reading it
        // to its end: a stop at the flat bound left the tail in the clear
        if (!wide0 || g !== q || g >= s.length || !cellCh(cellAt(s, g))) break
      }
      p = g
    }
    const readEnd = ends.length > 0 ? ends[ends.length - 1] : k
    // a run past the bounds is masked whole when it is key-shaped (a key is
    // not longer than this; a table row that is one is masked, the safe
    // direction) and skipped in one step when it is not ("word word …")
    if (over) {
      const flat = cellFold(s.slice(bodyAt, runEnd))
      if (strongRun >= 2 && isKeyWord(flat, letters)) {
        out += s.slice(at, bodyAt) + maskToken(flat)
        at = runEnd
        k = runEnd
        continue
      }
      k = Math.max(k + 1, runEnd)
      continue
    }
    // the prose behind a grid is not the grid's: a trailing word of plain
    // lower-case letters that is no hex and is of a width the grid's own
    // cells are not ("… yz01 invalid") is dropped back off. A word of the
    // grid's width is a cell of it — "… 3456 | wxyz | qrst" left eight
    // characters of the key in the clear when it was taken for prose
    while (cells.length > 1 && cellProse(cells[cells.length - 1])) {
      cells.pop()
      ends.pop()
    }
    const stop = ends.length > 0 ? ends[ends.length - 1] : k
    // a grid that is a piece of a longer cut is not read here: the readings
    // after this one own the whole cut, and a mask written over the grid's
    // piece split it for them — "x=AKIA…1234    AbCd…1234 invalid" and
    // "ms-f…gH01…qR06 not found" each printed two masks with key characters
    // between them. Only key material continues a cut: a mark (" --"), a word
    // and another value behind its own name ("y=…") are text around the grid
    let cont = stop
    while (cont < s.length && cont - stop <= 8 && cellGap(s[cont])) cont += 1
    let contEnd = cont
    while (contEnd < s.length && contEnd - cont <= 24 && cellCh(cellAt(s, contEnd))) contEnd += cellAt(s, contEnd).length
    const contCell = s.slice(cont, contEnd)
    // the cells before the candidate are the same question asked backwards:
    // a key cut into groups whose first group is too long to be a cell of its
    // own ("ms-foReiGn01aBcDeF·gH01·…") is one cut, and the readings after
    // this one own it — reading the tail alone printed two masks with "gH01"
    // between them
    // only a mark joins the two runs into one cut: a space is the text's own
    // separator ("VERSION2 AKIA …" is a word and a grid, not one cut)
    let before = k - 1
    for (let n = 0; n < 8 && before >= 0 && cellGap(s[before]); n += 1) before -= 1
    const beforeGap = s.slice(before + 1, k)
    let beforeAt = before
    while (beforeAt >= 0 && before - beforeAt < 32 && cellCh(cellAt(s, beforeAt))) beforeAt -= 1
    const beforeCell = before >= 0 ? s.slice(beforeAt + 1, before + 1) : ""
    const precedes = beforeGap.length > 0 && !/\s/.test(beforeGap) && beforeCell.length >= 4 && cellHasAlnum(beforeCell) && !cellProse(beforeCell)
    // a candidate that hit the cell limit has not seen the cut's end: the
    // text behind it is a cell of the same grid ("AKIAREPORT " + a long grid),
    // not a longer cut the readings after this one own
    const continues = cells.length < 512 && contCell.length >= 2 && cellHasAlnum(contCell) && !cellProse(contCell) && !contCell.includes("=")
    if (continues || precedes) {
      k = Math.max(k + 1, readEnd)
      continue
    }
    const fr0 = cells.length > 0 ? cellFront(cells[0]) : null
    const fronted = fr0 !== null
    // the grid's width is its cells' (the second one: the first may be a
    // front-led one of another width), and a key's last group may be short
    // ("… MnOp3456 | QrSt")
    const width = cells.length > 1 ? cellFold(cells[1]).length : 0
    const grid = cells.length > 0 && cells.every((c, i) => cellFold(c).length === width || (i === 0 && fronted) || (i === cells.length - 1 && cellFold(c).length < width))
    // a key cut unevenly ("A | bCd1234E | f | …") has no one width: short
    // and long cells beside each other are still the cut when enough of them
    // are short groups and one long piece, and the joined body still reads
    // as a key (measured: the mask stopped at the first long cell, leaving
    // "MnOp3456" and the rest of the key behind it)
    const uneven = !grid && cells.filter((c) => c.length <= 2).length >= 2 && cells.some((c) => c.length >= 6) && cells.every((c) => c.length <= 8) && cells.filter(cellProse).length < 2 && cells.filter((c) => c.length >= 4 && /\d/.test(cellFold(c))).length >= 2
    const flat = cells.join("")
    // the same body as the key test reads it: a cut written in full-width
    // characters is the key it folds to, and the fold does not change a
    // cell width
    const flatN = cellFold(flat)
    // every arm of the key test needs a letter: a page of numerals is no key,
    // and walking it cell by cell spent the hook's budget (32 KB of "12 34 "
    // in the card's own reading)
    if (!/[A-Za-z]/.test(flatN)) {
      k = Math.max(k + 1, readEnd)
      continue
    }
    if (((grid && cells.length >= 3) || (wide0 && cells.length >= 2) || uneven) && cells.length <= 512 && strongRun >= 2 && flat.length >= 20 && flat.length <= 4096 && !cellWideBeside(s, k, -1) && !cellWideBeside(s, stop, 1) && isKeyWord(flatN, letters)) {
      out += s.slice(at, bodyAt) + maskToken(flatN)
      at = stop
      k = stop
      continue
    }
    // the walk resumes past everything it read when a cut may go on, and past
    // the first cell otherwise: the tail was re-read at every word when the
    // trimmed end was the resume point, and resuming past a long candidate
    // stepped over a grid that began inside it
    k = Math.max(k + 1, strongRun === 0 && !fronted ? readEnd : ends.length > 0 ? ends[0] : k)
  }
  return out + s.slice(at)
}
// maskAll's own door runs the same glue step the message doors run: a mark
// pasted between two key characters is no cut, and this exit is asked on its
// own by the host's log line (measured: a thin space or a mark between a key's
// halves kept them apart here while every other output masked the key)
// A key a display cut with a wide blank — three or four spaces, a tab's own
// width or a spaced bar, the separators privacy.md names — is read here in
// one pass. The general run readers take a gap of one or two whitespace
// characters; widening them read a table's columns and a status line
// ("Windows 11    24H2    build 26100") as one key. A wide gap is a cut's
// only when the joined value is a key of a shape that says so: a vendor
// front, an ms- key, a UUID or a digest, or a slashed value with digits and
// both cases (an AWS secret the display wrapped mid-key). A path is no key's
// cut — a path keeps its shape — and a word either side is prose's.
// (three to eight blanks: a display's wide gap is often the copy's own six or
// eight spaces, and the joined value still has to read as a key — a table's
// columns and a status line do not)
const WIDE_GAP = /^[ \t\u00a0\u3000]{3,8}$/
const wideSlashed = (j) => j.includes("/") && /\d/.test(j) && /[a-z]/.test(j) && /[A-Z]/.test(j)
const wideKnown = (j) => VENDOR.test(j) || /^ms-/i.test(j) || UUID.test(j) || /^[0-9a-f]{24,}$/i.test(j) || wideSlashed(j)
const wideReads = (j, letters) => isKeyWord(j, letters) || VENDOR.test(j)
const wideCut = (s, letters) => {
  if (s.length > 32 * 1024) return s
  const words = [...s.matchAll(/[\x21-\x7e]+/g)]
  if (words.length < 2) return s
  const KEYWORD = /^[A-Za-z0-9+/=_.-]+$/
  const onward = (w) => KEYWORD.test(w) && (/\d/.test(w) || /[A-Z]/.test(w) || VENDOR.test(w))
  // a quote written as an entity ("&quot;", "&#34;", "%22") is the frame's,
  // not the value's: on either side of the value it stays as typed
  const ENT = /(?:&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});|%2[27])/i
  const ENT_TAIL = /(?:&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});|%2[27])+$/i
  // a value cut by a wide blank is not always of a shape this reading knows by
  // name: two halves that are each key material ("AbCdEfGhIjKlMnOp" and
  // "QrStUvWxYz012345") join into one the word pass reads as a key, and the
  // unknown-shape half was the one a display cut. Both sides carry the
  // evidence, so a table's columns and a status line ("Windows 11    24H2")
  // do not (their words are not key material one by one).
  const keySide = (w) =>
    KEYWORD.test(w) && w.length >= 4 &&
    (wideKnown(w) || keyBody.test(w) || (w.match(/[a-z][A-Z]/g) ?? []).length >= 2 ||
      (/^[A-Z0-9+/=_.-]+$/.test(w) && /[A-Z]/.test(w) && w.length >= 8) ||
      (/^[0-9a-f-]+$/i.test(w) && /\d/.test(w) && /[a-f]/i.test(w)) || /^\d{8,}$/.test(w) ||
      // a display's wide cut can leave halves no arm above names — a random
      // mixed-case run with digits, or a tail of capitals and lower case —
      // and the joined value is the evidence (the word pass reads it as a
      // key). A written word on either side is prose and fails here: a word
      // is one capitalised run or one lower-case run, and a status line's
      // columns are words or numerals.
      (w.length >= 8 && /[A-Za-z]/.test(w) && /\d/.test(w) && !/^[A-Z][a-z]+$/.test(w)) ||
      (w.length >= 8 && /[a-z]/.test(w) && /[A-Z]/.test(w) && !/^[A-Z][a-z]+$/.test(w) && !/^[a-z]+$/.test(w)))
  // the out array keeps absolute where/how far each chain reached, so the gap
  // walk below does not restart inside a value this reading already took
  const out = []
  let from = 0
  // (runs of narrow gaps are walked from the left; a gap past a value this
  // reading took in the same scan is not a new head's)
  const takenTo = { at: -1 }
  for (let i = 0; i + 1 < words.length; i += 1) {
    const a = words[i]
    if (a.index < from) continue
    // this reading only begins at a wide blank: a value cut by single spaces
    // is the run readings' own, and a mask here is opaque to them
    if (!WIDE_GAP.test(s.slice(a.index + a[0].length, words[i + 1].index))) continue
    if (a[0].includes(MASKED) || words[i + 1][0].includes(MASKED)) continue
    let headAt = 0
    for (let j = 0; j < a[0].length; j += 1) if (/[=:([{,"'`<>]/.test(a[0][j])) headAt = j + 1
    // a quote written as an entity sits between the frame and the value
    // ("token=&quot;wJal…"): it is the frame's, not the key's
    const entA = a[0].slice(headAt).match(ENT)
    if (entA && entA.index === 0) headAt += entA[0].length
    const head = a[0].slice(headAt)
    if (!head || PATHY.test(head) || /^[\\/]/.test(head)) continue
    let joined = head
    let last = i
    let tailLen = 0
    let capped = false
    // one tail piece of lower-case letters closes the cut's body ("…789a
    // bcdef"): it carries no digit and no capital, but it is not a word
    // either — a run of three consonants — and the value behind it still
    // reads as the key. A written word after the key ("… for provider")
    // is a word and stays; only one such piece is taken, so the sentence
    // behind it is never walked into
    let weakUsed = false
    const pieces = [head]
    for (let k = i + 1; k < words.length; k += 1) {
      const g = s.slice(words[k - 1].index + words[k - 1][0].length, words[k].index)
      if (!/^[ \t\u00a0\u3000]{1,8}$/.test(g)) break
      const w = words[k][0]
      if (w.includes(MASKED)) break
      const clean = w.replace(ENT_TAIL, "").replace(/[^A-Za-z0-9+/=_.-]+$/, "").replace(ENT_TAIL, "")
      // a piece of a display's cut can be one character ("…   e   178B4a"):
      // it is the key's when the value after it carries key material, and a
      // word of the text's ("of") is not a piece of a key
      if (!clean) break
      if (!onward(clean)) {
        // ...and not a cell of a uniform grid: the grid reader runs after this
        // one and a mask here is opaque to it ("x=ms-…    qrst    uvwx …"
        // printed "ms-a…qrst    uvwx" — the cell the weak arm took came back
        // as the key's own and the grid's mask never formed)
        let sameWidth = 1
        for (let q = k + 1; q < words.length && sameWidth < 5; q += 1) {
          const t = words[q][0].replace(ENT_TAIL, "").replace(/[^A-Za-z0-9+/=_.-]+$/, "").replace(ENT_TAIL, "")
          if (!t || !/^[A-Za-z0-9+/=_.-]+$/.test(t) || t.length !== clean.length) break
          sameWidth += 1
        }
        const weak =
          sameWidth < 5 &&
          !weakUsed &&
          /^[a-z]{2,8}$/.test(clean) &&
          /[^aeiouy]{3,}/.test(clean) &&
          wideReads(joined + clean, letters)
        if (!weak) break
        weakUsed = true
      }
      // (no joined cap: a cap at 64 characters took the first half of a long
      // vendor key and left the rest to the word pass, whose mask then began
      // mid-value — the seam between them kept eight characters of the key)
      joined += clean
      pieces.push(clean)
      last = k
      tailLen = clean.length
    }
    if (capped || last === i || joined.length < 16) continue
    const known = wideKnown(joined) && wideReads(joined, letters)
    // both sides key material, joined into what the word pass reads as one
    // key; a list of captions is not (the card's own middot between two
    // model names is the same shape)
    const sides = pieces.every(keySide)
    const captionList = pieces.length > 1 && pieces.every((w) => /^[A-Z][a-z]{2,}/.test(w))
    const twoSides = sides && !captionList && (isKeyWord(joined, letters) || wideKnown(joined))
    if (!known && !twoSides) continue
    out.push(s.slice(from, a.index + headAt), maskToken(joined))
    from = words[last].index + tailLen
    i = last
  }
  return out.join("") + s.slice(from)
}
// A key a display cut with a punctuation mark and its own blanks — "AKIAIOSFO
// | DNN7EXAMPLE", "123e4567-e89b-12d3-a456, 426614174000",
// "wJalrXUtnFEMI/K7MDEN · G/bPxRfiCYEXAMPLEKEY" — is one value on the two
// sides of the mark. maskSep reads a cut whose mark stands in the value with
// no blanks (the copy collapsed them), and the run readings stop at the
// blank; the sides each read as key material on their own and the joined
// value as a key, and that is the reading this one takes. A list of captions
// either side of the card's own separator ("Qwen3-Max | Qwen3-Coder") and a
// table's columns are not keys one by one and stay as written.
// One character class for every reader that joins a cut: the punctuation a
// keyboard writes, the display's marks, and the compatibility/invisible forms
// a paste leaves inside a value. See SEPCUT below for what it leaves out and
// why; the same string builds the card's grid gaps and the CLI's CUT_MARKS.
// The separator a text stands between two cells with where it is neither a
// frame nor key material: the asterisk a terminal writes a cut with
// ("AKIAIOSF * ODNN7EXAMPLE"). The rest of the ASCII punctuation stays out —
// measured on the round-32 suite, "@" joined a connection string's host into
// its password, and "&", "?", "%" and "!" belong to query strings, prose and
// math the card keeps readable. Quotes, brackets and backslashes stay out (a
// frame closes a value), and so does what a key carries itself (+ = . - _ /).
// The display's math forms of the star and dash marks are in the literal
// above: U+2212 minus, U+2217 asterisk operator, U+204E low asterisk, U+2055
// four-dot punctuation, U+FF0A full-width asterisk (round-31 parity sweep: the
// terminal read each of these as a cut and the card kept the key as written).
const SEPCUT_MARKS = "*"
const SEPCUT_CHARS =
  "\uff1d\uff08,\u3001\u3002\uff5c|;\uff1a\uff0c\uff1b\u2014\u2013\u200b-\u200d\u2060\ufeff\u00b7\u2022\u2219\u2027\u30fb\u00ad\u061c\u180e\u200e\u200f\u2028-\u202e\u2061-\u206f\u034f\u058a\u05be\u1400\u1806\u2010\u2011\u2012\u2015\u2e17\u2e1a\u2e3a\u2e3b\u2e40\u2e5d\u301c\u3030\u30a0\ufe31\ufe32\ufe58\ufe63\uff0d\uff0a\u204e\u2055\u2212\u2217\u2043\u204f\u02cd\u{1f7f0}\u{10EAD}" + SEPCUT_MARKS

// SEPCUT_CHARS is one class, shared by every reader that walks a cut. Beyond
// the punctuation a Chinese keyboard writes (the comma, stop, bar and colon in
// both widths) and the display's own marks, it holds the families a paste or a
// justified copy leaves INSIDE a value: the compatibility and invisible forms
// (U+FF0D, U+FE63, U+00AD, U+061C, U+180E, U+200E/F, U+2061-U+206F with
// U+2065 among them, U+034F), the dash punctuation (U+2010-U+2015, U+2E17,
// U+2E3A/B, U+301C, U+3030, U+10EAD and the rest of that block) and the line
// and bidi separators (U+2028-U+202E). The round-28 review measured the same
// key split by U+FF0D or U+2065 printed whole on the card, in hostText and on
// the terminal; the round-29 parity sweep measured the same for a typographic
// dash and for a cut whose groups are not all one width. A broader "anything
// but letters, digits and the key's punctuation" class was measured to cross
// closing frames ("...\"the" ate the quote and the next word), so the members
// stay enumerated.
// What keeps prose readable is not a narrower class but the question each
// reader asks of the JOINED body: a run of capitalised words is a name, and a
// join behind a field that names no credential refuses it (see wordyCamel),
// while the terminal's joins refuse it outright. Dropping characters from the
// class instead was measured to lose keys: "AKI-IOSFO-DNN7E-XAMP-LE" printed
// whole on the card and masked on the terminal.
// The grid's class adds the marks a cell cut writes that the prose walks never
// take: a dot, a colon, an ASCII hyphen, the dot operator, and the paste forms
// of the same marks a copy leaves between a cut's groups (the middot forms
// U+22C5, U+FE52, U+FF0E, U+2024, U+FE55, U+2F02, the turned comma U+201B and
// U+02D7, the full-width and small forms of the colon).
// A source constant ("HTTP_STATUS", "DEFAULT_TIMEOUT_") is one word a
// spreadsheet display cuts into all-caps groups: read as a chain of key cells
// a line of them was masked ("HTTP\u2026SIZE") and a page of them was quadratic
// (round-30 review: 32 KiB took 4.5 s of CPU on the card and 2.7 s on the
// terminal against HEAD's 0.3 s). Every arm that admits a cell asks
// CELL_CONST first, as the dense reader's own all-caps-underscore guard
// already did; a key's groups ("AKIA", "IOSFODN") never carry the underscore.
const CELL_CONST = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+_?$/
const CARD_GAP_CHARS = ".:," + SEPCUT_CHARS + "\u22c5\ufe52\uff0e\u2024\ufe55\u2f02\u201b\u02d7-"
// a spaced cut's gap is marks with blanks around them, and the marks come in
// as readily as two runs: the next group's own leading hyphen stands behind
// the bar ("123e4567-e89b-12d3  |  -a456-426614174000"). One run of marks read
// that gap as no cut at all, the pair masked only the half behind it, and
// the UUID's first sixteen characters printed beside the ellipsis (the
// round-30 residual sweep, measured on the round-30 tree)
const SEPCUT_SPACED_GAP = new RegExp("^(?:[ \\t\\u00a0\\u3000]{0,2}[" + CARD_GAP_CHARS + "]{1,3}){1,2}[ \\t\\u00a0\\u3000]{0,2}$", "u")
const CARD_GAP_TEST = new RegExp("[" + CARD_GAP_CHARS + "]", "u")
const CARD_CELLS = new RegExp("^[A-Za-z0-9\/_]{1,24}(?:[" + CARD_GAP_CHARS + "]+[A-Za-z0-9\/_]{1,24})+$", "u")
const CARD_CELLS_SPLIT = new RegExp("[" + CARD_GAP_CHARS + "]+", "gu")
const CARD_GAP_ONLY = new RegExp("^[" + CARD_GAP_CHARS + "]+$", "u")
const CARD_GAP_HEAD = new RegExp("^[" + CARD_GAP_CHARS + "]+", "u")
const CARD_GAP_TAIL = new RegExp("[" + CARD_GAP_CHARS + "]+$", "u")
// the marks a field's name is written with before its value. The CJK and
// compatibility forms are the twins of the ASCII ones already here, and this
// engine's tables carried the ASCII spellings only until a Chinese-labelled
// line printed its secret whole (round-31's CJK label sweep, 2026-12-22).
// A full-width mark is never part of an ASCII key, so naming one here cannot
// cut a key's own text in half.
const LABEL_MARKS = '=:([{",\'`：，；＝（［｛;';
const SEPCUT = new RegExp("[" + SEPCUT_CHARS + "]+", "u")
// (the replace needs the g flag; the test must not have it — a global regexp
// carries lastIndex between calls, and the next test() would start mid-string)
const SEPCUT_ALL = new RegExp("[" + SEPCUT_CHARS + "]+", "gu")
const SEPCUT_TAIL = new RegExp("[" + SEPCUT_CHARS + "]+$", "u")
// material and separator alike: the walk must step over the separator to see
// what is on its other side
const SEPSTRETCH = new RegExp("[A-Za-z0-9+/=_.:-]|[" + SEPCUT_CHARS + "]", "u")
const sepSpacedCut = (s, letters) => {
  if (typeof s !== "string" || s.length > 32 * 1024 || !CARD_GAP_TEST.test(s)) return s
  const words = [...s.matchAll(/[^\s]+/g)]
  if (words.length < 2) return s
  // a short all-capitals cell is a key's group as often as a word: the CLI's
  // sideKey asks the same four-character floor (round-31 parity sweep: the
  // card's eight-character floor left "AKIA 𐺭 IOSF ODNN7EXAMPLE"'s head as
  // written while the terminal masked the whole key)
  const sideKey = (w) =>
    /^[A-Za-z0-9+/=_.-]+$/.test(w) && w.length >= 4 && !CELL_CONST.test(w) &&
    (VENDOR.test(w) || UUID.test(w) || /^[0-9a-f]{24,}$/i.test(w) || keyBody.test(w) ||
      (w.match(/[a-z][A-Z]/g) ?? []).length >= 2 ||
      (/^[A-Z0-9+/=_.-]+$/.test(w) && /[A-Z]/.test(w) && w.length >= 4) ||
      (/^[0-9a-f-]+$/i.test(w) && /\d/.test(w) && /[a-f]/i.test(w)) || /^\d{8,}$/.test(w))
  const out = []
  let from = 0
  const MARK_ONLY = CARD_GAP_ONLY
  const MARK_HEAD = CARD_GAP_HEAD
  const MARK_TAIL = CARD_GAP_TAIL
  const cellOf = (w) => {
    const lead = (w.match(MARK_HEAD) || [""])[0].length
    const trail = (w.match(MARK_TAIL) || [""])[0].length
    return w.slice(lead, w.length - trail)
  }
  // a cut's cell inside a quoted or bracketed value ("("AKIA - ODNN7EXA MPLE")")
  // is the material between the gap marks AND the frame characters around it:
  // the frame is the text's, the mask stands for the cells (round-30 corpus
  // sweep: the chain took " (" into the mask and the tail behind the closing
  // frame printed whole beside the ellipsis)
  const coreOf = (w) => {
    let lead = (w.match(MARK_HEAD) || [""])[0].length
    let trail = (w.match(MARK_TAIL) || [""])[0].length
    let c = w.slice(lead, w.length - trail)
    const head = c.match(/^[^A-Za-z0-9+/=_.-]+/)
    if (head) { lead += head[0].length; c = c.slice(head[0].length) }
    const edge = c.match(/[^A-Za-z0-9+/=_.-]+$/)
    if (edge) { trail += edge[0].length; c = c.slice(0, c.length - edge[0].length) }
    return { c, lead, trail }
  }
  // a run of key-material cells behind one mark is one key ("ghp_ , 16C7 ,
  // e42F , …", "AbCd1234, EfGh5678, IjKl9012"): pairing two cells at a
  // time left a chain read as loose pairs — or, with short cells, as
  // nothing at all — and the tail printed whole. The chain is masked as
  // one value when every cell is key material on its own and the joined run
  // reads as a key; a list of captions or a table is not (its cells fail the
  // one-by-one question).
  // a chain whose every cell is a caption is a list (the acceptance below);
  // when no non-caption cell follows, no chain from here can pass, and
  // walking it at every mark was quadratic on a long line of marks. A
  // separator word is no cell at all — the chain steps over it — so it must
  // not count as the non-caption that keeps the walk alive
  const nextNonCaption = new Array(words.length + 1)
  nextNonCaption[words.length] = words.length
  for (let i = words.length - 1; i >= 0; i -= 1) {
    const c = coreOf(words[i][0]).c
    nextNonCaption[i] = !c || MARK_ONLY.test(words[i][0]) || /^[A-Z][a-z]{2,}/.test(c) ? nextNonCaption[i + 1] : i
  }
  const chainOf = (i) => {
    if (nextNonCaption[i] === words.length) return { cells: [], last: i, end: 0 }
    const cells = []
    let at = i
    let last = i
    let end = 0
    for (let n = 0; n < 512 && at >= 0; n += 1) {
      const w = words[at][0]
      const { c: cell, trail } = coreOf(w)
      if (!cell || !/^[A-Za-z0-9+/=_.-]+$/.test(cell)) break
      // acceptance asks every cell the same question; one that fails it
      // fails any chain through it, so the walk can stop (marked as failed:
      // stopping silently would hand the shorter run to the acceptance)
      if (!(sideKey(cell) || (cell.length >= 2 && /\d/.test(cell) && !isKeyWord(cell, letters)))) return { fail: true, cells: [], last: i, end: 0 }
      cells.push(cell)
      last = at
      end = words[at].index + w.length - trail
      let r = at + 1
      while (r < words.length && MARK_ONLY.test(words[r][0])) r += 1
      if (r >= words.length) break
      // the gap is read between the cells' cores, not the words' edges: a
      // frame standing between two cells is the text's, and a chain that steps
      // over it puts one mask over a list of values (round-30 corpus sweep:
      // the frames stripped from the cores let a quoted list's items link, and
      // the joined mask's kept ends then folded eight characters of a key)
      const g = s.slice(end, words[r].index + coreOf(words[r][0]).lead)
      if (!SEPCUT_SPACED_GAP.test(g) || !/[ \t\u00a0\u3000]/.test(g)) break
      at = r
    }
    return { cells, last, end }
  }
  // A chain is tried only where it can start: a cell of prose ("invalid" in
  // an 8 KB "invalid · invalid …" line) is no first cell, and walking the
  // chain from every word made the read quadratic (measured: 495 ms against
  // HEAD's 14 on that line, after the same guard in maskSepChainHits).
  const startsChain = (w) => {
    const c = coreOf(w).c
    // a header name with its colon ("Content-MD5:", "X-Request-Id:") is the
    // label of the value behind it, not that value's first cell: the name's
    // own digit put it in a chain with the value beside it, and the mask ate
    // the name ("Content-MD5: 5d8cc72b7c0f6d5f" came out "Cont…6d5f") —
    // round-31 audit, group 3. The value behind it is read as its own word.
    if (/[:：]$/.test(w) && namePiece(c)) return false
    return Boolean(c) && /^[A-Za-z0-9+/=_.-]+$/.test(c) && (/\d/.test(c) || sideKey(c))
  }
  // acceptance asks every cell the same question: a cell is key material on
  // its own, or short material carrying a digit
  const cellKey = (w) => !CELL_CONST.test(w) && (sideKey(w) || (w.length >= 2 && /\d/.test(w) && !isKeyWord(w, letters)))
  // a run whose head carries a mark glued to a word of plain letters is a
  // sentence's or a list's, not a cut's ("akia: \"AKIAIOSF…\"",
  // "(\"sk-preset\", \"sk-foreign\")"): the label keeps its own shape and the
  // value behind it is read by the per-word pass (round-30 corpus sweep). The
  // name is a name written in any case — "TOKEN: xoxb-…" is the same frame, and
  // the caps form was joined into the mask and printed "TOKE…cdef" (round-31)
  const gluedHead = (w) => {
    const core = coreOf(w)
    return (w.match(MARK_TAIL) || [""])[0].length > 0 && /^[A-Za-z][A-Za-z0-9_-]*$/.test(core.c)
  }
  // two vendor fronts are two values ("sk-preset" beside "sk-foreign", two
  // "ghp_" tokens in a list), never one key cut once: joining them wrote one
  // mask over a list. A real cut carries the front once, at its head.
  const twoFronts = (a, b) => VENDOR.test(a) && VENDOR.test(b)
  // key-material cells joined by blanks alone after a chain or a pair are the
  // rest of the same value ("AKIAIOSF - ODNN7EXA MPLE", quoted or bare). The
  // run used to be handed back to the space readers, but those cannot see a
  // value inside a frame: masking the cut's cells and printing the tail behind
  // the closing quote left eight characters of the key in the clear (round-30
  // corpus sweep). This reader takes the tail itself, and the frames print.
  // a short all-capitals word is a key's last group as often as it is a word
  // ("… ODNN7EXA MPLE"), and the tail cell carries no digit: the tail question
  // sees it even though the chain's own sideKey keeps its eight-character floor
  const runTail = (atW, stopAt) => {
    const cells = []
    let at = atW
    let stop = stopAt
    for (;;) {
      let r = at + 1
      while (r < words.length && MARK_ONLY.test(words[r][0])) r += 1
      if (r >= words.length) break
      const rw = words[r][0]
      const core = coreOf(rw)
      if (!core.c) break
      if (!/^[ \t\u00a0\u3000]+$/.test(s.slice(stop, words[r].index + core.lead))) break
      const c = core.c
      if (!/^[A-Za-z0-9+/=_.-]+$/.test(c) || CELL_CONST.test(c)) break
      if (!(sideKey(c) || (/^[A-Z0-9+/=_.-]+$/.test(c) && /[A-Z]/.test(c) && c.length >= 4))) break
      cells.push(c)
      at = r
      stop = words[r].index + rw.length - core.trail
    }
    return { cells, at, stop }
  }
  // a head joined to the word before it by blanks alone is the space
  // readers' run, not a cut's head: masking from the middle of the run
  // printed the value's front beside the ellipsis (round-31 audit: after
  // round 30's two-run gap, "ms-aaaa11 11-bbbb-2 222-cccc- 333344445 555"
  // masked from "222-" on the card, its first eighteen characters in the
  // clear, while the commit before round 30 and the terminal masked the
  // whole). The run is left to the readers whose own walk covers it.
  const blankJoinedHead = (i) => {
    if (i < 1) return false
    const pw = words[i - 1][0]
    const core = coreOf(pw)
    if (!core.c || !/^[A-Za-z0-9+/=_.-]+$/.test(core.c)) return false
    if (!/^[ \t 　]+$/.test(s.slice(words[i - 1].index + pw.length, words[i].index + coreOf(words[i][0]).lead))) return false
    return sideKey(core.c) || (/^[A-Z0-9+/=_.-]+$/.test(core.c) && /[A-Z]/.test(core.c) && core.c.length >= 4)
  }
  for (let i = 0; i + 1 < words.length; i += 1) {
    if (startsChain(words[i][0])) {
      const { cells, last, end, fail } = chainOf(i)
      if (!fail && cells.length >= 2) {
        // a field's name in front of the first cell ("token=ghp_… ‐ …") is
        // the text's and stays printed; the mask stands for the value behind
        // it (round-30 review: the widened chain took "token=" into the mask)
        const [frame0, body0] = framedCells(cells[0])
        const parts = frame0 ? [body0, ...cells.slice(1)] : cells
        const tail = runTail(last, end)
        const joined = parts.concat(tail.cells).join("")
        // a cell that is a whole key on its own is a value, not a piece:
        // two of them are two keys, and joining them put one mask over both
        if (
          joined.length >= 16 &&
          !blankJoinedHead(i) &&
          !gluedHead(words[i][0]) &&
          !twoFronts(parts[0], parts[1] ?? "") &&
          parts.every(cellKey) &&
          !parts.every((w) => /^[A-Z][a-z]{2,}/.test(w)) &&
          (spanReadsKey(joined, letters) ||
            (joined.length >= 16 && /^[0-9a-f]+$/i.test(joined) && /[a-f]/i.test(joined) && /\d/.test(joined)))
        ) {
          out.push(s.slice(from, words[i].index + coreOf(words[i][0]).lead + frame0.length), maskToken(joined))
          from = tail.cells.length ? tail.stop : end
          i = tail.cells.length ? tail.at : last
          continue
        }
      }
    }
    const a = words[i][0]
    // the mark is its own word when it has blanks on both sides (" | "):
    // the pair is the words either side of it, and the gap between them
    // carries the mark as the cut's spelling
    let k = i + 1
    while (k < words.length && MARK_ONLY.test(words[k][0])) k += 1
    if (k >= words.length) continue
    const b = words[k][0]
    const ca = coreOf(a)
    const cb = coreOf(b)
    const A = ca.c
    const B = cb.c
    if (!A || !B) continue
    if (blankJoinedHead(i)) continue
    // the pair's gap is the cores' own, as the chain's: a frame between the
    // two words is the text's and ends the cut
    const gap = s.slice(words[i].index + a.length - ca.trail, words[k].index + cb.lead)
    if (!SEPCUT_SPACED_GAP.test(gap) || !/[ \t\u00a0\u3000]/.test(gap)) continue
    if (/^[A-Z][a-z]{2,}/.test(A) && /^[A-Z][a-z]{2,}/.test(B)) continue
    const tail = runTail(k, words[k].index + cb.lead + B.length)
    const joined = A + B + tail.cells.join("")
    if (joined.length < 16 || !sideKey(A) || !sideKey(B)) continue
    if (gluedHead(a) || twoFronts(A, B)) continue
    if (!spanReadsKey(A + B, letters) && !spanReadsKey(joined, letters)) continue
    out.push(s.slice(from, words[i].index + ca.lead), maskToken(joined))
    from = tail.cells.length ? tail.stop : words[k].index + cb.lead + B.length
    i = tail.cells.length ? tail.at : k
  }
  return out.join("") + s.slice(from)
}
// a digest a table split across sibling cells ("<tr><td>5f3a9c1e</td><td>
// 8b7d2460</td><td>1a2b3c4d</td></tr>"): the row reading in maskKeys works
// word by word, so an attribute's own space ("<td class=\"x\">…") or a line
// break between cells split the row before it could be judged, and the cells
// printed whole while the joined run was a key. The run is read here on the
// text as the server wrote it, under the CLI's guards: every cell is one run
// of key characters, no two are captions, and the joined value carries a
// digit and reads as a key. The tags print as typed — the run's first opening
// tag and last closing tag stay, with the mask between them.
const maskCellRows = (s, letters = true) => {
  if (typeof s !== "string" || !/<t[dh][\s>]/i.test(s)) return s
  return s.replace(/(?:<t[dh][^>]*>[^<>]*<\/t[dh]>[ \t\r\n]*){2,}/gi, (run) => {
    const cells = [...run.matchAll(/<t[dh][^>]*>([^<>]*)<\/t[dh]>/gi)].map((m) => m[1])
    if (!cells.every((c) => /^[A-Za-z0-9+/=_.-]{2,16}$/.test(c))) return run
    if (cells.filter((c) => /^[A-Z][a-z]{2,}/.test(c)).length >= 2) return run
    const joined = cells.join("")
    if (joined.length < 16 || !/\d/.test(joined) || !(isKeyWord(joined, letters) || keyBody.test(joined))) return run
    const firstOpen = /<t[dh][^>]*>/i.exec(run)[0]
    return firstOpen + maskToken(joined) + run.slice(run.lastIndexOf("</"))
  })
}

// A credential field name ("DB_PASSWORD") is a label, not key material, but
// several readers see the all-caps word alone and mask it once its value is a
// mask. Protect the names while the readers run, then put them back; the value
// itself is masked by maskCredLabels before protection.
const CRED_FIELD_NAME = /([A-Za-z0-9_]{0,64}(?:PASSWORD|PASSWD)[A-Za-z0-9_]{0,64})(?=\s*=)/gi
const protectCredFields = (s) => {
  if (typeof s !== "string" || !s.includes("=") || !/(?:PASSWORD|PASSWD)/i.test(s)) return { text: s, names: [] }
  const names = []
  let base = 100000
  while (s.includes(`（${base} 字符）`)) base += 1
  const text = String(s).replace(CRED_FIELD_NAME, (name) => {
    const n = names.length
    const placeholder = `（${base + n} 字符）`
    names.push([placeholder, name])
    return placeholder
  })
  return { text, names }
}
const restoreCredFields = (s, names) => {
  for (const [placeholder, name] of names) s = s.split(placeholder).join(name)
  return s
}

// maskKeys judges one word, and a b64 key glued to a word or a page is one
// word to it: "AbCd1234+/EfGh5678+/IjKl9012==aaaa" printed 30 characters of
// the key on the card while the terminal masked it whole. Read a run of b64
// characters carrying a padding or a plus first, and mask the key-shaped part
// around the mark: the mark is the body's seam, so a plain word past it stays
// as written. Lowercase phrases ("foo+bar+baz+qux") and arithmetic have no
// case mix and no padding and are left alone.
// the full-width forms of the same characters: a key pasted in full width
// folds to the ASCII key one code point at a time, and beside a word it
// stayed one word to the wide readings (measured: it printed whole on the
// card while its ASCII form was masked).
const B64_SEAM = /(?:[A-Za-z0-9+/=_-]|[\uFF21-\uFF3A\uFF41-\uFF5A\uFF10-\uFF19\uFF0B\uFF0F\uFF1D\uFF3F\uFF0D]){12,}/
const maskB64Run = (s, letters) => {
  if (typeof s !== "string" || s.length < 16 || (!/[+=＋＝]/.test(s))) return s
  return s.replace(B64_SEAM, (run) => {
    // the wide form is read as its fold, when the fold keeps every index
    let scan = run
    if (/[^\x00-\x7f]/.test(run)) {
      scan = run.normalize("NFKC")
      if (scan.length !== run.length) return run
    }
    if (!/[A-Za-z]/.test(scan) || !/\d/.test(scan)) return run
    // a body past the window is the long-base64 reading's own (the terminal
    // masks a 96+ character body whole): the wide spelling gets the same
    // reading — the whole run, with the long reading's own questions (a
    // path's run, or a run with no mark, stays as written)
    if (scan.length >= 97 && scan.length <= 4096 && /[+=]/.test(scan) && !scan.includes("//") && !scan.startsWith("/")) return maskToken(run)
    // a page of middots or "+"s is not a key: past 4 096 marks the run is a
    // page of seams, not one key with a few. (The length itself is no bound —
    // a display glues the key to a page without a blank, and the whole page
    // is one run — so each mark is judged on its own window instead.)
    let best = null
    let marks = 0
    for (let mark = 0; mark < scan.length; mark += 1) {
      if (scan[mark] !== "+" && scan[mark] !== "=") continue
      if (marks++ >= 4096) return run
      if (scan[mark] === "=" && scan[mark + 1] !== "=" && scan === run) continue
      // every walk stops at the body's own 256 characters: the length check
      // below rejects anything longer anyway, and walking a page once per
      // mark was 45 s of cpu on 4 000 marks (measured). A walk that runs
      // past the bound has no body of a key's length on that side.
      // (a walk stopped by the bound leaves a body longer than the length
      // check allows — at least 257 characters — so the truncated start needs
      // no flag: it is rejected below like any other over-long one)
      const BACK = 256
      let a = mark
      while (mark - a < BACK && a > 0 && /[A-Za-z0-9_+\/-]/.test(scan[a - 1])) a -= 1
      // "=" padding is the body's end ("...9012==aaaa": "aaaa" is the
      // text's), and a "+" is a seam in the body, so its run continues to
      // the following "=" or the end of the b64 run
      let b = mark + 1
      if (scan[mark] === "=") {
        while (b < scan.length && scan[b] === "=" && b - mark <= BACK) b += 1
        // a wide run's padding can sit mid-run with the page's cells glued
        // behind it; only a run that is already ASCII hands the shape back
        if (b < scan.length && scan === run) continue
      } else {
        while (b < scan.length && b - mark <= BACK && /[A-Za-z0-9_+\/-]/.test(scan[b])) b += 1
        let e = b
        while (e < scan.length && e - mark <= BACK && scan[e] === "=") e += 1
        b = e
      }
      // the body starts at the mark's own word, or at the separator just
      // before it: a display glues the key behind a page's last cell
      // ("…/1/AbCd1234+/…"), and walking back through the page's characters
      // made one body of the page and the key — past the length bound, and
      // the key went whole. Test the two starts and take the longest that
      // reads as b64.
      const from = Math.max(0, mark - BACK)
      const slashRel = scan.slice(from, mark).lastIndexOf("/")
      const sepAt = slashRel >= 0 ? from + slashRel + 1 : -1
      for (const a0 of sepAt > a && sepAt < mark ? [a, sepAt] : [a]) {
        const len = b - a0
        if (len < 12 || len > 256 || (best && len <= best.len)) continue
        const body = scan.slice(a0, b)
        // the padding is the key's own evidence: a b64 body ends at its
        // "=" run, and a run that does not is a regex class or a path
        // segment in code ("[A-Za-z0-9_+/=.-]"), which the card keeps as
        // text. (The same guard keeps a "name=value" out.) Padding can be a
        // single "=" — 23 data characters and one "=" is valid base64 — but
        // only mid-run, glued to text the way the reader's other shapes are
        // ("…9012=aaaa"), or in a run only this fold reader knows (a
        // full-width spelling reads as its ASCII form nowhere else — there
        // any body that ends at its "=" run counts); a plain ASCII "=" that
        // ends the run is how a regex class or "name=value" reads, and the
        // clean end-of-token forms are the other readers' own.
        const padEnd = scan[b - 1] === "="
        // a character class's "/=" pairs are the class's own idiom
        // ("[A-Za-z0-9+/=_.-]"): a key's padding follows a data character,
        // never the class's separator
        const padBefore = /[A-Za-z0-9]/.test(scan[b - 2] ?? "")
        if (!body.includes("==") && !(padEnd && scan !== run) && !(body.includes("+") && b < scan.length && padBefore)) continue
        // a path's folder is a lowercase word between two separators; the
        // path reader owns such a body, and masking across it took the
        // folder into the mask. A b64 body's own slashes sit between key
        // material and stay.
        if (body.split("/").some((seg) => /^[a-z]{2,}$/.test(seg))) continue
        if (!base64y(body)) continue
        best = { a: a0, b, len }
      }
    }
    if (!best) return run
    return run.slice(0, best.a) + maskToken(run.slice(best.a, best.b)) + run.slice(best.b)
  })
}

// an inline markup run inside a value ("<b>AbCd1234+/Ef</b><span>Gh5678+/
// IjKl9012==</span>", "<em>AbCd1234+/EfGh</em> 5678+/IjKl9012=="): the word
// reading judges one word, and the tags' own letters broke every shape
// question — the halves' windows printed beside a mask on every door
// (measured 2026-12-06). The tags are markup around one key: the chain of
// pieces (a blank or a tag run between them) joined is handed to the card's
// b64 and path readings and its word question, and when one of them takes it
// each piece is masked where it stands — the tags and their order stay as
// written, and a frame the head carries ("token=") keeps its name. A chain of
// prose ("<b>hello</b><i>world</i>") joins to a word no reading takes and
// keeps its markup, and a chain carrying "…" is the cut reading's own.
const TAGCHAIN = /[A-Za-z0-9+/=_-]{8,}(?:(?:[ \t\r\n]{1,2}|<[^<>]*>)+[A-Za-z0-9+/=_-]{8,})+/g
const TAG_OR_PIECE = /<[^<>]*>|[A-Za-z0-9+/=_-]{8,}/g
const maskTagJoin = (s, letters) => {
  if (typeof s !== "string" || !s.includes("<") || !s.includes(">")) return s
  return s.replace(TAGCHAIN, (chain) => {
    if (!chain.includes("<") || chain.includes("…") || chain.length > 4096) return chain
    const joined = chain.replace(/<[^<>]*>|[ \t\r\n]+/g, "")
    // a plain grid ("<td>9f8e7d6c</td>…") is the cell readings' own: they
    // join the row and keep its tags (a mask written here first printed each
    // cell as "（N 字符）" and the row reading never saw it). The shapes this
    // pass owns carry a b64 marker or a vendor front.
    if (!(/[+/=]/.test(joined) || joined.includes("/") || VENDOR.test(joined))) return chain
    const frame = B64_HEADFRAME.exec(joined)
    const value = frame ? joined.slice(frame[0].length) : joined
    if (value.length < 12) return chain
    if (!(isKeyWord(value, letters) || maskB64Run(value, letters) !== value || pathKey(value, letters) !== value)) return chain
    return chain.replace(TAG_OR_PIECE, (m) => {
      if (m.startsWith("<")) return m
      const keep = frame && m.startsWith(frame[0]) ? frame[0] : ""
      return keep + maskToken(m.slice(keep.length))
    })
  })
}
// A value the text wrote as a list of quoted pieces — key = "AKIA", "IOSF",
// "ODNN", "7EXA", "MPLE" (a log line's JSON array of a token cut into groups,
// a display that put one group inside each pair of quotes). Every piece sits
// under the floors on its own, and a quote is a word's mark to the run
// readers: no reading took the list, and the whole key printed on the card
// while the CLI masked it (round-31 audit, measured 2026-12-19). The CLI
// reads such a list twice over — its frame-aware maskCut head, and the
// quoted-gap cut — and both mask the list as one value.
//
// The reading here is the CLI's: the head is the first piece, a piece
// continues the run while its own material is short (sixteen characters, the
// quoted-gap bound) or is a body the run reads on (a case-flipping group, the
// CLI's own test), and the joined pieces have to read as one key. A piece
// that opens its own long value ends the run: two whole keys written as a
// list are two values, and each is masked where it stands — which is what
// the CLI's word pass writes.
const QPIECE = /(["'`])([A-Za-z0-9+/=_.:-]{1,512})\1|\u201c([A-Za-z0-9+/=_.:-]{1,512})\u201d|\u2018([A-Za-z0-9+/=_.:-]{1,512})\u2019/g
// the gap that links two pieces of one list: a comma with up to four blanks
// on each side, or blanks alone. A line break is not this list's separator
// (an array that wrapped is the run readers' own), and two quotes with
// nothing between them are two values.
const QLINK = /^[ \t]{0,4},[ \t]{0,4}$|^[ \t]{1,4}$/
function maskQuotedRun(s, letters) {
  if (typeof s !== "string" || s.length > 32 * 1024) return s
  if (!/["'\u2018\u2019\u201c\u201d`]/.test(s)) return s
  // the pieces, with where their own material sits in the text
  const pieces = []
  for (const m of s.matchAll(QPIECE)) {
    const mat = m[2] ?? m[3] ?? m[4]
    pieces.push({ mat, open: m.index, at: m.index + 1, end: m.index + 1 + mat.length, after: m.index + m[0].length })
  }
  if (pieces.length < 2) return s
  // the pieces of one list: two of them are one list when the gap between
  // them is the list's own separator
  const lists = []
  let list = [pieces[0]]
  for (let q = 1; q < pieces.length; q += 1) {
    if (QLINK.test(s.slice(pieces[q - 1].after, pieces[q].open))) list.push(pieces[q])
    else {
      lists.push(list)
      list = [pieces[q]]
    }
  }
  lists.push(list)
  const out = []
  let from = 0
  for (const items of lists) {
    // a list of one piece is no list: the word readers own that piece, and
    // their masks keep their own span
    if (items.length < 2) continue
    let i = 0
    while (i < items.length) {
      let j = i
      while (j + 1 < items.length && readsOn(items[j + 1])) j += 1
      const body = items.slice(i, j + 1).map((t) => t.mat).join("")
      // (the joined pieces have to read as one key: the clean join, or the
      // span as it was written — the quotes and commas between the pieces are
      // the CLI's own bodyT, and the card's isKeyWord answers it the way the
      // CLI's isKey does. A list of words joins to a word no reading takes, a
      // list of names ("CustomerName", "ContactEmail") carries no numeral,
      // and a list of numbers has no letters.)
      // a piece that is a whole key on its own is a value: the run it heads
      // merges only when the clean join reads as a key too ("5f3a9c1e7d6c5b4a"
      // "3f2e1d0c9b8a7654" is a 32-hex digest), not when only the span as
      // written does — the sixteen hex inside '{"request_id":"3f2b…","status"}'
      // made the span read as a key and pulled the next field into the mask
      // (round-31 audit, group 3)
      const whole = items[i].mat.length >= 12 && isKeyWord(items[i].mat, letters) && (frontLed(items[i].mat) || /[0-9]/.test(items[i].mat))
      // a list whose every piece is a written name is a list of names —
      // "status200", "retryFalse", "codeENOENT", "Qwen3-Max" — and not one key
      // cut up: a key's group carries its capitals inside the run and no
      // spelled word that long. The list went out as one mask
      // ('["status200", "retryFalse", "codeENOENT"]' came out '["stat…OENT"]')
      // — round-31 audit, group 3
      const named = items.slice(i, j + 1).every((t) => namePiece(t.mat))
      if (
        !named &&
        body.length >= 16 &&
        body.length <= 128 &&
        MAYKEY(body) &&
        (vendorBody(body) || (/[0-9]/.test(body) && (isKeyWord(body, false) || (!whole && isKeyWord(s.slice(items[i].at, items[j].end), false)))))
      ) {
        out.push(s.slice(from, items[i].at), maskToken(body))
        from = items[j].end
        i = j + 1
        continue
      }
      // (a piece that is a whole key of its own is masked where it stands:
      // two whole keys written as a list are two values, and the CLI's word
      // pass masks each of them apart. A piece with no numeral and no
      // vendor's front is a word, and the word readers judge it.)
      const one = items[i]
      if (j === i && one.mat.length >= 12 && isKeyWord(one.mat, letters) && (frontLed(one.mat) || /[0-9]/.test(one.mat))) {
        out.push(s.slice(from, one.at), maskToken(one.mat))
        from = one.end
      }
      i += 1
    }
  }
  return out.length ? out.join("") + s.slice(from) : s
}
// a join that carries a vendor's front is a key whatever its body's case:
// the front is the evidence ("AKIAIOSF" beside "AKIAIOSF" is two halves of
// one key's front, and the CLI's quoted-gap cut reads it as one value)
const vendorBody = (b) => {
  if (!frontLed(b)) return false
  const rest = b.replace(/^(?:sk_(?:live|test)_|sk-|gsk_|gh[pousr]_|github_pat_|glpat-|xox[abposr]-|akia|asia|aida|aliyun|sg\.|xapp-|ms-)/i, "")
  // a provider id behind a vendor front ("sk-preset", "sk-foreign") is a
  // name, not a key: its pieces are words, and the CLI's quoted gap takes
  // the front's own evidence only when the joined body carries a numeral or
  // a vendor id's uppercase run
  if (/^[a-z]+(?:[-_][a-z]+)+$/i.test(rest)) return /[0-9]/.test(rest) || /[A-Z]{6,}/.test(rest)
  return rest.length >= 8 && /^[A-Za-z0-9+/=_.-]+$/.test(rest)
}
// a piece continues the run while its material is short (the quoted-gap
// bound) or is a body the run reads on: the CLI's own test, a group that
// flips its case every character ("IjKlMnOpQrSt"). A piece with a front of
// its own does not continue it — the CLI reads the front behind the quote
// as a new value, and two keys in a list are two values.
const readsOn = (t) => {
  if (t.mat.length <= 16) return true
  const x = t.mat
  if (x.length >= 7 && /[a-z]/.test(x) && /[A-Z]/.test(x) && !/[a-z]{3,}/.test(x) && !/[A-Z]{3,}/.test(x)) return true
  // a long body of alternating digits and letters ("e6f7a8b9c0d1e2f3a4b5c6d")
  // continues the run as a cut's group does: no word of prose is written so,
  // and the CLI's run reader joins the same pair ('ms-1a2b3c4d5'
  // 'e6f7a8b9c0d1e2f3a4b5c6d' -> 'ms-1…5c6d', a sync suite fixture)
  return x.length >= 7 && /[0-9]/.test(x) && /[A-Za-z]/.test(x) && !/[A-Za-z]{3,}/.test(x)
}
// A value written half in ASCII and half in full width ("AKIAIOSF
// ＯＤＮＮ７ＥＸＡＭＰＬＥ", or a vendor key followed by its full-width tail) is
// no ASCII word to the walks above: the wide characters are no word to them
// and each piece is short on its own. The CLI reads such a value through its
// folded-span reading (foldedSpans); the card's maskWide reads only a value
// that opens like a ModelScope key, so the mixed spelling went out whole on
// the card while the terminal masked it (round-31 parity sweep). This reader
// takes the span the terminal's takes — the words that fold and the key
// material standing around them — and asks the card's own readings of the
// folded body. The mask keeps the value's own ends as typed, as the
// terminal's does ("AKIA…ＭＰＬＥ").
const maskFoldSpan = (s, letters) => {
  if (typeof s !== "string" || s.length > 32 * 1024 || !/[^\x00-\x7f]/.test(s)) return s
  const words = [...s.matchAll(/[^\s]+/g)]
  if (words.length < 2) return s
  const KEYCH = /^[A-Za-z0-9+/=_.-]+$/
  const folds = (w) => /[^\x00-\x7f]/.test(w) && w.normalize("NFKC") !== w
  // key material: the key's alphabet, carrying a digit or a capital, and no
  // written word ("is", "invalid" end the span; "Key" before it is the text's)
  const keyMat = (t) => KEYCH.test(t) && (/\d/.test(t) || /[A-Z]/.test(t)) && !/^[a-z]{2,}$/.test(t) && !/^[A-Z][a-z]{2,}$/.test(t)
  const out = []
  let from = 0
  let i = 0
  while (i < words.length) {
    const seed = words[i][0]
    // (a mask we wrote is not a span: "…" folds to three dots, and a page of
    // masks read as one span came back as one mask — the round-32 suite's
    // "a page of masks is not read as one cut")
    if (seed.includes("…") || !folds(seed) || !keyMat(seed.normalize("NFKC"))) {
      i += 1
      continue
    }
    let start = i
    let end = i
    const spanStart = (k) => words[k].index
    const spanEnd = (k) => words[k].index + words[k][0].length
    while (start > 0 && spanEnd(end) - spanStart(start - 1) <= 96 && !words[start - 1][0].includes("…") && keyMat(words[start - 1][0].normalize("NFKC"))) start -= 1
    while (end + 1 < words.length && spanEnd(end + 1) - spanStart(start) <= 96 && !words[end + 1][0].includes("…") && keyMat(words[end + 1][0].normalize("NFKC"))) end += 1
    const body = words.slice(start, end + 1).map((w) => w[0].normalize("NFKC")).join("")
    if (body.length >= 16 && body.length <= 128 && KEYCH.test(body) && /[A-Za-z]/.test(body) && maskAllRaw(body, letters) !== body) {
      out.push(s.slice(from, spanStart(start)), maskToken(s.slice(spanStart(start), spanEnd(end))))
      from = spanEnd(end)
    }
    i = end + 1
  }
  return out.length ? out.join("") + s.slice(from) : s
}
const maskAllRaw = (s, letters) => maskKeys(maskSpaced(maskCut(maskSpaced(maskCells(maskCaps(maskFoldSpan(maskWide(sepSpacedCut(maskSep(maskCellCut(wideCut((typeof s === "string" ? maskQuotedRun(maskStructured(maskCellRows(s, letters)).replace(GLUE, ""), letters) : s), letters), letters), letters), letters), letters), letters), letters), letters), letters, false), letters), letters), letters)
// a key cut by one blank per cut — a line wrap, a paste broken at a terminal
// width — is two words to every word reading and two pieces to the b64 and
// path readers, which judge a contiguous run: the first half printed beside a
// mask over the second ("AbCd1234+/Ef\nGh56…aaaa" on every door, measured
// 2026-12-05; the "==" family survived because maskSpaced's run reading joins
// across blanks, the single "=" families had no such joiner). The chain of
// b64 pieces is joined back and handed to the two readers that own the uncut
// form — maskB64Run for a body carrying "+" or "=", pathKey for one cut by
// "/" — and only a body either of them masks is masked here. Every piece is
// 8+ characters of the key alphabet joined by one or two blanks, and the
// joined body must pass a reader's own questions, so "Documents Images"
// joins to a word neither takes. A value behind a frame ("token=ghp_…" cut
// by a tab) is not this pass's: the frame name is no key material, the other
// readings join that value whole, and masking a piece of it here first broke
// their join (measured: "token=ghp_…" left its tail). The evidence is asked
// of the value alone, after a frame the joined head carries. Past 4 096
// characters the chain is a page, not a wrapped key, and it is left as
// written.
const B64_CHAIN = /[A-Za-z0-9+/=_-]{8,}(?:[ \t\r\n]{1,2}[A-Za-z0-9+/=_-]{8,})*(?:[ \t\r\n]{1,2}[A-Za-z0-9+/=_-]{1,7}(?![A-Za-z0-9+/=_-]))?/g
const B64_HEADFRAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,15}[=:([{,"'`<]/
const maskCutJoin = (s, letters) => {
  if (typeof s !== "string" || s.length < 17 || !/[ \t\r\n]/.test(s)) return s
  return s.replace(B64_CHAIN, (chain) => {
    // a key wrapped at a width that leaves its last piece under the chain's
    // own eight-character segment floor would mask the rest and print that
    // piece beside the mask's tail ("wJal…EKEY" + "abc123" — eight contiguous
    // characters of the body, measured 2026-12-07; a slash key's pad piece
    // "2=aaaa" leaked the same way at two widths). The optional short tail
    // in the pattern reads that piece in when it is key material the floors
    // miss — a digit or a capital in one to seven characters, the same rule
    // the space run uses — and the joined value still has to be masked by one
    // of the two readers below, so a short word after a long one is never
    // eaten on a guess ("documentation 2026" stays prose to both).
    const parts = chain.split(/[ \t\r\n]{1,2}/)
    const tailPiece = parts.length >= 2 && parts[parts.length - 1].length < 8 ? parts[parts.length - 1] : ""
    // a word after the chain is prose: a short one with no digit or capital
    // ("…== the"), or a capitalised word ("Failed") whose capital passed the
    // evidence test above. Returning the whole chain as written left the key
    // in the clear ("AbCd1234+/EfGh5678 IjKl9012== the" printed
    // "AbCd1234+/EfGh…12==" — thirteen characters of the body, found by the
    // round-2 review, measured 2026-12-07): the chain before the word is read
    // again without it, and the word prints as written behind the mask. The
    // joined value still has to be masked by one of the two readers below,
    // so a short word after a long one is never eaten on a guess
    // ("documentation 2026" stays prose to both).
    if (tailPiece && (!/[0-9A-Z=+]/.test(tailPiece) || /^[A-Z][a-z]{2,}$/.test(tailPiece))) {
      const head = chain.slice(0, chain.length - tailPiece.length).replace(/[ \t\r\n]+$/, "")
      return maskCutJoin(head, letters) + chain.slice(head.length)
    }
    // a lone word is no cut: a chain needs a piece on each side of a gap
    if (!/[ \t\r\n]/.test(chain)) return chain
    const joined = chain.replace(/[ \t\r\n]+/g, "")
    if (joined.length > 4096) return chain
    const frame = B64_HEADFRAME.exec(joined)
    const value = frame ? joined.slice(frame[0].length) : joined
    if (value.length < 12) return chain
    if (maskB64Run(value, letters) === value && pathKey(value, letters) === value) return chain
    // the frame names the value and stays as written; the mask stands for the
    // value alone (a frame swallowed into the mask hid the field's name)
    return frame ? chain.slice(0, frame[0].length) + maskToken(value) : maskToken(joined)
  })
}
const maskAll = (s, letters) => {
  if (typeof s !== "string") return s
  const { text, names } = protectCredFields(maskLabelValue(maskCredLabels(s)))
  // the b64 reading runs last: the join readings above are opaque to a mask,
  // and a fragment masked first would stop maskSpaced from reading a key cut
  // by a space ("AbCd…+/Ef Gh5678+/IjKl 9012==" stayed half-masked)
  // (the blank-cut join runs first for the same reason: a word pass masks
  // each half on its own, and a half already masked is no piece to join —
  // "AbCd1234+/Ef\nGh56…aaaa" was maskKeys' doing before the join could see
  // the whole body)
  const out = seamMerge(maskB64Run(maskUrlCreds(maskAllRaw(maskCutJoin(maskTagJoin(text, letters), letters), letters)), letters))
  return restoreCredFields(out, names)
}

// maskSep reads a key cut by punctuation: a comma, a bar, a full-width stop or
// bar, an ideographic comma, a semicolon, a dash, or a joiner a copy left
// between the pieces. CONTRIBUTING promises the card reads a key cut by a
// comma, a bar or a full-width stop; measured, it did none of them — the word
// walk sees "ms-0123,4567,…" as one word (no space in it) and the per-word
// pass has no reading for a body holding punctuation, so all 32 characters of
// the body went out on the card while the CLI, whose splitKey does read it,
// masked the same text.
//
// The separators are taken out of the stretch and the body is asked the card's
// own questions — a front that leads it and a body that reads as one, or, when
// no front leads it, the same word-level question every other reading asks.
// (A digest, a UUID or a vendor key written one group per cell carries no ms-
// front at all: measured, "0123,4567,89ab,cdef,…" and a UUID cut the same way
// went out whole on the card, in hostText and on the terminal, while the
// contiguous spellings were masked everywhere.) The mask stands for the key;
// the punctuation it was cut by does not stay, because what a mask shows is
// four key characters at each end, not the display's separators.
// (the full-width colon, comma and semicolon are a Chinese IME's own: the key
// on this keyboard cut by them was masked by the terminal and printed whole
// on the card.)
// (a display's middot is a cut's spelling here too: a key separated by one is
// a key, and leaving it out of the stretch masked the piece before it and
// printed the rest of the key behind the mask's own last four — measured on
// "token=&#34;<key before middot>·<rest>&#34;")
// cpOffsets maps code-point indices of a [...s] array back to UTF-16 offsets in
// s. Every pass that walks code points (so an emoji or a rare CJK character is
// one step) writes its output with s.slice(), which counts UTF-16 units: with a
// surrogate pair in front of the key the two disagreed, and the mask ate the
// space beside it, repeated the key's last character and left an orphaned half
// ("🙂🙂 0123,4567,…" came out "🙂\ud83d0123…456767"). The table is one linear
// pass and the slice reads it.
const cpOffsets = (chars) => {
  const off = new Int32Array(chars.length + 1)
  let at = 0
  for (let i = 0; i < chars.length; i += 1) {
    off[i] = at
    at += chars[i].length
  }
  off[chars.length] = at
  return off
}
// A chain of key-material cells on either side of marks, joined by a mark with
// blanks ("9f8e7d6c5b • 4a39281706 • f5e4d3c2b1 • a0", "9f8e7d6c5b·  4a39…"),
// is one key: the stretch below stops at the first blank after a mark, and a
// second cell that reads as key material on its own makes the whole stretch
// prose — the first cells printed beside a mask, or every cell printed whole.
// The chain runs both ways while every hop is a mark with blanks and every cell
// passes the one-by-one question (the one sepSpacedCut's chain asks), the two
// shortest ends included ("… • a0" is the key's own tail), and the joined run
// has to read as a key. A list of captions is not a chain (a caption either
// side of a separator is a list's; a model's name with its version — "Qwen3" —
// is key-shaped, and a caption glued to nothing but letters is not).
// a sentence's head: a name carrying a year or a version, a host:port, or a
// word in capitals ("qwen2026", "ModelScope20261031", "ECONNREFUSED",
// "127.0.0.1:7890"). A key's own heads carry more case flips, a vendor front,
// or digits inside their pieces, and fail this.
const proseHead = (h) => {
  const caps = (h.match(/[A-Z]/g) ?? []).length
  if (/^[A-Za-z][A-Za-z0-9]{3,}$/.test(h) && /[a-z]/.test(h) && caps <= 2) return "word"
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?$/.test(h)) return "ip"
  if (/^[A-Za-z][A-Za-z0-9.-]*:\d{1,5}$/.test(h) && /[a-z]/.test(h) && caps <= 2) return "ip"
  if (/^[A-Z]{4,16}$/.test(h) && /[aeiouy]/i.test(h)) return "caps"
  return ""
}
// ...and a piece of it: a word, a short word of letters, a hyphenated word, or
// a word with a numeral tail ("qwen2026", "Node18"). Behind a host:port or a
// word in capitals, a piece in capitals ("refused the CONNECT") or another
// host:port is the sentence's too. A key's pieces keep digits inside them or
// flip case, and fail every arm here.
const prosePiece = (raw, head) => {
  const t = raw.replace(/^[^A-Za-z0-9]+/, "").replace(/[^A-Za-z0-9]+$/, "")
  const wordLike = (w) => /^[A-Za-z]+$/.test(w) && /[a-z]/.test(w) && /[aeiouy]/i.test(w)
  if (wordLike(t) || /^[A-Za-z]{1,3}$/.test(t) || /^[A-Za-z]+(?:-[A-Za-z]+)+$/.test(t)) return true
  if (/^[A-Za-z]+[0-9]{1,8}$/.test(t) && /[a-z]/.test(t) && /[aeiouy]/i.test(t) && (t.match(/[A-Z]/g) ?? []).length <= 2) return true
  if (head !== "word") {
    return /^[A-Z]{2,16}$/.test(t) || /^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?$/.test(t) || (/^[A-Za-z][A-Za-z0-9.-]*:\d{1,5}$/.test(t) && /[a-z]/.test(t))
  }
  return false
}

// a query string glued to a cell ("e4d3c2b1a0&page=2", "…&amp;page=2&n=1") is
// the page's, not the key's: the chain and grid readers take the material in
// front of the first '&', and a tail at a cell's own end prints behind the
// mask. A bare '&' names no value ("Tom&Jerry") and is no query — the word
// keeps its old reading and still breaks the run there.
const QUERY_TAIL = /^(?:&(?:amp;)?[A-Za-z][A-Za-z0-9_-]*(?:=[^\s&]*)+)+/
const splitQuery = (w) => {
  for (let i = w.indexOf("&"); i > 0; i = w.indexOf("&", i + 1)) {
    if (QUERY_TAIL.test(w.slice(i))) return [w.slice(0, i), w.slice(i)]
  }
  return [w, ""]
}
const chainCells = (s, letters) => (w) => {
  if (!/^[A-Za-z0-9+/=_.-]+$/.test(w)) return false
  if (w.length >= 4 && (VENDOR.test(w) || UUID.test(w) || /^[0-9a-f]{24,}$/i.test(w) || keyBody.test(w) ||
    (w.match(/[a-z][A-Z]/g) ?? []).length >= 2 ||
    (/^[A-Z0-9+/=_.-]+$/.test(w) && /[A-Z]/.test(w) && w.length >= 8) ||
    (/^[0-9a-f-]+$/i.test(w) && /\d/.test(w) && /[a-f]/i.test(w)) || /^\d{8,}$/.test(w))) return true
  // a cell of a key cut in fours is key material in any case (the same rule
  // sepSpacedCut's chain takes): "hijklmnopq", "rstuvwxyz0" hold no digit and
  // no case mix, and refusing them printed a whole ms- token split by middots
  if (w.length >= 2 && /^[a-z0-9+/=_.-]+$/.test(w) && /\.|[0-9]|^[a-z]+$/.test(w) && !/^[A-Z][a-z]{2,}/.test(w) && !isKeyWord(w, letters)) {
    return w.length >= 6 || /\d/.test(w)
  }
  // a cell of random letters ("G8jMYbr1ny1cpzpa", "D3NaVVQd" — the middle and
  // tail of a key cut by a display) capitalises many times inside its words;
  // a caption capitalises once ("Qwen", "GitHub")
  return /^[A-Za-z0-9+/=_.-]+$/.test(w) && w.length >= 6 && /[A-Z]/.test(w) && (w.match(/[A-Z]/g) ?? []).length >= 3
}
const maskSepChainHits = (s, letters) => {
  if (typeof s !== "string" || s.length > 32 * 1024 || !/[·•∙‧・⋅]/.test(s)) return []
  const cellQ = chainCells(s, letters)
  const words = [...s.matchAll(/[^\s]+/g)]
  const MARKONLY = /^[,、。｜|;：，；—–​-‍⁠﻿·•∙‧・]+$/
  // a mark can ride on a word's edge ("9f8e7d6c5b·" before the blanks): it is
  // the cut's spelling, not the cell's, so both edges are peeled
  const MARK_EDGE = /^[,、。｜|;：，；—–​-‍⁠﻿·•∙‧・]+|[,、。｜|;：，；—–​-‍⁠﻿·•∙‧・]+$/g
  // a first cell may carry the key's own front ("ms-abcdefg·"), longer than
  // the other cells: a display's cut keeps the front whole, and refusing the
  // chain over its length printed an ms- token whole. The rule is sepSpacedCut's:
  // a leading cell of up to 24 characters, behind a vendor front, is the front's
  const leadCell = (w) => w.length >= 4 && w.length <= 24 && (VENDOR.test(w) || /^ms-/i.test(w) || /^[A-Z0-9]{8,}$/.test(w))
  const cellW = (w) => w.replace(MARK_EDGE, "")
  // the edge-peeled cells leave only blanks and marks in the hop — and a
  // mark that rode on a word's own edge ("9f8e7d6c5b·  4a39…") leaves the
  // hop as blanks alone, which is still a cut when one of the two cells
  // carried the mark on its edge
  const gapQ = (g, marked) => (new RegExp("^[ \\t\\u00a0\\u3000]*[" + SEPCUT_CHARS + "\\u22c5/]{1,3}[ \\t\\u00a0\\u3000]*$", "u").test(g) || (marked && /^[ \t\u00a0\u3000]+$/.test(g)))
  const hits = []
  let used = -1
  // a cell that carries no digit and no capital (a sentence's own word,
  // "invalid") may be pulled into a chain beside key material, but it never
  // starts one: seeded from prose, an 8 KB line of "invalid · invalid …" both
  // grew a mask out of the sentence and walked the chain to its 512-hop bound
  // at every word (measured: a card read took 2.6–3.1 s where HEAD took 70 ms)
  const seedQ = (c) => /[0-9A-Z]/.test(c)
  for (let i = 0; i < words.length; i += 1) {
    if (i <= used) continue
    const c0 = cellW(words[i][0])
    if ((!cellQ(c0) && !leadCell(c0)) || (!seedQ(c0) && !leadCell(c0))) continue
    // a cell that only fronts the key ("ms-abcdefg") is the cut's first cell,
    // and the chain steps right from it even though it is not key material on
    // its own — the join is what has to read as a key, not each cell
    const frontOnly = !cellQ(c0)
    const cells = [{ c: c0, q: i }]
    const hop = (dir) => {
      let cur = cells[dir > 0 ? cells.length - 1 : 0].q
      for (let n = 0; n < 512; n += 1) {
        const markFrom = dir > 0 ? cur : null
        let r = cur + dir
        const marks = []
        while (r >= 0 && r < words.length && MARKONLY.test(words[r][0])) { marks.push(words[r][0]); r += dir }
        if (r < 0 || r >= words.length) return
        const from = dir > 0 ? words[cur].index + words[cur][0].length : words[r].index + words[r][0].length
        const to = dir > 0 ? words[r].index : words[cur].index
        const lw = words[cur][0]
        const rw = words[r][0]
        const marked = /[,、。｜|;：，；—–​-‍⁠﻿·•∙‧・]$/.test(lw) || /^[,、。｜|;：，；—–​-‍⁠﻿·•∙‧・]/.test(rw)
        const gapText = s.slice(Math.min(from, to), Math.max(from, to))
        if (!gapQ(gapText, marked)) return
        // a query tail glued to a cell is the page's (see splitQuery): the
        // chain takes the material in front of the '&' and stops — a chain
        // read past a query string joined two cells the page separated
        const [wq, qTail] = splitQuery(words[r][0])
        const c = cellW(wq)
        if (!c) return
        // A gap with no mark of its own is one that rode on a cell's edge
        // plus blanks. It is a cut only while the mark sits on the edge the
        // chain grows from ("ms-abcdefg·  hijklmnopq": each cell ends with the
        // mark the display cut it by). A mark on the other side ("…3456 ·invalid"
        // read from the right) is a cut spelling for a chain starting there,
        // and the word beside it is the sentence's — taking it printed the
        // key's first cells beside a mask grown over the sentence.
        if (!/[\u00b7\u2022\u2219\u2027\u30fb\u22c5,\u3001\u3002\uff5c|;\uff1a\uff0c\uff1b\u2014\u2013\u200b-\u200d\u2060\ufeff/]/.test(gapText)) {
          const lwEdge = words[cur][0]
          const facing = dir > 0 ? /[\u00b7\u2022\u2219\u2027\u30fb\u22c5,\u3001\u3002\uff5c|;\uff1a\uff0c\uff1b\u2014\u2013\u200b-\u200d\u2060\ufeff]$/.test(lwEdge) : /^[\u00b7\u2022\u2219\u2027\u30fb\u22c5,\u3001\u3002\uff5c|;\uff1a\uff0c\uff1b\u2014\u2013\u200b-\u200d\u2060\ufeff]/.test(lwEdge)
          if (!facing) return
        }
        // the cell test is the chain's opinion, not the key's: a cell it
        // declines ("4MFh" is key-shaped to the word pass, "QW" two plain
        // letters) can still be the key's own tail, and stopping there printed
        // it beside the mask ("gho_…XLbO · 4MFh · QW" kept four characters).
        // A declined cell is taken only while the joined run still reads as
        // the key.
        if (!cellQ(c)) {
          // only a cell that still reads as key material can be the tail:
          // a numeral after a key in a sentence ("AKIA… · 4 次") or a plain
          // word ("for") is the text's, and the run stops in front of it
          const keyish = /[A-Za-z]/.test(c) && /[0-9A-Z]/.test(c)
          const whole = (dir > 0 ? [...cells.map((x) => x.c), c] : [c, ...cells.map((x) => x.c)]).join("")
          if (!keyish || whole.length < 16 || !(isKeyWord(whole, letters) || (whole.match(/[A-Za-z0-9]+/g) ?? []).some((w) => keyRun(w, letters)))) return
        }
        if (dir < 0 && frontOnly) return
        if (dir > 0) cells.push({ c, q: r, gapFrom: from, gapTo: to, tail: qTail.length })
        else cells.unshift({ c, q: r, gapFrom: from, gapTo: to, tail: 0 })
        cur = r
        if (qTail) return
      }
    }
    hop(1)
    hop(-1)
    if (cells.length < 2) continue
    const joined = cells.map((x) => x.c).join("")
    // a vendor front plus a readable word is a document's text, not a key:
    // the front alone is not evidence when nothing behind it reads as key
    // material ("ASIA,Documentation", "SK-文档"); the body is asked
    const led = VENDOR.test(joined) && joined.length > 12 && keyBody.test(joined)
    // a chain with no front of its own that carries a whole lower-case word
    // or a caption's capitalised word is a sentence's list or a status line,
    // not a cut ("500 · warnings · ENOENT", "Qwen3-Max · Qwen3-Coder ·
    // DeepSeek-R1"). The front-led chains keep the permissive cell rule
    // ("hijklmnopq" is why it exists) — the front is the evidence there.
    // A whole lower-case cell that is hex is a digest's own group and stays.
    const fronted = led || (/^ms-/i.test(joined) && joined.length > 12)
    if (!fronted && cells.some((x) => (/^[a-z]{3,}$/.test(x.c) && !/^[0-9a-f]+$/.test(x.c)) || /^[A-Z][a-z]{2,}/.test(x.c))) continue
    // the joined run must read as a key — by the word pass's question, by the
    // run reading's, or (a display's cut of a token whose cells are lowercase
    // groups) as a vendor-fronted value of key length
    const bare =
      joined.length >= 16 &&
      (isKeyWord(joined, letters) || (joined.match(/[A-Za-z0-9]+/g) ?? []).some((r) => keyRun(r, letters)) ||
        // a vendor-fronted value of key length carries a digit; a hex-letter
        // somewhere in a word does not make it one ("ASIA,Documentation")
        (VENDOR.test(joined) && joined.length >= 16 && /\d/.test(joined)))
    if (!led && !bare) continue
    const firstW = words[cells[0].q]
    const lastW = words[cells[cells.length - 1].q]
    const lastCell = cells[cells.length - 1]
    hits.push({ from: firstW.index, to: lastW.index + lastW[0].length - (lastCell.tail || 0), core: joined })
    used = cells[cells.length - 1].q
  }
  return hits
}
// The shortest cells: a key a display cut into two- or three-character pieces
// with a mark and its blanks between them ("AK , IA , QW , …", "AK | IA | …").
// Every other reader asks a cell for four characters (the mark readers) or a
// whole word (the run readers), so a uniform short grid had no reader on the
// card. A grid is a key only when the joined run reads as one — a vendor's own
// front ("AKIA…"), the word pass's key, or a hex digest — so a list of short
// cells ("US , UK , …", "AB , CD , …") joins into none of them and stays as
// written.
const SHORTGRID_CELL = /^[A-Za-z0-9\/_]{1,4}$/
// A uniform run of five or more characters is the same display cut as a short
// grid's: the chain readers ask each cell to be a key on its own, and a group
// of a digest often is not ("wJalr"). The joined run is the question.
const GRIDW_CELL = /^[A-Za-z0-9\/+_.=]{1,24}$/
// a dash inside a group is the key's own (a cut one or two characters wide
// leaves "ms-aa", "-a", "a-"), but a hyphenated word of prose must not start a
// run: the start takes a dashed group only behind a bare front ("ms-aa")
const GRIDW_WIDE = /^[A-Za-z0-9\/+_.=-]{1,24}$/
// A field's name in front of the cells ("token=AKIA - IOSF - …", "key: A-K-I-…"):
// the name is the text's and the grid behind it is the value's. The terminal's
// cell reader takes the run behind its label (maskCut); without this the
// framed grid printed whole on both doors (round-29 parity sweep). A name that
// carries no lower-case letter of its own is a cell and not a field's
// ("AKIA:IOSF:ODNN:7EXA:MPLE" is one grid), and a body that starts at a slash
// is a path's, not a field's.
const GRID_FRAME = /^([^A-Za-z0-9]*)([A-Za-z_][A-Za-z0-9_.-]{0,15})([=:([{"'`<])/
const framedCells = (w) => {
  const m = GRID_FRAME.exec(w)
  if (!m) return ["", w]
  if (!/[a-z]/.test(m[2])) return ["", w]
  const rest = w.slice(m[0].length)
  if (!rest || PATHY.test(rest) || /^[\\/]/.test(rest)) return ["", w]
  // a field's name is a word of three letters or more: a shorter one is the
  // grid's own first cell ("g:h:p:_:a:b:…" is one character a cell) or a hex
  // pair's ("ab:cd:ef:…" is a digest cut in groups of two), and the digest
  // reader behind this one keeps the frame's own shape ("id=9f8e:7d6c:…"
  // masks the groups and leaves ":x" beside the mask).
  if (m[2].length < 3) return ["", w]
  return [m[0], rest]
}
const gridWHead = (c) => GRIDW_CELL.test(c) && (!c.includes("-") || (VENDOR.test(c) && c.length <= 8))
// the grid gap is the CELL class, not the prose class: a display that cut a key
// into groups with a typographic dash between them is the same grid as one cut
// with a comma, and the name behind the walk's own question (the joined body has
// to read as a key) is what keeps "Mary ‐ Joseph ‐ …" as written. The terminal's
// grid reader takes its wide class here too; the narrow one left that key whole
// on the card while the CLI masked it (round-29 parity sweep).
const SHORTGRID_GAP = new RegExp("^(?:[ \\t\\u00a0\\u3000]{0,8}[" + CARD_GAP_CHARS + "]{1,3}[ \\t\\u00a0\\u3000]{0,8}|[ \\t\\u00a0\\u3000]{1,8})$", "u")
const shortGrid = (s, letters = true) => {
  if (typeof s !== "string" || s.length > 32 * 1024 || s.length < 16) return s
  // a grid written with no blanks at all ("A-K-I-A-…", "Ab:Cd:12:…") is one
  // word, so the spaced walk below never sees its cells: the word is read
  // whole first (the terminal's reader does the same)
  // a word directly behind a spaced middot is a chain's continuation
  // ("ms-vqmjh-75qa- · 651i-…"): the chain reader must see it whole, so the
  // grid's own word pre-pass leaves it
  const behindMark = (at) => {
    let j = at - 1
    while (j >= 0 && /[ \t\u00a0\u3000]/.test(s[j])) j -= 1
    return j >= 0 && /[\u00b7\u2022\u2219\u2027\u30fb]/.test(s[j])
  }
  s = s.replace(/[^\s]+/g, (w, at) => {
    if (behindMark(at)) return w
    // a field's name in front of the cells is the text's: the cells behind it
    // are read and the name keeps its own shape
    const [frame, body] = framedCells(w)
    if (!CARD_CELLS.test(body)) return w
    const cells = body.split(CARD_CELLS_SPLIT)
    // every cell the same width, except the last: a display writes the cut's
    // final group short as often as not ("AKI:AIO:SFO:DNN:7EX:AMP:LE"), and
    // the joined run is still asked the same question below
    if (cells.length < 5 || cells.some((c, n) => c.length !== cells[0].length && !(n === cells.length - 1 && c.length < cells[0].length))) return w
    const joined = cells.join("")
    const digest = joined.length >= 16 && /^[0-9a-f]+$/i.test(joined) && /[a-f]/i.test(joined) && /\d/.test(joined)
    const slashed = joined.includes("/") && joined.length >= 16 && /\d/.test(joined) && /[a-z]/.test(joined) && /[A-Z]/.test(joined)
    // a front is evidence of its own even on a short run: "gh-p_-12-…"
    // joins to 13 characters and the body behind a ghp_ is the key's
    const vendored = VENDOR.test(joined) && joined.length >= 12
    if (!vendored && (joined.length < 16 || !(VENDOR.test(joined) || digest || slashed || isKeyWord(joined, letters) || isKeyWord(joined.replace(/\//g, ""), letters)))) return w
    // a run of capitalised words behind a field that names no credential is
    // prose, not a key ("method=Some-Long-Name"); the field that does name
    // one keeps the mask, whatever the body's shape
    if (frame && !CRED_NAME.test(frame) && wordyCamel(joined)) return w
    return frame + maskToken(joined)
  })
  const words = [...s.matchAll(/[^\s]+/g)]
  if (words.length < 5) return s
  const MARKONLY = CARD_GAP_ONLY
  const MARKHEAD = CARD_GAP_HEAD
  const MARKTAIL = CARD_GAP_TAIL
  const cellOf = (w) => splitQuery(w.slice((w.match(MARKHEAD) || [""])[0].length, w.length - (w.match(MARKTAIL) || [""])[0].length))[0]
  // a cell's printed end sits before a query tail glued to it ("e4d3&page=2"):
  // the tail is frame, and it prints after the mask the run grows over
  const cellEnd = (w) => {
    const bare = w.replace(MARKTAIL, "")
    return bare.length - splitQuery(bare)[1].length
  }
  const out = []
  let from = 0
  for (let i = 0; i < words.length; i += 1) {
    if (words[i].index < from) continue
    // a grid that continues a framed value ("token=wJ al rX …") is the frame
    // reader's, not this one's: starting in its middle masked a run and left
    // the value's first and last groups outside the mask. The run's first
    // word is found by walking back over the same short cells, and the word
    // before it is the one that says whether a frame opened the value.
    // (the walk is capped: a frame word stands right before the run's first
    // cell, and an unbounded walk over a long line of short cells re-read the
    // same prefix from every start — quadratic on "aaa bbbb " repeated
    // (round 13))
    let back = i
    for (let n = 0; back > 0 && n < 16; n += 1) {
      const g0 = s.slice(words[back - 1].index + words[back - 1][0].length, words[back].index)
      if (!/^[ \t\u00a0\u3000]{1,8}$/.test(g0) || !SHORTGRID_CELL.test(cellOf(words[back - 1][0]))) break
      back -= 1
    }
    if (back > 0) {
      const prev = words[back - 1][0]
      if (/[=:([{,"'`<>]/.test(prev) && /[A-Za-z0-9]$/.test(prev)) continue
    }
    // the run's first cell may carry a field's name in front of it
    // ("token=AKIA IOSF ODNN 7EXA MPLE"): the name is the text's and the cells
    // behind it are the value's
    const [frame0, c0body] = framedCells(cellOf(words[i][0]))
    const c0 = c0body
    if (!gridWHead(c0)) continue
    // a cell wider than the short grid's four ("rXUt", "IK7M") is the same
    // display's cut on a longer line: the walk takes it with the short ones,
    // and the run is only read when the whole passes the same question
    const CELLW = /^[A-Za-z0-9\/+_.=-]{1,8}$/
    const cells = [c0]
    let last = i
    let end = words[i].index + cellEnd(words[i][0])
    // (the walk is not capped: a cap at 64 cells split one long grid into two
    // masks and the seam between them kept eight characters of the key)
    // cells of two widths are one cut ("w J a l rXUt nFEM "): a wider cell is
    // taken only after the run has its first four (the grid reader's own
    // certainty), and a run that never reached four never widens
    while (true) {
      let r = last + 1
      while (r < words.length && MARKONLY.test(words[r][0])) r += 1
      if (r >= words.length) break
      const gap =
        (words[last][0].match(MARKTAIL) || [""])[0] +
        s.slice(words[last].index + words[last][0].length, words[r].index) +
        (words[r][0].match(MARKHEAD) || [""])[0]
      if (!SHORTGRID_GAP.test(gap)) break
      const c = cellOf(words[r][0])
      if (!GRIDW_WIDE.test(c) || c.length !== c0.length) break
      cells.push(c)
      last = r
      end = words[r].index + cellEnd(words[r][0])
    }
    // a run that changes cell width part-way ("wJal rXUt nFEM I/K7 MDEN
    // G/bPx RfiC") is still one key: the display cut it unevenly, and a reader
    // that stopped at the change masked the front and left the rest as
    // written. The run goes on over a short cell that still reads as key
    // material — a digit or a capital, no more than eight characters — and
    // stops at the first word of prose ("for", a product name).
    const wideStart = c0.length >= 5
    const wideHead = wideStart && cells.length >= 2 && cells.every((c) => /[\dA-Z]/.test(c) || /^[a-f]+$/i.test(c))
    const minCells = wideStart ? (wideHead ? 2 : 3) : 5
    if (cells.length >= minCells) {
      while (true) {
        let r = last + 1
        while (r < words.length && MARKONLY.test(words[r][0])) r += 1
        if (r >= words.length) break
        const gap =
          (words[last][0].match(MARKTAIL) || [""])[0] +
          s.slice(words[last].index + words[last][0].length, words[r].index) +
          (words[r][0].match(MARKHEAD) || [""])[0]
        if (!SHORTGRID_GAP.test(gap)) break
        const c = cellOf(words[r][0])
        // a display's last group is shorter than the rest, and a hex group of
        // letters only ("cdef") carries neither a digit nor a capital: the
        // joined run is the question, so the tail is read with it
        if (!GRIDW_WIDE.test(c) || !(/[\dA-Z]/.test(c) || /^[a-f]+$/i.test(c))) break
        cells.push(c)
        last = r
        end = words[r].index + cellEnd(words[r][0])
      }
    }
    if (cells.length < minCells) {
      // a short run (fewer than five cells) that reads as a key is one value
      // too: "w J a l rXUt nFEM IK7M DENG bPxR fiC" is an AWS secret cut one
      // character at a time and then unevenly, and a reader that needed five
      // same-width cells read the first four, masked from there, and printed
      // "w J a l" beside the mask — eight characters of the key (Codex,
      // round 13). The joined run is asked the same question a longer grid's
      // is; the next reader behind it owns a width change it cannot read
      const short = cells.join("")
      // the evidence is the whole: a key's body is letters and digits with
      // slashes of its own, alternating case over a dozen characters or more
      // ("wJalrXUtnFEMI/K7MDENG/bPxRfiC" is 28 and flips case six times), and
      // an ordinary word of the card's text ("Qwen3") is neither that long
      // nor that busy. A digest joins without the slash's evidence
      const digestShort = short.length >= 16 && /^[0-9a-f]+$/i.test(short.replace(/\//g, "")) && /[a-f]/i.test(short) && /\d/.test(short)
      const shortOk =
        cells.length >= 2 &&
        short.length >= 16 &&
        !(frame0 && !CRED_NAME.test(frame0) && wordyCamel(short)) &&
        (digestShort ||
          (short.length >= 16 &&
            (short.match(/[a-z][A-Z]/g) ?? []).length >= 2 &&
            VENDOR.test(short)))
      if (shortOk) {
        out.push(s.slice(from, words[i].index + frame0.length), maskToken(short))
        from = end
        i = last
        continue
      }
      i = last
      continue
    }
    // a run of wide groups that are all names is a list, not a cut: "Node18,
    // Node20, Node22" joins to characters isKeyWord reads as key material,
    // and a display's key groups do not each spell a capitalised word
    if (wideStart && cells.filter((w) => /^[A-Z][a-z]{2,}/.test(w)).length >= 2) { i = last; continue }
    const joined = cells.join("")
    const digest = joined.length >= 16 && /^[0-9a-f]+$/i.test(joined) && /[a-f]/i.test(joined) && /\d/.test(joined)
    const slashed = joined.includes("/") && joined.length >= 16 && /\d/.test(joined) && /[a-z]/.test(joined) && /[A-Z]/.test(joined)
    if (joined.length < 16 || !(VENDOR.test(joined) || digest || slashed || isKeyWord(joined, letters) || isKeyWord(joined.replace(/\//g, ""), letters))) { i = last; continue }
    // a run of capitalised words behind a field that names no credential is
    // prose, not a key ("method=Some Long Name"); the field that does name one
    // keeps the mask, whatever the body's shape
    if (frame0 && !CRED_NAME.test(frame0) && wordyCamel(joined)) { i = last; continue }
    out.push(s.slice(from, words[i].index + frame0.length), maskToken(joined))
    from = end
    i = last
  }
  return out.join("") + s.slice(from)
}
// A display may cut a key one character at a time for its first cells and
// wider after ("token: w J a l rXUt nFEM IK7M DENG bPxR fiC"). No other
// reader takes the front: a cell is four characters to the mark readers and
// each one-character piece is a word to the run readers, so the wider run
// behind the front was masked on its own and the front printed beside the
// mask. The run is read whole here, before the cell cut, and only when the
// first four cells are one character wide, the run widens behind them, and
// the joined value passes the same key question shortGrid's grids do.
const mixedGrid = (s, letters = true) => {
  if (typeof s !== "string" || s.length > 32 * 1024 || s.length < 40) return s
  const words = [...s.matchAll(/[^\s]+/g)]
  if (words.length < 6) return s
  const MARKONLY = /^[,:、。｜|;：，；.—–​-‍⁠﻿·•∙‧・⋅-]+$/
  const MARKHEAD = /^[,:、。｜|;：，；.—–​-‍⁠﻿·•∙‧・⋅-]+/
  const MARKTAIL = /[,:、。｜|;：，；.—–​-‍⁠﻿·•∙‧・⋅-]+$/
  const cellOf = (w) => w.slice((w.match(MARKHEAD) || [""])[0].length, w.length - (w.match(MARKTAIL) || [""])[0].length)
  const out = []
  let from = 0
  for (let i = 0; i < words.length; i += 1) {
    if (words[i].index < from) continue
    const c0 = cellOf(words[i][0])
    if (!/^[A-Za-z0-9]$/.test(c0)) continue
    const cells = [c0]
    let last = i
    let end = words[i].index + words[i][0].length - (words[i][0].match(MARKTAIL) || [""])[0].length
    while (true) {
      let r = last + 1
      while (r < words.length && MARKONLY.test(words[r][0])) r += 1
      if (r >= words.length) break
      const gap =
        (words[last][0].match(MARKTAIL) || [""])[0] +
        s.slice(words[last].index + words[last][0].length, words[r].index) +
        (words[r][0].match(MARKHEAD) || [""])[0]
      if (!SHORTGRID_GAP.test(gap)) break
      // a one-character cell continues the grid at any case: a key cut one
      // character at a time runs through lower-case pieces ("… k l m n o p
      // 1 2 …"), and stopping there let the grid begin again behind them —
      // the tail was masked from its own middle and twenty characters of
      // the front stayed as written. The joined run still has to read as a
      // key, so a page of single letters is not this reading's
      const c = cellOf(words[r][0])
      if (cells.length < 4) {
        if (!/^[A-Za-z0-9]$/.test(c)) break
      } else if (c.length !== 1 && (!/^[A-Za-z0-9\/+_.=-]{1,8}$/.test(c) || !/[\dA-Z]/.test(c))) break
      cells.push(c)
      last = r
      end = words[r].index + words[r][0].length - (words[r][0].match(MARKTAIL) || [""])[0].length
    }
    if (cells.length < 6) { i = last; continue }
    const joined = cells.join("")
    const digest = joined.length >= 16 && /^[0-9a-f]+$/i.test(joined) && /[a-f]/i.test(joined) && /\d/.test(joined)
    const slashed = joined.includes("/") && joined.length >= 16 && /\d/.test(joined) && /[a-z]/.test(joined) && /[A-Z]/.test(joined)
    if (joined.length < 16 || !(VENDOR.test(joined) || digest || slashed || isKeyWord(joined, letters) || isKeyWord(joined.replace(/\//g, ""), letters))) { i = last; continue }
    out.push(s.slice(from, words[i].index), maskToken(joined))
    from = end
    i = last
  }
  return out.join("") + s.slice(from)
}
// A digest a display cut into colon groups ("5f3a9c1e:8b7d2460:af13c5e9:
// d820b746"): a value's alphabet stops at the first colon and no run reading
// joins across it, so every group printed as written. The groups are one
// width, long enough to be a digest's own (a clock's are two), and the joined
// run still has to read as a key the way every other grid's does.
const colonGrid = (s) => {
  if (typeof s !== "string" || !s.includes(":")) return s
  // (the run is found inside a word too: a name or a frame in front of it —
  // "id=9f8e:7d6c:…" — is the text's, and only the groups are the key's)
  return s.replace(/[0-9a-f]{6,16}(?::[0-9a-f]{6,16})+/gi, (w) => {
    if (w.includes("…")) return w
    const groups = w.split(":")
    if (groups.some((g) => g.length !== groups[0].length)) return w
    const joined = groups.join("")
    const digest = /^[0-9a-f]+$/i.test(joined) && /[a-f]/i.test(joined) && /\d/.test(joined)
    return digest || isKeyWord(joined, true) ? maskToken(w) : w
  })
}
// A key a display wrote as a path ("/keys/wJalrXUtnFEMI/K7MDENG/
// bPxRfiCYEXAMPLEKEY"): the path readings keep a folder's shape, and the key
// reading that ran behind them masked only the last segments, printing the
// front beside the mask. The folders stay as written — only a run of segments
// that joins into one key whole (a digit and the case alternation a generated
// body shows) is masked, from the segment where the key begins.
const pathKey = (s, letters = true) => {
  if (typeof s !== "string" || !/[\\/]/.test(s)) return s
  // a word carrying an entity ("%22…", "&#34;…") is the entity-aware readings'
  // own: their digits are frame punctuation, and a span read from them began
  // the mask one character off
  const ENT = /&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});|%2[27]/i
  // the first segment is bounded so a start inside one unbroken run reads at
  // most the bound before giving up: with `+` the engine re-read the run to
  // its end at every position, and a 50 KB digit-carrying word took 2.4 s
  // (the CLI's span scan carries the same bound, measured 2026-12-08)
  return s.replace(/[^\s]+/g, (w) => (ENT.test(w) ? w : w.replace(/[A-Za-z0-9+=_.-]{1,256}(?:[\\/][A-Za-z0-9+=_.-]+)+/g, (span, offset, whole) => {
    // (the span's alphabet carries no "…": every character of the match comes
    // from the pattern's own classes, so a masked span never arrives here)
    // a word carrying a frame is the frame readings' own, not a path — the
    // "=" of a base64 tail's padding is the key's own, not a frame's
    const bare = span.replace(/=+$/, "")
    if (/[:\[\](){}()"'`]/.test(bare)) return span
    // a "=" inside the span reads as base64 padding only between key
    // characters ("…9012=aaaa"); a "=" in the span's first segment is a
    // label's own ("key=sk-…"), and "name=value" pairs are the frame
    // readings' own — they keep the span as written
    const headSep = bare.search(/[\\/]/)
    for (let i = 0; i < bare.length; i += 1) {
      if (bare[i] !== "=") continue
      if (i < headSep) return span
      if (!/[A-Za-z0-9+/]/.test(bare[i - 1] ?? "") || !/[A-Za-z0-9+/]/.test(bare[i + 1] ?? "")) return span
    }
    const segs = span.split(/[\\/]/)
    // a segment that carries a key's evidence — a digit, a capital, a vendor
    // front — is key material; a lower-case word is a folder or a file name
    const keyish = (g) => /[0-9+=]/.test(g) || /[A-Z]/.test(g) || VENDOR.test(g) || /^ms-/i.test(g)
    let best = -1
    let last = -1
    for (let t = 0; t < segs.length; t += 1) {
      if (!segs[t] || !keyish(segs[t])) continue
      let e = t
      while (e < segs.length && segs[e] && keyish(segs[e])) e += 1
      if (e - t < 2) {
        t = e - 1
        continue
      }
      // a one-character folder inside the run is a path's own (the macOS
      // /var/folders/…/T/ stands there), not a display's cut: a cut inserts
      // its separator at a fixed width, so its pieces are that width and
      // only the last one can be short
      if (segs.slice(t, e - 1).some((g) => /^[A-Za-z0-9]$/.test(g))) {
        t = e - 1
        continue
      }
      const joined = segs.slice(t, e).join("")
      // (16 is the cut reading's own floor on the other door: a 19-character
      // body with four seam flips was masked by the CLI and printed whole
      // here, and the two doors answer the same value the same way)
      if (joined.length < 16 || !/\d/.test(joined)) { t = e - 1; continue }
      // a run of capitalised dictionary words is a filesystem's folders, not
      // a key cut by slashes ("/src/components/MyBigComponent/AnotherThing/
      // SomethingElse/Version123" was masked whole): key material shows a
      // segment that is no word — and a plain lower-case name or a drive
      // letter is folder material too, as the cut reading has it: a Windows
      // profile chain ("C:\Users\someone\AppData\Local\Temp\…") is a path, and
      // a window of folder words is no key whatever its seam flips say
      // (measured 2026-12-07: with the word-only test the profile folder was
      // masked as a cut on every card line naming it). One material segment
      // is enough, as this reading's old gate had it: a key cut so that
      // three of its segments read as word-shaped was masked then.
      const wordseg = /^[A-Z][a-z]*(?:[A-Z][a-z]*)*[0-9]{0,4}$/
      // (the gate's material is any segment a folder is not; a segment
      // carrying base64 padding or a "+" is never folder-shaped, so no
      // separate pad arm is needed)
      const folderseg = (g) =>
        wordseg.test(g) ||
        /^[a-z]+(?:-[a-z]+)+[-0-9A-Za-z]*$/.test(g) ||
        /^[a-z]+$/.test(g) ||
        // a Windows app's package family name is a folder of the profile
        // ("Microsoft.WindowsTerminal_8wekyb3d8bbwe"): a publisher name, a
        // dot, and the thirteen-character publisher hash nothing else writes
        // — the window's only material used to be it, and every line naming
        // the settings file printed masked (found by the round-3 review,
        // measured 2026-12-08)
        /^[A-Za-z][A-Za-z0-9.]*_[a-z0-9]{13}$/.test(g)
      const material = segs.slice(t, e)
      if (!material.some((g) => !folderseg(g))) { t = e - 1; continue }
      // a vendor front starts its key, never a display cut's seam: a window
      // carrying one anywhere behind its first segment is a path with a
      // whole vendor token inside — "…\Temp\msmoli-two-line-Al59bN\ghs_…"
      // read as one cut body from AppData on, with the folders in the mask
      // (the token was the window's only material and the suffix's own flips
      // carried the count; found by the round-3 review on a plain "someone"
      // profile, measured 2026-12-08). The front table is the vendor
      // reading's own (VFRONT): the token is masked with its front kept, and
      // the folders around it stay as written.
      // (the yield also has to be one the vendor reading will really take:
      // it is only when everything before the front is a folder — a window
      // carrying key material first is masked with it, or the short front's
      // body printed beside a masked half ("…/hI2jK8lM/sk-/nO4pQ6rS") — and
      // when the front's own fragment reaches the vendor reading's
      // twelve-character floor (found by the round-4 review, measured
      // 2026-12-08))
      const vspanAt = (from, to) => {
        for (let j = from + 1; j < to; j += 1) {
          if (!VFRONT.test(segs[j])) continue
          const folderish = (g) => folderseg(g) || !/[a-z][A-Z]/.test(g)
          if (!segs.slice(from, j).every(folderish)) return false
          const frag = segs.slice(j, to).join("/").replace(/[^A-Za-z0-9]/g, "")
          // the vendor reading took the token already when this pass runs on
          // its own output (the token was replaced by its mask, "ghs_AbCd1234"
          // with the mask's "…" behind the span): the short fragment is the
          // mask's kept head, not a token the span reading refused, and
          // re-reading the window folded the folders into a second mask (the
          // CLI's cut reading has the same arm; found by the round-6 review,
          // measured 2026-12-08)
          const taken = j === to - 1 && to === segs.length && whole[offset + span.length] === "…"
          return frag.length >= 12 || taken
        }
        return false
      }
      if (vspanAt(t, e)) { t = e - 1; continue }
      // a base64 body cut by slashes keeps its own pads instead of the case
      // flips a generated key shows ("AbCd1234/+/EfGh56/…"); the pad can be
      // a single "=" ("…/IjKl9012=aaaa"), so the pad alone is the evidence —
      // isKeyWord below still turns away "name=value" chains
      const b64 = joined.includes("=")
      if (!b64 && (joined.match(/[a-z][A-Z]/g) ?? []).length < 4) { t = e - 1; continue }
      if (!isKeyWord(joined, letters)) { t = e - 1; continue }
      best = t
      last = e
      break
    }
    if (best < 0) return span
    // a front the other readings know (a vendor's, or a key whose body carries
    // its own "=") keeps its own reading when that reading can see it — the
    // front itself reads as a key — and this one would stand in front of it.
    // A front the display cut at ("sk-ant-a/pi03-…") is not a key alone: the
    // vendor reading stops at the cut, and the chain is this reading's own.
    const head = segs[best]
    if ((VENDOR.test(head) || /^ms-/i.test(head) || /^glpat-|^pypi-/i.test(head)) && isKeyWord(head, letters)) return span
    // the folders before and after the key keep their slashes as written; the
    // key's own segments are one value and go behind one mask
    let from = 0
    for (let i = 0; i < best; i += 1) from += segs[i].length + 1
    const body = segs.slice(best, last).join("")
    const tail = segs.slice(last).join("/")
    return span.slice(0, from) + maskToken(body) + (tail ? "/" + tail : "")
  })))
}
// A key a display cut into very short cells ("ms, -a, aa, a1, …"), a column
// (one character a line), a key with a label in front ("password: 5f3a9c1e:
// …"), or a long head with a short hex tail is read here in one pass. The
// chain readers ask each cell to be key material on its own, and a one- or
// two-character cell is not, so the cells printed beside the mask. A run is
// the whole structural stretch (cells joined only by blanks or a cut's mark).
// A lone mark between cells is the cut's separator when it alternates with
// the cells ("w - J - a - l - …") and part of the key when it does not
// ("m, s, -, f, …"). A word in front of the cells ("password:", "token:") is
// the text's: the cells behind it are masked when they read as one and the
// word stays as written. An equal-width run of four or more characters that
// stands alone is a grid's own (those readers have their bounds and overlap).
const DENSE_GAP = /^(?:\s|[,，;；、|｜·•∙‧・])+$/
const DENSE_CELL = /^[A-Za-z0-9/+_.=-]{1,24}$/
const DENSE_LONE = /^[-_.=+/]+$/
const DENSE_TRIM = /^[?&,，;；、|｜·•∙‧・:：]+|[?&,，;；、|｜·•∙‧・:：]+$/g
const DENSE_FRONT = /^(?:ms-|sk-|sk_|ghp_|gho_|ghs_|github_pat_|glpat-|ark-|AKIA|ASIA|eyJ|xox|AIza|hf_|gsk_|xai-|npm_|pypi-|dop_v1_|SG\.)/i
const denseWord = (c) => DENSE_CELL.test(c) && /[A-Za-z0-9]/.test(c)
// a cell reads as key material from its own characters: one or two of them, a
// digit or a capital, a hex word, a vendor's front, or a run with no vowel
const denseCell = (c) =>
  denseWord(c) && (c.length <= 2 || /[\dA-Z]/.test(c) || /^[a-f]+$/i.test(c) || !/[aeiou]/i.test(c) || VENDOR.test(c) || /^ms-/i.test(c))
const denseJoin = (text, letters) => {
  if (typeof text !== "string" || text.length < 16 || !/\d/.test(text)) return text
  const words = [...text.matchAll(/[^\s]+/g)]
  if (words.length < 3) return text
  const cells = words.map((m) => ({ text: m[0], at: m.index, cell: m[0].replace(DENSE_TRIM, "") }))
  const isWord = cells.map((c) => denseWord(c.cell))
  // a word the trim emptied was a lone mark of the cut ("|", "·")
  const isMark = cells.map((c) => DENSE_LONE.test(c.cell) || (!c.cell && /^[,，;；、|｜·•∙‧・:：_.=+/-]+$/.test(c.text)))
  const structural = cells.map((c, n) => isWord[n] || isMark[n])
  const gapOk = (a, b) => DENSE_GAP.test(text.slice(a.at + a.text.length, b.at))
  const reads = (j) => j.length >= 16 && j.length <= 256 && /\d/.test(j) && /[A-Za-z]/.test(j) && ((isKeyWord(j, letters) || wideKnown(j)))
  // the cells of one run, joined into the body the question is asked of; ""
  // when they do not read as a key
  const judge = (run, loose) => {
    if (run.length < 3) return ""
    // a label in the run's first word ("token=…") is the text's
    let headAt = 0
    for (let k = 0; k < run[0].cell.length; k += 1) if (/[=:([{,"'`<>]/.test(run[0].cell[k])) headAt = k + 1
    // the body's size decides before any string is built: a key is 16 to 256
    // characters, and a page of prose is one long run of words — building its
    // body and five suffix bodies was 400 ms on a 512 KB page for an answer
    // the length alone gives
    let size = run[0].cell.length - headAt
    for (let k = 1; k < run.length; k += 1) size += run[k].cell.length
    if (size < 16 || size > 256) return ""
    const bare = run.map((c, n) => (n === 0 ? c.cell.slice(headAt) : c.cell))
    // a run whose every cell is a written name is a list of names
    // ("status200, retryFalse, codeENOENT"), not a key cut into cells: the
    // joins flip the case like a key's alternation — round-31 audit, group 3
    if (bare.length >= 2 && bare.every(namePiece)) return ""
    // a run of tiny cells whose widths are not one width, with no capital
    // anywhere, is a page's words and numbers ("aa bb 0 aa bb 1"), not a key
    // cut into cells: a key's own tiny cells carry a capital, or one width.
    // A CLI line's fold turned four lines of a subprocess's error into exactly
    // this page and the second round's join masked it whole — round-31 audit,
    // group 3.
    {
      const cells = bare.filter((v) => v !== "")
      const oneWidth = cells.every((v) => v.length === cells[0].length)
      if (cells.length >= 4 && cells.every((v) => v.length <= 3) && cells.join("") === cells.join("").toLowerCase() && !oneWidth && !PAGEY_FRONT.test(cells.join(""))) return ""
    }
    const marks = bare.map((v) => DENSE_LONE.test(v))
    const widths = bare.map((v) => v.length)
    const uniform = widths.length >= 2 && widths.every((w) => w === widths[0]) && widths[0] >= 4
    const gridSafe = bare.every((v) => /^[A-Za-z0-9_]{1,24}$/.test(v))
    const capsWords = bare.filter((v) => /^[A-Z]{4,}$/.test(v)).length
    const captions = bare.filter((v) => /^[A-Z][a-z]{2,}/.test(v)).length
    const after = bare.slice(1).find((v) => v !== "" && !DENSE_LONE.test(v)) || ""
    const leadFront = bare.length > 1 && /^[A-Za-z0-9_.-]+$/.test(bare[0]) && DENSE_FRONT.test(bare[0] + after)
    const nonMaterialAt = bare.map((v, n) => (!marks[n] && !denseCell(v) && v !== "" ? n : -1)).filter((n) => n >= 0)
    const nonMaterial = nonMaterialAt.map((n) => bare[n])
    if (capsWords >= 2 || nonMaterial.length > 4 || nonMaterial.some((v) => v.length > 6) || nonMaterial.filter((v) => v.length > 3).length > 1) return ""
    if (nonMaterialAt.some((n) => (n === 0 && !leadFront) || n === bare.length - 1)) return ""
    // a label's word is the text's: the caller skips it and asks again.
    // A first word that with the next one starts a vendor's front is the
    // key's own ("glpat" + "-AbCd", "sk_liv" + "e_AbCd"), not a label.
    if (bare[0] && !marks[0] && !denseCell(bare[0]) && bare[0] !== "" && !leadFront) return ""
    // a word in capitals in front is not part of the key
    if (/^[A-Z]{4,}$/.test(bare[0])) return ""
    const alternating = bare.length >= 3 && marks.every((m, n) => m === (n % 2 === 1))
    const bodies = []
    if (alternating) bodies.push(bare.filter((v, n) => n % 2 === 0).join(""))
    else bodies.push(bare.join(""))
    const noMarks = bare.filter((v) => !DENSE_LONE.test(v)).join("")
    if (!bodies.includes(noMarks)) bodies.push(noMarks)
    for (const body of bodies) {
      if (body.length < 16 || body.length > 256 || !/\d/.test(body) || !/[A-Za-z]/.test(body)) continue
      if (nonMaterial.length >= 1 && body.length < 24) continue
      // an all-caps name with several underscore-separated words is a
      // constant's name, not a key cut: "CHECKIN_BUDGET_MS = 25" joins to
      // "CHECKIN_BUDGET_MS25".
      if (bare.length >= 2 && /^[A-Z0-9_]+$/.test(body) && body.split("_").length >= 2) continue
      const strongKey = isKeyWord(body, letters)
      if (nonMaterial.length >= 1 ? !(strongKey && DENSE_FRONT.test(body)) : !(strongKey || wideKnown(body))) continue
      if (captions >= 2 && !(strongKey && bare.length >= 6 && /^eyJ/i.test(body))) continue
      if (uniform && !loose && gridSafe && !strongKey) continue
      return { body, headAt }
    }
    return ""
  }
  const hits = []
  let i = 0
  while (i < cells.length) {
    if (!structural[i]) {
      i += 1
      continue
    }
    if (i > 0 && structural[i - 1] && gapOk(cells[i - 1], cells[i])) {
      i += 1
      continue
    }
    let e = i
    while (e + 1 < cells.length && structural[e + 1] && gapOk(cells[e], cells[e + 1])) {
      // the card's own " · " separator ends a value: a bare middot is a cut,
      // a spaced one before a numeral ("AKIA… · 4 次") is the text's
      const gap = text.slice(cells[e].at + cells[e].text.length, cells[e + 1].at)
      const next = cells[e + 1]
      const markNext = isMark[e + 1] && /[·•∙‧・]/.test(next.text)
      if (markNext && e + 2 < cells.length && structural[e + 2] && /^\d+$/.test(cells[e + 2].cell)) {
        const g2 = text.slice(next.at + next.text.length, cells[e + 2].at)
        if (/^\s*$/.test(gap) && /^\s*$/.test(g2)) break
      }
      if (/(?:\s[·•∙‧・]|[·•∙‧・]\s)/.test(gap) && /^\d+$/.test(next.cell)) break
      e += 1
    }
    // a word of full-width text before the run folds into it later: the fold
    // reader joins the span, and a mask written here would cut it in two
    if (i > 0 && /[^\x00-\x7f]/.test(cells[i - 1].text) && gapOk(cells[i - 1], cells[i])) {
      i = e + 1
      continue
    }
    // a frame or a quote touching the run holds key material the run does
    // not: another reader reads the whole, and a mask here would cut it
    if (i > 0 && !structural[i - 1] && /[A-Za-z0-9]/.test(cells[i - 1].text)) { i = e + 1; continue }
    if (e + 1 < cells.length && !structural[e + 1] && /[A-Za-z0-9]/.test(cells[e + 1].text)) { i = e + 1; continue }
    // the first word of the run is the head; a leading mark belongs to the
    // text ("- …") and stays outside the mask
    let h = i
    while (h <= e && !isWord[h]) h += 1
    let hit = ""
    let hitAt = -1
    // a label in front of the cells ("child: token: 12, 3e, …", "password:
    // 5f3a9c1e: …") is the text's: the cells behind it are masked when they
    // read as one and the label stays as written. Only non-material words are
    // skipped, so a key's own hyphenated first word ("ms-foreign") is not left
    // outside its mask, and at most four are tried (a label is short).
    for (let s = h; s <= e && s - h <= 4; s += 1) {
      const part = judge(cells.slice(s, e + 1), s > h)
      if (part) {
        hit = { from: cells[s].at + cells[s].text.indexOf(cells[s].cell) + part.headAt, to: cells[e].at + cells[e].text.length, body: part.body }
        hitAt = s
        break
      }
      // a mark or a material cell ends the walk: masking past it would leave
      // the skipped cell's own characters in the clear
      if (!isWord[s] || denseCell(cells[s].cell) || s === e) break
    }
    if (hit) {
      // a word in front of the run that joins it into a key is the key's own
      // front: the unspaced spelling ("ms_abcdef1234567890abcdef12") is one
      // key on every door, and the run began at the second cell because the
      // head is no cell the walk could take — its nine characters printed
      // beside the mask (round-31 audit, group 3). Only blanks join them, and
      // only while the joined body still reads as a key: a name in front
      // ("token", "version") joins to no key and stays printed.
      let b = hitAt
      let body = hit.body
      while (b > 0 && hitAt - b < 4 && body.length <= 256 && (!hits.length || cells[b - 1].at >= hits[hits.length - 1].to)) {
        const prev = cells[b - 1]
        if (!/^[ \t\u00a0\u3000]+$/.test(text.slice(prev.at + prev.text.length, cells[b].at))) break
        // the word has to read as the key's own head, not a name in front of
        // it: a plain word ("token", "version") and a label ("token:") stay
        // printed, and only a head carrying key-alphabet punctuation
        // ("ms_abcdef") joins the mask
        if (!/^[A-Za-z0-9_+\/.-]+$/.test(prev.cell) || !/[^A-Za-z]/.test(prev.cell)) break
        if (isKeyWord(prev.cell, letters)) break
        const cand = prev.cell + body
        if (!cand || cand.length > 256 || !isKeyWord(cand, letters)) break
        b -= 1
        body = cand
      }
      if (b !== hitAt) hit = { from: cells[b].at + cells[b].text.indexOf(cells[b].cell), to: hit.to, body }
      hits.push(hit)
      i = e + 1
      continue
    }
    i = e + 1
  }
  if (!hits.length) return text
  let out = ""
  let at = 0
  for (const h of hits) {
    out += text.slice(at, h.from) + maskToken(h.body)
    at = h.to
  }
  return out + text.slice(at)
}
const maskSep = (s, letters = true) => {
  // very short cells and columns are read here first: the grid below wants one
  // width a cell, and the chains want each cell to be a key on its own
  const dense = denseJoin(s, letters)
  if (dense !== s) s = dense
  // the grid reader runs on the raw text, as the CLI's own pipeline reads its
  // grid before the chains: the chain readers mask the cells that read as key
  // material on their own, and a uniform wide run's hex-letter groups
  // ("badcaf", "bcdef") do not — an end cell printed beside the middle's mask,
  // with a doubled separator where the run was cut. With the grid read first,
  // the run is one mask and the chains see a mask they leave alone.
  const g = shortGrid(s, letters)
  return shortGrid(maskSepStretch(applyHits(g, maskSepChainHits(g, letters)), letters), letters)
}
// chainHitsToText applies maskSepChain's hits (see below) in one pass over s
const applyHits = (s, hits) => {
  if (!hits.length) return s
  let out = ""
  let at = 0
  for (const h of hits) {
    out += s.slice(at, h.from) + maskToken(h.core)
    at = h.to
  }
  return out + s.slice(at)
}
// the marks a stretch can ride on: SEPSTRETCH's own set, less the body's
// characters (letters, digits and the key alphabet's =_.:-)
const SPACED_MARK = SEPCUT
const maskSepStretch = (s, letters = true) => {
  if (typeof s !== "string" || !CARD_GAP_TEST.test(s)) return s
  const chars = [...s]
  const off = cpOffsets(chars)
  let out = ""
  let at = 0
  let k = 0
  // an HTML entity's characters are a frame's, not a key's: the digits of
  // "&#34;" read as a body's opening ("34;" + "ghp_" made "34ghp_…"), and the
  // entity behind a key's end ("…3456&#34;") stopped the stretch before the
  // key's own last digits. A span from '&' to ';' (letters, "#NN" or "#xNN")
  // is stepped over whole, and so is a percent-escaped quote
  const entityAt = (i) => {
    if (chars[i] === "%") return /^%2[27]$/i.test(chars.slice(i, i + 3).join("")) ? i + 2 : -1
    if (chars[i] !== "&") return -1
    let e = i + 1
    if (chars[e] === "#") e += 1
    let n = 0
    while (e < chars.length && /[A-Za-z0-9]/.test(chars[e]) && n < 10) { e += 1; n += 1 }
    if (!n || chars[e] !== ";") return -1
    const body = chars.slice(i + 1, e).join("")
    return /^(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6})$/.test(body) ? e : -1
  }
  // the spaced-cut chain needs the word list at every mark it is asked at;
  // rebuilding it per mark was quadratic on a long line of marks (measured:
  // 430 ms for 8 KB of "invalid · " against HEAD's 14), so it is built once
  // and found by binary search
  let chainWords = null
  // the mark a cut glued to its cell is the hop's too ("ghp_16C7e42F,
  // 292c…"): the gap as the raw whitespace alone carried no mark, the chain
  // never started, and the seam between the stretch's mask and the next cell
  // kept eight characters of the key
  const MARK_HEAD = new RegExp("^" + SEPCUT.source, SEPCUT.flags)
  const MARK_TAIL = new RegExp(SEPCUT.source + "$", SEPCUT.flags)
  const MARK_ONLYG = CARD_GAP_ONLY
  const MARK_HEADG = CARD_GAP_HEAD
  const MARK_TAILG = CARD_GAP_TAIL
  while (k < chars.length) {
    if (chars[k] === "&" || chars[k] === "%") {
      const to = entityAt(k)
      if (to >= 0) { k = to + 1; continue }
    }
    if (!/[A-Za-z0-9]/.test(chars[k])) {
      k += 1
      continue
    }
    let end = k
    while (end < chars.length) {
      if (!SEPSTRETCH.test(chars[end])) break
      if ((chars[end] === "&" || chars[end] === "%") && entityAt(end) >= 0) break
      end += 1
    }
    // a middot written with a space ("ghp_AB12 · CD34") is the same cut; the
    // stretch runs across it only when the piece on the far side is a piece of
    // key material — four or more characters carrying a digit or a capital —
    // and the two sides are not a pair of captions ("Qwen3-Max · Qwen3-Coder"
    // is a list). Which stretch is taken is decided below, by which one reads
    // as a key
    // (the stretch's own material includes the middot, so a cut whose space is
    // BEHIND the middot — "ghp_AB12· CD34" — ends the stretch on that space
    // with the middot already inside it; the check below then looked one
    // character past the space for a dot that had been taken, never found the
    // cut, and printed the piece behind it as written)
    let ext = end
    {
      let d = end
      while (d > k && SPACED_MARK.test(chars[d - 1])) d -= 1
      const eaten = d < end
      let g = end
      if (!eaten && chars[g] === " ") g += 1
      // which mark the stretch would ride on, before the blanks are stepped
      const markCh = eaten ? chars[d] : chars[g]
      if (eaten || SPACED_MARK.test(chars[g] ?? "")) {
        if (!eaten) g += 1
        if (chars[g] === " ") g += 1
        let e2 = g
        while (e2 < chars.length && SEPSTRETCH.test(chars[e2])) e2 += 1
        const cont = chars.slice(g, e2).join("")
        const leftWord = chars.slice(k, d).join("").match(/[A-Za-z0-9]+$/)?.[0] ?? ""
        const rightWord = cont.match(/^[A-Za-z0-9]+/)?.[0] ?? ""
        const captions = /^[A-Z][a-z]{2,}/.test(leftWord) && /^[A-Z][a-z]{2,}/.test(rightWord)
        const contPlain = cont.replace(/[^A-Za-z0-9]/g, "")
        const leftKeyish = /[0-9]/.test(leftWord) || /^[0-9a-f]{16,}$/i.test(leftWord)
        // a middot is the display's own cut mark and may take a piece behind
        // it; any other mark the stretch rides on must bring key evidence of
        // its own — "key…7890, please retry" kept its sentence before, and
        // the left side being key material is not evidence about the right
        const crosses = /[·•∙‧・⋅]/.test(markCh ?? "") ? contPlain.length >= 4 && (/[0-9A-Z]/.test(cont) || leftKeyish) : /[0-9A-Z]/.test(cont)
        if (!captions && contPlain.length >= 4 && crosses) ext = e2
      }
    }
    // what a stretch reads as, and whether it is a key: the tail is a mark on
    // its own end — the sentence's, not the key's, since the mask shows four
    // characters of each end ("no key ghp_…Qrst, for provider" keeps its
    // comma) — and the separators are the cut's, not the body's
    const read = (stop) => {
      const piece = chars.slice(k, stop).join("")
      // a cut is the separator's own here: a stretch carrying none is the word
      // passes' business, and asking it again only costs them their reading
      if (!SEPCUT.test(piece)) return null
      const tail = (piece.match(SEPCUT_TAIL) ?? [""])[0]
      const headOf = piece.slice(0, piece.length - tail.length)
      const core = headOf.replace(SEPCUT_ALL, "").replace(/ /g, "")
      // a frame's name in front of a vendor front ("token=ghp_…",
      // "Qqqqqqq=ms-…") is not key material: the stretch is the front's and
      // its body's from the front on, and the frame prints as typed. Refusing
      // the whole stretch (the guard this replaces) let every reading after it
      // decline, and the body's tail printed beside a mask — 435 shapes;
      // masking from the stretch's start took the frame's name with it.
      const inside = VSPAN.exec(core)
      if (inside && inside.index > 0) {
        // map the joined index back to the raw piece: the core above dropped
        // the separators and spaces, and the frame's raw text has to be
        // printed exactly as the copy has it
        let seen = 0
        let rawAt = piece.length
        for (let q = 0; q < piece.length; q += 1) {
          const c = piece[q]
          if (c === " " || SEPCUT.test(c)) continue
          if (seen === inside.index) { rawAt = q; break }
          seen += 1
        }
        const inner = core.slice(inside.index)
        const ledIn = VENDOR.test(inner) && inner.length > 12 && (keyBody.test(inner) || vendorBodyKey(inner))
        const bareIn = inner.length >= 20 && isKeyWord(inner, letters)
        return ledIn || bareIn ? { core: inner, tail, pre: piece.slice(0, rawAt) } : null
      }
      // a vendor front leads the cut as an ms- front does: the front is the
      // evidence, and its body need not pass the word-level test — an AKIA id
      // is letters and digits in groups, which LISTY reads as a list of words
      // ("AKIALmNo24、68Pq、…" printed whole while the contiguous spelling was
      // masked)
      // the front plus a readable word is text, not a key ("ASIA,Documentation"):
      // the body behind the front is what says a key is there
      const led = VENDOR.test(core) && core.length > 12 && keyBody.test(core)
      // no front: the joined cells have to read as a key on their own, by the
      // word pass's own test, and be long enough that a sentence's comma
      // cannot join two ordinary words into one (a 16+ character camelCase
      // word is a key to that pass already — the floor keeps the cut readings
      // from adding any shape the sentence did not already have)
      // the joined run reads as a key by the word pass's question or by the
      // run reading's: a random key written one group per comma ("tkx5,y0cs,…,
      // z707" joined to 32 characters) has no case and no word in it, and the
      // word pass calls that shape a list
      // a mask we wrote is not a cut: the tail of "ms-F…6789" followed by a
      // value joins into a 16-character hex "digest" with the value's own
      // head ("…6789、abcdefABCDEF"), and the value's text went out as a mask
      const afterMask = k > 0 && chars[k - 1] === "…"
      const bare =
        (core.length >= 20 && (isKeyWord(core, letters) || (core.match(/[A-Za-z0-9]+/g) ?? []).some((r) => keyRun(r, letters)))) ||
        (digest16(core) && !afterMask && isKeyWord(core, letters))
      // a stretch that ends a line is not the whole key when its
      // continuation starts the next one ("eyJ…hLW,\nNyZW…" at a wrapped
      // line's end): masked here alone, the tail printed beside the mask —
      // eight characters of the signature at the seam (measured 2026-12-07).
      // The cross-line readings join the pair; the continuation has to carry
      // a digit or a capital, as every key fragment does.
      // (the page's whole tail was built and the pattern re-read from its
      // start at every stretch: 20 KB of "a, b, c, …" took 6 s of cpu and
      // 40 KB 25 s. The gap the pattern reads is a fixed few characters —
      // eight blanks, three marks, eight blanks, the break, eight blanks —
      // so a window of the tail answers it, and the continuation token
      // behind it is still read to its own end — round-31 audit, group 4)
      const nextLine = (() => {
        const o = Math.max(k, stop)
        const win = chars.slice(o, o + 40).join("")
        const m = win.match(/^(?:[ \t]{0,8})?[,、。｜|;：，；—–​-‍⁠﻿·•∙‧・]{0,3}[ \t]{0,8}\r?\n[ \t]{0,8}/)
        if (!m) return ""
        // the window's length is in UTF-16 units and the walk's in code
        // points: step both until the matched gap ends
        let units = 0
        let q = o
        while (q < chars.length && units < m[0].length) { units += chars[q].length; q += 1 }
        let e = q
        while (e < chars.length && /[A-Za-z0-9+/=_.-]/.test(chars[e])) e += 1
        return e - q >= 4 ? chars.slice(q, e).join("") : ""
      })()
      if (nextLine && /[0-9A-Z]/.test(nextLine) && isKeyWord(core + nextLine, letters)) return null
      // a stretch whose every cell is a written name is a list of names
      // ("retryFalse, codeENOENT"): joined, the cells flip their case at the
      // separators, which is what a key's alternation looks like, and the row
      // went out as one mask — round-31 audit, group 3
      {
        const cells = piece.split(/[^A-Za-z0-9]+/).filter(Boolean)
        if (cells.length >= 2 && cells.every(namePiece)) return null
      }
      // a field's name in front of the mark is the copy's, as a vendor front's
      // is above. The full-width colon, comma and semicolon are cut marks, so
      // the stretch ran from the name through the value and printed
      // "toke…DENG" where the same line with an ASCII colon - which is no cut
      // mark at all - printed "token:wJal…DENG" (measured 2026-12-22). Behind a
      // name the value is asked the framed question, the one maskKeys asks a
      // "name=value" body, and the name prints as written.
      let nameAt = -1
      for (const c of LABEL_MARKS) {
        // the marks a cut leaves at the piece's end are the sentence's, not a
        // frame's: searching the whole piece put the peel past the value, and
        // "token：wJalrXUtnFEMI/K7MDENG," kept its name inside the mask
        const q = headOf.lastIndexOf(c)
        if (q > nameAt) nameAt = q
      }
      if (nameAt > 0) {
        const inner = piece.slice(nameAt + 1).replace(SEPCUT_ALL, "").replace(/ /g, "")
        const innerKey =
          (inner.length >= 12 && isKeyWord(inner, letters, "frame")) ||
          (inner.length >= 20 &&
            (isKeyWord(inner, letters) || (inner.match(/[A-Za-z0-9]+/g) ?? []).some((r) => keyRun(r, letters))))
        if (innerKey) {
          // the blank between a name and its value is the line's own; the
          // joined core drops it, so the frame is printed up to the value
          let rawAt = nameAt + 1
          while (rawAt < piece.length && /[ \t\u00a0\u3000]/.test(piece[rawAt])) rawAt += 1
          return { core: inner, tail, pre: piece.slice(0, rawAt) }
        }
      }
      return led || bare ? { core, tail } : null
    }
    // A chain of key-material cells on either side of the marks, joined by a
    // mark with blanks ("9f8e7d6c5b • 4a39281706 • f5e4d3c2b1 • a0"): the
    // stretch above stops at the first blank after a mark, and whenever the
    // second cell already read as key material on its own the stretch read
    // none of them — the first two were masked and the rest printed with the
    // key's own characters between masks. The chain runs both ways from this
    // cell as long as every hop is a mark with blanks and every cell passes
    // the same question, and the joined run has to read as a key.
    const chainHit = (() => {
      // the chain's own question, the one sepSpacedCut's chain asks: a cell
      // is key material on its own, or short material carrying a digit
      const cellQ = (w) =>
        /^[A-Za-z0-9+/=_.-]+$/.test(w) && w.length >= 4 && !CELL_CONST.test(w) &&
        (VENDOR.test(w) || UUID.test(w) || /^[0-9a-f]{24,}$/i.test(w) || keyBody.test(w) ||
          (w.match(/[a-z][A-Z]/g) ?? []).length >= 2 ||
          // a short all-capitals cell is a key's group as often as a word
          // ("AKIAIOSF, ODNN7EXA, MPLE"): the chain's tail cell carries no
          // digit, and the eight-character floor dropped it — the three cells
          // printed whole while the same cut with spaces was masked. The
          // joined run still has to read as a key, so a caption list is not
          // this arm's
          (/^[A-Z0-9+/=_.-]+$/.test(w) && /[A-Z]/.test(w) && w.length >= 4) ||
          (/^[0-9a-f-]+$/i.test(w) && /\d/.test(w) && /[a-f]/i.test(w)) || /^\d{8,}$/.test(w)) ||
        (w.length >= 2 && /\d/.test(w) && !isKeyWord(w, letters))
      const gapQ = (g) => SEPCUT_SPACED_GAP.test(g) && /[ \t\u00a0\u3000]/.test(g) && CARD_GAP_TEST.test(g)
      const words = chainWords ?? (chainWords = [...s.matchAll(/[^\s]+/g)])
      let lo = 0
      let hi = words.length - 1
      let wi = -1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (words[mid].index === off[k]) { wi = mid; break }
        if (words[mid].index < off[k]) lo = mid + 1
        else hi = mid - 1
      }
      if (wi < 0) return null
      const cellOfW = (w) => w.replace(MARK_HEADG, "").replace(MARK_TAILG, "")
      // a mark standing in prose ("invalid · invalid") is no first cell, and
      // asking the chain from it grew the read out of the sentence: the seed
      // has to be key material before either direction is walked
      const seedCell = cellOfW(words[wi][0])
      if (!seedCell || !/^[A-Za-z0-9+/=_.-]+$/.test(seedCell) || !cellQ(seedCell)) return null
      // the guards below reject a chain holding two captions, or one caption
      // with no digit; both are certain the moment such a cell joins, so the
      // walk stops there. Without this every mark on a long line of caption
      // cells read up to 512 cells (measured: 2.8 s for 12 KB of "Qwen3-Max ·
      // " against HEAD's 281 ms), and every one of them was then discarded
      const CAPTION = /^[A-Z][a-z]{2,}/
      const CAPTION_BARE = /^[A-Z][a-z]+[^0-9]*$/
      let captions = 0
      let killed = false
      const countCell = (c) => {
        if (!CAPTION.test(c)) return
        if (CAPTION_BARE.test(c)) { killed = true; return }
        captions += 1
        if (captions >= 2) killed = true
      }
      countCell(seedCell)
      if (killed) return null
      const cells = []
      const fromCell = (q, dir) => {
        const got = []
        let cur = q
        for (let n = 0; n < 512; n += 1) {
          let r = cur + dir
          if (r < 0 || r >= words.length) break
          // a mark with blanks on each side is its own word (" • "); the next
          // cell stands past any such marks
          while (r >= 0 && r < words.length && MARK_ONLYG.test(words[r][0])) r += dir
          if (r < 0 || r >= words.length) break
          const aW = Math.min(cur, r)
          const bW = Math.max(cur, r)
          const g =
            (words[aW][0].match(MARK_TAIL) ?? [""])[0] +
            s.slice(words[aW].index + words[aW][0].length, words[bW].index) +
            (words[bW][0].match(MARK_HEAD) ?? [""])[0]
          if (!gapQ(g)) break
          const c = cellOfW(words[r][0])
          if (!c || !/^[A-Za-z0-9+/=_.-]+$/.test(c) || !cellQ(c)) break
          countCell(c)
          if (killed) break
          got.push({ c, q: r })
          cur = r
        }
        return got
      }
      const right = fromCell(wi, 1)
      if (killed || !right.length) return null
      const left = fromCell(wi, -1)
      if (killed) return null
      for (const x of [...left].reverse()) cells.push(x)
      cells.push({ c: cellOfW(words[wi][0]), q: wi })
      for (const x of right) cells.push(x)
      // a field's name in front of the first cell ("token=ghp_… ‐ …") is the
      // text's and stays printed: the mask stands for the value behind it
      // (round-30 review: the widened chain took "token=" into the mask)
      {
        const [f0, b0] = framedCells(cells[0].c)
        if (f0) cells[0] = { c: b0, q: cells[0].q, frame: f0 }
      }
      // the chain may start one cell into the value: a vendor-fronted word (or
      // a field's framed body) joined by blanks alone in front of it is the
      // value's own head ("AKIA IOSFODN\u2010 N7EX\u2010 AMPLE", "token=AKIA
      // IOSFODN - …"). The head joins the mask (its frame, if any, stays
      // printed). The round-30 guard checked the seed's neighbour instead of
      // the chain's own head and declined a chain whose first cell was its own
      // value's start ("HTTP ghp_…"), which let a later reader mask half of it;
      // a non-vendor head is still the space readers' run and declines.
      if (!VENDOR.test(cells[0].c) && cells[0].q > 0) {
        const pq = cells[0].q - 1
        const pw = words[pq][0]
        const g = s.slice(words[pq].index + pw.length, words[cells[0].q].index)
        if (/^[ \t\u00a0\u3000\ufeff\u2028\u2029]+$/.test(g)) {
          const [pf, pb] = framedCells(pw)
          if (pb && /^[A-Za-z0-9+/=_.-]+$/.test(pb) && cellQ(pb)) {
            if (VENDOR.test(pb)) cells.unshift(pf ? { c: pb, q: pq, frame: pf } : { c: pb, q: pq })
            else return null
          }
        }
      }
      if (cells.length < 3) return null
      // a caption either side of a separator is a list's, not a cut's
      if (cells.filter((x) => /^[A-Z][a-z]{2,}/.test(x.c)).length >= 2) return null
      // the ones that are captions must still carry key material when a
      // model's name and its version are cells ("Qwen3-Max", "Qwen3-Coder")
      if (cells.filter((x) => /^[A-Z][a-z]{2,}/.test(x.c)).some((x) => /^[A-Z][a-z]+[^0-9]*$/.test(x.c))) return null
      const joined = cells.map((x) => x.c).join("")
      const first = cells[0].q
      const start = words[first].index + (cells[0].frame ?? "").length
      // a chain that begins where the text was already printed is no chain of
      // this walk: an earlier reader took the head it walks back into, and
      // masking from there repeated the head beside the mask ("AKIA
      // IOSFODNIOSF" + the mask, eight characters of the key in the clear)
      // (a mutation sweep over the shapes this floor was written for found no
      // input that reaches it — the readings that write a mask run before
      // this walk — and it is kept as a floor; round-31 audit, group 5)
      if (start < off[at]) return null
      // a key-material word joined by blanks alone after the last cell is the
      // rest of the same value ("ghp_AbCdEfGh . IjKlMnOpQr StUvWx"): masking
      // the head here wrote an ellipsis the space readers cannot see past,
      // and the tail printed whole (round-30 review). The run is theirs.
      {
        const lq = cells[cells.length - 1].q
        let r = lq + 1
        while (r < words.length && MARK_ONLYG.test(words[r][0])) r += 1
        if (r < words.length) {
          const lw = words[lq][0]
          const g = (lw.match(MARK_TAILG) ?? [""])[0] + s.slice(words[lq].index + lw.length, words[r].index)
          if (/^[ \t\u00a0\u3000]+$/.test(g)) {
            const nc = cellOfW(words[r][0])
            if (nc && /^[A-Za-z0-9+/=_.-]+$/.test(nc) && cellQ(nc)) return null
          }
        }
      }
      const lastW = words[cells[cells.length - 1].q]
      const stopAt = lastW.index + lastW[0].length
      const tail = (lastW[0].match(MARK_TAILG) ?? [""])[0]
      const core = joined
      // the front plus a readable word is text, not a key ("ASIA,Documentation"):
      // the body behind the front is what says a key is there
      const led = VENDOR.test(core) && core.length > 12 && keyBody.test(core)
      // the joined run reads as a key by the word pass's question or by the
      // run reading's: a random key written one group per cell ("tkx5,y0cs,…,
      // z707") is 32 characters with no case and no word, and LISTY would
      // call it a list
      const bare = core.length >= 16 && (isKeyWord(core, letters) || (core.match(/[A-Za-z0-9]+/g) ?? []).some((r) => keyRun(r, letters)))
      if (!led && !bare) return null
      return { from: start, to: stopAt, core, tail }
    })()
    if (chainHit) {
      // the chain's offsets are the words' (UTF-16) and the walk's are code
      // points: with a surrogate pair in front of the chain the two disagreed
      // and the slice repeated the text (the astral U+10EAD spaced cut printed
      // its mask and then the whole value again)
      const cpAt = (u16) => {
        let lo = 0
        let hi = chars.length
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (off[mid] < u16) lo = mid + 1
          else hi = mid
        }
        return lo
      }
      out += s.slice(off[at], off[cpAt(chainHit.from)]) + maskToken(chainHit.core) + chainHit.tail
      at = cpAt(chainHit.to)
      k = at
      continue
    }
    const extHit = ext > end ? read(ext) : null
    const hit = extHit ?? read(end)
    const stop = extHit ? ext : end
    // a reading that finds nothing leaves the cursor where it was: the next
    // chain may start in the text this scan just walked over (its value's
    // head joins the mask — "AKIA IOSFODN : N7EX : AMPLE"), and a cursor
    // advanced past the head would put the chain's start behind the output
    // and reject it
    if (hit) {
      out += s.slice(off[at], off[k]) + (hit.pre ?? "") + maskToken(hit.core) + hit.tail
      at = stop
    }
    k = stop
  }
  return out + s.slice(off[at])
}

// maskCells reads a key cut into short cells by plain whitespace or by a bar:
// a digest or a UUID written one group per cell ("0123 4567 89ab cdef …",
// four spaces or a tab between the groups, "0123 | 4567 | …"). maskCut's run
// walk takes a gap of at most two characters and stops at the first cell that
// already reads as a key, so the same 32 characters were masked to
// "0123 4567…89ab cdef" on the card and went out whole on the terminal.
//
// A cell is key material (hex, or the key alphabet carrying a digit) and short;
// a prose word ends the stretch, so "… cdef for provider" keeps its "for".
// The join has to read as a key on its own, with the 20-character floor that
// keeps a list or a time ("2026 11 19 12 30 45") from being masked.
const CELLCH = /[A-Za-z0-9+/=_-]/
const CELLGAP = /[ \t 　|]/
// a cell is short key material. The first cell may be longer when it carries
// the key's own front ("ms-01234567" is a cell of eleven): a cut a display
// makes keeps the front whole, and a run that began one cell late left the
// front's cell on the card ("ms-01234567 89ab…cdef") — measured at cut widths
// five to eight.
// the run's cells are key characters with no separator inside them: a word a
// frame names ("p1:", "12:30:45") carries a colon, and reading it as a cell
// put a word into the mask ("p1: 0123 4567 89ab …" came back "p1:0…4567")
const CELL_KEYISH = (c) => /^[0-9a-fA-F]+$/.test(c) || (/\d/.test(c) && /^[A-Za-z0-9+/=_]+$/.test(c))
// a cell of letters that capitalises more than once is a group of a key as
// often as a word ("EfGh", "LmNo", "AbCd"); a word capitalises once
// ("Qwen"), and an all-capitals piece is the caps reading's own
const CELL_CASEY = (c) => /^[A-Za-z+/=_.-]+$/.test(c) && /[a-z]/.test(c) && (c.match(/[A-Z]/g) ?? []).length >= 2 && (c.match(/[a-z]/g) ?? []).length >= 2
const CELL_FRONT = /^(?:ms-|sk-|sk_|gh[pousr]_|xox[abposr]-|akia|asia|aida|aliyun|ssh-rsa)/i
const CELL_FRAME = /[=:([{"'`<>]/
// (a front-led cell is evidence even with no digit in it: "ms-vqmjh" is the
// key's own front whole, and a run that refused to begin there began one cell
// late — "ms-vqmjh 75qa…zg9j ez" left the front's cell on the card)
const CELL_OK = (c, first = false) =>
  ((CELL_KEYISH(c) || CELL_CASEY(c) || (first && (CELL_FRONT.test(c) || VENDOR.test(c)))) && c.length <= 8) ||
  (first && c.length <= 24 && (CELL_FRONT.test(c) || VENDOR.test(c)) && /^[A-Za-z0-9+/=_.-]+$/.test(c))
const maskCells = (s, letters = true) => {
  if (typeof s !== "string" || s.length < 20 || !/[\s|]/.test(s)) return s
  const chars = [...s]
  const off = cpOffsets(chars)
  const CELLGAPS = /[ \t 　|]+/
  let out = ""
  let at = 0
  let k = 0
  // the end of the key-material run a position sits in: a run end found
  // before is the end for every later position inside it, so the walk does not
  // rescan the rest of a long word at each of its characters
  let cellEnd = 0
  while (k < chars.length) {
    if (!CELLCH.test(chars[k])) {
      k += 1
      continue
    }
    // the run begins at a cell that is key material, and ends at the first
    // cell that is not. A word in front of the cells ("error:") was read as
    // their first cell by a stretch that began at the line's first character,
    // and that one word failed the run; so did the text's word after them
    // ("for provider"). Both are stepped over: the cells are the key.
    // a run begins at a cell of key material that follows the text's own
    // punctuation ("error: 5f3a…") or the line's start — not in the middle of
    // a key cut into words ("ms -f or ei gn -012 …"): a run that began at the
    // first word-shaped cell masked a suffix of the key, and the mask is
    // opaque to the reading that owns the whole cut
    // a cell is eight characters at most and a run's first cell 24, so the
    // head is read to 25 characters only: cutting the whole run's slice once
    // per character of a 32 KB one made the walk square (a 32 KB body took
    // 34 s, measured, against one cut of the same string)
    if (k > 0 && CELLCH.test(chars[k - 1]) && !/[=:([{"'`]/.test(chars[k - 1])) {
      k += 1
      continue
    }
    // (a head the walk stepped into at the line's frame — "x=ghp_AbCd" — is
    // re-read from the front the frame holds: the mask covers the key, the
    // frame stays)
    let c0 = k < cellEnd ? cellEnd : k
    while (c0 < chars.length && CELLCH.test(chars[c0])) c0 += 1
    if (c0 > cellEnd) cellEnd = c0
    const head = chars.slice(k, Math.min(c0, k + 25)).join("")
    let b = k
    while (b > 0 && CELLGAP.test(chars[b - 1])) b -= 1
    if (b > 0 && /[A-Za-z0-9]/.test(chars[b - 1]) && !CELL_FRONT.test(head)) {
      k += 1
      continue
    }
    // a head the line's own frame opened ("x=ghp_AbCd", "key=AKIA…",
    // "x=LmNo…", "token=F5cY…") is the frame's, not the key's: the run starts
    // behind the frame's punctuation. An identifier in front of it (letters,
    // digits, _ . -) is the variable's name and stays outside the mask. A key
    // whose own "=" sits inside its body is not this case: what follows the
    // frame's last punctuation has to begin with key material
    const fr = head.search(CELL_FRAME)
    if (fr > 0 && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(head.slice(0, fr)) && /[A-Za-z0-9]/.test(head[fr + 1] ?? "")) {
      k += fr + 1
      continue
    }
    if (!CELL_OK(head, true)) {
      k = c0
      continue
    }
    const cells = []
    let p = k
    for (;;) {
      let q = p
      while (q < chars.length && CELLCH.test(chars[q])) q += 1
      const cell = chars.slice(p, q).join("")
      // a key cut one character at a time ("x=ms-A bCd1234E f Gh5678Ij …")
      // has cells of one or two letters between the longer ones: inside a run
      // that already carries twelve characters of key material they are the
      // key's. A sentence's short word ("is a") needs no key in front of it
      // and the run began at a cell that had to be key material. The run
      // stops at the length a key can be, so a page of one-character words is
      // read once, not to its end (measured: 32 KiB of "0 " took 1.8 s when
      // the walk ran to the last cell)
      if (!cell || !CELL_OK(cell, cells.length === 0)) break
      cells.push(cell)
      let g = q
      while (g < chars.length && CELLGAP.test(chars[g])) g += 1
      if (g === q) {
        p = q
        break
      }
      p = g
    }
    const stop = p
    // a run the next cell continues is not masked here: maskCells stops where a
    // cell is no key material on its own, and a key cut one letter at a time
    // ("x=ms-A bCd1234E f Gh5678Ij K l9012MnO …") continues with one-letter
    // cells. The mask this reading wrote first is opaque to maskSpaced, which
    // reads the whole cut — measured, the card printed the key's second half
    // beside the first's mask (sixteen contiguous characters).
    let nx = stop
    while (nx < chars.length && CELLGAP.test(chars[nx])) nx += 1
    let ne = nx
    while (ne < chars.length && CELLCH.test(chars[ne])) ne += 1
    const nextCell = chars.slice(nx, ne).join("")
    // a cell of numerals alone continues the cut too: a UUID cut at its last
    // hyphen leaves the final group of twelve digits, and maskCells stopped
    // with the group printed whole beside the mask ("123e…a456 426614174000").
    // maskSpaced owns the whole cut once this reading steps back.
    const continues = nextCell !== "" && (CELL_OK(nextCell, true) || /^[A-Za-z]{1,2}$/.test(nextCell) || /^\d{4,}$/.test(nextCell))
    const flat = cells.join("")
    if (!continues && cells.length >= 4 && cells.length <= 24 && flat.length >= 20 && flat.length <= 96 && isKeyWord(flat, letters)) {
      // the gap the cells were cut with is the display's, and stays: the mask
      // stands for the key, and a word behind it keeps the space in front of
      // it ("… for provider")
      let e = stop
      while (e > k && CELLGAP.test(chars[e - 1])) e -= 1
      out += s.slice(off[at], off[k]) + maskToken(flat) + chars.slice(e, stop).join("")
      at = stop
    }
    k = stop > k ? stop : c0
  }
  return out + s.slice(off[at])
}

// maskWide reads a key written in full width and cut by spaces among its
// pieces. Every reading above walks ASCII words: a full-width piece is no word
// to them, and each piece is short on its own, so a token like
// "ｍｓ－Ｅ ｘａｍｐ ｌｅ１２ …" found no reading at all and went out whole — on the
// card, in a host log line and, when a server echoed it as the nickname, into
// the account's stored name.
//
// Only the stretch that holds a full-width character is looked at. It is folded
// (NFKC turns "ｍｓ－" back into "ms-"), its spaces are dropped, and the result
// is asked the card's own questions: does it open like a ModelScope key, and
// does the body read as one. A stretch that does is replaced by that key's
// mask; every other stretch, and every other character of the text, is left
// exactly as it was written.
const maskWide = (s, letters) => {
  if (typeof s !== "string" || !/[^\x00-\x7e]/.test(s)) return s
  const chars = [...s]
  const off = cpOffsets(chars)
  // a stretch is a run of letters, spaces, full-width characters and format
  // characters: the key's own pieces, the gaps they were cut with, and the
  // joiners a copy or an IME pastes in. A format character sits below U+3000
  // (U+2060 is one), so the wide range alone stopped the stretch at it and the
  // key's tail went out as ordinary text — measured on the card and in the
  // host's log line.
  // (the wide range reads the full-width forms of ASCII, and the extra marks a
  // display draws round a key. It stops short of CJK: "毎日签到 ｍｓ－ＡＡＡＡ …"
  // began the stretch at the Chinese character before the key, the folded
  // window then opened on Chinese and /^ms-/ failed — measured on the card and
  // in the host's log line, the whole key in the clear, and the name a server
  // echoed stored by it)
  // (the key alphabet's own ASCII marks \u2014 the hyphen, the underscore, the
  // plus, the slash, the equals and the dot \u2014 are part of the stretch too: a
  // key that starts in full width and ends in ASCII is cut by its own hyphens,
  // and a stretch that ended at the first of them stopped the window at
  // "\u2026\uff0d\uff10\uff11\uff123" while "-4567-89ab-cdef-0123" printed as the text's \u2014 measured
  // on the card and in the host's log line)
  // (the middots a display cuts a key with are the stretch's as well: a
  // full-width front with an ASCII tail cut every four cells stopped at the
  // first middot, the window held "\u2026\uff29\uff4a\uff2b\uff4c 9012MnOp" and the cells after it
  // printed as written \u2014 measured on the card, in hostText and in the CLI)
  // (the ideographic comma and the full-width stop sit below U+FF01 and are
  // not \s, so a full-width key cut by them ended its stretch at the first
  // one: "\uff4d\uff53\uff0d\uff15\uff46\uff13\uff41\u3001\uff19\uff43\uff11\uff45\u3001\u2026" printed whole on the card)
  const STRETCH = /[A-Za-z0-9\s\u00a0\u3000\uff01-\uff5e\p{Cf}+\/=_.\-\u00b7\u2022\u2219\u2027\u30fb\u22c5\u3001\u3002\uff5c]/u
  let out = ""
  let at = 0
  let k = 0
  while (k < chars.length) {
    if (!STRETCH.test(chars[k]) || !/[^\x00-\x7e]/.test(chars[k])) {
      k += 1
      continue
    }
    let end = k
    while (end < chars.length && STRETCH.test(chars[end])) end += 1
    // the window opens on the key's first character, not on the frame in front
    // of it: a full-width colon or bracket the text put before the key is the
    // text's, and folding it in left the window opening on ":" — "/^ms-/" then
    // failed and the whole key went out (measured with "每日签到：ｍｓ－…")
    let start = k
    while (start < end && !/[A-Za-z0-9]/.test(chars[start]) && !/[A-Za-z0-9]/.test(chars[start].normalize("NFKC"))) start += 1
    if (start >= end) {
      k = end
      continue
    }
    // the key ends at its own last full-width or spaced piece: the ASCII words
    // after it ("for provider") are the text's, and a window that ran on to
    // them took them with the mask
    let stop = end
    while (stop > start && !/[^\x00-\x7e]/.test(chars[stop - 1])) stop -= 1
    while (stop > start && /\s/.test(chars[stop - 1])) stop -= 1
    if (stop <= k) {
      k = end
      continue
    }
    // a key cut across both widths goes on over the ASCII pieces that follow
    // it: a piece carrying a digit or a capital is key material ("MnOp3456",
    // "QrSt7890"), and the text's word after the key ("retry", "for") carries
    // neither. Measured, "…ＩｊＫｌ９０１２ MnOp3456：QrSt7890：UvWx1234 retry"
    // came back with eleven characters of the body in the clear on the card
    // and in the host's log line.
    let wide = stop
    for (;;) {
      let w = wide
      while (w < end && /\s/.test(chars[w])) w += 1
      let p = w
      while (p < end && !/\s/.test(chars[p])) p += 1
      if (p === w) break
      const piece = chars.slice(w, p).join("").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "")
      if (!piece || !/[\dA-Z]/.test(piece)) break
      wide = p
    }
    // the closing frame a display drew ("（…）") is the display's: the window
    // ends at the key's last letter or digit, and the bracket prints as typed
    let tail = wide
    while (tail > start && !/[A-Za-z0-9]/.test(chars[tail - 1]) && !/[A-Za-z0-9]/.test(chars[tail - 1].normalize("NFKC"))) tail -= 1
    if (tail <= start) {
      k = end
      continue
    }
    const folded = chars.slice(start, tail).join("").normalize("NFKC")
    // A format character is not the key's either. The card's text() turns one
    // into a space by the time the string is shown, so a word joiner pasted
    // into a full-width key (chat clients and IMEs add them) split the folded
    // body into pieces each under the run floors and the whole key went out
    // behind a mask that covered its first four characters only — measured on
    // the card and in the host's log line.
    const flat = folded.replace(/[\s\p{Cf}]+/gu, "")
    // the frame a display put round the key ("（…）", "。") is the display's,
    // not the key's: a trailing one folded into the mask and printed as the
    // mask's own last character ("（ms-A…DDD）" came out "（ms-A…DDD)")
    const keyed = flat.replace(/^[^A-Za-z0-9]+/, "").replace(/[^A-Za-z0-9]+$/, "")
    // "－" is U+FF0D, which NFKC leaves alone; the shape test reads it as a
    // hyphen, and so does this one
    let asked = keyed.replace(/－/g, "-")
    // a name and a frame in front of the key ("ＮｉｃｋＮａｍｅ＝［ｍｓ－…］") is
    // the text's: the key begins behind the frame, as the ASCII readings have
    // it (`NickName=[ms-…`). What is masked is the key, and what stands in
    // front of it prints as typed.
    let keyFrom = start
    if (!/^ms-/i.test(asked)) {
      const win = chars.slice(start, tail)
      const found = win.findIndex((_, q) => win.slice(q, q + 3).join("").normalize("NFKC").toLowerCase() === "ms-")
      if (found < 0) {
        k = end
        continue
      }
      keyFrom = start + found
      asked = chars.slice(keyFrom, tail).join("").normalize("NFKC").replace(/[\s\p{Cf}]+/gu, "").replace(/－/g, "-")
    }
    // the marks a display cuts a key's cells with are not the key's own
    // characters: the body is judged with them out ("ｍｓ－５ｆ３ａ·９ｃ１ｅ·…"
    // folded to "ms-5f3a·9c1e·…" failed keyBody's run and printed whole on the
    // card), and the mask stands for the cells' characters, which is what
    // maskToken shows four of at each end
    const judge = asked.replace(SEPCUT_ALL, "").replace(/[·•∙‧・⋅​‍⁠﻿]+/g, "")
    if (/^ms-/i.test(asked) && judge.length > 12 && keyBody.test(judge)) {
      // the mask stands for the key; the rest of the window is the text's
      out += s.slice(off[at], off[keyFrom]) + maskToken(asked) + chars.slice(tail, end).join("")
      at = end
    }
    k = end
  }
  return out + s.slice(off[at])
}

// maskKeys walks the words of a piece of text: one word that is itself a key
// goes, and inside a word that is not, only the key-like runs and UUIDs go.
// Punctuation that cannot be part of a key stays where it was, so a card
// reads "（bonus ghp_16C7…8B4a）" rather than losing its brackets. A key cut by
// spaces is not this walk's to find — it sees one word at a time, and four
// pieces under the floors are four words kept; maskSpaced reads the run.
//
// The lead and tail of punctuation are found by walking in from each end, not
// by an anchored regex. `word.slice(lead).match(/[^…]*$/)` backtracked from
// every start position when a word began and ended with an identity character
// and held a long punctuation run between them: a + 200k "!" + a took 117s for
// one match, and a server controls the ledger title it sits in. (A word of
// nothing but punctuation does not show it — the first start position matches
// cleanly — so the test uses that shape)
// maskCut is the harder cut: a key whose front is itself cut, or whose pieces
// are cut in two ("ghp _12 34A …", "sk-a nt-a pi03 -Eya …"). Read from a head
// — a word carrying a vendor prefix, or folding the key's own case down to a
// capital and a digit, or a run of capitals and digits alone (a key written
// without its spaces: "AKIAIOSF ODNN7EXA MPLE") — the run goes on while every
// piece is short and none is prose, and the join is a key or the key's pieces
// keep flipping case between them. The head is where the mask begins.
const conts = (w) => (/[0-9]/.test(w) || /[A-Z]/.test(w)) && !VENDOR.test(w)
function maskCut(s, letters) {
  // a body of many KiB of one-character words costs far more reading than a
  // card ever shows, and a hook's whole budget is 25 seconds: past 32 KiB the
  // pass is skipped, and the other two readings (linear in the text) still run
  if (s.length > 32 * 1024) return s
  const words = [...s.matchAll(/[\x21-\x7e]+/g)]
  if (words.length < 3) return s
  const at = (i) => words[i].index
  const end = (i) => words[i].index + words[i][0].length
  const gap = (i) => s.slice(end(i - 1), at(i))
  const front = (w) => VENDOR.test(w) || /^ms-/i.test(w) || spanFront(w)
  // the same gaps as the run reading: a space, a line break, or a middot or a
  // bullet with at most one space each side
  const runGap = (k, i) =>
    /^[ \t\u00a0\u3000\r\n]+$/.test(gap(k)) && gap(k).length <= 2
      ? true
      : MIDDOT_GAP.test(gap(k)) && !(caption(words[i][0]) && caption(words[k][0])) && (front(keyFrontOf(words[i][0])) || keyFrontOf(words[i][0]) !== "")
  // (a middot-joined list of words with numerals — "file1·file2·…", which a
  // log's separators write — is no key's cut, and its pieces are read on
  // their own: the join off the head was asked at every head, and a page of
  // them was read to its square)
  const listy = (i) => {
    if (!(i + 1 < words.length && MIDDOT_GAP.test(gap(i + 1)))) return false
    let t = words[i][0].replace(/\d+/g, "#")
    for (let q = i + 1; q < words.length && t.length < 64; q += 1) {
      if (!MIDDOT_GAP.test(gap(q))) break
      t += words[q][0].replace(/\d+/g, "#")
    }
    return /^(?:[A-Za-z]+#)+$/.test(t)
  }
  // the same run-level condition the space reading asks (see maskSpaced): a
  // key needs a letter and a digit or both cases within the pieces a head
  // reads on, and a page of numerals has none of the first. One pass up
  // front, and the walk skips what cannot be one instead of reading every
  // start of it (32 KiB of "0 " spent 2 s here)
  const nextHas = (re) => {
    const next = new Float64Array(words.length + 1).fill(Infinity)
    for (let q = words.length - 1; q >= 0; q -= 1) next[q] = re.test(words[q][0]) ? q : next[q + 1]
    return next
  }
  const nextLet = nextHas(/[A-Za-z=-]/)
  const nextDig = nextHas(/[0-9]/)
  const nextLow = nextHas(/[a-z]/)
  const nextUp = nextHas(/[A-Z]/)
  const out = []
  let from = 0
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i][0]
    if (nextLet[i] > i + 64 || (nextDig[i] > i + 64 && !(nextLow[i] <= i + 64 && nextUp[i] <= i + 64))) continue
    // a key written one character per word starts at a piece of one or two
    // characters inside such a run (five or more one-character words); the
    // join decides whether the pieces are one key
    // (the five pieces have to be letters: a page of "1 · 1 · 1 · …" is a
    // run of ones, not a key typed out, and asking after every one of them
    // made a 32 KiB body take two seconds)
    const tiny = w.length <= 2 && /^[A-Za-z]+$/.test(w) && words[i + 3] !== undefined && words.slice(i, i + 4).every((x) => x[0].length <= 2)
    // (a stem of a front, "ms", "ghp", is a head too: the rest of the front
    // is in the next piece)
    const headKey = keyFrontOf(w)
    // a key's bare front ("sk-") is a head too: its body starts after it
    const bareFront = /^(?:sk-|gh[pousr]_|xox[abposr]-|sk_)$/i.test(w)
    if (!VENDOR.test(w) && !conts(headKey) && !tiny && !STEM.test(w) && !bareFront) continue
    if (!VENDOR.test(w) && listy(i)) continue
    let j = i
    let mixedCase = w.length >= 3 && /[a-z]/.test(w) && /[A-Z]/.test(w)
    let body = w
    let mixed = false
    // the reads rule below asked every past piece whether it was a word, at
    // every start (quadratic on a page of "1 · 1 · …"); one flag says it
    const readsHead = front(w)
    let sawWord = false
    for (let k = i + 1; w.length <= 64 && k < words.length && k - i <= 64; k += 1) {
      if (!runGap(k, i)) break
      // the same stop as the run reading: 20 characters of key material is
      // the floor, and once a cut is found the run goes on to its cap
      if (body.length >= 96) break
      const x = words[k][0]
      mixedCase = mixedCase || (x.length >= 3 && /[a-z]/.test(x) && /[A-Z]/.test(x))
      if (/^[a-z]{3,}$/.test(x)) sawWord = true
      const reads = readsHead || (/^[A-Z0-9]{1,2}$/.test(w) && !sawWord)
      // (a middle piece joined by a middot or a bullet is key material in any
      // case: "ms-f·orei·gn01·…" is a key cut every four characters)
      const middled = /^[·•∙‧・⋅]{1,2}$/.test(gap(k))
      if (j > i && !reads && !/[0-9A-Z]/.test(x) && !middled && !(body.length >= 24 && !/^[a-z]{1,3}$/.test(x))) break
      // a run with no digit and no mixed-case word can become no key (the
      // same reading as the run pass), and one that can is read to the cap
      if (j === i && body.length >= RUNCUT && !/\d/.test(body) && !mixedCase && !middled) break
      if (j === i && body.length >= 4 * RUNCUT) break
      // a key cut once into a long piece ("ghp_1234AbCd5678EfG h9012…") keeps
      // reading when the piece is key material: digits beside letters
      if (x.length > 16 && !(x.length <= 64 && /\d/.test(x) && /[A-Za-z]/.test(x)) && !VENDOR.test(x)) break
      // a piece of one capital and lower-case letters right after the head is
      // a word on its own ("sk-User"), and a word of four or more lower-case
      // letters inside the run is prose ("the team") — unless the head is a
      // run of capitals and digits, where every piece is the key's
      // (a head of numerals alone and a capitalised word after it is a
      // status line, not a key: "500 Internal Server Error" went out as
      // "500I…rror" on the card; a key's head with digits in it carries
      // letters too, and a piece of pure numerals after it is no word)
      // (and a protocol's version token — "HTTP/1.1", "TLS/1.2" — followed by
      // a status numeral is a status line the same way)
      if (/^[A-Z][a-z]+$/.test(x) && k === i + 1 && (!/[0-9]/.test(body) || /^\d+$/.test(body))) break
      if (k === i + 1 && /^\d+$/.test(x) && /^[A-Za-z]+\/\d[\d.]*$/.test(w)) break
      // a bare protocol name before the status numeral is the same line
      // ("HTTP 500 Internal Server Error"): the version token is optional
      if (k === i + 1 && /^\d{3}$/.test(x) && /^(?:HTTP|HTTPS|TLS|SSL|FTP)$/i.test(w)) break
      // a lower-case word after a run of capitals and digits is the text's
      // ("see AKIAIOSFODNN7EXAMPLE here"): the run is the key, whole
      if (/^[a-z]{3,}$/.test(x) && /^[A-Z0-9]+$/.test(body)) break
      // and after a run that already reads as a key ("ms-foreign-… for provider")
      // ...unless the piece is no written word and the join still reads as
      // one key: the lower-case "qrstuv" (a "qrst" run no syllable carries)
      // continues the key, while "value" and "for" are words and end the
      // run as they always have (found by the round-3 review, measured
      // 2026-12-08; the syllable rule is wordShaped, shared with maskSpaced)
      if (/^[a-z]{4,}$/.test(x) && MAYKEY(body) && body.length >= 12 && isKeyWord(body, letters) && !(!wordShaped(x) && isKeyWord(body + x, letters))) break
      // a short word of the text's ends the run once a cut has been read, or
      // when the body already reads as a key ("ghp_…Qrst for provider" keeps
      // its "for"; the "for" of "ms-0123 for provider" too)
      if (/^[a-z]{1,3}$/.test(x) && (j > i || (body.length >= 12 && MAYKEY(body) && isKeyWord(body, letters)))) break
      // the same piece-versus-prose split as the run reading: four lower-case
      // letters end the run unless the run starts at a key's front
      if (/^[a-z]{4,}$/.test(x) && body.length >= 4 && !/[0-9]/.test(body) && !/^[A-Z0-9]+$/.test(body) && (x.length > 4 || !frontLed(w))) break
      // a word carrying a mask is the text's, not key material: the join
      // stops in front of it (the mask's own ellipsis was the last piece's
      // tail, and the run "4e5f 012345 abcdefgh" then read on into it)
      // a piece carrying a mark cuts the word in two ("ms-A…IjKl"): the value
      // behind the mark is maskKeys' own reading of the word (cutOfWord), and
      // joining the mask into a key here only moved where it stopped
      if (x.includes(MASKED)) break
      body += x
      if (body.length < 20 || body.includes(MASKED)) continue
      // every keyRun arm needs a letter (see MAYKEY), so a body of numerals
      // has no key in it and the join is not asked of it
      const whole = body.length >= 16 && MAYKEY(body) && (body.match(/[A-Za-z0-9]+/g) ?? []).some((r) => keyRun(r, letters)) // every keyRun arm floors at 16
      // (the flips are counted inside the pieces, not across the joins: two
      // capitalised words read joined flip at the seam ("From"+"GitHub</th>"
      // is "mG") as well as inside the second ("tH"), and an HTML tag line
      // ("<th>From GitHub</th> <td>…") read as one key cut by a space. A key's
      // flips sit inside its own pieces — "AbCd", "wJal")
      const flips = words.slice(i, k + 1).reduce((n, y) => n + (y[0].match(/[a-z][A-Z]/g) ?? []).length, 0)
      // (only asked once both is on the table; most of a run's words carry one case)
      let pairMix = -1
      let shortMix = false
      if (whole || flips >= 2) {
        const run = words.slice(i, k + 1)
        // a caption ("Qwen3-Max") is mixed case too, and a list of them is not
        // a key: a key's words flip case inside themselves ("i1pkJrF")
        pairMix = run.filter((y) => /[a-z]/.test(y[0]) && /[A-Z]/.test(y[0]) && !/^[A-Z][a-z]{2,}/.test(y[0])).length
        shortMix = pairMix > 0 && run.some((y) => y[0].length <= 12 && /[a-z]/.test(y[0]) && /[A-Z]/.test(y[0]))
      }
      if (!folderPath(body) && (whole || flips >= 2 || (pairMix >= 2 && shortMix))) {
        j = k
        mixed = whole || flips >= 2
      }
    }
    if (j === i || !mixed) continue
    const run = words.slice(i, j + 1)
    // a run that spans one of our own masks is the text's two readings, not a
    // key cut up: the masks' ellipses are not key characters, and joining the
    // words round them made a new "key" out of "4e5f 012345 abcdefgh·AKIA…"
    if (run.some((x) => x[0].includes(MASKED))) continue
    // a sentence's words are whole words, not a key cut into groups: a word of
    // six or more letters in capitals ("CHRISTOPHER") beside another whole
    // word ("LEE", "2026") is the sentence's; a key's own pieces are groups of
    // its id ("AKIAIOSF", "ODNN7EXA", "MPLE"), and a key cut one character at
    // a time has none of these words
    if (run.some((x) => /^[A-Z]{6,}$/.test(x[0])) && run.some((x) => /^[A-Z]{3,}$/.test(x[0]) && x !== run.find((y) => /^[A-Z]{6,}$/.test(y[0])))) continue
    // a run of words that are each prose-shaped ("Rebecca Deborah Bradford")
    // is two runs of words, not a key
    if (run.every((x) => /^[a-z]{3,}$/i.test(x[0]))) continue
    // the same sentence guard the space reading asks (see maskSpaced): a run
    // that starts at a CamelCase name ("ModelScope has no check-in API.") is
    // the text's. The run-level condition above reads whole words, and a
    // sentence's short words ("has", "no") and hyphenated ones ("check-in")
    // fail it; this asks each piece with its edge punctuation stripped, and
    // key material carries digits or more case flips and fails it
    // (the head may carry a year or a version, a host:port, or capitals —
    // "qwen2026", "127.0.0.1:7890", "ECONNREFUSED" — and the reading is
    // proseHead's)
    {
      const head0 = proseHead(words[i][0])
      if (head0 && run.every((w) => prosePiece(w[0], head0))) continue
    }
    // the mask is the key's characters alone; the separators it was cut by
    // stay inside it, as in the run reading
    const spanned = run.map((x) => x[0]).join("").replace(/[·•∙‧・⋅]/g, "")
    if (folderFused(spanned)) continue
    const pu = run.length > 1 ? proseTailWord(run[run.length - 1][0], spanned.length) : null
    if (pu) {
      out.push(s.slice(from, at(i)), maskToken(spanned.slice(0, spanned.length - pu.length)))
      from = end(j - 1)
      i = j
      continue
    }
    out.push(s.slice(from, at(i)), maskToken(spanned))
    from = end(j)
    i = j
  }
  return out.join("") + s.slice(from)
}

// cutOfWord reads a word that carries a display's cut mark ("…" or the three
// dots "..."): a secret the display shortened in the middle or at its tail.
// It answers the word with the key's own span masked and its frame and label
// kept, or null when the word is no cut of key material. This tool's own masks
// are settled before it (they keep one to four characters either side, and
// their join sits under every floor here).
//   * a hex cut: the value with the marks taken out holds a run of 24+ hex
//     characters with a hex letter and a digit — a UUID or digest with a piece
//     dropped. A label in front ("key=", "NickName=[") is kept and the span
//     behind it masked. A long run of pure digits is no digest — dates, serial
//     ranges and timestamps carry cut marks too — and is left.
//   * a tail cut: the word ends with the mark and what stands in front reads
//     as key material on its own (a vendor's front, a 16+ hex run with a
//     letter, any word arm of isKeyWord).
//   * a tail mask shape behind a long key run: the word ends in one to four
//     key characters, the mark, one to four more, with a run of twelve or more
//     key characters glued in front — a mask this tool writes never carries
//     that, so the mark is the text's cut and the joined word is one key.
// Every step is a linear walk. A regex anchored on the mark backtracked
// quadratically: 64 KB of dots took 25 s on Node 24 and 41 s on the engine
// floor, where the walks below settle it in microseconds.
const KEYCH = /[A-Za-z0-9_+/=-]/
// a vendor front glued to four or more characters of key material is a key's
// own head, and behind a cut mark it is the evidence the digit floor asks of
// longer values ("AKIAIOSF…MPLE", "ghp_AbCd…QrSt" keep no digit once
// shortened). The digits only carry the front: a vendor's name in a sentence
// ("Aliyun 百炼") has nothing glued behind it to read
const vendLead = (s) => {
  if (!VENDOR.test(s)) return false
  const rest = s.replace(VENDOR, "")
  return rest.length >= 4 && /^[A-Za-z0-9_+/=.-]+$/.test(rest)
}
const spanReadsKey = (span, letters) => {
  if (!span) return false
  if (span.length >= 16 && /^[0-9a-fA-F-]+$/.test(span) && /[a-fA-F]/.test(span) && /[0-9]/.test(span)) return true
  return restKey(span, letters) || isKeyWord(span, letters) || UUID.test(span) || vendLead(span)
}
const cutOfWord = (word, letters = true) => {
  // a word cut more than once, or across a display's dot filler, is read
  // whole at the end of this function — the single cut below reads the
  // halves between its marks, and a second mark is not its own business
  let cutTwice = null
  if (!word.includes("…") && word.indexOf("...") < 0) return null
  // the frame's punctuation stays outside: leading brackets and quotes, and
  // whatever follows the word's last key character or mark
  const lead = /^[^A-Za-z0-9]*/.exec(word)[0]
  let core = word.slice(lead.length)
  let t = core.length
  while (t > 0) {
    const c = core[t - 1]
    if (/[A-Za-z0-9]/.test(c) || c === "…" || c === ".") break
    t -= 1
  }
  const trail = core.slice(t)
  core = core.slice(0, t)
  if (!core) return null
  // 1. a tail cut: the word ends with the mark itself
  let m = core.length
  while (m > 0 && (core[m - 1] === "…" || core[m - 1] === ".")) m -= 1
  const markRun = core.slice(m)
  // a single "." is a sentence's full stop, not a cut mark, unless the word
  // holds the mark itself
  if (markRun && (markRun.includes("…") || markRun.length >= 2)) {
    const pre = core.slice(0, m)
    const label = /^[A-Za-z_][A-Za-z0-9_]*["']?[=:[]["']?/.exec(pre)
    const span = label ? pre.slice(label[0].length) : pre
    // a span already carrying the tool's own mark is the walk's word, not a
    // cut; and a span under eight folded characters has nothing to hide (the
    // leak floor) and would mask to the bare ellipsis beside the text's mark
    // (a span holding a piece with a digit or a case mix is a cut of key
    // material; a span of one case and no digit is a word — a display cuts a
    // key's run short, not a sentence, and "Credits·30·notified…" stays text)
    if (span.length >= 8 && !/[…]/.test(span) && span.indexOf("...") < 0 && /(?:[0-9]|[a-z][A-Z]|[A-Z][a-z])/.test(span) && spanReadsKey(span, letters)) {
      // a span under the mask's own floor masks to the bare ellipsis, and the
      // text's mark beside it would print two in a row ("(……)")
      const masked = maskToken(span)
      return lead + (label ? label[0] : "") + masked + (masked === "…" ? "" : markRun) + trail
    }
  }
  if (!core.includes("…") && core.indexOf("...") < 0) return null
  // (one cut only: arms 2–4 join the word's pieces, and a word holding a
  // second mark is the mask walk's to split — joining it here replaced a
  // mask and a key side by side with one long value)
  // (one mark only: a second "…" is a second cut, and a run of dots is
  // the display's own filler — joining across either hid a key's middle)
  // (a run of three or more dots between key characters — "AKIAIOSFO...DNN7"
  // — is a display's filler in the place of missing characters, not a mark
  // at a value's end: joining across it cannot hide what it stands for)
  // (a run of three or more dots — or a mark with only one key character
  // between it and the next one ("AKIAIOSFO·D·NN7…") — is a display's filler
  // in the place of missing characters; a second mark with real material
  // between them is a second cut, and joining across it is what reads the
  // value whole)
  const filler = /\.{3,}/.test(core) && /[0-9A-Za-z]\.{3,}[0-9A-Za-z]/.test(core)
  let realMarks = 0
  for (let q = core.indexOf("…"); q >= 0; q = core.indexOf("…", q + 1)) realMarks += 1
  const dotsOnly = core.indexOf("...") >= 0 && !core.includes("…")
  const material = (a, b) => /[A-Za-z0-9]{2,}/.test(core.slice(a + 1, b))
  let m1 = core.indexOf("…")
  let m2 = m1 < 0 ? -1 : core.indexOf("…", m1 + 1)
  let tinyGap = false
  while (m2 >= 0) {
    if (!material(m1, m2)) tinyGap = true
    m1 = m2
    m2 = core.indexOf("…", m1 + 1)
  }
  const oneMark = filler || (dotsOnly ? core.indexOf("...", core.indexOf("...") + 1) < 0 : realMarks < 2 || tinyGap)
  // a second real mark with material between the marks is a second cut, and
  // the single-cut arms above read only its last stretch: the whole word,
  // marks taken out, is tried at the end of the function (the variable was
  // declared and read but never set — the branch was dead and the shapes it
  // existed for printed whole)
  if (!oneMark) cutTwice = core
  if (oneMark) {
    // 2. a hex span joined across the mark, with an optional label in front
    const joined = core.replace(/…/g, "").replace(/\.{3,}/g, "")
    {
      const label = /^[A-Za-z_][A-Za-z0-9_]*["']?[=:[]["']?/.exec(joined)
      const span = label ? joined.slice(label[0].length) : joined
      const compact = span.replace(/[^A-Za-z0-9]/g, "")
      if (compact.length >= 24 && /^[0-9a-f]+$/i.test(compact) && /[a-f]/i.test(compact) && /\d/.test(compact)) {
        return lead + (label ? label[0] : "") + maskToken(span) + trail
      }
    }
    // 3. a tail mask shape behind a long key run
    {
      let i = core.length
      while (i > 0 && /[A-Za-z0-9]/.test(core[i - 1])) i -= 1
      const suffix = core.length - i
      if (suffix >= 1 && suffix <= 4) {
        let j = i
        while (j > 0 && (core[j - 1] === "…" || core[j - 1] === ".")) j -= 1
        const dots = i - j
        if (dots > 0 && (core[j] === "…" ? dots === 1 : dots >= 3)) {
          let k = j
          while (k > 0 && KEYCH.test(core[k - 1])) k -= 1
          const front = core.slice(0, j - Math.min(j - k, 4))
          if (j > k && (front.match(RUN) ?? []).some((r) => r.length >= 12) && restKey(front, letters)) {
            return lead + maskToken(joined) + trail
          }
        }
      }
    }
    // 4. a key the display shortened in the middle: the marks taken out leave a
    // value that reads as a key and keeps the digit or base64 symbol a key is
    // read by. (The older arm masked on the key readings alone and took prose
    // that joins into a long mixed-case word with it — "HelloWorld…Goodbye",
    // "ReleaseNotes…ChangeLog" grew a mask and a call to arms; those words keep
    // no digit, and a shortened key nearly always keeps one.)
    {
      const label = /^[A-Za-z_][A-Za-z0-9_]*["']?[=:[]["']?/.exec(joined)
      const span = label ? joined.slice(label[0].length) : joined
      // a caption pair either side of the mark ("Version2026…ReleaseNotes",
      // "Invoice2026…Receipt2027") joins into a long mixed word with a digit
      // and read as a key: both ends are whole capitalised words, and a cut
      // key's ends are not (a key's pieces are its own id's groups)
      const leftEdge = /^[A-Za-z0-9]+/.exec(span)?.[0] ?? ""
      const rightEdge = /[A-Za-z0-9]+$/.exec(span)?.[0] ?? ""
      const captionPair = /^[A-Z][a-z]{2,}/.test(leftEdge) && /^[A-Z][a-z]{2,}/.test(rightEdge)
      // an all-capitals vendor span keeps no digit ("AKIAIOSFODNN…EXAMPLE"):
      // the id is the digit-less half of the cut, and the arm's digit floor
      // left it whole — the vendor front is the evidence, as it is elsewhere
      const vendorSpan = VENDOR.test(span) && !/[a-z]/.test(span)
      const vendKey = vendLead(span)
      // a key cut short of the digit floor: its own letters alternate case the
      // way a generated id does ("wJalrXUt…EKEY" is the first eight and the
      // last four of an AWS secret), while a word joined across the mark is
      // made of whole words and spends its letters on vowels ("HelloWorld…",
      // "parseJWTToken…"). The flips are asked of the part in front of the
      // mark alone: the tail may be any of the key's own groups
      const markIdx = core.includes("…") ? core.indexOf("…") : core.indexOf("...")
      const beforeMark = core.slice(0, markIdx).replace(/^[A-Za-z_][A-Za-z0-9_]*["']?[=:[]["']?/, "")
      const flipCut =
        !/\d/.test(span) &&
        beforeMark.length >= 6 &&
        (beforeMark.match(/[a-z][A-Z]/g) ?? []).length >= 2 &&
        (beforeMark.match(VOWELS) ?? []).length / beforeMark.length < 0.3
      if (
        !captionPair &&
        span.length >= 12 &&
        (/\d/.test(span) || vendorSpan || vendKey || flipCut) &&
        !span.includes("…") &&
        span.indexOf("...") < 0 &&
        (vendKey || flipCut || isKeyWord(span, letters) || UUID.test(span) || (span.match(RUN) ?? []).some((r) => keyRun(r, letters)))
      ) {
        return lead + (label ? label[0] : "") + maskToken(span) + trail
      }
    }
  }

  // the word's marks taken out read as a key: a value the display shortened
  // twice, or cut where it had room ("123e…4567-…→-a4…56-426614174000",
  // "AKIAIOSFO…D…NN7EXAMPLE" — a mark with one character beside it is a
  // filler). Masked whole, marks and all; prose joined that way keeps no
  // digit and is left ("and so on...").
  if (cutTwice !== null) {
    const joined = cutTwice.replace(/…/g, "").replace(/\.{3,}/g, "")
    const label = /^[A-Za-z_][A-Za-z0-9_]*["']?[=:[]["']?/.exec(joined)
    const span = (label ? joined.slice(label[0].length) : joined).replace(/[^A-Za-z0-9]+$/, "")
    if (
      span.length >= 12 &&
      /\d/.test(span) &&
      (isKeyWord(span, letters) || UUID.test(span) || (span.match(RUN) ?? []).some((r) => keyRun(r, letters)))
    ) {
      return lead + maskToken(cutTwice) + trail
    }
  }
  return null
}

const maskKeys = (s, letters = true) => {
  return s.replace(/[^\s]+/g, (word) => {
    // The word in the other spellings a key is printed in — full-width
    // characters, mostly. Nothing below can read it: there is no ASCII body
    // and no ASCII path prefix, so every pass saw ordinary text. Measured, a
    // host error carrying "no key ｍｓ－… for provider" printed the whole
    // token, and NFKC put it back together. The folded copy is what the shape
    // tests judge, and the word as written is what is masked.
    // a word carrying one of this tool's own masks is not a word to judge
    // again: its ellipsis stands where key material was, and every reading
    // below — the fold that spells the ellipsis as three dots, the vendor span,
    // the stripped body — rebuilds a "key" out of the mask and the text round
    // it ("not foundNickName=[sk-a…g4/M]not found" printed
    // "not foun…]not found" on the second pass, the name in front of the "["
    // going with it; 296 of 20,000 generated values did the same). The mask's
    // own spelling is four characters, the ellipsis, one to four more, with the
    // frame's punctuation outside it; a larger word holding one is left as
    // written. (The ellipsis alone gates it: a word without one walks to the
    // stripped form by the same two linear moves below, and an
    // anchored-then-global strip twice over on a title of 200,000 punctuation
    // characters was 39 s.)
    const maskOwn = word.includes("…") ? word.replace(/^[^A-Za-z0-9]+/, "").replace(/[^A-Za-z0-9]+$/, "") : word
    if (/^[A-Za-z0-9]{4}…[A-Za-z0-9]{1,4}$/.test(maskOwn)) return word
    // A mask this tool wrote is one to four key characters, the ellipsis, one
    // to four more. Anything else carrying an ellipsis is the text's own — a
    // truncation marker, a sentence's "…" — and the word must still be read:
    // "x…<key>" and "余额查询失败：x…<key>" went out whole, with the key
    // after the ellipsis printed on the card, in the name and in the log.
    // (the piece a mask leaves is under five characters on both sides, and
    // the frame's punctuation around it is not key material)
    // ...unless the word carries a key beside the mask: "abcd…efg=ghp_16C7…"
    // has a mask's shape on the left and a whole key on the right, and
    // skipping the word printed the key. Only a word with nothing else in it
    // that reads as key material is left as written.
    // A word carrying a mask and nothing else that reads as key material is
    // left as written; one carrying a key beside the mask is read in parts:
    // the mask stays, and each piece around it is judged on its own ("abcd…
    // efg=<key>" kept the key, because the whole word with the ellipsis in it
    // is no word isKeyWord can name).
    // (each side is judged and read on its own: a key in FRONT of the mask
    // ("ghp_…!abcd…efg") was left whole when only the tail was recursed into,
    // and the head was never asked about at all.)
    // A display's cut mark ("…" or "...") inside a word is read about once,
    // here, before the mask walk: a cut of key material is not this tool's
    // mask (ours keeps one to four characters either side and joins under the
    // floors below), and the walk hands a word back as written when neither
    // side of a mask shape reads as a key alone — which is the case for a cut,
    // whose key only exists joined. Three shapes are read, each judged by the
    // KEY MATERIAL on its own span, so frames and labels stay readable:
    //   * a hex span joined across the mark (24+ hex characters with both a
    //     hex letter and a digit — a UUID or digest with a piece dropped); a
    //     label in front ("key=") is kept and the span behind it masked;
    //   * a word whose END is the mark, the part in front reading as key
    //     ("ghp_AbCd12…", "123e4567-e89b-12d3-a…");
    //   * a mask shape at the end with a long key run glued in front
    //     ("Zw9pQr4Lm7St2Hn6Bv8C…3Fg5" — the walk would mask the head, keep
    //     the cut, and glue eight characters of the key together).
    // Everything is a single linear scan per word: a 64 KB run of dots stays
    // milliseconds, where a regex anchored on the mark backtracked quadratically.
    // a mask-shaped left piece with a value behind it ("abcd…efg=<key>") is
    // two values: the mask walk splits them and keeps the left as written.
    // Joining them into one span made the right one's own mask disappear.
    // A key a display cut with slashes is one value once the slashes are
    // out ("9f8e/7d6c5b4a3928b1a0", "x=1/23e4567-e89b-…"): the run walk
    // below reads the longer piece only and the shorter piece printed beside
    // the mask, eight of the key's characters in the open. The frame stays
    // outside; only a body that reads as a key whole (a UUID, a hex digest
    // with a digit and a hex letter, or a key the word pass knows) is masked,
    // and paths and URLs are left as written.
    if (!word.includes("…") && !word.includes("<") && !word.includes(">") && word.includes("/")) {
      const lead = /^[^A-Za-z0-9]*/.exec(word)[0]
      // a frame's name and its punctuation stay outside ("x=1/23e4567-…"):
      // the value begins after the last frame mark, as the other readings
      // begin theirs
      let at = lead.length
      for (const c of "=:([{,\"'`") { const q = word.lastIndexOf(c) + 1; if (q > at) at = q }
      const core = word.slice(at).replace(/[^A-Za-z0-9+/=_.-]+$/, "")
      if (core.includes("/") && !/^[\\/]/.test(core) && !core.includes("://") && !PATHY.test(core)) {
        const flat = core.replace(/[^A-Za-z0-9]/g, "")
        const joined = core.replace(/\//g, "")
        const hexDigest = flat.length >= 16 && /^[0-9a-f]+$/i.test(flat) && /[a-f]/i.test(flat) && /\d/.test(flat)
        const fronted = (VENDOR.test(joined) || /^ms-/i.test(joined)) && joined.length > 12 && keyBody.test(joined)
        // two values either side of one slash, both key material on their own
        // ("Zx9Q/w8Er7Ty6…", what a wrap leaves): the word pass below reads
        // the longer segment alone and the shorter printed beside the mask
        // eight characters of the key in the open. Two segments only: a path's
        // words ("path/SomeFolderName2024/report") are not key material one by
        // one, and the name guard in isKeyWord keeps the capitalised ones out
        const segs = core.split("/")
        const segKey = (seg) => seg.length >= 2 && /^[A-Za-z0-9+/=_.-]+$/.test(seg) && (VENDOR.test(seg) || keyBody.test(seg) || isKeyWord(seg, letters) || (seg.match(RUN) ?? []).some((r) => keyRun(r, letters)) || (/^[A-Za-z0-9]{4,12}$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg) && !/^[A-Z][a-z]{2,}/.test(seg)))
        const twoSides = segs.length === 2 && segs.every(segKey) && flat.length >= 16
        if (UUID.test(joined) || hexDigest || fronted || twoSides) {
          return word.slice(0, at) + maskToken(core) + word.slice(at + core.length)
        }
      }
    }
    const splitShape = /^[A-Za-z0-9]{4}…[A-Za-z0-9]{1,4}(?![A-Za-z0-9])/.test(word)
    const cut = splitShape ? null : cutOfWord(word, letters)
    if (cut) return cut
    // a cut of a key whose own mask leads it ("ms-A…IjKl…9012MnOp"): the
    // split below masks the head's cut and recurses into the tail, which
    // reads on its own — and the split already shows more of the key. The
    // value is read whole instead; the head has to be a piece of key material
    // (a front, or two of a case mix or with a digit), not the first group of
    // a UUID ("123e…4567-…" is the display's own cut, cutOfWord's above)
    if (splitShape) {
      const frames = /^[^A-Za-z0-9]*/.exec(word)[0]
      const core0 = word.slice(frames.length).replace(/[^A-Za-z0-9_+/=\u2212]+$/, "")
      const led = /^[A-Za-z0-9]{4}…/.exec(word)
      const face = led ? led[0].slice(0, -1) : ""
      const frontFace = VENDOR.test(face) || /^ms-/i.test(face) || /[0-9]/.test(face) && /[a-z]/.test(face) && /[A-Z]/.test(face)
      // ...and a UUID's own first group is key material by this test, so a
      // head that is exactly a group of eight hex characters followed by the
      // rest of a value reading as a UUID is the display's cut, not a mask
      const joined = core0.replace(/…/g, "")
      const label = /^[A-Za-z_][A-Za-z0-9_]*["']?[=:[]["']?/.exec(joined)
      const span = label ? joined.slice(label[0].length) : joined
      const uuidFace =
        /^[0-9a-f]{1,8}$/i.test(face) &&
        (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(joined) ||
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(span))
      if ((frontFace || uuidFace) && span.length >= 12 && /\d/.test(span) && (isKeyWord(span, letters) || UUID.test(span) || (span.match(RUN) ?? []).some((r) => keyRun(r, letters)))) {
        return frames + maskToken(core0) + word.slice(frames.length + core0.length)
      }
    }

    // The split is a loop, not a recursion: a word carrying a chain of mask
    // shapes ("a…bms-a…bms-…") put one stack frame per link, and a hostile
    // message of two thousand links threw RangeError out of every hook's own
    // catch — checkin and usage rejected instead of answering. Each head here
    // holds no mask by construction, so the body call never re-enters this
    // branch, and the walk is one pass over the word.
    if (WORD_MASK.test(word)) {
      let rest = word
      let out = ""
      let pending = false
      for (;;) {
        const hit = WORD_MASK.exec(rest)
        if (!hit) return out + (pending ? maskKeys(rest, letters) : rest)
        const head = rest.slice(0, hit.index)
        const tail = rest.slice(hit.index + hit[0].length)
        const ahead = restKey(head, letters)
        const abaft = restKey(tail, letters)
        if (!ahead && !abaft) return out + rest
        out += (ahead ? maskKeys(head, letters) : head) + hit[0]
        rest = tail
        pending = abaft
      }
    }
    const folded = word.normalize("NFKC").replace(/\uFF0D/g, "-")
    // (the word as written is what is masked, and the folded copy is what is
    // judged \u2014 but only the key's own span of it: a word's prose is the
    // word's, and masking the whole took four ideographs of it with the key
    // ("\u4F59\u989D\u67E5\u8BE2\u5931\u8D25\uFF1A\uFF4D\uFF53\uFF0D\u2026" came out "\u4F59\u989D\u67E5\u8BE2\u20263456"). A fold that keeps
    // the word's length maps back character for character; one that does not
    // (a ligature, a squared character) has no span to name, and the word is
    // masked whole as before)
    if (folded !== word) {
      const bodyOf = (w) => {
        let x = 0
        while (x < w.length && !IDCH.has(w[x])) x += 1
        let y = w.length
        while (y > x && !IDCH.has(w[y - 1])) y -= 1
        return [x, y]
      }
      const readsAsKey = (w) => isKeyWord(w, letters) || (w.match(RUN) ?? []).some((r) => keyRun(r, letters)) || UUID.test(w)
      if (folded.length === word.length) {
        const [fa, fb] = bodyOf(folded)
        if (fb > fa && readsAsKey(folded.slice(fa, fb))) {
          return word.slice(0, fa) + maskToken(word.slice(fa, fb)) + word.slice(fb)
        }
      } else if (readsAsKey(folded)) {
        return maskToken(word)
      }
    }
    // an entity is the frame's whole ("&#34;" is a quote, not "&" "3" "4" ";"),
    // and its digits are IDCH: a walk that stepped in one character at a time
    // left the body reading "34;wJalr…" and the word's own key was never
    // judged ("&#34;wJalrXUtnFEMI/K7MDENG/bPxRfiC/EXAMPLEKEY&#34;" printed whole
    // on every card door)
    const ENT_AT = /^(?:&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});|%2[27])/i
    const ENT_END = /(?:&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});|%2[27])$/i
    // a closing tag round a value is markup, not the key's tail ("<code>…</code>"
    // — the walk below stopped at the tag's last letter, which is in the key
    // alphabet, and judged a body with "</code>" in it; measured, a grouped key
    // stayed whole inside a code tag while the bare one was masked)
    const TAG_END = /<\/[A-Za-z][A-Za-z0-9]*>[^A-Za-z0-9]*$/
    // an opening tag in front of the value is markup too: the walk below
    // stops at the tag's last letter (which is in the key alphabet), and the
    // body it judged carried "code>" in it — measured, a slash-grouped key
    // inside a code tag stayed whole while the bare one was masked. It is a
    // tag only when the word carries a closing tag too: "<AbCd1234EfGh…>" is
    // a key in angle brackets, and its whole text matches a tag's own
    // spelling — read as a tag it left no body at all.
    let a = 0
    if (word.includes("</")) {
      // the opening tags run together ("<tr><td>…"): every one of them is
      // markup, and stopping after the first left "td>" in the judged body —
      // a row of hex cells was not read as cells and printed beside the mask
      const open = word.match(/^(?:<[A-Za-z][A-Za-z0-9]*>)+/)
      if (open) a = open[0].length
    }
    for (;;) {
      const e = word.slice(a).match(ENT_AT)
      if (e) {
        a += e[0].length
        continue
      }
      // a spaced equals ("TOKEN =wJal…") is a frame mark, not part of the
      // key alphabet the body may start with
      if (a === 0 && word[a] === "=") {
        a += 1
        continue
      }
      if (a >= word.length || IDCH.has(word[a])) break
      a += 1
    }
    let b = word.length
    for (;;) {
      const e = word.slice(0, b).match(ENT_END) ?? word.slice(0, b).match(TAG_END)
      if (e) {
        b -= e[0].length
        continue
      }
      if (b <= a || IDCH.has(word[b - 1])) break
      b -= 1
    }
    const lead = word.slice(0, a)
    const tail = word.slice(b)
    const body = word.slice(a, b)
    if (!body) return word
    // the decision runs on the whole word, not the stripped body: a UNC path
    // begins with two backslashes, and \ is not in the identity set — stripped
    // as "lead", the rest looked like a relative path with two long camelCase
    // folders and was masked whole (the same test on the word sees PATHY)
    // a word with a frame round it ("NickName=[ghp_…") is judged by what the
    // frame encloses too: the key may start after a bracket or a "="
    const start = body.search(/[A-Za-z0-9]/)
    // (a leading slash is a path's frame, not a key's)
    // a frame is punctuation or path-like ("NickName=[…", "余额查询失败：…"); a
    // run of capitals and digits before the key is the key's own front
    // ("SK-ANT-API03-EYAI1PKJRF_KBWT" behind a colon), and is judged whole
    const encl = start > 0 && body.length <= 512 && !/[\\/]/.test(body.slice(0, start)) && !/[A-Za-z0-9]{2,}/.test(body.slice(0, start)) ? body.slice(start) : ""
    // a vendor's front inside a larger word ("key=sk-ant-…", "no key \"xoxb-…\"")
    // is masked from the front to its end, and the frame and the words in front
    // of it stay as printed
    // (the span is the key's own: the mask keeps four characters at each end,
    // and a word that is the whole key spends them on the key, not on the
    // frame around it)
    // Only a key that *starts* inside a larger word is the span's: with the
    // front at the word's own first character, the walk below already reads
    // the whole word, and it reads what the span stops at — a key cut by a
    // comma, a semicolon, a bar or a full-width stop is one key there
    // ("ghp_vxaCT1MRVfTp,xiVroh…" came out "ghp_…VfTp,xiVroh…": six
    // characters behind the mask's head stayed, and a zero-width space did the
    // same).
    // NAME=value, and NAME=[value]: the name in front is the user's, the value
    // behind it is the secret. The whole word is not a key by shape — a body
    // behind "=" is not "letters and digits alone", which is what the
    // randomish arm asks — so "key=<body>", "k:<body>" and "NickName=[<body>]"
    // went out whole on the card while the CLI masked them. The name has to
    // read as a name (two or more letters, no vendor front, not itself a key)
    // so "retry=true" and "code=ENOENT" are left alone.
    // the "=" first: "id=<body>:x" is a variable and its value, and the colon
    // inside the value is the value's — taking the right-most of the two made
    // the name "id=<body>" and skipped the reading altogether
    const eqMarks = Math.max(word.indexOf("="), word.indexOf(":"))
    // a "=" whose left reads as a name wins over a later mark that sits inside
    // the value ("key=9f8e:7d6c:…": the digest's own colons are the cut's
    // marks, and the right-most of them made the name "key=9f8e:…")
    const leftEq = word.indexOf("=")
    const eqAt = leftEq > 0 && leftEq !== eqMarks && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word.slice(0, leftEq)) ? leftEq : eqMarks
    if (eqAt > 0) {
      // a flag's own dashes ("--token=…", "--bad=SK-ANT-…") are the frame, not the
      // name; the name is what follows them
      // a JSON object's braces and quotes round the name are the frame's too
      // ("{\"api_key\":\"<value>\"}"): the name read as "{\"api_key\"" and
      // was no name, so the value went out whole on the card while the same
      // value behind a bare "api_key=" was masked
      const left = word.slice(0, eqAt).replace(/^-+/, "").replace(/^[\[{,"'`]+/, "").replace(/["'`\]]+$/, "")
      // the name behind a flag's dashes is spelled with dashes too ("--api-key=…"), and so
      // is the name of a header's field ("x-api-key=…"). Asked of the underscore-only shape
      // neither was a name, so the value behind it went out whole on the card while the
      // terminal masked it. A dashed identifier is a name like any other here: the value is
      // still asked the same key questions, so "content-type=text/plain" keeps its reading,
      // and where the whole-word path used to eat the name with the value
      // ("well-known=AbCd1234EfGh5678" -> "well…5678") the name now stays outside the mask.
      // A name that opens on an underscore keeps that opening character: widening the shape
      // to a dashed one and losing the "_" read "_private_key=Ab1C…" as one key
      // ("_pri…Ij5K", found in review), which is the over-mask this branch exists to avoid.
      // a doubled "=" ("key==<body>") is the frame's too
      // a quote written as an entity is the frame's, not the value's
      // ("token=&#34;<key>&#34;" read no value at all and the whole word went
      // as a body, the frame name inside the mask)
      const raw = word.slice(eqAt + 1).replace(/^=+/, "").replace(/^(?:&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});|%2[27])/i, "")
      const bracketed = /^[\[(\{"'`]/.test(raw)
      // the value is its leading key-alphabet run: a quote or a bracket round
      // it is the frame's, and a full stop, a comma or a second separator after
      // it is the text's — "key=\"<body>\"" and "key=<body>." went out whole
      // because isKeyWord saw the punctuation
      const value = raw.replace(/^[\[(\{"'`]+/, "").match(/^[A-Za-z0-9_+\/=.-]*/)[0].replace(/[^A-Za-z0-9]+$/, "")
      // a digest cut by the display's colons behind a name ("key=9f8e:7d6c:…"):
      // the value's alphabet stops at the colon, and the reading saw four
      // characters; the groups joined have to read as the word pass's key
      const colonCut = !isKeyWord(value, letters) && /^[0-9a-f]{2,12}(?:[:：()\[\]{}][0-9a-f]{2,12}){4,}/i.exec(raw.replace(/^[\[(\{"'`]+/, ""))?.[0]
      const val = colonCut && isKeyWord(colonCut.replace(/[:：()\[\]{}]/g, ""), letters) ? colonCut : value
      // a value of capitalised words behind a field that names no credential
      // is a method or a class name ("method=calculateMonthlyInvoiceTotal"),
      // and the run reading below would mask it whole
      if (!CRED_NAME.test(left) && wordyCamel(value)) return word
      if (
        /^[A-Za-z_][A-Za-z0-9_-]*$/.test(left) &&
        // a name inside a frame is a field's name: the quote or bracket is the
        // only frame there is, and a one-letter JSON key ("{\"k\":\"<key>\"}")
        // is a name all the same — the value behind it still has to read as a
        // key, and "x=1" is left alone either way
        (bracketed ? /[A-Za-z]/.test(left) : (left.match(/[A-Za-z]/g) ?? []).length >= 2) &&
        !VENDOR.test(left) &&
        // the left is a name only when it reads like one: a bare "X=…" needs a
        // word in front of it (no numeral, one case), because "hereAKIAomcD=…"
        // and "t2s58z04c3fs2lrv4mvyp2=…" are key material on both sides of the
        // "=" and the whole word is the key. A bracket round the value frames
        // it on its own, so a name of any case ("NickName=[…]") is fine there.
        // (a word with a short numeral suffix is still a name — "sha256=",
        // "md5=", "sha1=": the digest behind one printed whole on the card
        // while the CLI masked it. The interleaved digits of a key's own half
        // do not spell that shape.)
        (bracketed || ((!/[0-9]/.test(left) || /^[A-Za-z]{2,}[0-9]{1,4}$/.test(left)) && (left === left.toLowerCase() || left === left.toUpperCase()))) &&
        // the left has to be a name, not the key's own first half: a generated
        // body is letters and digits too ("JvC5uUAckfdFhOTTrwaU8Xt4YuxE084=…",
        // "W43RWJGVCGE4MZ4HO8=…"), and masking only the value left the front of
        // the key as written. The run reading is asked with the case-mix arm off,
        // as the CLI asks it.
        !keyRun(left) &&
        !isKeyWord(left, false) &&
        !val.includes("…") &&
        isKeyWord(val, letters, "frame")
      ) {
        const at = word.indexOf(val, eqAt + 1)
        return word.slice(0, at) + maskToken(val) + word.slice(at + val.length)
      }
    }
    const vspan = vendorSpanOf(word)
    if (vspan && vspan.at > 0) return word.slice(0, vspan.at) + maskToken(vspan.text) + word.slice(vspan.at + vspan.text.length)
    // a body still carrying a closing tag after its outer tags came off is a
    // row of cells, not a key: "<td>ModelScope-V2</td><td>Online</td>" read
    // its two cells as one key and masked the row ("<td>Mode…line</td>").
    // What is masked there is each key-shaped run on its own, so a key inside
    // a cell ("<td>ghp_…</td>") is still masked. (A lone "<" is a value's
    // frame, not markup — "<AbCd…>" is a key in angle brackets.)
    // A cell row is prose when its cells are captions ("ModelScope-V2 |
    // Online"), but every cell key material on its own means the row is a
    // key the display cut into columns. Leaving it whole printed a 20-character
    // AWS id across three <td> cells; the marked row's own test only covered
    // caption rows, so this shape fell between the two readings.
    const cells = body.split(/<\/[^>]+>\s*<[^>]+>/).filter(Boolean)
    // the row's own opening tags ride the first cell and its closing tag's
    // remains the last ("<tr><td>9f8e7d6c</td><td>5b4a3928</td><td>…</td></tr>"):
    // judge each cell by what is between its tags
    const cellBare = cells.map((c) => c.replace(/^(?:<[^>]*>)+/, "").split("<")[0])
    const keyCells =
      cells.length >= 2 &&
      cellBare.every(
        (c) =>
          /^[A-Za-z0-9+/=_.-]+$/.test(c) &&
          // a cell of any case with a digit (a random key's group) or an
          // all-capitals run of 8+ (a vendor id's group) is key material; a
          // caption cell ("ModelScope-V2" holds "V2", "Online" holds none) is
          // a word, and an all-words row stays prose
          // (a capitalised word keeps its numeral's version aside: "Qwen3" is
          // a model's name, not a random group, and a row of such names is the
          // listing the row guard exists for)
          (VENDOR.test(c) || keyBody.test(c) || /^[A-Z0-9]{8,}$/.test(c) || (/[0-9]/.test(c) && !/^[A-Z][a-z]{2,}/.test(c))),
      )
    const markupIn = body.includes("</") && !keyCells
    // a quoted list whose every item is a written name is a list, not a key
    // cut by punctuation ('["status200","retryFalse","codeENOENT"]' went out
    // as '["stat…OENT"]') — round-31 audit, group 3
    if (namedList(word)) return word
    // the frame's quotes stand outside the tree's first name, so a word that carries
    // both the field's name and the quoted path is a folder, not one long key. Asked
    // of the self-named form only: a value that arrives as its own word is left to the reading
    // below, which is the one that knows the name in front of it.
    if (framedMember(word)) return word
    const masked =
      !markupIn &&
      ((PATHY.test(word) ? false : MAYKEY(body) && body.length >= 12 && isKeyWord(body, letters, lead !== "" ? "frame" : "word")) || isKeyWord(word, letters) || (encl !== "" && isKeyWord(encl, letters)) || keyCells)
        ? maskToken(body)
        : body.replace(RUN, (r) => (keyRun(r, letters) ? maskToken(r) : r)).replace(UUID_ANY, (m) => maskToken(m))
    return lead + masked + tail
  })
}

// cardText is what a host error becomes before it reaches the account card or
// the terminal. The host's message is not our text: magpie's own CLI scrubs
// tokens out of "no key ms-… for provider" for the same reason, and a message
// can carry a newline, an escape sequence or a bidi override. Sanitized and
// masked first, truncated second — the other order cuts a token in half, and
// half a token is not a token to split() on, so the front of it survives into
// the log. The nickname write-back's log learned that the hard way.
//
// It is also the door every server string in a message goes through: the
// check-in puts the login answer's message and the ledger's titles straight
// into its line, and a server (or a proxy in front of it) that echoes the
// session back must not put it on the card whole.
//
// Three passes, in this order. The key itself, whatever its shape or length:
// a split on the exact string masks it whole. Then a piece of it (maskEchoes)
// for the echo that is no longer equal to it — cut short, or framed. Then,
// when there is no key in hand, whatever is merely token-shaped: that pass is
// all hostText has, and all a message from magpie carries. Fourth, whatever
// looks like a key of ANOTHER vendor (keyShaped) — the server's own words are
// not vetted by the shape of ours.


// These structures must be read before any per-word mask makes their seams opaque.
const ANSI_ESCAPE = String.raw`\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u009c\u001b]*(?:\u0007|\u009c|\u001b\\))`
// taken out only between two key characters: a coloured path's own word break
// and a trailing sequence after "ENOENT" are the text's, and joining what they
// separate read "…1234 ENOENT" as one key
const ANSI_IN_KEY = new RegExp(String.raw`(?<=[A-Za-z0-9+/=_.-])(?:${ANSI_ESCAPE})+(?=[A-Za-z0-9+/=_.-])`, "gu")
// an OSC that is never closed is a cut too, when key material sits right in
// front of it: the rest of the line is the sequence's payload, and a payload
// carrying a key's body did reach the card whole (measured: "ghp_AbCd1234"
// ESC "]2;" "EfGh…3456", eight contiguous characters). The guard asks for key
// material in front — eight characters with a digit or both cases — so an
// ordinary coloured log line ("status" ESC "]2;loading") keeps its payload.
const ANSI_OPEN_KEY = /([A-Za-z0-9+/=_.-]{8,})\u001b\](?:[^\u0007\u009c\u001b\n\r;]*;)?([^\u0007\u009c\u001b\n\r]*)/gu
// one side of a cut by an unterminated sequence: key characters, and a digit
// or both cases in them
const keyishSide = (x) => x.length >= 8 && /^[A-Za-z0-9+/=_.-]+$/.test(x) && (/[0-9]/.test(x) || (/[a-z]/.test(x) && /[A-Z]/.test(x)))
// the block is delimited by its BEGIN and END lines, and its interior may
// carry the standard header fields ("Proc-Type:", "DEK-Info:"), a comment
// line, or a blank line — a body read as base64 and whitespace alone made a
// block with any of them invisible, and every row was masked on its own
const PRIVATE_BLOCK = /-----BEGIN ((?:[A-Z]+ )*PRIVATE KEY)-----([\s\S]{0,65536}?)-----END \1-----/g
// a dot inside a credential value is a cut's spelling as well as the value's
// own, and one space either side of it was enough to put the two halves into
// two masks ("eyJ…" ". " "eyJ…" kept eight characters on all four card
// outputs). The match keeps the written separators for the rebuild below.
const DOTTED = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]+[ \t]{0,2}\.)[A-Za-z0-9_-]+(?:[ \t]{0,2}\.[ \t]{0,2}[A-Za-z0-9_-]+)+/g
const ESC = "\u001b"
const PRIVATE_LEAD = /-----BEGIN [A-Z ]*PRIVATE KEY-----/
const maskStructured = (s) => {
  // each shape is asked only when the text carries a sign of it: a page with
  // no escape character, no dot and no BEGIN line has nothing these readings
  // can take, and scanning it over spent the hook's budget (measured: a 32 KiB
  // punctuation page went past its own linear-time ceiling)
  if (!s.includes(".") && !s.includes(ESC) && !PRIVATE_LEAD.test(s)) return s
  let x = s.replace(ANSI_IN_KEY, "")
  if (x.includes(ESC + "]")) {
    x = x.replace(ANSI_OPEN_KEY, (m, run, payload) => {
      // a cut is the key's only when the two sides of it both read as key
      // material: "token=ghp_AbCd1234" before the sequence and "EfGh…" behind
      // it were one value, and dropping the payload alone left the head in the
      // clear. An identifier beside a title ("render1234" ESC "]0;title") has
      // a prose payload and is the text's, not the key's
      const cut = keyishSide(payload) && (keyishSide(run) || /^[A-Z0-9]{8,}$/.test(run))
      return cut ? maskToken(run) : m
    })
  }
  return x
    .replace(PRIVATE_BLOCK, (_, kind, body) => `-----BEGIN ${kind}-----${maskToken(body.replace(/\s/g, ""))}-----END ${kind}-----`)
    .replace(DOTTED, (word, offset, whole) => {
    // a dotted prefix that ends its line with key material continuing on the
    // next one is a key the display wrapped, not a whole value: masked here
    // the first line became a mask the line join could not see past, and the
    // tail line printed whole at some widths (a JWT at 130 and 139 columns,
    // measured 2026-12-07). Left as written, the run reading joins the pair.
    // The continuation has to carry a digit or a capital, as every key
    // fragment does: a plain word on the next line ("unauthorized") was
    // joined into the mask's own last four by the run reading, found by the
    // round-2 review. Trailing punctuation and an indent are the line's own.
    const cont = /^(?:[ \t]{0,8}[,.;:!?"'’”)\]}]{0,3}[ \t]{0,8})?\r?\n[ \t]{0,8}([A-Za-z0-9+/=_.-]{4,})/.exec(whole.slice(offset + word.length))
    if (cont && /[0-9]/.test(word) && /[0-9A-Z]/.test(cont[1]) && isKeyWord(word + cont[1])) return word
    // the bodies sit at the even indexes, the written separators between them
    // at the odd ones, so a rebuild keeps the text's own spelling around a
    // value the reading does not take
    const parts = word.split(/([ \t]{0,2}\.[ \t]{0,2})/)
    const out = []
    let i = 0
    while (i < parts.length) {
      if (
        i % 2 === 0 &&
        /^eyJ[A-Za-z0-9_-]{8,}$/.test(parts[i]) &&
        /^eyJ[A-Za-z0-9_-]{8,}$/.test(parts[i + 2] ?? "") &&
        (parts[i + 4]?.length ?? 0) >= 8
      ) {
        // a fourth (or fifth) segment written on the same value is masked with
        // it: a corrupted four-part JWT left its last segment's four
        // characters beside the mask's own tail ("3456demo")
        let j = i + 4
        while (parts[j + 2] !== undefined && /^[A-Za-z0-9_-]{4,}$/.test(parts[j + 2])) j += 2
        const bodies = []
        for (let k = i; k <= j; k += 2) bodies.push(parts[k])
        out.push(maskToken(bodies.join(".")))
        i = j + 1
      } else {
        out.push(parts[i])
        i += 1
      }
    }
    return out.join("")
  })
}

// tokenShaped is a ModelScope key seen in someone else's text. Every key
// ModelScope issues starts with "ms-", and tokenOf only lets visible ASCII
// out (SENDABLE), so the run it matches is the same character set — a key
// with an underscore in it goes out, and a pattern that stopped at
// [A-Za-z0-9-] would leave that one on the card whole. It is the shape, not
// the key, that is known here; the length floor keeps a short "ms-" word
// ("ms-dos") out of it. An invisible character between two of its characters
// does not end the run, for the reason maskEchoes steps over one.
//
// A key pasted with one space inside it ("ms-aaaa1111 bbbb-2222-…") is the
// same key, and each half is under every word floor on its own: that is the
// second arm, six characters, one space, five more. "ms-dos and ms-word" has
// no such shape (six and five characters either side of its real spaces).
// The body has to read as key material, not merely be eleven characters:
// an ordinary word after the front ("The ms-interviewing feature is
// unavailable" on the card, a nickname of the same) was masked whole and the
// nickname refused its write-back. A ModelScope key is hex or base64 with a
// digit in it, nearly always in hyphen-separated groups (aaaa1111-bbbb-2222-
// cccc-…); a word carries no digit and a version carries its digits as one
// dotted group ("ms-office 2016", "ms-cli 2026.11.9"). Either spelling does:
// 11+ that are all hex, or 11+ that carry a digit, and the body's last
// character joined to a letter or digit is a cut, not the end of a key
// ("ms-abc12345678abc" is one body, not "…5678" and "abc").
//
// A key cut by a space or a line break is still one key, and the two arms
// above each stopped at the first piece: "ms-vqmjh-75qa-651i -9x8x-2p4r-8t2n-
// qw7z" was masked to "ms-v…651i" with the rest of the key printed after it,
// and a key wrapped at a line break ("ms-vqmjh-75qa\n-651i-…") was not seen at
// all. The third arm reads on past a cut — a run of whitespace (a line break
// included) or a middot, then a piece that carries a digit — because the pieces
// of a cut are short and a key's own carry digits. It stops at a word of the
// text's ("… for provider"), at a version's dotted group ("ms-cli 2026.11.9",
// "ms-office 2016"), and at anything else that is not a piece. What is masked
// is still the run maskShaped was handed: the arm widens the shape, and keyBody
// decides, so text that does not read as a key is returned as written.
const keyChar = String.raw`(?:${INV}*[\x21-\x7e])`
const tokenShaped = new RegExp(
  String.raw`m${INV}*s${INV}*-(?:${keyChar}{11,}|${keyChar}{0,}\s+(?=[\x21-\x7e]*\d)(?![\x21-\x7e]*\.)${keyChar}{5,})` +
    String.raw`(?:(?:\s*(?:[·•∙‧・⋅]\s*){1,2}|\s+)(?!(?:m${INV}*s${INV}*-))(?!([\x21-\x7e]*\.[\x21-\x7e]*\d))(?=[\x21-\x7e]{5,})(?=[\x21-\x7e]*\d)[\x21-\x7e]+)*`,
  "gu",
)
// A run of 11+ hex digits at the end of a stretch: the regex form with a
// lookahead backtracked over every shorter suffix of a long run ("f"*32768 +
// "g" took 12.7 s). One left-to-right pass over the stretches answers it.
const hasHexRun = (m) => {
  let run = 0
  for (let i = 0; i <= m.length; i += 1) {
    const c = m[i]
    // a hex digit in either case: an upper-cased copy of a key ("MS-ABCDEF")
    // is the same key, and its letters are no "word" for the lookahead below
    if (c >= "0" && c <= "9" || c >= "a" && c <= "f" || c >= "A" && c <= "F") {
      run += 1
      continue
    }
    if (run >= 11 && !(c >= "0" && c <= "9" || c >= "g" && c <= "z" || c >= "G" && c <= "Z")) return true
    run = 0
  }
  return false
}
// The second arm — "a run of 11+ printable characters starting at a non-word
// character, with a digit somewhere in it" — was a greedy `[\x21-\x7e]*\d`
// with a lookahead: at every start it ate to the end of the run and
// backtracked looking for a digit, so the whole test was quadratic in the run.
// Measured on a 32 KB "ms-"+"a!" page: 2.7 s. The same question asked once,
// left to right, finds the first qualifying stretch in a single pass.
const PRINTABLE = (c) => c >= "\x21" && c <= "\x7e"
const hasDigitInPrintableRun = (m) => {
  // The arm's three parts are at different positions: the start has to be a
  // non-word character, the 11+ printable characters run on from there, and
  // the digit may be anywhere in that stretch — including before the start,
  // which the greedy form could reach by backtracking. So each non-word
  // character is a candidate start, and the stretch from it is measured once
  // (the run ends are precomputed, so the whole test is linear).
  const endOfRun = new Int32Array(m.length + 1)
  let i = m.length
  endOfRun[m.length] = m.length
  while (i-- > 0) endOfRun[i] = PRINTABLE(m[i]) ? endOfRun[i + 1] : i
  // the digits before each position, so "a digit anywhere in the stretch" is
  // one lookup rather than a scan
  const digitsBefore = new Int32Array(m.length + 1)
  for (let k = 0; k < m.length; k += 1) digitsBefore[k + 1] = digitsBefore[k] + (m[k] >= "0" && m[k] <= "9" ? 1 : 0)
  for (let p = 0; p < m.length; p += 1) {
    if (/\w/.test(m[p])) continue
    const end = endOfRun[p]
    if (end - p >= 11 && digitsBefore[end] > digitsBefore[p]) return true
  }
  return false
}
const keyBody = { test: (m) => hasHexRun(m) || hasDigitInPrintableRun(m) }
// maskShaped is the replace both passes share: the shape finds a run that
// begins like a key; keyBody asks whether the run after the front reads as
// one. A run that does not is ordinary text and is handed back as written,
// untouched — the caller's own passes then judge it word by word.
// a value a display cut in its middle is read whole, not up to the cut: the
// shape finds "ms-AbCd…IjKl" up to the marks, and masking that alone leaves
// the tail ("…9012MnOp") as written — eight key characters beside a mask.
// The whole word is the cut's own reading (maskKeys' cutOfWord), so the shape
// stands down when a mark follows the run in the same word.
const cutBehind = (s, at) => {
  const end = s.indexOf("…", at)
  if (end < 0) return false
  // a mark further on in the same word (no blank between) is the cut's
  return !/[\s]/.test(s.slice(at, end))
}
const maskShaped = (m) => (keyBody.test(m) ? maskToken(m) : m)
// a tokenShaped match that a mark follows in the same word is a display's cut,
// not a whole value: masking up to the mark left the tail ("…9012MnOp") as
// written beside a mask. The word is maskKeys' to read whole (cutOfWord).
const maskShapeAt = (m, ...rest) => (cutBehind(rest[rest.length - 1], rest[rest.length - 2]) ? m : maskShaped(m))
// The vendor prefixes whose keys are not distinguishable from a name by its
// characters alone: the prefix is the evidence ("sk-" is Anthropic and OpenAI's,
// "sk_live_" Stripe's, "ghp_" GitHub's, "xoxb-" Slack's, "AKIA" AWS'). The body
// behind it is not asked — a name that starts with one of these is a key first.
// (a key can be echoed upper-cased — "SK-ANT-API03-…" — and that is the same
// key; the letters are compared without case)
const VENDOR = /^(?:sk-|sk_(?:live|test)_|gsk_|gh[pousr]_|xox[abposr]-|akia|asia|aida|aliyun|ssh-rsa|-----begin|sg\.|xapp-)/i
const keyAt = (word, letters) => (MAYKEY(word) && isKeyWord(word, letters)) || VENDOR.test(word) || /^ms-/i.test(word)
// maskSpaced is the other reading of a piece of text: a key cut by whitespace
// is read as one key. Measured without it: a 40-character ghp_ token cut into
// four went out whole, a foreign ms- key cut the same way, and each piece
// cleared the word floors on its own. The check gets both readings — maskKeys
// per word, and this per run — and text that reads as a key under either is
// masked.
//
// Three readings, the same shapes bin/sync.mjs's maskCut reads: a run of words
// on one line (the body of a key cut by spaces — the key-shaped word at an
// end of it is where the mask begins, its pieces short or a vendor front); a
// pair either side of a line break (the break a wrapped copy leaves), judged
// joined; a narrow run of words that are all short pieces (a key written one
// character per word). A word already carrying a mask is not judged again.
const MASKED = "…"
// a mask taken whole at a cut: the ellipsis and the key characters written
// after it, so a card never ends with an ellipsis and no right side
const maskEnd = (s, at) => {
  let end = at + MASKED.length
  while (end < s.length && end < at + MASKED.length + 4 && /[A-Za-z0-9]/.test(s[end])) end += 1
  return end
}

const cardText = (value, token, max = 200) => {
  // the punctuation-cut reading runs before the shape pass: tokenShaped stops
  // at a mark it does not read ("ms-alpha-0123-45、67-…") and writes a mask
  // over the first half, and a mask is opaque to every reading after it —
  // measured, the other half printed on the card while maskAll alone masked
  // the whole key
  // the cell reading runs before the shape pass too: tokenShaped takes the
  // first whole cell of a grid and writes a mask over it, and a mask is opaque
  // to the cell reading — "x=ms-aaaa1111bbbb    qrst …" left 24 characters of
  // the key beside its mask on the card
  let s = cardValue(value)
  if (typeof token === "string" && token) s = s.split(token).join(maskToken(token))
  // the shape pass runs last, after maskAll: a mask it writes first is opaque
  // to the readings that join a cut across blanks ("ms-AbCd…M / nOp3456" kept
  // the tail's eight characters on every door once the shape pass had masked
  // the first half). The punctuation and cell readings still run before it,
  // and maskAll carries them too
  s = maskAll(maskSep(maskCellCut(maskLabelValue(maskEchoes(s, token)), true), true), true).replace(tokenShaped, maskShapeAt)
  return text(doorCut(s), max)
}
// The account's own name is text the user picked, not a server's message: a
// long camelCase name ("MisonLiangWithALongName") is key-shaped to maskKeys and
// was shown as "Miso…Name" on the card. Names still go through the passes that
// matter — the key this process holds, the ms- shape, other vendors' key
// shapes, a bare digest — only the "16+ characters with a case mix" arm is off.
const nameText = (value, token, max = 200) => {
  let s = cardValue(value)
  if (typeof token === "string" && token) s = s.split(token).join(maskToken(token))
  // with no token in hand the mask's shape pass is the only guard there is,
  // so the case-mix arm has to stay on. The punctuation-cut reading runs
  // before the shape pass for the reason cardText's does: a mask the shape
  // pass writes first is opaque to the readings that follow it.
  // the shape pass runs last here for the same reason as cardText's: it
  // writes a mask that the readings joining a cut across blanks cannot see
  // through
  return text(doorCut(maskAll(maskSep(maskCellCut(maskLabelValue(maskEchoes(s, token)), !token), !token), !token).replace(tokenShaped, maskShapeAt)), max)
}

// hostText is cardText for the two exits where there is no token to split on:
// getAuth itself failed, so the plugin never got as far as reading the key.
// The host's message can still carry one — magpie's own wording for a missing
// key is "no key <key> for provider" — and these two lines would print it
// whole. With no key in hand the shape is all there is, which cardText does.
const hostText = (value) => nameText(value, "")

// unusableName is a nickname that must not be written back: empty, the token
// itself or a piece of it (the server would be handed it twice), a key the
// host's accountNames lookup would read as inherited rather than as a name, or
// a string the card would mask — because that string is a key, and writing it
// back puts the plaintext in plugin-auth.json's accountId, where the card's
// mask does not reach. Measured: a server that answered NickName with
// ghp_16C7e42F292c6912E7710c838347Ae178B4a had it stored verbatim, and a
// sk-ant body cut to 40 characters with it. The card judges word by word, so
// the test does too; but a camelCase name ("MisonLiangWithALongName") is
// key-shaped to the card as well, and it is not a key — a generated key nearly
// always carries a digit or a base64 symbol, and a name nearly never does, so
// nameIsKey asks for one of those beside the card's verdict.
// tightName is a name with the characters an echo may insert taken out. A
// server that echoed the token into a nickname can space it out just as a
// message can, and "ms-01234567 89abcdef…" is no longer a substring of the
// token — but the tight form is.
const tightName = (name) => name.replace(/[\s\p{Cc}\p{Cf}]+/gu, "")
// flatName keeps only the characters a token is made of. Any other character
// in a name — a space, a comma, a bracket — is something an echo inserted, and
// the token's own characters survive in order.
const flatName = (name) => name.replace(/[^A-Za-z0-9]/g, "")
// insideToken: the name is in the token, or its tight form is, or its flat
// form is a run of the token's flat form. Either way every character of it is
// already in plugin-auth.json, so writing it back leaks nothing new — which is
// what makes nameIsKey skip it. A token that holds the name is the proof; it
// does not matter how long the name is.
const insideToken = (name, token) => {
  if (typeof token !== "string" || token === "") return false
  if (token.includes(name) || token.includes(tightName(name))) return true
  const flat = flatName(name)
  const t = fold(token)
  if (flat.length >= 20 && t.includes(flat)) return true
  // the same answer for the case and compatibility folds: an upper-cased or
  // full-width name is the same characters the sign-in already holds
  const n = fold(name)
  return n.length >= 20 && t.includes(n)
}
// echoesToken: the name is the token being handed back — the token itself, or
// a piece long enough to be an echo. The threshold is the mask's own (MIN_ECHO,
// 10) rather than the 20 it used to be: a nickname of 10–19 characters is not
// a name a person picks, and the card's `user` line printed it whole while the
// mask said nothing about pieces that short. A name of a few characters that
// happens to sit inside a token ("ms", "ab") is still a name.
const echoesToken = (name, token) => {
  if (typeof token !== "string" || !token) return false
  if (name.includes(token)) return true
  const n = fold(name)
  const t = fold(token)
  if (!n || !t) return false
  if (n.includes(t)) return true
  return insideToken(name, token) && tightName(name).length >= MIN_ECHO
}
// runsThrough: the name's folded characters carry MIN_ECHO of the token's, in
// order, even when the echo spaced them out with characters the token does not
// hold. maskEchoes stops at a filler ("ms-0123abcd4567x 89ef…" is pieces each
// under MIN_ECHO), but the pieces still spell the key once the filler is
// dropped, and a nickname is written to plugin-auth.json as a second copy of
// it. A name that shares a dozen characters of a 32-character key in order is
// not a name a person picks; a short name ("ms", "Mison") cannot reach the
// floor.
//
// The run is measured as the longest run the name shares with the key, not by
// one greedy pass: a stray character at the name's start or end used to take
// the key's first or last position on that pass and hide the body behind it
// ("f 01234567x 89abcde0x …" either way round). Ordinary nicknames share 6 or
// 7 characters in a row with a realistic key; a key body spelled out shares
// 30+.
//
// A name can reach a run by luck too: a nickname that is a string of digits
// is a run of any key holding them in order ("1234567890" is nine characters
// of most of them). A run is taken for the key when it is most of the name (a
// dozen characters and half of it, or twenty of it however short the name is),
// or when the name's whole folded self is a run of the key that a person's
// name could not be — anything but digits, spaces and hyphens ("bbbb 2222"
// against a key with those characters in a row).
const MANY = MIN_ECHO + 2
const BACK_MANY = MANY + MIN_ECHO
// The DP below is n × t cells. Neither side is bounded by this plugin: the
// name comes from the server's answer (a 256 KiB body is allowed) and the key
// from the host's sign-in. Measured before this cap existed: a 128 KiB name
// against a 32 Ki-character key spent 19 s of CPU inside a hook whose whole
// budget is 25 s, and an ordinary 128 KiB nickname against a realistic key
// spent ~1.8 s. No answer needs that: the write-back is cut to 40 characters,
// so a longer name is not a name a person picks, and refusing it is the safe
// direction. The cell cap keeps the work under ~60 ms at the measured rate and
// refuses the name instead of spending the budget on it.
const NAME_LCS_MAX = 512
const LCS_CELLS = 2_000_000
function longestRun(n, t) {
  let prev = new Int32Array(t.length + 1)
  let cur = new Int32Array(t.length + 1)
  for (let i = 1; i <= n.length; i += 1) {
    for (let j = 1; j <= t.length; j += 1) {
      cur[j] = n[i - 1] === t[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    }
    const swap = prev
    prev = cur
    cur = swap
    cur.fill(0)
  }
  return prev[t.length]
}
const runsThrough = (name, token) => {
  const n = fold(name)
  const t = fold(token)
  if (n.length < MIN_ECHO || t.length < MIN_ECHO) return false
  if (insideToken(name, token) && n.length < 20) return false
  // too long a name to be a name, or too much DP work to spend a hook's budget
  // on: treat it as unusable, which is what the write-back does with any name
  // it cannot vouch for. The card still shows its usual mask for the shape.
  if (n.length > NAME_LCS_MAX || t.length > NAME_LCS_MAX || n.length * t.length > LCS_CELLS) return true
  const run = longestRun(n, t)
  if (run >= MANY && (run * 2 >= n.length || run >= BACK_MANY)) return true
  // a nickname that is almost nothing but the key's characters, in the key's
  // order, is the key written with something between its characters. A string
  // of digits is not: those are a run of any key that holds them, and a name
  // made of them says nothing about which.
  return run >= MIN_ECHO && run * 3 >= n.length * 2 && !/^[\d\s-]+$/.test(tightName(name))
}
const nameIsKey = (name, token) =>
  !insideToken(name, token) &&
  name.split(/\s+/).some(
    (w) =>
      isKeyWord(w) &&
      ((w.match(/\d/g) ?? []).length >= 6 || /[+/=]/.test(w) || /^[0-9a-f]{16,}$/i.test(w)),
  )
const unusableName = (name, token) =>
  !name ||
  name === token ||
  echoesToken(name, token) ||
  runsThrough(name, token) ||
  nameIsKey(name, token) ||
  nameShape(name) ||
  ["__proto__", "constructor", "prototype"].includes(name)
// nameShape: the name is a credential of a shape this sign-in does not hold —
// another account's key, or this one's written in another spelling. The tests
// above look for the token in hand; a server echoing a *different* key
// ("ｍｓ－…" in full width, a bare 32-character body) matched none of them and
// was written back as accountId. Only credential shapes count: an ordinary
// name, camelCase or carrying a year (WangXiaoming2026), is a name.
//
// The ms- arm is the shape the card's own mask uses (tokenShaped), not a
// narrower list of characters: a nickname written as ms-foreign_key… carries an
// underscore, the card masks it, and the narrow arm passed it through to be
// stored as the account's name — the one field the card's mask does not reach.
// Every character a header can carry is a key's character, so the question is
// the shape, not the spelling.
const nameShape = (name) => {
  // the same invisible-character join the card runs before its shape test:
  // "ms-foreign​_key…" is the same key to the card, and a nameShape that
  // read it as "ms-foreign_key…" (with a zero-width space in it) refused it by
  // luck rather than by rule. The space fold after it is for a name written
  // with spaces between the pieces — a shape that survived the key comparison
  // in another spelling.
  const u = name.replace(GLUE, "").normalize("NFKC")
  const t = u.toLowerCase().replace(/\s+/g, "")
  // the ms- arm asks the card's own question of the body (keyBody): a word
  // after the front is a name ("ms-interviewing" is one, and refusing it left
  // the account with no name at all). A name that is a key of another vendor —
  // sk-ant-api03-Eyai1pkJrF_Kbwt has three digits and satisfied none of
  // nameIsKey's extra requirements — is the shape the vendor's own prefix
  // marks, and a vendor key's body is what the shape tests already accept.
  // the card's own two questions of an ms- body: does it begin like a key
  // (tokenShaped), and does the run after the front read as one (keyBody),
  // both asked of the name as written — spaces and all. Asking them of the
  // space-folded name let a version number join a short word into a body, and
  // "ms-cli 2026.11.9" and "ms-office 2016" — names the card shows untouched
  // — were refused their write-back. A name with pieces spaced out is still
  // refused by the flat forms above when it is this token's
  return /^ms-/.test(t)
    ? [...u.matchAll(tokenShaped)].some((x) => keyBody.test(x[0]))
    : VENDOR.test(t) ||
        /^[0-9a-f]{16,}$/.test(t) ||
        UUID.test(t)
}

// withStreak puts the streak on an answer only when it was read to the end.
// An explicit `streak: undefined` is not "said nothing": the host reads the
// field with num(), and undefined becomes 0 — a card showing "0 天" for a run
// the plugin could not see the end of. The key is left out instead, and the
// answer is told about an expiry the walk met on the way (`marks`), which the
// walk records because a claim that already landed still has to reach the
// host as "the token was refused".
// The host's checkinOf reads outcome, credit, streak, message and until; the
// current build also reads `signIn` (host.js:
// `["expired", "kept", "renewed"].includes(r.signIn)`), but an older host the
// user has not updated drops it — which is why the sentence below still rides
// in the message, so a
// refusal found after the claim landed reached no card at all — the day read
// "今日已领取 200 魔粒" beside a token the site had already refused. The
// message carries it, because the message is the one channel the host shows.
const withStreak = (answer, streak, marks) =>
  ({
    ...answer,
    ...(streak === undefined ? {} : { streak }),
    ...(marks?.expired
      ? {
          signIn: "expired",
          message: `${answer.message ?? ""}；但登录已失效（HTTP 401），请重新登录 msmoli`.replace(/^；/, ""),
        }
      : {}),
  })
// WRITE_WAIT_MS caps how long a hook waits for the host's write-back. The
// lock it takes can block for ~20s (host.js's lockAuth, when another process
// holds plugin-auth.json), and magpie runs every provider's check-ins under
// one two-minute budget — one contended account must not eat a third of it
// for a field the card can live without.
const WRITE_WAIT_MS = 3000

// BOUNDED is what bounded answers when the timer won: the promise's own value
// could be undefined, and "the host never answered" must not read as "the host
// said nothing".
const BOUNDED = Symbol("bounded")
// CANCELLED is what the sign-in wait answers when the host's signal aborts
// under it: a value the wait itself can produce, told apart from the answer
// and from BOUNDED.
const CANCELLED = Symbol("cancelled")
const bounded = (p, ms) => {
  let timer
  const alarm = new Promise((resolve) => {
    timer = setTimeout(() => resolve(BOUNDED), Math.max(0, ms))
    if (timer && typeof timer.unref === "function") timer.unref()
  })
  return Promise.race([p, alarm]).finally(() => clearTimeout(timer))
}

// waitFor resolves when `p` settles or after `ms`, whichever comes first; the
// loser is left running. The timer is unref'd so it never holds a process open.
// TIMEUP is what waitFor answers when the timer wins. The default stays
// undefined: a read that ran out of time answers nothing, and the caller's
// "undefined means do not write" is the contract there. A write needs the
// other answer — it has a retry to schedule when the wait ends without a
// result, and a resolve could not be told from the host accepting the write.
const TIMEUP = Symbol("timeup")
const waitFor = (p, ms, timeout = undefined) => {
  let timer
  const alarm = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timeout), ms)
    if (timer && typeof timer.unref === "function") timer.unref()
  })
  return Promise.race([p, alarm]).finally(() => clearTimeout(timer))
}

// rememberAccountFields tells magpie what the plugin learned about this
// sign-in: the account's own name (so the card reads "Mison" instead of
// "API key …a1b2"), and — for an account on the international site — the site
// itself, so a restarted host does not have to hand the token to the domestic
// site for a 401 first. A site the probe has since found to be wrong is
// removed. The sign-in is written as it already is — the same key, no second
// copy of the token — with those fields beside it; what is already there is
// left alone. Everything goes in one write: auth.set takes plugin-auth.json's
// writeChains serializes the read-modify-write of one token's sign-in. The
// host's auth.set replaces the whole entry and its lock serializes only the
// set itself; two hooks for the same account (the check-in learning a name,
// the usage poll recording a site) could each read the entry, then write it
// back with the other's field missing. The map holds the last write's promise
// per token, and the next one starts after it, in this process.
// checkinFlight marks a token whose check-in is running in this process. Two
// asks for the same account (the host's own retry overlapping a scheduled one,
// a card ask beside a timer) both read an empty baseline, both touch the
// login, and both count the same grant as their own -- a day's reward
// reported twice and a duplicate recorded sign-in. The second ask answers
// failed ("in progress"), which is the one outcome the host retries; the
// retry lands after this one and reads the grant it settled. The entry is
// removed in the finally of the claim itself, so a later ask is never
// refused for an old run.
const checkinFlight = new Map()
const writeChains = new Map()
// WRITE_CHAIN_MS bounds how long the next write for one token waits for the
// one before it to actually settle. The hook stops waiting at its own cap
// (WRITE_WAIT_MS), but the host's set keeps running, and a write that lands
// after a newer one replaces the whole entry with fields read before it --
// the newer name or site is lost. Waiting on the real promise orders the two
// in the common case; the cap keeps a store that never answers from blocking
// the token's writes forever (the retry the hook promises still happens, a
// few seconds later). A set still pending past the cap can land late; the
// host's own store lock, which serializes the set calls, is what keeps that
// window shut in the real host -- and the window is written down in
// CONTRIBUTING rather than assumed away.
const WRITE_CHAIN_MS = 6000
function rememberAccountFields(client, token, learned, auth, dir, budgetEnd = Infinity, getAuth, cancelled = null) {
  let write = null
  const run = () => {
    // The queue is this hook's time too: a write that would start after the
    // budget is spent cannot be waited for, and must not go out behind it.
    if (monoNow() >= budgetEnd) return
    return rememberAccountFieldsNow(client, token, learned, auth, dir, budgetEnd, getAuth, cancelled, (p) => {
      write = p
    })
  }
  const queued = writeChains.get(token)
  const started = (queued ?? Promise.resolve()).then(run, run)
  // the chain entry is the real set's lifetime, not the hook's: bounded so a
  // store that never answers cannot hold the token's next write forever
  const settled = started.then(
    () => (write ? bounded(Promise.resolve(write).catch(() => {}), WRITE_CHAIN_MS) : undefined),
    () => {},
  )
  writeChains.set(token, settled)
  settled.then(() => {
    if (writeChains.get(token) === settled) writeChains.delete(token)
  })
  // The caller's await is the hook's own time: a write queued behind another
  // hook's pending set (bounded at WRITE_CHAIN_MS) must not hold this hook's
  // answer past the budget it was given. The write itself stays in the chain
  // and runs when the queue frees; a run that starts past the budget above
  // sends nothing.
  // Only a queue can hold this answer: with no write before it, started is
  // capped by this hook's own budget already (the reads and the set's wait are
  // all taken against it). Arming a second timer for the common case would
  // just leave it to be cleared.
  if (!Number.isFinite(budgetEnd) || queued === undefined) return started
  return bounded(started, Math.max(0, budgetEnd - monoNow()))
}

// lock, and two writes would take it twice.
async function rememberAccountFieldsNow(client, token, learned, auth, dir, budgetEnd = Infinity, getAuth, cancelled = null, track = null) {
  // "can write" is a function, not a truthy value: `{ auth: { set: 1 } }` is a
  // client that cannot write, and `!client?.auth?.set` let it through to call
  // a number — the TypeError is caught below, but it logs "account facts not
  // written back" on every check-in, a failure report for a client that never
  // had a chance to succeed.
  if (typeof client?.auth?.set !== "function") return
  // auth.set replaces the whole sign-in, and the copy the hook read when it
  // started can be a minute old by the time the requests are done. Written on
  // top of that copy, an edit made meanwhile is undone: a new key pasted in
  // while the hook ran was overwritten with the old one, and a field added
  // was dropped. The host only refuses the write when the account is gone
  // entirely (host.js's `had && !(key in all)`), so the read is repeated here
  // and the write lands on the freshest copy. A sign-in that no longer holds
  // this key is not this key's account any more: the facts learned here are
  // about a token it no longer carries, so nothing is written.
  let base = auth
  // readBase re-reads the sign-in. It runs once here and once more just
  // before the write: auth.set replaces the whole entry, and the host only
  // refuses a write when the ACCOUNT is gone, so a key pasted in between the
  // read and the write was overwritten with the old one (and a field added
  // with it). The second read is the last word on whether this is still the
  // same account; the window left after it is one store round-trip the plugin
  // cannot close from here.
  const readBase = async (capEnd) => {
    if (typeof getAuth !== "function") return auth
    const cap = Math.max(0, Math.min(WRITE_WAIT_MS, capEnd - monoNow()))
    if (cap <= 0) return undefined
    try {
      const now = await waitFor(Promise.resolve().then(getAuth), cap)
      if (now === undefined || tokenOf(now) !== token) return undefined
      return now
    } catch {
      return undefined
    }
  }
  // Nothing can be written without one of the three facts this function exists
  // for: a name to set, an INTL site the sign-in does not carry yet, or a site
  // to clear once the probe found the domestic one. The comparison is against
  // the sign-in's own fields — a poll whose account already carries the site
  // has nothing to record, and the INTL arm used to test only that a site was
  // to be recorded, so every poll of an international account read the store
  // again to write back the site it already had (measured: two reads where the
  // domestic case reads one). Read from the copy the hook started with — the
  // decision is re-made on the fresh copy below when there is something to
  // write — so a poll that has nothing to learn does not take the store's
  // lock just to learn that. That starting copy can be a minute old, so a
  // field that settles during the hook is learned on the next poll, one ask
  // later: an approximation, and the safe direction. A read that throws leaves
  // the decision to the guarded reads below, which report a failed write
  // instead.
  const name0 = learned?.name ?? ""
  const site0 = learned?.profile?.site === INTL.site ? INTL.site : ""
  let mayWrite = true
  try {
    mayWrite =
      (Boolean(name0) && auth?.accountId !== name0) ||
      (Boolean(site0) && auth?.site !== site0) ||
      (Boolean(learned?.probeDone) && !site0 && typeof auth?.site === "string" && auth.site !== "")
  } catch {
    mayWrite = true
  }
  if (!mayWrite) return
  if (typeof getAuth === "function") {
    try {
      // The read is host I/O like the write: it takes the same store lock and
      // can block for ~20s. Capped by the same budget, and an unreadable store
      // means no write at all — falling back to the copy from the start of the
      // hook is exactly the stale base that overwrote a key pasted meanwhile.
      const cap = Math.max(0, Math.min(WRITE_WAIT_MS, budgetEnd - monoNow()))
      // Nothing left of the hook's budget: the read and the write both take
      // the host's store lock, and starting either at zero would spend the
      // time the answer was supposed to fit in. The fields are best-effort.
      if (cap <= 0) return
      const now = await waitFor(Promise.resolve().then(getAuth), cap)
      // what the host hands over is not always a plain object (a callable
      // carrying the fields is a sign-in too); the key is what says it is
      // still this account's entry, and the spread below skips a non-object
      if (now === undefined || tokenOf(now) !== token) return
      base = now
    } catch {
      return
    }
  }
  const name = learned?.name ?? ""
  // Only the international site is worth keeping: a probe tries the domestic
  // one first, so recording it saves no request and costs a locked write.
  const site = learned?.profile?.site === INTL.site ? INTL.site : ""
  const at = named.get(token)
  const cooling = at !== undefined && monoNow() - at < NAME_AGAIN_MS
  let wantSite
  let wantClear
  let wantName
  try {
    wantSite = !!site && base?.site !== site
    // A sign-in that names a site but the probe found the account on the
    // domestic one is stale — the key was replaced under it. Left alone, every
    // restart would pay a 401 against the site it names, so it is dropped. The
    // probe has to have actually found the domestic site for this to mean
    // anything: after a failed read, `learned.profile` is null, the site was
    // simply not reached, and clearing it would be an own-goal on a blip.
    wantClear =
      !site &&
      learned?.probeDone &&
      typeof base?.site === "string" &&
      base.site !== ""
    // an account the user has named keeps that name: writing the nickname over
    // it would re-key their alias to a label the account no longer has. A
    // providers.json that can't be read says the same thing — don't write over
    // a state we can't see.
    const nameWanted = !!name && base?.accountId !== name && !cooling
    if (!dir && nameWanted) warnMissingDir(client, token)
    wantName = nameWanted && aliasOf(ID, dir, labelOf(base, token)) === ""
  } catch (e) {
    // the sign-in is the host's own object and a getter on it can throw
    // (keptSiteOf documents the same hazard on `site`); a read that throws
    // leaves the write undecided, and the empty catch at the call site would
    // drop it without a line. Report it like any failed write: one warn,
    // nothing written, and the next ask decides again.
    onWriteFailed(e, client, token, true)
    return
  }
  if (!wantName && !wantSite && !wantClear) return
  // the last read before the write: a key replaced since the read above is
  // not this token's account any more, and nothing is written over it
  if (typeof getAuth === "function") {
    const fresh = await readBase(budgetEnd)
    if (fresh === undefined) return
    // only the facts are re-decided; a `base` that changed shape is fine.
    // The name is one of them: the copy read at the start of the hook may be
    // seconds old, and a user naming the account in that window (or a write
    // of theirs landing) was written over with the nickname.
    base = fresh
    try {
      if (wantName) {
        wantName = !!name && base?.accountId !== name && !cooling && aliasOf(ID, dir, labelOf(base, token)) === ""
      }
      // the site fields are re-decided on the fresh copy too: a site written by
      // another session between the two reads is not written again, and an entry
      // that already says everything the write would say is not locked for
      // nothing
      wantSite = wantSite && base?.site !== site
      wantClear = wantClear && typeof base?.site === "string" && base.site !== ""
    } catch (e) {
      // same hostile-getter path as the first read, on the fresh copy: report
      // it and leave the fields for the next ask
      onWriteFailed(e, client, token, true)
      return
    }
    if (!wantName && !wantSite && !wantClear) return
  }
  // The caller cannot see a cancel that lands inside this function: both
  // reads above take the host's store lock, and one can be waiting on it
  // when the panel closes. A poll whose answer was thrown away has no reason
  // to take that lock a third time, so the write checks again after its last
  // read. (The cooldown below counts only a write that actually happens.)
  // A write already handed to client.auth.set is the host's to finish:
  // that API takes no cancel, and this is the last point the plugin can
  // stop at.
  if (cancelled?.()) return
  // The budget can run out between the last read and here (that read may have
  // waited on the store's lock). A write that would get no wait at all is not
  // started: the next ask retries, no cooldown is spent, and a write that
  // landed behind a zero-length wait is not reported as failed.
  const cap = Math.max(0, Math.min(WRITE_WAIT_MS, budgetEnd - monoNow()))
  if (cap <= 0) return
  if (wantName) {
    named.delete(token)
    named.set(token, monoNow())
    while (named.size > NAMES_MAX) named.delete(named.keys().next().value)
  }
  try {
    // auth.set replaces the whole sign-in, so the freshest copy the host
    // handed us is the base: a field we do not know about is kept, not dropped
    const body = {
      ...(base && typeof base === "object" ? base : {}),
      type: "api",
      key: token,
      ...(wantName ? { accountId: name } : {}),
      ...(wantSite ? { site } : {}),
    }
    if (wantClear) delete body.site
    // auth.set takes plugin-auth.json's lock and, when another process holds
    // it, can block for up to ~20s (host.js's lockAuth). The answer is worth
    // more than this best-effort write, and a check-in round serves every
    // provider under one two-minute budget, so the wait is capped: a write
    // still waiting past the cap finishes behind the hook instead of holding
    // it. A rejection that comes after the cap is handled where it lands —
    // reported and retried on the next ask — so a locked store does not cost
    // an hour of the nickname's cooldown with no sign that anything failed.
    const writing = Promise.resolve(client.auth.set({ path: { id: ID }, body }))
    if (track) track(writing)
    // the handler is attached before the race so a rejection that lands after
    // the cap still finds one; both sides of the cap run the same report
    // one report per write: the failure reaches both the attached handler and
    // the race, and a doubled line would read as two failed writes
    let reported = false
    const failed = (e) => {
      if (reported) return
      reported = true
      onWriteFailed(e, client, token, wantName)
    }
    // The cap is the hook's own budget end as well as WRITE_WAIT_MS: a hook
    // that spent its reads right up to the budget must not spend three more
    // seconds waiting for a lock, or the whole hook outlives the number the
    // scope.md promises. A write still pending then finishes behind the hook.
    writing.catch(failed)
    try {
      // the cap ending the wait is a failed write as much as a rejection is:
      // nothing was proven, and keeping the cooldown would leave the name
      // un-saved for an hour with nothing said (see the comment above)
      const out = await waitFor(writing, cap, TIMEUP)
      if (out === TIMEUP) failed(new Error("写入未在时限内完成"))
      // The host's set contract is not documented here, and some hosts report
      // a refused write through the return value instead of a rejection. Only
      // an explicit refusal counts: false, or an object whose ok/success is
      // false. An undefined answer is the "no word either way" this write has
      // always accepted, and must not be read as a failure.
      else if (out === false || (out && typeof out === "object" && (out.ok === false || out.success === false))) {
        failed(new Error("写入被宿主拒绝"))
      }
    } catch (e) {
      failed(e)
    }
  } catch (e) {
    // a synchronous throw from the host's own set(): same report, same retry
    onWriteFailed(e, client, token, wantName)
  }
}

// onWriteFailed is the one report for every failed write, whether it failed at
// once or after the wait was capped: the name goes back so the next ask tries
// again, and the reason is logged without the token in it. Best-effort — a
// host whose log is synchronous returns undefined here, and that must not
// throw out of the caller.
// warnMissingDir is the one sign a host that does not hand input.directory
// over gets: without the folder, aliasOf cannot look at providers.json, and
// the nickname write-back is off for the life of the process with nothing
// said. Once per token, at most NAMES_MAX of them.
const noDirWarned = new Set()
function warnMissingDir(client, token) {
  if (noDirWarned.has(token)) return
  noDirWarned.add(token)
  while (noDirWarned.size > NAMES_MAX) noDirWarned.delete(noDirWarned.values().next().value)
  try {
    const r = client?.app?.log?.({
      body: { level: "warn", service: ID, message: "account facts not written back: 宿主没有提供插件目录（input.directory），无法检查用户别名" },
    })
    if (r && typeof r.catch === "function") r.catch(() => {})
  } catch {
    // a host whose log throws must not turn this into a failed check-in
  }
}

function onWriteFailed(e, client, token, wantName) {
  if (wantName) named.delete(token)
  // the message can carry whatever the host put in it; scrub the token out of
  // it before it reaches magpie's log. The rejection value itself can be one
  // no mask can walk — a getter that throws, a Proxy — so the scrub has its
  // own guard: losing the detail costs a sentence, losing the whole report
  // costs the only sign the write failed. And the scrub used to sit outside
  // every try, where a throw from it turned a successful check-in into a
  // rejection; onWriteFailed is the last thing between a failed write and the
  // answer the hook is building.
  let why = ""
  try {
    why = cardText(whyOf(e), token)
  } catch {
    why = ""
  }
  // no reason read (a value whose message throws, an empty object, a host's
  // bare rejection): the line still has to say the write failed and why it is
  // silent, or it reads as a bug with nothing behind it
  if (!why) why = "原因无法读取"
  try {
    const r = client?.app?.log?.({ body: { level: "warn", service: ID, message: `account facts not written back: ${why}` } })
    if (r && typeof r.catch === "function") r.catch(() => {})
  } catch {
    // a host whose log throws synchronously must not turn a successful
    // check-in into a failed one, nor a usage read into a rejection
  }
}

const signedOut = (e) => {
  try {
    return Boolean(e?.signIn === "expired" || e?.expired)
  } catch {
    // a host's own rejection value can be one whose property reads throw (a
    // Proxy, a wrapper with a throwing getter): that is not a signed-out
    // sign-in, and reading it must not throw out of a catch
    return false
  }
}

// whyOf is the message of a rejection. A rejected non-Error — a bare string, an
// object without a message, a host's own rejection value — would reach String()
// as "[object Object]", which tells the user nothing and reads like a bug in the
// plugin. The empty string lets the caller say something of its own instead.
const whyOf = (e) => {
  // the whole read is guarded: whyOf is called inside the hooks' catches, and
  // a value whose message (or the object itself) throws on access must leave
  // the hook answering its object, not rejecting with that throw. The
  // property is read ONCE: read three times (the typeof, the truthiness, the
  // value), a getter that answered differently each time put a number in `m`
  // and `m.includes` threw outside this guard.
  let m = ""
  try {
    const raw = e?.message
    m = typeof raw === "string" && raw ? raw : typeof e === "string" ? e : ""
  } catch {
    m = ""
  }
  // a body nested deep enough to overflow the identity pass is a shape this
  // plugin does not read, and the card must not carry the runtime's English
  // sentence for it
  return m.includes("Maximum call stack size exceeded") ? "账单格式不认识：嵌套过深" : m
}

// expiredAsk is the ask an expired answer's message carries: checkinOf keeps
// only outcome/credit/streak/message/until, so the message is the one place
// the card learns the sign-in is dead — an expired answer without it reads as
// a retry. The dead token's own line usually names the status already
// ("…（HTTP 401）"), and appending it again read "…（HTTP 401）；登录已失效
// （HTTP 401）…", so the status is added only when the message has none.
const expiredAsk = (said) => (/HTTP 401/.test(said) ? "；登录已失效，请重新登录 msmoli" : "；登录已失效（HTTP 401），请重新登录 msmoli")

// EXPIRED is what a 401 says, wherever it is met: the ledger read before the
// touch, the touch itself, or either of usage's two reads. Three wordings
// used to exist for one condition ("the token is invalid or not from the CN
// site", the same plus an HTTP 401 suffix, and a bare "HTTP 401" from the
// balance/ledger path), and the
// troubleshooting.md's 401 row promises the user will see the status code in
// it — which only two of the three carried. `where` is the profile's CN site /
// INT site, and stays in the one wording so the card says which site refused
// the token.
//
// deadToken is what every 401 becomes: the token is revoked, and magpie only
// signs the account out when the hook says so. Every call site is a 401 (a
// status or a code) before throwing this, so there is no other status to name.
//
// A key that is really an address or a path — a page URL pasted into the key
// field — is refused as a key, and the plain sentence leaves the user checking
// their sign-in. The message names the shape it saw, without echoing a
// character of it. The test is on the spelling only: nothing is sent to find
// out, and the address' contents stay out of the message.
const addressShaped = (token) => typeof token === "string" && (/^[a-z]+:\/\//i.test(token) || /[?%#&\s]/.test(token) || token.startsWith("/"))
const expired = (where, token) => `${addressShaped(token) ? "填的像是地址或路径，不是令牌；" : ""}令牌失效或不属于${where}（HTTP 401）`
const deadToken = (where, token) => Object.assign(new Error(expired(where, token)), { signIn: "expired" })

// RISK is what every 403 says — ModelScope's risk control, not a bad token:
// the account may be perfectly fine and only the request was refused. The
// check-in's touch adds the retry it can promise; usage's two reads do not
// (the host polls on its own schedule, nothing here is retried).
const RISK = "被魔搭风控拒绝（HTTP 403）"

// gate turns a reply that is not an answer into the error it is, so the four
// reads that talk to ModelScope (the ledger, the touch, usage's balance and
// usage's ledger) do not each carry their own copy of the four checks. `what`
// names the read in the message ("ledger query failed" / "balance query
// failed" / "login endpoint failed"); `risk` is the 403 wording, which the
// touch alone extends with the retry it can promise. `profile` is there for
// the one site-specific word a 401 carries (the CN site / the INT site).
//
// The parse check and the status check are separate on purpose: a body that
// does not parse is not JSON; a body that parses and carries a 429/500 is the
// server saying why in its own words ("too many requests" / "system busy").
// Merged, a JSON-carrying 429 was reported as "the response is not JSON" and
// sent the user to check their proxy.
// riskShaped is whether a 403 is ModelScope's own answer rather than a path's
// page: the site's envelope carries success or Code/data, and it does not name
// a path. Shared by gate() (which words the refusal) and siteRead() (which
// ranks it), so the two cannot drift apart: a body that reads as risk control
// there has to be the one ranked first here.
const riskShaped = (body) => {
  const shaped = body !== null && typeof body === "object" && !Array.isArray(body)
  if (!shaped) return false
  // a body nested past the identity pass's bound is no shape this reading can
  // verify: the flatten overflowed the stack and the throw left the site walk
  // before the other site was asked, so the card read "账单格式不认识：嵌套过深"
  // for a 403. An unreadable body is no evidence of risk control either.
  let flat
  try {
    flat = JSON.stringify(body)
  } catch {
    return false
  }
  if (PATH_MARK.test(flat)) return false
  return "success" in body || "Success" in body || "Code" in body || "code" in body || "data" in body || "Data" in body
}

const gate = (profile, res, body, parsed, token, what, risk = RISK) => {
  // A 401 is the token being refused only when it is ModelScope's own JSON.
  // A proxy's HTML 401 ("proxy authentication required") is the path, not the
  // sign-in, and signing the account out over it costs the user their login:
  // it falls through to the ordinary error, and the host retries in half an
  // hour.
  // the same question at the other two statuses: a 401 or a 403 that does not
  // read as ModelScope's is the path answering, not the account — a proxy's
  // challenge JSON said the sign-in expired, and a proxy's HTML 403 was
  // reported as ModelScope's risk control
  if (res.status === 401 && parsed && !awaitsSignIn(body)) throw new Error(`${what}：HTTP 401（响应不是魔搭的）`)
  if (res.status === 401 && parsed) throw deadToken(profile.where, token)
  // a 403 is ModelScope's risk control only when it answers in its own shape
  // (the success envelope, words in it); a proxy's "proxy denied" page or its
  // "authentication required" JSON is the path, and is reported as a plain
  // refusal of that status
  // ModelScope's own envelope is success or Code/data, in either case, and a
  // success:false is the site's too (a login layer's {"Success":false,
  // "Message":"RiskControl"}); a plain refusal with words in it and none of
  // those fields is any gateway's error page
  // `in` needs a value with fields: a JSON body of 17, true or "busy" parses
  // fine, and asking it for "success" threw the engine's own English sentence
  // ("Cannot use 'in' operator to search for 'success' in 17") at the hook,
  // with the request's name and the HTTP status lost. A non-object body is a
  // reply this plugin does not understand, and says so below.
  if (res.status === 403 && riskShaped(body)) throw new Error(risk)
  if (res.status === 403) throw new Error(`${what}：响应不是魔搭的（HTTP 403）`)
  if (!parsed) throw new Error(`${what}：响应不是 JSON（HTTP ${res.status}）`)
  // the login layer answers some refusals with HTTP 200 and the code inside
  // the envelope. Read as a plain failed read, the host kept the account
  // signed in and polled the same dead token again. Only an explicit 401 code
  // counts: a 200 whose words merely mention an expiry ("积分已过期") is the
  // ledger talking, not the sign-in, and signing out over it would be wrong.
  // (the code alone is not the site refusing the token: a proxy in front of
  // it answers 200 with its own envelope, and a "proxy": "upstream" field or
  // a "proxy authentication required" message is the path's, not the
  // sign-in's — awaitsSignIn is the test HTTP 401 already goes through)
  if (res.status === 200 && !okOf(body) && String(body?.Code ?? body?.code ?? "") === "401" && awaitsSignIn(body)) throw deadToken(profile.where, token)
  if (res.status !== 200 || !okOf(body)) throw new Error(`${what}：${saidOf(body, token) || `HTTP ${res.status}`}`)
}

// todayEarn are today's credit grants, by the day ModelScope records them.
// Each call reads the day once, at its start: a check-in that crosses midnight
// between its reads reports what its touch granted on the day it touched for,
// and the hook's own midnight roll (see todayCN() !== before.day below) is what
// moves the answer to the new day.
async function todayEarn(token, deadline, opts = {}) {
  // The day is read at the START of the call. Reading it after the response
  // (as this did) meant a read that crossed Beijing midnight — the touch
  // landed at 23:59:59.9 and the answer arrived at 00:00:00.3 — filtered the
  // rows of the day the grant was written for against the new day, and the
  // reward this hook itself caused reported as "今天没有到账记录".
  const day = todayCN()
  const { profile, res, body, parsed } = await siteRead(token, `${TXNS}?page=1&page_size=${PAGE_SIZE}`, deadline, {
    remember: false,
    validate: (got) => {
      gate(got.profile, got.res, got.body, got.parsed, token, "账单查询失败")
      recordsOf(got.body)
    },
  })
  gate(profile, res, body, parsed, token, "账单查询失败")
  rememberSite(token, profile)
  const first = recordsOf(body)
  const { all, pages, complete, scanComplete, last, seenPages, seenRows, total, firstDupes, merged, lastPageRows, refused, reason } = await dayRows(profile, token, day, first, deadline, body, opts)
  return {
    profile,
    day,
    all,
    pages,
    complete,
    scanComplete,
    refused,
    reason,
    last,
    seenPages,
    seenRows,
    // the number the walk finished on, not the first page's: a total that grew
    // on a later page (or was printed only there) is the one that says whether
    // the streak's next page is worth reading
    total,
    firstDupes,
    // rows merged into one already in hand after page one, and the last
    // counted page's size: the streak's count adds the merges (the server
    // counted them), and its end rule asks the size
    merged,
    lastPageRows,
    rows: all.filter((r) => r?.type === "EARN" && onDay(r?.gmt_created, day)),
  }
}

// DAY_PAGES bounds the extra ledger reads a page full of today's rows costs.
// Rows come newest first, so today's rows sit at the top and spill onto the
// next page only when today alone holds more rows than a page. A page whose
// oldest row is already before `day` is where they end.
const DAY_PAGES = 4

// dayRows returns the rows the caller already read plus the pages that can
// still hold `day`'s rows, and whether the walk proved it saw the end of
// them. A page is followed when it is full and holds nothing older than
// today, and — the case a server contradicts itself in — when it has room to
// spare but its `total` still promises rows this walk has not seen: a short
// page that is not the last one used to end the walk, and a day whose
// remaining rows sat behind it was read as a complete ledger.
//
// `complete` says the end was proved: a page older than `day`, a page with
// room to spare whose `total` the rows in hand account for, or an empty page
// with no `total`. An extra page that fails (a transport error, a 5xx, a body
// that is not JSON), a budget already gone, or a `total` still ahead of the
// rows stops the walk with `complete` false — the numbers are a floor, and
// the check-in must not read "no grant today" into a ledger it could not
// finish. `pages` is the highest page whose rows were counted — a dropped
// page is rolled back below — so the streak walk resumes after the last page
// the day is counted on, and asks a dropped page again on purpose: its rows
// were never counted, and asking a counted page twice appended them a second
// time and made the ledger look finished one page early.
// stable is a value's identity with its object keys sorted: JSON.stringify
// keeps insertion order, so the same rows with their fields in another order
// read as a different page and were summed twice. `deep` bounds the recursion:
// a body nested thousands deep overflowed the stack and answered the card with
// the runtime's English sentence; past the bound a value is identified by its
// depth alone, which keeps the pass cheap and total (a server that sends such
// a row has no identity to lose).
const STABLE_DEPTH = 64
const stable = (v, deep = 0) =>
  deep > STABLE_DEPTH
    ? `"<depth ${deep}>"`
    : Array.isArray(v)
      ? `[${v.map((x) => stable(x, deep + 1)).join(",")}]`
      : v && typeof v === "object"
        ? `{${Object.keys(v)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${stable(v[k], deep + 1)}`)
            .join(",")}}`
        : JSON.stringify(v)
const rowKey = (r) => stable(r)
// idOf is the row's identity as the server names it: `id` when the row has
// one, the whole-row key when it does not. The ledger may recount an
// aggregate between two page reads — same id, new numbers — and the
// whole-row key read that as a second row (12 credits of spend showed as 22).
// Rows without an id are not merged: two rows that happen to share a tuple
// are still two rows unless the server says they are one.
// A row's identity is its id, but only when the id can tell two rows apart.
// `String(id)` folded the number 7 and the string "7" into one row — and
// every object id into "[object Object]" — so a page whose rows shared that
// spelling collapsed to its last row, `firstDupes` still counted the page as
// whole (complete), and a granted day answered `inactive` or 0 with no
// "未读完" softener: the wrong day settled on the wrong evidence. The type
// prefixes keep "7" and 7 apart; an id that is neither a string nor a finite
// number names nothing to merge on, so the row keeps its own place.
const idOf = (r) => {
  const id = r?.id
  if (typeof id === "string") return id !== "" ? `s:${id}` : ""
  if (typeof id === "number" && Number.isFinite(id)) return `n:${id}`
  return ""
}

async function dayRows(profile, token, day, first, deadline, body, { expiry = true, signal = null } = {}) {
  // A page can repeat an aggregate within itself — the same id twice, the
  // same grant twice — and the walk below only merges an id it has seen on a
  // LATER page: the first page went in as it came, so a 200 grant on it was
  // summed as 400 and the card read "今日已领取 400". Rows the server names
  // are kept once, by the same identity the later pages are merged by.
  const all = []
  const firstSeen = new Map()
  for (const r of first) {
    const id = idOf(r)
    if (id && firstSeen.has(id)) {
      all[firstSeen.get(id)] = r
      continue
    }
    if (id) firstSeen.set(id, all.length)
    all.push(r)
  }
  // The rows page one carried twice are still rows the server counted: its
  // `total` is printed beside the page as it sent it. Comparing the deduped
  // length against that number made the page look short of its own total — the
  // walk never proved the end, and an unclaimed day answered `failed` before
  // the touch (measured: a duplicate id on page one and total 2, zero
  // login/info requests), while a claimed one printed "账单未读完，数字偏低"
  // over a ledger it had in fact finished.
  const firstDupes = first.length - all.length
  // the page the proofs below read: the page as the server sent it, repeats
  // and all. Handed the deduped `all`, a 50-row page that repeated one id
  // counted 49 and read as "room to spare" — with no `total` to say otherwise
  // the walk proved a day it had not finished, and a later page's grant was
  // never read (measured: usage showed "领 50" beside a 200 grant on page 2).
  // The later pages pass `raw` for the same reason.
  let rows = first
  let pages = 1
  // the last page whose rows were counted, as it was sent: a full page whose
  // total the rows account for can still hide a lagging total, and the streak
  // walk asks whether the page it ended on had room to spare. A dropped or
  // repeated page adds nothing and leaves the last counted page standing; an
  // empty page is the ledger's end, and counts as room to spare (zero rows).
  let lastPageRows = first.length
  // rows merged into a row already in hand across pages: the server's `total`
  // counts them, the deduped rows do not — page one's repeats are
  // `firstDupes`, and these are the same count for the pages after it
  let merged = 0
  // rows the server counted: `total` is printed beside the pages as sent, so
  // the deduped `all` alone falls short by page one's repeats (`firstDupes`)
  // and by the rows later pages merged into one already in hand (`merged`).
  // Every comparison against `total` in this walk goes through this count.
  const counted = () => all.length + firstDupes + merged
  // A page seen before is the page number being ignored, and a row seen before
  // is the server shifting its window between reads: the same grant then sits
  // at the bottom of one page and the top of the next, and summing both
  // reports it twice.
  const seenPages = new Set([stable(first)])
  const seenRows = new Set(all.map(rowKey))
  // the aggregate behind each row already counted, and where it sits in `all`:
  // a row that comes back with the same identity but new numbers replaces the
  // one in hand (the later read is the newer read) instead of being summed
  // beside it
  const byId = new Map()
  all.forEach((r, i) => {
    const id = idOf(r)
    if (id && !byId.has(id)) byId.set(id, i)
  })
  // the page as the server sent it, not the deduped copy: a page with no
  // `total` synthesises one from the rows beside it (totalOf), and the deduped
  // count is one short of what the page said — 50 rows with one id twice became
  // "total 49" beside 49 counted rows, which the walk read as "the rows account
  // for it" and stopped on (measured: page two's 200 grant answered "领 50").
  // The later pages already ask `raw` for the same reason.
  let { total, contradicted } = totalOf(body, first)
  let complete = false
  // Two questions end this walk, and they are not the same one. The day's
  // numbers are proven complete by a page older than the day, a total the rows
  // account for, or a page with room to spare. The card's countdown needs
  // more: a daily grant runs 24 hours, so yesterday's grant can be the soonest
  // to expire, and only a row older than yesterday proves that none can
  // follow. Once the numbers are proven the walk keeps reading — bounded by
  // the page cap and the budget — for that scan alone, and a page that fails
  // there ends the scan without touching the numbers: a 401 met after the
  // claim still does not undo the claim.
  // a stamp is a string: String() on an array (["2025-01-01"]) spelled a day
  // the row never carried, the walk read it as an old row and ended there —
  // the same trap onDay refuses for the day's own rows
  const dayOf = (r) => stampDay(r?.gmt_created) ?? ""
  const yesterday = new Date(Date.parse(`${day}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10)
  let dayDone = false
  // a total printed after the day was "proven" can still say more rows exist:
  // the page before it lagged, and the walk that trusted that number stopped
  // on a short page while the rest of today sat on the next one. The count it
  // is tested against has to be the rows the server counted. The call below
  // runs at the merge point, before this page's own new rows are pushed; for a
  // page with new rows the loop's next pass re-decides the day from the pushed
  // count anyway, so the number tested here is `counted()` alone. The branch
  // this call exists for is the page that adds nothing (every row already
  // known): its own ending reads `complete` off `dayDone`, and a total that
  // still counts rows has to reopen the day before that (round 24, measured:
  // 50 rows / total 50, one known row beside a total of 51, and the card's
  // numbers left a floor). Tested before the page's rows were counted at all
  // it read the threshold one page short; the loop-top re-read of the pushed
  // count is what settles both spellings to the same answer.
  const reopenIfMore = () => {
    if (dayDone && !endedByOlder && total !== null && total > counted()) dayDone = false
  }
  // whether the countdown's scan reached the point where no running grant can
  // follow (a page holding nothing from yesterday or today). The numbers can
  // be proven whole while this is still open: the card then shows the
  // earliest expiry it saw and says the scan was cut short.
  let scanDone = false
  // the token was refused on a courtesy page: the numbers stand, and the
  // account is expired (the caller reports it)
  let refused = false
  // why a later page failed, when it failed: the caller keeps its numbers
  // and their floor, and the reason is what tells a dead link, risk control
  // and a service fault apart. Empty when the walk proved its end.
  let reason = ""
  // the walk ended on a page that reached back past the day: the only ending
  // where another page can still hold a running grant
  let endedByOlder = false
  // a page printed a larger total than the number the rows had already
  // accounted for: the earlier number was not an end, whatever the last page
  // says. A walk that forgot the growth settled on the page where the count
  // came back to a match and never read the page behind it.
  let totalGrew = false
  // no row on the page is older than yesterday: a page that reached back past
  // the day and holds none of those closes the countdown's window, because a
  // running grant is at most 24 hours old and the rows are newest first
  const noOlderThanYesterday = (rs) =>
    !rs.some((r) => {
      const s = dayOf(r)
      return isDay(s) && s < yesterday
    })
  // whether the day's own check-in grant is among the rows in hand. The
  // check-in asks this question of the walk (`claimed`), and the numbers'
  // proof does not answer it: see the extra page below.
  const dailyInHand = () =>
    all.some((r) => r?.type === "EARN" && onDay(r?.gmt_created, day) && r?.rule_key === "daily_active")
  // the check-in's extra page is owed: while it is, the total a page printed
  // is no proof that today's grant is absent (0 = never asked, 1 = asked)
  let claimOpen = 0
  // the day is complete when the walk stops on a page it could not read only
  // if its numbers were proven at that point: a page older than the day, or a
  // total the rows in hand account for exactly, which no later page has
  // refuted. A total that grew after the day was "proven" (`totalGrew`) is a
  // walk that already knows its number was wrong, and a failure behind it
  // leaves the day open (round 13: 50 rows / total 50, then 10 rows / total
  // 60, then a failed page — the day was called whole with rows still
  // promised). Rows PAST the printed number refute it the same way, and the
  // proof has to read like the one the page cap already makes
  // (`totalUnreliable`'s `!==`): two pages of 50 beside a total of 50 settled
  // a day whose third page failed, its rows uncounted and nothing said
  // (round 16, measured). A missing total is no proof on its own either — a
  // walk that was proven without a printed number was proven by `endedByOlder`
  // or by stopping on a page with room to spare, and neither reads another
  // page after that, so nothing reaches this test with `total` null and the
  // day proven save through `endedByOlder`.
  // `dayProven` answers the branches where a page *after* this one failed. A
  // short page whose rows account for the newest total is decided by
  // `provedEnd` at the cut instead (a grown total refutes the old number, not
  // the newest), and that cut breaks before any later page can fail — the two
  // never judge the same walk.
  const dayProven = () =>
    dayDone &&
    !claimOpen &&
    (endedByOlder || (!contradicted && !totalGrew && total !== null && counted() === total))
  for (;;) {
    const older = rows.some((r) => {
      const s = dayOf(r)
      return isDay(s) && s < day
    })
    if (!dayDone) {
      if (older) {
        dayDone = true
        endedByOlder = true
      }
      // The number the page printed beside its rows is the whole ledger's
      // count: when the rows in hand already account for it, there is no next
      // page to read for the day's numbers, whether this page was full or not.
      else if (!contradicted && total !== null && counted() >= total) dayDone = true
    }
    // A full page with no `total` that the walk stopped reading (the page cap,
    // the budget) is a truncation, not an end: the ledger may continue past
    // it. It used to be called complete here, and a day with 300 rows answered
    // 250 with no "未读完" on the card and no failed on the check-in. Proving
    // the end needs a page older than the day, a page with room to spare, or a
    // total the rows account for. Once proven, a cut costs only the scan.
    if (total === null && rows.length >= PAGE_SIZE && (pages > DAY_PAGES || deadline <= monoNow())) {
      complete = dayDone
      // the page the cap stopped on can already be the window's end: it
      // reached past the day and holds a row older than yesterday, which is
      // the same evidence the walk below asks for. Without this the card
      // printed "到期时间可能更早" for a window the rows in hand had closed.
      // A page of nothing but today's rows closes nothing — the cap cut the
      // walk before yesterday's grants were read, and the scan is a floor —
      // and neither does one that reached yesterday but stopped short of an
      // older row: the next page can still carry one that expires sooner.
      scanDone = !expiry || (endedByOlder && !noOlderThanYesterday(rows))
      break
    }
    // a page with room to spare is the end — unless `total` still promises
    // rows, in which case the server is contradicting itself and the rest may
    // be on the next page anyway (bounded by DAY_PAGES below)
    // a `total` below the rows beside it is the ledger contradicting itself:
    // it proves neither "this is the end" nor "there is more", so the page is
    // walked on like a short page with no total at all
    if (!dayDone && rows.length < PAGE_SIZE && !contradicted && (total === null || counted() >= total)) dayDone = true
    if (dayDone) {
      // A near-running grant must have landed within the last 24 hours, so it
      // sits in yesterday's rows or today's. Another page is worth reading
      // only when this one reached back into yesterday and holds nothing older
      // than it — and a page can still follow. Two of the numbers' own
      // endings say so without a read: a page with room to spare whose total
      // the rows account for is the ledger's end by both proofs at once (a
      // two-row account asked for a page past its own end on every poll, and
      // when that page failed the card warned "到期时间可能更早" over a window
      // it had fully seen). A full page whose total the rows account for is
      // not that proof: measured, a page boundary right after a yesterday
      // spend left a still-running grant on the next page that such a total
      // did not know about, and the countdown pointed a day late.
      const accounted = !contradicted && total !== null && counted() >= total
      const provedEnd = accounted && rows.length < PAGE_SIZE
      // a total the rows do not account for is not an end: a page of ten rows
      // beside a total of a hundred left the walk there and called it
      // complete ("今日用 59 / 领 200" with forty rows still unread), and a
      // total that lagged by one page kept its old number and did the same.
      // It proves neither "this is the end" nor "there is more", so the walk
      // reads on, bounded by the page cap and the budget, and stops as a floor.
      const totalUnreliable = !contradicted && (totalGrew || (total !== null && counted() !== total))
      // (a FULL page whose total the rows account for is no end for the scan:
      // the server's total has been seen to lag the ledger, so it can equal a
      // full page's rows while a yesterday grant that expires sooner sits on
      // the next page. The numbers can be proven there; the countdown's window
      // cannot, and the walk goes on to the cap, which is a floor)
      const fullPage = rows.length >= PAGE_SIZE
      const reached = !rows.some((r) => {
        const s = dayOf(r)
        return isDay(s) && s < yesterday
      }) && ((endedByOlder && !provedEnd) || fullPage || totalUnreliable)
      // (round 16) the check-in asks a second question the numbers' proof does
      // not answer: whether today's grant is anywhere in the ledger. A FULL
      // page whose only proof is the total it printed is the exact shape this
      // walk measures that total lagging in (the note below), and the check-in
      // stopped there without ever asking the next page: a day whose grant sat
      // behind it settled `inactive` with a claim time while the usage card
      // beside it showed the amount (measured: 50 rows / total 50 on page 1,
      // the 200 on page 2). One page more answers the question — asked at most
      // once per walk, and only while the grant is not already in hand, so a
      // claimed day costs exactly what it cost before. If that page cannot be
      // read, the printed total no longer proves the grant absent either:
      // `claimOpen` keeps the day a floor, which is what the host's next ask
      // is for. The countdown's own scan needs none of this: it reads on
      // already, for the same reason.
      const claimDue =
        !expiry &&
        claimOpen === 0 &&
        !dailyInHand() &&
        fullPage &&
        accounted &&
        !endedByOlder &&
        pages <= DAY_PAGES &&
        deadline > monoNow()
      if (claimDue) claimOpen = 1
      if (!claimDue && (!expiry || !reached || pages > DAY_PAGES || deadline <= monoNow())) {
        // a cut while the total still promises rows leaves the day's numbers
        // open too; only the countdown's floor is recorded. A row older than
        // the day is proof on its own: everything the unread pages can hold
        // is older still, and the day's numbers are whole.
        // a short page whose rows account for the newest total is the end by
        // pagination as well as by number: a total that grew on the way
        // (totalGrew) refutes the *old* number, not this one, and reading the
        // walk as open failed a day it had fully read
        complete = endedByOlder || provedEnd || !totalUnreliable
        scanDone = !expiry || !reached
        break
      }
    } else if (pages > DAY_PAGES || deadline <= monoNow()) {
      // the page cap cut a walk whose numbers were *not* proven (the branch
      // above is the proven one): the day stays open, the card says the number
      // is low, and the check-in retries
      break
    }
    // a cancel that landed while the previous page was read stops the walk
    // before the next request: the page count is the walk's cost, and the
    // answer it feeds is already discarded by the host. Thrown out of here,
    // it reaches the caller's catch and the card says the read was cancelled.
    if (abortedBy(signal)) throw cancelError()
    let got
    try {
      got = await json(profile.site, token, `${TXNS}?page=${pages + 1}&page_size=${PAGE_SIZE}`, deadline, { signal })
    } catch (e) {
      // a page the cancel took is not a page that failed: swallowed into the
      // partial-walk path, the card would say the ledger was cut short for
      // its own reasons. It is the cancel, and it is said.
      if (e?.cancelled === true) throw e
      // the page's failure is text from the link, and it reaches the card: a
      // proxy or a gateway can echo the request's Cookie back in its error,
      // and this line is the one the first page's failures do not pass —
      // todayEarn judges those through cardText. Judged the same way here,
      // with what the day's read already holds.
      // the reason goes into the card's one line, ahead of the numbers; a
      // three-hundred-character message printed whole ran the line past the
      // card's own fields (round 24, measured at 248 characters with the
      // walk's words). Eighty is the most this line carries for it.
      reason = cardText(whyOf(e), token, 80) || "请求失败"
      if (dayProven()) complete = true
      break
    }
    const { res } = got
    // the same rule gate applies to the first page: only a 200 carrying the
    // success envelope is an answer. A 202 used to be read as the end of the
    // ledger, which confirmed a day that was never finished. A 401 is the same
    // token being refused, and swallowing it here kept a confirmed expiry off
    // the card and out of the check-in's answer.
    //
    // It is reported, not thrown: `refused` is how the caller learns the token
    // was refused, and it was already the whole answer for a courtesy page.
    // Throwing for the other case put the refusal through todayEarn into the
    // hook's own catch, which answered a day that WAS claimed as `failed` —
    // the one outcome the host retries every half hour, so the card read
    // "check-in failed" for the rest of a day whose claim had landed, and the
    // expiry it carried was the field the host never reads.
    if (got.parsed && res.status === 401 && awaitsSignIn(got.body)) {
      // a refusal on a courtesy page (the numbers already proven) ends the
      // scan without touching them: the claim it was read for stands, as it
      // did when the walk stopped before this page at all. One met before the
      // numbers are proven leaves them a floor, which `complete` already says.
      if (dayProven()) complete = true
      refused = true
      break
    }
    // ModelScope's login layer answers a refused token inside a 200
    // ({"Code":401,"Success":false}) — the first page's gate reads that, and
    // this walk must too: read as "a page it could not read", the expiry was
    // never reported and the host kept retrying the dead token as a broken
    // ledger; thrown, it failed the whole answer the way the 401 above did.
    if (got.parsed && res.status === 200 && !okOf(got.body) && String(got.body?.Code ?? got.body?.code ?? "") === "401" && awaitsSignIn(got.body)) {
      if (dayProven()) complete = true
      refused = true
      break
    }
    if (!got.parsed || res.status !== 200 || !okOf(got.body)) {
      // the page's own words are kept for the floor: a later page that met a
      // dead link, risk control or a service fault used to leave the same
      // "ledger not read to its end" and nothing else
      reason = res.status === 403 && riskShaped(got.body) ? RISK : saidOf(got.body, token, 80) || `HTTP ${res.status}`
      if (dayProven()) complete = true
      break
    }
    // a page whose shape this walk cannot read — no data, records not a list —
    // is a page it failed to read, the same as a 500 on it: the walk stops with
    // the rows it has and `complete` false, so the card says the number is low
    // and the check-in retries. Letting recordsOf throw here failed the whole
    // hook with its sentence and threw away the first page's rows.
    let raw
    let pageTotal
    try {
      raw = recordsOf(got.body)
      pages += 1
      // the page's own `total` is checked the way the first page's was: a page
      // that prints fewer rows than its number promises is contradicting itself
      // and cannot end the walk on that number.
      pageTotal = totalOf(got.body, raw)
    } catch {
      reason = "账单格式不认识"
      if (dayProven()) complete = true
      break
    }
    if (pageTotal.contradicted) {
      // the page refutes its own number: it proves nothing, and its rows are
      // dropped with it. Only a page older than the day ends the walk whole
      // from here — the same ruling the branch below makes for a number that
      // fell below the rows already read. Reading the first page's account as
      // still proven settled a day whose grant sat on the page just dropped
      // (round 16: 50 rows / total 50, then two rows beside a total of 1 —
      // the card showed the day's 200 as nothing, and said nothing about it).
      // The dropped page's own older rows cannot be that proof either: they
      // are not in `all`, and reading them as rows the day is counted on
      // would count a page the walk threw away.
      // the page number does not move on with it: `pages` is what a following
      // page-reader continues from, and a dropped page counted as read was
      // never asked again — a streak whose yesterday sat on it printed one
      // day (round 18, measured)
      pages -= 1
      if (endedByOlder) complete = true
      break
    }
    // the page's own `total` is the ledger's count as the server sees it now;
    // a ledger that grew between the reads printed 51 on the first page and 52
    // on the second, and the walk ended on the first page's number with one
    // row still unread. The latest number wins, and a total that has grown
    // keeps the walk going. Only a number the server *printed* can win: a
    // short page that omits `total` synthesises one from the rows in hand,
    // and overwriting the known total with it ended a walk before the page
    // that held the rest of the day's rows (measured: 52 promised, 5 seen,
    // page 3 never read).
    //
    // A printed total below the rows already read, or below one an earlier page
    // printed, is the ledger contradicting itself — 50 read, then a page
    // claiming 52 while the rows in hand pass it — and adopting it would end
    // the walk on the number it just refuted. The walk stops here, incomplete.
    if (pageTotal.said !== null) {
      // the count is the rows the server counted — page one's repeats and the
      // rows later pages merged into one already in hand included — the same
      // number every other comparison here reads (round 24: `all.length` left
      // both out, and a page printing 49 over 50 rows in hand slipped through)
      if (pageTotal.said < counted() || (total !== null && pageTotal.said < total)) {
        // a page older than the day is proof on its own, whatever this page's
        // number says: the rows are newest-first, so everything the unread
        // pages hold is older still. The total-accounted proof is what the
        // page just refuted and stays open (round 14: the same ledger finished
        // "数字偏低" or whole depending on whether this page failed or printed
        // a contradicted total)
        // same as the branch above: the dropped page is not counted as read,
        // so the streak walk asks for it again
        pages -= 1
        if (endedByOlder) complete = true
        break
      }
      // the number grew past the one the rows in hand already accounted for:
      // that earlier number was not the ledger's end
      if (total !== null && pageTotal.said > total && !contradicted && counted() >= total) totalGrew = true
      total = pageTotal.said
      // (the "more rows than we counted" test is not made here: see
      // reopenIfMore — counted() is final only after the page is merged)
    }
    // an empty page is the end of the ledger, or — with a `total` still
    // counting rows — the server saying two things at once; no page after it
    // is worth reading. A page repeating one already read is the page number
    // being ignored, and summing it again would inflate the day's numbers.
    // Either way this page adds nothing, so counted() is already final and a
    // total that still counts rows is answered now.
    const stamp = stable(raw)
    if (!raw.length || seenPages.has(stamp)) {
      reopenIfMore()
      // a repeated page answered with the page before it, so it answers
      // nothing about the grant the check-in's extra page was read for:
      // `claimOpen` keeps the day a floor there, the way a failed extra page
      // does. An empty page *is* the ledger's end — no grant can follow it —
      // so that proof stands whatever was owed.
      // (the empty arm used to share this line with the repeated-page arm, and
      // its `!raw.length` test was written for that shared context; inside the
      // empty arm it is always true)
      complete = !raw.length
        ? dayDone || total === null || (total !== null && counted() >= total)
        : !claimOpen && (dayDone || (total !== null && counted() >= total))
      // an empty page is the end of the ledger: no running grant can follow it.
      // A repeated page is the server ignoring the page number — the rows are
      // the ones already read, and a grant older than them (which runs 24 hours
      // and can expire sooner) may sit on a page the walk never reached, so the
      // countdown stays a floor there.
      scanDone = !raw.length
      if (!raw.length) lastPageRows = 0
      else pages -= 1
      break
    }
    // (a page past the ledger's end is expected to be empty — the check-in's
    // extra read relies on that. A server that clamped a too-large page back
    // to page one would land in the repeated-page branch instead, and such a
    // day would answer `failed` on every ask until the ledger changed;
    // clamping has not been seen, and a page that is not the one asked for
    // cannot be read as the answer anyway.)
    seenPages.add(stamp)
    // a row seen before is skipped; the same aggregate with new numbers is not
    // "fresh" — it is the row in hand, updated
    const fresh = []
    const added = []
    let changed = false
    // whether a row on this page was merged into another (its key is still
    // added to `seenRows`: the spelling was read, it just is not a row of its
    // own)
    for (const r of raw) {
      const k = rowKey(r)
      if (seenRows.has(k)) continue
      const id = idOf(r)
      // the same id seen before is the same aggregate: the later read replaces
      // it. Rows the server gives no id for are never merged — two rows that
      // share a tuple are still two rows.
      // The slot `byId` names is either in `all` or in this page's `fresh`:
      // the first page's repeats were merged at the top, and a repeat inside
      // this page must replace its own first copy, not write a second one.
      // (Written into `all` alone, a duplicate id on this page pointed past
      // `all`'s end and the copy survived: page two's +10 and +20 under one id
      // answered credit 30.)
      if (id && byId.has(id)) {
        const slot = byId.get(id)
        if (slot >= all.length) fresh[slot - all.length] = r
        else all[slot] = r
        added.push(k)
        changed = true
        merged += 1
        continue
      }
      if (id) byId.set(id, all.length + fresh.length)
      fresh.push(r)
      added.push(k)
    }
    // the set is updated after the page is read, as before: a page that
    // repeats a row inside itself is summed as many times as it says (the old
    // filter compared against a snapshot), and a replaced row's new spelling
    // joins it for the pages after
    for (const k of added) seenRows.add(k)
    // the page that adds nothing (every row already known) reads its ending
    // off `dayDone` just below, so a total still counting rows has to reopen
    // the day here; a page with new rows is re-decided by the loop's next
    // pass, after the push below
    reopenIfMore()
    if (!fresh.length && !changed) {
      // every row on this page was already counted: the rows are not growing,
      // and reading on would not change the numbers. That is a fact about the
      // numbers, not about the window: another page can still hold a running
      // grant, so the countdown's scan is cut here unless it was asked not to
      // scan at all (a cut scan is a floor, and the card says so). It is not
      // the answer to the check-in's extra page either — a window that
      // shifted under the walk shows rows it has, not a ledger with no grant
      // in it — so `claimOpen` keeps the day a floor here too.
      complete = !claimOpen && (dayDone || (total !== null && counted() >= total))
      break
    }
    // this page's rows are counted: the last-counted-page size moves to it.
    // (assigned here, not before the all-known branch above — that page adds
    // nothing and leaves the last counted page standing, the comment on
    // lastPageRows says so)
    lastPageRows = raw.length
    // the page-end proof asks the page that the server sent, not the rows this
    // walk counted: one repeat on a full page left 49 counted rows, "less than
    // 50" read as room to spare, and the rest of the ledger — today's grant
    // included — was never read. A page of nothing but repeats has its own
    // ending above (an empty or repeated page is the end of the ledger).
    rows = raw
    all.push(...fresh)
    // the grant the check-in's extra page was asked for is in hand: the claim
    // question is answered, and the walk's own proofs decide the day again
    if (claimOpen && dailyInHand()) claimOpen = 0
  }
  // `last` is the rows of the last page whose rows the walk counted, handed to
  // a following page-reader as a second net: the reader is also seeded with
  // every page stamp in `seenPages`, which covers it, but a caller that hands
  // no page set still gets that page recognised. It is null when the walk
  // proved the end (nothing follows it) or the last page read was empty —
  // there are no rows to seed, and whether that page ended the ledger is
  // `complete`'s answer, not this field's (a first page empty with a total
  // still ahead is a walk that did not finish).
  return {
    all,
    pages,
    complete,
    // whether the countdown's own scan reached its end (see scanDone above);
    // a walk that was not asked to scan at all never started one
    scanComplete: !expiry || scanDone,
    refused,
    reason,
    total,
    // the rows page one repeated, still counted by the server's `total`: the
    // streak walk adds them before it compares its own count against that
    // number (the deduped rows alone made a finished ledger look short)
    firstDupes,
    merged,
    lastPageRows,
    last: complete || !rows.length ? null : rows,
    seenPages,
    seenRows,
  }
}

// totalOf is how many rows the ledger holds altogether, from the `total` the
// page carries beside its `records`; null when that cannot be known. It is
// what tells a full page from a complete one: the page size caps at 50 (the
// server answers page_size=200 with 50), so a page that comes back with 50
// rows may be the whole ledger or the first sliver of it. A page with room to
// spare is complete by definition, so a missing `total` is answered by the
// rows in hand there; a full page without one is unknown, and the streak walk
// leaves its answer unsaid rather than treat the page as the whole ledger.
//
// `said` is the distinction the two callers need: the number the server
// printed, or null. A short page that prints no `total` synthesises one from
// the rows in hand — correct to read as "that is the whole ledger" for the page
// it was computed from, and wrong to *overwrite* a number an earlier page
// printed. Measured: a ledger whose first page promised 52 rows, whose second
// carried 5 and no total, had the known 52 replaced by the 5 it could see, the
// walk stopped at 51 rows, and the 300 credits on page 3 were never read.
const totalOf = (body, rows) => {
  const data = dataObjectOf(body, "账单格式不认识：没有 data")
  // the same key case as recordsOf: `Total` beside `Records` is the reading
  // the envelope already accepts, and a total this walk did not see would be
  // a number at the card's floor where the server printed one. A lower-case
  // `total: null` counts as absent (`??`, the reader rule dataOf uses), so a
  // `Total` beside it is read.
  const rawTotal = data.total ?? data.Total
  // a total below the rows it is printed beside is the ledger contradicting
  // itself; neither number can be trusted to say whether the page is whole.
  // That is not the same as a missing total, which the caller reads as "the
  // rows in hand are the ledger": a short page of a contradicted ledger must
  // not be called complete on the strength of the number it just refuted.
  //
  // A total written as a plain integer string ("60") is the number it spells:
  // amount and balance have always taken a decimal string, and a total was the
  // one field where a server's type change failed the whole day's claim (a
  // full page was dropped as self-contradicting and the check-in answered
  // "incomplete" all day, measured). Anything else of another type ("60.0",
  // 5.5, true) is still the contradiction the sentence above describes.
  const n = typeof rawTotal === "string" && /^\d+$/.test(rawTotal.trim()) ? Number(rawTotal.trim()) : rawTotal
  if (n !== undefined && n !== null && !Number.isInteger(n)) return { total: null, said: null, contradicted: true }
  if (Number.isInteger(n)) return n >= rows.length ? { total: n, said: n, contradicted: false } : { total: null, said: null, contradicted: true }
  return { total: rows.length < PAGE_SIZE ? rows.length : null, said: null, contradicted: false }
}

// prevDay is the Beijing day before `day`. The rows carry date labels with no
// zone attached, so subtracting on the UTC date is right: the label is a
// calendar day, not an instant.
// isDay is a stamp's first ten characters when they name a day that exists.
// The shape alone let "2026-00-00" through: it sorts before every real day, so
// it read as an old row and ended a walk on the spot.
const isDay = (s) => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}
// stampDay is the Beijing day a ledger stamp names, or null. The first ten
// characters have to be a day that exists, and the rest has to be a time or
// prose the site writes: a digit glued to the day is no separator, and a
// letter is part of the value ("2026-03-17oops" is no stamp) — the zone
// marker "T" is the one letter a real stamp writes there, and a real one is
// followed by the whole time, not its first digit (measured: "2026-11-29T
// garbage" settled a claim as today, and "2026-12-02T9garbage" passed the
// one-character test). A time is two digits, a colon and four digits (with
// optional seconds and fraction) and may carry a zone suffix; the site's own
// spelling is "2026-10-22 15:35:35" (see cnTime), and punctuation or prose
// after the date ("2026-12-02 expired") is still the date itself.
// This is the one place a stamp is judged: onDay compares it to a day, and
// the streak's day readers (daysWithGrant, the "older than" test, dayOf)
// take the day it names — a row the check-in would not call today cannot
// still count as a day of the run.
const stampDay = (stamp) => {
  // a stamp is a string: String() on an array (["2026-11-28"]) spelled a day
  // the row never carried, and settled the check-in on it
  if (typeof stamp !== "string") return null
  const day = stamp.slice(0, 10)
  if (!isDay(day)) return null
  const next = stamp[10]
  if (next === undefined) return day
  if (next === "T") {
    const rest = stamp.slice(10)
    const m = /^T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?/.exec(rest)
    if (!m) return null
    // the digits have to be a time: two digits and a colon are not enough
    // ("T24:99" is the next day and "T99:99" is no time at all)
    const hh = +m[1]
    const mi = +m[2]
    const ss = m[3] === undefined ? 0 : +m[3]
    if (hh > 23 || mi > 59 || ss > 59) return null
    // (a zone suffix the site writes after the time: "Z", "+08:00", "+0800",
    // a CR a CRLF-saved copy leaves after it, and blank padding around the
    // whole stamp -- the same row written with a trailing space was dropped)
    return /^(?:Z|[+-]\d{2}:?\d{2})?[ \t 　]*(?:\r\n?|\n)?$/.test(rest.slice(m[0].length)) ? day : null
  }
  if (/^[ \t\u00a0\u3000]+\d/.test(stamp.slice(10))) {
    // the site's own spelling has no zone, but a server or a proxy rewriting
    // timestamps may append one, and a CRLF-saved copy ends the line with a
    // CR. The T arm above accepts both; this one did not, and a row that is
    // really today's was read as no day at all -- the check-in answered "no
    // credit landed today" over a ledger that held the grant.
    const m = /^[ \t\u00a0\u3000]+(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?[ \t\u00a0\u3000]*(?:\r\n?|\n)?$/.exec(stamp.slice(10))
    if (!m) return null
    const mi = +m[2]
    const ss = m[3] === undefined ? 0 : +m[3]
    return +m[1] <= 23 && mi <= 59 && ss <= 59 ? day : null
  }
  return !/[0-9A-Za-z]/.test(next) ? day : null
}
const prevDay = (day) => {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

// STREAK_PAGES caps how far back the streak walk may read. One page reaches
// back a fortnight or so on a live account (3–7 rows a day); a run longer
// than that is followed onto the next page, because on the account this was
// written for the whole ledger held 16 days of daily grants on page 1 and one
// row on page 2 — without the second page the run was silently unknown. Eight
// pages is ~100 days of rows: past that the walk stops and the streak is left
// unsaid, rather than spend a check-in's budget paging through a year.
const STREAK_PAGES = 8

// daysWithGrant is the set of Beijing days a list of ledger rows grants a
// daily rule on, in the "YYYY-MM-DD" shape the rows' stamps start with. A
// stamp that is not a date is skipped: it does not say which day it grants,
// so it may not stand for one. (The date shape that matters for the walk
// itself is checked where stamps are compared as "older than" — see dayRows
// and streakOf: an empty stamp sorted before every real day and ended a run.)
const daysWithGrant = (rows, into = new Set()) => {
  for (const r of rows) {
    const stamp = stampDay(r?.gmt_created)
    if (stamp !== null && r?.type === "EARN" && DAILY_RULES.includes(r?.rule_key)) into.add(stamp)
  }
  return into
}

// streakOf is how many consecutive Beijing days up to `day` carried a daily
// grant — the run magpie prints as "N-day streak" beside a check-in. The
// first page comes from the check-in's own ledger read; when the run is still
// going at the oldest row of a page whose `total` says there is more, the
// next page is read (readPage) and the walk carries on. The answer is
// undefined when today's grant is not in the rows, and when the walk runs out
// of pages first: magpie prints any number it is given, so a run it could not
// see the end of is not told at all rather than told short.
async function streakOf(records, day, total, readPage, deadline, dupes = 0, lastRows = records.length) {
  const days = daysWithGrant(records)
  if (!days.has(day)) return undefined
  // the server's `total` counts rows as sent; page one's repeats were merged
  // but the number still counts them, and comparing the deduped length
  // against it read a finished ledger as short — the walk asked for a page
  // that did not exist and dropped the streak (measured: a duplicated id and
  // total 2 answered done with no streak)
  let held = records.length + dupes
  let lastLen = lastRows
  let n = 1
  let d = day
  for (;;) {
    const prev = prevDay(d)
    if (days.has(prev)) {
      n++
      d = prev
      continue
    }
    // Nothing grants on `prev`. That is a real break when a row older than it
    // has been read — the ledger goes on past the gap and still says nothing
    // that day — or when the rows read are the whole ledger. `total` is null
    // when a full page did not say how many rows the ledger holds, or said a
    // number the rows contradict; the next page is the only way to learn
    // whether that page was the whole ledger, so it is read when there is one.
    // The date part is compared only when it is a date: an empty or malformed
    // stamp sorted before every real day and ended the run on the spot.
    const older = records.some((r) => {
      const s = stampDay(r?.gmt_created)
      return s !== null && s < prev
    })
    if (older) return n
    // The total the server printed counts rows as sent. A number below the
    // rows in hand is the ledger contradicting itself — the walk reads on
    // rather than end on a number it just refuted. A number the rows account
    // for exactly is the end only when the page it came with had room to
    // spare: a full page's total has been seen to lag the ledger (round 16),
    // and the check-in's claim question reads one more page for exactly that
    // shape. The streak reads it too — an empty page confirms the number, a
    // row after it carries the run on. The extra request only happens when
    // the ledger is exactly a full page.
    if (total !== null && held > total) total = null
    if (total !== null && held === total && lastLen < PAGE_SIZE) return n
    if (!readPage || deadline <= monoNow()) return undefined
    const more = await readPage()
    if (more === null) return undefined
    // An empty page settles it: with the rows accounting for the printed
    // total (or with no trustworthy total left) it is the ledger's end; with
    // a total still ahead of the rows, the ledger contradicts itself, and
    // nothing after this can be trusted to be the end of the run.
    if (!more.length) return total === null || held >= total ? n : undefined
    if (typeof more.said === "number" && more.said > (total ?? 0)) total = more.said
    daysWithGrant(more, days)
    records = more
    held += more.length
    lastLen = typeof more.pageRows === "number" ? more.pageRows : more.length
  }
}

// ledgerReader hands streakOf one page at a time, past the pages the check-in
// already read. `from` is the highest page whose rows that read counted (a
// page the day walk dropped is rolled back, and is asked again here on
// purpose: its rows were never counted). The reader starts after it: asking a
// counted page again would append its rows a second time, and the doubled
// count made the ledger look finished one page early. It gives up — null,
// which leaves the streak unsaid — when STREAK_PAGES is spent in all, when a
// page cannot be read (a 403, a budget already gone), or when the ledger
// answers with a page that is not a list. A page error must not fail the
// check-in: the claim has already happened, and the answer it deserves is the
// one already computed, not a failure the host retries half an hour later.
// ledgerReader reads the streak's pages. `profile` is the site to ask; it is
// read AGAIN before every page, because the hook may have moved to the other
// site while the walk runs (siteRead's fallback). A reader that asked the site
// the hook started on got a 401 from the site the token does not belong to, and
// marked a day it had just claimed as expired.
const ledgerReader = (profile, token, deadline, from = 1, first = null, seenPages = null, seenRows = null, marks = null) => {
  const site = () => (typeof profile === "function" ? profile() : profile)
  let page = from
  let left = Math.max(0, STREAK_PAGES - from)
  // every page and row the day walk read, not just the page it stopped on: a
  // server that cycles through its pages repeated one the walk had already
  // summed, and counting it again filled the ledger's `total` and let the
  // streak claim an end it never saw.
  const seen = new Set(seenPages ? [...seenPages] : [])
  if (first !== null) seen.add(stable(first))
  const counted = new Set(seenRows ? [...seenRows] : [])
  if (first !== null) for (const r of first) counted.add(rowKey(r))
  return async () => {
    if (left <= 0) return null
    left -= 1
    page += 1
    try {
      const now = site()
      const { res, body, parsed } = await json(now.site, token, `${TXNS}?page=${page}&page_size=${PAGE_SIZE}`, deadline)
      gate(now, res, body, parsed, token, "账单查询失败")
      const rows = recordsOf(body)
      // a page already read (the server ignoring the page number, or cycling)
      // is not the walk's next step: counted again it fills the ledger's
      // `total` and ends a streak the walk could not see the end of.
      // (for a byte-identical page this answers what the rowKey filter below
      // would — every row is already counted and `fresh` is empty; the stamp
      // is the cheaper check and names the case. A page whose rows changed is
      // a different page here, and its rows are judged by rowKey: a rewritten
      // aggregate reads as a new value to this walk, where dayRows merges the
      // same id for the day's totals.)
      const stamp = stable(rows)
      if (seen.has(stamp)) return null
      seen.add(stamp)
      // an empty page is the end of the ledger, not a repeat: streakOf reads
      // it as the proof that the run went as far as there is
      if (!rows.length) return []
      const fresh = rows.filter((r) => !counted.has(rowKey(r)))
      for (const r of fresh) counted.add(rowKey(r))
      if (!fresh.length) return null
      // the page hands back what the ledger now says it holds: a total that
      // grew since the first page ("total":100 → 101) was invisible to the
      // walk, which then stopped one row early and told a 4-day streak as 3.
      // `said` is the number the server printed; a short page's own row count
      // is not evidence about the pages after it. A total below the rows
      // already counted is the number the day walk just refuted — the walk
      // rolls `pages` back and this reader asks that page again, and adopting
      // its refuted total ended the streak on a count the walk itself had
      // thrown away (round 19, measured: streak 3 where the ledger held 4).
      const said = totalOf(body, rows).said
      fresh.said = said !== null && said < counted.size ? null : said
      // the page as sent, before the overlap filter: full/room-to-spare is a
      // fact about the page the server answered, not about the filtered rows
      fresh.pageRows = rows.length
      return fresh
    } catch (e) {
      // a 401 the gate confirmed is the token refused; the walk still gives up
      // softly (the claim already landed), but the host is told about the
      // expiry through `marks`
      if (marks && signedOut(e)) marks.expired = true
      return null
    }
  }
}

// SURE_HOUR is magpie's checkinSureHour (workbuddy_checkin.go): before noon,
// Beijing, a done or inactive for an account magpie hasn't seen claim today is
// provisional and asked again every 30 minutes; from noon on it settles the
// day. AGAIN_MS is that same half hour, said by the plugin itself after noon.
const SURE_HOUR = 12
const AGAIN_MS = 30 * 60 * 1000

// deferred holds, by token, the Beijing day an `inactive` was answered with an
// `until` after noon, and the moment that `until` names. One deferral a day:
// the ask it buys reads the ledger a half hour later, which is the wait the
// immediate re-read cannot buy, and an account really not in the campaign must
// still settle. The moment is kept so an ask that arrives early — a manual
// "Check in now" — repeats the promise instead of spending it.
const deferred = new Map()
// one message for both arms below — the first deferral and the early re-ask
// repeat the same promise, and two literals drift apart on the next edit
const UNTIL_MESSAGE = "登录已触达，账本里还没有今天的签到奖励；半小时后再核对一次"

// blankOf is a field that carries no number in it at all: absent, null, or
// nothing but whitespace. The empty string was already refused at both
// numeric sites; the spaces were not, and `Number("   ")` is 0 — so a blank
// amount read as "a grant of nothing" (the check-in answers `inactive`, which
// settles the day) and a blank balance as "0 credits available". A padded number
// (" 251.5 ") is not blank: it says what it means.
const blankOf = (v) => v === undefined || v === null || (typeof v === "string" && !v.trim())

// decimalShaped is a number the server wrote as text: a sign, digits, and at
// most one decimal point, with surrounding blanks tolerated (the server has
// written " 251.5 "). Number() also reads "0x10" as 16, "0b11" as 3 and
// "1e3" as 1000 — an amount or a balance spelled that way is a format this
// plugin does not read, the same refusal "1,234" gets, not a number to
// convert. A number the body carries as JSON already passed the shape test
// (and readable() below), so this is only for the string form.
const decimalShaped = (v) => /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(String(v).trim())

// amountOf is a ledger row's total_amount. A value that is there and is not a
// number is a body we do not understand, and reads as a failure rather than as
// 0: the same rule the whole body gets one level up. A localized "1,200", a
// format change, a null — each would otherwise make a real grant look like
// "nothing arrived": the check-in would answer `inactive` (which settles the
// day) and the card would say claimed 0 next to a balance that clearly moved.
// Absent is included: a row with no amount cannot be summed either way.
const amountOf = (row) => {
  const raw = row?.total_amount
  if (blankOf(raw)) throw new Error("账单格式不认识：没有 total_amount")
  // a number or a numeric string, as for the balance: Number(true) is 1 and
  // Number([]) is 0, both finite, and neither is an amount
  const kind = typeof raw
  if (kind !== "number" && kind !== "string") throw new Error("账单格式不认识：total_amount 不是数字")
  if (kind === "string" && !decimalShaped(raw)) throw new Error("账单格式不认识：total_amount 不是数字")
  const n = Number(raw)
  // readable, not just isFinite: a huge finite value ("1e307") survives isFinite
  // and only blows up at the card, where yin's ×100 overflows to Infinity — so
  // "Infinity credits" would be printed for a body we cannot actually read. The
  // same door the balance read and yin itself use.
  if (!readable(n)) throw new Error("账单格式不认识：total_amount 不是数字")
  return n
}

// readable says a value is a number we can put on a card. Finite is not enough:
// yin multiplies by 100 to round, and a finite value past ~1.8e306 overflows
// that to Infinity — finite in, "Infinity" out. The three places a server
// number enters the card (a ledger amount, the balance, a summed amount) all
// pass through it, so the rule lives once.
const readable = (n) => Number.isFinite(n) && Number.isFinite(n * 100)

// yin is a credit amount as a card says it: at most two decimals, with a
// trailing 0.30 written as 0.3. The tiers are 0.5/1/2, but a grant or a spend
// summed in binary floating point comes out as 0.30000000000000004, and that
// goes straight into the card and into the division below. Its own readable()
// check catches the one path its callers cannot: a sum of many rows, each of
// which was readable on its own but whose total crosses the ×100 overflow.
const yin = (n) => {
  if (!readable(n)) throw new Error("账单格式不认识：金额超出可显示范围")
  return Math.round(n * 100) / 100
}

const sumOf = (records) => yin(records.reduce((n, r) => n + amountOf(r), 0))

export async function MsmoliPlugin(input) {
  // input.directory is magpie's own folder (host.go passes settings.Dir()),
  // which is where a portable magpie keeps everything too.
  const configDir = typeof input?.directory === "string" ? input.directory : ""
  // client.auth.set is how the account's display name gets back to magpie:
  // the host labels an account by its accountId, and an api-type sign-in has
  // none. Written once, at the first check-in, when the name is known.
  const client = input?.client

  return {
    auth: {
      provider: ID,

      // A static-token check-in: paste an access token that starts with ms-.
      //
      // Neither prompts nor authorize is declared: magpie already asks for the
      // key on its own for an api-type method, and the token is stored as the
      // key itself. Declaring prompts would write its answer into metadata as
      // well, putting the same token on disk twice (host.js's save()); and
      // authorize sees only the answers to prompts, not that key, so it cannot
      // stand in for it. The placeholder hints at the format; a wrong one shows
      // as a 401 on the first check-in or usage read.
      methods: [
        {
          type: "api",
          label: "ModelScope 访问令牌（国内站或国际站）",
          placeholder: "ms-…",
        },
      ],

      // The check-in: first see whether today's credits have landed, then touch
      // the login, and finally read the ledger back to reconcile. A direct touch
      // cannot tell "just claimed" from "claimed long ago"; the ledger can.
      //
      // Timing: when asked, if today's target moment for this account has not
      // arrived yet, answer failed before sending any request — the one outcome
      // the host retries; any other one stops the day from being asked again.
      // The cost is that the card reads "check-in failed; magpie will retry
      // later" during that stretch, the only way the host has today to say "not
      // yet time".
      checkin: withMono(async (getAuth) => {
        // The whole hook's budget starts here, not after the host hands the
        // sign-in over: a store read that waits on another process's lock is
        // this hook's time too, and 18 seconds of it plus a request timeout
        // put a 25-second hook past its own limit. (withMono starts the peak;
        // a reset inside the body would hand a concurrent hook its time back.)
        const deadline = monoNow() + CHECKIN_BUDGET_MS
        let auth, token, facts
        try {
          // `Promise.resolve().then(getAuth)` passes a non-function through and
          // answers undefined, which signInFacts reads as no token: a host that
          // handed over its reader wrongly was answered "没有登录信息，请先登录",
          // sending a signed-in user to the wrong place. A reader that cannot
          // be called is a failed read, not a missing sign-in.
          if (typeof getAuth !== "function") return { outcome: "failed", message: noTokenMessage({ threw: true }) }
          const got = await bounded(Promise.resolve().then(getAuth), deadline - monoNow())
          if (got === BOUNDED) return { outcome: "failed", message: "读取登录信息超时，稍后自动重试" }
          auth = got
          facts = signInFacts(auth)
          token = facts.token
        } catch (e) {
          // the host's own word that the session is gone: it carries no status
          // code, so this exit appends the ask without inventing one (the read
          // paths' exits above add the HTTP 401 spelling because theirs met
          // one). The fixup at the hook's end covers `answer`, and this exit
          // returns before `answer` exists — the ask has to be here.
          const gone = signedOut(e)
          const said = hostText(whyOf(e)) || "签到失败"
          return {
            outcome: "failed",
            message: gone && !/重新登录/.test(said) ? said + "；登录已失效，请重新登录 msmoli" : said,
            ...(gone ? { signIn: "expired" } : {}),
          }
        }
        if (!token)
          return {
            outcome: "failed",
            // a key that is there but unusable is not a missing one: telling
            // the user to sign in sends them to the wrong place
            message: noTokenMessage(facts),
          }
        const atMs = Date.now()
        const today = todayCN(atMs)
        const win = windowIn(configDir)
        if (win) {
          const p = plan(win, token, today, atMs)
          if (!p.due) {
            // The host shows one line under a failed state, and "failed" is
            // the only outcome it retries, so this is the whole message the
            // user gets for the hours before the window. Lead with the thing
            // they care about — the time it will claim — rather than with
            // the word for why it hasn't yet. The config path is left out on
            // purpose: it repeats on every ask and ends up in screenshots,
            // and it is in the check-in guide for whoever wants to change it.
            //
            // No countdown. The host keeps this line on the card until its
            // next ask, half an hour later, so "in about 8 minutes" outlives the
            // eight minutes: a real card still read that at 09:47 for a
            // 09:28 target whose credits had already landed. The target and
            // the cadence are both absolute, and the cadence is also why the
            // claim is not at the target sharp — a plugin has no timer, so
            // it runs on the host's next ask, not at the moment it named.
            return {
              outcome: "failed",
              // the zone is named because only the minute is: the target is
              // Beijing's whatever zone the host's own clock is in, and the
              // host shows other times (resets, a window's expiry) in the
              // machine's zone beside it.
              message: `${clock(p.target)} 后自动领取（北京时间，magpie 每半小时问一次，无需操作）`,
            }
          }
        }

        // The site the token was found on is kept on the sign-in, so a
        // restarted host goes straight there instead of handing the token to
        // the domestic site for a 401 first. A value that is not one of the
        // two is ignored and the token probed again.
        const kept = keptSiteOf(auth)
        if (kept && !sites.has(token)) rememberSite(token, kept)

        // The nickname is written back after the answer is made, not between
        // the touch and the reads that reconcile it: magpie's auth.set takes
        // plugin-auth.json's lock synchronously (host.js's lockAuth, up to
        // twice its 10s stale time when another process holds it), and that
        // wait came out of this hook's 25s — a claim that had landed was then
        // answered "budget used up" and shown as failed for half an hour.
        // The write is also capped (WRITE_WAIT_MS) so a locked store cannot
        // stretch the hook past its budget even from the tail.
        let name = ""
        // the site the reads found the token on, for the write-back after the
        // answer; null until the first read has answered
        let probe = null
        // a confirmed expiry met on a read that is allowed to fail softly
        // (the name lookup, the streak walk): the day's answer stands, and the
        // host still has to hear that the token was refused
        const marks = { expired: false }
        // a 401 the walk met on a courtesy page (its numbers already proven)
        // ends that page's scan without throwing — dayRows reports it as
        // `refused`. The day's answer still stands, and the account is
        // expired; without this the check-in swallowed a refusal it had
        // already read past (the usage card has always marked it).
        const noted = (read) => {
          if (read.refused) marks.expired = true
          return read
        }
        if (checkinFlight.has(token)) return { outcome: "failed", message: "同一账号的签到正在进行，稍后自动重试" }
        checkinFlight.set(token, true)
        let answer
        try {
          answer = await (async () => {
        try {
          let before = noted(await todayEarn(token, deadline, { expiry: false }))
          // The gate above judged the day the hook started on; this read has
          // its own day, taken after the first response. An ask that started
          // at 23:59:5x reads the new day here, and the new day's claim would
          // land outside its window — the same "do not claim at midnight" the
          // midnight re-read below exists to keep. The window is judged again
          // on the day the baseline actually read (measured: a 08:30-10:00
          // window settled the new day at 00:00:02, when the baseline's own
          // read crossed midnight and the re-check saw both days equal).
          if (before.day !== today) {
            const win0 = windowIn(configDir)
            const p0 = win0 ? plan(win0, token, before.day) : null
            if (p0 && !p0.due)
              return { outcome: "failed", message: `${clock(p0.target)} 后自动领取（北京时间，magpie 每半小时问一次，无需操作）`, ...(marks.expired ? { signIn: "expired" } : {}) }
          }
          let rolls = 0
          for (;;) {
          const profile = before.profile
          probe = profile
          const beforeDaily = before.rows.filter((r) => DAILY_RULES.includes(r?.rule_key))
          const claimed = before.rows.some((r) => r?.rule_key === "daily_active")
          // A baseline that was not read to the end cannot prove the day's
          // grant absent: the row may sit on the page that failed, and the
          // touch-then-diff would report a row nobody read as this run's gain.
          // `failed` is the one outcome the host retries.
          if (!before.complete && !claimed) return { outcome: "failed", message: "账单读取不完整，稍后自动重试" + (before.reason ? `（${before.reason}）` : ""), ...(marks.expired ? { signIn: "expired" } : {}) }
          // What this run granted is the ledger's growth, not a new key: the
          // rows are aggregated per (day, type, rule_key, model_tier), so a
          // second grant of a rule already in today's page grows that row's
          // amount instead of adding one. An account that already had today's
          // aliyun_bindlogin (from the website, say) and gains nothing from
          // the touch must not report "claimed 50" — and one that gains more
          // of a rule it already had must still report it.
          // Only the daily-rule rows go into the comparison. The ledger also
          // holds EARN rows of other rules — promotions, bind bonuses — and a
          // row of one that carries no amount (a server-side adjustment, a
          // rule added since) would throw here and answer `failed` for a day
          // whose claim had already landed. Those rows are not what this
          // comparison is about, so their amounts are never read. It is the
          // same rule the usage card follows: only the kinds it sums need an
          // amount.
          const byRule = (rows) => {
            const m = new Map()
            for (const r of rows) {
              let n
              try {
                n = amountOf(r)
              } catch (e) {
                // A row whose amount will not read is a body we do not
                // understand, and the day must stay open for another ask —
                // but only for the row that carries the claim itself. Once
                // daily_active is on the page with a readable amount, the
                // claim has landed, and a sibling rule's unreadable amount
                // must not un-claim it: the sums exist for the diff, and a
                // row left out of the diff says "no change", which is the
                // truth about that row. The claimed branch reports the
                // total as unsaid.
                // (the claim itself is the one row that must read while the
                // day is unclaimed — a body we cannot read there says nothing
                // about whether the day is open, and the pinned answer is
                // `failed` so the day stays open. Every other row is left out
                // of the diff: a sibling rule's unreadable amount must not
                // stop the touch, or an account with one bad row never claims
                // at all — measured, zero login/info requests, every ask,
                // forever. Once the claim has landed the row is not the fact
                // either: the claimed branch reports the total as unsaid.)
                // ...but only while the day is unclaimed. Once the claim has
                // landed, this row's amount is not the fact the day turns on
                // (the claimed branch below reports it as unsaid), and
                // throwing here answered `failed` for a day that had already
                // landed — the host then retried it every half hour.
                if (r?.rule_key === "daily_active" && !claimed) throw e
                continue
              }
              m.set(r?.rule_key, (m.get(r?.rule_key) ?? 0) + n)
            }
            return m
          }
          // `beforeDaily` and every `rows` handed to grew(...) are already
          // filtered to DAILY_RULES by the caller.
          const beforeByRule = byRule(beforeDaily)
          // The name a rule is shown by: the first row of that key that carries
          // one. Rows aggregate per (day, type, rule_key, model_tier), so a key
          // can have several rows and the first can be a tier whose title the
          // server left blank — taking rows[0]'s title alone would drop the name
          // from a grant that has one on another row, and the card would read
          // "+50" with nothing in front of it.
          const titleOf = (rows, key) =>
            rows.find((r) => r?.rule_key === key && typeof r.title === "string" && r.title.trim())?.title
          const grew = (rows, pageDay) => {
            const after = byRule(rows)
            // The rows of a new Beijing day cannot be diffed against the day
            // before it: a grant that landed at 00:00:xx on the 50 already in
            // yesterday's page would net to zero.
            const base = pageDay === before.day ? beforeByRule : new Map()
            const out = []
            for (const [key, sum] of after) {
              const gain = yin(sum - (base.get(key) ?? 0))
              if (gain > 0) out.push({ key, gain, title: titleOf(rows, key) })
            }
            return out
          }

          // Claimed today and the name already known: the touch has nothing
          // left to do. magpie asks a `done` again every half hour before noon
          // when it has not seen the claim itself (provisional), and each ask
          // touching login/info was one more recorded sign-in — up to a dozen
          // a morning for an account claimed on the website. "Known" includes
          // a remembered "the server gave no usable name" (`names` holds the
          // empty string then), or the touch would repeat for exactly the
          // accounts whose nickname is unusable.
          const known = names.has(token)
          // whether login/info was reached on this ask: only then can the
          // ledger have grown under us, and only then is a second read worth it
          let touched = false
          if (claimed && known) {
            name = names.get(token)
          } else if (claimed) {
            // The grant is already in the ledger, so this read is only for the
            // card's name. A refusal or a broken answer must not turn the day
            // into `failed`: the host retries a failed day every half hour,
            // touching login/info each time, for a claim that already landed.
            name = ""
            try {
              const { res, body, parsed } = await json(profile.site, token, LOGIN_INFO, deadline)
              gate(profile, res, body, parsed, token, "登录接口失败", `${RISK}，稍后会自动重试`)
              const me = dataOf(body)
              // A name is a string. Anything else — a number, an object, a list —
              // would reach text() as "12345" or "[object Object]" and be written
              // back as the account's name, and magpie's card would show that
              // instead of the key's tail. NickName wins when it is a name; Name
              // is the fallback it always was.
              const str = (v) => (typeof v === "string" && v.trim() ? v : "")
              const raw = str(me.NickName) || str(me.nickname) || str(me.Name) || str(me.name)
              const candidate = text(raw, 40)
              // judged whole, then cut: the cut can leave a piece of the token
              // in the name that neither the cut string nor the whole one
              // answers for alone (see runsThrough)
              // ...and the name as the card would show it: a key written one
              // character (or one group) per space passed every test above —
              // the name in hand is another account's ("w J a l rXUt …"), and
              // the host would store it as this account's nickname (Codex,
              // round 13). The card's own reading of the name is what decides
              // (this is the profile-cached branch; the fetched one carries the
              // same gate below)
              name =
                unusableName(raw, token) || unusableName(candidate, token) || nameText(candidate, token) !== candidate ? "" : candidate
              rememberName(token, name)
              touched = true
            } catch (e) {
              // no name this ask; the day still stands as done — but a 401 the
              // gate confirmed is the token refused, and the host is told
              if (signedOut(e)) marks.expired = true
            }
          } else {
            const { res, body, parsed } = await json(profile.site, token, LOGIN_INFO, deadline)
            // A 403 is risk control, not a bad token: the account may be fine and
            // only this request was refused.
            gate(profile, res, body, parsed, token, "登录接口失败", `${RISK}，稍后会自动重试`)

            const me = dataOf(body)
            // A name is a string. Anything else — a number, an object, a list —
            // would reach text() as "12345" or "[object Object]" and be written
            // back as the account's name, and magpie's card would show that
            // instead of the key's tail. NickName wins when it is a name; Name
            // is the fallback it always was.
            const str = (v) => (typeof v === "string" && v.trim() ? v : "")
            const raw = str(me.NickName) || str(me.nickname) || str(me.Name) || str(me.name)
            const candidate = text(raw, 40)
            // judged whole, then cut: the cut can leave a piece of the token
            // in the name that neither the cut string nor the whole one
            // answers for alone (see runsThrough)
            // ...and the name as the card would show it: a key written one
            // character (or one group) per space passed every test above —
            // the name in hand is another account's ("w J a l rXUt …"), and
            // the host would store it as this account's nickname (Codex,
            // round 13). The card's own reading of the name is what decides
            name =
              unusableName(raw, token) || unusableName(candidate, token) || nameText(candidate, token) !== candidate ? "" : candidate
            rememberName(token, name)
          }

          const gained = (rows, pageDay) => {
            const grew1 = grew(rows, pageDay)
            if (!grew1.length) return null
            const credit = yin(grew1.reduce((n, g) => n + g.gain, 0))
            // A key with no name on any of its rows is shown by its amount
            // alone; joining a blank title would put "+50" with a leading space
            // where the name should be.
            const which = grew1
              .map((g) => {
                const name = cardText(g.title, token, 40)
                return name ? `${name} +${g.gain}` : `+${g.gain}`
              })
              .join("，")
            return { credit, which }
          }

          // The name read above can sit across Beijing midnight: the baseline
          // is then yesterday's, and answering `done` for it would settle the
          // new day without claiming it. A day that changed while the hook ran
          // is re-read and the walk starts over for the new day (twice at
          // most, so a clock that keeps rolling cannot loop the hook).
          // (a third roll is not re-read — but it is not answered `done` for
          // yesterday either: the day the baseline belongs to is already gone,
          // and every number below would be the old day's. The answer says the
          // day turned and asks to be asked again, which the host does anyway
          // past midnight.)
          if (todayCN() !== before.day && rolls >= 2) {
            return { outcome: "failed", message: "跨过了北京时间零点，账本还没读到新的一天；半小时后会自动再核一次", ...(marks.expired ? { signIn: "expired" } : {}) }
          }
          if (todayCN() !== before.day && rolls < 2) {
            rolls += 1
            const wasDay = before.day
            before = noted(await todayEarn(token, deadline, { expiry: false }))
            probe = before.profile
            // The new day may start before the window's target: the gate above
            // answered for yesterday' window, and a claim landing at 00:00:10
            // is the "do not claim at midnight" the window exists to say. The
            // window is read again for the day the baseline now belongs to
            // (measured: a 08:30-10:00 window claimed at 00:00:10 when the
            // midnight ask crossed the day).
            if (before.day !== wasDay) {
              const win2 = windowIn(configDir)
              const p2 = win2 ? plan(win2, token, before.day) : null
              if (p2 && !p2.due) return { outcome: "failed", message: `${clock(p2.target)} 后自动领取（北京时间，magpie 每半小时问一次，无需操作）`, ...(marks.expired ? { signIn: "expired" } : {}) }
            }
            // The touch was this run's, and the day changed under it: the
            // baseline is yesterday's, and `gained` reads an empty one for a
            // page whose day is not the one it is handed. So the new day's
            // whole page is the diff — every daily grant on it was written
            // between the two reads (the page had nothing for the new day when
            // the baseline was read). A grant the server stamped with
            // yesterday's date (a late write) is not on this page at all, and
            // is not claimed here: it belongs to yesterday's answer, which
            // this run already gave.
            const bornToday = gained(before.rows.filter((r) => DAILY_RULES.includes(r?.rule_key)), wasDay)
            if (bornToday) {
              return withStreak({
                outcome: "claimed",
                credit: bornToday.credit,
                message: `领取 ${bornToday.credit} 魔粒：${bornToday.which}` + (before.complete ? "" : "；账单未读完，数字偏低" + (before.reason ? `（${before.reason}）` : "")),
                ...(marks.expired ? { signIn: "expired" } : {}),
              }, await streakOf(before.all, before.day, before.total, ledgerReader(() => probe, token, deadline, before.pages, before.last, before.seenPages, before.seenRows, marks), deadline, before.firstDupes + before.merged, before.lastPageRows), marks)
            }
            if (!before.complete) {
              return { outcome: "failed", message: "账单读取不完整，稍后自动重试" + (before.reason ? `（${before.reason}）` : ""), ...(marks.expired ? { signIn: "expired" } : {}) }
            }
            continue
          }

          // A done uses the totals from the page **before** the touch: if today
          // was already claimed, what was claimed is the number the ledger held
          // then. From the page after the touch, a ledger that changed between
          // the two reads (rows pushed to the next page, or the day's total
          // recomputed) would make the card say today's claim is 0 credits.
          // Both claimed exits answer the same way; the streak is computed in
          // one place so a change to it cannot land in one branch only. (Declared
          // before the branches: the claimed one below answers through it too.)
          const claimedNow = async (page, gain) => {
            const streak = await streakOf(page.all, page.day, page.total, ledgerReader(() => probe, token, deadline, page.pages, page.last, page.seenPages, page.seenRows, marks), deadline, page.firstDupes + page.merged, page.lastPageRows)
            return withStreak({
              outcome: "claimed",
              credit: gain.credit,
              message: `领取 ${gain.credit} 魔粒：${gain.which}` + (page.complete ? "" : "；账单未读完，数字偏低" + (page.reason ? `（${page.reason}）` : "")),
              ...(marks.expired ? { signIn: "expired" } : {}),
            }, streak, marks)
          }

          if (claimed) {
            // The touch ran on this ask (it was read for the name), and a grant
            // can land with it: the site grants nothing on a repeat, but a
            // grant already on its way can be written between the baseline and
            // the touch. The pre-touch total would then be the card's answer
            // for the whole day, and the host — seeing `done` — does not ask
            // again. One more read, only on an ask that actually touched, says
            // what the ledger holds now; with no growth it is the same total.
            // (An ask that touched nothing — claimed and the name known —
            // skips this, and stays at the baseline.)
            // A read that fails here is not the day's answer: the claim has
            // landed, and `failed` would make the host ask again every half
            // hour for it. The baseline's number stands, as it did before this
            // read existed.
            let after = null
            if (touched) {
              try {
                // noted() like every other post-touch read: a 401 refused on a
                // courtesy page (the numbers already proven) is reported
                // through `refused`, not thrown, and without this the card
                // kept saying "今日已领取" for a token the server had refused.
                after = noted(await todayEarn(token, deadline, { expiry: false }))
              } catch (e) {
                if (signedOut(e)) marks.expired = true
                after = null
              }
            }
            if (after) {
              probe = after.profile
              const grewNow = gained(after.rows.filter((r) => DAILY_RULES.includes(r?.rule_key)), after.day)
              // a baseline that was not read to the end cannot say which rows
              // are new: the page it missed may hold grants the account
              // already had, and the after-read would report them as this
              // run's ("领取 50 魔粒" for a bind bonus that was there before
              // the touch). Only a complete baseline diffs; otherwise the
              // floor below says where the read stopped.
              if (grewNow && before.complete) return await claimedNow(after, grewNow)
            }
            // A row whose amount will not read cannot be summed — but this
            // is the already-claimed branch: `claimed` is true, the claim is
            // the fact, and the amount is not. Thrown out of here it became
            // `failed` for a day that had landed, the one outcome the host
            // retries every half hour, so the card read "check-in failed" all
            // day. The amount is left unsaid instead.
            let credit = null
            try {
              credit = sumOf(beforeDaily)
            } catch {
              credit = null
            }
            // each title is cut and stringified as before, and the join is
            // masked once at the end: two titles that each carry a piece of the
            // key under MIN_ECHO spell it together, and a per-title mask never
            // sees the pair.
            const joined = beforeDaily
              .map((r) => cardText(r.title, token, 40))
              .filter(Boolean)
              .join(" + ")
            // a cut landing inside the join separator ("… + ") would print the
            // message ending on a dangling " + " before the closing bracket
            const which = cardText(joined, token, 200).replace(/\s*\+\s*$/, "")
            // An EARN row can carry a reversal, and a day whose grants were
            // reversed nets below zero. magpie clamps the numeric credit
            // itself (host.js's num: Math.max(0, v)) but renders `message`
            // verbatim, so a negative claimed-today line would reach the card:
            // a claim of a negative amount is not a thing. The rows are still
            // named — the user can see which ones — but the amount stops at
            // zero, the way the usage card's limit already does.
            const shown = credit === null ? null : Math.max(0, credit)
            // the touch re-read failed after the claim was proven: the claim
            // is still the answer, but the failure has its own words
            // (after.reason), and they belong on the card beside it. The usage
            // card's line below says the reason only when the numbers are a
            // floor (`!complete`) — the two are deliberately different: this
            // branch just wrote and is settling a claim, so the read that did
            // not finish is part of what it is telling; the usage card is a
            // poll whose numbers stood, and the failed scan page is not news
            // about the day (round 16, noted, not changed)
            const afterWhy = after?.reason ? `；补读账单未读完（${after.reason}）` : ""
            // The streak is read from the page **before** the touch here too:
            // the touch grants nothing new for an account already claimed, so
            // the two readings answer the same thing, and this one is the page
            // the totals above were taken from.
            return withStreak({
              outcome: "done",
              ...(shown === null ? {} : { credit: shown }),
              message:
                (shown === null ? "今日已领取" : `今日已领取 ${shown} 魔粒`) +
                (which ? `（${which}）` : "") +
                (shown === null ? "；到账金额读不出来，数字略过" : "") +
                (before.complete ? "" : "；账单未读完，数字偏低" + (before.reason ? `（${before.reason}）` : "")) + afterWhy,
              ...(marks.expired ? { signIn: "expired" } : {}),
            }, await streakOf(before.all, before.day, before.total, ledgerReader(() => probe, token, deadline, before.pages, before.last, before.seenPages, before.seenRows, marks), deadline, before.firstDupes + before.merged, before.lastPageRows), marks)
          }

          const fresh = noted(await todayEarn(token, deadline, { expiry: false }))
          probe = fresh.profile
          const daily = gained(fresh.rows.filter((r) => DAILY_RULES.includes(r?.rule_key)), fresh.day)
          if (daily) return await claimedNow(fresh, daily)
          // Touched, yet no credit record: the ledger may not be written yet
          // (grants are asynchronous), or this account may simply not be in the
          // campaign. Read the ledger once more to confirm, and do not drop a
          // grant that was just written. This re-read buys no "wait a while" —
          // if the grant really is written a few seconds later, the immediate
          // re-read cannot see it either. Before Beijing noon the host covers
          // that stretch: a done/inactive that has not seen a claim is a
          // provisional answer, re-asked every 30 minutes (provisional, decided
          // by checkinSureHour). From noon the host settles the day, so in the
          // afternoon the plugin asks for one more ask half an hour later itself,
          // via until.
          const again = noted(await todayEarn(token, deadline, { expiry: false }))
          probe = again.profile
          const later = gained(again.rows.filter((r) => DAILY_RULES.includes(r?.rule_key)), again.day)
          if (later) return await claimedNow(again, later)
          // A ledger this walk could not finish is not evidence that nothing
          // arrived: the grant may sit on the page that failed, and `inactive`
          // without `until` settles the day on that. The last read is the one
          // that decides — an earlier incomplete read is answered by this one.
          // The touch has happened, so the answer that costs nothing is
          // `failed` — the one outcome the host retries, which reads the
          // ledger again half an hour later.
          if (!again.complete) {
            return { outcome: "failed", message: "账单读取不完整，稍后自动重试" + (again.reason ? `（${again.reason}）` : ""), ...(marks.expired ? { signIn: "expired" } : {}) }
          }
          // one clock read for the hour, the day and the promise: two reads
          // could straddle Beijing midnight — the hour said 23 (the afternoon
          // branch, which promises `until`) while the day said the new one,
          // and the promise was stored under a day that had not had its
          // afternoon yet (the new day's noon then found it spent and settled
          // the day with no `until` at all)
          const atMs = Date.now()
          const hourCN = Math.floor(minuteCN(atMs) / 60)
          // Before noon the host re-asks a provisional answer every half hour,
          // so an `inactive` here is safe: a grant that is simply late is read
          // again, and the repeat past noon gets the `until` below. From noon
          // the host settles the day, so the first `inactive` from noon on
          // carries `until`, once per day. A check-in that lands just after
          // midnight is before SURE_HOUR and already covered by the host's
          // provisional re-ask — that is the guard, and it is the hour, not a
          // stale day flag: `deferred` holds the Beijing day the `until` was
          // given on, and a new day starts with no flag, so the afternoon of
          // the new day gets its own `until` like any other day.
          // the day read now, not the hook's: a check-in that walks the
          // ledger across midnight would otherwise write yesterday's day into
          // the flag (and prune against it), and the new day's first afternoon
          // answer would carry no `until`
          const dayNow = todayCN(atMs)
          // the deferral is bound to the moment it promises: after noon the
          // host does not re-ask on its own, so an ask that arrives early (a
          // manual "Check in now" a few minutes later) is answered with the
          // same promise instead of settling the day — settling there spends
          // the day's only re-check before the half hour the message promises
          const deferral = deferred.get(token)
          const deferredToday = deferral && deferral.day === dayNow
          if (hourCN >= SURE_HOUR && !deferredToday) {
            for (const [k, d] of deferred) if (d.day !== dayNow) deferred.delete(k)
            const untilAt = atMs + AGAIN_MS
            deferred.set(token, { day: dayNow, until: untilAt })
            // a long-lived host sees tokens come and go; the day's stale
            // entries are pruned above, and this bounds a single day's (a
            // deleted account's token would otherwise stay until tomorrow)
            if (deferred.size > 256) deferred.delete(deferred.keys().next().value)
            // the ledger may already hold credit of another kind (a
            // promotion); what is missing is the check-in's own reward, and
            // saying "no credit today" over a promotion contradicts the card,
            // which counts every EARN in 今日领取
            return {
              outcome: "inactive",
              message: UNTIL_MESSAGE,

              until: new Date(untilAt).toISOString(),
              ...(marks.expired ? { signIn: "expired" } : {}),
            }
          }
          if (deferredToday && monoNow() < deferral.until) {
            return {
              outcome: "inactive",
              message: UNTIL_MESSAGE,
              until: new Date(deferral.until).toISOString(),
              ...(marks.expired ? { signIn: "expired" } : {}),
            }
          }
          // The final read decides what the day holds, not the baseline's
          // daily rules: a promotion (any rule outside DAILY_RULES) is credit
          // the card counts, and calling such a day empty contradicts it. A
          // daily grant here would have been caught by `later` above, so these
          // rows are the other kinds.
          if (again.rows.length) {
            // no until: this answer settles the day, so the line must not
            // promise a re-check the host will not make. Today has credits of
            // other kinds and no check-in reward, which reads as an account
            // outside the activity rather than a grant still on its way.
            return { outcome: "inactive", message: "登录已触达，今天有到账但没有签到奖励（账号可能不在活动范围）", ...(marks.expired ? { signIn: "expired" } : {}) }
          }
          // Rows the check-in does not sum (a kind renamed, a row type added,
          // a lower-case spelling) are still rows the ledger handed over.
          // Saying "no credits today" beside them contradicts the ledger in
          // hand, and the day settles on that sentence; name the shape instead.
          if (again.all.some((r) => onDay(r?.gmt_created, again.day))) {
            return { outcome: "inactive", message: "登录已触达，今天的账本有未计入的流水（账号可能不在活动范围）", ...(marks.expired ? { signIn: "expired" } : {}) }
          }
          return { outcome: "inactive", message: "登录已触达，但今天没有到账记录（账号可能不在活动范围）", ...(marks.expired ? { signIn: "expired" } : {}) }
          }
        } catch (e) {
          return { outcome: "failed", message: cardText(whyOf(e), token) || "签到失败", ...(signedOut(e) ? { signIn: "expired" } : {}) }
        }
          })()
        } finally {
          checkinFlight.delete(token)
        }
        // best-effort, and never a reason for the hook to reject: the write
        // catches its own failures, and anything it could still throw (an
        // unreadable providers.json read) must not undo the answer above
        try {
          await rememberAccountFields(client, token, { name, profile: probe, probeDone: !!probe }, auth, configDir, deadline, getAuth)
        } catch {}
        // checkinOf keeps only outcome/credit/streak/message/until: signIn is
        // dropped, so an expired answer whose message does not say so leaves the
        // host showing a retry for a dead token. Say it here, once, for every
        // exit that marks the account expired.
        if (answer?.signIn === "expired" && !/重新登录/.test(answer.message ?? "")) {
          const said = answer.message ?? ""
          return { ...answer, message: (said + expiredAsk(said)).replace(/^；/, "") }
        }
        return answer
      }),

      // The credits balance and today's usage, for the account card.
      usage: withMono(async (getAuth, provider, opts) => {
        // A cancelled poll is an answer the host throws away: magpie hands the
        // hook { signal } (host.js's usage wrapper, a.usage(getAuth, provider,
        // signal ? { signal } : undefined)) and aborts it when the panel
        // closes or a newer ask supersedes this one. Ignored, both reads and
        // the write-back still went out — measured with the signal already
        // aborted — and the ledger walk is the expensive half.
        // The host hands the signal over on its own object, and a getter that
        // throws there used to escape the hook before its first try: `opts`
        // is read once, guarded, and every later use goes through the value.
        // An abort flag that cannot be read is a poll that was not cancelled;
        // an abort whose flag throws is treated the same way, and the answer
        // is still the host's (it throws the signal away regardless).
        let sig = null
        try {
          sig = opts?.signal ?? null
        } catch {
          sig = null
        }
        const cancelled = () => {
          try {
            return sig?.aborted === true
          } catch {
            return false
          }
        }
        const stop = () => new Error("用量查询已取消")
        // everything the host could get wrong about the hand-over is the
        // card's problem alone: it must come back as {error}, never as a
        // rejection out of the hook
        const deadline = monoNow() + USAGE_BUDGET_MS
        if (cancelled()) return { error: "用量查询已取消", signIn: "" }
        let auth, token, facts
        try {
          // the same rule as the check-in's: a reader that is not a function is
          // a failed read, and `Promise.resolve().then(getAuth)` would have
          // answered it as an empty sign-in
          if (typeof getAuth !== "function") return { error: noTokenMessage({ threw: true }, { usage: true }), signIn: "" }
          // a cancel that lands while the host's own store is answering must
          // not keep this poll out the rest of its budget: the answer it would
          // feed is already discarded. The wait races the signal's abort the
          // way the reads below race it; a signal that cannot be listened to
          // is answered by the start check (before the wait) and by the budget
          // exit after it — that exit does not read the flag again, because a
          // poll cancelled by then has nobody left to read its answer.
          let off = () => {}
          const cancelledWait = new Promise((resolve) => {
            const fire = () => resolve(CANCELLED)
            off = () => {
              try {
                sig?.removeEventListener?.("abort", fire)
              } catch {}
            }
            try {
              sig?.addEventListener?.("abort", fire, { once: true })
            } catch {}
            // a signal that fired between the start check and this attach
            // would never be heard: read the flag once the listener is in
            if (cancelled()) fire()
          })
          let got
          try {
            got = await Promise.race([bounded(Promise.resolve().then(getAuth), deadline - monoNow()), cancelledWait])
          } finally {
            off()
          }
          if (got === CANCELLED) return { error: "用量查询已取消", signIn: "" }
          if (got === BOUNDED) return { error: "读取登录信息超时，稍后自动重试", signIn: "" }
          auth = got
          facts = signInFacts(auth)
          token = facts.token
        } catch (e) {
          return { error: hostText(whyOf(e)) || "用量查询失败", signIn: signedOut(e) ? "expired" : "" }
        }
        if (!token) return { error: noTokenMessage(facts, { usage: true }), signIn: "" }
        // the same seeding as the check-in's: a site kept on the sign-in saves
        // the domestic-site 401 a restarted host would otherwise pay first
        const kept = keptSiteOf(auth)
        if (kept && !sites.has(token)) rememberSite(token, kept)
        // the name is only known from login/info, which usage must never
        // reach; a check-in in this process leaves it here for the card, and
        // the write-back of a name the check-in failed to write is retried
        // here. That write is the last thing before the answer, not the first
        // thing before the reads: the host's auth.set can wait out a lock for
        // ~20s (see the check-in's own note), and a wait spent before the
        // reads came out of the 18s the two of them share — the card answered
        // "budget used up" for a name it had just written. Everything here is inside
        // the try, so the hook still promises an {error} and never a
        // rejection, whatever that write or the reads do.
        try {
          const bal = await siteRead(token, BALANCE, deadline, {
            signal: sig,
            remember: false,
            validate: (got) => {
              gate(got.profile, got.res, got.body, got.parsed, token, "余额查询失败")
              const d = dataObjectOf(got.body, "余额查询失败：响应里没有 data")
              if (blankOf(d.available_balance)) throw new Error("余额查询失败：响应里没有 available_balance")
            },
          })
          const profile = bal.profile
          gate(profile, bal.res, bal.body, bal.parsed, token, "余额查询失败")
          // A missing data read as 0 would turn "did not understand" into a
          // definite and wrong conclusion, "balance is zero"; the card would
          // read "0 credits available". recordsOf on the ledger side is the
          // same. The field layer is too: available_balance absent, null, or
          // renamed is not a zero balance.
          const balData = dataObjectOf(bal.body, "余额查询失败：响应里没有 data")
          const rawAvailable = balData.available_balance
          if (blankOf(rawAvailable)) {
            throw new Error("余额查询失败：响应里没有 available_balance")
          }
          // A number or a numeric string is a balance. Anything else is not:
          // Number([]) is 0 and Number(true) is 1, both finite, so the plain
          // isFinite check let an empty list through as "0 credits available" — the
          // definite wrong answer this guard exists to stop — and a boolean
          // through as one credit. A formatted string ("1,234") is a number we
          // cannot read, not 0, and blankOf covers the field that holds
          // nothing but spaces, which `Number` also reads as 0. A hex or an
          // exponent spelling ("0x10", "1e3") is the same kind of string: a
          // number the server did not write in decimal is one we do not read.
          const kind = typeof rawAvailable
          if (kind !== "number" && kind !== "string") throw new Error("余额查询失败：available_balance 不是数字")
          if (kind === "string" && !decimalShaped(rawAvailable)) throw new Error("余额查询失败：available_balance 不是数字")
          const availableN = Number(rawAvailable)
          if (!readable(availableN)) throw new Error("余额查询失败：available_balance 不是数字")
          // a balance is not a debt: the server's reversal direction can put it
          // below zero, and "-5 credits available" is not a thing the card can show
          const available = Math.max(0, yin(availableN))
          // the balance parsed: this site is one this token could be read
          // from, and only now is it worth remembering
          rememberSite(token, profile)

          // the ledger only adds the day's numbers; the balance is already
          // read and is what the card exists to show. Everything below is in
          // this try so a ledger that times out, is refused, or answers a body
          // we cannot read leaves the balance on the card instead of taking it
          // off with the day's numbers (the next poll reads the ledger again).
          // A 401 is the one failure that is about the sign-in rather than the
          // read: it still goes to the outer catch, and the account is signed
          // out over it.
          // The card is built into `card` and answered after the write-back:
          // the write used to sit inside this try, where its own throw (an
          // unreadable sign-in field, a failing host store) was caught as "the
          // ledger failed" and replaced a day's line that had already been
          // computed with that throw's message ("site trap · 余额 12.5").
          let card
          try {
            // a cancel that landed while the balance was read stops the walk
            // here: the ledger is the expensive half (a page, then the pages
            // after it), and the answer it would feed is already discarded.
            // Thrown into the catch below, the balance that was read still
            // answers, with the cancel said in place of the day's numbers.
            if (cancelled()) throw stop()
            const tx = await json(profile.site, token, `${TXNS}?page=1&page_size=${PAGE_SIZE}`, deadline, { signal: sig })
            gate(profile, tx.res, tx.body, tx.parsed, token, "账单查询失败")

            const cardAt = Date.now()
            const day = todayCN(cardAt)
            const walked = await dayRows(profile, token, day, recordsOf(tx.body), deadline, tx.body, { signal: sig })
            let earned = 0
            let spent = 0
            let earliest = ""
            // whether the check-in's own grant credited today: the hint below
            // is about that grant, and neither a promotion nor a bind bonus is
            // one (the bind bonus counts in 领, but the claim is still ahead —
            // checkin.md says only the check-in's own grant counts)
            let dailySeen = false
            for (const r of walked.all) {
              // Only the two kinds that go into the card's numbers need an
              // amount. A row of a kind we do not sum is not counted either
              // way, and failing the whole card over its amount would turn a
              // ledger that grew a new kind (an expiry row, say) into "no
              // numbers at all" — the opposite of what the rule is for.
              if (onDay(r?.gmt_created, day)) {
                if (r?.type === "EARN") {
                  if (r?.rule_key === "daily_active") dailySeen = true
                  // "Claimed" means everything credited today, promotions
                  // included: the card asks "how much came in, how much was
                  // used", and excluding promotions would show "claimed 0" while
                  // the balance rose by 500. The credit the check-in reports is a
                  // different question (how much this check-in claimed), counting
                  // only the daily grants; the two numbers differing is each
                  // giving its own answer, not two ways of computing one number.
                  earned += amountOf(r)
                } else if (r?.type === "SPEND_CONFIRM") {
                  spent += amountOf(r)
                }
              }
              // The countdown ends when the soonest of the day's credits is
              // actually lost, so it reads every daily grant that is still
              // running — including yesterday's, which runs until 24 hours after
              // it landed and can expire before today's own grant does. Tying it
              // to today's rows alone pointed the countdown past a batch that
              // disappears sooner. A grant already expired cannot be "when the
              // credits run out" either.
              if (r?.type === "EARN" && DAILY_RULES.includes(r?.rule_key) && r?.expire_at) {
                const at = cnTime(r.expire_at)
                if (at && Date.parse(at) > Date.now() && (!earliest || at < earliest)) earliest = at
              }
            }

            // Not truncated at 100: magpie reads used > 100 as "overspent"
            // (host.js's "past 100 when overspent"). Today's credits being spent
            // up means nothing was claimed today and the balance is zero. The
            // lower bound is clamped to 0: refunds in the ledger are negative
            // SPEND_CONFIRM rows, and without the clamp the card would show a
            // "used -50 today / claimed 200" combination and a negative
            // percentage — the host clamps it itself; this is one more safety net.
            // summed in floating point: 0.1 + 0.2 is 0.30000000000000004, and it
            // would go into the card as written
            earned = yin(earned)
            spent = yin(spent)
            // The credit direction can also come out negative (reversals,
            // clawbacks). Without the clamp the card would write "claimed -50",
            // and a negative limit makes even less sense. Same for the spend
            // direction.
            const earnedToday = Math.max(0, earned)
            const usedToday = Math.max(0, spent)
            // When there is no credit today, the percentage's denominator becomes
            // "how much is in hand today" — what was used plus what remains. When
            // that denominator is 0 the old measure stands: only a depleted
            // balance counts as spent up. Otherwise the card would show the
            // combination used=0, used 348.5 today, claimed 0 — the progress bar
            // says nothing moved while the text says a lot was spent.
            //
            // Both numbers in the ledger passed readable(), yet the ratio can be
            // large enough to overflow to Infinity at ×10000; the host reads a
            // non-finite used as 0 (host.js's num accepts only finite numbers),
            // and so "almost all used up" was drawn as nothing having moved. When
            // the percentage cannot be computed it is handed to the host as "not
            // said" (used omitted = null), and the text line still states the
            // real amounts.
            const pct = (n, d) => {
              const v = Math.round((n / d) * 10000) / 100
              return Number.isFinite(v) ? v : null
            }
            // More used than claimed today, yet a balance remains: what was spent
            // is yesterday's not-yet-expired credits, not an overage. The
            // denominator switches to "how much is in hand today" then too —
            // otherwise, 250 claimed yesterday at 15:00, 250 claimed today, 300
            // used this morning, the card would draw a 120% overage beside a
            // balance of 200. An overage holds only when the balance is empty too.
            const used =
              earnedToday > 0 && (usedToday <= earnedToday || available === 0)
                ? pct(usedToday, earnedToday)
                : usedToday + available > 0
                  ? pct(usedToday, usedToday + available)
                  : 100

            // Before today's credits are claimed, put the window's target moment
            // on the card, so "claimed 0" does not look like something went wrong.
            //
            // The config is read only when the card actually needs the target:
            // after the day's grant has landed there is no hint to compute, and
            // this file read is the hook's only synchronous I/O — a poll every
            // few minutes per account should not pay for it to be thrown away.
            // "The day's grant" is the check-in's own (a daily rule), not any
            // EARN: a promotion hides nothing, and keying the hint on
            // earnedToday suppressed it on days whose only credit was one.
            const win = dailySeen ? null : windowIn(configDir)
            const ahead = win ? plan(win, token, day, cardAt) : null
            // the minute is Beijing's (minuteCN), while the card's reset time is
            // the machine's zone: say which one this is, or a reader elsewhere
            // takes it for their own clock.
            const hint = ahead && !ahead.due ? ` · ${clock(ahead.target)} 领取（北京时间）` : ""
            // A walk that could not finish leaves the two numbers a floor: the
            // ledger contradicted itself, or a page failed. Said on the card, so
            // they are not read as the day's whole truth.
            // the countdown's own scan can be cut short while the numbers are
            // whole (the page cap, the budget): then the earliest expiry seen is
            // a floor, not the answer, and the card says so rather than naming a
            // later time as if it were settled
            const part = (walked.complete ? "" : " · 账单未读完，数字偏低" + (walked.reason ? `（${walked.reason}）` : "")) + (walked.scanComplete || !earliest ? "" : " · 到期时间可能更早")

            // last, and awaited: the card must not be answered ahead of the
            // write (a poll answered before it would race the very retry this
            // exists for), while the reads above have already had the budget to
            // themselves. A cancel that landed after the walk has no reader for
            // the answer it would be written for, and the store lock the write
            // waits on is the one thing a cancel exists to avoid.
            card = {
              plan: profile.plan,
              user: nameText(cardName(token, auth), token),
              balance: `${available} 魔粒可用`,
              // a token refused on a courtesy page is refused: the numbers that
              // page was read for stand, and the card says what the next poll
              // would say anyway — the account needs signing in again
              ...(walked.refused ? { signIn: "expired" } : {}),
              windows: [
                {
                  name: "魔粒",
                  used,
                  display: `今日用 ${usedToday} / 领 ${earnedToday} · 余额 ${available}${hint}${part}`,
                  amount: usedToday,
                  limit: earnedToday,
                  unit: "魔粒",
                  // The host's contract says resetsAt is when the window
                  // resets, and runsOutAt is "when the soonest credits left
                  // in it are lost, apart from its reset". The daily grants'
                  // soonest expiry is the latter: sent as resetsAt it made
                  // magpie 0.1.5861 read the countdown as a reset that had
                  // already passed and stamp the card "expired window;
                  // current allowance unknown" from that minute on (measured
                  // 2026-12-07: reset Dec 7 10:03, not read since). There is
                  // no window reset to name — credits arrive daily and
                  // expire 24 h after they land — so no resetsAt is sent.
                  runsOutAt: earliest,
                  span: 86400,
                },
              ],
            }
          } catch (e) {
            // the ledger's failure is the day line's, not the card's: the
            // balance was read before it, and a card with the balance and the
            // reason beats an error with neither. A 401 is the sign-in's and
            // keeps going to the outer catch.
            if (signedOut(e)) throw e
            const why = cardText(whyOf(e), token) || "账单查询失败"
            card = {
              plan: profile.plan,
              user: nameText(cardName(token, auth), token),
              balance: `${available} 魔粒可用`,
              windows: [
                {
                  name: "魔粒",
                  // not said, not zero: the host reads a null used as "no
                  // percentage", and a 0 amount beside a 0 limit would draw a
                  // day that moved nothing
                  used: null,
                  display: `${why} · 余额 ${available}`,
                  amount: 0,
                  limit: 0,
                  unit: "魔粒",
                  // the countdown was not read, and the key is said so: a
                  // host merging window fields keeps a missing key, and the
                  // previous poll's runsOutAt would name a moment this read
                  // never proved
                  runsOutAt: "",
                  span: 86400,
                },
              ],
            }
          }
          // best-effort, and never a reason to lose either card: the write-back
          // reads the host's sign-in (its `site`, `accountId`, `key`) and
          // talks to the host's store; a throw from either must cost neither
          // the day's numbers nor the balance. A cancelled poll writes nothing
          // back: the answer is already discarded, and the store lock is the
          // cost a cancel is meant to spare.
          if (!cancelled()) {
            try {
              await rememberAccountFields(client, token, { name: names.get(token) ?? "", profile, probeDone: true }, auth, configDir, deadline, getAuth, cancelled)
            } catch {}
          }
          return card
        } catch (e) {
          return { error: cardText(whyOf(e), token) || "用量查询失败", signIn: signedOut(e) ? "expired" : "" }
        }
      }),
    },

    // Make the provider show up by name without registering any model: chat
    // still goes through the API-key modelscope preset in providers.json.
    async config(config) {
      // The host builds `{ provider: {}, ...userConfig }`, and the provider in
      // the user config overrides the default {}. When that is not an object (a
      // string an old version wrote, a hand-edited number), the `[profile.id] =`
      // below throws a TypeError, and the host only logs the config hook's
      // error — the plugin still appears, just without a name, and there is no
      // sign of what went wrong. `??=` guards only null/undefined, not "", 0, or
      // false; a container that cannot hold an id has nothing worth keeping, so
      // the whole thing is replaced. An array is one of them: `typeof []` is
      // "object", the entry written onto it is a non-index property, and a host
      // that round-trips its config through JSON drops it without a sign.
      if (!config || typeof config !== "object" || Array.isArray(config)) config = {}
      if (!config.provider || typeof config.provider !== "object" || Array.isArray(config.provider)) config.provider = {}
      // Keep the name the user has changed: magpie stores a provider's name in
      // providers.json, and this hook runs on every start — forcing the default
      // back would silently undo a rename made in the UI, the same rule as the
      // account-nickname one ("a user-named thing is left alone"). A value that
      // is not an object counts as none, and so does an entry that is an array
      // (`...["x"]` would put its index keys into the entry) — and a name of
      // nothing but blanks is a blank label, not a name.
      const kept = config.provider[ID]
      const was = kept && typeof kept === "object" && !Array.isArray(kept) ? kept : {}
      config.provider[ID] = {
        ...was,
        name: typeof was.name === "string" && was.name.trim() ? was.name : NAME,
      }
    },
  }
}


// testables is how the pure helpers the tests pin are reached without
// exporting them as functions: magpie's loader treats every exported function
// as a plugin entry (see windowOf above), but an object it skips. The tests
// are the only reader.
export const testables = { windowOf, todayCN, windowIn, keyBody, plan, streakOf, onDay, isDay, prevDay, cnTime, CN, INTL, sites, deferred, named, maskAll, cardText, nameText, hostText, awaitsSignIn, gate, json, monoNow, withMono, seamMerge, idOf, configPath, stateMax: STATE_MAX, aliasOf, recordsOf, cardName, rememberAccountFields, names }

export default MsmoliPlugin
