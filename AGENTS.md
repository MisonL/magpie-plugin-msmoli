# AGENTS.md

Short map for agents working in this repository. The full rules are in
[CONTRIBUTING.md](CONTRIBUTING.md); this file only points at the parts that are
easy to get wrong.

## What this repository is

`magpie-plugin-msmoli` is a magpie plugin and npm package. This checkout is a
local fork used for the masking audit. Do not open an upstream pull request or
push to the upstream repository from here.

## Commands

Run the suite four ways; CI runs all of them:

```bash
npm test
npm run test:clock
MSMOLI_FAKE_NOW=1893456000000 node --test
bun test
```

`node tools/prepublish.mjs` is the release gate: the four modes above, the
gate's own checks, and the `npm pack` file list. Do not publish, tag, or bump
the version without an explicit request.

## Hard boundaries

- Never read or print real `~/.config/magpie/plugin-auth.json`,
  `providers.json`, `logins.json`, or real magpie gateway keys. Use synthetic
  low-entropy values in fixtures.
- Never start, stop, or restart magpie or a dev instance. Do not use
  `pkill`/`killall`; only touch processes you started yourself.
- No commit, push, tag, `npm version`, or `npm publish` unless the user asks.
- Do not change a gate floor or delete a test to make a check pass. Fix the
  behavior or explain why the check is wrong.
- CLI probes use a temporary directory and a fake launcher path, never the real
  `/Applications/magpie.app`.

## Masking contract

- `index.mjs` is the card door; `bin/sync.mjs` is the CLI door. A key that one
  door masks must be masked by the other, and prose that one keeps must stay
  readable in both.
- A leak is eight or more contiguous folded key characters outside a mask. A
  mask's own four-character ends are not a leak. The readers' own floor is ten
  (`MIN_ECHO`): a shorter piece of a secret is a coincidence more often than an
  echo, so a run cut into pieces of nine or fewer can leave them as written
  while the tests' eight-character window calls that a leak.
- Do not over-mask: source constants, prose, paths, and ordinary words stay as
  written. The current boundaries are listed in the install guide (`docs/install.md`) and
  in "Things that are deliberate" in CONTRIBUTING.
- A masking change needs a test that fails without it and passes with it. For
  parser changes, also check the main matrix, the extra-prefix matrix, and the
  wrapper/encoded probes described in CONTRIBUTING.

## Workflow

1. Read `git status` first. Existing untracked and modified files are the
   user's work; do not reset, clean, or revert them.
2. Make one change at a time. Keep behavior changes, refactors, and formatting
   separate.
3. Update README/docs or CONTRIBUTING when behavior changes; do not leave the docs
   describing the old behavior.
4. Run `npm test`, `bun test`, and `node tools/prepublish.mjs` before reporting
   completion. State what passed, what failed, and what was not covered.
5. Report findings with evidence: command output, test names, file and line
   references. Do not claim a result you did not verify.

## File map

- `index.mjs` — plugin hooks, card rendering, masking.
- `bin/sync.mjs` — `magpie-plugin-msmoli` CLI, its own masking door.
- `test/plugin.test.mjs`, `test/sync.test.mjs` — the two masking suites.
- `test/style.test.mjs` — the format guards (LF endings, no trailing whitespace,
  indentation) every JS/JSON/YAML file is held to.
- `test/gate.test.mjs`, `tools/gate-logic.mjs` — the release gate and its tests.
- `tools/prepublish.mjs` — the four-mode release gate.
- `tools/ticking-clock.mjs` — the reloadable clock the ticking-clock mode runs.
- `CHANGELOG.md` — release notes in Keep a Changelog form.
- `CONTRIBUTING.md` — architecture, deliberate behaviors, publishing rules.
- `README.md` — landing page, features, quick start, documentation index.
- `docs/` — the full manual (install, accounts, check-in, credits, provider, privacy, risk, scope, troubleshooting).
