# Scope and limits

The terms and risks are in
[Purpose, responsibility, and risk](risk.md#purpose-responsibility-and-risk).

- **Requests per day.** A check-in is three requests (ledger, touch, ledger);
  a day already claimed answers `done` in one ledger read when the nickname
  is known, and otherwise touches (the touch is how the name is read) and
  reads the ledger once more — a grant already on its way can land with that
  touch, and the answer is then `claimed` with the growth, not `done`; an
  unclaimed day whose ledger hasn't caught up takes four. A run longer than
  one ledger page adds one read per page walked back — seven more at most, so
  eight pages with the one the check-in already read (`STREAK_PAGES`) — only
  while the streak is still going at the oldest row; a ledger that ends
  exactly on a full page adds one confirming read for the streak. A day
  whose own rows fill a page (a busy account) reads the next page too, up to
  four more (`DAY_PAGES`), for both the check-in and the card. Asks before the window send
  nothing. A usage read is two requests and never touches the sign-in
  endpoint, so menu-bar polling cannot turn into check-ins.
- **International accounts cost one extra 401 per token, per process**, and
  that 401 is on the first read that does not already know the site: the
  sign-in's `site` field saves it after a restart, so an international usage
  read is three requests the first time (domestic 401, balance, ledger) and two
  after that. A domestic account costs nothing extra. A remembered site that
  401s drops the memory and probes again; one that times out or answers
  nothing usable is asked no more than the other site, so a dead link costs
  the 8-second request timeout, not the whole budget.
- **Time limits.** Every request gives up after 8 seconds, body included, and a
  body is read to at most 256 KiB. A whole check-in gives up after 25 seconds
  and a usage read after 18, because magpie runs every provider's check-ins
  under one two-minute budget. The extent counted against each hook is its
  largest wall-clock reading since it began (a high-water mark that restarts
  only when no other hook is running): rolling that clock back — an NTP step,
  a VM resume — keeps every later reading below the mark, so the countdown
  never rewinds and no request gets its time back. While the wall clock sits
  below the mark the countdown stands still, so real time spent in a rollback
  window is not counted against the budget (a forward step, by contrast, only
  ever shortens what remains); the requests a hook may still send stay
  bounded either way. Jumps are not smoothed or detected. A hook
  cut short answers `failed`, the host retries in half an hour, and the retry
  reads the ledger first, so nothing is lost.
- **What a 401 or a 403 says.** A 401 marks the sign-in expired only when it
  reads as the site refusing the token — an HTTP 401 in the site's own words
  ("unauthorized", an invalid or expired token, a refusal in Chinese
  ("请先登录", "登录状态已失效"), an empty JSON object), or a 200 envelope
  whose `Code`/`code` is 401 — and never when it names the path instead
  ("proxy authentication required", a gateway's page, a bodyless 401). The
  mark is carried on a usage read (`signIn`), which magpie keeps. A
  check-in's answer carries it too, and the current host reads it
  (`["expired", "kept", "renewed"].includes(r.signIn)`); an older host a user
  has not updated drops it, so when the refusal arrives there the message
  says it as well ("但登录已失效（HTTP 401），请重新登录"). A 403 is reported
  as ModelScope's risk control only when it carries ModelScope's shape; a
  proxy's 403 page is reported as an ordinary refusal. A sign-in that was
  refused after the day's credits landed reports the expiry but keeps the
  day's answer.
- **A body it doesn't understand is not read as zero.** A missing `data`, a
  list where an object belongs, a missing or non-numeric `available_balance`:
  a balance like that is a failure with its reason, because "0 魔粒可用"
  would be a definite and false answer. A *ledger* that fails is the day
  line's problem, not the card's: the balance was read before it and stays on
  the card, the line carries the failure's own words
  (`账单查询失败：… · 余额 100`), today's numbers are "not said" (no window
  percentage) rather than 0, and the next poll reads the ledger again. A 401
  is the sign-in's, and still answers expired. Server text (a message, a
  grant's title) has any key in it masked before it reaches the card or the
  log.
- `MAGPIE_MSMOLI_CONFIG` overrides the config file's path. An absolute path
  only: a relative one would be resolved against whatever folder magpie was
  started in, so it is ignored.
- The other 170 credits a day (liking items, posting AIGC works and models) have
  no API and would mean driving the web UI. This plugin doesn't touch them.

[Back to README](../README.md)
