<div align="center">

# magpie-plugin-msmoli

**ModelScope daily credits, claimed for you every day.**

A [magpie](https://github.com/yetone/magpie) plugin that checks in to
ModelScope once a day and puts the balance and today's spend on the
account's usage card. Works with both **modelscope.cn** and **modelscope.ai**.

[![npm](https://img.shields.io/npm/v/magpie-plugin-msmoli?color=cb3837&logo=npm)](https://www.npmjs.com/package/magpie-plugin-msmoli)
[![tests](https://github.com/MisonL/magpie-plugin-msmoli/actions/workflows/test.yml/badge.svg)](https://github.com/MisonL/magpie-plugin-msmoli/actions/workflows/test.yml)
[![license](https://img.shields.io/npm/l/magpie-plugin-msmoli?color=blue)](LICENSE)

</div>

> [!WARNING]
> ModelScope has no check-in API. This plugin earns the daily grant by
> making a website sign-in happen, which ModelScope's terms may treat as
> abuse. **Read [Purpose, responsibility, and risk](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/docs/risk.md)
> before you install it.**

```
● msmoli  API key …a1b2 · 魔搭社区          魔粒 1%  (今日用 2 / 领 250 · 余额 249.5)
● msmoli  Mison · 魔搭社区（国际版）        魔粒 0%  (今日用 0 / 领 300 · 余额 300)
```

Before the check-in runs, the line ends with when it will:
`今日用 0 / 领 0 · 余额 300 · 09:56 领取（北京时间）`. Credit of another kind
(a promotion, a bind bonus already on the ledger) still shows in 领. The hint
is there only before that minute: once it has passed — or once the ledger
shows the check-in's own grant — the line drops it, and the claim lands on
magpie's next ask.

## Contents

- [Features](#features)
- [Quick start](#quick-start)
- [Documentation](#documentation)
- [License](#license)

## Features

| Feature | What it does |
|---|---|
| **Daily check-in** | Claims the 200 + 50 daily grant once per Beijing day, per account |
| **Usage card** | Balance, today's spend and earnings, and when the soonest credits expire |
| **Two sites, one card** | modelscope.cn and modelscope.ai accounts side by side; each token's site is found automatically |
| **Check-in window** | Claims at an account's own minute in a configurable window (default 08:30–10:00) |
| **Token stays put** | Lives only in magpie's `plugin-auth.json`; masked in every message the plugin or its CLI prints |
| **Sync CLI** | Copies the key you already gave magpie's ModelScope preset into the plugin |

## Quick start

```bash
magpie plugin add magpie-plugin-msmoli
printf 'ms-your-token\n' | magpie plugin login msmoli
```

Then turn the check-in on: **Settings → Usage → Plugins → `msmoli`**.

Get the token from your site's access-token page:
[modelscope.cn](https://modelscope.cn/my/myaccesstoken) ·
[modelscope.ai](https://modelscope.ai/my/myaccesstoken).

Full install, key sync, accounts, and the masking scope are in
[the install guide](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/docs/install.md).

## Documentation

| Topic | Document |
|---|---|
| What credits are | [docs/credits.md](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/docs/credits.md) |
| Purpose, responsibility, and risk | [docs/risk.md](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/docs/risk.md) |
| Install | [docs/install.md](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/docs/install.md) |
| Accounts and sites | [docs/accounts.md](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/docs/accounts.md) |
| How the check-in works | [docs/checkin.md](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/docs/checkin.md) |
| Why its own provider, with no models | [docs/provider.md](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/docs/provider.md) |
| Privacy | [docs/privacy.md](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/docs/privacy.md) |
| Scope and limits | [docs/scope.md](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/docs/scope.md) |
| Troubleshooting | [docs/troubleshooting.md](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/docs/troubleshooting.md) |
| Changelog | [CHANGELOG.md](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/CHANGELOG.md) |

These pages track `main`, which can be newer than the tagged release
npm ships; the changelog says what is in each release.

## License

[MIT](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/LICENSE).
Contributions welcome; see
[CONTRIBUTING.md](https://github.com/MisonL/magpie-plugin-msmoli/blob/main/CONTRIBUTING.md).
