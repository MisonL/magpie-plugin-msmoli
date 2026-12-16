# Install

You need magpie itself (<https://usemagpie.ai>). On macOS, `magpie --version`
tells you whether it is on `PATH`; if not, use the app's full path,
`/Applications/magpie.app/Contents/MacOS/magpie`.

The plugin relies on the host's plugin API — the account scope a check-in and
a usage read run in, the provider argument `auth.checkin` is handed, the
`input.directory` the plugin's own folder comes from, and `auth.set` writing
back into the same account. It is checked against **magpie 0.1.6012**; an older
host may lack part of that contract.

Pick one of three ways. They all end the same: an `msmoli` row under
**Settings → Usage → Plugins**. The sign-in is kept per provider id, not per
folder, so switching between them (or moving a clone) keeps the token.

<table>
<tr><th>From npm (recommended)</th><th>From GitHub</th><th>From a clone</th></tr>
<tr valign="top">
<td>

```bash
magpie plugin add \
  magpie-plugin-msmoli
```

`magpie plugin update` follows npm releases.

</td>
<td>

```bash
magpie plugin add \
  github:MisonL/magpie-plugin-msmoli
```

Installed into magpie's plugin folder; updates with `magpie plugin update`.

</td>
<td>

```bash
git clone https://github.com/MisonL/magpie-plugin-msmoli.git
cd magpie-plugin-msmoli
magpie plugin add "$PWD"
```

Referenced in place: it loads only while the folder exists. Update by pulling.

</td>
</tr>
</table>

Then sign in and turn the check-in on:

```bash
printf 'ms-your-token\n' | magpie plugin login msmoli
```

The switch is **Settings → Usage → Plugins → `msmoli`**, or `settings.json` in
magpie's own folder (`~/.config/magpie` for an installed magpie):

```json
{ "pluginCheckins": { "msmoli": true } }
```

One more optional step. The Providers row reads **未暴露模型 / no models
exposed** — accurate (the plugin registers no models) but it reads like
something failed. Say it serves none on purpose, and the row reads **仅看用量
/ usage only**:

```bash
magpie provider models msmoli none
```

The same `ms-` token is both the inference `Authorization: Bearer` and the web
session cookie, so nothing else needs configuring.

## Already use ModelScope for chat? Sync that key

If you added ModelScope to magpie earlier for chat, its key is already in
`providers.json`. The bundled CLI logs the same token into the plugin:

```bash
npx magpie-plugin-msmoli --status      # see both sides, change nothing; exits 0 when there is nothing to do, 1 when the plan would run or is refused
npx magpie-plugin-msmoli --to-plugin   # copy the preset's key into the plugin
```

A usage error (an unknown flag, a missing value) also exits 1, with the reason
on stderr; the exit code does not separate it from a refused plan. A Ctrl-C
during a magpie command does not stop that command: it runs synchronously and
finishes on its own, then the tool exits 130/143 with a note, and `--status`
afterwards says whether the write landed. There is no `--json`; the output is
for a person.

From a GitHub install, run magpie's own copy instead. magpie keeps its files
under `$XDG_CONFIG_HOME/magpie` when that variable holds an absolute path (a
relative value is ignored, the same as unset; the installed default is
`~/.config/magpie`), so resolve the folder rather than hardcoding one:

```bash
cfg="${XDG_CONFIG_HOME:-$HOME/.config}"
# a relative value is ignored, exactly as magpie ignores it
case "$cfg" in /* | [A-Za-z]:[\\/]*) ;; *) cfg="$HOME/.config" ;; esac
node "$cfg/magpie/plugins/node_modules/magpie-plugin-msmoli/bin/sync.mjs"
```

From a clone, run `./bin/sync.mjs` (or `node bin/sync.mjs` on Windows and
WSL). npm 12 blocks `npx github:…` by default, so don't start from that.

`npx`, `magpie plugin add magpie-plugin-msmoli` and `magpie plugin update` all
follow the npm package. The current release is **0.3.0**: one provider for
both sites, the row-level ledger dedupe, the chunked-echo masking, and the
budgets this document describes. Everything merged to `main` after the 0.3.0
tag — the masking fixes this document's later sections describe — is in a
clone and in the next release, not in that package yet; `magpie plugin update`
moves you when that release lands.

If you are on **0.2.0**, that version ships an older `bin/sync.mjs` with both
directions, but it keeps the international site in a second provider and
predates this round of fixes. Upgrading is two things: `magpie plugin update`
replaces the plugin magpie loads (the copy under
`$cfg/magpie/plugins/node_modules/`), and `npm i -g magpie-plugin-msmoli@latest`
only replaces a global CLI you run by hand — it does not change what magpie
loads. Run the first to get the single-provider layout, the row-level ledger
dedupe and the chunked-echo masking this document's earlier sections describe;
the masking fixes in its later sections are after the 0.3.0 tag and arrive in
the next release.

It syncs the **domestic site only**: the built-in preset it reads is the
`modelscope.cn` one. Sign an international account in by hand.

| Flag | What it does |
|---|---|
| `--status` | Report both sides and the plan; write nothing. Exit code 0 when there is nothing to do, 1 when the plan would run (or is refused) |
| `--to-plugin` | Log the preset's key into the plugin |
| `--to-preset` | The other way round; a preset that already holds a different key needs `--force` |
| `--force` | Replace a single existing plugin account whose key differs |
| `--from <id>` | Pick the preset when more than one provider could be it |
| `--dry-run` | Print the commands its direction (`--to-plugin` / `--to-preset`) would run, masked, without running them or writing anything; no magpie binary needed. Without a direction it prints both sides' status and the `--to-plugin` plan, as a bare run does, and executes nothing. Exits 0 whether or not there is work — the verdict belongs to `--status`, which exits 1 when there is something to run. A plan it refuses for its own reason (a mismatched key) still exits 1: the refusal is the answer. A `--magpie` that names a folder is refused before any mode runs — `--dry-run` and `--status` included — and exits 1, because a folder is not a program. The check that asks the binary where it would write still runs only when a command would actually run, so a dry run makes no such check |
| `--dir <folder>` | Where magpie's config is (a portable install's `data` folder) |
| `--magpie <path>` | Path to the magpie binary; a bare `magpie` is refused |
| `--version`, `-v` | Print the version (read from the package's own `package.json`) |
| `--help`, `-h` | Print the usage summary |

<details>
<summary><b>How the CLI keeps your config and your token safe</b></summary>

- **It never writes magpie's files itself.** It reads them directly, and every
  write goes through magpie's own CLI (`magpie plugin login`,
  `magpie plugin logout`, `magpie provider key`).
