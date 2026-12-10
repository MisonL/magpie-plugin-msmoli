# Troubleshooting

| Symptom | Fix |
|---|---|
| `没有登录信息，请先登录` | `printf 'ms-token\n' \| magpie plugin login msmoli` |
| No credit window on the card, or no check-in | Restart magpie; the plugin host caches. |
| `failed` with HTTP 401 | The token was revoked, or belongs to the other site; `modelscope.cn` and `modelscope.ai` don't share tokens. When both sites refused the token in ModelScope's own words, the message names them (任一站点), and the next usage read marks the sign-in expired — magpie then shows the account as needing a new sign-in. The check-in's own answer cannot do that: magpie reads only its outcome, credit, streak, message and time, so the card there carries the same words in the message. When only a proxy or gateway answered 401, the message names the response as not ModelScope's (响应不是魔搭的; a 401 that carried no body at all reads 响应不是 JSON instead) and the sign-in is left alone. When the key is spelled like a URL or a path, the message says so first — check the field, not the sign-in. Make a new token there and sign in again. |
| `failed` with HTTP 403, message says 被魔搭风控拒绝 | ModelScope's risk control refused the request; the token is fine. A check-in is asked again in 30 minutes; a usage read shows the 403 on the card until the next poll. |
| `failed` with HTTP 403, message says 响应不是魔搭的 | The 403 is not ModelScope's — a proxy, a gateway or a captive portal answered in its own words. The token is not the problem: check the proxy/VPN the request goes through. |
| Before the window: failed, with `09:56 后自动领取（北京时间，magpie 每半小时问一次，无需操作）` | Expected. See [When it claims](checkin.md#when-it-claims-the-check-in-window). |
| Check in now before the target minute answers failed with the same line | Expected. A manual press and the host's half-hourly ask reach the plugin the same way, so only the target minute starts the claim. |
| Always `inactive` | The sign-in works but today's ledger shows no sign-in reward: the account may not be eligible, the grant hasn't been written yet, or credits arrived for something else (usage rewards are not the check-in's grant). Before noon magpie re-asks every 30 minutes; from noon the plugin checks once more ("半小时后再核对一次"), and the second `inactive` stands once that half hour has passed — an earlier ask (a manual *Check in now*) gets the same promise instead of settling the day, since after noon the host stops re-asking on its own. That one deferral is kept in memory, so a restarted magpie can offer it once more the same afternoon. |
| Chat through the `modelscope` preset answers `429 insufficient balance` | The day's 250 credits are spent (~125 flagship calls). Not this plugin: it registers no models. See the tip under [Why its own provider](provider.md#why-its-own-provider-with-no-models). |
| Two accounts with the same nickname, and only one checks in | magpie before 2026-10-20 kept check-ins per display name. Update magpie (fixed in magpie-community/plugins#254). |
| Edits to a clone do nothing | Path plugins are referenced in place; restart magpie. |
| `magpie plugin list` says `msmoli` is "served by" one of two copies | It was installed two ways. Remove one with `magpie plugin rm github:MisonL/magpie-plugin-msmoli` or `magpie plugin rm <path>`. The alias is filed with the package it was set against, so you may need to set it again. |

[Back to README](../README.md)
