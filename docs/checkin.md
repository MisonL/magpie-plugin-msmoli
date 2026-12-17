# How the check-in works

ModelScope publishes no check-in endpoint. What it does have is a side effect:
`GET /api/v1/users/login/info` counts as a sign-in, and the first one of the
day grants `daily_active` 200 and `aliyun_bindlogin` 50. Repeating it the same
day grants nothing more.

A hook that just calls it can't tell "claimed now" from "claimed hours ago", so
this one reads the ledger around it:

```mermaid
flowchart LR
  A[Read today's EARN rows] -->|daily_active there, name known| D[done]
  A -->|daily_active there, name unknown| B
  A -->|not yet| B[Touch login/info]
  B --> C[Read the ledger again]
  C -->|grant not in the baseline| E[claimed]
  C -->|already claimed, no growth| D
  C -->|not claimed, nothing granted| F[look again in 30 min]
```

| Outcome | Meaning |
|---|---|
| `done` | already claimed today and this run saw nothing new: the day's total is the one read before the touch (a day whose touch finds a grant it did not have answers `claimed` instead) |
| `claimed` | a grant this run saw land that the baseline did not have — this ask's own touch, or one already on its way when an already-claimed day was touched for the name — with the amount; a row that was there before the touch is never counted as this run's |
| `inactive` | the sign-in went through but today's ledger shows no sign-in reward — credits that arrived for other reasons are not the check-in's grant; from noon on, checked once more 30 minutes later before it stands for the day |
| `failed` | nothing was claimed, including "not yet time" (see below) |

When the touch went through but the ledger still shows nothing, the plugin
asks magpie to look again half an hour later (`until`), once per account per
Beijing day — the promises are kept per account, at most 256 at a time (the
oldest dropped), and one given yesterday is not one given today. Before
Beijing noon magpie's own 30-minute re-ask already covers it.

A `done` or `claimed` also carries the streak: how many Beijing days in a row
the ledger shows a daily grant, today included. magpie prints it as
`3-day streak` beside the outcome. The ledger's `total` tells the plugin
whether one page is the whole ledger; when it is not — or is missing, or the
rows contradict it — and the run is still going at the oldest row, the next
page is read, up to eight. A total the rows account for is taken as the end
only when the page it came with had room to spare: a full page's total has
been seen to lag the ledger, so a ledger that ends exactly on a full page is
confirmed by one more read — an empty page confirms the number, a grant
behind it carries the run on. A run it could not follow to its end — a page
that fails, or one longer than those eight pages — is left unsaid rather than
printed short, because magpie shows any number it is given.

<details>
<summary><b>Endpoints and the ledger</b></summary>

Every request goes to the account's own site (`modelscope.cn` or
`modelscope.ai`) with `Cookie: m_session_id=ms-…`. A browser UA and a
`Referer` are enough; no CSRF token.

| Purpose | Path |
|---|---|
| Sign-in / check-in trigger | `GET /api/v1/users/login/info` |
| Balance | `GET /openapi/v1/magicubes/balance` |
| Ledger | `GET /openapi/v1/magicubes/transactions?page=1&page_size=50` |

The ledger's `type` has been seen as `EARN` and `SPEND_CONFIRM`; there is also
an `EXPIRE`, which the plugin ignores. Rows are aggregated per day, type,
`rule_key` and `model_tier`, with a `count` on each, and sorted newest first.
The ordering is what makes the first page enough in the common case: today's
rows always come first. A live account shows 3–7 rows a day, so a page reaches
back about a fortnight. A single day with more than 50 rows is followed onto
the next page (up to `DAY_PAGES` extra pages), and a walk that cannot finish is
answered with the numbers it saw and marked `未读完`. A check-in whose first
page is full and whose printed total merely equals that page's rows reads one
more page when the day's grant is not yet in hand — the total has been seen to
lag the ledger, and a grant on the page behind it is still the day's claim — so
a lagging total cannot settle a claimed day as `inactive`. The extra page is
read at most once per check-in read, and a page that answers it with itself
(the same rows again, or the same rows in another order) answers nothing: the
day stays open and the answer is `failed`, the outcome magpie retries. A grant
already on the first page is the answer itself, and the claim question costs
no extra read (the streak walk above may still confirm a ledger that ends
exactly on a full page). Asking for a bigger page doesn't help: the server
answers `page_size=200` with 50.

The ledger's own constants matter too: a grant's expiry is the `expire_at`
each row carries, and the plugin reads that field (never `expire_days`). The
countdown scan reads yesterday as the window a still-running grant can come
from: a grant from the day before yesterday has expired.
A row counts as the day's check-in grant by `rule_key` (`daily_active`, plus
`aliyun_bindlogin` in `DAILY_RULES`); other `EARN` rules (promotions, binds)
are credit the card counts but never the claim.

