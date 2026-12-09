# Purpose, responsibility, and risk

**What it is for.** A personal utility: it claims the daily credit grant of the
ModelScope account *you* sign in, and does nothing else. It is not an
official ModelScope product; it is not affiliated with ModelScope, Alibaba or
magpie, and it collects nothing about you. The token stays in magpie's own
`plugin-auth.json`, and requests go only to ModelScope's own sites: the
account's site (`modelscope.cn` or `modelscope.ai`) — after one probe of
`modelscope.cn` when the account's site has not been recorded yet, where a
token of the other site simply meets a 401.

**The risk you are taking.** ModelScope has no check-in endpoint. The daily
grant exists for a *real* website sign-in, and this plugin obtains it by
calling `login/info` with the browser's session cookie — normally a single
call claims the day, and a day that granted nothing is touched again on the
host's half-hourly retries until it is settled: a script posing as the
browser, not a button the official client offers. ModelScope's
user agreement forbids plugins that interfere with the service (4.1.2(1)) and
point farming with third-party tools (4.1.2(5)), and lets the platform freeze a
user's benefits or blacklist them for abuse (2.3.1 and the credit rules). An
account is real-name verified and often tied to Aliyun, so what is at stake is
the account, not the 250 credits that expire the same day. No account has been
reported frozen for running this, and no one can promise one never will be.
Whether to run it is a decision about your own account.

**Responsibility.** You are responsible for complying with ModelScope's terms
when you use this. The software is provided under the MIT licence, without
warranty of any kind; the maintainer is not liable for a suspended or frozen
account, lost credits, or anything else that follows from running it. See
[LICENSE](../LICENSE).

**Not in the magpie market, and it will not be submitted.** magpie's community
market declined to list this package for exactly the reason above
([plugins#714](https://github.com/magpie-community/plugins/pull/714)), and the
project has decided not to submit it again. It stays installable by name from
npm.

[Back to README](../README.md)