- **`--to-preset` puts the token in one child command's argument list.**
  `magpie provider key` takes the key as a positional argument, so while that
  one command runs the token is visible in the process table (`ps`) of the
  same machine. The CLI masks everything it prints; the operating system's
  process list is not something it can mask. `--to-plugin` is not affected —
  the token reaches `magpie plugin login` over stdin. Run `--to-preset` on a
  machine you trust, or use `--to-plugin` when that window matters.
- **A preset with no key is filled without `--force`, in either direction.**
  There is nothing to overwrite; `--force` is for replacing a different key
  that chat may be using.
- **A `--force`/`--to-plugin` can be undone by a check-in's write-back.** The
  store has no compare-and-set: if the CLI's `login` lands while a check-in
  hook is between its fresh read and its write, the hook's write carries the
  old token back. magpie keeps the store it replaced in
  `plugin-auth.json.bak`, and `--status` shows both sides — run it after a
  check-in that overlapped with a sync.
- **It never adds a second account by accident.** Same key on both sides: it
  changes nothing. Different keys: it refuses, because a second `login` would
  add an account. `--force` replaces only when exactly one account exists.
- **It reads and writes the same magpie.** `--dir` says where to read; magpie's
  CLI has no such flag, so a write always lands in the binary's own folder. If
  `--dir` and `--magpie` name different places, it stops before writing.
  "Different" means different folders, not different strings: a trailing
  slash, `/private/tmp` vs `/tmp` on a Mac, and `data/.` all count as the same.
- **`--magpie` must be a path.** A bare `magpie` resolves through `PATH`, and
  the first `magpie` on it would be handed the token.
- **A wrapper script can still change the folder from inside.** The folder
  check resolves a launcher statically; one that exports a different
  `XDG_CONFIG_HOME` before starting magpie writes into that folder instead.
  The read-back after the write catches it (exit 1, the note names the
  launcher), and magpie keeps the store it replaced as
  `plugin-auth.json.bak`.
- **A value flag given twice is refused**, not silently last-wins.
  `--dir=<folder>` is read as well.
- **The token is masked in everything it prints, failures included.** That
  covers magpie's own output, and keys of other shapes too: GitHub and Slack
  tokens, AWS secrets, UUIDs, hex digests, base64 bodies (their padding a
  single `=` included). A connection string's
  password (`scheme://user:password@host`) and a `PASSWORD=`/`PASSWD=`
  assignment are masked at the value, a long base64 body is masked whole on the
  terminal, and a lowercase run of 32 or more characters with no word's vowel
  share is treated as a key. A key with a space,
  newline or invisible character pasted into it is still masked whole, and so
  is one printed another way: upper-cased, in full-width characters, or broken
  into short groups (`ms-01234 56789abc …`), and so is a vendor key cut the
  same way (`ghp_ 1234 AbCd 5678 …`, `sk-a nt-a pi03 …`, one character per
  word, `AKIAIOSF ODNN7EXA MPLE`) — the words are judged as one key joined
  back up. A value that starts like a path keeps its shape, and only the
  key-like part inside it is masked, so `--dir /tmp/ghp_16C7…` still names the
  folder. A key a display wrote as the path's own segments (`/keys/
  wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY`) is read whole once its segments
  join into one key, and the folders around it stay as written; the same holds
  when the display inserted the separators at every eighth character
  (`/keys/sk-ant-a/pi03-AbC/…`, `C:\keys\SG.AbCd1\…`) and when a bare middot
  or bullet cuts the key inside one word (`ark-AbCd1234·EfGh5678…`,
  `AbCd1234+/Ef·Gh5678…`) — the terminal masks the joined key whole. What the
  masking cannot know: a key typed into an argument the CLI does not know, a
  key already truncated inside a path segment (`/keys/sk-ant-…`), a run of
  words that reads as prose as well as as a key, a page of more than 4 096
  pieces joined across spaces (each word is still judged on its own), and a
  key the display
  case-flipped (`wjalrxutnfemi/…`), which is a different string and is left as
  text. A digest cut into short groups by a
  display's mark is one key and is masked whole (`9f8e:7d6c:5b4a:8a39:0172:6c5e:4d3b:2a10`
  becomes `9f8e…2a10`; it is read as such when the groups make one hex run the
  display cut — a value that already carries a `…` of its own was masked once
  and is left as it is), while a
  serial or order number — a short prefix and nothing but digit groups,
  written with `-` or `_` (`ORD-20261130-001234`) — is left as text.

</details>

[Back to README](../README.md)
