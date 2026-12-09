# What credits are

ModelScope's API-Inference is free, paid in credits:

| Grant | Amount | Expires |
|---|---|---|
| Sign-in, per day | 200 | 24 hours |
| Aliyun account bound, per day | 50 | 24 hours |
| Email / profile / homepage completed | 50 each | 90 days, once |

Daily grants last **24 hours only** and do not accumulate: what you don't
spend today is gone. A flagship model costs 2 credits per call (mainstream 1,
lightweight 0.5), so the daily 250 is roughly 125 calls.

The day's numbers come from the ledger, which a busy account can spread over
several pages. When a page cannot be read (a 5xx, a budget already gone), the
card does not present a floor as a fact: its line ends with
`账单未读完，数字偏低`. A check-in in that state does not read "no grant" into
a ledger it could not finish either — it answers `failed` and the host retries
in half an hour. A day the ledger already shows claimed is the exception: the
claim is a fact and there is nothing to claim, so an incomplete day answers
`done` with that floor and the same note.

[Back to README](../README.md)
