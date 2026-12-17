# Accounts and sites

## The international site (modelscope.ai)

There is one provider, `msmoli`, and it serves both sites. Tokens are
site-specific (a `modelscope.cn` token answers 401 on `modelscope.ai`, and the
other way round), so the plugin works out each account's site from its token:

1. The first read goes to the domestic site.
2. A 401 sends it on to the international one, and so does a failure that is
   not an answer at all (a transport error, a proxy's page, a 5xx, a JSON 429):
   those say nothing about which site holds the token. The same is true of a
   *remembered* site that times out or answers with nothing usable (a 4xx as
   well as a 5xx): it is not the only site tried, the other one is asked
   within the same request budget. When both sites answer, a ModelScope-shaped
   403 (risk control) outranks every other failure however the sites were
   ordered; otherwise, when nothing else answers, the first answer is the one
   reported.
3. The answer is remembered for the rest of the process (the last 256 tokens
   seen, oldest evicted first), and an international
   one is also kept on the sign-in (`site`), so a restarted host goes straight
   there instead of paying the 401 again. A 401 from a remembered site drops
   it and the *other* site is asked — the sign-in may have been re-keyed with
   a token of the other site, and the site that just refused the token is not
   worth a second request.

The card's plan line tells you which site an account is on (`魔搭社区` or
`魔搭社区（国际版）`), and a 401 names the site that refused (or 任一站点 when
both did).

To add an international account, sign in again with that site's token. It
lands under the same `msmoli` card:

```bash
printf 'ms-your-intl-token\n' | magpie plugin login msmoli
magpie accounts            # both accounts, each with its own credit window
```

If you are coming from 0.2.0, which kept the international site in a second
provider called `msmoli-intl`: that provider is gone, and the sign-in filed
under it is not read by this version. Sign in once more under `msmoli` with
the same token (the command above), and the card picks the account up. Aliases
set on the old `msmoli-intl` row belong to a provider this version no longer
has.

## More than one account

The plugin works per account, not per token. magpie keeps each signed-in token
under its own key (the first as `msmoli`, later ones as `msmoli#xxxxxx`) and
asks the check-in once per account. With two tokens:

- each account gets **its own target minute** that day (hashed from the day
  and that account's token), so they normally claim at different minutes;
- each account's check-in is recorded, retried and shown separately;
- the name read at check-in is cached per token, so one account's nickname
  never appears on another's row.

Three things worth knowing once there are two:

- Signing the **same token in twice** can leave two account rows: magpie folds
  a repeated sign-in into the first row only while neither row carries a name
  (host.js's `settle`), so once the nickname is there the second sign-in is a
  row of its own. Both are asked; the day's grant lands once, and the second
  answers `done`. Remove one in the editor to quiet it.
- Dropping **one account** of several: **Remove** on its row in the provider's
  editor, or `magpie accounts forget msmoli "<the account as its card shows
  it>"`. `magpie plugin logout msmoli` is the blunt one — it takes no account
  name, so it forgets the provider's whole sign-in.
- An **alias** is kept under the account's label of the moment (see [Account
  names](#account-names)). Remove an account and sign in again and the label
  resets to the key's tail, so an alias you set under the nickname re-attaches
  only once the next check-in writes the nickname back — or just set it again.

The check-in switch, the card and the window (`msmoli.json`) are per provider,
so one setting covers every account, whichever site it is from.

The daily grant belongs to the ModelScope account, not to the key: a second
token for the same ModelScope user gets `done` rather than another 250.

## Account names

The card names an account by its ModelScope nickname. An api-type sign-in has
no name, so the first check-in that runs writes the nickname back as
`accountId` on the same sign-in (the token is still stored once). Until then a
fresh install shows `API key …a1b2`. A day already settled is not re-claimed,
but the name is still worth a `login/info` read, so the nickname appears on
the first ask after the check-in window opens rather than with the next day's
claim (an ask before the window answers without sending anything, so there is
no read to carry the name).

To choose the name yourself, magpie's own alias wins:

```bash
magpie accounts alias msmoli "API key …a1b2" my-main
```

The second argument is the account as the card shows it *now*: the key's tail
before the first check-in, the nickname after. An account you have named is
left alone; the check-in never writes over your alias.

[Back to README](../README.md)