</details>

## When it claims: the check-in window

The claim waits until a time of day, by default an account's own minute in
**08:30–10:00 Beijing time**, picked from a hash of the day and the account so
it doesn't move between retries. The traffic looks like a person opening the
site in the morning, not a script at midnight. The times this plugin itself
names say **北京时间** — the day ModelScope grants in is Beijing's wherever
magpie's own clock is — while times magpie adds around them (a window's reset)
are in the machine's zone.

Waiting costs nothing: daily grants expire **24 hours after they land**, so
claiming at 9am leaves the credits good until 9am tomorrow.

Set the window in `msmoli.json` in magpie's own folder (`~/.config/magpie` for
an installed magpie, the data folder for a portable one). The file is read on
every check-in ask (and by a usage read only while the day's check-in grant
has not landed yet — a promotion or another rule's credit does not count), so
changes apply without restarting magpie.

```json
{ "checkinWindow": ["08:30", "10:00"] }
```

| Value | Effect |
|---|---|
| `["08:30", "10:00"]` or `"08:30-10:00"` | claim inside that window |
| `["09:00"]` or `"09:00"` | claim at 09:00 (the claim lands on the host's first ask at or after that minute — up to half an hour later) |
| `["13:00-15:00"]` | a one-element list holding the whole window: the same as `"13:00-15:00"` |
| `false`, `"off"`, `"no"` | no window; claim whenever magpie asks |
| an unusable value (an end at or before the start, or not a clock time) — a hand-written equal pair falls back here too, so write a single bound to name that minute | falls back to the default |
| an end past **23:00** | capped at 23:00; a window entirely past it falls back to the default. An end written as **24:00** is midnight and is capped the same way (`22:00-24:00` claims between 22:00 and 23:00). A bound written alone as **24:00** claims at 23:00 too; a lone bound already past the cap (`23:30`) still falls back to the default. A bound written alone at 23:00 claims at 23:00 (the host asks at the top of the hour), and so does a window the cap truncates onto its own start (23:00–23:30); a failed ask at 23:00 is re-asked at 23:30, still inside the same Beijing day |
| a half-written file or one that is not an object | the default window; the file is left alone |
| a file that exists but cannot be read (a folder, a named pipe, a socket, no permission, past 4 MiB) | read as `"off"`: claim on the next ask, never wait on it |

<details>
<summary><b>Why "failed" before the window, and why the 23:00 cap</b></summary>

magpie asks once when the Beijing day turns, then every 30 minutes: always
after a `failed`, and after a `done`/`inactive`/`ineligible` only until Beijing
noon. So before the window's moment the plugin answers `failed` with the time
it will run, and sends **no request at all**. `failed` is the one outcome that
guarantees a re-ask.

What that costs, since a plugin has no other way to defer: until the claim
runs, the card shows a red dot and magpie's "check-in failed; tries again
later" wording, under the line
`09:56 后自动领取（北京时间，magpie 每半小时问一次，无需操作）`.
Each such ask rewrites `plugin-checkin.json`, and `magpie accounts checkin` run
in that period exits non-zero. Turning the window off removes all three.

**Check in now** (Settings → Usage → Plugins) does not claim early either: the
plugin cannot tell a manual press from the host's half-hourly ask — both reach
it through the same `auth.checkin` call — so before the target minute it
answers the same line. After the target, the button claims like any ask.

How long it lasts depends on when magpie next asks. On a measured day the
target was 09:01, magpie asked at 09:00:57 (three seconds early, so `failed`),
and the claim landed on the next ask at 09:31. That is also why the card names
the time and the cadence instead of a countdown: the line stays up for half an
hour, so a countdown ("in about 8 minutes") would be wrong for most of that time.

The cap: magpie's asks run on a 30-minute phase of their own, so the first ask
after a target can be up to half an hour late, and the retry after a failure
half an hour after that. Both have to land on the same day, or the day's
credits are lost. Ending the window at 23:00 leaves every target that room.

</details>

## Upstream

magpie gives a plugin no timer, no clock, and no say in when it is called:
`auth.checkin(getAuth, info)` returns an outcome and the host decides when to
ask again. Everything above works within that contract.
[yetone/magpie#3245](https://github.com/yetone/magpie/issues/3245) proposes
timers and `recheck` for plugins.

Two consequences of the missing timer: a target that falls while the machine
is asleep is claimed on the first ask after it wakes (the day is lost only if
that is past midnight), and the plugin cannot retry on its own between asks.

[Back to README](../README.md)
