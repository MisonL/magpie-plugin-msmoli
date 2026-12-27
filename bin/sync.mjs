#!/usr/bin/env node
// magpie-plugin-msmoli — sync the ModelScope token magpie already has to the
// check-in plugin, or the other way round.
//
// Why this tool exists: magpie's built-in ModelScope preset (providers.json)
// and this plugin's login state (plugin-auth.json) are two separate stores, so
// one ms- token has to be configured twice. This tool reads once, writes once,
// and never leaves the token in its output.
//
// Security boundaries (think these through before changing anything here):
// - It only reads magpie's two files; every write goes through magpie's own
//   CLI (provider key / plugin login), never by writing magpie's files
//   directly — locks, backups, .bak rollback and event notifications are all
//   magpie's business.
// - The token only travels over stdin and process arguments (that is the
//   provider key interface), and the log only shows a mask (first 4 + … + last
//   4, matching magpie's own display).
// - The host keys accounts by token: logging in again with the same token is
//   idempotent; a different token adds a second account; logout signs out
//   every account of that provider. So when the two sides differ, it refuses
//   to change anything by default, and only replaces with an explicit --force
//   and only one account in the plugin.

import { spawnSync } from "node:child_process"
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync, writeSync } from "node:fs"
import { homedir, platform } from "node:os"
import { dirname, isAbsolute, join, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ID = "msmoli"
const PRESET = "modelscope"
const HOST = "api-inference.modelscope.cn"
// the only site the built-in preset and the vendors this tool recognises serve
const CN_SITE = "https://modelscope.cn"
// the one other site the plugin itself records (its probe tries CN first and
// falls back here); any other non-CN value is a hand-edited file, and the
// messages below name it as such rather than calling every stranger 国际站
const INTL_SITE = "https://modelscope.ai"

// VERSION is what --version answers. Read from the package's own manifest so
// the two can never drift — a published tarball carries package.json beside
// bin/, and so does a clone. An unreadable manifest is not a reason to fail a
// version question: the answer is just unknown.
//
// The entry itself is resolved first: npm installs .bin entries as links, and a
// launcher that keeps the link (node --preserve-symlinks-main, which npx's
// shims do not always avoid) made the relative lookup resolve against the link
// rather than the package, and a package that declares its version answered
// "unknown". isMain already resolves the same way.
const VERSION = (() => {
  const here = fileURLToPath(import.meta.url)
  let manifest = new URL("../package.json", import.meta.url)
  try {
    manifest = pathToFileURL(join(dirname(realpathSync(here)), "..", "package.json"))
  } catch {
    // a path realpath cannot resolve is still a path the relative URL names
  }
  try {
    return JSON.parse(readFileSync(fileURLToPath(manifest), "utf8")).version ?? "unknown"
  } catch {
    return "unknown"
  }
})()

const USAGE = `magpie-plugin-msmoli — 把 magpie 里已有的 ModelScope 令牌同步给签到插件

用法：node bin/sync.mjs [选项]（发布到 npm 后也可 npx magpie-plugin-msmoli）

不带参数：显示两边状态，并把将要执行的动作写清楚；不改动任何东西。
  --to-plugin   把内置 ModelScope 预设的 key 登录给签到插件
  --to-preset   反向：把签到插件主账号的 key 写进内置预设（令牌经 magpie 的
                命令行参数传入，进程列表里可见）
  --force       两边令牌不同时也执行（会替换 / 先登出现有登录）
  --from <id>   内置侧只认 id 恰好为它的 provider（不给时先找 id/preset 为 modelscope 的，
                再找 chat 指向 api-inference.modelscope.cn 的自建 vendor）
  --dir <路径>  magpie 的配置目录（安装版是 ~/.config/magpie，便携版是它 data 目录）
  --magpie <路径>  magpie 可执行文件（默认找各平台的常见安装位置，不经 PATH）
  --status      只报告，不执行
  --dry-run     打印将要执行的命令，不执行
  -h, --help    这一页
  -v, --version 打印版本号
  --            选项到此为止（只有习惯加它的包装脚本会用得上；后面不能再跟选项）

令牌不会出现在输出里。写入一律走 magpie 自己的 CLI。`

function parseArgs(argv) {
  const out = { dir: "", magpie: "", from: "", to: "", force: false, dryRun: false, status: false, help: false, version: false }
  // help wins over everything else on the line: `--help --nope` and
  // `--nope --help` should show the page, not an error about --nope. Version
  // is the same courtesy one step down: it is how a packaged CLI answers
  // "which one am I running", and a stray argument beside it should not turn
  // that into an error.
  if (argv.includes("-h") || argv.includes("--help")) return { ...out, help: true }
  if (argv.includes("-v") || argv.includes("--version")) return { ...out, version: true }
  // A flag is not a value. `--dir --dry-run` would otherwise take "--dry-run"
  // as the folder and then fail somewhere far from the mistake, and
  // `--dir ""` would read as "not given" and silently fall back to the
  // machine's own magpie — writing a credential to a target nobody named.
  const take = (i, flag) => {
    const v = argv[i]
    // A single "-h" or "-x" is a flag too: `--dir -h` must not put "-h" in
    // the folder position and silently look there.
    if (v === undefined || v.trim() === "" || v.startsWith("-")) throw new Error(`缺少值：${flag} 后面要跟一个参数（--help 看用法）`)
    return v
  }
  // A value flag given twice is refused, as the two directions are: the
  // second silently winning dropped the first, and `--magpie A --magpie B`
  // wrote through B with nothing said. `--dir=x` is read as `--dir x`.
  const VALUE = { "--dir": "dir", "--magpie": "magpie", "--from": "from" }
  // hasOwn, not `VALUE[a]`: a plain object literal answers for "constructor",
  // "toString", "__proto__" and the rest of Object's own names, so those were
  // taken as value flags and silently accepted while every other unknown
  // argument was refused.
  const isValue = (k) => Object.hasOwn(VALUE, k)
  const seen = new Set()
  const set = (flag, v) => {
    if (seen.has(flag)) throw new Error(`${flag} 只能给一次（--help 看用法）`)
    seen.add(flag)
    out[VALUE[flag]] = v
  }
  let endOfOptions = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    // a bare "--" is the conventional end of the options, not an unknown
    // argument (a wrapper that always appends it failed here). There are no
    // positional arguments, so anything after it — a flag included — is
    // refused like any other unknown argument below.
    if (a === "--" && !endOfOptions) {
      endOfOptions = true
      continue
    }
    const eq = a.indexOf("=")
    const flag = eq > 0 ? a.slice(0, eq) : ""
    if (!endOfOptions && flag && isValue(flag)) {
      const v = a.slice(eq + 1)
      if (v.trim() === "" || v.startsWith("-")) throw new Error(`缺少值：${flag}= 后面要跟一个参数（--help 看用法）`)
      set(flag, v)
    } else if (!endOfOptions && isValue(a)) set(a, take(++i, a))
    else if (!endOfOptions && (a === "--to-plugin" || a === "--to-preset")) {
      // When both directions are given, the later one silently wins and the
      // earlier is quietly dropped: saying so is better than picking one
      const want = a === "--to-plugin" ? "plugin" : "preset"
      if (out.to && out.to !== want) throw new Error("--to-plugin 与 --to-preset 只能给一个（--help 看用法）")
      out.to = want
    }
    else if (!endOfOptions && a === "--force") out.force = true
    else if (!endOfOptions && a === "--dry-run") out.dryRun = true
    else if (!endOfOptions && a === "--status") out.status = true
    else {
      // the argument echo is gated here, once: arg() masks a token-shaped
      // argument, and the message must not be read a second time by the
      // top-level catch's scrub — scrub joins "ms-access" with the prose
      // around it and masks a product name this path deliberately leaves as
      // written (pinned by "a two-space gap ends the key run")
      const shown = arg(a)
      throw Object.assign(new Error(`不认识的参数：${shown.trim() ? shown : "（空参数）"}（--help 看用法）`), { gated: true })
    }
  }
  return out
}

// ---- discovery: aligned with magpie's appdir. The portable build accepts a
// data/ folder or a .portable file beside the executable; the installed build
// accepts $XDG_CONFIG_HOME/magpie, otherwise ~/.config/magpie.

// safeHome answers "" when the home lookup cannot answer. win32's
// uv_os_homedir THROWS (ENOENT) with HOME and USERPROFILE empty; as a default
// parameter that exception fired before any function body ran, so even
// `--help` failed in that environment. No home is no install location.
// The reader is a parameter so the tests can hand it the throwing case
// without a real empty profile.
export const safeHome = (read = homedir) => {
  try {
    return read()
  } catch {
    return ""
  }
}

// binaryStamp is the identity of the program a run is about to execute: the
// path it resolves to and the file behind it. The checks above ask questions
// about a path, and the spawn later runs whatever is there at that moment; a
// same-user process that owns the folder can swap a symlink between the two.
// Comparing the stamp right before the spawn narrows that window to the
// system call itself (closing it needs an open handle handed to the spawn,
// which Node does not offer).
export function binaryStamp(bin, real = realpathSync, stat = statSync) {
  if (typeof bin !== "string" || !bin) return null
  try {
    const path = real(bin)
    const st = stat(path)
    // dev/ino say which file it is; size and mtime say which content it is. An
    // in-place rewrite (a launcher's exec line edited, same inode) passes the
    // identity check alone, and the folder guard was decided from the old text.
    return { path, dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs }
  } catch {
    return null
  }
}
export function sameStamp(a, b) {
  return Boolean(
    a && b && a.path === b.path && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs,
  )
}
// stampOf is the stamp of the file the spawn will really run: on Windows a
// path without an extension runs as its .com or .exe (libuv's search, the
// same order runnable uses), so a stamp of the bare path is null and the
// pre-spawn check would be skipped.
export function stampOf(bin, os = platform(), stamp = binaryStamp) {
  const s = stamp(bin)
  if (s || os !== "win32" || /\.[^\\/.]+$/.test(bin)) return s
  for (const ext of [".com", ".exe"]) {
    const found = stamp(bin + ext)
    if (found) return found
  }
  return null
}

export function findMagpieBin({ env = process.env, os = platform(), exists = existsSync, home = safeHome() } = {}) {
  const cands = []
  if (os === "darwin") {
    cands.push(
      "/Applications/magpie.app/Contents/MacOS/magpie",
      "/Applications/Magpie.app/Contents/MacOS/magpie",
      "/opt/homebrew/bin/magpie",
      "/usr/local/bin/magpie",
      "/opt/local/bin/magpie",
      // a per-user install (Homebrew cask without sudo, a drag into
      // ~/Applications) was not a candidate, so the probe said "no magpie"
      // — but it sits after the system-wide paths: a stale bundle there must
      // not shadow the Homebrew install a package upgrade refreshed.
      ...(rooted(home, os)
        ? [
            join(home, "Applications", "magpie.app", "Contents", "MacOS", "magpie"),
            join(home, "Applications", "Magpie.app", "Contents", "MacOS", "magpie"),
          ]
        : []),
      ...(rooted(home, os) ? [join(home, ".local", "bin", "magpie")] : []),
    )
  } else if (os === "win32") {
    // a relative value ("." / "relative/dir") is no install location: the
    // candidate would sit under the working folder, and exists and spawn
    // both resolve it there — the same hazard rooted() closes for home
    if (rooted(env.LOCALAPPDATA, os)) cands.push(join(env.LOCALAPPDATA, "Programs", "magpie", "magpie.exe"))
    if (rooted(env.ProgramFiles, os)) cands.push(join(env.ProgramFiles, "magpie", "magpie.exe"))
    // a 32-bit installer lands under Program Files (x86), and magpie's own
    // portable Windows build sits in a folder of its own under LOCALAPPDATA
    // ("magpie", not "%LOCALAPPDATA%\Programs\magpie"): both were installs a
    // Windows user had and the probe told them no magpie was there
    if (rooted(env["ProgramFiles(x86)"], os)) cands.push(join(env["ProgramFiles(x86)"], "magpie", "magpie.exe"))
    if (rooted(env.LOCALAPPDATA, os)) cands.push(join(env.LOCALAPPDATA, "magpie", "magpie.exe"))
  } else {
    cands.push("/usr/local/bin/magpie", "/usr/bin/magpie", ...(rooted(home, os) ? [join(home, ".local", "bin", "magpie")] : []))
  }
  return cands.find((c) => exists(c)) ?? ""
}

export function looksLikeMagpie(dir, exists = existsSync, stat = statSync) {
  return ["providers.json", "plugins.json", "plugin-auth.json"].some((f) => {
    const p = join(dir, f)
    if (!exists(p)) return false
    // a folder that carries the name is not magpie's file — hasFiles refuses
    // it the same way. Counting it let a folder named providers.json pass the
    // gate, and the read then blamed a torn file where there is none.
    try {
      return !stat(p).isDirectory()
    } catch {
      return true
    }
  })
}

// sameFolder says whether two spellings name one folder. Comparing the strings
// refuses what a user really types: a shell completes a directory with its
// trailing slash, "/private/tmp" and "/tmp" are the same folder on a Mac, and
// "data/." is "data". Refusing those told a user their two arguments disagreed
// when they did not.
//
// Resolved first (realpath follows symlinks and drops "." and ".."), then by
// inode: the identity of a folder, which spelling cannot change. A volume that
// reports ino 0 (exFAT, some SMB shares) has no identity to compare, so the
// resolved strings decide there. A folder that does not exist resolves to ""
// and is only equal to another such path by its resolved spelling — two
// nonexistent folders are never taken for one another.
export function sameFolder(a, b, real = realpathSync, stat = statSync) {
  const norm = (p) => {
    const s = String(p ?? "")
    if (!s) return ""
    try {
      return real(s)
    } catch {
      return ""
    }
  }
  const ra = norm(a)
  const rb = norm(b)
  if (ra && rb && ra === rb) return true
  if (!ra || !rb) return false
  try {
    const sa = stat(ra)
    const sb = stat(rb)
    return sa.ino !== 0 && sa.ino === sb.ino && sa.dev === sb.dev
  } catch {
    return false
  }
}

// rooted is magpie's own test (appdir/env.go): a set-but-relative
// XDG_CONFIG_HOME is not honoured, it is ignored. A drive-letter path counts
// as rooted on every host: on Windows isAbsolute already takes it, and on a
// POSIX host a "C:\…" argument is still a path someone named, not a name to
// look up on PATH (the tests drive the Windows cases from any platform).
const rooted = (p, os) =>
  Boolean(p) &&
  (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || (os === "win32" && (p.startsWith("\\") || p.startsWith("/"))))

// ownFiles is what appdir.go's hasFiles() looks for: the files magpie writes
// on its own. The portable and shared-folder decisions are made with this
// set, not with looksLikeMagpie's: magpie must agree with the tool about
// which folder it is running from, or one reads what the other does not use.
const OWN_FILES = ["providers.json", "logins.json", "settings.json"]
// appdir's hasFiles stats each name and refuses a directory: a folder called
// providers.json is not magpie's file, and counting it as one moves the
// portable decision — and with it the folder this tool reads — off what
// magpie itself decides. The injected `exists` is the fallback for a path
// this process cannot stat, where the two agree on a real machine.
const hasFiles = (dir, stat, exists) =>
  OWN_FILES.some((f) => {
    try {
      return !stat(join(dir, f)).isDirectory()
    } catch {
      return exists(join(dir, f))
    }
  })

// within says whether path lies in the absolute folder dir (appdir.go's own).
const within = (path, dir) => {
  if (!isAbsolute(dir)) return false
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep)
}

// beside is appdir.go's Beside(): the folder a portable magpie keeps its
// data folder in — the executable's own, the one holding the .app on a Mac,
// the one holding the .AppImage on Linux.
function beside(exe, env, os) {
  // APPIMAGE comes from the environment, so it can be relative (a wrapper
  // that exported "./app.AppImage"): dirname of it is a path under whatever
  // the working folder is, and the data folder would land there.
  if (os === "linux" && rooted(env.APPIMAGE, os) && within(exe, env.APPDIR ?? "")) return dirname(env.APPIMAGE)
  const dir = dirname(exe)
  // …/Magpie.app/Contents/MacOS/magpie. The .app ending is part of the test:
  // a folder merely shaped X/Contents/MacOS is not a bundle.
  if (/[\\/]Contents[\\/]MacOS$/.test(dir)) {
    const app = dirname(dirname(dir))
    if (/\.app$/i.test(app)) return dirname(app)
  }
  return dir
}

// sharedFolders are the folders every app or download shares (appdir.go's
// sharedFolder): a data folder there is as likely another app's or the
// user's own (#989), so it is magpie's only when the installed folder holds
// none of magpie's files — the folder a user's archiver empties is not the
// one a magpie that never asked for portable should run from.
function sharedFolders(home, os) {
  const dirs = []
  if (os === "darwin") dirs.push("/Applications")
  if (home) {
    dirs.push(home, join(home, "Downloads"), join(home, "Desktop"), join(home, "Documents"))
    if (os === "darwin") dirs.push(join(home, "Applications"))
  }
  return dirs
}

// installedDir is appdir.go's installed(): where an installed magpie keeps
// its files, whether or not it has written them yet.
const installedDir = (env, home, os) =>
  rooted(env.XDG_CONFIG_HOME, os) ? join(env.XDG_CONFIG_HOME, "magpie") : home ? join(home, ".config", "magpie") : ""

function shared(base, data, { env, home, os, exists, stat }) {
  // The case fold is the volume's, not the tool's: macOS and Windows give one
  // folder two spellings, and a base written "~/downloads" is the system's
  // Downloads there. A Linux filesystem tells the two apart, and folding made
  // a user's own ~/downloads read as the shared folder — the tool then went on
  // to the installed config while the running magpie used that data dir.
  const folds = os === "darwin" || os === "win32"
  const fold = (p) => (folds ? String(p).replace(/[\\/]+$/, "").toLowerCase() : String(p).replace(/[\\/]+$/, ""))
  if (!sharedFolders(home, os).some((d) => fold(d) === fold(base))) return false
  if (!hasFiles(data, stat, exists)) return true
  const installed = installedDir(env, home, os)
  return Boolean(installed) && hasFiles(installed, stat, exists)
}

// dirExists is "there is a folder here". appdir.Resolve asks os.Stat for a
// directory (a FILE named data is not a portable magpie); the injected
// `exists` is the fallback for a path this process cannot stat, where the
// two agree on a real machine (a stat that throws ENOENT is an exists that
// answers false).
const dirExists = (p, stat, exists) => {
  try {
    return stat(p).isDirectory()
  } catch {
    return exists(p)
  }
}

export function findConfigDir({
  env = process.env,
  home = safeHome(),
  os = platform(),
  exists = existsSync,
  binPath = "",
  real = realpathSync,
  stat = statSync,
} = {}) {
  if (binPath) {
    // appdir.Resolve judges the executable as it really is (EvalSymlinks
    // first): a symlink in /usr/local/bin or /opt/homebrew/bin — both of
    // which findMagpieBin itself names — must not move the data folder
    // beside the link, where magpie never looks.
    let exe = binPath
    try {
      exe = real(binPath)
    } catch {}
    // a relative path that could not be resolved names nothing: there is no
    // binary there to run, and reading the folder beside it would read the
    // working folder ("./nope" -> base "." -> ./data) instead
    if (rooted(exe, os)) {
      const base = beside(exe, env, os)
      const data = join(base, "data")
      // a FILE named .portable decides first, whatever folder it is in
      let marker = false
      try {
        marker = stat(join(base, ".portable")).isFile()
      } catch {}
      if (marker) return data
      // a data folder there is magpie's unless the shared-folder rule says it
      // is someone else's; an empty one counts, as it does in Resolve
      if (dirExists(data, stat, exists) && !shared(base, data, { env, home, os, exists, stat })) return data
    }
  }
  // A rooted XDG_CONFIG_HOME *is* where magpie keeps its files (appdir's
  // installed()), whether or not it has written them yet: falling through to
  // ~/.config there would read a folder magpie is not using — an old install
  // left behind when XDG was set — and "read A, write B" is exactly what the
  // --dir guard above exists to stop.
  if (rooted(env.XDG_CONFIG_HOME, os)) {
    const d = join(env.XDG_CONFIG_HOME, "magpie")
    return looksLikeMagpie(d, exists, stat) ? d : ""
  }
  // an empty or relative home is no home: joining it puts ".config/magpie"
  // under the working folder, which is not an install the user named
  if (!rooted(home, os)) return ""
  const d = join(home, ".config", "magpie")
  return looksLikeMagpie(d, exists, stat) ? d : ""
}

// ---- reading: read-only, strips the BOM (magpie does the same), and treats
// an unreadable file as absent

// readJson returns undefined for "not there", null for "there but unreadable".
// The two are not the same decision: a file that exists and doesn't parse may
// be mid-write or briefly locked, and reading it as "nobody is signed in"
// would let a run create a second account over one it could not see.
// a config file is a few kilobytes. A multi-megabyte file where one should
// be is not a shape this tool reads: whole-file read and parse of a 64 MB
// file cost ~129 MB of RSS, and a hostile or damaged store could exhaust
// the process before any diagnosis. Four MiB is wider than any real store.
export const MAX_CONFIG = 4 * 1024 * 1024

// readConfigText is the one reader both question-arms share. The file is
// opened first and asked what it is through the descriptor it will be read
// from: a stat in front of the open left a window where a regular file was
// swapped for a named pipe and the open then waited for a writer that may
// never come (measured: `--status` hung until SIGKILL, rc=137). O_NONBLOCK
// makes a swapped-in pipe answer at once — it is refused just below — and
// nothing can be exchanged between the check and the read.
const readConfigText = (file) => {
  let fd
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > MAX_CONFIG) return null
    // The ceiling is read, not only stat'd: fstat is a snapshot, and a writer
    // growing the file between it and the read could put more than the
    // promise allows into this process. One byte past MAX_CONFIG refuses it.
    const chunks = []
    const chunk = Buffer.alloc(64 * 1024)
    let size = 0
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null)
      if (n === 0) break
      size += n
      if (size > MAX_CONFIG) return null
      chunks.push(Buffer.from(chunk.subarray(0, n)))
    }
    const buf = Buffer.concat(chunks)
    // Notepad and Windows PowerShell 5.1's Out-File write UTF-16LE with a BOM
    // by default; only the UTF-8 one was stripped, so that file parsed as
    // replacement characters and read as damage.
    if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le")
    if (buf[0] === 0xfe && buf[1] === 0xff) {
      const swapped = Buffer.from(buf.subarray(2))
      if (swapped.length % 2 === 0) swapped.swap16()
      return swapped.toString("utf16le")
    }
    return buf.toString("utf8").replace(/^\uFEFF/, "")
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

export function readJson(file, exists = existsSync, lstat = lstatSync) {
  if (!exists(file)) {
    // exists() follows a link: a link whose target is gone (a volume not
    // mounted, the store moved) answered "not there", and the run planned a
    // login that would write through the link's place. The entry is there and
    // unreadable, the answer a directory or a self-loop already gets.
    try {
      lstat(file)
      return null
    } catch {
      return undefined
    }
  }
  const text = readConfigText(file)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// readJson answers null for both a file that would not parse and a file whose
// text is the JSON literal null. They are different states — one may be
// mid-write, the other was written correctly and holds nothing — and the
// messages say different things. The literal is told by its own text: a file
// that parses to null was not "正在被写或已损坏".
export const nullLiteral = (file, exists = existsSync) => {
  if (!exists(file)) return false
  const text = readConfigText(file)
  if (text === null) return false
  try {
    return JSON.parse(text) === null
  } catch {
    return false
  }
}

// oversizedConfig tells the "too big to be one of magpie's stores" refusal
// apart from "would not parse": both reach the caller as null, and the torn
// file's sentence sent the user to restart magpie for a file that was simply
// not the one this tool reads. The refusal is the same; only the diagnosis
// differs.
export const oversizedConfig = (file, exists = existsSync) => {
  if (!exists(file)) return false
  try {
    const st = statSync(file)
    return st.isFile() && st.size > MAX_CONFIG
  } catch {
    return false
  }
}

// ---- domain logic (pure functions, exported for the tests)

// mask reveals only the ends. Under 12 characters there is no middle worth
// hiding and no tail worth showing: 8 characters would print the whole thing
// ("1234…5678" is 8/8), so it says how long it is instead.
//
// The ends go through show(): a key read out of providers.json is a string
// from a file, and a token pasted with a trailing newline (or a poisoned file)
// would otherwise print that control character to the terminal — the ends are
// the only part of it this tool ever displays, so they are where it matters.
//
// A mask read back in is not a key: a masked value copied into a second run
// was masked again ("ms-1…5c6d" became "（9 字符）") and lost its ends. The
// two shapes this function prints are answered unchanged. Neither can be a
// key's own text — SENDABLE keys are printable ASCII, and "…" and the
// full-width brackets are not — so the shapes cannot stand for one.
// the password arm runs to the last "@" before the separator, not the first:
// a pasted DSN whose password itself carries an "@" printed the rest of the
// password beside a mask of its front (the card's URL_CRED carries the same
// rule and the same reason)
const URL_CRED = /([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s\/:@]*:)([^\s\/]+)(@[^\s\/@]+)/g
const maskUrlCreds = (s) =>
  typeof s === "string" && s.includes("://") && s.includes("@")
    ? s.replace(URL_CRED, (m, head, pass, at) => head + mask(pass) + at)
    : s

// An assignment whose field name says it holds a credential ("DB_PASSWORD=…")
// is the structural form the prose label tests leave alone; mask only the
// value, keeping the field name readable. The label parts are bounded so a
// long token without "=" never makes the engine backtrack.
const CRED_ASSIGN = /([A-Za-z0-9_]{0,64}(?:PASSWORD|PASSWD)[A-Za-z0-9_]{0,64}\s*=\s*)(?!（\d+ 字符）)([^\s"'`]+)/gi
const maskCredLabels = (s) =>
  typeof s === "string" && s.includes("=") && /(?:PASSWORD|PASSWD)/i.test(s)
    ? s.replace(CRED_ASSIGN, (m, head, value) =>
        /…|\.{3,}/.test(value) || /^（\d+ 字符）$/.test(value) ? m : head + mask(value),
      )
    : s

// A key the display cut with its own separator inside one word — no blank to
// start a cell ("ark-AbCd1234·EfGh…", "AbCd1234+/Ef·Gh…", the card's middot
// and bullet) — was read from the dot on: the first cell printed whole, or
// two masks met at the dot and kept eight characters. Join the cut's cells
// and ask the word pass the same question of the joined body; a list of
// names ("Michael·Jordan·1963·Chicago") has no key in it and stays.
const DOT_CUT_RUN = /[A-Za-z0-9_+/=.-]{4,64}(?:[·•∙‧・][A-Za-z0-9_+/=.-]{2,64}){1,64}(?: (?=[)\]}>]))?/g
const maskDotCut = (s) => {
  if (typeof s !== "string" || s.length < 16 || !/[·•∙‧・]/.test(s) || !/\d/.test(s)) return s
  return s.replace(DOT_CUT_RUN, (run, at) => {
    // a mask this tool wrote is not a cut: the word after its ellipsis is the
    // text's ("NickName=[ms-F…6789·abcdefABCDEF]" stays as written)
    if (s[at - 1] === "…") return run
    // the blank before a closing bracket belongs to the frame, and a full
    // stop after the value is the sentence's: both print outside the mask
    let core = run
    if (core.endsWith(" ")) core = core.slice(0, -1)
    let trail = ""
    while (core.endsWith(".") || core.endsWith("-")) {
      trail = core.slice(-1) + trail
      core = core.slice(0, -1)
    }
    // a frame's word in front ("key=AKIA…") is the text's: the key starts
    // after its last punctuation
    const firstDot = core.search(/[·•∙‧・]/)
    if (firstDot < 0) return run
    let headAt = 0
    for (let k = 0; k < firstDot; k += 1) if (/[=:([{,"'`<>]/.test(core[k])) headAt = k + 1
    const body = core.slice(headAt).replace(/[·•∙‧・]/g, "")
    if (body.length < 16 || body.length > 256 || !/\d/.test(body) || !/[A-Za-z]/.test(body)) return run
    // a run of capitalised words is a list of names, not one key's cells
    if (core.slice(headAt).split(/[·•∙‧・]/).filter((p) => /^[A-Z][a-z]{2,}/.test(p)).length >= 2) return run
    if (!isKey(body)) return run
    return core.slice(0, headAt) + mask(body) + trail
  })
}

// A key the display wrote as a path's segments ("/keys/AbCd1234/+/EfGh56/…",
// "C:\keys\SG.AbCd1\…"): the slash arm reads a key's own slashes, but a chain
// with the display's separators inside the front asks it for a front the cut
// broke, and a leading "/" makes the word a path the other readings keep as
// written. Join a run of key-material segments and ask the word pass of the
// joined body; the folders before and after the key stay, and a path of words
// is not a run at all.
// A cut's cells meet across one line gap as readily as across a blank
// ("wJalrXUt  \n  nFEMI/K7MDENG/…"): the arm reads a same-line blank or one
// line's gap — the wrap's indent, and the line's own mark before the break
// ("wJal ,\n rXUt…") — the card's lineGapRe shape.
const CUT_GAP = "(?:[ \\t]{0,8}[,.;:!?]{0,3}[ \\t]{0,8}\\r?\\n[ \\t]{0,8}|[ \\t]+)"
// the two chunks a start inside one unbroken run has to give back (the lead
// word and the span's first segment) are bounded: with `+` the engine re-read
// the run to its end at every start position, and a 50 KB digit-carrying
// line took 10 s. A masked window is under 256 characters, so a first
// segment past the bound never reached a mask anyway; within it the readings
// are unchanged (found in the round-6 residual audit, measured 2026-12-08)
const PATH_CUT_SPAN = new RegExp(`(?:[A-Za-z0-9+=_.-]{1,256}${CUT_GAP})?[A-Za-z0-9+=_.-]{1,256}(?:[\\\\/][A-Za-z0-9+=_.-]+)+(?:${CUT_GAP}[A-Za-z0-9][A-Za-z0-9+/=_.-]*)*`, "g")
// A path whose front an earlier reader already cut into a mask of ours
// ("/keys/wJalrXUtnFEMI/K7MDENG/bPx" read as "wJal…GbPx"): the span regex
// stops at the mask's "…", so the blank-carried tail cell after the mask
// ("RfiCYEXAMPLEKEY") printed whole beside it (pre-existing at b980080, found
// by the round-47 review, measured 2026-12-08). The cell is the same key's
// own — the one-pass reading masks it with the front — so fold it into the
// mask's tail the way cutAt does, and both doors print the same mask. The
// cell may stand on the next line ("…GbPx\nRfiCYEXAMPLEKEY", the terminal's
// own wrap — found by the round-6 review, measured 2026-12-08): the gap is
// the cut's shape.
const MASK_CONT_CELL = new RegExp(`([\\\\/][A-Za-z0-9+=_.-]+)…([A-Za-z0-9_+\\/=.-]{1,4})(${CUT_GAP})([A-Za-z0-9][A-Za-z0-9+\\/=_.-]*)`, "g")
const foldMaskCell = (m, seg, maskTail, _gap, word) => {
  const punct = /[.-]+$/.exec(word)?.[0] ?? ""
  const cell = word.slice(0, word.length - punct.length)
  if (/^[A-Z]?[a-z]+$/.test(cell) || !/[0-9A-Z]/.test(cell)) return m
  if (!isKey(maskTail + cell)) return m
  return seg + "…" + cell.slice(-4) + punct
}
// The third parameter picks what a span leaves to the readings around it:
// "full" masks every span it reads (arg's outer pass, after the whole-run
// readers); "carried" masks only spans that consume a blank-carried cell
// (arg's source-first pass, before a word reader masks the half); "yield"
// declines a span whose blank-carried word joins it into a key (the scrub
// door's first pass, whose later readers and the final per-line arg take
// those spans whole — the old yield guard, kept for that door).
// does the span start behind a " /" seam — a slash standing on blanks after a
// value's own slash-separated piece? Then the span is the tail of a longer
// value the run readers join whole, and masking it here would leave the head
// beside the mask (round-31 parity sweep: "AbCd1234+/Ef /Gh5678+/IjKl 9012="
// came out with its first eight characters in the clear). The walk is bounded
// and linear: a regex over the whole prefix backtracked on a page of paths.
const seamBefore = (whole, offset) => {
  let i = offset - 1
  if (i < 0 || whole[i] !== "/") return false
  let j = i - 1
  while (j >= 0 && /[ \t\u00a0\u3000\r\n]/.test(whole[j])) j -= 1
  if (j === i - 1) return false
  let k = j
  while (k >= 0 && k > j - 256 && /[A-Za-z0-9+=_.\/-]/.test(whole[k])) k -= 1
  const token = whole.slice(k + 1, j + 1)
  return token.includes("/") && /[0-9A-Z]/.test(token)
}
const maskPathCut = (s, mode = "full") => {
  if (typeof s !== "string" || s.length < 16 || !/[\\/]/.test(s)) return s
  // a masked front has no digits left ("K7MDENG" went into the "…"), so a
  // digitless string only gets the continuation fold: the span scan needs a
  // cut's evidence digit, and running it on such a string was quadratic on
  // a long key-alphabet run with one "…" behind a "/" — 100 KB took 28 s
  // (found by the round-6 review, measured 2026-12-08)
  const folded = s.replace(MASK_CONT_CELL, foldMaskCell)
  if (!/\d/.test(s)) return folded
  return folded.replace(PATH_CUT_SPAN, (match, offset, whole) => {
    // a span the text continues from behind a " /" seam is the tail of a value
    // the run readers own whole: the inner pass (arg's source-first call)
    // masked it alone here, and the run reader, which joins across the seam,
    // then saw a mask and left the head as written (round-31 parity sweep:
    // "AbCd1234+/Ef /Gh5678+/IjKl 9012=" came out with its first eight
    // characters in the clear). The outer pass after the run readers re-reads
    // a whole value as one span when nothing ran, so declining here loses no
    // span. A path with prose in front ("ls / ") is no seam: the "/" must
    // stand directly behind a key-material word across blanks alone.
    if (seamBefore(whole, offset)) return match
    // the blank-carried words at either end of a path span are the same key's
    // own cells when they join with it into one: a cut key touches a path
    // from either side ("wJalrXUt nFEMI/K7MDENG/…" on the scrub pass,
    // "…/bPx RfiCYEXAMPLEKEY" on both). Masking the span alone printed the
    // other cell whole (the round-3 review, measured 2026-12-08); yielding
    // the span to the space readers printed the whole path once folders rode
    // in front of the key, because their flattened question failed on the
    // folders and no reader took the value (the round-4 review's F2,
    // measured the same day). The cut reading takes the cells it can join
    // itself; a span it cannot carry is yielded only on the scrub door, to
    // the readers placed behind it (see the mode note above). A written word
    // at either end is no cell of a key.
    const leadM = new RegExp(`^([A-Za-z0-9+=_.-]+${CUT_GAP})`).exec(match)
    const rest0 = leadM ? match.slice(leadM[0].length) : match
    const spanM = /^[A-Za-z0-9+=_.-]+(?:[\\/][A-Za-z0-9+=_.-]+)+/.exec(rest0)
    const span = spanM ? spanM[0] : rest0
    const after = rest0.slice(span.length)
    const leadText = leadM ? leadM[0] : ""
    // every blank-carried cell after the span, each with its own gap: a key
    // cut twice ("…/bPx RfiCY EXAMPLEKEY") joins cell by cell — joining only
    // the first printed the rest whole once the mask stood between them
    // (found by the round-6 review, measured 2026-12-08)
    const cells = []
    {
      const CELL_RE = new RegExp(`^(${CUT_GAP})([A-Za-z0-9][A-Za-z0-9+/=_.-]*)`)
      let restA = after
      while (restA) {
        const cm = CELL_RE.exec(restA)
        if (!cm) break
        cells.push({ gap: cm[1], word: cm[2], at: after.length - restA.length })
        restA = restA.slice(cm[0].length)
      }
    }
    const flat = span.replace(/[\\/]/g, "")
    const proseOf = (w) => /^[A-Z]?[a-z]+$/.test(w)
    const leadWord = leadText.trim()
    // an assignment frame ("TOKEN=") is the field's, not the key's: joining
    // it masked the field's name into the mask's head ("TOKE…K8lM", found by
    // the round-6 review's CodeRabbit pass, measured 2026-12-08)
    const frameLead = /^[A-Z][A-Z0-9_]*=+$/.test(leadWord)
    const leadJoin = leadWord !== "" && !frameLead && !proseOf(leadWord) && /[0-9A-Z]/.test(leadWord) && isKey(leadWord + flat)
    const cellOk = (w) => w !== "" && !proseOf(w) && /[0-9A-Z]/.test(w) && !/^[0-9]{1,7}$/.test(w)
    const trailWord = cells.length ? cells[0].word : ""
    const trailOk = cellOk(trailWord)
    const matchEndOfSpan = offset + leadText.length + span.length
    // the scrub door's first pass hands a span whose blank-carried word
    // joins it into one key to the readers behind it — when the span reading
    // itself cannot carry that word ("wJalrXUtnFEM/code·>I/XuBy…" was masked
    // alone here while those readers read the whole value; the round-6 fuzz
    // found the regression, measured 2026-12-08). The arg door runs this
    // pass after those readers, so it does not yield: a yielded span there
    // was joined by nobody and printed whole ("AbCd1234+/EfGh56==/xYz9876
    // 2026 arrived"). The decision sits in settle, where the carried join is
    // known.
    const nextWord = (() => {
      const nx = /^[ \t]+([A-Za-z0-9][A-Za-z0-9+/=_.-]*)/.exec(whole.slice(matchEndOfSpan))
      return nx ? nx[1] : ""
    })()
    const yields = () => mode === "yield" && !carried && nextWord !== "" && isKey(flat + nextWord)
    // a span cannot carry a mask of ours even when this runs on a folded
    // string: PATH_CUT_SPAN's alphabet has no "…", so a mask ends the match
    // before the callback runs (a branch that read "…"-carrying spans in
    // pieces stood here and was never reachable; a panic probe over the suite
    // and 4000 fuzz cases never entered it, measured 2026-12-08)
    const segs = span.split(/[\\/]/)
    // a word carrying a frame is the frame readings' own, and a "name=value"'s
    // "=" is one — but a base64 tail's "=" padding is the key's wherever the
    // padded segment stands in the chain. A "=" is padding only when its
    // segment carries key characters before it, its run of "=" is a padding's
    // (two, or the segment's tail), and what follows is key characters too —
    // the page's next cell glued on ("IjKl9012==a") — while a "=" elsewhere
    // (a bare "=", a "name=value", a quoted regex class "[^A-Za-z0-9_+/=−]")
    // is the text's. A single "=" mid-segment is valid base64 padding too
    // (23 data characters and one "="): it is read as padding only when the
    // span carries a "+" seam in some other segment — "Q=a+b=c" pads no key,
    // and a span with no "+" at all is the text readers' ("C=d" folders).
    // What the "=" holds is decided by the joined body's own isKey below.
    const spanPlus = segs.some((g) => g.includes("+"))
    const padded = (g) => {
      if (!g.includes("=")) return true
      const at = g.indexOf("=")
      const run = /=+/.exec(g.slice(at))[0].length
      if (!/[A-Za-z0-9+/]/.test(g.slice(0, at))) return false
      if (!/^[A-Za-z0-9+/=]*$/.test(g.slice(at + run))) return false
      if (run >= 2 || at + run === g.length) return true
      return spanPlus && !g.includes("+")
    }
    if (/[:\[\](){}()"'`]/.test(span) || segs[0].includes("=") || !segs.every(padded)) return match
    const keyish = (g) => /[0-9+=]/.test(g) || /[A-Z]/.test(g) || VENDOR.test(g) || /^ms-/i.test(g)
    const wordseg = /^[A-Z][a-z]*(?:[A-Z][a-z]*)*[0-9]{0,4}$/
    // the segments' offsets in the span and the length of any window's joined
    // body, built once: measuring a window per candidate would read the page
    // to its square
    let sp = null
    const spOf = (i) => {
      if (!sp) {
        sp = new Int32Array(segs.length + 1)
        for (let j = 0; j < segs.length; j += 1) sp[j + 1] = sp[j] + segs[j].length + 1
      }
      return sp[i]
    }
    const lenOf = (a, b) => spOf(b) - spOf(a) - (b - a)
    // whether the segments a..b (their separators dropped) read as one key
    const keyBody = (a, b) => {
      const len = lenOf(a, b) + (b === segs.length && trailOk ? trailWord.length : 0)
      if (len < 16 || len > 256) return ""
      // a one-character folder inside the window is a path's own (the macOS
      // /var/folders/…/T/ stands there), not a display's cut: a cut inserts
      // its separator at a fixed width, so its pieces are that width and
      // only the last one can be short
      if (segs.slice(a, b - 1).some((g) => /^[A-Za-z0-9]$/.test(g))) return ""
      const body = segs.slice(a, b).join("")
      if (!/\d/.test(body) || !/[A-Za-z]/.test(body)) return ""
      // a PEM marker makes the window a key's span whatever the shape says:
      // a display wrote a private key block as path segments
      // ("…/-----begin/ZK9g9bSjYY"), the full window failed the key question
      // on the dashes, and a sub-window masked the front while the rest
      // printed whole (twenty folded characters at the seam — pre-existing,
      // found by the round-3 review, measured 2026-12-08)
      if (segs.slice(a, b).some((g) => /^-----(?:begin|end)\b/i.test(g))) return body
      // a run of capitalised words is a filesystem's folders, not a key cut —
      // and neither is a mkdtemp name ("msmoli-two-line-iEEXlu": lower-case
      // words joined by hyphens with a short tail) or a profile folder chain
      // ("C:\Users\someone\AppData\Local\Temp\…": title-case words, one plain
      // lower-case name, a drive letter). A window made of those is a path
      // however its case flips line up across the seams, so the window must
      // carry a segment that is material a folder name does not write (one
      // is enough: a key cut into word-shaped pieces kept one such segment,
      // and asking for two printed the key whole — the round-2 review's
      // "/keys/AbCd1234/…/xYz3456", measured on 2026-12-07; a vendor front
      // riding behind the first segment is the exception below). The gate
      // has to hold with the joined flip count below: without the
      // lower-case spelling, "someone" was a material segment and a real
      // profile folder was masked on every line naming it (measured
      // 2026-12-07; the CI runner's "RUNNER~1" only escaped through its
      // one-character segment).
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
      const material = segs.slice(a, b)
      if (!material.some((g) => !folderseg(g))) return ""
      // a vendor front starts its key, never a display cut's seam: a window
      // carrying one anywhere behind its first segment is a path with a
      // whole vendor token inside — "…\Temp\msmoli-two-line-Al59bN\ghs_…"
      // read as one cut body from AppData on (the token was the window's only
      // material, and the mkdtemp suffix's own flips carried the count). The
      // window is yielded only to a front the vendor span reading can see:
      // asking for a front it cannot read (gsk_, aliyun, ssh-rsa,
      // "-----begin" are in VENDOR but not in the span table) left the key
      // printed whole by every reading — "…JwyH/gsk_b7xI/scdzLGQ7/UAIltVGA"
      // came out as a mask with eighteen contiguous characters behind it
      // (found by the round-3 review, measured 2026-12-08). A front the span
      // cannot read stays in the window and is masked with it.
      // (the yield also has to be one the vendor reading will really take:
      // it is only when the segments in front of the are folder material — a
      // segment carrying a lower-to-upper flip the folders do not write
      // ("aB3dE9fG") is the window's own key and is masked with it, or the
      // short front's body printed beside a masked half
      // ("…/hI2jK8lM/sk-/nO4pQ6rS") — and when the front's own fragment
      // reaches the vendor reading's twelve-character floor (found by the
      // round-4 review, measured 2026-12-08))
      const vspanAt = (from, to) => {
        for (let j = from + 1; j < to; j += 1) {
          if (!VSPAN_FRONT.test(segs[j])) continue
          // everything in front must be folder material: a segment with a
          // lower-to-upper flip the folders do not write ("aB3dE9fG") is the
          // window's own key, and a window carrying it is masked with it
          const folderish = (g) => folderseg(g) || !/[a-z][A-Z]/.test(g)
          if (!segs.slice(from, j).every(folderish)) return -1
          const frag = segs.slice(j, to).join("/").replace(/[^\p{L}\p{N}]/gu, "")
          // the vendor reading took the token already when this pass runs on
          // its own output ("…\Temp\msmoli-two-line-Al59bN\ghs_abcd" with the
          // mask's "…" behind the span): the short fragment is then the
          // mask's kept head, not a token the span reading refused, and
          // re-reading the window folded the folders into a second mask
          const taken = j === to - 1 && to === segs.length && whole[matchEndOfSpan] === "…"
          return frag.length >= 12 || taken ? j : -1
        }
        return -1
      }
      if (vspanAt(a, b) >= 0) return ""
      const b64 = (t) => t.includes("+") && t.includes("=")
      // the flip count is taken on the joined body: a display cut inserts its
      // separator between two of the key's characters, so a flip at the seam
      // is a flip the key wrote ("…Sy/JWn" is a real "yJ"). Counting inside
      // each segment lost it, and a cut key whose only evidence was seam
      // flips printed whole (measured 2026-12-07). The folder gate above is
      // what keeps a Windows temp path out — its seam flips ("aL", "lT")
      // never pass the two-material-segment test.
      const flips = (t) => (t.match(/[a-z][A-Z]/g) ?? []).length
      // the window's own body, and — when the window reaches the span's end —
      // the blank-carried trail cell with it: the cut's other half rode
      // outside the span ("release/v1.2/wJalrXUt  \n  nFEMI/K7MDENG/…"), and
      // asking the span's flattened body alone failed on the path in front
      for (const t of b === segs.length && trailOk ? [body, body + trailWord] : [body]) {
        if (!b64(t) && flips(t) < 4) continue
        if (isKey(t)) return t
      }
      return ""
    }
    // a front-read span that consumed no blank-carried cell is the ordinary
    // path cut the readings below have always made, and the inner pass
    // (arg's source-first call) leaves it to them: masking it here ran before
    // the readers that step over glue or tags, and the key's other piece
    // stranded ("AbCd1234+​/EfGh…" / "<b>AbCd1234+/Ef</b>" printed its
    // head whole — regressions of the round-6 source-first move, found by the
    // round-6 suite run, measured 2026-12-08). The carried cells are what
    // only this reading sees before a word reader masks the half.
    let carried = false
    const cutAt = (a, b, body) => {
      // the blank-carried cells join the mask when they make the window's own
      // body a key — every cell in turn ("…/bPx RfiCY EXAMPLEKEY" is one AWS
      // secret cut twice; the lead cell likewise: "wJalrXUt nFEMI/…" is
      // one). A cell that does not keep the joined value a key ends the
      // join and stays as written. The window's own body may already carry
      // the first cell (keyBody's joined reading) — it is not appended twice.
      const fromLead = a === 0 && leadJoin && isKey(leadWord + body)
      if (fromLead) carried = true
      let taken = b === segs.length && cells.length > 0 && body.length > trailWord.length && body.endsWith(trailWord) ? 1 : 0
      let joinedTrail = taken ? trailWord : ""
      if (b === segs.length) {
        for (let c = taken; c < cells.length; c += 1) {
          if (!cellOk(cells[c].word)) break
          if (!isKey(body + joinedTrail + cells[c].word)) break
          joinedTrail += cells[c].word
          taken = c + 1
        }
      }
      const joined = (fromLead ? leadWord : "") + body + joinedTrail
      if (joinedTrail !== "") carried = true
      const head = fromLead ? "" : leadText + span.slice(0, spOf(a))
      // the span's own separators are the display's ("…\K7MDENG\note.txt"
      // keeps its backslash — the word reading fixed its own join the same
      // way); the unjoined cells keep their gaps as written
      const consumed = taken === 0 ? 0 : cells[taken - 1].at + cells[taken - 1].gap.length + cells[taken - 1].word.length
      const tail = (b < segs.length ? span.slice(spOf(b) - 1) : "") + after.slice(consumed)
      return head + mask(joined) + tail
    }
    const settle = (out) => (mode === "carried" && !carried) || yields() ? match : out
    for (let t = 0; t + 1 < segs.length; t += 1) {
      if (!segs[t] || !keyish(segs[t])) continue
      let e = t
      while (e < segs.length && segs[e] && keyish(segs[e])) e += 1
      if (e - t < 2) {
        // a single key-material cell joins the blank-carried trail cell into
        // one key ("release/v1.2/wJalrXUt  \n  nFEMI/K7MDENG/…"): the run
        // gate counts span segments, and the cut's other half rode outside
        // the span — keyBody asks the two as one body when the window
        // reaches the span's end
        if (e - t === 1 && e === segs.length && trailOk) {
          const body = keyBody(t, e)
          if (body) return settle(cutAt(t, e, body))
        }
        t = e - 1
        continue
      }
      // the run as one key first — the ordinary display cut — and its
      // windows only when that reading fails: the page's own cell often
      // joins in front of the key ("1/AbCd1234/+/EfGh56/…" is
      // "1AbCd1234…" as one body, which is no key) and the whole-run skip
      // printed the key whole beside a page of numbered path segments
      // ("1/1/…/AbCd1234/+/EfGh56/…"). A window is anchored on the key's own
      // evidence — a case-flipped segment or a base64 mark — and is at most
      // 256 characters: it ends just past an evidence segment (with up to
      // four of the key's own end segments behind it) and starts within 256
      // characters before it. The longest window that reads as a key is the
      // key. A run whose evidence is page-sized, or absent, is no display
      // cut (a page of "1/" has none, and is skipped after one scan).
      if (lenOf(t, e) <= 256) {
        const body = keyBody(t, e)
        if (body) return settle(cutAt(t, e, body))
      }
      const strong = (g) => /[a-z][A-Z]|[A-Z][a-z]/.test(g) || g.includes("=") || g.includes("+")
      const evidence = []
      for (let i = t; i < e && evidence.length <= 64; i += 1) if (strong(segs[i])) evidence.push(i)
      const first = evidence[0]
      const last = evidence[evidence.length - 1]
      if (evidence.length === 0 || evidence.length > 64 || lenOf(first, last + 1) > 256) {
        t = e - 1
        continue
      }
      let best = ""
      let ba = 0
      let bb = 0
      for (const anchor of evidence) {
        let a0 = anchor
        while (a0 > t && lenOf(a0 - 1, Math.min(e, anchor + 5)) <= 256) a0 -= 1
        for (let a = a0; a <= anchor; a += 1) {
          if (!segs[a] || !keyish(segs[a])) continue
          for (let b = Math.min(e, anchor + 5); b > anchor; b -= 1) {
            const len = lenOf(a, b)
            if (len > 256) continue
            if (len < 16 || len <= best.length) break
            const body = keyBody(a, b)
            if (body) {
              best = body
              ba = a
              bb = b
              break
            }
          }
        }
      }
      if (best) return settle(cutAt(ba, bb, best))
      t = e - 1
      continue
    }
    return match
  })
}

// A base64 body longer than the shape readers' 96-character bound was masked
// only where one of them stopped; the rest printed whole. Mask the whole run,
// but leave a path alone (it starts with "/" or carries "//") and require the
// base64 alphabet's own "+" or padding "=" so a plain long alphanumeric id is
// still the other readers' business.
const maskLongB64 = (s) => {
  if (typeof s !== "string" || s.length < 97 || (!s.includes("+") && !s.includes("="))) return s
  // a maximal run, not a bounded window: the bounded form retried every start
  // position on a 4 MB page and turned the suite from seconds into minutes.
  return s.replace(/[A-Za-z0-9+/=]{97,}/g, (m) =>
    m.length <= 4096 && /\d/.test(m) && /[A-Za-z]/.test(m) && /[+=]/.test(m) && !m.includes("//") && !m.startsWith("/") ? mask(m) : m,
  )
}


// A base64 body printed in full-width characters is the ASCII body's own
// spelling — the card reads it as that form, and the terminal's shape readers
// stop at the wide characters: a full-width key that started its token was
// masked while the same key glued behind a word printed whole, the "=="
// spelling included (measured 2026-12-05). Only a run carrying a wide
// character is read here; ASCII text keeps exactly the readers it has. The
// walks are the card's own: a mark budget, every walk bounded by the body's
// 256 characters, the padding as the key's evidence ("==" anywhere, a single
// "=" ending the body), a path's lower-case folder as the path reader's.
const B64_FOLD_SEAM = /(?:[A-Za-z0-9+/=_-]|[\uFF21-\uFF3A\uFF41-\uFF5A\uFF10-\uFF19\uFF0B\uFF0F\uFF1D\uFF3F\uFF0D]){12,}/
const maskB64Fold = (s) => {
  if (typeof s !== "string" || s.length < 16 || (!/[+=＋＝]/.test(s))) return s
  return s.replace(B64_FOLD_SEAM, (run) => {
    if (!/[^\x00-\x7f]/.test(run)) return run
    const scan = run.normalize("NFKC")
    if (scan.length !== run.length) return run
    if (!/[A-Za-z]/.test(scan) || !/\d/.test(scan)) return run
    // a body past the window is this file's own long-base64 reading's
    // (maskLongB64: 97+ characters with a mark, digits and letters, no
    // path): the wide spelling gets the same reading — the whole run
    if (scan.length >= 97 && scan.length <= 4096 && /[+=]/.test(scan) && !scan.includes("//") && !scan.startsWith("/")) return mask(run)
    let best = null
    let marks = 0
    for (let mark = 0; mark < scan.length; mark += 1) {
      if (scan[mark] !== "+" && scan[mark] !== "=") continue
      if (marks++ >= 4096) return run
      const BACK = 256
      let a = mark
      while (mark - a < BACK && a > 0 && /[A-Za-z0-9_+\/-]/.test(scan[a - 1])) a -= 1
      // a "+" is a seam in the body, so its run continues to the following
      // "=" or the end of the b64 run; a "=" is padding and its own run ends
      // the body, the page's next cell left outside
      let b = mark + 1
      if (scan[mark] === "=") {
        while (b < scan.length && scan[b] === "=" && b - mark <= BACK) b += 1
      } else {
        while (b < scan.length && b - mark <= BACK && /[A-Za-z0-9_+\/-]/.test(scan[b])) b += 1
        let e = b
        while (e < scan.length && e - mark <= BACK && scan[e] === "=") e += 1
        b = e
      }
      const from = Math.max(0, mark - BACK)
      const slashRel = scan.slice(from, mark).lastIndexOf("/")
      const sepAt = slashRel >= 0 ? from + slashRel + 1 : -1
      for (const a0 of sepAt > a && sepAt < mark ? [a, sepAt] : [a]) {
        const len = b - a0
        if (len < 12 || len > 256 || (best && len <= best.len)) continue
        const body = scan.slice(a0, b)
        // the padding is the key's own evidence: a b64 body ends at its "="
        // run; a "+" without any pad is a phrase's or a page's
        if (!body.includes("==") && scan[b - 1] !== "=") continue
        // a path's folder is a lowercase word between two separators; the
        // path reader owns such a body
        if (body.split("/").some((seg) => /^[a-z]{2,}$/.test(seg))) continue
        if (!base64y(body)) continue
        best = { a: a0, b, len }
      }
    }
    if (!best) return run
    return run.slice(0, best.a) + mask(scan.slice(best.a, best.b)) + run.slice(best.b)
  })
}

// A credential field name ("DB_PASSWORD") is a label, not key material, but
// several readers see the all-caps word alone and mask it once its value is a
// mask. Protect the names while the readers run, then put them back; the value
// itself is masked by maskCredLabels before protection.
const CRED_FIELD_NAME = /([A-Za-z0-9_]{0,64}(?:PASSWORD|PASSWD)[A-Za-z0-9_]{0,64})(?=\s*=)/gi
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
const maskLabelValue = (s) => {
  if (typeof s !== "string") return s
  const maskOf = (val, end, str) =>
    labelValueShape(val) && !labelKeyGoesOn(str, end) ? mask(val) : null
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

const MASKED_SHAPE = /^[\s\S]{4}…[\s\S]{4}$/
const MASKED_SHORT = /^（\d+ 字符）$/
export const mask = (t) => {
  if (typeof t !== "string" || !t) return "（不可用）"
  // a value that already reads as a mask is handed back as written — and a
  // stored key can be anything a file holds, an ESC sequence included: "abcd…"
  // followed by "\u001b[2J" went to the terminal whole and cleared the screen
  // over the output. Nothing a mask prints may carry a control character.
  if (MASKED_SHAPE.test(t) || MASKED_SHORT.test(t)) return show(t)
  if (t.length < 12) return `（${t.length} 字符）`
  return `${show(t.slice(0, 4))}…${show(t.slice(-4))}`
}

// The preset-side candidates: by default it accepts id/preset=modelscope first
// (magpie's proper preset path), and otherwise recognises a user-built vendor
// by its inference hostname. --from disambiguates and must match by id only —
// the default search matching by preset is what creates the ambiguity, and a
// disambiguation that also matched by preset could never resolve it (a bug the
// rehearsal caught). With more than one candidate the tool does not guess.
//
// The hostname is compared exactly, not as a substring: includes() is also
// true for "api-inference.modelscope.cn.evil.tld", and that would write the
// real token into a provider whose chat points at a third party (--to-preset)
// or send a third party's key as a cookie to modelscope.cn (--to-plugin).
//
// --from picks one **inside** that check: it is a "preset-side" candidate
// first, and only then a disambiguation. It used to short-circuit before the
// hostname check, so `--from openai` would log OpenAI's key into the plugin,
// or overwrite that third-party provider with an ms token — both directions
// silently writing the wrong credential.
// The key is a source-side requirement (--to-plugin needs a token to hand
// over), not a destination-side one: a provider that is ours but has an empty
// key is exactly what --to-preset is meant to fill. `keyed` is that switch;
// main passes false for the reverse direction. With --from the same rule
// holds — an id the user named that is ours is a destination even without a
// key, while --to-plugin must still refuse one that has no token.
export function presetCandidates(providers, from = "", keyed = true) {
  const list = Array.isArray(providers) ? providers : []
  // the key is trimmed where it is read: a token pasted with a trailing
  // newline is the same token, and every comparison and every stdin below
  // must see that one — the check-in plugin trims it too (tokenOf), so the
  // two halves of the tool otherwise disagree about the same credential
  // keyRaw keeps the type as written. key is the string the rest of the tool
  // compares with, but normalizing a non-string to "" here made every
  // downstream type check read "an empty slot with nothing to lose" — the
  // refusal in planToPreset could not be reached from the command line, and
  // --to-plugin's own check was skipped too.
  const out = (ps) =>
    ps.map((p) => ({
      ...p,
      key: typeof p.key === "string" ? p.key.trim() : "",
      // only a key of another type carries its raw value: a string's own
      // spelling is `key`, trimmed
      ...(typeof p.key === "string" ? {} : { keyRaw: p.key }),
    }))
  // An entry that is not an object (a null in the list, a string) is not a
  // provider: it is dropped before anything reads p.id, and dropping it
  // filters it here the way keyedOf does for --to-plugin, rather than leaving
  // --to-preset (keyed=false) to dereference the null and crash with a raw
  // TypeError the refusal that stands over every other malformed file never
  // gets to say
  const entry = (p) => p !== null && typeof p === "object" && !Array.isArray(p)
  const usable = (p) => entry(p) && (!keyed || keyedOf(p))
  // --from names a row; it does not relax the rule that makes a row ours.
  // It used to take the row by id alone, so a row that merely DECLARES
  // preset: modelscope while its chat points at a third party passed — and
  // its key (that party's key) was logged into the plugin, which then sends
  // it to modelscope.cn as a cookie. The named row's chat must be ours, or
  // the row has no chat at all (a hand-built one). The scheme is the write
  // side's question, not the read's: an http row on our host is still a row
  // of ours to read, and unsafePresetDestination refuses to write into it.
  const namedOurs = (p) => {
    if (!oursOf(p)) return false
    if (p.chat === undefined || p.chat === null || p.chat === "") return true
    return hostOf(p.chat) === HOST
  }
  if (from) return out(list.filter((p) => usable(p) && p.id === from && namedOurs(p)))
  const byId = list.filter((p) => usable(p) && (p.id === PRESET || p.preset === PRESET) && safeChat(p.chat))
  if (byId.length) return out(byId)
  return out(list.filter((p) => usable(p) && safeChat(p.chat) && hostOf(p.chat) === HOST))
}

// show is what goes to the terminal: a provider id or a file's path comes
// from a file on this machine, but a poisoned providers.json could put an
// escape sequence there and clear the screen, retitle the window or forge a
// line of output. Control characters are shown as spaces. A token-shaped run
// is masked: --from and an unknown flag are printed back verbatim, so a token
// pasted into the wrong position (`--from ms-…`, or as a bare argument) would
// otherwise be printed whole, against the one promise this tool makes about a
// token. It is the same mask a planned command line uses.
//
// The shape is matched before control characters become spaces, and steps
// over them: a zero-width space or a \x01 inside a token (a chat client
// pasting one, or a child's echo) turned into a space first cut the token in
// two, each piece under the floor, and both were printed whole. A line break
// still ends a run — a token never spans one.
// Cc/Cf is not the whole of "invisible": a variation selector (U+FE0F) and a
// combining mark are Mn, and a figure space (U+2007) is Zs. A key with one of
// those inside it was cut in two by tokenShaped's ASCII body and its tail went
// out whole. The space-like characters are the Zs block minus U+0020 and
// U+0009 (a real space is a word break, not part of a key). The Hangul
// fillers (U+115F, U+1160, U+3164, U+FFA0) render blank but are Unicode
// letters (Lo), so no category names them: one pasted inside a key cut the
// spans the same way (measured 2026-12-05). The braille blank (U+2800) is a
// visible-width cell and stays out.
const INV = String.raw`(?:(?![\n\r\t \u00A0\u3000])[\p{Cc}\p{Cf}\p{Mn}\p{Me}\p{Zs}\u115F\u1160\u3164\uFFA0])`
// {11,} with a quantifier inside its loop put one frame on V8's regexp stack
// per character: a single line of 4.2M characters threw RangeError. A real
// ModelScope key is under 200 characters; 512 is an upper bound on the shape,
// not on the text being read. (A key longer than 512 characters is not a key.)
const tokenShaped = new RegExp(String.raw`m${INV}*s${INV}*-(?:${INV}*[\x21-\x7e]){11,512}`, "giu")
// A key cut into pieces by whitespace is still one key, and the key starts
// where the ms- front does. The value may carry anything before it: the flag
// it was pasted behind ("--token=ms-01234 56789abc …"), a path (--dir
// "/tmp/ms-01234 56789abc …"), an account id ("msmoli#ms-…"), or a sentence a
// child printed around it ("no key ms-… for provider"). Masking the whole
// value hid the flag or the folder the user meant to see; not joining across
// the cut left the tail in pieces each under every floor, and the longest of
// them (15 characters) was printed whole. So the key is everything from its
// front to the end of the value, and what came before it keeps its shape.
// how a cut arrives: a space, tab or line break, a no-break or ideographic
// space, a middot or a bullet, or a slash. One or two in a row is a cut;
// three or more ("a   b") is a frame, and ends the run. A piece is a stretch
// between cuts; control and format characters are not a cut's spelling, and a
// value carrying one is left to the per-word pass.
const CUT_RUN = /[ \t\r\n\u00a0\u3000·•∙‧・/]+/g
const CUT_ONE = /^[ \t\r\n\u00a0\u3000·•∙‧・/]+/
const PIECE = /[^ \t\r\n\u00a0\u3000·•∙‧・/]+/g
// a value the spaced reading could join: an ms-/sk- front, its own characters
// allowed to sit behind any run of the separators PIECE splits on (a space, a
// wide space, a middot, a slash) — the front is found in the pieces, so this is
// the same front seen before the pieces are cut. \s is a superset of those
// separators, which only ever means a front found here is not one after the
// join: the reading then does what it always did.
const FRONT_SEP = "[\\s·•∙‧・/]*"
const MS_FRONT = new RegExp(`m${FRONT_SEP}s${FRONT_SEP}-`, "i")
const SK_FRONT = new RegExp(`s${FRONT_SEP}k${FRONT_SEP}-`, "i")
const KEYCHARS = /^[A-Za-z0-9+/=_.-]+$/
// RUNCUT is the length at which a run is long enough to be a key: the floor
// every reading asks for, and all a mask needs to show
const RUNCUT = 20

// spacedKey reads one value as a key cut into pieces by whitespace (or a
// middot, a slash): from the key's front to the first piece that is not key
// material. The front is found in the value with its cuts taken out, so it is
// found cut anywhere ("m s - 0 1 …", "ghp·_12…"), and what came before it and
// after the key keeps its shape. Exactly one front: a value carrying two is
// two keys already, and the per-word pass masks each.
//
// A piece of four or more letters is prose and ends the run, unless it is a
// bare piece of a front ("ghp" then "_12" is a cut, and "sk-a nt-a pi03" is a
// key whose body is all its pieces) or the body so far already reads as a key.
// A piece of three or more digits with no digit before it is a version
// ("ms-access 2019"), not key material. A run already RUNCUT long is not
// extended by prose: the mask covers 20 characters as well as 40.
const VERNUM = /^\d{3,}$/
const PROSE = /^[A-Za-z]{3,}$/
// a lower-case piece of a key cut into groups, and no word of the text (the
// card's `piecey`): no vowel in it ("bcd", "gh"), or only hex characters
// ("cdef", "ef" — where a word and a piece can be the same string, "face",
// "cafe", a run that reads a key already keeps them, the safe direction). A key
// cut after its own front — "ms-0123 4567 89ab cdef" — has pieces of this
// shape, and the run goes on across them once its body reads as a key; the
// frame after a key ("for", "provider", "here") carries a vowel and is no hex,
// so it stays the text's.
const keyPiecey = (w) => /^[a-z]{2,6}$/.test(w) && (!/[aeiouy]/.test(w) || /^[0-9a-f]+$/.test(w))
// the next piece of a cut goes on where this one's own letters carry a vowel
// ("mno" of "… 012 mno p34"): a piece a key-shaped piece follows is the key's,
// as the card's run reading has it
const nextPiecey = (t) => {
  const n = String(t ?? "").replace(/^[^A-Za-z0-9]{1,2}/, "")
  return /[0-9A-Z]/.test(n) || keyPiecey(n)
}
const FRONT_PIECE = /^(?:m|s|k|ms|sk|s-|g|h|p|u|r|o|x|ox|a|i|l|ali|as|akia|aida|ghp|gho|ghu|ghs|ghr|xox|asia)$/i
// a mark a copy or a table put where a cut was, which no cut the readings join
// is: a full-width comma or full stop, a bracket, a dash, a bar between cells
// ("…0101、e6f7…", "…-bbbb | -2222-…"). It is no letter, digit or key character
const MARK1 = /[^\p{L}\p{N}A-Za-z0-9+/=_.\-\s]/u
// and unmark reads it as the cut it stands for ("…bbbb、-2222…", "…bbbb | -2222…"): one mark becomes as many
// spaces as it has UTF-16 units, so the result keeps every index of the value
// and what is printed around a mask is what the user typed. The walk then
// judges the pieces on both sides by its own rules, which is what keeps a
// sentence's mark from being a cut ("no key ms-…、for provider" ends at "for" as
// it ends there after a space). An ellipsis is read only where key material
// of eight characters or more follows it: "ms-a…5555" is a mask already
// written, and a person's elision is shorter than any key's second half.
const unmark = (s) => {
  // the indices are the value's own: a mark of two units keeps two here and a
  // pair keeps one, so the walk's offsets land on the user's characters
  const cps = []
  for (let i = 0; i < s.length; ) {
    const c = String.fromCodePoint(s.codePointAt(i))
    cps.push(c, ..." ".repeat(c.length - 1))
    i += c.length
  }
  const M = (c) => c !== undefined && MARK1.test(c)
  // an ellipsis is a cut only where eight key characters follow it, and the
  // scan stops at the eighth: joining the whole tail to ask the same question
  // read a line of masks to its square (4,000 copies spent 22 s)
  const KEY_CH = /^[A-Za-z0-9+/=_.-]$/
  const keyAhead = (i) => {
    let seen = 0
    for (let j = i + 1; j < cps.length && seen < 8; j += 1) {
      if (!KEY_CH.test(cps[j])) return false
      seen += 1
    }
    return seen >= 8
  }
  const out = []
  for (let i = 0; i < cps.length; i += 1) {
    if (!M(cps[i])) {
      out.push(cps[i])
      continue
    }
    let j = i
    if (cps[i] === "…" && !keyAhead(i)) {
      out.push(cps[i])
      continue
    }
    while (j < cps.length && M(cps[j])) j += 1
    for (let k = i; k < j; k += 1) out.push(" ")
    i = j - 1
  }
  return out.join("")
}

function spacedKey(s) {
  // the reading only ever joins a value that carries an ms- or sk- front, even
  // when the front itself was cut ("m s - 0 1"): the front is looked for in the
  // pieces with the separators taken out, so it is the same front, allowed to
  // sit behind any run of separators here. A value with no such front is no key
  // this reading makes, and the pieces are not built at all — most of a child's
  // prose. The separator class is a superset of the one PIECE splits on, so a
  // front found here that the join does not make only costs the old path.
  if (!MS_FRONT.test(s) && !SK_FRONT.test(s)) return null
  // a control or format character is not a cut's spelling (a key with one in
  // it is one word); a line break is, and is read like a space. A combining
  // mark (Mn/Me — a variation selector, a base letter and its accent) and a
  // space-like character that PIECE does not cut on (U+2007 and its block) are
  // the same: the walk cannot step over them (KEYCHARS is ASCII), so it stopped
  // mid-key and the tail came out as written. Handing the value to the per-word
  // pass lets GLUE take the mark out and read the key whole. NBSP and the
  // ideographic space stay out of this list: they are cuts the join is meant to
  // read across.
  // (a tab is a cut CUT_RUN already reads, so it is no such character: a
  // value cut by a mark and a tab is joined here like any other)
  if (/(?:(?![\n\r\t])[\p{Cc}\p{Cf}\p{Mn}\p{Me}\u2000-\u200A\u202F\u205F])/u.test(s)) return null
  // an ellipsis is a masked value's spelling, not a key's: a value carrying one
  // is not read as a key cut by it ("ms-… …" is mask output, and joining across
  // the "…" would put a key's halves back together from a digest's leftovers).
  // unmark draws that line for a copy's ellipsis: only one with a long second
  // half after it is a cut's
  // the pieces, and where each starts in what the walk reads: a mark read as
  // the cut it stands for keeps every index of the value, so "v" maps straight
  // back to what the user typed ("s"), and what is printed around a mask is
  // what they wrote
  const v = unmark(s)
  const pieces = []
  for (const m of v.matchAll(PIECE)) pieces.push({ text: m[0], at: m.index })
  if (pieces.length < 2) return null
  const joined = pieces.map((p) => p.text).join("")
  const at = joined.search(/ms-/i)
  const sk = joined.search(/sk-/i)
  const frontAt = at >= 0 ? at : sk
  if (frontAt < 0) return null
  // exactly one front of its kind: two is two keys already
  const mine = at >= 0 ? /ms-/gi : /sk-/gi
  if ([...joined.matchAll(mine)].length !== 1) return null
  // where in the value the front starts (the index in the joined string, not
  // an index in the value: the pieces keep the gaps between them)
  let cum = 0
  let start = -1
  let idx = -1
  for (let k = 0; k < pieces.length; k += 1) {
    if (frontAt >= cum && frontAt < cum + pieces[k].text.length) {
      start = pieces[k].at + (frontAt - cum)
      idx = k
      break
    }
    cum += pieces[k].text.length
  }
  if (start < 0) return null
  // the key's own characters from the front; a digit is what separates a key
  // cut into pieces from a name with a version after it
  // (a full-width colon a display cut the key with is a cut, not part of the
  // body: left in, the joined body failed isKey and the walk was never made to
  // answer. Only non-ASCII punctuation goes: an ASCII mark can be a key's own
  // body under VENDOR_SPAN's reading, and taking it would split that key.)
  const FRAME_PUNCT = /[^\x00-\x7f\p{L}\p{N}]/gu
  const bodyFrom = (i) => v.slice(start, i).replace(CUT_RUN, "").replace(FRAME_PUNCT, "")
  // the key's own span, not the rest of the line: a bracket, a comma or a
  // Chinese character abutting the key's end is the text's, and judging the
  // whole remainder as key material refused a valid key ("(sk-ant-…vTuH)")
  // A key cut early — before its body reaches the floor — still gets the walk:
  // the pieces after the cut are read into it, and each join is judged by
  // isKey below. "ms-1a2b3c4d5: e6f7…" is 9 characters before its cut, short
  // of the floor, and dropping the whole reading here printed both halves.
  // What stays refused is a front with no digit anywhere near it ("ms-dos",
  // "ms-cli"), which is the prose guard this floor also served.
  const headSpan = /^[A-Za-z0-9+/=_.-]*/.exec(joined.slice(frontAt + 3))[0]
  const nearDigit = joined.slice(frontAt + 3, frontAt + 3 + headSpan.length + 96)
  if (!/\d/.test(nearDigit)) return null
  // walk forward: a piece is part of the key while it is key characters and
  // not prose; a gap joins them only when it is a cut (one or two characters).
  // The walk starts at the end of the piece the front's own characters sit in:
  // the rest of that piece ("--ms-01234567") is the key's first body, not a
  // gap
  // the front's own characters, then whatever of its piece follows them with
  // no gap ("ms-aaaa1111", "--ms-01234"): the key begins right after its
  // front, so the rest of that piece is key material, not filler
  let end = start + 3
  while (end < v.length && !CUT_ONE.test(v[end]) && KEYCHARS.test(v[end])) end += 1
  // how long the front is ("ms-", "sk-", "ghp_"), for the walk's prose rule
  const frontLen = (joined.slice(frontAt).match(/^(?:ms-|sk-|gh[pousr]_|xox[abposr]-|akia|asia|aida)/i)?.[0] ?? "").length
  let bare = false
  let strong = false
  for (let guard = 0; guard < 512 && idx < pieces.length - 1; guard += 1) {
    // whether the body read so far already reads as a key. Asked before the gap
    // is judged, not after: the readings that step over a frame (a bracket in
    // the cut, a punctuation-marked cut) are worth taking only once it does, and
    // asking at the end of the loop meant the first cut was judged with the
    // answer still false — "…KbwtX9( ZqLmNeR2vTuH" lost its second half there
    strong = strong || isKey(bodyFrom(end))
    // the body with the next piece's key span: a key cut before its cut piece
    // reads as one only once the second half is in. Asked before the bridge so
    // a cut just after the front ("ms-aaaa1111: bbbb…") is still spanned
    // the next piece without its leading frame: ASCII punctuation (at most two,
    // as the piece walk strips) or a full-width mark ("："), so the span starts
    // on key material. Only non-ASCII punctuation beyond that goes — an ASCII
    // letter is the key's own.
    const spanNext = /^[A-Za-z0-9+/=_.-]*/.exec((pieces[idx + 1]?.text ?? "").replace(/^[^\sA-Za-z0-9]{1,2}/, "").replace(/^[^\x00-\x7f\p{L}\p{N}]+/u, ""))?.[0] ?? ""
    const strongNext = strong || (spanNext.length >= 8 && isKey(bodyFrom(end) + spanNext))
    // the gap before the next piece: one cut joins, a short run of cuts joins
    // too (the card's own separator is a middot with a space either side,
    // " · ", three characters, and a key cut by one is still one key), and a
    // long run is a frame; any other character ("--ms-", "#ms-", "/tmp/ms-",
    // a path segment) is the same filler, once the body reads as a key
    // a gap longer than three joins only after the body reads as a key, and
    // then only a middot's spelling ("a····b"): a run of cuts that is no
    // separator ("a---b") is the frame a display draws instead of a hidden
    // piece, and the pieces after it are printed as written
    let gap = CUT_ONE.exec(v.slice(end))
    // a key cut by a space with a closing frame in the cut ("…KbwtX9( ZqLmNeR2vTuH")
    // is still one key: the bracket is the cut's, and stopping at it left the
    // second half on the terminal. Read across only once the body already reads
    // as a key, so a sentence's bracket is not a cut
    if (!gap && strongNext) {
      const bridged = /^[^\sA-Za-z0-9\p{L}\p{N}]{1,2}[ \t\r\n\u00a0\u3000]+/u.exec(v.slice(end))
      if (bridged) gap = bridged
    }
    if (!gap) break
    if (gap[0].length > 3 && (!strongNext || gap[0].length > 5)) break
    idx += 1
    // the piece's own key span: what follows it inside the piece ("vTuH)" ,
    // "abc," , "…无效") is the text's frame, not the key
    // a bracket opened inside the cut ("…Kbwt (X9ZqLmNeR2vTuH") is the cut's
    // too, once the body reads as a key; the piece's key span starts after it
    // the next piece's own frame: the pause in the cut ("…KbwtX9( ", "a ; ")
    // and a bracket the next half opens with ("… (e6f7…") are both the text's,
    // and the key starts at the first key character after them
    const framed = /^[^\sA-Za-z0-9]{1,2}(?:[ \t\r\n\u00a0\u3000]+)?/.exec(pieces[idx].text)?.[0] ?? ""
    const lead = strongNext || (strong && /^[^\sA-Za-z0-9\p{L}\p{N}]{1,2}[ \t\r\n\u00a0\u3000]+/u.test(v.slice(end))) ? framed.length : 0
    const piece = /^[A-Za-z0-9+/=_.-]*/.exec(pieces[idx].text.slice(lead))[0]
    if (!piece) break
    if (VERNUM.test(piece) && !/\d/.test(bodyFrom(end)) && !/[A-Z]/.test(bodyFrom(end))) break
    // a piece of three or more letters is prose and ends the run ("no key
    // ms-… for provider" keeps its frame), unless it is the piece a bare
    // front was cut into ("sk" then "ant" is a cut, not a word)
    // prose ends the run even after a bare front: "sk-preset-20261031 is a
    // provider id" is a sentence, and a key whose pieces are letters is read
    // by the reading that masks the whole body ("sk-a nt-a pi03", below)
    // a front's own letters ("ant", "sk", "ghp") are not prose: the walk
    // reads past them while the front has not been completed yet
    // a slash is a key's own separator (an AWS secret is written
    // wJalr…/K7MDENG/…), and its pieces are key material even when a lower-case
    // word sits in them ("RgjNpwI" has "gj"): at a slash the run goes on while
    // the body so far reads as a key, and the prose rule is the space's
    // a piece of a key cut into groups goes on over a space too, once the body
    // reads as a key: "ms-0123 4567 89ab cdef" stopped at "cde" and left
    // twenty-four characters of the body on the terminal (measured). The body
    // is judged as this reading's own acceptance judges it — an ms- run of key
    // length, or the shape isKey reads — since a 13-character ms- body is a key
    // to msKey and not to isKey.
    const keySoFar = bodyFrom(end)
    const soFarKey = keySoFar.length >= 12 && (/^ms-/i.test(keySoFar) ? msKey(keySoFar, false) : isKey(keySoFar))
    if (
      PROSE.test(piece) &&
      (frontLen === 0 || keySoFar.length >= frontLen) &&
      !(/^\/+$/.test(v.slice(end, pieces[idx].at)) && keySoFar.length >= 12 && isKey(keySoFar)) &&
      !((soFarKey || frontLen > 0) && (keyPiecey(piece) || nextPiecey(pieces[idx + 1]?.text)))
    ) break
    end = pieces[idx].at + lead + piece.length
    bare = bare || FRONT_PIECE.test(piece)
  }
  // a body that stops at our own mask's ellipsis is a mask's front half, not
  // a key. Masking it again printed a length where the first mask's ends were:
  // "(ysUUqH=lMS-5…w+6N)" went out as "lMS-（4 字符）…w+6N" on the second pass
  const body = bodyFrom(end)
  if (v[end] === MASKED) return null
  if (body.length <= 3 || !/\d/.test(body)) return null
  // a vendor front that carries more than a front ("sk-preset-20261031") is a
  // provider id, not a key cut up: the per-word and cut readings judge it
  if (!/^ms-/i.test(body) && !isKey(body)) return null
  return { pre: s.slice(0, start), body, post: s.slice(end) }
}
// msBody is whether what follows an ms- front reads as key material, the same
// question the card's keyBody asks: an ordinary word after the front ("The
// ms-interviewing feature is unavailable") is not a key, and the CLI masked it
// while the card kept it. A ModelScope key is hex or base64 with a digit in it.
// Read this as one forward pass, not a regexp with a greedy tail: the old
// (?!\w)[\x21-\x7e]*\d restarted its scan at every punctuation character, so
// a long line of "=" behind an ms- front was quadratic (64 KiB took 22s, and a
// child's output can carry that line). A regexp cannot promise a linear scan
// here; the two arms below ask the same question over the same characters:
//   - an 11+ character hex run that ends before a lower-case letter or digit
//   - a printable run starting on punctuation, 11+ long, with a digit in it
// Both are answered by walking the string once and remembering where a run
// started. Invisible characters are taken out of the run by the caller's match
// (tokenShaped keeps them in its match), so they cannot split a body here.
const msBody = (m) => {
  const s = String(m)
  const HEX = /[0-9a-f]/i
  const PRINT = /[\x21-\x7e]/
  // arm 1: an 11+ hex run that does not end in a lower-case letter or digit
  let hexAt = -1
  for (let i = 0; i <= s.length; i += 1) {
    const c = i < s.length ? s[i] : ""
    if (c !== "" && HEX.test(c)) { if (hexAt < 0) hexAt = i; continue }
    if (hexAt >= 0 && i - hexAt >= 11 && (c === "" || !/[0-9a-z]/.test(c))) return true
    hexAt = -1
  }
  // arm 2: from EACH punctuation character, an 11+ printable run with a digit
  // in it. The old regexp checked (?!\w) at every starting position; checking
  // it only once at the string's start missed "ms-foreign_key-1234-…" (the
  // match begins with "m", a word character). Walking from each punct keeps
  // the same answer in one pass per run, without a greedy tail that backtracks
  // at every position.
  for (let i = 0; i < s.length; i += 1) {
    if (/\w/.test(s[i]) || !PRINT.test(s[i])) continue
    let j = i, digit = false
    while (j < s.length && PRINT.test(s[j])) {
      if (/[0-9]/.test(s[j])) digit = true
      j += 1
    }
    if (j - i >= 11 && digit) return true
    i = j - 1   // the while loop already read everything up to j
  }
  return false
}
// msKey is whether an ms- run is a key, and the two shapes that are one
// whatever their body says: a run in capitals (a child that upper-cases its
// output) and a value that is nothing but the run (a token pasted into a
// provider id — "ms-abcdefghijklmnop" is a credential there, not a word).
// Everything else is asked of its body, as the card asks.
// a version's dotted groups are not key material ("ms-cli 2026.11.9" is a
// program and its version, as the card reads it)
const msKey = (m, whole) => whole || m === m.toUpperCase() || (!m.includes(".") && msBody(m))
const show = (s) =>
  String(s ?? "")
    .replace(tokenShaped, (m) => {
      // the shape's body runs over printable ASCII, so it takes the frame's
      // punctuation after the key with it (a quote, a comma, a closing
      // bracket). The mask spends four characters at each end on the key's
      // own, so the frame has to stay outside it — "ms-1…c6d\"" was a quote
      // spending one of the four. The key alphabet's own trailing characters
      // ("=", "-", "_", ".") stay: they are the key's.
      const core = m.replace(/[^A-Za-z0-9+/=_.-]+$/, "")
      if (!core || !msKey(core, String(s).trim() === m)) return m
      return mask(core.replace(/[\p{Cc}\p{Cf}]/gu, "")) + m.slice(core.length)
    })
    // an upper-cased vendor key is the same key, and its pieces are too short
    // for the per-word floors ("SK-ANT-API03-EYAI1PKJRF_KBWT")
    // a word carrying our ellipsis is one of the masks this tool wrote, not a
    // key: read back as an upper-cased vendor word (a mask's tail can carry a
    // digit) it was masked again into a length ("AKIA…H98." became
    // "（8 字符）"), losing the ends the first mask kept
    .replace(/[^\s]+/g, (w) => {
      if (w.includes("…")) return w
      // a closing quote written as an entity is the frame's: masking the word
      // with it on spent the mask's own last characters on it ("AKIA…E%22",
      // and "AKIA…#34;" with the "&" eaten)
      const ent = (ESC_TAIL.exec(w) ?? [""])[0]
      const core = ent ? w.slice(0, -ent.length) : w
      const upperVendor = isKey(core) && VENDOR.test(core) && core === core.toUpperCase()
      // a folder tree quoted as a flag's value is a path: the flag stays as typed. Asked
      // of the value with its frame on, because isKey below reads the word as written.
      const flagVal = core.slice(core.indexOf("=") + 1)
      const flag = core.startsWith("--") && core.includes("=") && isKey(flagVal) && !framedFolder(flagVal)
      return upperVendor || flag ? mask(core) + ent : w
    })
    // the line and paragraph separators are line breaks to a terminal, as the
    // control characters here are: flattened with them, a key pasted across
    // one is read by the space readers as HEAD read U+FEFF's cut (round-30
    // review: "AKIAIOSF\u2028 ODNN7EXA\u2028 MPLE" printed whole while the
    // card masked it)
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")

// arg is show() for a value the user typed: --from, a stray argument, a bare
// --magpie, --dir. A key pasted into one of those positions is printed back,
// and a key that is not ms-shaped (a custom vendor's, a GitHub token, an AWS
// secret) was printed whole — show() only knows the ms- shape, and a value
// with a path separator in it was skipped outright, which let an AWS secret
// and a token standing inside a path through.
//
// A value that is one word and one key is masked whole. Anything else — a
// path, a sentence — keeps its shape and only the key-like runs inside it are
// masked, so /tmp/ghp_16C7… shows the folder that was read: a key-like run is
// 16+ characters mixing cases (a generated key does; a word does not), 32+
// mixing letters and digits, 16+ carrying digits and capitals, or 16+ of hex
// holding both a letter and a digit (a digest, a session id); a UUID is its own
// shape. Under 16, a provider id with a date in it (modelscope20261031) reads
// as an id, not as a key.
//
// The judgement runs per word, not on the value as a whole. Measured before
// this was written, with the judgement only on the whole value: a hyphenated
// token (nUJqxrpd9Bc7-GvG7J--o…) kept all 42 of its characters,
// AbCdEfGh.IjKlMnOp… all 35, 9f8e7d6c5b4a3928-1706f5e4d3c2b1a0 all 33, and a
// key pasted with a trailing space (the shape a copy out of a terminal or a
// chat window leaves) kept 28 of its 121 — the value had whitespace in it, so
// the whole-value judgement answered "not a key" and the runs did the rest,
// leaving the literal prefix sk-ant-api03-Eyai1pkJrF_Kbwt. Per word, that
// word is the key and is masked whole.
//
// A key placed *inside* a path (~/keys/sk-ant-…) still shows there: the path
// keeps its shape (see PATHY below), and taking a component away to mask one
// part would be the wrong trade for a folder the user typed.
const RUN = /[A-Za-z0-9]+/g
const keyRun = (r) =>
  // (a product name with its build number — "ModelScope20261031" — is a name
  // here as it is on the card: its words are capitalised and its tail is a
  // number, which is no key's rhythm)
  !/^[A-Z][a-z]{2,}(?:[A-Z][a-z]{2,})+\d{4,8}$/.test(r) &&
  ((r.length >= 16 && /[a-z]/.test(r) && /[A-Z]/.test(r)) ||
  (r.length >= 32 && /\d/.test(r) && /[A-Za-z]/.test(r)) ||
  (r.length >= 16 && /\d/.test(r) && /[A-Z]/.test(r)) ||
  // 16+ of hex with both a letter and a digit in it: a digest, a session id, a
  // fragment of a key. Not a word (abcdefgh… carries letters that are not hex,
  // modelscope20261031 carries more than hex), and not a number
  (r.length >= 16 && /^[0-9a-fA-F]+$/.test(r) && /\d/.test(r) && /[a-fA-F]/.test(r)))
// a field that names a credential: a value of capitalised words behind it is
// still the secret (a passphrase), and keeps the mask. The test is a substring
// one on purpose — "providerKey", "clientSecret", "apiToken" all name one, and
// a field this reading does not know ("monkey") errs toward the mask
const CRED_NAME = /(?:token|key|secret|pass|auth|credential|session|sig)/i
// a run of capitalised words ("calculateMonthlyInvoiceTotal") is a method or a
// class name, not key material: every hump is a word of three letters or more
// with a vowel in it, the run carries no digit, and nothing but lower-case
// words stands between the humps (a key's case flips inside short groups)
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
// a folder tree: every slash component a written name, and the tree opening with a
// name rather than a numeral — "MyDirectory/SomeFolderName2024" is a folder, while
// "2024/SomeFolderName" is the shape a key cut after its first group has. What is
// no name: a component carrying a digit inside it ("K7MDENG", "version1"), which
// is what a slashed secret's pieces look like, so one never reads this way.
// The card asks this of a wider set of bodies (index.mjs' folderTree, folderFused):
// there a declined reading is still asked by the word pass, which masks the value
// alone, so its tree test need not hold a numeral back; here the framed join is the
// only reader for "key=2024/SomeFolderName", and dropping the test would print that
// value whole (measured: arg handed it back unchanged).
const folderTree = (b) => {
  const segs = b.split("/").filter((g) => g !== "")
  return segs.length >= 2 && /^[A-Za-z]/.test(segs[0]) && segs.every(folderName)
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// one word, and something in it looks like a key
// slashUuid is a UUID whose line was wrapped inside one of its groups and the
// display wrote the hyphen it was cut at as a slash ("123e4567-e89 /b-12d3-
// a456-426614174000"). Every group is hex of one to four, there is exactly one
// slash, and the groups together make the UUID's 32 characters. A path's
// segments are not hex groups.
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
const PATHY = /^(?:[~/.]|[A-Za-z]:[\\/]|\\\\)/
// a word's letters and digits, its separators and the punctuation around it
// taken out: a value typed at a shell can arrive quoted, and a child's line
// can carry the word with a full stop after it
const compact = (w) => w.replace(/[^A-Za-z0-9]/g, "")
// a hex digest written with separators (a1b2c3d4-e5f6-7890-abcd-ef1234567890):
// its pieces are each under the 32-character floor on their own, one of them
// 12+, and none of them is a long word — a run of 32+ letters is a word that
// happens to sit next to a number, not a key cut up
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
// (AbCdEfGh+IjKlMnOp, dGhpc2lzYQ==). Removing the old [+=] arm — it masked a
// query's retry=true, an id=12345 — left those short keys unmasked: under the
// 16-character run floor, their + or = was the only sign. This arm keeps the
// symbols but demands one of them in a whole word that is at least 12
// characters of the key alphabet: retry=true and id=1234567890 carry a bare =,
// code=ENOENT neither, v1.2.3+sha.abc a + but its dots are not the key
// alphabet, and none of them is masked. A trailing = is padding on its own; a +
// is not, because a phrase of lowercase words carries one too (foo+bar+baz,
// key=value+with+plus), so a + must sit beside a case mix or a digit. The ends
// are stripped by that same alphabet first — a word can arrive quoted
// ("AbCdEfGh+IjKlMnOp"), with a comma after it, or (on a card) with a full stop
// — and a dot is not part of a base64 body even though a path or a version
// keeps it
const B64CH = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=_-")
const base64y = (w) => {
  let a = 0
  while (a < w.length && !B64CH.has(w[a])) a += 1
  let b = w.length
  while (b > a && !B64CH.has(w[b - 1])) b -= 1
  const c = w.slice(a, b)
  if (c.length < 12 || !/^[A-Za-z0-9+/=_-]+$/.test(c)) return false
  // a trailing = is base64 padding on its own. A + inside is the other sign,
  // but only beside a case mix: a phrase of lowercase words carries one too
  // (foo+bar+baz+qux, key=value+with+plus), and so does arithmetic and a phone
  // number (+1-555-123-4567, 1+2+3+4+5). A generated key mixes cases; digits
  // alone do not make it one, and demanding them alongside the + masked the
  // phone numbers. The five shapes this arm exists for — AbCdEfGh+IjKlMnOp,
  // AbCdEf+GhIjKl=, AbCdEf-GhIjKl+MnOpQr, abcdefghij0123456789=, dGhpc2lzYQ==
  // — are each covered by the case mix or the trailing =
  if (c.endsWith("=")) return true
  // an internal == is base64 padding written before an appended body
  // ("dGhpc2lzYQ==AbCdEf12"): a generated key's own tail, not a phrase's
  if (c.includes("==")) return true
  return c.includes("+") && /[a-z]/.test(c) && /[A-Z]/.test(c)
}
// a word cut up by - _ . into pieces each under the run floor is one key when
// it flips case inside itself at least twice. A generated key does
// (AbCdEfGh.IjKlMnOp…, nUJqxrpd9Bc7-GvG7J--o…, wJalrXUtnFEMI-K7MDENG-…), and
// so does a vendor key whose front is lowercase words — sk-ant-api03-
// Eyai1pkJrF_Kbwt flips at Ey and at Kw, and counting flips rather than pieces
// is what keeps it. A name capitalises each piece and stops: MyProvider-Prod-
// Edition-2026, DeepSeek-V3-2-Chat-Preview and some-long-file-name-WithCaps
// each flip exactly once. Counting per piece was the first cut and it lost
// sk-ant-api03-Eyai1pkJrF_Kbwt — one flipping piece — with no test to catch it;
// measured, counting the flips in the word keeps every key and no name.
// 32+ with digits and one 12+ piece is a hex digest, splitDigest's to take
const alternates = (word) => (word.match(/[a-z][A-Z]/g) ?? []).length >= 2
// the judgement takes one word — arg() hands it the whitespace-delimited piece,
// so there is no whitespace in it and no value of nothing but spaces to answer
// for. It was written for a whole value once, and a value with a trailing space
// in it answered "not a key": that is the frame this round closed
// a run with no vowels and plenty of digits is a generated key with no
// separator at all ("5gli9zadx8zg9jez"): the card judges this shape and the
// CLI did not. A word followed by its numeral ("file1file2file3") is a list,
// the card's own exclusion.
const VOWELS = /[aeiouy]/g
const randomish = (r) => {
  if (r.length < 12 || r.length > 40 || !/[a-z]/.test(r)) return false
  // a short letter lead and then nothing but digits is a build number or a
  // serial ("v202610310001"): the vowels a letter has are all in that lead,
  // and the share below is kind to a long run of digits. A generated key
  // spreads its letters through the run ("5gli9zadx8zg9jez"), which is what
  // the transitions below are for
  if (/^[a-z]{1,3}\d{8,}$/.test(r)) return false
  if ((r.match(VOWELS) ?? []).length / r.length >= 0.2) return false
  const digits = (r.match(/\d/g) ?? []).length
  const transitions = (r.match(/[a-z][0-9]|[0-9][a-z]/g) ?? []).length
  return transitions >= 2 || digits >= 4
}
const LISTY = /^(?:[A-Za-z]+\d+)+$/
// a list's pieces have to read as words: "file1file2file3" is a list of
// words with numerals, and "q19jry150l16" is a key whose groups happen to end
// in digits ("jry" carries no vowel a word would)
const listy = (w) => {
  if (!LISTY.test(w)) return false
  const runs = w.split(/\d+/)
  return runs.some((p) => p.length >= 3) && runs.every((p) => p.length < 3 || /[aeiou]/i.test(p))
}
// isKey judges one word as it was written. A word the readings cut and join
// back together is asked with runs = false: it was never one word, and the
// vowel-less arm below reads a run of numerals as a key ("no 42 20261031"
// joined to "no4220261031"). Its own pieces were each judged where they were
// written, so a join that masks nothing on its own loses nothing that a piece
// already masked; a join holding one key-shaped piece (a key an invisible
// character cut) is still a key by its run arm.
const isKey = (word, runs = true) => {
  // markup round a value is the frame's: the tags' own "<", ">" and "/" split
  // the word into segments the slash arm read as a key, and a row of table
  // cells went out masked ("<td>Mode…line</td>"). The value is judged without
  // its tags; a word that is nothing but one tag keeps its old reading.
  // A ROW of elements is not one value: joining the cells of
  // "<td>123e4567</td><td>e89b12d3</td><td>a4564266</td>" gave one
  // 24-character hex run and the row went out as "<td>…/td>" (HEAD left it
  // alone). Its cells are judged one by one by maskElementTexts; one element
  // (nested wrappers included) is still one value and is judged here.
  if (/<[^>]*>/.test(word)) {
    const closings = word.match(/<\/[A-Za-z][A-Za-z0-9]*>/g)
    if (closings && closings.length > 1) return false
    const bare = word.replace(/<[^>]*>/g, "")
    if (bare && bare !== word) return isKey(bare, runs)
  }
  // a word under the shortest floor that carries no digit and no capital is no
  // key under any arm below: the shortest floor is the 12-character base64
  // reading, and every other arm needs a digit, a capital or a separator (a
  // separator alone, with neither, still fails every arm — "a-b-c" is prose).
  // This is most of a child's prose, and the guard keeps the dozen regexes
  // below off it.
  if (word.length < 12 && !/[0-9A-Z]/.test(word)) return false
  // a product or a path segment with its build number ("ModelScope20261031",
  // "SomeFolderName2024") is a name, not a key: two or more capitalised words
  // and then a four-to-eight digit number. Keys alternate case inside a few
  // characters and do not spell words. Measured: both were masked to
  // "Mode…1031" and "Some…2024" on the card and in the CLI while ordinary
  // names beside them stayed.
  if (/^[A-Z][a-z]{2,}(?:[A-Z][a-z]{2,})+\d{4,8}$/.test(word)) return false
  // one lower-case run inside an underscored all-caps identifier
  // ("CN_ORIGINandINTL_ORIGIN") is a line of code, not a key: the run spells
  // a word between two names, and the identifier carries no digit
  if (/^[A-Z][A-Z0-9_]*[a-z]{2,}[A-Z][A-Z0-9_]*$/.test(word) && !/[0-9]/.test(word)) return false
  // an upper-cased vendor key is the same key, and its pieces are too short
  // for the run floors ("SK-ANT-API03-EYAI1PKJRF_KBWT"); the rhythm a key has
  // (a capital beside a digit) tells it from a sentence in capitals
  // (a word carrying our ellipsis is a mask this tool wrote, and a mask's
  // head is a front like "AKIA": read as an upper-cased key it was masked
  // again into a length, and its own ends were lost — "AKIA…XDKO/L3," went out
  // "AKIA…/L3," on the second pass)
  if (VENDOR.test(word) && !word.includes("…") && word === word.toUpperCase() && /[0-9]/.test(word) && !/[A-Z]{6,}/.test(word.replace(/^[A-Z]+_[A-Z]+_/, ""))) return true
  // ...and a vendor front is evidence on its own (the card's isKeyWord reads
  // the shape this way): a body of key material behind it is a key even with
  // no numeral in it, which is what a GitLab PAT without a digit looks like
  if (runs && vendorFrontKey(word)) return true
  // a vendor front and a body whose piece mixes case and carries a digit is a
  // key even when every piece is short of the run floors: "ghp_Abcd1234Ef" (a
  // token copied with its tail cut off) went out whole, and no word of prose
  // carries a vendor front. A provider id behind the same front keeps its name
  // ("sk-preset-20261031"): its pieces are a word and a number, and neither
  // mixes case
  if (
    runs &&
    !word.includes("…") &&
    VENDOR.test(word) &&
    // the front is the key's own prefix, glued to key material. A front the
    // text closes with punctuation is a label naming a product beside it
    // ("AKIA,Qwen3-Coder", "ASIA,Documentation"): the words after the comma
    // capitalise and carry a digit ("Qwen3") just as a short key's head does,
    // and the card already keeps such a word whole
    /^[A-Za-z0-9_+\/=.-]/.test(word.replace(VENDOR, "")) &&
    /[0-9]/.test(word) &&
    word.split(/[-_.]/).some((p) => /[a-z]/.test(p) && /[A-Z]/.test(p) && /[0-9]/.test(p))
  ) return true
  if (runs && /^[a-z0-9]+$/.test(word) && !listy(word) && randomish(word)) return true
  // a long run of lowercase letters with no word's vowel share is a key's
  // alphabet without a prefix or a digit; randomish's band ends at 40 and
  // asks for digits, so this arm takes the longer run.
  if (runs && /^[a-z]{32,4096}$/.test(word) && new Set(word).size >= 12 && (word.match(VOWELS) ?? []).length / word.length < 0.25) return true
  // a UUID whose hyphen was replaced by a slash ("123e4567/-e89b-…", the
  // shape a wrapped line leaves when the cut landed after a hyphen): the
  // hyphens are the UUID's own separators, and the split reading below asks
  // for segments that are not words. The slashes stand in for the hyphens,
  // and the arm holds only when the whole is exactly the UUID's shape.
  if (/\//.test(word) && slashUuid(word)) return true
  // a body whose slashes are its own data, not a path's separators, is one
  // key: the no-separator reading below never sees a word carrying "/", so a
  // b64 body glued behind a long page printed its middle between the page's
  // mask and its own ends (measured 2026-12-05: a 32 754-character page of
  // one letter ending in a single-padded key went out "xxxx…1234+/EfGh5678+/
  // Ij…012="). A value that starts like a path keeps the path readings. Only
  // a word long enough for the long-body readings themselves (97+) is taken
  // here: a shorter one is the run and path readings' to mask, and taking it
  // also masked a regex class the tests keep readable ("[A-Za-z0-9+/=_-]",
  // its frame strips away to leave the whole key alphabet) and the quoted
  // samples in this file's own comments. A mask already in the word means its
  // pieces are not the source's (the same guard the arms above carry).
  if (word.length >= 97 && !word.includes("…") && /[\\/]/.test(word) && !PATHY.test(word) && base64y(word)) return true
  if (!/[\\/]/.test(word)) {
    // no separator: the whole word is one key, and one key-like run in it is
    // enough (a generated key has no separator at all). PATHY's leading "." is
    // for paths (./x, ../x): a key never begins with one
    if (UUID.test(word) || base64y(word) || (word.match(RUN) ?? []).some(keyRun)) return true
    // A word cut up by - _ . into pieces none of which clears the floor is
    // still one key when the pieces together clear it AND at least two of them
    // alternate case inside themselves. A key does (AbCdEfGh, nUJqxrpd9Bc7); a
    // name capitalises each piece and stops — measured before the second half
    // of that test existed: Qwen3-Coder-480B-A35B-Instruct came back as
    // "Qwen…ruct" and a provider id the user named, MyProvider-Prod-Edition-2026,
    // as "MyPr…2026". 32+ with digits and one 12+ piece is a hex digest written
    // with separators (a version or a date has no such piece). A word with no
    // separator is not judged here: the run test above has already seen all of
    // it
    // a mask we wrote is not a separator a key's pieces were cut by: joining
    // across it rebuilds key-shaped material out of the mask and the text
    // around it, and arg stopped being idempotent on its own output
    // ("…6789、abcdefABCDEF" read back as one key and took the name in front
    // of it with it)
    if (word.includes("…")) return false
    const c = compact(word)
    if (c === word) return false
    if (c.length >= 20 && alternates(word)) return true
    // a key cut by its own - or _ (a vendor id's groups: "AKIAIOSF-ODNN7EXA-
    // MPLE") is one value when the pieces together hold 16+ characters and
    // the cut is the key's, not a sentence's: a piece that is short with a
    // capital or a digit, or 12+ without a word's vowels. Padding (8+ of one
    // character — "xxxx…" beside a token) is neither, and a capitalised word
    // piece ends the arm ("Model-Scope-V3")
    if (c.length >= 16 && (/[0-9]/.test(c) || /[A-Z]{8,}/.test(c)) && !/^[0-9a-f]{8}(?:-[0-9a-f]{1,4}){1,3}$/i.test(word)) {
      const groups = word.split(/[-_]/).filter(Boolean)
      // an all-caps identifier made of words ("DEFAULT_TIMEOUT_SECONDS") is a
      // constant's name, not a key cut: three or more capitalised words and no
      // digit anywhere.
      if (groups.length >= 3 && !/[0-9]/.test(c) && groups.filter((g) => /^[A-Z]{3,}$/.test(g) && /[AEIOUY]/.test(g)).length >= 2) return false
      // two capitalised words are a constant's name too when they spell
      // words ("DEFAULT_THRESHOLD"): every group has vowels and no run of
      // consonants a syllable cannot carry. A key cut into two groups does
      // not ("ABCDEFGH_IJKLMNOP" keeps its mask)
      if (groups.length === 2 && !/[0-9]/.test(c) && groups.every((g) => /^[A-Z]{3,}$/.test(g) && /[AEIOUY]/.test(g) && !/[^AEIOUY]{4,}/.test(g))) return false
      // ...and the name stays a name when a number rides one of its groups
      // ("DEFAULT_TIMEOUT30000", "CHECKIN_BUDGET_MS25", "REQUEST_THRESHOLD5000"):
      // every group is an all-caps word, the digits only a short tail on some
      // of them. A key's group carries its digit inside
      // ("AKIAIOSF_ODNN7EXAMPLE" is not this shape) and its groups do not
      // spell words (round-31 audit, group 3).
      if (
        /[0-9]/.test(c) &&
        groups.every((g) => /^[A-Z]{2,}(?:[0-9]{1,8})?$/.test(g)) &&
        groups.filter((g) => {
          const word = g.replace(/[0-9]+$/, "")
          return /[AEIOUY]/.test(word) && !/[^AEIOUY]{4,}/.test(word)
        }).length >= Math.min(2, groups.length)
      ) return false
      if (
        groups.length >= 2 &&
        groups.every(
          (g, gi) =>
            /^[A-Za-z0-9]+$/.test(g) &&
            // an order or invoice number is a short prefix and pure numerals
            // ("ORD-20261130-001234", "SKU-123456789012345"): a key is not cut
            // into a prefix and nothing but digit groups
            !(gi > 0 && /^\d+$/.test(g)) &&
            !/^(.)\1{7,}/.test(g) &&
            ((/[A-Z0-9]/.test(g) && g.length <= 12) || (g.length >= 12 && (g.match(VOWELS) ?? []).length / g.length < 0.24)),
        ) &&
        !groups.some((g) => /^[A-Z][a-z]{2,}/.test(g) && !/[0-9]/.test(g))
      )
        return true
    }
    return splitDigest(word, c)
  }
  // with a separator it is a key only when it does not *start* like a path: an
  // AWS secret (wJalr…/K7MDENG/…) carries slashes but begins with a word, and
  // the shape mask reached only the one long run inside it, leaving 26 of its
  // 40 characters on the terminal. A value that starts like a path (a leading
  // / ~ . , a drive letter, a UNC root) is one — /tmp/ghp_16C7… keeps its
  // shape with the key-like run inside it masked, and a key appended behind
  // such a prefix (…/keys/sk-ant-api03-…) is read as part of that path. It is
  // the one place a key can still show: a path's name is the user's, and a
  // component that is only piecewise key-like cannot be told from a folder
  // without taking the folder away. Two segments of 12+ characters mixing
  // cases is the whole of this arm, and it is what keeps
  // /Users/someone/Documents/SomeLongDirectoryName a path
  const pieces = word.split(/[\\/]/)
  const segs = pieces.filter((seg) => seg.length >= 12 && /[a-z]/.test(seg) && /[A-Z]/.test(seg))
  if (!PATHY.test(word) && segs.length >= 2) return true
  // an AWS secret written in capitals is the same secret: a word with no
  // lower-case letter at all whose slashes cut it into two or more pieces of
  // 12+ capitals ("WJALRXUTNFEMI/K7MDENG/BPXRFICYEXAMPLEKEY" — measured, all
  // 40 characters reached the terminal, and install.md says upper-cased keys
  // are masked). A path in capitals is not: /USERS/MISON/DOCUMENTS is a path
  // (PATHY) and its pieces are short anyway, and a word with a lower-case
  // letter in it is the case-mix arm's business, not this one
  // a key cut into pieces by slashes ("ghp_1234Ab/Cd5678EfGh/9012IjKl34/…"):
  // many parts, each key material rather than a word, and the whole reads as a
  // key with the slashes taken out. A path's parts carry lower-case words
  // ("SomeLongDirName" is a name). A key behind a frame starts at its front
  const frontAt = word.search(/ms-|sk-|gh[pousr]_|xox[abposr]-|akia|asia|aida/i)
  const sub = frontAt > 0 ? word.slice(frontAt) : word
  if (!PATHY.test(sub) && !/^[\\/]/.test(sub)) {
    const core = sub.replace(/[^A-Za-z0-9]+$/, "")
    const coreSegs = core.split(/[\\/]/).filter((seg) => seg !== "")
    const frontLen = (core.match(/^(?:ms-|sk-|gh[pousr]_|xox[abposr]-|akia|asia|aida)/i)?.[0] ?? "").length
    const wordy = (seg, i) => /[a-z]{2,}/.test(i === 0 ? seg.slice(frontLen) : seg)
    if (
      coreSegs.length >= 3 &&
      coreSegs.every((seg) => /^[A-Za-z0-9_+=.-]+$/.test(seg)) &&
      !coreSegs.some((seg, i) => wordy(seg, i)) &&
      isKey(compact(core))
    )
      return true
  }
  if (/[a-z]/.test(word)) return false
  const caps = pieces.filter((seg) => seg.length >= 12 && /^[A-Z0-9]+$/.test(seg) && /[A-Z]/.test(seg))
  return !PATHY.test(word) && caps.length >= 2
}
const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
// A key of another shape pasted with an invisible character inside it — a
// zero-width space from a chat client, a \x01 from a child's echo — reaches
// arg() as two words once show() has turned that character into a space, and
// neither half clears the floor on its own: measured before this was written, a
// 27-character ghp_ token cut in two kept its 14-character back half, an sk-ant
// body its 12. tokenShaped steps over an invisible character only for the ms-
// shape; every other shape was split. This removes such a character before
// show() sees the text, in the two places it cuts a shape: between two key-
// alphabet characters, and in FRONT of the copied token. The head was the
// rule's blind side — a chat client pastes a mark there just as often, nothing
// key-shaped stands before it, every reading stopped at the space, and the key
// printed whole behind it (measured 2026-12-05). A head mark is stepped over
// only when eight or more key-alphabet characters follow: a key's body clears
// that, while the invisible characters written INSIDE a regular expression's
// character class sit in front of one punctuation mark (the source files of
// this very project hold such classes), and stripping those rewrote every
// line that carries one. What a real space, a line break or a comma in front
// still means is separation: it is not removed with the run, so the words stay
// apart, and an invisible character with nothing key-shaped after it is left
// as written. One character wide at each side, so it is a linear pass, not the
// kind of scan that backtracked to minutes on a body of control characters.
// INV+ and not INV: two invisible characters in a row (two zero-width spaces,
// a base letter and its combining mark) are one interruption, and the old
// single-character form left both in place because neither was between two key
// characters on its own.
//
// The head arm is anchored to the run's first character: without the
// lookbehind, EVERY position inside a run that has nothing key-shaped after it
// restarted the scan inside the lookahead's check, and 20,000 control
// characters took 23.4 s of cpu in scrub -- quadratic in the run, on child
// output this reader has no size cap of its own for. With the anchor the
// engine starts once per run; the fields it matches are the same, measured
// byte for byte.
const GLUE = new RegExp(String.raw`(?:(?<=[A-Za-z0-9+\/=_.-])${INV}+(?=[A-Za-z0-9+\/=_.-])|(?<!${INV})(?:${INV}+)(?=[A-Za-z0-9+\/=_.-]{8}))`, "gu")
// VENDOR and MASKED are index.mjs's, to the letter: a key's front that is no
// key on its own, and the ellipsis a mask carries.
const VENDOR = /^(?:sk-|sk_(?:live|test)_|gsk_|gh[pousr]_|xox[abposr]-|akia|asia|aida|aliyun|ssh-rsa|-----begin|sg\.|xapp-)/i
// vendorFrontKey is the card's vendorBodyKey, word for word: a key whose front
// is a vendor's is a key whatever its body's case and whether or not it
// carries a numeral — the front is the evidence. The body has to read as key
// material, not as a name's words: one unbroken run of 16+, 20+ of key
// alphabet with a numeral, or 12+ mixing both cases ("glpat-AbCdEfGhIjKlMn
// OpQrSt" is a key; "sk-anti-fraud-review-team" keeps its words).
// a page of tiny cells is key material's own only without a front: a key cut
// into one- or two-character cells starts with the key's front ("ms", "sk-…")
const PAGEY_FRONT = /^(?:ms-|ms_|sk-|sk_(?:live|test)_|gsk_|gh[pousr]_|github_pat_|xox[abposr]-|glpat-|akia|asia|aida|sg\.|xapp-)/i
const vendorFrontKey = (word) => {
  if (typeof word !== "string" || word.includes("…")) return false
  if (!fronted(word)) {
    // a front a copy glued behind another front's letters ("skghp_…",
    // "skxoxb-…") is the same front: the card searches inside the word for it,
    // and letters that are themselves no name are nothing to stand on. A frame's
    // mark is not that glue - "=AKIA…" is the label readers' work, and reaching a
    // front through it moved the terminal's mask off the span the card masks.
    VENDOR_SPAN.lastIndex = 0
    const m = VENDOR_SPAN.exec(word)
    VENDOR_SPAN.lastIndex = 0
    if (!m || m.index === 0) return false
    if (!/^[A-Za-z]+$/.test(word.slice(0, m.index))) return false
    return vendorFrontKey(word.slice(m.index))
  }
  const stripped = word.replace(FRONTED, "")
  const rest = stripped === word ? word.replace(VENDOR, "") : stripped
  if (!rest || !/^[A-Za-z0-9+/=.\_-]+$/.test(rest)) return false
  const pieces = rest.split(/[-_.\/]/).filter(Boolean)
  if (!pieces.length) return false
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
  // "ms-" is asked the same two questions as any other front, as on the card
  const altKey = (p) => p.length >= 12 && /[a-z]/.test(p) && /[A-Z]/.test(p) && !/[a-z]{3,}/.test(p) && !/[A-Z]{3,}/.test(p)
  const digitRun = (p) => /^[0-9]{11,}$/.test(p)
  return (
    /^(?:akia|asia|aida)[A-Z0-9]{11,}$/i.test(word) ||
    pieces.some((p) => p.length >= 16) || pieces.some(altKey) || pieces.some(digitRun) ||
    (rest.length >= 20 && pieces.length >= 3 && pieces.every((p) => /^[A-Za-z0-9]+$/.test(p)) && pieces.some((p) => /[0-9]/.test(p))) ||
    (pieces.length === 1 && rest.length >= 12 && /[0-9]/.test(rest) && /[a-z]/.test(rest) && /[A-Z]/.test(rest))
  )
}
// the same fronts, unanchored, with the key characters that follow: the span
// of a vendor key inside a larger word (a URL, a path, a header)
// the body may carry a character the ASCII pass cannot read — a Cyrillic
// look-alike, a full-width letter — and stopping there left the tail as
// written. The span runs over letters, numbers and marks of any script; what
// it stops at is whitespace, a quote and the ASCII punctuation that frames a
// value.
const VENDOR_SPAN = /(?:sk_(?:live|test)_|sk-ant-|sk-proj-|sk-|gh[pousr]_|github_pat_|xox[abposr]-|akia|asia|aida|ms-|aiza|(?:glpat-|gr1348id-|rtg-yr25fp-|ya29\.|atlassian[-_]|dop_v1_|figd-|glsa[-_]|tfpat[-_]|shpat[-_]|rc_token_|sonar_|pypi-)|sg\.|xapp-)(?:[\p{L}\p{N}\p{M}_+\/=.\-\\]|[\u00b7\u2022\u2219\u2027\u30fb\u22c5](?=[\p{L}\p{N}]))*/giu
// the front table of VENDOR_SPAN, anchored, for asking how long a front is: a
// path's folder reading keeps short fronts ("ghp_", "ms-") and masks long
// ones ("sk_live_", "glpat-")
const VSPAN_FRONT = /^(?:sk_(?:live|test)_|sk-ant-|sk-proj-|sk-|gh[pousr]_|github_pat_|xox[abposr]-|akia|asia|aida|ms-|aiza|(?:glpat-|gr1348id-|rtg-yr25fp-|ya29\.|atlassian[-_]|dop_v1_|figd-|glsa[-_]|tfpat[-_]|shpat[-_]|rc_token_|sonar_|pypi-)|sg\.|xapp-)/i
const MASKED = "…"
// the fronts the join walk reads as a key's own start behind a frame, and the
// ones VENDOR_SPAN gained on 11-22: a head that is one of these alone
// ("token=glpat-" TAB "AbCd…") is a truncated key, not a value's name, and the
// words after it are the same key's body whatever their length — unless one of
// them opens a front of its own (the walk checks that first)
const FRONTED = /^(?:sk-|sk_(?:live|test)_|gh[pousr]_|github_pat_|xox[abposr]-|ms-|akia|asia|aida|aliyun|sg\.|xapp-|glpat-|gr1348id-|rtg-yr25fp-|ya29\.|atlassian[-_]|dop_v1_|figd-|glsa[-_]|tfpat[-_]|shpat[-_]|rc_token_|sonar_|pypi-)/i
const fronted = (t) => VENDOR.test(t) || /^ms-/i.test(t) || FRONTED.test(t)

// A key the terminal coloured, a private key block, a JWT: each is one value
// whose parts are cut by characters the word readings stop at (an escape
// sequence, a line break, a dot). Asked piece by piece, the seam keeps eight
// contiguous body characters, so these shapes are read whole before any
// per-word pass writes a partial mask that hides them.
const ANSI_ESCAPE = String.raw`\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u009c\u001b]*(?:\u0007|\u009c|\u001b\\))`
// taken out only between two key characters: a coloured path's own word break
// and a trailing sequence after "ENOENT" are the text's, and joining what they
// separate read "…1234 ENOENT" as one key
const ANSI_IN_KEY = new RegExp(String.raw`(?<=[A-Za-z0-9+/=_.-])(?:${ANSI_ESCAPE})+(?=[A-Za-z0-9+/=_.-])`, "gu")
// an OSC that is never closed is a cut too when key material sits right in
// front of it: the rest of the line is the sequence's payload, and a payload
// carrying a key's body did reach the terminal whole. The guard asks for key
// material in front, so an ordinary coloured log line keeps its payload
const ANSI_OPEN_KEY = /([A-Za-z0-9+/=_.-]{8,})\u001b\](?:[^\u0007\u009c\u001b\n\r;]*;)?([^\u0007\u009c\u001b\n\r]*)/gu
// one side of a cut by an unterminated sequence: key characters, and a digit
// or both cases in them
const keyishSide = (x) => x.length >= 8 && /^[A-Za-z0-9+/=_.-]+$/.test(x) && (/[0-9]/.test(x) || (/[a-z]/.test(x) && /[A-Z]/.test(x)))
// the block is delimited by its BEGIN and END lines, and its interior may
// carry the standard header fields, a comment line, or a blank line
const PRIVATE_BLOCK = /-----BEGIN ((?:[A-Z]+ )*PRIVATE KEY)-----([\s\S]{0,65536}?)-----END \1-----/g
const DOTTED = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]+[ \t]{0,2}\.)[A-Za-z0-9_-]+(?:[ \t]{0,2}\.[ \t]{0,2}[A-Za-z0-9_-]+)+/g
const ESC = "\u001b"
const PRIVATE_LEAD = /-----BEGIN [A-Z ]*PRIVATE KEY-----/
const maskStructured = (s) => {
  // each shape is asked only when the text carries a sign of it: a page with
  // no escape character, no dot and no BEGIN line has nothing these readings
  // can take, and scanning it over spent the budget
  if (!s.includes(".") && !s.includes(ESC) && !PRIVATE_LEAD.test(s)) return s
  let x = s.replace(ANSI_IN_KEY, "")
  if (x.includes(ESC + "]")) {
    x = x.replace(ANSI_OPEN_KEY, (m, run, payload) => {
      // a cut is the key's only when the two sides of it both read as key
      // material; an identifier beside a title is the text's, not the key's
      const cut = keyishSide(payload) && (keyishSide(run) || /^[A-Z0-9]{8,}$/.test(run))
      return cut ? mask(run) : m
    })
  }
  return x
    .replace(
      PRIVATE_BLOCK,
      (_, kind, body) => `-----BEGIN ${kind}-----${mask(body.replace(/\s/g, ""))}-----END ${kind}-----`
    )
    .replace(DOTTED, (word, offset, whole) => {
      // a dotted prefix that ends its line with key material continuing on
      // the next one is a key the display wrapped, not a whole value: the
      // signature's tail sits on the next line (a JWT at a 130-column wrap
      // masked its first line here, the framed join behind this reading could
      // not reach past that mask, and the tail line printed thirteen
      // characters whole — measured 2026-12-07). Left as written, the framed
      // join reads the pair and masks it as the one key it is. The
      // continuation has to carry a digit or a capital, as every key
      // fragment does: a plain word on the next line ("unauthorized",
      // "configuration") was joined into the mask by the framed join's own
      // twelve-character rule, and the mask's last four then showed the
      // word's ("…ized"), found by the round-2 review. Trailing punctuation
      // and an indent are the line's own ("<key>,", "  <tail>").
      const cont = /^(?:[ \t]{0,8}[,.;:!?"'’”)\]}]{0,3}[ \t]{0,8})?\r?\n[ \t]{0,8}([A-Za-z0-9+/=_.-]{4,})/.exec(whole.slice(offset + word.length))
      if (cont && /[0-9]/.test(word) && /[0-9A-Z]/.test(cont[1]) && isKey(word + cont[1], false)) return word
      // the bodies sit at the even indexes and the written separators between
      // them at the odd ones, so a value the reading does not take rebuilds
      // with the text's own spelling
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
          let j = i + 4
          while (parts[j + 2] !== undefined && /^[A-Za-z0-9_-]{4,}$/.test(parts[j + 2])) j += 2
          const bodies = []
          for (let k = i; k <= j; k += 2) bodies.push(parts[k])
          out.push(mask(bodies.join(".")))
          i = j + 1
        } else {
          out.push(parts[i])
          i += 1
        }
      }
      return out.join("")
    })
}
// keyAt: a word is the front of a key when it is key-shaped on its own or
// carries a vendor's front. A front like "ghp_" or "sk-" is under every word
// floor, and a key cut by whitespace leaves it as a word of its own.
// keyAt: a word is the front of a key when it carries a vendor's front
// ("ghp_", "sk-", "ms-") or is key-shaped on its own
const keyAt = (w) => VENDOR.test(w) || /^ms-/i.test(w) || isKey(w)
// a body of a vendor key cut by whitespace keeps its prefix together — "ghp_"
// on one line and 1234 on the next is ghp_ 1234 — and nothing else is joined:
// a key-shaped word next to a prose word is a key's end (its own pass masks
// it by its own ends), and joining the prose would move the ends
const PREFIX = /^(?:sk_(?:live|test)_|sk-|gh[pousr]_|github_pat_|xox[abposr]-|akia|asia|aida)/i
// a word after the front continues it when it is key material the floors miss
// on its own: a digit in it, or a short piece with a capital
const continues = (w) => (/[0-9]/.test(w) || /[A-Z]/.test(w)) && !VENDOR.test(w)
const glued = (ws) => ws.map((w) => w[0]).join("")
// a delimiter written as an HTML entity or a percent-escape is a frame, not
// key material: "&#34;" and "%22" are quotes, and a frame that broke KEYCH
// left the key to the per-word pass, which masked each half on its own
const ESC_LEAD = /^(?:&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});|%2[27])/i
const ESC_TAIL = /(?:&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});|%2[27])$/i
// a frame's closing mark glued to a key's last piece — punctuation, or a quote
// written as an entity ("4000&#34;") — is the frame's, not the key's. The
// entity's digits read as key material to a plain trim, so the two are taken
// off together until neither matches.
const tailSplit = (t) => {
  // one character at a time from the end, with an entity taken whole: the
  // entity and the punctuation after it come in either order ("&#34;)" and
  // "&#34;"), and two fixed steps peeled "&\#34;)" as "&\#34" — the
  // entity's digits read as key material, its ";" went out with the bracket,
  // and a join that needed the semicolon to see the frame failed
  let cut = t.length
  // a full stop at the very end is the text's, not the key's ("…3456&#34;."):
  // no key ends in one, and the character class below keeps interior dots
  // (a JWT's separators) — read as key material, the stop hid the entity
  // behind it and the frame was never peeled
  if (cut > 0 && t[cut - 1] === ".") cut -= 1
  for (;;) {
    if (cut === 0) break
    const e = t.slice(0, cut).match(ESC_TAIL)
    if (e) {
      cut -= e[0].length
      continue
    }
    if (/[A-Za-z0-9+/=_.-]/.test(t[cut - 1])) break
    cut -= 1
  }
  return [t.slice(0, cut), t.slice(cut)]
}
// splitKey is spacedKey's reading for the keys that carry no front: a UUID, a
// ghp_ token, a digest, an ms- key cut where the front's own walk does not
// reach. spacedKey begins at an ms-/sk- front and reads on from there; a value
// with no such front was printed piece by piece, each under every floor on its
// own — measured: "123e4567-e89b-12d3-a45 6-426614174000" and
// "ghp_Abcd1234Efgh 5678Ijkl9012Mnop 3456Qrst" both went out as written.
//
// The reading is the same walk: pieces joined across a cut, and the moment the
// join reads as a key the run has found it. A piece that is a word ends the
// search, so a sentence's words are never glued into a key that is not there,
// and the join is only taken when it carries a digit — a key does, and the
// lists and prose a message carries do not.
// splitKeys is splitKey's walk that goes on after a hit: a page of keys cut
// the same way is one pass over its pieces, not one pass per key over the rest
// of the page. Each hit names its absolute span in s; the pieces between hits
// are the caller's to read. (The walk used to return its first hit, and the
// caller re-entered the whole reading on the rest of the text — a page of
// 1000 UUIDs took 16 s, four times longer for twice the page.)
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
// namePiece is a written name: an identifier a person named, not a group of a
// cut key. Its evidence is a spelled word inside it — three lower-case letters
// carrying a vowel and no consonant cluster a syllable cannot hold ("status",
// "retry", "code"; not "dcc" of a hex digest, not "ghp" of a front) — and
// capitals that are a name's: at most two in one run ("retryFalse",
// "ItemAlpha1"), or the piece's own first letter with a constant spelled after
// its word ("codeENOENT"). A key's group carries its capitals inside the run
// ("wJalrXUtn" is W, X, U) and no spelled word that long. A vendor's front is
// the key's own evidence whatever it spells behind it. (The card's own
// namePiece is the same question, word for word.)
const namePiece = (w) => {
  if (fronted(w)) return false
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
// audit, group 3). The spaced spelling is maskQuotedRun's own guard (named);
// this is the card's helper word for word.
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
const framedName = (n) => !VENDOR.test(n) && !keyRun(n) && !isKey(n, false)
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
  // outside the frame fails the member arm (it wants the name quoted), so it is left to the
  // reading below, the one that masks the value and keeps the mark — asking that reading of
  // the value alone declined a folder value and ate the name
  // ('token:"MyDirectory/SomeFolderName2024"' -> 'toke…024"').
  const core = frameCore(w)
  if (core === null) return false
  // what keeps a bare quoted value out of here is not this test — it is unanchored, and a
  // value written with a mark inside it ('"a=b/c=d"') is already refused by folderName's
  // component charset, so framedFolder is false before the name is asked. Widening that
  // charset has to bring this test along with it, or a value's own mark reads as a field name.
  return framedFolder(core) && /[A-Za-z_][A-Za-z0-9_.-]*(["'`]?\s*[:=]|=)/.test(core)
}
// wordyPiece is a written word or a name ("Qwen3-Max", "status200"): a run
// whose every piece is one is a caption list, not a key cut by spaces (the
// card's wordyRun asks the same question).
const wordyPiece = (w) => {
  if (fronted(w)) return false
  const runs = w.match(/[A-Za-z]+/g) ?? []
  if (runs.some((r) => /^[A-Z][a-z]{2,}/.test(r)) && runs.every((r) => (r.match(/[A-Z]/g) ?? []).length <= 2)) return true
  return namePiece(w)
}

function splitKeys(s) {
  // a page of one- and two-character pieces is the worst case for a walk that
  // starts at every piece, and no value this long is one key cut up (a 32 KiB
  // command line is the widest the reader lists): past this the other
  // readings still run. The walk is linear — a head reads at most 48 pieces
  // on — and the piece scans below are one pass each
  if (s.length > 32 * 1024) return null
  // a tab is a cut's spelling here — the gap grammar below reads across one —
  // and refusing the text for it left a key cut by a tab to the per-word pass,
  // which kept the seam ("AbCd1" TAB "234E…" printed "abcd1234")
  if (/(?:(?![\n\r\t])[\p{Cc}\p{Cf}])/u.test(s)) return null
  const pieces = [...s.matchAll(PIECE)].map((m) => ({ text: m[0], at: m.index }))
  if (pieces.length < 2) return null
  // a piece the cut left: key characters, under the width a cut's piece has
  // (a whole key is one piece, and spacedKey's business), and not a word
  // a piece of capitals is key material, not a word ("AKIAIOSF · ODNN7EXAMPLE"
  // is one key cut in two): the run reading exempts capitals for the same reason
  // a piece of letters that alternates case is key material too ("wJalrXUtnFEMI"
  // is the front of an AWS secret cut by its slashes and a space): a word
  // capitalises once ("McDonald"), and the run is only taken when the join
  // reads as a key, so a sentence's words are still never glued. A 16+
  // mixed-case run is key material whatever its transitions ("MNOPqrstUVWXZZZZ"
  // is a token's back half cut at the middle, one l-to-M capitalisation and
  // nothing more) — the same shape keyRun masks when the half stands alone
  const piece = (t) =>
    t.length <= 48 &&
    KEYCHARS.test(t) &&
    !(PROSE.test(t) && !/^[A-Z]+$/.test(t) && !keyedBody(t) && !((t.match(RUN) ?? []).some(keyRun)))
  // a frame's punctuation ("key=…", "(…)") is read by maskCut, whose head
  // begins after it; joining from the piece's own first character would take
  // the frame for key material ("key=AKIA…" masked from the "k")
  const framed = (t) => !/^[A-Za-z0-9]/.test(t) || /[=:([{,"']/.test(t)
  const MID = /[·•∙‧・]/
  const GAP = /^[ \t\r\n 　·•∙‧・]{1,3}$/
  // the slash is a key's own separator (an AWS secret: wJalr…/K7MDENG/…), so a
  // slash gap reads on like a space does — but only when the value does not
  // start like a path. "/var/folders/hq/q19jry…/T/…" joins into one key-ish
  // read (the segment carries digits and case), and a path must keep its shape.
  const SLASH = /^\/{1,3}$/
  const pathLed = PATHY.test(s) || /^[\\/]/.test(s)
  // the walk is skipped where it cannot find a key: a key needs a digit and a
  // letter within the pieces a head reads on, and both scans are one pass — a
  // page of "x x x …" or "1 1 1 …" has none in reach, and reading it piece by
  // piece was minutes of the hook's budget
  const nearest = (re) => {
    const next = new Int32Array(pieces.length + 1).fill(1e9)
    const test = typeof re === "function" ? re : (t) => re.test(t)
    for (let i = pieces.length - 1; i >= 0; i -= 1) next[i] = test(pieces[i].text) ? i : next[i + 1]
    return next
  }
  const nextDigit = nearest(/[0-9]/)
  const nextLetter = nearest(/[A-Za-z]/)
  // a vendor front is evidence without a digit ("glpat- AbCdEfGh…" is one
  // key cut after its front): the skip below would never begin the walk
  // there, and both halves printed whole
  const nextVendor = nearest((t) => fronted(t))
  const hits = []
  let resume = 0
  for (let from = resume; from < pieces.length - 1; from = resume) {
    resume = from + 1
    // (continue, not break: a page of prose has no key in reach at its first
    // piece and one at its last, and the scan has to reach it. The skip is
    // what keeps the walk linear — the page reads each piece once)
    if ((nextDigit[from] > from + 48 && nextVendor[from] > from + 48) || nextLetter[from] > from + 48) continue
    // a single-character piece is skipped: the character pass reads a run of
    // them whole ("9f8e 7d6c … b a 1 0"), and joining one to a key's tail took
    // the road's own prose with it ("… Y3z9 x x x x" read "Y3z9x" into the
    // key, and the next window read on from there). A slash after the letter
    // is the key's own cut, not the text's ("token: O/F46xsMfa-…",
    // "key=K9ymj/xp9-…": the letter and the segment after it are one value),
    // and a letter of that shape is one word in a walk of nine — the skip
    // still holds for a run of them
    // (the first skipped shape the digit too: a single digit in front of a
    // slash is no "letter and the segment after it" — a page of "a/1/" was
    // one walk per digit piece, and none of them ever read as a key)
    if (pieces[from].text.length === 1 && (!SLASH.test(s.slice(pieces[from].at + 1, pieces[from + 1].at)) || /^[0-9]$/.test(pieces[from].text))) continue
    // a quote written as an entity in front of the key ("&#34;123e…", "%22123e…")
    // is the frame's, not the key's: the piece behind it is the head, and the
    // frame prints in front of the mask
    const ent0 = pieces[from].text.match(ESC_LEAD)?.[0] ?? ""
    const headText = pieces[from].text.slice(ent0.length)
    // a short word of letters in front of a space-and-slash cut ("AbCd /1234-…")
    // is the key's own first piece: a wrapped line puts that space there, and
    // the join below is still the only thing that says it is a key
    const slashHeadWord =
      /^[A-Za-z0-9]{1,8}$/.test(headText) &&
      !pathLed &&
      /^ +\/{1,3}$/.test(s.slice(pieces[from].at + ent0.length + headText.length, pieces[from + 1].at))
    if ((!piece(headText) && !slashHeadWord) || framed(headText)) continue
    // a piece right behind a slash is a segment of a path, and the walk may
    // not go on across further slashes from there: a folder's own segment
    // carried a digit and a case mix ("/var/folders/hq/q19jry…/T/magpie"),
    // the slash joins read the path's segments as one cut key, and the path
    // printed as a mask against privacy.md's promise that a path keeps its
    // shape. The segment itself may still be key-shaped and is read below; a
    // key cut by its own slashes (an AWS secret) starts at its front, not
    // behind a slash
    const inPath = from > 0 && SLASH.test(s.slice(pieces[from - 1].at + pieces[from - 1].text.length, pieces[from].at))
    // a middot before the piece is a cut the other readings own: their walk
    // starts at the key's front, and starting a second one here took the
    // front's pieces for the text ("key=g·hp_1·23·…" came out
    // "key=g·hp_1…7890")
    if (from > 0 && MID.test(s.slice(pieces[from - 1].at + pieces[from - 1].text.length, pieces[from].at))) continue
    let joined = headText
    let best = -1
    // whether what has been read so far already reads as a key: the short-word
    // rule below is the run's own end, and it asked only after a second
    // piece had been taken (best is set at the bottom of the loop), so the
    // first word after a head that is already a key ("…3456 · x") was read
    // into the mask
    // a front-led head already is a key's own beginning: a word of one to
    // three lower-case letters after it is the text's ("ms-abcdefghijklmnop
    // is a credential" read "is" into the mask). A front alone ("ms-" at the
    // head of a cut) is not: the pieces behind it are the cut's own
    let readsKey = (headText.length >= 12 && /\d/.test(headText) && isKey(headText, false)) || (fronted(headText) && headText.length >= 16)
    // a capitalised word either side of a middot is the card's own separator
    // between two captions ("Qwen3-Max · Qwen3-Coder"), not one key's cut. A
    // key's front is exempt ("Ghp_Abcd1234" is capitalised like a caption)
    const caption = (t) => /^[A-Z][a-z]{2,}/.test(t) && !VENDOR.test(t)
    for (let k = from + 1; k < pieces.length && k - from <= 48 && joined.length < 96; k += 1) {
      const gapHere = s.slice(pieces[k - 1].at + pieces[k - 1].text.length, pieces[k].at)
      // a space and then a slash ("AbCd /1234-…", "123e4567 /-e89b-…"):
      // a wrapped line's cut can land after a hyphen, and the widest displays
      // put a space before the slash. The piece behind it is still the key's
      // when the join reads as one — which only the reading below can say.
      const slashGap = /^[ \t]+\/{1,3}$/.test(gapHere)
      const gapOkHere = (GAP.test(gapHere)) || (SLASH.test(gapHere) && !pathLed && !inPath) || (slashGap && !pathLed && !inPath)
      if (!gapOkHere) break
      if (MID.test(gapHere) && !VENDOR.test(pieces[from].text) && caption(pieces[k - 1].text) && caption(pieces[k].text)) break
      // a piece that opens its own front is a second key, not the first one's body:
      // joining them hid both ends behind one mask ("ms-a…5555")
      if (/^(?:ms-|sk-)/i.test(pieces[k].text)) break
      if (/^--[a-z-]+[^A-Za-z0-9]*$/.test(pieces[k].text)) break
      if (!piece(pieces[k].text)) {
        // a display cuts a key one piece at a time, and its last piece can be a
        // short word of capitals ("Ghp_…·Qrst", "…·789·0"): once the join reads
        // as a key, a piece of at most four letters behind a middot is its end.
        // A space is the text's ("no key ms-… for provider").
        if (best === k - 1 && MID.test(gapHere) && pieces[k].text.length <= 4 && /^[A-Za-z]+$/.test(pieces[k].text)) best = k
        // the frame's closing mark glued to the last piece is the frame's
        // ("…14174000)"): the key the piece ends is still the cut's, and
        // stopping here printed the whole second half as written. The mask
        // ends where the key does; the mark prints after it.
        const tailFree = tailSplit(pieces[k].text)[0]
        if (tailFree && tailFree !== pieces[k].text && piece(tailFree)) {
          const body = joined + tailFree
          if (body.length >= 12 && /\d/.test(body) && isKey(body, false)) {
            hits.push({ from: pieces[from].at + ent0.length, to: pieces[k].at + tailFree.length, body })
            resume = k + 1
            // the walk ended at this piece; a `best` found on the way is the
            // same key read shorter, and is not a second hit
            best = -1
            break
          }
        }
        // a query string glued to the piece is the page's: the piece is the
        // material in front of the '&', the run ends here, and the tail
        // prints behind the mask
        const [tq] = splitQuery(pieces[k].text)
        if (tq !== pieces[k].text && piece(tq)) {
          const body = joined + tq
          if (body.length >= 12 && /\d/.test(body) && isKey(body, false)) {
            hits.push({ from: pieces[from].at + ent0.length, to: pieces[k].at + tq.length, body })
            resume = k + 1
            best = -1
            break
          }
        }
        break
      }
      // a long numeral after the key is a count or a year, not the key's own
      if (VERNUM.test(pieces[k].text) && !/\d/.test(joined)) break
      // the rule maskCut applies once a cut is found: a word of one to three
      // lower-case letters after it is the text's ("no key ghp_… for
      // provider" keeps its "for", and "… Y3z9 x x x" keeps its x's)
      // (a piece of a key cut after its own front goes on where a piece of it
      // sits: "ms-foreign-…" cut into threes has "cde" and "f" for its last
      // pieces, and the run stopped at "9ab" — measured, twenty-four
      // characters of the body stayed on the terminal)
      if (
        (best > 0 || readsKey) &&
        /^[a-z]{1,3}$/.test(pieces[k].text) &&
        !(
          keyPiecey(pieces[k].text) ||
          nextPiecey(pieces[k + 1]?.text) ||
          // a one-character piece is a piece of a cut once the run so far
          // reads as a key and the character is hex ("…9ab cde f": the card's
          // own piece rule, and the narrow spelling keeps a sentence's "a"
          // out of it)
          (pieces[k].text.length === 1 && /^[0-9a-f]$/i.test(pieces[k].text) && isKey(joined, false))
        )
      ) break
      joined += pieces[k].text
      if (joined.length < 12) continue
      // a page's words and numbers ("aa bb 0 aa bb 1 aa bb 2 aa bb 3") is no
      // key cut: a key's own tiny pieces carry a capital, or one width — a
      // CLI line's fold turned four lines of a subprocess's error into
      // exactly this page — round-31 audit, group 3
      {
        const run = [headText, ...pieces.slice(from + 1, k + 1).map((t) => t.text)]
        const oneWidth = run.every((t) => t.length === run[0].length)
        if (run.length >= 4 && run.every((t) => t.length <= 3) && run.join("") === run.join("").toLowerCase() && !oneWidth) break
      }
      if (vendorFrontKey(joined) || (/\d/.test(joined) && isKey(joined, false))) {
        best = k
        readsKey = true
      }
    }
    // the run's longest reading is the key: a key cut into three pieces reads
    // as one at the second of them too, and masking there left the last piece
    // to the per-word pass ("ghp_…9012·IjKl…7890")
    if (best > 0) {
      // a sentence is the text's, not one key's cut (the card's guard):
      // "ModelScope20261031 is a …" read as a head and pieces
      const head0 = proseHead(headText)
      if (head0 && pieces.slice(from, best + 1).every((p) => prosePiece(p.text, head0))) continue
      const last = pieces[best]
      // (the body is the pieces the walk took, not the running join: the
      // short word behind a middot is the key's end and is only moved into
      // `best`, never added to the running string)
      const body = headText + pieces.slice(from + 1, best + 1).map((p) => p.text).join("")
      hits.push({ from: pieces[from].at + ent0.length, to: last.at + last.text.length, body })
      resume = best + 1
      continue
    }
  }
  return hits.length ? hits : null
}

// splitKey is the first hit in the shape the callers that read one key use
function splitKey(s) {
  const hits = splitKeys(s)
  if (!hits) return null
  const h = hits[0]
  return { pre: s.slice(0, h.from), body: h.body, post: s.slice(h.to) }
}

// a run of capitals and digits is a key written without its spaces
// ("AKIAIOSF", "AKIAIOSFODNN7EXA")
const capsPiece = (w) => /^[A-Z0-9]{4,}$/.test(w) && /[A-Z]/.test(w)
// tokenShaped is a /g pattern (used with replace); test() on it would carry
// lastIndex from one call to the next and answer false on the second look
const tokenShaped1 = new RegExp(tokenShaped.source, "iu")
const keyedBody = (body) => (body.match(/[a-z][A-Z]/g) ?? []).length >= 2 && /[A-Z]/.test(body) && /[a-z]/.test(body)
// a query string glued to a piece ("e4d3c2b1a0&page=2", "…&amp;page=2&n=1") is
// the page's, not the key's: the run reads the material in front of the first
// '&', the walk stops at the tail, and the tail prints behind the mask. A bare
// '&' names no value ("Tom&Jerry") and is no query — the word keeps its old
// reading and still breaks the run there. The card door keeps the twin.
const QUERY_TAIL = /^(?:&(?:amp;)?[A-Za-z][A-Za-z0-9_-]*(?:=[^\s&]*)+)+/
const splitQuery = (w) => {
  for (let i = w.indexOf("&"); i > 0; i = w.indexOf("&", i + 1)) {
    if (QUERY_TAIL.test(w.slice(i))) return [w.slice(0, i), w.slice(i)]
  }
  return [w, ""]
}
// A list of quoted pieces that joins to one key ("key: \"ms-aaaa\", \"1111-b\",
// \"2222-cccc\", \"3333-dddd\""): the card reads such a list through its
// quoted-run reading and masked it whole, while this door's word pass took
// each piece's frame off and found no head in it, so the list went out as
// written (round-31 parity sweep). The reading is the card's, with this
// door's own key question: the pieces of one list are the ones the list's
// separator links, and the joined body has to read as one key.
const QPIECE = /(["'`])([A-Za-z0-9+/=_.:-]{1,512})\1|“([A-Za-z0-9+/=_.:-]{1,512})”|‘([A-Za-z0-9+/=_.:-]{1,512})’/g
const QLINK = /^[ \t]{0,4},[ \t]{0,4}$|^[ \t]{1,4}$/
const QUOTED_VENDOR = /^(?:sk_(?:live|test)_|sk-|gsk_|gh[pousr]_|github_pat_|glpat-|xox[abposr]-|akia|asia|aida|aliyun|sg\.|xapp-|ms-)/i
// a join that carries a vendor's front is a key whatever its body's case: the
// front is the evidence. A provider id behind the front ("sk-preset",
// "sk-foreign") is a name: its pieces are words, and the join takes the
// front's own evidence only with a numeral or a vendor id's uppercase run
const quotedVendor = (b) => {
  if (!fronted(b)) return false
  const rest = b.replace(QUOTED_VENDOR, "")
  if (/^[a-z]+(?:[-_][a-z]+)+$/i.test(rest)) return /[0-9]/.test(rest) || /[A-Z]{6,}/.test(rest)
  return rest.length >= 8 && /^[A-Za-z0-9+/=_.-]+$/.test(rest)
}
// a piece continues the run while its material is short (the quoted-gap
// bound) or is a body the run reads on: a group that flips its case every
// character ("IjKlMnOpQrSt"). A piece with a front of its own does not
// continue it — two keys in a list are two values.
const quotedReadsOn = (t) => {
  if (t.mat.length <= 16) return true
  const x = t.mat
  if (x.length >= 7 && /[a-z]/.test(x) && /[A-Z]/.test(x) && !/[a-z]{3,}/.test(x) && !/[A-Z]{3,}/.test(x)) return true
  // a long body of alternating digits and letters ("e6f7a8b9c0d1e2f3a4b5c6d")
  // continues the run as a cut's group does (the card's readsOn has the same arm)
  return x.length >= 7 && /[0-9]/.test(x) && /[A-Za-z]/.test(x) && !/[A-Za-z]{3,}/.test(x)
}
const maskQuotedRun = (s) => {
  if (typeof s !== "string" || s.length > 32 * 1024) return s
  if (!/["'‘’“”`]/.test(s)) return s
  const pieces = []
  for (const m of s.matchAll(QPIECE)) {
    const mat = m[2] ?? m[3] ?? m[4]
    pieces.push({ mat, open: m.index, at: m.index + 1, end: m.index + 1 + mat.length, after: m.index + m[0].length })
  }
  if (pieces.length < 2) return s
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
    // a list of one piece is no list: the word readers own that piece
    if (items.length < 2) continue
    let i = 0
    while (i < items.length) {
      let j = i
      while (j + 1 < items.length && quotedReadsOn(items[j + 1])) j += 1
      const body = items.slice(i, j + 1).map((t) => t.mat).join("")
      // the joined pieces have to read as one key: the clean join, or the
      // span as it was written (the quotes and commas between the pieces are
      // this door's own bodyT). A list of words joins to a word no reading
      // takes, a list of names carries no numeral, a list of numbers no
      // letters.
      // a piece that is a whole key on its own is a value: the run it heads
      // merges only when the clean join reads as a key too ("5f3a9c1e7d6c5b4a"
      // "3f2e1d0c9b8a7654" is a 32-hex digest), not when only the span as
      // written does — the sixteen hex inside '{"request_id":"3f2b…","status"}'
      // made the span read as a key and pulled the next field into the mask
      // (round-31 audit, group 3)
      const whole = items[i].mat.length >= 12 && isKey(items[i].mat, false) && (fronted(items[i].mat) || /[0-9]/.test(items[i].mat))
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
        body.length >= 12 &&
        /[A-Za-z=-]/.test(body) &&
        (quotedVendor(body) || (/\d/.test(body) && (isKey(body, false) || (!whole && isKey(s.slice(items[i].at, items[j].end), false)))))
      ) {
        out.push(s.slice(from, items[i].at), mask(body))
        from = items[j].end
        i = j + 1
        continue
      }
      // a piece that is a whole key of its own is masked where it stands: the
      // list is a list of values, and the value before the next field of a
      // JSON line ('{"request_id":"3f2b1c4d5e6f7a8b","status":200}') is
      // masked on its own instead of being read with the field after it
      // (round-31 audit, group 3)
      const one = items[i]
      if ((j === i || whole) && one.mat.length >= 12 && isKey(one.mat, false) && (fronted(one.mat) || /[0-9]/.test(one.mat))) {
        out.push(s.slice(from, one.at), mask(one.mat))
        from = one.end
      }
      i += 1
    }
  }
  return out.length ? out.join("") + s.slice(from) : s
}
const maskCut = (s) => {
  // a body of many KiB of one-character words costs far more reading than a
  // card ever shows: past 32 KiB the pass is skipped, and the other readings
  // (linear in the text) still run
  if (s.length > 32 * 1024) return s
  // a middot or a bullet splits words here: it is one of the spellings a cut
  // arrives in ("ms-a·b·c"), and one word with middots inside it is a shape no
  // reading below can take apart
  const words = [...s.matchAll(/[^\s·•∙‧・]+/g)]
  if (words.length < 2) return s
  // a page of more than 4 096 pieces is not a key typed out: a key cut into
  // words is a few hundred pieces at most, and past this one every piece is
  // the per-word pass's (linear). The walk's own bounds keep it linear, but
  // a page of one-character words still pays a head's questions per word —
  // measured, 32 KiB of "a·b·…" pieces took 110 ms of the walk's cpu, and a
  // 4 MB page 7 s of the 26 it needed.
  if (words.length > 4096) return s
  const at = (i) => words[i].index
  const end = (i) => words[i].index + words[i][0].length
  const gap = (i) => s.slice(end(i - 1), at(i))
  // a middot or a bullet between pieces is a cut's other spelling
  // ("ms-a·b·c") when the run starts at a key's front or at one-character
  // pieces, or the join already reads as a key; a card's or a log's own
  // separators do not start at either
  const run = (i, k) => glued(words.slice(i, k + 1)).replace(MASKED, "")
  // a vendor front may itself be cut ("xox b-1 234 …"): the head's leading
  // letters and the next word's together carry it
  const frontSplit = (i) => i + 1 < words.length && /^[A-Za-z]+$/.test(words[i][0]) && words[i][0].length <= 5 && VENDOR.test(words[i][0] + words[i + 1][0])
  // a vendor front the display cut across a space ("github_pa t_AbCd…",
  // "sk_liv e_…", "xoxb -1234…"): the word is a prefix of a front and the
  // word after it completes the front and carries the body — round-31 audit,
  // group 3
  const FRONT_JOIN_AT = /^(?:github_pat_|gh[pousr]_|sk-|sk_(?:live|test)_|gsk_|glpat-|xox[abposr]-|ya29\.|sonar_|pypi-|ms-)/i
  const frontJoinHead = (i) =>
    i + 1 < words.length &&
    /^[A-Za-z_]+$/.test(words[i][0]) &&
    /^[ \t\u00a0\u3000]+$/.test(gap(i + 1)) &&
    FRONT_JOIN_AT.test(words[i][0] + words[i + 1][0]) &&
    !FRONT_JOIN_AT.test(words[i][0])
  const MIDDOT_GAP = /^(?:[ \t\u00a0\u3000]?[·•∙‧・]){1,2}[ \t\u00a0\u3000]?$/
  const wordLike = (w) => /^[A-Za-z]+$/.test(w) && /[a-z]/.test(w) && /[aeiouy]/i.test(w)
  // (the join's own reading is asked once a body of key length is on the
  // table: asking it at every middot re-read the run to its square)
  // a capitalised word is a caption, not a piece of a key, and two of them
  // either side of a middot are a list the card keeps ("Qwen3-Max ·
  // Qwen3-Coder"). A key's own front is exempt: "Ghp_Abcd1234" is capitalised
  // like a caption and is still the key's first piece
  const caption = (w) => /^[A-Z][a-z]{2,}/.test(w)
  const middotGap = (k, w0, i) => MIDDOT_GAP.test(gap(k)) && !(caption(words[i][0]) && caption(words[k][0]) && !VENDOR.test(words[i][0]) && !VENDOR.test(words[k][0])) && (w0.length <= 2 || VENDOR.test(w0) || /^ms-/i.test(w0) || frontSplit(i) || !wordLike(words[i][0]) || !wordLike(words[k][0]) || (end(k) - at(i) >= 20 && isKey(run(i, k - 1))))
  // a character cut: every piece one character ("A· K· I· A· …"), or a
  // vendor front cut in two and then one character at a time ("G· H· P· _· 1· 2· …")
  // — a shape the run below cannot read, because its prose test ends a run at
  // the first lower-case piece. Read here, on the pieces' own alphabet
  const cutGap = (k) => /^[ \t\u00a0\u3000\r\n]+$/.test(gap(k)) || MIDDOT_GAP.test(gap(k))
  // the key material of a word: what follows a frame's punctuation ("key=AK",
  // "(AK"), the word itself when it carries none. The frame stays as printed
  const frameAt = (w) => {
    // a path is not a frame: its words are the per-word pass's
    if (/[\\/]/.test(w)) return { mat: w }
    const lead = w.replace(/^[^A-Za-z0-9]+/, "")
    // a vendor's front carries its own hyphens ("sk-ant-"), so it is kept
    // whole; anything else is the letters and digits it ends with ("key=123e")
    const sep = Math.max(...'=:([{,"\''.split("").map((c) => lead.lastIndexOf(c)))
    const tail = sep >= 0 ? lead.slice(sep + 1) : lead
    // a piece of a digest is hex and its hyphens ("…=[123e4567-")
    // (a word with a middot in it is the cut's: its material is the word, so
    // the frame keeps no copy of key text — "123e4567-e89·b-" used to leave
    // "123e4567" in the frame and again in the mask)
    const cutMid = /[·•∙‧・]/.test(tail)
    // the word's trailing letters and digits are its material ("key=AK",
    // "NickName=[ghp_…"). A bare short numeral is not: "字ＡＢＣ12" ends in
    // "12", and taking that for a head made every word of a page one, each
    // with a 48-word scan behind it (measured: 25 KB took 19 s before this
    // floor). A key behind a frame is never two digits long
    const trailing = tail.match(/[A-Za-z0-9]+$/)?.[0] ?? ""
    // (the word's own tail is key material only when the word frames it —
    // "key=AK", "NickName=[ghp_…" — or when it is a vendor/ms- front or a
    // digest piece. A word's last letters are the word's: "check-in" ended in
    // "in" and "failed:" in "failed", and either read as a head with a scan
    // behind it, the sentence's own words joining into one "key")
    const framedSep = sep >= 0 || /^[^A-Za-z0-9]/.test(w)
    // a piece of a digest is four characters at least, or carries a letter
    // (a hex run of "12" is no key's front, and reading it as one made every
    // word of a page a head)
    const digestTail = /^[0-9a-f-]+$/i.test(tail) && (tail.length >= 4 || /[A-Za-z]/.test(tail))
    // a frame's fragment is key material when it carries a digit or a capital,
    // is too short to be a word ("key=g", "(AK"), or is long enough to be a
    // body; a word behind a frame ("failed:", "Session") is the text's
    return { mat: fronted(tail) || digestTail || cutMid ? tail : framedSep && (/\d/.test(trailing) || /[A-Z]/.test(trailing) || trailing.length <= 3 || trailing.length >= 16) && !(/^--/.test(w) && !/[0-9A-Z]/.test(trailing)) ? trailing : "" }
  }
  // a piece's own spelling may carry the text's punctuation ("0.", "1,")
  // a single hyphen a key was cut at ("… 7·-·e …") is a piece too
  const one = (w) => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "").length === 1 || /^[^A-Za-z0-9]$/.test(w)
  // a key written one character per word is at most a few hundred pieces; a
  // page of them is not a key typed out, and reading every start of it is
  // quadratic (measured: 32 KiB of "A A A …" took 2 s)
  const out = []
  let from = 0
  for (let i = 0; i < words.length; i += 1) {
    // a pair either side of a line break — the break of a wrapped copy, where
    // nothing in between is prose — read joined: the second half of a key
    // behind its front ("ghp_\n1234AbCd…", "no key ghp_\n1234…"). The front
    // is a bare prefix ("ghp_", "sk-", "AKIA"), a word no key floor keeps.
    const brk = i > 0 && /^\r?\n$/.test(gap(i))
    const bare = i > 0 && (PREFIX.test(words[i - 1][0]) || (!keyAt(words[i - 1][0]) && words[i - 1][0].length < 12))
    if (brk && bare && continues(words[i][0]) && end(i) - at(i - 1) >= 20) {
      const pair = glued([words[i - 1], words[i]])
      if (!pair.includes(MASKED) && isKey(pair, false)) {
        out.push(s.slice(from, at(i - 1)), mask(pair))
        from = end(i)
        i += 1
        continue
      }
    }
    // a run is read from a head: a word carrying a vendor's front or the ms-
    // shape written with its body cut off ("ms-f"), or a run of capitals and
    // digits (a key written without its spaces), or a piece of a key written
    // one character per word. Anything else is the per-word pass's
    // ("spawnSync /tmp/…" is a sentence, not a cut).
    const w0 = words[i][0]
    // a query string glued to the head is the page's: every question the head
    // is asked is asked of the material in front of the '&', and the tail
    // falls inside the span the mask covers
    // the broken line's own punctuation is not part of the word: a wrapped
    // key's first line ends "…ef56," and the glued comma failed every
    // anchored head test (a bare hex or lower-case head is judged whole),
    // so the run never started and the tail line printed beside the first
    // line's mask — eight characters of the key at the seam (measured
    // 2026-12-07 on 16ac80c too)
    const wq0 = splitQuery(w0)[0].replace(/[,.;:!?"'’”)\]}>]+$/, "")
    // a label that ends on its colon names the value in the next word: the
    // label is no key's head, and the value behind it is the per-word pass's
    // (the card's gluedHead keeps the name the same way). A bare hex word
    // passed the digest head test, and the mask took the label with the value
    // ("abcdef12: 9a8b7c6d5e6f7a8b" came out "abcd…7a8b") — round-31 audit,
    // group 5. A key is never spelled with a colon on its end.
    if (w0.endsWith(":") || w0.endsWith("：")) continue
    // a key cut once by a space whose halves flip case every character
    // ("AbCdEfGh IjKlMnOpQrSt"): neither half is a word — a word keeps three
    // of its letters in one case in a row — and the join reads as a key. The
    // run walk below took each half for a long piece of prose and ended before
    // the mask, so the pair is read here, before the heads.
    const flipGroup = (w) => w.length >= 4 && /^[A-Za-z]+$/.test(w) && /[a-z]/.test(w) && /[A-Z]/.test(w) && !/[a-z]{3,}/.test(w) && !/[A-Z]{3,}/.test(w)
    if (flipGroup(wq0) && i + 1 < words.length && /^[ \t\u00a0\u3000]+$/.test(gap(i + 1))) {
      const joined = w0 + words[i + 1][0]
      if (flipGroup(words[i + 1][0]) && joined.length >= 20 && isKey(joined, false)) {
        out.push(s.slice(from, at(i)), mask(joined))
        from = end(i + 1)
        i += 1
        continue
      }
    }
    // a key written one character per word runs four or more such pieces
    // together ("A· K· I· A· …" is privacy.md's own example) — a single
    // short word beside a long one is not a head, and asking after it at
    // every position is what made a body of them quadratic
    const tiny = wq0.length <= 2 && words[i + 3] !== undefined && words.slice(i, i + 4).every((x) => x[0].length <= 2)
    const msHead = /^ms-/i.test(wq0) && !isKey(wq0) && !/^ms-[\x21-\x7e]{11,}$/i.test(wq0)
    // a key cut inside a mixed-case word ("wJal rXUt nFEM …" is an AWS
    // secret): the join has to be a key of its own, which a sentence's first
    // word after a path is not
    const mixedHead = wq0.length <= 16 && /[a-z]/.test(wq0) && /[A-Z]/.test(wq0) && !/^[A-Z][a-z]+$/.test(wq0)
    // a vendor front itself cut in two ("xox b-1 234 …", "ghp _1234 …"): the
    // front is not a word any floor keeps, and the cut falls inside it
    const frontish =
      wq0.length <= 5 &&
      /^[A-Za-z]+$/.test(wq0) &&
      i + 1 < words.length &&
      (VENDOR.test(wq0 + words[i + 1][0]) || VENDOR.test(wq0 + words[i + 1][0].slice(0, 2)))
    // a piece of a digest ("9f8e 7d6c …", "9f8e·7d6c·…", "123e4567-e"): hex
    // with a digit in it, which no word of prose is, and the hyphens a UUID's
    // pieces carry. The card reads the same run
    const digestPiece = (w) => /[0-9]/.test(w) && /^[0-9a-f-]+$/i.test(w) && !/^-+$/.test(w)
    const hexHead = digestPiece(wq0)
    // a key written in one lower-case alphabet ("abcd1234efgh 5678ijkl9012
    // mnop3456"): the card takes the same run, and no head reading above does
    // — a piece of it is no vendor front, carries no capital, is no digest and
    // is longer than a front's. The run still has to read as one key joined
    // below, so a page of words with numerals is not taken
    const lcHead = wq0.length >= 4 && /^[a-z0-9]+$/.test(wq0) && /[0-9]/.test(wq0) && /[a-z]/.test(wq0)
    // a head behind a frame's punctuation ("key=AK IA…", a JSON quote, a
    // bracket): the key material is what follows the frame, and the frame
    // itself is kept as printed. Two characters of it at least — a single
    // letter behind a frame is the per-word pass's ("NickName=[A") — and the
    // run still has to read as a key below
    const { mat } = frameAt(wq0)
    // a word with no frame may carry the key's head inside it ("no key
    // ms-aaaa…"): its part that reads as a digest. A path is not read that
    // way ("/tmp/ms-ZZZZ…" is masked as the token it is, by the per-word pass)
    // (a bare short numeral is no key's band either: "字ＡＢＣ12" carries a
    // "12", and reading that as a head made every word of a page one. A key
    // behind a frame is four characters at least, or carries a letter)
    const band = /[\\/]/.test(wq0) || fronted(wq0) ? undefined : (wq0.match(/[A-Za-z0-9]+/g) ?? []).find((b) => digestPiece(b) && (b.length >= 4 || /[A-Za-z]/.test(b)))
    // (a word that opens with a vendor front is the key's from its first
    // character: a digest band inside it — the "12" of "ghp_12" — is not a
    // frame, and the four characters the mask shows would be that band)
    // a word whose own spelling is a key is the head whole: the band reading
// took only the first run of a hyphenated digest ("9f8e7d6c" of a UUID), and
// a run that began there never read as a key whole — the prose break ended it
// and two keys in one sentence were masked as one span ("the log said
// 9f8e…4000" swallowed "and then")
    const t0 = mat !== wq0 && mat.length >= 2 ? mat : band && band.length >= 2 && !VENDOR.test(wq0) && !/^ms-/i.test(wq0) ? (wq0.indexOf(band) === 0 && isKey(wq0, false) ? wq0 : band) : wq0
    // the head's key material with its frame kept outside the mask
    const tailHead = t0 !== w0
    // (a frame whose material is one character is no head's: "NickName=[1,"
    // read the name into the key and masked a list of ones. The word's own
    // shape can still start a run — a whole key-shaped word is the key
    // whatever stands in front of it — but being a mixed-case word behind a
    // frame is not enough)
    const framedOne = mat !== wq0 && mat.length < 2
    if (!VENDOR.test(wq0) && !capsPiece(wq0) && !msHead && !tiny && !mixedHead && !frontish && !hexHead && !tailHead && !lcHead && !frontJoinHead(i)) continue
    if (framedOne && !VENDOR.test(wq0) && !capsPiece(wq0) && !msHead && !frontish && !hexHead && !lcHead && !frontJoinHead(i)) continue
    // two key-shaped words are two keys when a front shows on one of them:
    // one mask for both would hide the second's front ("ms-aaaa… ms-zzzz…"
    // is not one key). Two bare halves ("AbCd1234EfGh5678 AbCd1234EfGh5678")
    // are read on instead — a cut key's halves have no front, and masking
    // them apart kept eight characters at the seam
    const pairOfKeys =
      i + 1 < words.length &&
      /^[ \t\u00a0\u3000]+$/.test(gap(i + 1)) &&
      keyAt(words[i][0]) &&
      keyAt(words[i + 1][0]) &&
      (fronted(words[i][0]) || fronted(words[i + 1][0]))
    let j = i
    let head = i
    // the last word a run read, and whether anything in it was key material:
    // a start that found neither hands the scan on to there ("A A A …" is one
    // pass, not one run per word), while a run that saw a digit or a front may
    // still hold a key's head further on and is read word by word
    let last = i
    let sawKey = false
    let body = t0
    let sawHard = /[A-Z]/.test(t0) || /\d/.test(t0)
    // the pieces read so far, kept as they are read: slicing them out of the
    // word list at every piece is what made a page of tiny words take seconds
    const pieces = [t0]
    // the questions below asked of the pieces, kept as they are read (asking
    // each of them again at every piece read a page of tiny words to the square)
    // A run of pieces of nothing but digits is no key whatever follows it
    // (the cut test says so), and a page of short words with digits in them
    // made every word a head with a 48-word scan behind it: asked per piece,
    // that was quadratic (measured: 25 KB of them took 1.1 s). Kept as they
    // are read, and the scan below leaves the run as soon as it cannot be a
    // key.
    let allNumeric = /^[0-9]*$/.test(t0)
    let proseCount = 0
    const notePiece = (w) => {
      if (!/^[0-9]*$/.test(w)) allNumeric = false
      if (w.length >= 4 && /^[a-z]{4,}$/.test(w) && !VENDOR.test(w)) proseCount += 1
    }
    if (!/^[0-9]*$/.test(t0)) allNumeric = false
    let anyDigit = /[0-9]/.test(t0)
    let anyCap = /[A-Z]/.test(t0)
    // (a key is shorter than 128 characters, and every reading below is asked
    // of the body joined so far: a page of short words that each looked like a
    // head read bodies of 300 characters 48 times apiece, which was quadratic
    // in the page — measured, 25 KB took 5 s. The bound is not reached by a
    // key, and it stops the walk instead of reading a body that cannot be one)
    // (a front-led run is read past the 128-character prose bound: a
    // fine-grained GitHub PAT runs past ninety characters on its own, and a
    // bound there masked the front and left the rest beside the mask)
    // the gap a run is read across is blanks or a line break — carrying the
    // broken line's own punctuation and indent ("…ab78,\n5f3a…",
    // "…ab78  \n  5f3a…"): refusing those left the second line beside the
    // first line's mask, and the mask's own last four plus the printed head
    // made eight contiguous characters of the key (measured 2026-12-07 on
    // 16ac80c too)
    const runGap = (k) =>
      (/^[ \t\u00a0\u3000\r\n]+$/.test(gap(k))) ||
      (/^(?:[ \t\u00a0\u3000]{0,8}[,.;:!?"'\u2019\u201d)\]}]{0,3})?[ \t\u00a0\u3000]{0,8}\r?\n[ \t\u00a0\u3000]{0,8}$/.test(gap(k)) && words[k][0].length >= 4)
    for (let k = i + 1; !pairOfKeys && k < words.length && k - i <= 48 && (body.length < 128 || VENDOR.test(t0)) && (runGap(k) || middotGap(k, wq0, i)); k += 1) {
      const x = words[k][0]
      // a query string glued to a piece is the page's: the piece is asked as
      // the material in front of the '&', the walk stops here, and the tail
      // prints behind the mask
      const xq = splitQuery(x)[0]
      const xQt = splitQuery(x)[1]
      // a frame's closing mark — punctuation, a sentence's full stop, or a
      // quote written as an entity — glued to a piece ("…14174000&#34;") is the
      // frame's, not the key's: judged on its whole spelling the piece failed
      // the long-word guard and the walk broke there, and the key's second
      // half printed as written
      const xg = tailSplit(xq)[0]
      // a word the shell spells as a long flag ("--status") is the text's:
      // joining it hid the rest of the line ("--dir … --status" printed
      // "--dir1…atus"), and a key's continuation is never spelled with a
      // double dash
      if (/^--[a-z-]+[^A-Za-z0-9]*$/.test(x)) break
      // a protocol name and a three-digit status is a status line, not a key
      // written without its spaces ("HTTP 500 Internal Server Error" printed
      // as "HTTP…rror"); the card reads it the same way
      if (k === i + 1 && /^\d{3}$/.test(x) && /^(?:HTTP|HTTPS|TLS|SSL|FTP)$/i.test(w0)) break
      // a numeral-only head and a capitalised word after it is a status line
      // ("500 Internal Server Error"), not a key written without its spaces —
      // the same rule the card's run reader keeps
      if (k === i + 1 && /^[A-Z][a-z]+$/.test(x) && /^[0-9]+$/.test(body)) break
      // a short word of the text's ends the run once a cut has been read
      // ("no key abcd… mnop3456 for provider" keeps its "for"): the pieces of
      // a key that are one to three letters are read before the cut is found
      // (the "a" of "sk-a nt-a pi03"), and a word after it is the text's.
      // (a run whose body already reads as a key is complete: the word after
      // it is the frame's — "ghp_…Qrst, for provider" read "for" into the
      // mask, and the mask ended ",for")
      // (a piece of a key cut after its own front is read on where a piece of
      // it sits — the same reading the cut walk above takes: "ms-foreign-…"
      // cut into threes ends at "9ab" without it, and twenty-four characters
      // of the body stay on the terminal)
      if (
        /^[a-z]{1,3}$/.test(xq) &&
        !VENDOR.test(xq) &&
        (j > i || isKey(body)) &&
        !(keyPiecey(x) || nextPiecey(words[k + 1]?.[0]) || (x.length === 1 && /^[0-9a-f]$/i.test(x) && isKey(body)))
      ) break
      last = k
      if (/[0-9]/.test(xq) || VENDOR.test(xq)) sawKey = true
      // every piece is short enough or a vendor front; a word of a sentence in
      // between ("the log said") goes on only when what follows is key-shaped
      // again and the body has a capital or a digit — an echo's own words
      // ("aaabbb… x aaaccc… 1234", one piece between two of the key's)
      // a long piece of the key alphabet with a digit and both cases is a
      // key's own body, not a word of prose ("NickName=[ghp_Ab· Cd1234…", the
      // piece after the cut is 32 characters and the word guard broke the run
      // there, leaving the half as written). A word a person wrote has no
      // digit or no case mix.
      const bodyish = /^[A-Za-z0-9+/=_.-]{17,}$/.test(xg) && /[0-9]/.test(xg) && /[A-Z]/.test(xg) && /[a-z]/.test(xg)
      // a piece that alternates case every character ("IjKlMnOpQrSt") is a
      // key's group, not a word: a word keeps three of its letters in one
      // case in a row. The long-piece guard above would take it for prose and
      // end the run before the key ("AbCdEfGh IjKlMnOpQrSt")
      const flipped = xg.length >= 7 && /[A-Za-z]/.test(xg) && !/[a-z]{3,}/.test(xg) && !/[A-Z]{3,}/.test(xg) && /[a-z]/.test(xg) && /[A-Z]/.test(xg)
      if (xg.length > 16 && !bodyish && !flipped && !VENDOR.test(xg) && !(/^[0-9a-f-]+\.?$/i.test(xg) && /[0-9]/.test(xg)) && !frontJoinHead(i)) break
      // a piece of capitals and digits is key material ("xox b-1 234 567 890
      // 12- …" is one key cut into threes): a key is written in capitals and
      // digits more often than a word of prose is
      // the cut of a vendor front into capitals and digits ("xox b-1 234 567
      // 890 12- …"): the piece after the front starts with a digit, the pieces
      // are short, and none is a capitalised word ("Release", "Notes")
      const capsy = i + 1 < words.length && /^-?[0-9]/.test(words[i + 1][0]) && xq.length <= 16 && /[A-Z0-9]/.test(xq)
      body += xq
      pieces.push(xq)
      notePiece(xq)
      if (!sawHard && (/[A-Z]/.test(xq) || /\d/.test(xq))) sawHard = true
      if (!anyDigit && /[0-9]/.test(xq)) anyDigit = true
      if (!anyCap && /[A-Z]/.test(xq)) anyCap = true
      // the head is not a word of the run's own: "xoxb -123 4567 …" begins at
      // a front cut in two, and reading the front as prose ended the run
      // a piece joined by a middot or a bullet is key material whether or not
      // it reads as a word ("ms-f·orei·gn-0·…"): the card's separators are the
      // ones with a word on both sides, and those a run started at a key's
      // front can still be checked against the key below
      const mid = MIDDOT_GAP.test(gap(k))
      const prose = !mid && proseCount > 0
      // (the head's own material counts: "abcd1234efgh 5678ijkl9012 mnop3456"
      // read its first piece as prose and ended the run there, and the key
      // stayed on the terminal whole)
      // a hex-letter-only piece after key material with a digit ("bcdef",
      // the last group of a digest cut at twelve characters) is the key's,
      // not prose: the word-shaped guards read it as a lower-case word
      if (prose && !(/^ms-/i.test(wq0) && tokenShaped1.test(body) && msKey(body, false)) && !((keyAt(xq) || /^[a-f]+$/i.test(xq)) && sawHard)) continue
      // the body of a key cut by spaces: 20+, a key-shaped run in the head —
      // the front, or the word after it ("ghp_ 1234 AbCd…"; "sk-a nt-a pi03…"
      // is a vendor key whose body is all its pieces, and the head's run is
      // no key on its own: sk / ant / a are all short)
      // the body is a key when it reads as one written: joined it reads as the
      // ms- shape with its body intact ("ms-f orei gn-0 1234 …"), or the key it
      // writes joined is one word ("sk-a nt-a pi03…" is
      // sk-ant-api03-Eyai1pkJrF_Kbwt), or — from a vendor front — the head
      // flips case inside itself. A word after the first piece is prose
      // ("sk-preset-20261031 is a provider id")
      // ("sk-a" is not a vendor front, and the vendor front of "sk-preset" is
      // the whole word; either way the words after the first piece are prose)
      // a lower-case run of four or more letters after the head is prose, or
      // a path's word ("/tmp/ms-ZZZZ…"): a key's pieces carry capitals or
      // digits
      const plain = xq.length > 4 && /^[a-z]{4,}$/.test(xq) && !VENDOR.test(xq)
      // a bare front (ghp_, sk-, xoxb-) is a word no key floor keeps, and the
      // pieces after it are the key; a vendor-like word that carries more than
      // the front ("sk-preset-20261031") is a provider id, and its run only
      // counts when the join is a key of its own
      const bareFront = VENDOR.test(pieces[0]) && pieces[0].length <= 8
      // a front cut in two leaves a shorter body than the floor reads: the
      // front itself is half of it ("xoxb-12345678901" is 16 characters), and
      // the front's own evidence stands in for the missing four
      const capMixed = anyDigit && anyCap
      const capFront = /^[a-z]{1,5}$/.test(pieces[0]) && /[0-9]/.test(pieces[1]) && /[A-Za-z]/.test(pieces[1])
      const shortFront = frontish && pieces.length >= 3 && anyDigit
      // a body of digits only is no key's: the run cannot become one by
      // reading on, and every reading below would be asked at every piece
      if (allNumeric) continue
      // a page's words and numbers ("aa bb 0 aa bb 1 aa bb 2 aa bb 3") is no
      // key cut: a key's own tiny pieces carry a capital, or one width — a
      // CLI line's fold turned four lines of a subprocess's error into
      // exactly this page — round-31 audit, group 3
      {
        const run = pieces
        const oneWidth = run.every((t) => t.length === run[0].length)
        if (run.length >= 4 && run.every((t) => t.length <= 3) && run.join("") === run.join("").toLowerCase() && !oneWidth) continue
      }
      // (a frame's closing mark glued to the last piece — "…14174000)" — is
      // the frame's: the body is asked without it, and it prints after the
      // mask)
      const bodyT = tailSplit(body)[0].replace(/\.$/, "")
      // a key cut by whitespace need not carry a digit: a run whose every
      // piece flips case ("AbCdEfGh IjKlMnOpQrSt") is a key's own shape, and
      // the join has to read as a key of 20+, as it does below
      const flipsWhole = pieces.length >= 2 && /[a-z]/.test(bodyT) && /[A-Z]/.test(bodyT) && !pieces.some((w) => /[a-z]{3,}/.test(w))
      const cut =
        (/\d/.test(bodyT) || flipsWhole || fronted(pieces[0]) || frontJoinHead(i)) &&
        bodyT.length >= (frontish ? 16 : 20) &&
        !bodyT.includes(MASKED) &&
        // a middot or a bullet is a cut's spelling too, and the key it writes
        // is the characters joined without them
        // (a body of nothing but digits is no key's, and some of the readings
        // below re-read it at every piece: asked once, at the floor)
        (anyCap || !/^\d+$/.test(bodyT)) &&
        !/^\d+$/.test(bodyT.replace(/[^A-Za-z0-9]/g, "")) &&
        // (a body whose letters are one word — "NickName=[1, 1, …]" — is a
        // frame, not a key's front: a key carries other marks with its letters)
        (/[\d]/.test(bodyT.replace(/[^A-Za-z0-9]/g, "").replace(/^[A-Za-z]+/, "")) || !isKey(bodyT.replace(/[^A-Za-z]/g, ""), false) || fronted(pieces[0]) || frontJoinHead(i)) &&
          (isKey(bodyT, false) ||
          // the key the pieces write when the card's own separators — the
          // middots and the hyphens a UUID is drawn with — are left out
          (mid && isKey(bodyT.replace(/[·•∙‧・]/g, ""), false)) ||
          (mid && isKey(bodyT.replace(/[·•∙‧・-]/g, ""), false)) ||
          (msHead && tokenShaped1.test(bodyT) && msKey(bodyT, false) && !pieces.some((w) => /^[A-Za-z]{2,}$/.test(w) && !VENDOR.test(w) && w !== w0)) ||
          (bareFront && !plain && (pieces[0] + pieces[1]).match(/[A-Za-z0-9]+/g) ? (pieces[0] + pieces[1]).match(/[A-Za-z0-9]+/g).some((r) => keyRun(r) || r.length >= 4 || keyedBody(bodyT)) : false) ||
          (capsy && (capMixed || capFront) && !pieces.some((w) => /^[A-Z][a-z]{3,}$/.test(w))) ||
          (shortFront && !pieces.some((w) => /^[A-Z][a-z]{3,}$/.test(w)))) &&
        (k - i >= 2 || !bareFront || bodyish)
      if (!cut) continue
      j = k
      if (xQt) break
    }
    if (j === i) {
      if (!sawKey && last > i) i = last
      continue
    }
    // a sentence is the text's, not one key's cut (the card's guard): a
    // wordy head and every piece a word — behind a host:port or capitals, a
    // piece in capitals too
    // ...or every piece is a written name: a list of names ("status200",
    // "retryFalse", "codeENOENT") joins to a body that flips its case at the
    // joins, which is what a key's body looks like — and the list went out as
    // one mask ('["status200", "retryFalse", "codeENOENT"]' came out
    // '["stat…OENT"]') — round-31 audit, group 3
    {
      const head0 = proseHead(wq0)
      if ((head0 && words.slice(i, j + 1).every((x) => prosePiece(x[0], head0))) || words.slice(i, j + 1).every((x) => namePiece(x[0]))) {
        if (!sawKey && last > i) i = last
        continue
      }
    }
    // the head's frame is kept as printed and only its key material goes into
    // the mask ("key=AK IA…", "no key ms-aaaa…" loses none of its "no key")
    // a word read whole starts its key material where its material does: the
    // frame in front of it ("(ghp_…") is kept, and the four characters the
    // mask shows are the key's, not the frame's leftovers
    const keep = s.slice(at(i), at(i) + w0.length).indexOf(t0)
    const parts = [t0, ...words.slice(i + 1, j + 1).map((w) => splitQuery(w[0])[0])]
    // a word of nothing but punctuation is the frame's ("(… )"), not the
    // key's: the mask's last four characters are the key's own
    // a frame's closing mark glued to the last piece ("…14174000)") is the
    // frame's, not the key's: the mask shows the key's own four characters and
    // the mark prints after it
    const lastMark = parts.length > 1 ? parts[parts.length - 1].slice(tailSplit(parts[parts.length - 1])[0].replace(/\.$/, "").length) : ""
    if (lastMark && lastMark !== parts[parts.length - 1]) parts[parts.length - 1] = parts[parts.length - 1].slice(0, -lastMark.length)
    let tailP = lastMark
    if (parts.length > 1 && !/[A-Za-z0-9]/.test(parts[parts.length - 1])) {
      // the whole part is the mark ("(… )", a tail the cut read along with the
      // key — a CJK word, say): lastMark already IS this part, and adding the
      // popped copy again printed it twice ("x=…3456 后续" came out
      // "…3456后续后续", and the same for a trailing ".")
      const popped = parts.pop().replace(/^[A-Za-z0-9]+/, "")
      tailP = popped === lastMark ? popped : lastMark + popped
    }
    // a query tail that stopped the walk prints behind the mask: the page's
    // own characters, no key material in them
    const qTailOut = splitQuery(words[j][0])[1]
    if (qTailOut && j > i && tailP === lastMark) tailP += qTailOut
    const keyText = parts.join("").replace(MASKED, "")
    out.push(s.slice(from, at(i) + keep), mask(keyText.replaceAll(MASKED, "")), tailP)
    from = end(j)
    i = j
  }
  // the character runs are read after the runs above, on the text they left:
  // a key typed one character at a time is the last shape to look for, and a
  // page of such pieces is not a key typed out

  const singles = words.reduce((n, w) => n + (w[0].length === 1 ? 1 : 0), 0)
  const chars = []
  let cfrom = 0
  for (let i = 0; i < words.length && singles <= 512; i += 1) {
    // a piece inside a run already read is not a head
    if (words[i][0].length === 1 && i > 0 && MIDDOT_GAP.test(gap(i)) && words[i - 1][0].length === 1) continue
    // a piece that stands behind a frame's punctuation ("key=1·2·3·…") is
    // the first of the run: the frame is kept as printed
    const piece = words[i][0]
    const { mat } = frameAt(piece)
    const pieceOk = piece.length === 1 || (mat.length === 1 && piece.endsWith(mat))
    if (!(pieceOk || (/^[A-Za-z]{1,3}$/.test(piece) && i + 1 < words.length && one(words[i + 1][0]) && cutGap(i + 1)))) continue
    let k = i
    while (k + 1 < words.length && k - i <= 96 && cutGap(k + 1) && one(words[k + 1][0])) k += 1
    // the last piece's trailing punctuation is the text's own ("… 0."), not
    // key material: the mask stops before it
    const last = words[k][0].replace(/[^A-Za-z0-9]+$/, "")
    const got = (piece.length === 1 ? piece : mat) + glued(words.slice(i + 1, k)) + last
    if (k > i && got.length >= 20 && isKey(got, false)) {
      const keep = piece.length - (piece.length === 1 ? 1 : mat.length)
      chars.push(s.slice(cfrom, at(i) + keep), mask(got))
      cfrom = at(k) + last.length
      i = k
    }
  }
  // what the character runs left is read by the same pass again, on the
  // text it produced (a second pass finds no character runs to read)
  if (chars.length) return maskCut(chars.join("") + s.slice(cfrom))
  return out.join("") + s.slice(from)
}

// maskCaps is the vendor key written without its spaces, a run of capitals and
// digits ("AKIAIOSF ODNN7EXA MPLE"): a whole word is the general pass's, and
// this reading joins a run of pieces of capitals and digits when they add up
// to an AWS key id or a long run of capitals.
const capsRun = (s) => {
  if (s.length > 32 * 1024 || !/[A-Z]/.test(s)) return s
  const words = [...s.matchAll(/[\x21-\x7e]+/g)]
  const out = []
  let from = 0
  for (let i = 0; i < words.length; i += 1) {
    // a frame glued to the key's front is one word to this reading
    // ("_AKIA …", "key=AKIA …"): the front starts where it starts. A word that
    // read only whole masked the pieces after it and left "AKIA IOSF" as
    // written ("_AKIA IOSF ODNN 7EXA MPLE" printed its first eight body
    // characters and the card and the host's log line did the same)
    const at0 = VENDOR_SPAN.exec(words[i][0])
    VENDOR_SPAN.lastIndex = 0
    const lead = at0 && at0.index > 0 && !/[A-Za-z0-9]/.test(words[i][0][at0.index - 1]) ? at0.index : 0
    const head = words[i][0].slice(lead)
    // the piece's own trailing mark is the text's ("…MPLE\"", "…MPLE)"):
    // the join is judged on the key's characters and the mark stays
    const TAIL = /[^A-Za-z0-9]+$/
    // three characters is a key's piece too ("AKI AIO SFO …" is a key cut
    // into threes); the join still has to be long enough to be one, so a
    // sentence of two capitals is not read
    if (/[:：=＝]$/.test(head)) continue
    if (!/^[A-Z0-9]{3,}$/.test(head.replace(TAIL, "")) || !/[A-Z0-9]/.test(head)) continue
    let j = i
    let body = head.replace(TAIL, "")
    // a piece carries the card's own separator on its end ("AKIAIO· SFODNN·…")
    const piece = (w) => w.replace(/[·•∙‧・]+$/, "").replace(TAIL, "")
    // the join stops at four times RUNCUT: a key is never longer, and a body
    // of tiny words ("1A1 1A1 …") is otherwise re-read from every start
    while (j + 1 < words.length && body.length < 4 * RUNCUT && [...s.slice(words[j].index + words[j][0].length, words[j + 1].index)].length <= 2 && /^[A-Z0-9]{2,}$/.test(piece(words[j + 1][0]))) {
      j += 1
      body += piece(words[j][0])
    }
    if (j === i) continue
    const aws = /^AKIA[0-9A-Z]{16}$/.test(body)
    const long = body.length >= 16 && !/[a-z]/.test(body)
    if (!aws && !long) continue
    // a run of English words in capitals ("SEE ALSO THE DOCUMENTATION")
    // joins to one: a sentence is longer than any key this reads, and its
    // words are three letters or more
    if (!aws && body.length > 40) {
      // a sentence of capitals: no key starts inside it (a key's suffix
      // inside a long run would have been a body over the limit too), and the
      // next start is the end of what was read, less the length a key can be
      i = Math.max(i, j - 13)
      continue
    }
    // the same rhythm rule as the card's capitals reading: an all-capitals
    // run needs a capital beside a digit ("AKIA…7"), or it is prose in caps
    if (!aws && !/[A-Z][0-9]/.test(body) && !/[0-9][A-Z]/.test(body)) {
      if (j > i) i = Math.max(i, j - 13)
      continue
    }
    // the word the front sits in keeps its own text in front of the mask, and
    // the last word keeps the mark after it
    out.push(s.slice(from, words[i].index + lead), mask(body))
    from = words[j].index + piece(words[j][0]).length
    i = j
  }
  return out.join("") + s.slice(from)
}

// joinedKey is the whole-value judgement the full-width reading needs: every
// word joined back up begins at one ms- front and the rest reads as key
// material. Unlike spacedKey's walk it does not stop at a word of letters: a
// key cut into four-character groups has such pieces ("qmjh") in it, and the
// walk was the full-width reading's only path to a mask — a full-width space
// between the groups then went out with every piece printed. The mask covers
// the whole value, so a trailing frame is hidden with it, which is what the
// full-width reading has always done (the same value with ASCII spaces keeps
// its frame: spacedKey finds the span there).
const joinedKey = (s) => {
  const words = s.trim().split(/\s+/)
  if (words.length < 2) return false
  const joined = words.join("")
  const at = joined.search(/ms-/i)
  // only punctuation may precede the front: a letter or digit before it means
  // the "ms-" is part of a word ("Microsoftms-access…" is not a key)
  if (at < 0 || /[A-Za-z0-9]/.test(joined.slice(0, at))) return false
  if (joined.slice(at + 3).search(/ms-/i) >= 0) return false
  const rest = joined.slice(at + 3)
  return rest.length >= 11 && /\d/.test(rest) && /^[A-Za-z0-9+/=_.-]+$/.test(rest)
}

// the longest body the whole-text readings take. Past it each reading skips
// the body, which is right for a page of one-character words and wrong for a
// key in the tail of a long echo: arg() cuts at this size first.
const CHUNK = 32 * 1024
// chunked cuts text too long for one reading into pieces under CHUNK.
//
// The cut is at a WORD boundary and the straddling word goes with the piece
// after it: a key cut between its own words ("AKIAAAAA AAAA1AAA AAAA") is two
// pieces too short to read, and both printed — that was a leak the first
// version of this fix had. A line break is preferred, then a space or tab.
// One unbroken run with no boundary at all is cut at the size; a key is never
// that long, and a piece must stay under CHUNK or arg() recurses into itself.
const OVERLAP = 256
function chunked(text) {
  if (text.length <= CHUNK) return [{ text, carry: 0 }]
  const pieces = []
  let at = 0
  while (at < text.length) {
    const back = Math.min(OVERLAP, at)
    const limit = at + CHUNK - back
    let end = Math.min(limit, text.length)
    if (end < text.length) {
      const window = text.slice(at, end)
      const nl = window.lastIndexOf("\n")
      if (nl > 0) {
        end = at + nl + 1
      } else {
        // the last space or tab in the window, then back over the word it
        // ends so that word is not split; if that would give up more than a
        // quarter of the window, the run has no usable boundary and the cut
        // stays at the size
        let k = Math.max(window.lastIndexOf(" "), window.lastIndexOf("\t"))
        if (k > 0) {
          let start = k
          while (start > 0 && /[A-Za-z0-9+/=_.-]/.test(window[start - 1])) start -= 1
          if (start > 0 && limit - (at + start) < (CHUNK * 3) / 4) end = at + start
        }
      }
    }
    if (end <= at) end = Math.min(limit, text.length)
    // the carry is a copy of the tail of the PREVIOUS piece, read again so a
    // key the cut split is still whole for this one. It is counted back from
    // the start of this piece's own text, which is `at` — so it is taken
    // before anything moves that start.
    const skip = Math.min(back, at)
    // a cut made at the size can leave the next piece starting inside a run
    // of key characters: 32 700 "y"s then the rest of the run read as one
    // long key of their own, and the run was masked away. A piece starts at a
    // word boundary, or (when the run has none) after the run has ended.
    // Moving `at` forward here used to leave the span it skipped over read by
    // neither piece: 32 768 "x"s reached the terminal where the input had
    // 33 000. The span is this piece's now — it starts where the old one did.
    let start = at - skip
    if (at > 0 && end < text.length && /[A-Za-z0-9+/=_.-]/.test(text[at]) && /[A-Za-z0-9+/=_.-]/.test(text[at - 1])) {
      // the walk stops at the bound the rule itself uses: a move of CHUNK/2
      // or more is not taken, so nothing past that point can change the
      // answer — and without the bound a 4 MB run was scanned to its far end
      // once per piece, 268 million characters for a body of one character
      const stop = Math.min(text.length, at + CHUNK / 2)
      let k = at
      while (k < stop && /[A-Za-z0-9+/=_.-]/.test(text[k])) k += 1
      if (k - at < CHUNK / 2) at = k
    }
    // The carry is a copy of the previous piece's tail, read again so a key the
    // cut split is whole for this one. It has to begin where the run it sits in
    // begins: a carry that opened two characters into a key gave this piece a
    // body with its front cut off — no front, no key — and it printed that body
    // beside the mask the previous piece had already written for the whole run.
    // The piece's own start moves back with it, so the run is read to the same
    // end either way and the piece stays under CHUNK (widening the carry alone
    // is what recursed: the piece grew past the chunk and arg() cut it again).
    pieces.push({ text: text.slice(start, end), carry: skip })
    at = end
  }
  return pieces
}

const CELL_GRIDGAP = /[ \t\u00a0\u3000|\u00b7\u2022\u2219\u2027\u30fb\u2223\u00a6\u2758\r\n]/
// cellGrid is maskCellCut's walk on the CLI side: a grid of three or more
// equal cells of key characters, joined by whitespace, a bar or a middle dot,
// whose joined body reads as a key. The first cell may be a front-led one of
// another width ("ms-abcd efgh …").
//
// It reports absolute indices, so a caller masks the body in place and keeps
// the text around it without copying the suffix at every match.
const CELL_GRIDNAME = /^([A-Za-z_][A-Za-z0-9_]{0,23})=(\S.*)$/
const cellGridNamed = (cell) => {
  const m = CELL_GRIDNAME.exec(cell)
  return m && /[a-z_]/.test(m[1]) && /[A-Za-z0-9]/.test(m[2]) ? m[2] : ""
}
const cellGridProse = (w) => /^[a-z]+$/.test(w) && /[aeiouy]/.test(w) && !/^[0-9a-f]+$/i.test(w)
const cellGridWide = (c) => c !== undefined && c.charCodeAt(0) > 0x7f
const cellGridWideKey = (c) => {
  if (!cellGridWide(c)) return false
  const n = c.normalize("NFKC")
  // a punctuation-only fold is a break (the card's cellWideKey)
  return n !== "." && (n.length === 1 ? /[A-Za-z0-9+/=_.-]/.test(n) : /[A-Za-z0-9]/.test(n) && /^[A-Za-z0-9+/=_.-]+$/.test(n))
}
const cellGridCh = (c) => c !== undefined && (CELLCH.test(c) || cellGridWideKey(c))
// the character at i as one code point (the card's cellAt)
const cellGridAt = (s, i) => { const cp = s.codePointAt(i); return cp >0xffff ? String.fromCodePoint(cp) : s[i] }
// a cell body as the key test reads it: full-width characters fold to the
// ASCII key characters they stand for, and cells' gaps are dropped (the
// cards cellFold, kept in step with it)
// a fold to several key characters ("ﬀ" is "ff") is key material too (the
// card's cellFold)
const cellGridFold = (s) => /[^\x00-\x7f]/.test(s) ? Array.from(s, (c) => { const n = c.normalize("NFKC"); return /^[A-Za-z0-9+/=_.-]+$/.test(n) ? n : "" }).join("") : s.replace(/[^A-Za-z0-9+/=_.-]/g, "")
// the walk's start gate, folded: ASCII is decided without normalizing, the
// same cost reason as the card's cellAlnum
const cellGridAlnum = (c) => {
  if (c === undefined) return false
  if (c.charCodeAt(0) < 0x80) return /[A-Za-z0-9]/.test(c)
  const n = c.normalize("NFKC")
  return n.length === 1 && /[A-Za-z0-9]/.test(n)
}
// a gap in either spelling: a full-width bar or dot is the cut's separator
// too (measured: "Ａ｜Ｋ｜Ｉ｜…" printed whole)
const cellGridGap = (c) => {
  if (c === undefined) return false
  // the mask watermark is a break, not a separator: read as a gap it made a
  // page of already-masked values one grid and masked the page whole
  if (c === "…") return false
  if (CELL_GRIDGAP.test(c)) return true
  if (c.charCodeAt(0) <= 0x7f) return false
  const n = c.normalize("NFKC")
  return /^\.+$/.test(n) || CELL_GRIDGAP.test(n)
}
// and whether a body holds key material once folded (the card's cellHasAlnum)
const cellGridHasAlnum = (s) => /[A-Za-z0-9]/.test(s) || /[^\x00-\x7f]/.test(s) && /[A-Za-z0-9]/.test(cellGridFold(s))
const cellGridWideBeside = (s, from, dir) => {
  for (let n = 0, i = from + dir; n < 64 && i >= 0 && i < s.length; n += 1) {
    const c = cellGridAt(s, i)
    if (cellGridGap(c) || CELLCH.test(c)) { i += dir; continue }
    return cellGridWideKey(c)
  }
  return false
}
const cellGridFront = (cell) => {
  const m = CELL_FRONT.exec(cell) || VENDOR.exec(cell)
  if (!m) return null
  const tail = cell.slice(m[0].length)
  return /^[a-z]+$/.test(tail) && /[aeiouy]/.test(tail) && !/^[0-9a-f]+$/i.test(tail) ? null : m
}
const cellGrid = (s, from = 0) => {
  if (s.length < 20) return null
  let k = Math.max(0, from)
  while (k < s.length) {
    if (!cellGridAlnum(cellGridAt(s, k)) || (k > 0 && cellGridAlnum(cellGridAt(s, k - 1)))) {
      k += 1
      continue
    }
    const cells = []
    const ends = []
    let p = k
    let bodyAt = k
    // a run past the length bound is no key at any start inside it: the walk
    // stops collecting at the bound and skips what it read (a 4 KB run of
    // equal cells rescanned its own tail from every start: 20 s at 320 KB)
    let flatLen = 0
    let over = false
    // a head written entirely in full-width characters may be followed by
    // cells of another width (the card's wide0, kept in step with it)
    let wide0 = false
    // strength counted as the run is read (the card's strongRun)
    let strongRun = 0
    let runEnd = k
    let firstQ = -1
    for (;;) {
      // as on the card, the scan stops one character past the longest cap
      let q = p
      while (q < s.length && q - p <= 25 && cellGridCh(cellGridAt(s, q))) q += cellGridAt(s, q).length
      if (firstQ < 0) firstQ = q
      // a query string glued to the cell ("e4d3c2b1a0&page=2") is the page's:
      // the cell is the material in front of the '&', the run ends here, and
      // the tail prints behind the mask. The pattern is anchored at the '&'
      // only (no $), so a bounded prefix decides it the same way a whole line
      // would — and the whole-line scan it replaces read the page to its
      // square: the word end was re-found (and the line re-sliced) from every
      // cell of every grid call, and 94 KB of "abcdefg&amp;" took 5.4 s of
      // CPU (12/24/48 KB measured 0.4/1.0/2.3 s, measured 2026-12-07). A
      // query longer than the prefix is none this reading has met, and the
      // "&" is left to the cell readings as before.
      let tailEnds = false
      if (q < s.length && s[q] === "&") tailEnds = QUERY_TAIL.test(s.slice(q, q + 1024))
      let body = s.slice(p, q)
      let namedCell = false
      if (cells.length === 0 && q - p <= 26) {
        const named = cellGridNamed(body)
        if (named) { body = named; namedCell = true; bodyAt = q - body.length }
      } else if (cells.length > 0 && cellGridNamed(body)) {
        // a second value behind its own name ("x=… y=…") ends the grid: its
        // "=" joined the cell and the widths no longer matched
        break
      }
      // as on the card, the first cell may carry the front plus one cell
      const fr = cells.length === 0 ? cellGridFront(body) : null
      if (cells.length === 0) wide0 = [...body].length > 0 && [...body].every((c) => cellGridWideKey(c))
      const cap = fr ? 24 : wide0 ? 26 : 8
      // a cut one character at a time is cells of one, and a lone mark of the
      // cut is a cell when an alnum cell follows it (the card's reading)
      let bridged = false
      if (!cellGridHasAlnum(body) && cells.length > 0 && body.length <= 2) {
        let e = q
        while (e < s.length && e - q <= 8 && cellGridGap(s[e])) e += 1
        let e2 = e
        while (e2 < s.length && e2 - e <= 25 && cellGridCh(cellGridAt(s, e2))) e2 += cellGridAt(s, e2).length
        bridged = cellGridHasAlnum(s.slice(e, e2))
      }
      if (body.length < 1 || body.length > cap || (!cellGridHasAlnum(body) && !bridged)) break
      // a cell the scan read is key characters as typed, and the fold of an
      // ASCII one is itself; the fold runs only for a named cell (which may
      // bring "=" or ".") or one carrying a wide character. Measured: a page
      // of one-character cells paid a fold per cell of the seconds such a
      // page needed.
      const foldedCell = namedCell || /[^\x00-\x7f]/.test(body) ? cellGridFold(body) : body
      if (/\d/.test(foldedCell) || CELL_CASEY(foldedCell) || (cells.length === 0 && CELL_FRONT.test(foldedCell))) strongRun += 1
      if (!over) {
        cells.push(body)
        ends.push(q)
      }
      flatLen += body.length
      runEnd = q
      if (!over && (cells.length >= 512 || flatLen > 4096)) over = true
      if (tailEnds) break
      let g = q
      // a full stop standing in a cell of its own ("A | . | b") is the text's
      // punctuation, not material: the card's body holds it and the bridge
      // carries it; here it is stepped over when a non-cell follows
      while (g < s.length && g - q <= 8 && (cellGridGap(s[g]) || (s[g] === "." && (g + 1 >= s.length || !cellGridCh(s[g + 1]))))) g += 1
      if (g === q || g >= s.length || !cellGridCh(cellGridAt(s, g))) {
        // a run that goes on without a gap is one cut, not a grid's next cell
        // (the card's reading, kept in step with it, and read to the run's end)
        if (!wide0 || g !== q || g >= s.length || !cellGridCh(cellGridAt(s, g))) break
      }
      p = g
    }
    // a first cell cut off by the scan's 26-character window was still inside
    // a run of key characters: a grid's first cell is at most 26 characters,
    // so no start inside that run can begin one — skip to where 26 characters
    // are left instead of re-probing from every position of the run
    // (measured, a 32 KiB body of "a/1/" re-probed its run 16 000 times and
    // spent over a second a piece on it)
    if (cells.length === 0 && firstQ - k >= 26) {
      let e = firstQ
      while (e < s.length && cellGridCh(cellGridAt(s, e))) e += cellGridAt(s, e).length
      k = Math.max(k + 1, e - 26)
      continue
    }
    const readEnd = ends.length > 0 ? ends[ends.length - 1] : k
    if (over) {
      // a body with fewer than two strong cells is no key to this reading
      // (the same gate the mask below asks), and folding a 4 KiB slice to
      // learn it is the page's per-walk cost: ask the gate first
      if (strongRun >= 2) {
        const flat = cellGridFold(s.slice(bodyAt, runEnd))
        if (isKey(flat) || (/^ms-/i.test(flat) && msKey(flat))) {
          return { preEnd: k, bodyAt, body: flat, bodyEnd: runEnd }
        }
      }
      k = Math.max(k + 1, runEnd)
      continue
    }
    while (cells.length > 1 && cellGridProse(cells[cells.length - 1])) {
      cells.pop()
      ends.pop()
    }
    const stop = ends.length > 0 ? ends[ends.length - 1] : k
    // a continuation is the same cut going on only when it is key material of
    // its own: a mark, a word and another value behind its name are text
    let cont = stop
    while (cont < s.length && cont - stop <= 8 && cellGridGap(s[cont])) cont += 1
    let contEnd = cont
    while (contEnd < s.length && contEnd - cont <= 24 && cellGridCh(cellGridAt(s, contEnd))) contEnd += cellGridAt(s, contEnd).length
    const contCell = s.slice(cont, contEnd)
    let before = k - 1
    for (let n = 0; n < 8 && before >= 0 && cellGridGap(s[before]); n += 1) before -= 1
    const beforeGap = s.slice(before + 1, k)
    let beforeAt = before
    while (beforeAt >= 0 && before - beforeAt < 32 && cellGridCh(cellGridAt(s, beforeAt))) beforeAt -= beforeAt > 0 ? cellGridAt(s, beforeAt - 1).length : 1
    const beforeCell = before >= 0 ? s.slice(beforeAt + 1, before + 1) : ""
    const precedes = beforeGap.length > 0 && !/\s/.test(beforeGap) && beforeCell.length >= 4 && cellGridHasAlnum(beforeCell) && !cellGridProse(beforeCell)
    const continues = cells.length < 512 && contCell.length >= 2 && cellGridHasAlnum(contCell) && !cellGridProse(contCell) && !contCell.includes("=")
    if (continues || precedes) {
      k = Math.max(k + 1, readEnd)
      continue
    }
    // the grid's width is its cells' (the second one: the first may be a
    // front-led one of another width), and a key's last group may be short
    // ("… MnOp3456 | QrSt")
    const width = cells.length > 1 ? cellGridFold(cells[1]).length : 0
    const fr0 = cells.length > 0 ? cellGridFront(cells[0]) : null
    const fronted = fr0 !== null
    const grid = cells.length > 0 && cells.every((c, i) => cellGridFold(c).length === width || (i === 0 && fronted) || (i === cells.length - 1 && cellGridFold(c).length < width))
    // a display may widen a grid after its first few cells ("w J a l rXUt
    // nFEM …"): a wider cell is taken once the run has four (the same
    // certainty the card's shortGrid asks), and from there the cells share
    // one width, the last possibly short. Without this, the cell reading
    // stopped at the change and the run readings behind it masked only the
    // part after "w J a l", printing the front beside the mask (round 13)
    const wid = cells.map((c) => cellGridFold(c).length)
    let widened = false
    if (!grid && cells.length >= 6 && !fronted) {
      let at = 1
      while (at < cells.length && wid[at] === wid[0]) at += 1
      widened =
        at >= 4 &&
        at < cells.length &&
        wid[at] > wid[0] &&
        wid.slice(at, -1).every((w) => w === wid[at]) &&
        wid[wid.length - 1] <= wid[at]
    }
    // an uneven cut (the card's uneven): short and long cells beside each other
    // are still one cut when short groups and a long piece are both there
    const uneven = !grid && cells.filter((c) => c.length <= 2).length >= 2 && cells.some((c) => c.length >= 6) && cells.every((c) => c.length <= 8) && cells.filter(cellGridProse).length < 2 && cells.filter((c) => c.length >= 4 && /\d/.test(cellGridFold(c))).length >= 2
    const flat = cells.join("")
    // the same body as the key test reads it (cellGridFold, as the card folds)
    const flatN = cellGridFold(flat)
    // every arm of the key test needs a letter (see the card's reading)
    if (!/[A-Za-z]/.test(flatN)) {
      k = Math.max(k + 1, readEnd)
      continue
    }
    // a front-led body is the shape spacedKey masks, and a lower-case one cut
    // in cells carries no case or digit for isKey ("ms-abcd efgh … yz01"): the
    // front and msKey are the same judgement its own body reading makes. Only
    // the ms- front gets it: sk- is a flag's prefix too ("sk-preset linux
    // macos amd64" was masked as a key)
    if (((grid && cells.length >= 3) || widened || (wide0 && cells.length >= 2) || uneven) && cells.length <= 512 && (strongRun >= 2 || wideSlashed(flatN) || VENDOR.test(flatN)) && flat.length >= 20 && flat.length <= 4096 && !cellGridWideBeside(s, k, -1) && !cellGridWideBeside(s, stop, 1) && (isKey(flatN) || isKey(flatN.replace(/\//g, "")) || wideSlashed(flatN) || (/^ms-/i.test(flatN) && msKey(flatN)))) {
      // the gap before a closing bracket is the frame's, as in every other
      // reading: "(ghp_…7890)", not "(ghp_…7890 )"
      let end = stop
      let t = end
      while (t < s.length && /[ \t\u00a0\u3000]/.test(s[t])) t += 1
      if (t > end && /[)\]}"'`>]/.test(s[t] ?? "")) end = t
      return { preEnd: k, bodyAt, body: flatN, bodyEnd: end }
    }
    // a start inside a run that was read and found to be no key is skipped to
    // the run's end: the scan opens the same cells from every character of it,
    // and a 32 KB line of space-separated UUIDs was quadratic in the line
    // (2 s here, and 9.8 s for the same shape on one line in the review).
    // The ends the strong and front-led arms keep are where a key's reading
    // may begin inside the run, so those walk one cell at a time as before.
    k = Math.max(k + 1, strongRun === 0 && !fronted ? readEnd : ends.length > 0 ? ends[0] : k)
  }
  return null
}

// the walk stops at a word, but a key's own groups after it are not words: a
// short group carrying a digit or a capital continues the cut ("… 3456 | QrSt"
// printed its last group beside the mask, eight characters of the body)
const CELL_TAIL = /^([ \t\u00a0\u3000|\u00b7\u2022\u2219\u2027]{1,8})([A-Za-z0-9+/=_.-]{2,8})(?![A-Za-z0-9+/=_.-])/
// The front's own walk stops where the next piece reads as a word. A cut
// whose cells are all lower case (a generated body split after its front)
// reaches that guard at its first word-shaped cell, and the body after it
// printed beside the mask. The cells a display cut with (a middot or other
// mark, with the blanks around it) are read on here, and the whole joined has
// to read as the ms- key by the card's own question: a vendor front with a
// body of generated material (msBody's run, or a hex run of eight), which a
// sentence behind a front ("ms-cli 2026.11.9 is a program") does not meet.
// A gap is read three ways, as the card reads them: a middot (bullet) with
// the blanks around it; a run of marks with no blanks between (a comma, a
// full-width colon, a pipe, a slash — what the card's stretch reads without
// stopping); or blanks, which only a cell carrying its own evidence (a digit
// or a capital) may cross. Blanks into a word-shaped cell are the text's
// spacing, and joining over them takes the sentence's words ("is invalid"
// behind a key) into the mask.
const keyChainSpan = (pre, body, post) => {
  const cell = /^(?:([ \t\u00a0\u3000]*[·•∙‧・⋅]{1,3}[ \t\u00a0\u3000]*)|([,、。｜|;：，；—–/]{1,3})|([ \t\u00a0\u3000]{1,8}))([A-Za-z0-9+/=_.-]{2,})/
  // a cell of six or more lower-case letters is the longest a generated
  // piece is; over a blank gap it is the sentence's word and ends the chain
  // there ("is invalid" behind a key), while over a mark the card reads it
  // into the mask ("ms-abcdef1234·provider" is one key on the card) and only
  // a short word ("for") ends either
  const cellQ = (c) => /[0-9A-Z]/.test(c) || (/^[a-z]{6,}$/.test(c) && !/^[0-9a-f]+$/.test(c))
  let joined = body
  let tail = post
  for (let n = 0; n < 24; n += 1) {
    const m = cell.exec(tail)
    if (!m || !m[4] || !cellQ(m[4])) break
    // a blank gap is crossed only by a cell that carries a digit or a capital
    if (m[3] !== undefined && !/[0-9A-Z]/.test(m[4])) break
    joined += (m[1] ?? m[2] ?? m[3]) + m[4]
    tail = tail.slice(m[0].length)
  }
  if (joined === body) return null
  // (the hyphens the display cut with are gone in this flattening, so the
  // front is asked of the body's own characters, not the "ms-" spelling; the
  // chain only starts at a front walk, which here is an ms- front)
  const bodyFlat = String(joined).replace(/[^A-Za-z0-9]/g, "").replace(/^ms/i, "")
  if (!/^ms/i.test(String(joined).replace(/^[^A-Za-z0-9]*/, "")) || bodyFlat.length < 12) return null
  if (!msBody(bodyFlat) && !/[0-9a-f]{8,}/i.test(bodyFlat)) return null
  return { body: joined, rest: tail }
}
const extendCut = (body, post) => {
  let joined = body
  let rest = post
  for (let n = 0; n < 24; n += 1) {
    const m = CELL_TAIL.exec(rest)
    if (!m) break
    const cell = m[2]
    const keyish = /\d/.test(cell) || /[A-Z]/.test(cell) || (!/[aeiouy]/.test(cell) && !/^[0-9a-f]+$/.test(cell))
    if (!keyish) break
    joined += m[1] + cell
    rest = rest.slice(m[0].length)
  }
  return { body: joined, rest }
}
const keyJoin = (body) => body.replace(/[\s\u00a0\u3000|\u00b7\u2022\u2219\u2027]+/g, "")

// Two masks whose visible ends meet across a short bridge are one key cut by
// the display: the four characters each keeps plus the bridge spell eight of
// the key. Merge them so the seam prints as one mask.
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
export const seamMerge = (s) => {
  if (typeof s !== "string" || !s.includes("…")) return s
  let prev = ""
  while (s !== prev) {
    prev = s
    // two masks with a short bridge are one value cut twice: the bridge was
    // separator-adjacent key material ("xxx…yyy/zzz…www"), or it was no key
    // material at all — marks and a line break ("eyJ…hLW ,\njoxN…"): the two
    // masks' kept ends then fold to eight contiguous characters with only
    // whitespace between them, whatever reader wrote the two masks (found by
    // the round-3 review, measured 2026-12-08). Merging hides the bridge
    // with them, which is the safe direction for both spellings, and a mark
    // is a cut's evidence of one value.
    // A bridge of nothing but blanks is no cut's separator: two keys printed
    // side by side ("ms-aaaa…5555 ms-zzzz…5555") are two values, and merging
    // them printed one mask over both ends (found by the round-3 review,
    // measured 2026-12-08). Only a line break in the blanks still merges —
    // that is a wrapped value's own spelling.
    // pairs are asked one after the other, and a kept pair does not swallow
    // its right mask: the replace pass matched two whole masks at once, so a
    // kept first pair carried the second mask away with it and that mask's
    // own bridge to a third was never asked ("AbCd…1111 Wxyz…2222 line-break
    // Qqqq…3333" printed both seams in the clear — found by the round-4
    // review, measured 2026-12-08). A kept pair advances by one mask, so the
    // next pair starts at its tail.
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

export function arg(v) {
  const labeled = maskLabelValue(maskCredLabels(maskUrlCreds(compatGrid(String(v ?? "")))))
  const { text, names } = protectCredFields(labeled)
  // the fold reading runs on the finished text: a stretch a reader already
  // masked carries "…", which ends the b64 run, so it reads only what the
  // other readers left whole
  // the cut reading's carried-cell half runs on the source text first: a word
  // reader masks each half on its own once a blank cuts the value, and a half
  // already masked is no piece to join — "KEY= wJalrXUt\n        nFEMI/…"
  // left its lead cell raw behind the half an inner pass masked (found by the
  // round-6 review, measured 2026-12-08; the scrub door has always read its
  // source first). The ordinary path cut stays with the readings below: the
  // inner pass takes only spans that consume a blank-carried cell, so the
  // glue- and tag-stepping readers keep their own joins.
  const inner = argInner(maskLongB64(maskDotCut(maskTagCuts(maskTagJoin(maskPathCut(maskQuotedRun(text), "carried"))))), true)
  return maskB64Fold(seamMerge(restoreCredFields(maskPathCut(inner), names)))
}

// A key the display cut with its own ellipsis inside a tag pair
// ("<code>AbCd1234-EfGh…-IjKl9012</code>"): the readings behind this one take
// the tags with the value and print "<code…code>", where the card masks the
// cut and keeps the tags as typed. Masking the inner value before any word
// reader sees it leaves the word pass nothing to take apart; prose cut the
// same way ("ReleaseNotes…ChangeLog") has no digit and stays as written.
function maskTagCuts(t) {
  if (!t.includes("…") && !/\.{3,}/.test(t)) return t
  return t.replace(/<([A-Za-z][A-Za-z0-9]*)(?:\s[^<>]*)?>([^<>]*(?:…|\.{3,})[^<>]*)<\/\1>/g, (m, _n, inner) => {
    const joined = inner.replace(/…/g, "").replace(/\.{3,}/g, "")
    // a slash-cut vendor value carries a digit ("wJalrXUtnFEMI/K7MDENG…EKEY")
    // but no digitless one used to ("ghp_AbCd…QrSt"): the front is evidence of
    // its own on a value long enough to be a key's cut
    // a digit is what keeps a camel word of prose ("ReleaseNotes…ChangeLog")
    // out; a digit-less value is only a vendor's cut, and only long enough to
    // be a key's
    const ok = /\d/.test(joined) ? wideReads(joined) : VENDOR.test(joined) && joined.length >= 10
    if (!ok) return m
    const at = m.indexOf(inner)
    return m.slice(0, at) + mask(inner) + m.slice(at + inner.length)
  })
}
// an inline markup run inside a value ("<b>AbCd1234+/Ef</b><span>Gh5678+/
// IjKl9012==</span>", "<em>AbCd1234+/EfGh</em> 5678+/IjKl9012=="): the word
// readings judge one word, and the tags' own letters broke every shape
// question — the halves' windows printed beside a mask (measured 2026-12-06,
// both doors). The tags are markup around one key: the chain of pieces (a
// blank or a tag run between them) joined is asked this door's own questions,
// and when it reads as a key each piece is masked where it stands — the tags
// and their order stay as written. A chain of prose ("<b>hello</b><i>world
// </i>", "<b>something</b> interesting") joins to a word no reading takes and
// keeps its markup, and a chain carrying "…" is the cut reading's own.
const TAGCHAIN = /[A-Za-z0-9+/=_-]{8,}(?:(?:[ \t\r\n]{1,2}|<[^<>]*>)+[A-Za-z0-9+/=_-]{8,})+/g
const TAG_OR_PIECE = /<[^<>]*>|[A-Za-z0-9+/=_-]{8,}/g
const maskTagJoin = (t) => {
  if (typeof t !== "string" || !t.includes("<") || !t.includes(">")) return t
  return t.replace(TAGCHAIN, (chain) => {
    if (!chain.includes("<") || chain.includes("…")) return chain
    const joined = chain.replace(/<[^<>]*>|[ \t\r\n]+/g, "")
    // a plain grid ("<td>9f8e7d6c</td>…") is the cell readings' own: they
    // join the row and keep its tags (a mask written here first printed each
    // cell as "（N 字符）" and the row reading never saw it). The shapes this
    // pass owns carry a b64 marker or a vendor front.
    if (!(/[+/=]/.test(joined) || joined.includes("/") || VENDOR.test(joined))) return chain
    // the evidence is the word readings themselves: standing alone, the
    // joined body is masked to its ends — no eight characters of key material
    // survive a mask (a prose chain keeps its words, and a chain whose key
    // stands inside one piece was already masked without this pass)
    const cleared = argInner(joined, true)
    if (cleared === joined || cleared.split("…").some((seg) => /[A-Za-z0-9+/=_-]{8,}/.test(seg))) return chain
    // a frame the head carries names the value and stays as written
    const frame = /^[A-Za-z_][A-Za-z0-9_.-]{0,15}[=:([{,"'`<]/.exec(joined)
    return chain.replace(TAG_OR_PIECE, (m) => {
      if (m.startsWith("<")) return m
      const keep = frame && m.startsWith(frame[0]) ? frame[0] : ""
      return keep + mask(m.slice(keep.length))
    })
  })
}
// a display's cut mark inside a value ("…" or the three dots "...") is how a
// shortened secret prints. Every reading below treats a value carrying "…" as
// this tool's own mask and skips it, so a cut value went out as written —
// measured, "…wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY]" printed its first
// fourteen characters while the same value without the mark was masked whole.
// The span the mark cuts is read joined and masked when it reads as key
// material on the same floors the readings below use: a UUID or digest with a
// piece dropped (24+ hex characters with a hex letter and a digit), a vendor's
// front, a cut AWS secret (two 12+ runs at a slash), or a tail cut whose front
// clears those floors. Frames, quotes and labels ("key=") stay outside the
// mask. Runs before every reading above, so the "…" it writes is never re-read.
// A value a display cut in its middle ("QAIAY+…E0AMEUcc…") is no whole key to
// any reading below: each half is under the floors on its own, and read with
// its mark taken out the value is one key. The mark stays where it was (the
// mask shows the value's own four at each end), and prose joined that way —
// no digit, a word's own letters — is left as written.
const cutMid = (text) => {
  if (!text.includes("…") && !/\.{3,}/.test(text)) return text
  if (text.length > 32 * 1024) return text
  return text.replace(/[^\s]+/g, (word, offset) => {
    // a display writes the ellipsis either way; the guard read only the one
    // character, so a cut written with three full stops ("AKIAIOSF...MPLE")
    // was handed back unchanged while the card masked the same cut
    if (!word.includes("…") && !/\.{3,}/.test(word)) return word
    // a value inside a tag pair is maskTagCuts' / maskElementTexts' own: the
    // tags print as typed, and masking them with the value printed
    // "<code…code>"
    if (/<[A-Za-z][A-Za-z0-9]*(?:\s[^<>]*)?>[^<>]*(?:…|\.{3,})[^<>]*<\/[A-Za-z]/.test(word)) return word
    // a three-dot cut with key material on the other side of a blank is one
    // key cut in two ("468d51c1-7830-be57- 6855...b0f74481a6f4"): masking the
    // half that holds the dots leaves the other half beside the mask, and the
    // whole-run readings (maskCut, spacedKey) could no longer join across it.
    // A single-character ellipsis is this pass's; the three dots are theirs
    if (!word.includes("…")) {
      // only a piece of key material beside the cut makes it the whole-run
      // readings' ("468d51c1-7830-be57- 6855...b0f74481a6f4"): the old test
      // asked whether ANY word stood there, so "AKIAIOSF...MPLE is invalid"
      // was handed to readers that skip a word carrying dots, and printed
      // whole
      const before = text.slice(0, offset)
      const after = text.slice(offset + word.length)
      const piece = (m) => Boolean(m) && /^[A-Za-z0-9_+\/=.-]{6,}$/.test(m) && /\d/.test(m)
      const bTok = piece(/([A-Za-z0-9_+\/=.-]+)[ \t\u00a0\u3000\r\n]+$/.exec(before)?.[1])
      const aTok = piece(/^[ \t\u00a0\u3000\r\n]+([A-Za-z0-9_+\/=.-]+)/.exec(after)?.[1])
      if (bTok || aTok) return word
    }
    const frames = /^[^A-Za-z0-9]*/.exec(word)[0]
    const body = word.slice(frames.length).replace(/[^A-Za-z0-9_+/=\u2212…]+$/, "")
    const tail = word.slice(frames.length + body.length)
    // this tool's own mask is one to four key characters either side, and its
    // word is left alone
    if (/^[A-Za-z0-9]{4}…[A-Za-z0-9]{1,4}$/.test(word.replace(/^[^A-Za-z0-9]+/, "").replace(/[^A-Za-z0-9]+$/, ""))) return word
    // ...and when a field's name stands glued in front of that mask: the name is
    // written in any script and the mark is whichever one the page used
    // ("token:AbCd…MnOp", "token＝AbCd…MnOp", "密钥：AbCd…MnOp"). Reading the pair
    // again as a display cut took the name into the mask and printed "toke…MnOp"
    const namedCut = word.replace(/[^A-Za-z0-9…]+$/, "")
    if (/^[\p{L}\p{N}_]{2,24}[=:：＝;；,，、（(\[][A-Za-z0-9]{4}…[A-Za-z0-9]{1,4}$/u.test(namedCut)) return word
    // ...also when the mask stands as a path's segment: "/keys/AbCd…12==" is
    // a value this tool already wrote, and reading it again took the folders
    // into the mask ("/keys…12==")
    if (/(?:^|[\\/])[A-Za-z0-9_+\/=.-]{4}…[A-Za-z0-9_+\/=.-]{1,4}(?:$|[\\/])/.test(word)) return word
    // ...and a path's own output behind a short vendor front
    // ("/keys/ghp_16C7…8B4a"): the run reading masks the body and keeps the
    // folder's shape (privacy.md), and reading it again as a display cut took the
    // folders into the mask. Only inside a path: a bare "ghp_AbCd…QrSt" is a
    // display cut and stays cutMid's own
    if (/[\\/][A-Za-z]{2,3}[-_][A-Za-z0-9]{4}…[A-Za-z0-9+\/=.-]{1,4}(?:$|[\\/])/.test(word)) return word
    // ...and when it stands behind a URL's parameter name with a query
    // separator behind it: "access_token=wJal…EKEY&page=2" is this tool's own
    // mask on a URL's value, not a display cut, and reading the body across
    // the mask took the whole URL segment in ("child: https://h/…ge=2",
    // measured 2026-12-06). The name is a parameter's — lowercase with
    // underscores — not key material ("AbCdEf+GhIjKl=AbCd…YQ==" is a mask
    // behind a value's own run, and the reading above owns it)
    if (/(?:^|[^A-Za-z0-9+/=_.-])[a-z_][a-z0-9_]*[=:([{"'`<：，；＝（［｛;][A-Za-z0-9+/=_.-]{4}…[A-Za-z0-9+/=_.-]{1,4}(?:&|$)/.test(word)) return word
    const joined = body.replace(/…/g, "").replace(/\.{3,}/g, "")
    const label = /^[A-Za-z_][A-Za-z0-9_]*["']?[=:[]["']?/.exec(joined)
    const span = label ? joined.slice(label[0].length) : joined
    // (a frame's name is the label's, and the value is judged without it)
    const bare = span.replace(/[^A-Za-z0-9]+$/, "")
    // a display that shows a key's first eight and last four characters is a
    // cut of a key too: the visible front names the vendor ("AKIAIOSF…MPLE",
    // "ghp_AbCd…QrSt"), or the visible halves are a digest. The old floor
    // wanted twelve characters and a digit, and the four examples that carry
    // neither printed their prefix whole.
    const pre = body.slice(0, body.search(/…|\.{3,}/)).replace(/[^A-Za-z0-9_+/=.-]/g, "")
    const oneCut = body.split(/…|\.{3,}/).length === 2
    // a key cut short of the digit floor: its letters in front of the mark
    // alternate case the way a generated id does ("wJalrXUt…EKEY" is the first
    // eight and last four of an AWS secret), while a word joined across the
    // mark spells itself out with vowels ("parseJWTToken…", "HelloWorld…")
    const flipCut = pre.length >= 6 && !/\d/.test(bare) &&
      (pre.match(/[a-z][A-Z]/g) ?? []).length >= 2 &&
      (pre.match(VOWELS) ?? []).length / pre.length < 0.3
    const trunc = oneCut && !/^ms-/i.test(bare) && pre.length >= 8 && bare.length >= 8 && (VENDOR.test(bare) || FRONTED.test(bare) || flipCut || (bare.includes("/") && /\d/.test(bare) && /[a-z]/.test(bare) && /[A-Z]/.test(bare)) || (bare.length >= 12 && /^[0-9a-f]+$/i.test(bare) && /[a-f]/i.test(bare) && /\d/.test(bare)))
    if ((bare.length >= 12 && /\d/.test(bare) && isKey(bare, false)) || trunc) return frames + (label ? label[0] : "") + mask(label ? body.slice(label[0].length) : body) + tail
    return word
  })
}
// A key a display cut with a wide blank — three or four spaces, the
// separators privacy.md names beside a tab — is read here in one pass. The
// general run readings take a gap of one to three characters; widening them
// to four read a status line ("Windows 11    24H2    build 26100") and a
// table's columns as one key. A wide gap is a cut's only when the joined
// value is a key of a shape that says so: a vendor front, an ms- key, a UUID
// or a digest, or a slashed value with digits and both cases (an AWS secret
// the display wrapped mid-key). A path is no key's cut, and a word either
// side is prose's.
// (three to eight blanks: a display's wide gap is often the copy's own six or
// eight spaces, and the joined value still has to read as a key — a table's
// columns and a status line do not)
const WIDE_GAP = /^[ \t\u00a0\u3000]{3,8}$/
const wideSlashed = (j) => j.includes("/") && /\d/.test(j) && /[a-z]/.test(j) && /[A-Z]/.test(j)
const wideKnown = (j) => VENDOR.test(j) || FRONTED.test(j) || UUID.test(j) || /^[0-9a-f]{24,}$/i.test(j) || wideSlashed(j)
const wideReads = (j) => isKey(j, false) || wideKnown(j)
const wideCutCli = (text) => {
  if (text.length > 32 * 1024) return text
  const words = [...text.matchAll(/[\x21-\x7e]+/g)]
  if (words.length < 2) return text
  const KEYWORD = /^[A-Za-z0-9+/=_.-]+$/
  const onward = (w) => KEYWORD.test(w) && (/\d/.test(w) || /[A-Z]/.test(w) || VENDOR.test(w))
  // both halves key material, joined into what the word pass reads as a key:
  // an unknown-shape half the display cut ("AbCdEfGhIjKlMnOp" and
  // "QrStUvWxYz012345") is the terminal's as well as the card's
  const keySide = (w) =>
    KEYWORD.test(w) && w.length >= 4 &&
    (wideKnown(w) || keyedBody(w) || (w.match(/[a-z][A-Z]/g) ?? []).length >= 2 ||
      (/^[A-Z0-9+/=_.-]+$/.test(w) && /[A-Z]/.test(w) && w.length >= 8) ||
      (/^[0-9a-f-]+$/i.test(w) && /\d/.test(w) && /[a-f]/i.test(w)) || /^\d{8,}$/.test(w) ||
      // a display's wide cut can leave halves no arm above names — a random
      // mixed-case run with digits, or a tail of capitals and lower case —
      // and the joined value is the evidence (the word pass reads it as a
      // key). A written word on either side is prose and fails here.
      (w.length >= 8 && /[A-Za-z]/.test(w) && /\d/.test(w) && !/^[A-Z][a-z]+$/.test(w)) ||
      (w.length >= 8 && /[a-z]/.test(w) && /[A-Z]/.test(w) && !/^[A-Z][a-z]+$/.test(w) && !/^[a-z]+$/.test(w)))
  const out = []
  let from = 0
  for (let i = 0; i + 1 < words.length; i += 1) {
    const a = words[i]
    if (!WIDE_GAP.test(text.slice(a.index + a[0].length, words[i + 1].index))) continue
    if (a[0].includes("…") || words[i + 1][0].includes("…")) continue
    let headAt = 0
    for (let j = 0; j < a[0].length; j += 1) if (/[=:([{,"'`<>]/.test(a[0][j])) headAt = j + 1
    const head = a[0].slice(headAt)
    if (!head || PATHY.test(head) || /^[\\/]/.test(head)) continue
    let joined = head
    let last = i
    let tailLen = 0
    let capped = false
    // one tail piece of lower-case letters closes the cut's body ("…789a
    // bcdef"): no digit and no capital, but a run of three consonants and a
    // value that still reads as the key. A written word after it ("… for
    // provider") is a word; only one such piece is taken
    let weakUsed = false
    const pieces = [head]
    let k0 = i + 1
    for (; k0 < words.length && k0 - i <= 64; k0 += 1) {
      const g = text.slice(words[k0 - 1].index + words[k0 - 1][0].length, words[k0].index)
      if (!/^[ \t\u00a0\u3000]{1,8}$/.test(g)) break
      const w = words[k0][0]
      if (w.includes("…")) break
      const clean = w.replace(/[^A-Za-z0-9+/=_.-]+$/, "")
      if (!clean) break
      if (!onward(clean)) {
        // ...and not a cell of a uniform grid: the grid reader runs after this
        // one and a mask here is opaque to it
        let sameWidth = 1
        for (let q = k0 + 1; q < words.length && sameWidth < 5; q += 1) {
          const t = words[q][0].replace(/[^A-Za-z0-9+/=_.-]+$/, "")
          if (!t || !/^[A-Za-z0-9+/=_.-]+$/.test(t) || t.length !== clean.length) break
          sameWidth += 1
        }
        const weak =
          sameWidth < 5 &&
          !weakUsed &&
          /^[a-z]{2,8}$/.test(clean) &&
          /[^aeiouy]{3,}/.test(clean) &&
          wideReads(joined + clean)
        if (!weak) break
        weakUsed = true
      }
      joined += clean
      pieces.push(clean)
      last = k0
      tailLen = clean.length
    }
    // a run that stopped because the word bound was reached is not a value
    // seen to its end: masking the prefix left the rest to the per-word pass,
    // whose masks kept eight characters at every seam (a 513-cell grid that
    // the bounded grid reader masks whole)
    if (k0 - i > 64 && k0 < words.length) capped = true
    // a run the word bound cut is left to the bounded grid reader whole: the
    // walk skips the cells it read, so the next start is past them and no
    // prefix is masked beside the rest
    if (capped) { i = last; continue }
    // a uniform run of short cells is the bounded grid reader's; reading it
    // here in word-bound chunks wrote a prefix mask beside the rest
    if (pieces.length >= 5 && pieces.every((w) => w.length === pieces[0].length && w.length <= 8)) { i = last; continue }
    if (last === i || joined.length < 16) continue
    const known = wideKnown(joined) && wideReads(joined)
    const sides = pieces.every(keySide)
    const captionList = pieces.length > 1 && pieces.every((w) => /^[A-Z][a-z]{2,}/.test(w))
    const twoSides = sides && !captionList && (isKey(joined, false) || wideKnown(joined))
    if (!known && !twoSides) continue
    out.push(text.slice(from, a.index + headAt), mask(joined))
    from = words[last].index + tailLen
    i = last
  }
  return out.join("") + text.slice(from)
}
// A display cuts a key into groups of its own width, and five or eight
// characters is as ordinary as four: the chain reader asks each cell to be a
// key on its own (a hex group with no digit is not), so a uniform wide run is
// this grid reader's, judged by the joined value like every other grid here.
// The marks a display can cut a value with: the enumerated set, every dash
// punctuation but ASCII "-" (a key's own), and the invisible/format and bidi
// blocks a paste leaves behind (U+2065 among them). The round-28 review
// measured the same key split by U+FF0D or U+2065 printed whole by arg.
const CUT_MARKS =
  ",:\u3001\u3002\uff5c|;\uff1a\uff0c\uff1b.\u2014\u2013\u200b-\u200d\u2060\ufeff\u00b7\u2022\u2219\u2027\u30fb\u22c5\u034f\u00ad\u061c\u180e\u200e\u200f\u2028-\u202e\u2061-\u206f\u058a\u05be\u1400\u1806\u2010\u2011\u2012\u2015\u2e17\u2e1a\u2e3a\u2e3b\u2e40\u2e5d\u301c\u3030\u30a0\ufe31\ufe32\ufe58\ufe63\uff0d\u{10EAD}\ufe52\uff0e\u2024\ufe55\u2f02\u201b\u02d7-"
const CUT_MARK_RE = new RegExp("[" + CUT_MARKS + "]+", "u")
const CUT_MARK_ONLY = new RegExp("^[" + CUT_MARKS + "]+$", "u")
const CUT_MARK_HEAD = new RegExp("^[" + CUT_MARKS + "]+", "u")
const CUT_MARK_TAIL = new RegExp("[" + CUT_MARKS + "]+$", "u")
// the spaced-cut chain reads the same class (round-30: this reader kept a
// middot-era literal, so a cut spelled with a typographic dash, a
// compatibility form or a pasted full-width mark was no chain to it)
// a spaced cut's gap is marks with blanks around them, and the marks come in
// as readily as two runs: the next group's own leading hyphen stands behind
// the bar ("123e4567-e89b-12d3  |  -a456-426614174000"). One run of marks read
// that gap as no cut at all, the pair masked only the half behind it, and
// the UUID's first sixteen characters printed beside the ellipsis (the
// round-30 residual sweep, measured on the round-30 tree)
const SEPCUT_SPACED_GAP = new RegExp("^(?:[ \\t\\u00a0\\u3000]{0,2}[" + CUT_MARKS + "]{1,3}){1,2}[ \\t\\u00a0\\u3000]{0,2}$", "u")
// ... and the comma a quoted list keeps between two pieces of one value
// ("AKIAIOSF", "AKIAIOSFODNN7EXA") is that cut's spelling: the quote is the
// list's own punctuation, not a frame it closes. The card joins these pieces
// with its space reader; this door's readers stop at the mark the list
// writes, so the chain reads the gap the list spells (round-30 residual)
const SEPCUT_QUOTED_GAP = /^["'\u2018\u2019\u201c\u201d`][ \t\u00a0\u3000]{0,2},[ \t\u00a0\u3000]{0,2}["'\u2018\u2019\u201c\u201d`]$/u
const MARK_ONLY = CUT_MARK_ONLY
const MARK_HEAD = CUT_MARK_HEAD
const MARK_TAIL = CUT_MARK_TAIL
// a source constant ("HTTP_STATUS", "DEFAULT_TIMEOUT_") is one word a display
// cuts into all-caps groups: read as a chain of key cells a line of them was
// masked ("HTTP…SIZE") and a page of them was quadratic (round-30 review:
// 32 KiB took 2.7 s of CPU on the terminal against HEAD's 0.2 s). Every arm
// that admits a cell asks CELL_CONST first, as the card's chain does.
const CELL_CONST = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+_?$/
const CUT_CELLS = new RegExp("^[A-Za-z0-9\\/_]{1,24}(?:[" + CUT_MARKS + "]+[A-Za-z0-9\\/_]{1,24})+$", "u")
const CUT_CELLS_SPLIT = new RegExp("[" + CUT_MARKS + "]+", "gu")
const GRID_CELL = /^[A-Za-z0-9\/+_.=]{1,24}$/
// a dash inside a group is the key's own (a cut one or two characters wide
// leaves "ms-aa", "-a", "a-"), but a hyphenated word of prose must not start a
// run: the start takes a dashed group only behind a bare front ("ms-aa")
const GRID_WIDE = /^[A-Za-z0-9\/+_.=-]{1,24}$/
const gridHead = (c) => GRID_CELL.test(c) && (!c.includes("-") || (VENDOR.test(c) && c.length <= 8))
const SHORTGRID_GAP = new RegExp("^(?:[ \\t\\u00a0\\u3000]{0,8}[" + CUT_MARKS + "]{1,3}[ \\t\\u00a0\\u3000]{0,8}|[ \\t\\u00a0\\u3000]{1,8})$", "u")
// A field's name in front of the cells ("token=AKIA - IOSF - …", "key: A-K-I-…"):
// the name is the text's and the grid behind it is the value's. The card's
// grid reader takes the run behind its label; without this the framed grid
// printed whole here while the card masked it (round-29 parity sweep). A name
// that carries no lower-case letter of its own is a cell and not a field's
// ("AKIA:IOSF:ODNN:7EXA:MPLE" is one grid), and a body that starts at a slash
// is a path's, not a field's.
const GRID_FRAME = /^([^A-Za-z0-9]*)([A-Za-z_][A-Za-z0-9_.-]{0,15})([=:([{"'`<：，；＝（［｛;])/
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

// A key a display cut with a punctuation mark and its own blanks — "AKIAIOSFO
// | DNN7EXAMPLE", "123e4567-e89b-12d3-a456, 426614174000" — is one value on
// the two sides of the mark. wideCutCli reads a wide blank between pieces and
// the cut readings stop at the blank; this one takes the pair whose sides are
// each key material and whose joined value reads as a key. A list of captions
// ("Qwen3-Max | Qwen3-Coder") is not.
const sepSpacedCutCli = (text) => {
  if (text.length > 32 * 1024 || !CUT_MARK_RE.test(text)) return text
  const words = [...text.matchAll(/[^\s]+/g)]
  if (words.length < 2) return text
  // a vendor front is evidence of its own, as the card's chain asks it
  // (spanReadsKey's vendLead arm): "ghp_AbCdEfGhIjKlMnO" carries no digit,
  // and the digit floors below left a spaced cut of it whole on the terminal
  // while the card masked it. The cells each passed the cell question; the
  // front plus four characters of body is the arm's floor.
  const vendLead = (w) => {
    if (!VENDOR.test(w)) return false
    const rest = w.replace(VENDOR, "")
    return rest.length >= 4 && /^[A-Za-z0-9_+/=.-]+$/.test(rest)
  }
  const sideKey = (w) =>
    /^[A-Za-z0-9+/=_.-]+$/.test(w) && w.length >= 4 && !CELL_CONST.test(w) &&
    (VENDOR.test(w) || UUID.test(w) || /^[0-9a-f]{24,}$/i.test(w) || keyedBody(w) ||
      // a short all-capitals cell is a key's group as often as a word: the
      // card's chain asks the same four-character floor (round-30 review:
      // "AKIA\u034fIOSFODN \u034f N7EX \u034f AMPLE"'s tail cell was left out)
      (/^[A-Z0-9+/=_.-]+$/.test(w) && /[A-Z]/.test(w) && w.length >= 4) ||
      (/^[0-9a-f-]+$/i.test(w) && /\d/.test(w) && /[a-f]/i.test(w)) || /^\d{8,}$/.test(w))
  const out = []
  let from = 0
  const cellOf = (w) => {
    const lead = (w.match(MARK_HEAD) || [""])[0].length
    const trail = (w.match(MARK_TAIL) || [""])[0].length
    return w.slice(lead, w.length - trail)
  }
  // a cut's cell inside a quoted or bracketed value ("("AKIA , ODNN7EXA)") is
  // the material between the gap marks AND the frame characters around it: the
  // frame is the text's and stays printed, the mask stands for the cells
  // (round-30 corpus sweep: the readers took " (" into the mask, and a B whose
  // word began with a quote advanced `from` by B.length alone — one key
  // character printed beside the ellipsis)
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
  // the gap a spaced cut is spelled with: blanks around a mark, and a mark
  // that is not one the word split already took as a space. U+FEFF, U+2028 and
  // U+2029 are \s to `[^\s]+`, so " \ufeff " is a blanks-only gap with an
  // invisible character in it — the space readers' run (round-30 review: the
  // pair here masked two cells of "AKIAIOSF \ufeff ODNN7EXA \ufeff MPLE"
  // and left the tail beside the ellipsis)
  const spacedQ = (g) =>
    (SEPCUT_SPACED_GAP.test(g) && /[ \t\u00a0\u3000]/.test(g) && g.replace(/[\s]/g, "") !== "") ||
    SEPCUT_QUOTED_GAP.test(g)
  // a run the list's comma linked is a cut only while every cell is a piece
  // of one value and the whole is no longer than a key: a list of values is
  // the common shape, and its items are whole keys longer than a group
  // ("ORD-20261130-001234", "SKU-123456789012345"), which one mask would
  // hide whole (round-30 residual sweep; the card keeps the same shapes
  // readable with its space reader's own forty-character bound)
  const quotedRunOk = (cells, body) => cells.every((c) => c.length <= 16) && body.length <= 40
  // ... and the cell behind that comma has to read as a piece of the value
  // and not as the next item's own word: an all-capitals label with no digit
  // ("HTTP" ahead of a masked value) is the list's text, and a chain that
  // took it linked one value into the frame of the next (round-30 sweep)
  const pieceQ = (c) => VENDOR.test(c) || /^ms-/i.test(c) || /[0-9]/.test(c) || (/[a-z]/.test(c) && /[A-Z]/.test(c))
  // a run of key-material cells behind one mark is one key ("ghp_ , 16C7 ,
  // e42F , …"): pairing two cells at a time left a chain read as loose pairs
  // — or, with short cells, as nothing at all — and the tail printed whole
  //
  // The chain graph is fixed by the words alone (a cell and the mark-plus-
  // blanks gap behind it), so it is read once: cellAt, nextCell and the first
  // non-mark after each word. The walk below uses them, and so does the
  // verdict pass that keeps a start from walking a chain its own guard will
  // reject.
  const cellAt = new Array(words.length).fill("")
  const nextCell = new Array(words.length).fill(-1)
  const nextNonMark = new Array(words.length).fill(words.length)
  for (let i = words.length - 1; i >= 0; i -= 1) {
    if (i + 1 < words.length) nextNonMark[i] = MARK_ONLY.test(words[i + 1][0]) ? nextNonMark[i + 1] : i + 1
    const w = words[i][0]
    const cell = coreOf(w).c
    if (!cell || !/^[A-Za-z0-9+/=_.-]+$/.test(cell)) continue
    cellAt[i] = cell
    const r = nextNonMark[i]
    if (r >= words.length || !cellAt[r]) continue
    // the gap is read between the cells' cores, not the words' edges: a frame
    // standing between two cells is the text's, and a chain that steps over it
    // puts one mask over a list of values (round-30 corpus sweep: the frames
    // stripped from the cores let a quoted list's items link, and the joined
    // mask's kept ends then folded eight characters of a key)
    const g = text.slice(words[i].index + w.length - coreOf(w).trail, words[r].index + coreOf(words[r][0]).lead)
    if (spacedQ(g)) nextCell[i] = r
  }
  // A chain is rejected before its join is read when every cell is a caption,
  // or when a cell that is not key material sits in it past a pair. Walking
  // the 512-cell chain from every start made a page of such cells quadratic
  // (48 KB of "Qwen3-Max · " took about three seconds of cpu); the reader's
  // own final guard answers both questions, so its verdicts are read once
  // over the chain graph and a start whose chain can only fail is skipped.
  const CAPTION = /^[A-Z][a-z]{2,}/
  const cellKey = (w) => !CELL_CONST.test(w) && (sideKey(w) || (w.length >= 2 && /\d/.test(w) && !isKey(w, false)))
  const chainLen = new Array(words.length).fill(0)
  const firstNonCaption = new Array(words.length).fill(Infinity)
  const firstBadCell = new Array(words.length).fill(Infinity)
  for (let i = words.length - 1; i >= 0; i -= 1) {
    if (!cellAt[i]) continue
    const r = nextCell[i]
    chainLen[i] = r < 0 ? 1 : Math.min(512, 1 + chainLen[r])
    firstNonCaption[i] = CAPTION.test(cellAt[i]) ? (r < 0 ? Infinity : 1 + firstNonCaption[r]) : 0
    firstBadCell[i] = cellKey(cellAt[i]) ? (r < 0 ? Infinity : 1 + firstBadCell[r]) : 0
  }
  // a run whose head carries a mark glued to a word of plain lower-case
  // letters is a sentence's or a list's, not a cut's ("akia: \"AKIAIOSF…\"",
  // "(\"sk-preset\", \"sk-foreign\")"): the label keeps its own shape and the
  // value behind it is read by the per-word pass (round-30 corpus sweep)
  const gluedHead = (w) => {
    const core = coreOf(w)
    return (w.match(MARK_TAIL) || [""])[0].length > 0 && /^[a-z][a-z0-9_-]*$/.test(core.c)
  }
  // a name in capitals is a name when it is short and the piece behind the mark
  // is long enough to be the whole value: "TOKEN: AKIAIOSFODNN7EXAMPLE" names a
  // key. A cut's first group ("AKIAIOSFOD: NN7EXAMP: LE") is ten characters of
  // the key's own body beside a ten-character second group, and refusing that
  // join printed eight characters of the key in the clear
  const capsName = (w, rest) => {
    const core = coreOf(w)
    const tail = rest.map((x) => x.replace(/[^A-Za-z0-9+/=_-]/g, "")).filter((x) => x.length >= 12 && !x.includes("…"))
    return (w.match(MARK_TAIL) || [""])[0].length > 0 && /^[A-Z]{2,8}$/.test(core.c) && tail.length > 0
  }
  // two vendor fronts are two values ("sk-preset" beside "sk-foreign", two
  // "ghp_" tokens in a list), never one key cut once: joining them wrote one
  // mask over a list. A real cut carries the front once, at its head.
  // A piece that is a key on its own is a value, and two fronted values
  // are two values. A fronted piece that is no key on its own is a
  // fragment, and a fragment beside the key it opens is that key cut once
  // ("AKIAIOSF", "AKIAIOSFODNN7EXA"): refusing the pair printed the
  // fragment whole beside the masked half, eight characters of the id in
  // the clear (round-30 residual sweep)
  // ...and a fronted piece with no key material of its own is a spelled word
  // ("sk-preset", "sk-foreign"), a value beside a value: two provider ids in
  // a list were joined across a mark into one mask on the terminal while the
  // card kept them ("sk-preset - sk-foreign" came out "sk-p…eign"). The
  // fragment the isKey arm above is for carries key evidence — a caps run or
  // a digit — and a spelled word does not.
  const plainFront = (w) => VENDOR.test(w) && !/[0-9]/.test(w) && !/^[A-Z]{4,}/.test(w.replace(VENDOR, ""))
  const twoFronts = (a, b) => VENDOR.test(a) && VENDOR.test(b) && ((isKey(a, false) && isKey(b, false)) || (plainFront(a) && plainFront(b)))
  // key-material cells joined by blanks alone after a chain or a pair are the
  // rest of the same value ("AKIAIOSF - ODNN7EXA MPLE", quoted or bare). The
  // card's reader takes them (round-30 review); the corpus sweep measured the
  // terminal masking the cut's marked cells and printing the tail behind a
  // closing quote — the ellipsis stopped the space readers there too.
  // (a mutation sweep over the shapes this floor was written for found no
  // input that reaches the terminal's copy of it — maskCut and the framed
  // join read those tails here — and it is kept as a floor; round-31 audit,
  // group 5. The card's copy is reached, and pinned in
  // "two vendor fronts round one mark are two values".)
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
      if (!/^[ \t\u00a0\u3000]+$/.test(text.slice(stop, words[r].index + core.lead))) break
      const c = core.c
      if (!/^[A-Za-z0-9+/=_.-]+$/.test(c) || CELL_CONST.test(c)) break
      if (!(sideKey(c) || (/^[A-Z0-9+/=_.-]+$/.test(c) && /[A-Z]/.test(c) && c.length >= 4))) break
      cells.push(c)
      at = r
      stop = words[r].index + rw.length - core.trail
    }
    return { cells, at, stop }
  }
  const chainOf = (i) => {
    const cells = []
    let at = i
    let last = i
    let end = 0
    let quoted = false
    for (let n = 0; n < 512 && at >= 0; n += 1) {
      const w = words[at][0]
      const { c: cell, trail } = coreOf(w)
      if (!cell || !/^[A-Za-z0-9+/=_.-]+$/.test(cell)) break
      cells.push(cell)
      last = at
      end = words[at].index + w.length - trail
      const r = nextNonMark[at]
      if (r >= words.length) break
      const g = text.slice(end, words[r].index + coreOf(words[r][0]).lead)
      if (!spacedQ(g)) break
      if (SEPCUT_QUOTED_GAP.test(g)) {
        if (!pieceQ(coreOf(words[r][0]).c)) break
        quoted = true
      }
      at = r
    }
    return { cells, last, end, quoted }
  }
  // a header name with its colon ("Content-MD5:", "X-Request-Id:") is the
  // label of the value behind it, not that value's first cell: its own digit
  // put it in a chain with the value beside it, and the mask ate the name
  // ("Content-MD5: 5d8cc72b7c0f6d5f" came out "Cont…6d5f") — round-31
  // audit, group 3. The value is the per-word pass's, as the card reads it.
  const labelCell = (w) => /[:：]$/.test(w) && namePiece(coreOf(w).c)
  for (let i = 0; i + 1 < words.length; i += 1) {
    // The guard below turns away a chain of one cell, a chain of captions,
    // and (past a pair) a chain holding a cell that is not key material. A
    // start whose chain is already one of those cannot pass, whatever its
    // join would read as; the pair reading after the chain is still the
    // loop's.
    const hopeless =
      cellAt[i] !== "" &&
      (labelCell(words[i][0]) || chainLen[i] < 2 || firstNonCaption[i] >= chainLen[i] || (chainLen[i] > 2 && firstBadCell[i] < chainLen[i]))
    if (!hopeless) {
      const { cells, last, end, quoted } = chainOf(i)
      if (cells.length >= 2) {
        // a field's name in front of the first cell ("token=ghp_… ‐ …") is
        // the text's and stays printed; the mask stands for the value behind
        // it (round-30 review: the widened chain took "token=" into the mask)
        const [frame0, body0] = framedCells(cells[0])
        const parts = frame0 ? [body0, ...cells.slice(1)] : cells
        // a cell that is a whole key on its own ("ms-aaaa… | ms-aaaa…") is a
        // value, not a piece: two of them are two keys, and joining them put
        // one mask over both
        // a short key-shaped piece beside a whole key is one value cut once
        // ("Zx9Q, w8Er7Ty6…"): the piece is no key on its own, and the cell
        // rule above refused the pair because the long side IS one. Two cells
        // only, one short, and the join reads as a key — two complete keys
        // ("ms-aaaa… | ms-bbbb…") are still two.
        const cutPair =
          parts.length === 2 &&
          parts.filter((w) => w.length <= 12 && /\d/.test(w) && /[A-Za-z]/.test(w) && !isKey(w, false)).length === 1 &&
          parts.some((w) => isKey(w, false) || w.length >= 16)
        const tail = runTail(last, end)
        if (tail.cells.length) parts.push(...tail.cells)
        const body = parts.join("")
        if (
          body.length >= 16 &&
          !gluedHead(words[i][0]) &&
          !capsName(words[i][0], parts.slice(1)) &&
          !twoFronts(parts[0], parts[1] ?? "") &&
          (!quoted || quotedRunOk(parts, body)) &&
          (parts.every(cellKey) || cutPair) &&
          !parts.every((w) => /^[A-Z][a-z]{2,}/.test(w)) &&
          (isKey(body, false) ||
            (body.length >= 16 && /^[0-9a-f]+$/i.test(body) && /[a-f]/i.test(body) && /\d/.test(body)) ||
            vendLead(body))
        ) {
          out.push(text.slice(from, words[i].index + coreOf(words[i][0]).lead + frame0.length), mask(body))
          from = tail.stop
          i = tail.at
          continue
        }
      }
    }
    const a = words[i][0]
    let k = i + 1
    while (k < words.length && MARK_ONLY.test(words[k][0])) k += 1
    if (k >= words.length) continue
    const b = words[k][0]
    if (a.includes("…") || b.includes("…")) continue
    // the mark may ride on either word's inner edge (", 426614174000"), and the
    // frame may ride outside it: the gap is read between the two cores, so the
    // marks inside it are the cut's spelling while a frame ends the cut
    const ca = coreOf(a)
    const cb = coreOf(b)
    const A = ca.c
    const B = cb.c
    if (!A || !B) continue
    const gap = text.slice(words[i].index + a.length - ca.trail, words[k].index + cb.lead)
    if (!spacedQ(gap)) continue
    if (/^[A-Z][a-z]{2,}/.test(A) && /^[A-Z][a-z]{2,}/.test(B)) continue
    if (gluedHead(a) || capsName(a, [B])) continue
    const joined = A + B
    if (joined.length < 16 || !sideKey(A) || !sideKey(B)) continue
    if (twoFronts(A, B)) continue
    if (!(isKey(joined, false) || (joined.length >= 16 && /^[0-9a-f]+$/i.test(joined) && /[a-f]/i.test(joined) && /\d/.test(joined)) || vendLead(joined))) continue
    // a uniform run of equal key-material cells behind one mark is a grid,
    // and the grid reading masks the whole run once; pairing it here masked
    // two cells at a time and left an odd last cell (a key's own eight
    // characters) in the clear
    const chain = (from, len) => {
      let count = 1
      let p = from
      for (let guard = 0; guard < 8; guard += 1) {
        let q = p + 1
        while (q < words.length && MARK_ONLY.test(words[q][0])) q += 1
        if (q >= words.length) break
        const X = words[q][0].replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "")
        const g = text.slice(words[p].index + words[p][0].length, words[q].index)
        if (!spacedQ(g) || !X || X.length !== len || !sideKey(X)) break
        count += 1
        p = q
      }
      return count
    }
    if (chain(i, A.length) >= 3) continue
    const ptail = runTail(k, words[k].index + cb.lead + B.length)
    const pbody = joined + ptail.cells.join("")
    if (SEPCUT_QUOTED_GAP.test(gap) && (!pieceQ(B) || !quotedRunOk([A, B], pbody))) continue
    out.push(text.slice(from, words[i].index + ca.lead), mask(pbody))
    from = ptail.stop
    i = ptail.at
  }
  return out.join("") + text.slice(from)
}
const compatGrid = (text) => {
  if (!CUT_MARK_RE.test(text) || !/[^ -~]/.test(text)) return text
  // Full-width letters belong to the existing fold reader, not an ASCII grid.
  return text.replace(/[^\s]+/g, (w) => {
    // a field's name in front of the cells is the text's: the cells behind it
    // are read and the name keeps its own shape
    const [frame, body] = framedCells(w)
    const rest = frame ? body : w
    if (![...rest].every((c) => /[A-Za-z0-9\/_]/.test(c) || CUT_MARK_ONLY.test(c))) return w
    return frame ? frame + shortGridCli(body) : shortGridCli(w)
  })
}
const shortGridCli = (text) => {
  if (text.length > 32 * 1024 || text.length < 16) return text
  // a grid written with no blanks at all ("AK·IA·QW·…") is one word, so the
  // spaced walk below never sees its cells: the word is read whole first
  text = text.replace(/[^\s]+/g, (w) => {
    // a field's name in front of the cells is the text's: the cells behind it
    // are read and the name keeps its own shape
    const [frame, body] = framedCells(w)
    // the cell alphabet carries "_": without it "ghp_" as a cell could not
    // start or continue a grid, and every dash, colon or dot spelling of a
    // ghp_ key printed whole (the card's reader, round 14)
    if (!CUT_CELLS.test(body)) return w
    const cells = body.split(CUT_CELLS_SPLIT)
    // every cell the same width, except the last, which a display writes
    // short as often as not ("AKI:AIO:SFO:DNN:7EX:AMP:LE")
    if (cells.length < 5 || cells.some((c, n) => c.length !== cells[0].length && !(n === cells.length - 1 && c.length < cells[0].length))) return w
    const joined = cells.join("")
    const digest = joined.length >= 16 && /^[0-9a-f]+$/i.test(joined) && /[a-f]/i.test(joined) && /\d/.test(joined)
    // an AWS secret's slashes are its own, and a display that cut it unevenly
    // leaves a value isKey does not read whole: the slash, a digit and both
    // cases is the shape (the card's grid reader carries the same arm)
    const slashed = joined.includes("/") && joined.length >= 16 && /\d/.test(joined) && /[a-z]/.test(joined) && /[A-Z]/.test(joined)
    // a front is evidence of its own even on a short run ("gh-p_-12-…"
    // joins to 13 characters and the body behind a ghp_ is the key's)
    const vendored = VENDOR.test(joined) && joined.length >= 12
    if (!vendored && (joined.length < 16 || !(VENDOR.test(joined) || digest || slashed || isKey(joined, false)))) return w
    // a run of capitalised words behind a field that names no credential is
    // prose, not a key ("method=Some-Long-Name"); the field that does name
    // one keeps the mask, whatever the body's shape
    if (frame && !CRED_NAME.test(frame) && wordyCamel(joined)) return w
    return frame + mask(joined)
  })
  const words = [...text.matchAll(/[^\s]+/g)]
  if (words.length < 5) return text
  // this reader's own mark set: the shared MARK_* constants are the cell
  // readers' and adding ASCII - there changed a UUID cut by a spaced bar
  const GM = CUT_MARK_RE
  const GM_ONLY = CUT_MARK_ONLY
  const GM_HEAD = CUT_MARK_HEAD
  const GM_TAIL = CUT_MARK_TAIL
  const cellOf = (w) => splitQuery(w.slice((w.match(GM_HEAD) || [""])[0].length, w.length - (w.match(GM_TAIL) || [""])[0].length))[0]
  // a cell's printed end sits before a query tail glued to it ("e4d3&page=2"):
  // the tail is frame, and it prints after the mask the run grows over
  const cellEnd = (w) => {
    const bare = w.replace(GM_TAIL, "")
    return bare.length - splitQuery(bare)[1].length
  }
  const out = []
  let from = 0
  for (let i = 0; i < words.length; i += 1) {
    if (words[i].index < from) continue
    // the run's first cell may carry a field's name in front of it
    // ("token=AKIA IOSF ODNN 7EXA MPLE"): the name is the text's and the cells
    // behind it are the value's
    const [frame0, c0body] = framedCells(cellOf(words[i][0]))
    const c0 = c0body
    if (!gridHead(c0)) continue
    const cells = [c0]
    let last = i
    let end = words[i].index + cellEnd(words[i][0])
    // (the walk is not capped: a cap at 64 cells split one long grid into two
    // masks and the seam between them kept eight characters of the key)
    while (true) {
      let r = last + 1
      while (r < words.length && GM_ONLY.test(words[r][0])) r += 1
      if (r >= words.length) break
      const gap =
        (words[last][0].match(GM_TAIL) || [""])[0] +
        text.slice(words[last].index + words[last][0].length, words[r].index) +
        (words[r][0].match(GM_HEAD) || [""])[0]
      if (!SHORTGRID_GAP.test(gap)) break
      const c = cellOf(words[r][0])
      if (!GRID_WIDE.test(c) || c.length !== c0.length) break
      cells.push(c)
      last = r
      end = words[r].index + cellEnd(words[r][0])
    }
    // A uniform wide run is a display cut too: three groups of five or more
    // characters are a grid when their join reads as the key ("wJalr, XUtnF,
    // EMIK7, …" is four), and the grid reader's five-cell floor was exact for
    // the short grids whose cells each read as key material on their own.
    const wideStart = c0.length >= 5
    const wideHead = wideStart && cells.length >= 2 && cells.every((c) => /[\dA-Z]/.test(c) || /^[a-f]+$/i.test(c))
    const minCells = wideStart ? (wideHead ? 2 : 3) : 5
    // a run that changes cell width part-way ("wJal rXUt nFEM I/K7 MDEN
    // G/bPx RfiC") is still one key: the display cut it unevenly, and a reader
    // that stopped at the change masked the front and left the rest as
    // written. The run goes on over a short cell that still reads as key
    // material — a digit or a capital, no more than eight characters — and
    // stops at the first word of prose ("for", a product name).
    if (cells.length >= minCells) {
      while (true) {
        let r = last + 1
        while (r < words.length && GM_ONLY.test(words[r][0])) r += 1
        if (r >= words.length) break
        const gap =
          (words[last][0].match(GM_TAIL) || [""])[0] +
          text.slice(words[last].index + words[last][0].length, words[r].index) +
          (words[r][0].match(GM_HEAD) || [""])[0]
        if (!SHORTGRID_GAP.test(gap)) break
        const c = cellOf(words[r][0])
        // a display's last group is shorter than the rest, and a hex group of
        // letters only ("cdef") carries neither a digit nor a capital: the
        // joined run is the question, so the tail is read with it
        if (!GRID_WIDE.test(c) || !(/[\dA-Z]/.test(c) || /^[a-f]+$/i.test(c))) break
        cells.push(c)
        last = r
        end = words[r].index + cellEnd(words[r][0])
      }
    }
    if (cells.length < minCells) { i = last; continue }
    // a run of wide groups that are all names is a list, not a cut: "Node18,
    // Node20, Node22" joins to characters isKey reads as key material, and a
    // display's key groups do not each spell a capitalised word
    if (wideStart && cells.filter((w) => /^[A-Z][a-z]{2,}/.test(w)).length >= 2) { i = last; continue }
    const joined = cells.join("")
    const digest = joined.length >= 16 && /^[0-9a-f]+$/i.test(joined) && /[a-f]/i.test(joined) && /\d/.test(joined)
    const slashed = joined.includes("/") && joined.length >= 16 && /\d/.test(joined) && /[a-z]/.test(joined) && /[A-Z]/.test(joined)
    if (joined.length < 16 || !(VENDOR.test(joined) || digest || slashed || isKey(joined, false))) { i = last; continue }
    // a run of capitalised words behind a field that names no credential is
    // prose, not a key ("method=Some Long Name"); the field that does name one
    // keeps the mask, whatever the body's shape
    if (frame0 && !CRED_NAME.test(frame0) && wordyCamel(joined)) { i = last; continue }
    out.push(text.slice(from, words[i].index + frame0.length), mask(joined))
    from = end
    i = last
  }
  return out.join("") + text.slice(from)
}
const CUTVENDOR = /(?:sk_(?:live|test)_|sk-ant-|sk-proj-|sk-|gh[pousr]_|github_pat_|xox[abposr]-|akia|asia|aida|aiza|aliyun|ms-)/i
const cutSpanKey = (span) => {
  if (span.length >= 16 && /^[0-9a-fA-F-]+$/.test(span) && /[a-fA-F]/.test(span) && /[0-9]/.test(span)) return true
  // an all-capitals vendor span keeps no digit ("AKIAIOSFODNN…EXAMPLE"): the
  // id is the digit-less half of the cut, and isKey's digit floor left it
  // whole on every door. The vendor front is the evidence.
  if (CUTVENDOR.test(span) && !/[a-z]/.test(span) && span.length >= 12) return true
  if (!isKey(span)) return false
  // a slash inside a value isKey reads as a key is the AWS secret's own shape
  // (isKey already refuses paths); without a front or a slash, a camel run
  // with a cut mark is prose ("ReleaseNotes…ChangeLog") and stays
  return CUTVENDOR.test(span) || span.includes("/")
}
// A run of dots riding on a key's tail is printed by the display as part of
// the key, not as a break in it: "468d51c1-7830-be57- 6855...b0f74481a6f4"
// was read one word at a time, and the mask written for the word holding the
// dots left the first half whole beside it. Joining across whitespace for
// that shape would over-mask prose ("ReleaseNotes... see below"), so the
// pre-pass stands down and the later whole-run readings (maskCut, spacedKey,
// joinFramed) see the dots unmasked and read the whole key at once.
const cutWords = (text) =>
  text.replace(/[^\s]+/g, (word) => {
    if (word.indexOf("…") < 0 && word.indexOf("...") < 0) return word
    // a value inside a tag pair is maskElementTexts' own: masking the tags
    // with it printed "<code…code>" where the card keeps them as typed
    if (word.startsWith("<") && word.includes("</")) return word
    const lead = /^[^A-Za-z0-9]*/.exec(word)[0]
    let core = word.slice(lead.length)
    let t = core.length
    while (t > 0) {
      const c = core[t - 1]
      if (/[A-Za-z0-9]/.test(c) || c === "…") break
      t -= 1
    }
    const trail = core.slice(t)
    core = core.slice(0, t)
    if (!core) return word
    // a mask this tool wrote is not a cut: its shape is four characters, the
    // ellipsis, four more (mask()), and reading it again turned "sk-a…au9X"
    // into "（8 字符）"
    if (core.includes("…") && MASKED_SHAPE.test(core)) return word
    const joined = (lead + core).replace(/…/g, "").replace(/\.{3,}/g, "")
    if (!joined) return word
    const label = /^[A-Za-z_][A-Za-z0-9_]*["']?[=:[]["']?/.exec(joined)
    const span = label ? joined.slice(label[0].length) : joined
    if (span.length >= 8 && cutSpanKey(span)) {
      // the display writes "..." for the ellipsis, and the other half of the
      // key can sit on the other side of a blank. Masking only this word
      // printed that half whole: "468d51c1-7830-be57- 6855...b0f74481a6f4"
      // became "468d51c1-7830-be57- 6855…a6f4". Let the whole-run readings
      // below see the dots unmasked — they read across the blank and mask the
      // key once, while prose ("ReleaseNotes... see below") stays prose.
      if (word.includes("...") || word.includes("…")) return word
      return lead + (label ? label[0] : "") + mask(span) + trail
    }
    return word
  })
// allowGrid is off on the second pass: the text handed back already carries
// this reading's masks, and asking it again only re-read them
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
const denseJoin = (text) => {
  if (typeof text !== "string" || text.length < 16 || !/\d/.test(text)) return text
  const words = [...text.matchAll(/[^\s]+/g)]
  if (words.length < 3) return text
  const cells = words.map((m) => ({ text: m[0], at: m.index, cell: m[0].replace(DENSE_TRIM, "") }))
  const isWord = cells.map((c) => denseWord(c.cell))
  // a word the trim emptied was a lone mark of the cut ("|", "·")
  const isMark = cells.map((c) => DENSE_LONE.test(c.cell) || (!c.cell && /^[,，;；、|｜·•∙‧・:：_.=+/-]+$/.test(c.text)))
  const structural = cells.map((c, n) => isWord[n] || isMark[n])
  const gapOk = (a, b) => DENSE_GAP.test(text.slice(a.at + a.text.length, b.at))
  const reads = (j) => j.length >= 16 && j.length <= 256 && /\d/.test(j) && /[A-Za-z]/.test(j) && ((isKey(j, false) || wideReads(j)))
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
      const strongKey = isKey(body, false)
      if (nonMaterial.length >= 1 ? !(strongKey && DENSE_FRONT.test(body)) : !(strongKey || wideReads(body))) continue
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
      // head: the unspaced spelling ("ms_abcdef1234567890abcdef12") is one key
      // on every door, and the run began at the second cell because the head
      // is no cell the walk could take — its nine characters printed beside
      // the mask (round-31 audit, group 3). Blanks only, a head carrying
      // key-alphabet punctuation (a plain word or a label in front stays
      // printed), and the joined body has to read as a key.
      let b = hitAt
      let body = hit.body
      while (b > 0 && hitAt - b < 4 && body.length <= 256 && (!hits.length || cells[b - 1].at >= hits[hits.length - 1].to)) {
        const prev = cells[b - 1]
        if (!/^[ \t\u00a0\u3000]+$/.test(text.slice(prev.at + prev.text.length, cells[b].at))) break
        if (!/^[A-Za-z0-9_+\/.-]+$/.test(prev.cell) || !/[^A-Za-z]/.test(prev.cell)) break
        if (isKey(prev.cell, false)) break
        const cand = prev.cell + body
        if (!cand || cand.length > 256 || !isKey(cand, false)) break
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
    out += text.slice(at, h.from) + mask(h.body)
    at = h.to
  }
  return out + text.slice(at)
}
function argInner(v, allowGrid) {
  const orig = v
  // A value far longer than any value a person types — a child process's
  // verbose error, a page dumped to stderr — is cut into chunks and each
  // chunk read through this function. Every whole-text reading below skips a
  // body past 32 KiB (each is a scan over the whole text, and a page that
  // long is not one key cut up), so a key in the tail of one went out in the
  // clear: measured, a 32 841-character echo with an AWS secret printed it
  // whole while a 30 075-character one masked it. Cutting first means the
  // skip is never reached by a whole page — only by a chunk-sized body of
  // one-character words, which is what it was written for.
  if (orig.length > CHUNK) {
    const parts = chunked(orig)
    let out = ""
    for (const { text, carry } of parts) {
      if (carry === 0) {
        out += arg(text)
        continue
      }
      // The carry was read by the piece before it, and its result is already
      // in `out`. It is read AGAIN together with this piece — a key the cut
      // straddled is one key only when the two parts are seen together — and
      // then dropped from the front of the result. Dropping by CHARACTER
      // count was wrong: the mask of the carry is shorter than the carry
      // ("ghp_…1111" for a 40-character key), so the slice cut into the
      // piece's own text and took the rest of the error with it (measured:
      // 32798 characters in, 32768 out, 16 key characters in the clear).
      // the carry as `out` ends with it, not by character count: the mask
      // behind it is shorter than the carry it stands for
      const seen = arg(text)
      const carryText = arg(text.slice(0, carry))
      if (out.endsWith(carryText)) {
        out = out.slice(0, out.length - carryText.length) + seen
        continue
      }
      // The carry's own read did not come out the same as the previous piece's
      // tail — the carry began INSIDE a run, so this piece was handed the run's
      // body with its front cut off and read it as ordinary text. The previous
      // piece had the whole run and wrote a mask for it; repeating the run's
      // opening characters here prints them beside that mask. They are dropped:
      // a mask in `out` means the run before it was taken, and this piece's own
      // text starts where it starts, so nothing else is lost.
      let cut = 0
      while (cut < seen.length && cut < carry && /[A-Za-z0-9+/=_.-]/.test(seen[cut])) cut += 1
      if (cut > 0 && !out.includes(MASKED)) cut = 0
      out = out + seen.slice(cut)
    }
    return out
  }
  // the glue is one pass over the value, and all three readings below ask the
  // same question of the same characters: it is removed once and handed to each
  // ("glue" is the value with an invisible character between two key characters
  // taken out, so a key cut by one is put back together)
  // the pair/wide-blank readings run LAST (inside argRun's rounds, after the
  // whole-run readers): a mask they write first is opaque to maskCut, spacedKey
  // and splitKeys, and a key they only half-read printed its tail whole
  // ("sk-ant-…    … / UfJTZS28QD4" lost the slash-led end)
  // A compatibility cut must be read before foldedSpans masks only its frame.
  const raw0 = wideCutCli(cutWords(cutMid(maskStructured(orig).replace(GLUE, ""))))
  // a key cut into very short cells is read before the grid: the grid wants
  // one width a cell, and a cut at one or two characters gives the chain
  // readers nothing to hold; the joined characters are the evidence
  const dense = denseJoin(raw0)
  if (dense !== raw0) return argInner(dense, allowGrid)
  // a key the text wrote as a grid of equal cells ("Ab | Cd | 12 | …",
  // "AKIA    IOSF    ODNN    …", a bullet-cut AWS secret) is read first: the
  // readings below look for the ms- front, a frame or a run of words, and a
  // two-character grid behind a bar met none of them and printed whole. The
  // grid's evidence is the sameness of its cells — a sentence's words have no
  // one width — and the joined run still has to read as a key.
  // (a value with full-width characters is foldedSpans' whole cut: a grid read
  // on its ASCII pieces split the span and left the full-width ones beside the
  // mask — "x=ｍｓ－ＬｍＮｏ ２４６８ ＬｍＮｏ 2468…2468 invalid")
  // every hit is masked in one pass over the value: recursing on the text
  // behind each hit copied the whole suffix again, and a page of grids was
  // read to its square (640 grids in 1 MiB took 15 s at 8× the copies)
  if (allowGrid) {
    const hits = []
    for (let k = 0; ; ) {
      const g = cellGrid(raw0, k)
      if (!g) break
      hits.push(g)
      k = g.bodyEnd
    }
    // a front-led cut that has begun before a grid owns that grid too: the
    // cells are the rest of the same cut ("x=m s - LmNo24 68LmNo … LmNo2468"
    // printed two masks with the cut's own characters between them). The
    // reading runs from the cut's front through the grid's end.
    const sp0 = spacedKey(raw0)
    const kept = []
    for (const g of hits) {
      if (!sp0) { kept.push(g); continue }
      const from = sp0.pre.length
      const to = from + sp0.body.length
      if (g.bodyEnd <= to) continue
      if (g.preEnd >= from && g.preEnd - to <= 32 && /^[^A-Za-z0-9]*$/.test(raw0.slice(to, g.preEnd))) {
        kept.push({ preEnd: g.preEnd, bodyAt: from, body: raw0.slice(from, g.bodyEnd).replace(/[^A-Za-z0-9+/=_.-]/g, ""), bodyEnd: g.bodyEnd })
        continue
      }
      kept.push(g)
    }
    if (kept.length > 0) {
      let out = ""
      let at = 0
      for (const g of kept) {
        out += raw0.slice(at, g.bodyAt) + mask(g.body)
        at = g.bodyEnd
      }
      out += raw0.slice(at)
      if (out !== raw0) return argInner(out, false)
    }
  }
  // the ms- front has its own joiner for pieces of any width (one to a
  // character), and it reads the value as it was typed. It runs before
  // joinFramed: the framed join masks a run up to the words it takes, and the
  // "…" it writes stops spacedKey's walk where the key went on — measured,
  // "x=m s - LmNo24 68Pq Rs1357Tu … Hi3597" came out "x=m s - LmNo24 68Pq
  // Rs13…3597", sixteen body characters beside the key's own mask
  const cut = spacedKey(raw0)
  // the body spans the gaps the pieces were cut with; the key is the
  // characters themselves, and mask() keeps its first and last four — a
  // three-character last piece ("… nop3 456") otherwise shows the gap in the
  // mask ("ms-a… 456")
  // (the join is only a key when the body reads as one: "ms-cli 2026.11.9"
  // is a program and its version, and the card keeps it)
  if (cut) {
    // a sentence's full stop is the text's, not the key's: the walk takes "."
    // as key material, and "…ABCDEF." failed msKey while the halves were left
    // to the per-word pass. A body that reads as a key once its trailing
    // punctuation is set aside is the key; the punctuation prints as typed
    const ext = extendCut(cut.body, cut.post)
    const chain = keyChainSpan(cut.pre, ext.body, ext.rest) || keyChainSpan(cut.pre, cut.body, cut.post)
    const body = chain ? chain.body : ext.body
    const rest = chain ? chain.rest : ext.rest
    const core = body.replace(/[._-]+$/, "")
    // a chain already asked the card's question of the whole joined body
    // (flattened); asking msKey of the still-cut spelling again would throw
    // the answer away whenever the first cell is short (msBody sees only
    // "ms-abcdef123" behind the blank)
    const keyBody = chain ? body : msKey(body, false) ? body : core !== body && msKey(core, false) ? core : ""
    if (keyBody) return argRun(cut.pre) + mask(keyJoin(keyBody)) + argRun(body.slice(keyBody.length) + rest)
  }
  // full-width pieces fold to a key; an ellipsis folds to three dots and would
  // read as key material ("ms-a…5555" → "ms-a...5555"), so a value that
  // already carries a mask is not asked again. Read on the typed value, before
  // the framed join for the same reason spacedKey is: a mask the join writes
  // first puts an ellipsis inside the span the fold would have taken.
  // (before splitKey, which reads only ASCII: a full-width front with an ASCII
  // tail cut every four cells is one key, and splitKey found the tail alone —
  // the folded front went to argRun, masked to its own four ends, and the two
  // masks side by side printed eight contiguous characters of the body)
  if (!raw0.includes("…")) {
    const folded = foldedSpans(raw0)
    if (folded) return folded
  }
  // the framed join runs before splitKey: its walk starts at the frame and
  // takes the whole run, while splitKey's walk starts at the first piece that
  // is key material on its own — "x=5f3a 9c1e … 5a91" was masked from "9c1e"
  // and "5f3a" printed beside the mask
  const raw = joinFramed(raw0)
  // a key with no ms-/sk- front, cut the same way: the pieces are joined and
  // asked whether they read as one key (splitKey)
  const splits = splitKeys(raw)
  if (splits) {
    // a key the split cut in the middle of a longer run is maskCut's to read
    // whole ("ghp  _zffCs … gJNkKGn5h  nq08E2"): masking each split body first
    // broke the run at the mask and the seam kept eight characters. Its
    // reading is taken when no split body's material survives in it.
    const cut = raw.length <= 32 * 1024 ? maskCut(raw) : raw
    const bare = (v) => v.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
    const c = bare(cut)
    const leaked = splits.some((h) => {
      const b = bare(h.body)
      for (let i = 0; i + 8 <= b.length; i += 1) if (c.includes(b.slice(i, i + 8))) return true
      return false
    })
    // (the text behind the run is the text's: a reading that ate the blank
    // before "for provider" is not the whole-run reading this branch takes)
    if (splits.length === 1 && cut !== raw && !leaked && cut.endsWith(raw.slice(splits[0].to))) return arg(cut)
    // one pass over the page: the hunks between keys are read by the rest of
    // the pipeline on their own, and every key is masked where it was found
    let out = ""
    let at = 0
    for (const h of splits) {
      // a frame's name glued to its value by the mark is the copy's, not the
      // cut's first piece: the value behind the mark is asked whether it is a
      // key on its own, and two halves of one cut ("AKIAIOSFOD: NN7EXAMP: LE")
      // answer no, so they keep joining
      const named = /^([A-Za-z][A-Za-z0-9_-]*\s*[:：=＝])([\s\S]*)$/.exec(h.body)
      const rest = named ? named[2].replace(/\s+/g, "") : ""
      if (named && rest.length >= 12 && !rest.includes("…")) {
        out += arg(raw.slice(at, h.from)) + named[1] + mask(rest)
      } else out += arg(raw.slice(at, h.from)) + mask(h.body.replace(/\s+/g, ""))
      at = h.to
    }
    return out + arg(raw.slice(at))
  }
  return argRun(raw)
}

// foldedSpans reads the words that fold (a full-width key, its spaces), and
// nothing else. The readings above have no ASCII to work on for one — it
// carries no path, no front, no lowercase run — so their NFKC copy (case kept,
// which is what the card judges) is read. Two things that reading must not do,
// and both were measured:
//  * it must not mask the value whole. "Key ＡＫＩＡ…ＰＬＥ is invalid, please
//    retry." went out as "KeyＡ…try.": the sentence around a bad key is the
//    user's, and what the tool read has to stay readable around what it hid.
//  * it must not read the whole value through the cut readings. Every word of
//    a page written in full width folds, each became a head with a scan behind
//    it, and 25 KB of them took seconds (the reading is quadratic in the
//    words); the cost has to be paid per span, not per page.
// A span is a run of words joined by spaces or wide spaces, none of them prose
// (a key is split by spaces, never by the words of a sentence), and it has to
// fold to something a key could be: a key's front and its body, or a run long
// enough and shaped like key material. The span as typed is masked, and the
// text around it goes through the ordinary readings.
const FOLDABLE = /[^\x00-\x7f]/
const foldedSpans = (raw) => {
  // the reading masks the words that fold, and only a character outside ASCII
  // (a full-width one) folds: a value with none has no span to read, and the
  // word walk below is not built for it (every ASCII value is this case).
  if (!FOLDABLE.test(raw)) return ""
  const parts = []
  let at = 0
  let hit = false
  const words = []
  for (const m of raw.matchAll(/[^\s]+/g)) words.push({ text: m[0], at: m.index })
  // a full-width word folds; the wide space between two of them is a cut, not
  // a sentence's space, and joins them ("ＡＫＩＡ… ＯＤＮＮ…" is one key)
  const folds = (w) => FOLDABLE.test(w) && w.normalize("NFKC") !== w
  // a key is shorter than 96 characters and a page of them is not a value a
  // person typed: the span stops there, and at 128 spans, so the whole reading
  // is linear in the value (a Chinese paragraph whose every word carries a
  // full-width comma folds word by word, and one span over all of it was the
  // quadratic reading this replaced)
  const MAX_SPAN = 96
  // a word of key material after the folded span continues the key: a
  // full-width front ("ＡＫＩＡＩＯＳＦ") with its ASCII body ("ODNN7EXAMPLE") is
  // one key cut by the copy, and the body does not fold, so the fold-only span
  // stopped at the front and the body reached the terminal. Joining is gated by
  // the same keyish test below, and a word that starts with a lowercase letter
  // is the sentence's ("… ODNN7EXAMPLE is invalid"), not the key's, so a
  // sentence's words are never taken.
  // a full-width copy cuts a key with a punctuation mark as often as with a
  // space ("ＬｍＮｏ、２４６８"), and the mark is the display's: a gap of one to
  // three of them joins as a space does. A CJK word never passes keyishW, so a
  // sentence's marks do not make a span (the marks are the cell readings' own
  // set plus the middot)
  const MARKGAP = /[\u00b7\u2022\u2219\u2027\u30fb\u22c5,\u3001\u3002\uff5c|;\uff1a\uff0c\uff1b\u2014\u2013\u200b\u200c\u2060\ufeff]/
  // the cut's own marks, one class for every reader that joins a cut (this
  // literal was the middot era's subset, and a gap spelled " \u2010 " was no
  // gap to the walk below)
  const CUT_GAP_RE = new RegExp("^[ \\t\\r\\n\\u00a0\\u3000]*(?:[" + CUT_MARKS + "]+[ \\t\\r\\n\\u00a0\\u3000]*)?$", "u")
  // blanks alone are the space readers' own gap however long (a folded key
  // behind an indented line break: a nine-unit blank gap was refused here and
  // "AKIAIOSF\n        ＯＤＮＮ７ＥＸＡＭＰＬＥ" printed whole, against HEAD's
  // mask — round-30 review); the eight-unit cap is the marked gap's
  const isCutGap = (g) => (g.length <= 8 && CUT_GAP_RE.test(g)) || /^[ \t\r\n\u00a0\u3000]+$/.test(g)
  const keyMat = (t) => KEYCHARS.test(t) && (/\d/.test(t) || /[A-Z]/.test(t)) && !(PROSE.test(t) && !/^[A-Z]+$/.test(t) && !keyedBody(t))
  // a word a display cut every few cells with a middot is the key's too (its
  // cells are key material and the marks are the display's), and the whole
  // span is masked as one: the folded front alone and the tail alone printed
  // "…ＩｊＫｌ 9012…" — eight contiguous body characters at the seam.
  const CELL_SPLIT = /[\u00b7\u2022\u2219\u2027\u30fb\u22c5,\u3001\u3002\uff5c|;\uff1a\uff0c\uff1b\u2014\u2013\u200b\u200c\u2060\ufeff]+/
  const cells = (t) => t.split(CELL_SPLIT).every((cell) => keyMat(cell))
  // a word cut by marks ends up in one word of the copy ("XyZa\u30014725\u3001BcDe"): its
  // cells are judged as the walk judges a word, digit or capital, since a cell
  // of four letters is a group of a cut key as often as a word
  const cellsW = (t) => t.split(CELL_SPLIT).every((cell) => KEYCHARS.test(cell) && (/\d/.test(cell) || /[A-Z]/.test(cell)))
  const contMat = (t) => keyMat(t) || ((/[\u00b7\u2022\u2219\u2027\u30fb\u22c5,\u3001\u3002\uff5c|;\uff1a\uff0c\uff1b\u2014\u2013]/.test(t)) && (cells(t) || cellsW(t)))
  // a word shaped like key material but prose to keyMat ("TuVw", "LmNo") is a
  // group of a cut key as often as a word: the walk below reads on over it
  // until a reading takes the span, and a word of plain prose ("is", "invalid")
  // does not clear the digit-or-capital floor at all
  const keyishW = (t) => KEYCHARS.test(t) && (/\d/.test(t) || /[A-Z]/.test(t))
  const endAt = (w) => w.at + w.text.length
  let spans = 0
  for (let i = 0; i < words.length && spans < 128; i += 1) {
    if (!folds(words[i].text)) continue
    let j = i
    while (j + 1 < words.length && folds(words[j + 1].text) && endAt(words[j + 1]) - words[i].at <= MAX_SPAN) j += 1
    // the question is asked from the value's own front, and a mark standing
    // between cells is its own word ("ghp_Ab2Cd4Ef \u2011 Gh6Ij8Kl0 \u2011 Mn2Op4"):
    // asking it from the fold's mark left the front outside every question
    // and stopped the span at the first cell, whose mask then showed its four
    // ends beside the raw tail (the tail and the mask's own end joined into
    // eight characters of the key). s0 is the front the backward walk finds;
    // the forward walk is asked again from it.
    let s0 = i
    const keyishOf = (k) => {
      const folded = raw.slice(words[s0].at, endAt(words[k])).normalize("NFKC")
      return joinedKey(folded.toLowerCase()) || (folded.length >= 12 && /\d/.test(folded) && argRun(folded) !== folded)
    }
    const MARKONLY_W = new RegExp("^[" + CUT_MARKS + "]+$", "u")
    let readsKey = false
    const keyFront = (t) => keyMat(t) || VENDOR.test(t) || /^ms-/i.test(t)
    // two passes: the backward extension finds the value's front and the
    // forward walk reads on from it; a second pass lets the longer run the
    // front unlocked extend further (asking from the fold's mark stopped at
    // the first cell — round-30 measured "ghp_…4Ef" beside the raw tail)
    for (let pass = 0; pass < 2; pass += 1) {
      for (let k = j + 1; k < words.length && k - i <= 48 && endAt(words[k]) - words[i].at <= MAX_SPAN; k += 1) {
        // a mark standing between cells is its own word: the walk steps over
        // it to the cell behind, and the stretch across is the cut's gap
        let kk = k
        if (MARKONLY_W.test(words[kk].text)) {
          // the bounds the loop head asks hold for the cell behind the mark
          // too, not only for the mark word (round-30 review: a mark word was
          // inside MAX_SPAN and the cell behind it was a 300-character
          // constant, asked as a key past the 96 bound)
          if (
            kk + 1 >= words.length ||
            kk + 1 - i > 48 ||
            endAt(words[kk + 1]) - words[i].at > MAX_SPAN ||
            !isCutGap(raw.slice(endAt(words[kk - 1]), words[kk + 1].at))
          ) break
          kk += 1
        }
        if (!isCutGap(raw.slice(endAt(words[kk - 1]), words[kk].at))) break
        const w = words[kk].text
        // a key-material word the join reads as a key through ("TuVw" after
        // "1357") is the key's even when it is prose on its own; a word of the
        // sentence is neither key material nor the key's, and ends the span
        if ((contMat(w) || keyishW(w)) && keyishOf(kk)) {
          j = kk
          k = kk
          readsKey = true
          continue
        }
        if (!(readsKey ? keyishW(w) : contMat(w))) break
      }
      // the same reading backward: an ASCII key front ("ms-a") with a
      // full-width body is one key too, and the front does not fold. A front
      // of a vendor's shape ("ms-", "sk-") is key material whatever its length.
      let moved = false
      for (let k = s0 - 1; k >= 0 && i - k <= 48 && endAt(words[j]) - words[k].at <= MAX_SPAN; k -= 1) {
        if (!isCutGap(raw.slice(endAt(words[k]), words[k + 1].at)) || !keyFront(words[k].text)) break
        const folded = raw.slice(words[k].at, endAt(words[j])).normalize("NFKC")
        if (!(joinedKey(folded.toLowerCase()) || (folded.length >= 12 && /\d/.test(folded) && argRun(folded) !== folded))) break
        s0 = k
        moved = true
      }
      if (!moved) break
    }
    const stop = endAt(words[j])
    // a field's name in front of the value ("token=ghp_… ‐ …") is the text's:
    // the mask stands for the value behind it (round-30 review)
    const [frame0] = framedCells(words[s0].text)
    const start = words[s0].at + frame0.length
    const text = raw.slice(start, stop)
    const folded = text.normalize("NFKC")
    // the joined copy is the key the fold makes: the whole-value judgement
    // (a front and its body across the pieces), or the cut readings on the
    // span alone (a full-width vendor key: sk-ant-… is a word of its own)
    const keyish = joinedKey(folded.toLowerCase()) || (folded.length >= 12 && /\d/.test(folded) && argRun(folded) !== folded)
    if (keyish) {
      // the mark a span ends on is the page's, not the value's: the mask shows
      // the key's own last characters, as every other reader prints it. Only the
      // ASCII marks are peeled — a value written in full-width characters is no
      // one's punctuation, and peeling those handed the key back in the clear
      // (measured: "（4 字符）ａａａ１１１１－…" on a pinned case)
      const foldBody = text.replace(/\s+/g, "").trim()
      const foldTail = /[,;:!()\]}>\]"'`]{1,3}$/.exec(foldBody)?.[0] ?? ""
      parts.push(raw.slice(at, start), mask(foldTail ? foldBody.slice(0, -foldTail.length) : foldBody), foldTail)
      at = stop
      hit = true
      spans += 1
    }
    i = j
  }
  if (!hit) return ""
  parts.push(raw.slice(at))
  return parts.map((p) => (p.includes("…") ? p : argRun(p))).join("")
}

// markCut reads a key cut by punctuation: a comma, an ideographic comma, a
// bar, a full-width stop or colon, a semicolon, a dash, or a joiner a copy
// left between the pieces. The card reads these (maskSep) and the terminal did
// not — splitKey's walk joins across spaces, middots and slashes only, so a
// digest or a UUID written one group per cell was one piece to it and each
// group a quarter of a key: measured, all 32 characters of
// "0123,4567,89ab,cdef,…" went out on the terminal while the card masked it.
//
// The stretch is the key's alphabet and the marks; its marks are taken out and
// the join is asked the card's own question — a body with no front has to read
// as a key on its own, and the 20-character floor keeps a sentence's comma
// from joining two ordinary words into one. runs = false: a join was never one
// word, and the vowel-less arm would read a list of numerals as a key.
// (the hyphen and the ASCII colon are the key alphabet, not a cell's
// separator: a mark's set holding them made "key=ms-aaaa-…" one stretch and
// took the variable's own name into the mask)
const MARK_CUT = /[＝（,、。｜|;：，；—–​‍⁠﻿]+/
const MARK_CUT_ALL = new RegExp(MARK_CUT.source, "g")
// the marks a cut leaves at a stretch's end are the sentence's, not the
// value's: the card prints them after the mask ("xoxb…cdef,"), and this
// reader dropped them
const MARK_CUT_TAIL = new RegExp(MARK_CUT.source + "$")
const MARK_STRETCH = /[A-Za-z0-9+/=_.:-]|[＝（,、。｜|;：，；—–​‍⁠﻿]/
// cpOffsets maps code-point indices of a [...s] array back to UTF-16 offsets in
// s: the walks below count code points (an emoji is one step), and their output
// is written with s.slice(), which counts UTF-16 units. With a surrogate pair
// in front of the key the two disagreed and the mask ate the character beside
// it ("🙂🙂 0123,4567,…" came out "\ud83d0123…456767", an orphaned half).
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
function markCut(s) {
  if (!MARK_CUT.test(s)) return s
  const chars = [...s]
  const off = cpOffsets(chars)
  // a quote written as an entity is the frame's, not the key's: its digits and
  // the ";" inside it read as a stretch of key material ("&#34;<digest>" masked
  // from the entity's own digits, "&#34" printing beside the mask)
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
  let out = ""
  let at = 0
  let k = 0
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
      if ((chars[end] === "&" || chars[end] === "%") && entityAt(end) >= 0) break
      if (!MARK_STRETCH.test(chars[end])) break
      end += 1
    }
    const piece = chars.slice(k, end).join("")
    // a stretch carrying no mark is the word passes' business
    if (!MARK_CUT.test(piece)) {
      k = end
      continue
    }
    const flat = piece.replace(MARK_CUT_ALL, "")
    const tail = (piece.match(MARK_CUT_TAIL) ?? [""])[0]
    const led = /^ms-/i.test(flat) && flat.length > 12 && /\d/.test(flat) && isKey(flat, false)
    // an all-capitals vendor id keeps no digit of its own ("AKIA…"): the
    // front is the evidence — the rule cutSpanKey and the card's stretch read
    const vendorCap = VENDOR.test(flat) && !/[a-z]/.test(flat) && flat.length >= 12
    // a vendor front leads the cut the way an ms- front does: the front is
    // the evidence, and its body need not read as a key word by word, only
    // as key material (a digit in a printable run, an 11+ hex run). The card
    // asks exactly this of a stretch (maskSepStretch's led), and this reader
    // asked only the all-capitals case above, so a lower-case fronted token
    // ("xoxb-123456789012-abcdef,") went out whole on the terminal while the
    // card masked it (round-31 parity sweep, measured 2026-12-22)
    const vendorLed = VENDOR.test(flat) && flat.length > 12 && msBody(flat)
    // the same front inside the stretch, behind the field's name a cut mark
    // glued to the value ("token;xoxb-…", "token=xoxb-…,"): the card peels
    // the name and asks the value the framed question (maskSepStretch's
    // VSPAN branch), the name prints as written, and the value is masked
    // from its front. The value behind the front is asked as the card asks
    // it: key material, or the vendor body question (vendorFrontKey)
    const vinside = (() => {
      if (VENDOR.test(flat)) return null
      VENDOR_SPAN.lastIndex = 0
      const m = VENDOR_SPAN.exec(flat)
      VENDOR_SPAN.lastIndex = 0
      if (!m || m.index === 0) return null
      const inner = flat.slice(m.index)
      if (!(VENDOR.test(inner) && inner.length > 12 && (msBody(inner) || vendorFrontKey(inner)))) return null
      // map the joined index back to the raw piece: flat dropped the marks,
      // and the name in front of the value prints exactly as the text has it
      let seen = 0
      let rawAt = piece.length
      for (let q = 0; q < piece.length; q += 1) {
        if (MARK_CUT.test(piece[q])) continue
        if (seen === m.index) { rawAt = q; break }
        seen += 1
      }
      return { rawAt, inner }
    })()
    // a 16-character hex digest cut once is one at its own floor — but a
    // mask we wrote is not a cut: the tail of "ms-F…6789" followed by a value
    // joins into a 16-character hex "digest" with the value's own first half
    // ("…6789、abcdefABCDEF"), and the value's text went out as a mask
    const afterMask = k > 0 && chars[k - 1] === "…"
    const digestBare = !afterMask && flat.length >= 16 && /^[0-9a-f]+$/i.test(flat) && /\d/.test(flat) && /[a-f]/i.test(flat)
    // a path whose folders are words is no key's cut: masking the whole
    // stretch ate the folders and the text after it ("see /keys/<key>/info,
    // then" printed "see /keys…info then"), and the path readings keep the
    // folders as written. The key's own segments stay theirs
    const folderish = flat.includes("/") && flat.split("/").some((g) => /^[a-z]{2,}$/.test(g) && /[aeiouy]/.test(g) && !/^[0-9a-f]+$/i.test(g))
    const bare = !folderish && (flat.length >= 20 || digestBare) && isKey(flat, false)
    // the field's name a cut mark glued to its value ("token;tkx5y0cs2…",
    // "token、wJalrXUtnFEMI/K7MDENG") is the copy's, not key material: the card
    // peels the name and asks the value alone, so the name prints and the value
    // masks. This reader joined the two and asked the join - the name's letters
    // raise the vowel share over the run's own floor - so the whole value went
    // out on the terminal while the card masked it.
    // a semicolon reads as a label mark: the value after it is asked alone
    const markAt = !(vinside || led || vendorCap || vendorLed) && piece.match(/^[A-Za-z]{2,24}[;:：=＝]+/)
    const namePeel = markAt && (() => {
      const inner = piece.slice(markAt[0].length).replace(MARK_CUT_ALL, "")
      if (inner.length < 12 || inner.includes("…") || !isKey(inner)) return null
      // a vendor front the value carries is not evidence by itself behind a
      // name: "token;ghp_AbCdEf12" and "token;sk_live_AbCd1234" stay whole on
      // the card, and isKey's own vendor arm took them on the terminal once
      // the name was peeled away. The value is asked the card's question
      // without that arm (isKeyWord's letters reading), so a real key behind
      // the front ("token;ghp_AbCdEfGh1234") still masks
      if (VENDOR.test(inner) && !vendorFrontKey(inner)) return null
      return { rawAt: markAt[0].length, inner }
    })()
    // a list mark glued to the value: the card's stretch runs from the name
    // through the value and masks the lot ("toke…exha"). The card asks the
    // stretch's joined core the bare question - a key word by word, or one run
    // long enough to be a key's own - and the joined piece is asked the same
    // way: "tokenwJalrXUtnFEMI/K7MDENG" carries an 18-character mixed-case run
    const listJoined =
      /^[A-Za-z]{2,24}[、。｜|]+/.test(piece) &&
      (isKey(flat, true) || (flat.length >= 20 && (flat.match(RUN) ?? []).some((r) => keyRun(r))))
    if (namePeel) out += s.slice(off[at], off[k]) + piece.slice(0, namePeel.rawAt) + mask(namePeel.inner) + tail
    else if (vinside) out += s.slice(off[at], off[k]) + piece.slice(0, vinside.rawAt) + mask(vinside.inner) + tail
    else if (led || vendorCap || bare || vendorLed || listJoined) out += s.slice(off[at], off[k]) + mask(flat) + tail
    else out += s.slice(off[at], off[end])
    at = end
    k = end
  }
  return out + s.slice(off[at])
}

// cellCut reads a key cut into short cells by plain whitespace or a bar: a
// digest or a UUID written one group per cell, with four spaces, a tab or
// " | " between them. splitKey's walk takes a gap of one to three characters
// and returns on any control character at all (a tab is one), and maskCut's
// run walk takes at most two — the same 32 characters went out whole on the
// terminal. The card reads this shape (maskCells); this is its copy here.
const CELLCH = /[A-Za-z0-9+/=_-]/
const CELL_GAP = /[ \t 　|]+/
// a cell of letters that capitalises more than once is a group of a key as
// often as a word ("EfGh", "LmNo", "AbCd"); a word capitalises once
// ("Qwen"), and an all-capitals piece is the caps reading's own
const CELL_CASEY = (c) => /^[A-Za-z+/=_.-]+$/.test(c) && /[a-z]/.test(c) && (c.match(/[A-Z]/g) ?? []).length >= 2 && (c.match(/[a-z]/g) ?? []).length >= 2
const CELL_FRONT = /^(?:ms-|sk-|sk_|gh[pousr]_|xox[abposr]-|akia|asia|aida|aliyun|ssh-rsa)/i
const CELL_OK = (c, first = false) => c.length <= 8 ? (/^[0-9a-fA-F]+$/.test(c) || (/\d/.test(c) && /^[A-Za-z0-9+/=_]+$/.test(c)) || CELL_CASEY(c) || (first && (CELL_FRONT.test(c) || VENDOR.test(c)))) : first && c.length <= 24 && (CELL_FRONT.test(c) || VENDOR.test(c)) && /^[A-Za-z0-9+/=_.-]+$/.test(c)
function cellCut(s) {
  if (s.length < 20 || !CELL_GAP.test(s)) return s
  const chars = [...s]
  const off = cpOffsets(chars)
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
    // the run begins at a cell that is key material and ends at the first cell
    // that is not: the word in front of the cells ("error:") and the word
    // after them ("for") are stepped over, as maskCells steps over them
    // a run that began inside a key cut into words ("ms -f or ei gn -012 …")
    // masks a suffix of it, and a mask is opaque to the reading that owns the
    // whole cut. A cell the text glued to the run before it, or one that
    // follows a word with the key's own front cut off, is inside one; a cell
    // behind the text's own punctuation ("error: 5f3a…") or led by the key's
    // own front is not.
    // a key material run's cells are eight characters at most and its first
    // cell 24, so the head is read to 25 characters only: cutting the whole
    // run's slice once per character of a 40 KB one made the walk square (a
    // 40 KB body took 25-90 s against 0.3 s measured before the cells came)
    if (k > 0 && CELLCH.test(chars[k - 1]) && !/[=:([{"'`]/.test(chars[k - 1])) {
      k += 1
      continue
    }
    // the end of the run is the same from every position inside it: a count
    // in the loop keeps the walk linear
    let c0 = k < cellEnd ? cellEnd : k
    while (c0 < chars.length && CELLCH.test(chars[c0])) c0 += 1
    if (c0 > cellEnd) cellEnd = c0
    const head = chars.slice(k, Math.min(c0, k + 25)).join("")
    let b = k
    while (b > 0 && CELL_GAP.test(chars[b - 1])) b -= 1
    if (b > 0 && /[A-Za-z0-9]/.test(chars[b - 1]) && !CELL_FRONT.test(head)) {
      k += 1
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
      while (g < chars.length && CELL_GAP.test(chars[g])) g += 1
      if (g === q) {
        p = q
        break
      }
      p = g
    }
    const stop = p
    const flat = cells.join("")
    // a 16-character digest cut into four cells ("9f8e    7d6c    5b4a
    // 3928") is a key at the length digests are, though a cell of it can be
    // all digits: the strength is the joined value's, which isKey asks
    const digest16 = flat.length >= 16 && flat.length < 20 && /^[0-9a-f]+$/i.test(flat) && /[a-f]/i.test(flat) && /\d/.test(flat)
    // a page's words and numbers ("aa bb 0 aa bb 1 aa bb 2 aa bb 3") is no
    // key cut: a key's own tiny cells carry a capital, or one width — a CLI
    // line's fold turned four lines of a subprocess's error into exactly
    // this page — round-31 audit, group 3
    const oneWidthCells = cells.every((c) => c.length === cells[0].length)
    const pagey = cells.length >= 4 && cells.every((c) => c.length <= 3) && flat === flat.toLowerCase() && !oneWidthCells
    if (!pagey && cells.length >= 4 && cells.length <= 24 && (flat.length >= 20 || digest16) && flat.length <= 96 && isKey(flat, false)) {
      // the gap the cells were cut with stays outside the mask, as the card's
      // reading keeps it
      let e = stop
      while (e > k && CELL_GAP.test(chars[e - 1])) e -= 1
      out += s.slice(off[at], off[k]) + mask(flat) + chars.slice(e, stop).join("")
      at = stop
    }
    k = stop > k ? stop : c0
  }
  return out + s.slice(off[at])
}

// argRun is the whitespace routes of one value, tried until none finds more
// ("ghp_ 1234 AbCd 5678…" is one body only from 1234 on, and the front is
// part of a key-shaped piece by then): a run of words; a line break (or a
// wide space a full-width copy left) between two words; then the per-word
// judgement. Each route masks strictly more, so the walk ends.
function argRun(text) {
  // a body of many KiB of one-character words (a pretty-printed page) costs
  // far more reading than the masking is worth here: past 32 KiB the cut
  // reading is skipped and the per-word pass (linear) still runs. arg() hands
  // this function at most one chunk (see CHUNK above), so the skip is reached
  // only by a chunk-sized body, never by a whole page.
  if (text.length > 32 * 1024) return argWords(text)
  let s = text
  // The readings the body has are applied together, until none finds
  // anything: the whitespace routes (maskCut, and capsRun for a vendor key
  // written without its spaces, "AKIAIOSF ODNN7EXA MPLE") each mask what they
  // join, markCut reads a key whose groups were cut by punctuation, cellCut a
  // key whose cells were cut by four spaces, a tab or a bar, and argWords then
  // judges every word the joins did not take. One pass of each per round, so a
  // round over ordinary text is a couple of scans, not a dozen.
  for (let n = 0; n < 4; n += 1) {
    const next = argWords(sepSpacedCutCli(wideCutCli(maskCut(capsRun(cellCut(markCut(shortGridCli(s))))))))
    if (next === s) break
    s = next
  }
  return s
}

// frameSpan is the key's own span of a word a frame was written round:
// "(ghp_…)" is the key and two brackets, not a key of the brackets' making.
// The mask spends four characters at each end on the key's own characters, so
// the frame has to stay outside it. Only punctuation is a frame here: a word
// in front of the bracket ("x(ghp_…") is the text's, and its own reading
// already masks the key it carries. A path is no frame either.
const frameSpan = (w) => {
  if (/[\\/]/.test(w)) return null
  let a = 0
  while (a < w.length && !/[A-Za-z0-9]/.test(w[a])) a += 1
  let b = w.length
  while (b > a && !/[A-Za-z0-9]/.test(w[b - 1])) b -= 1
  if (a === 0 && b === w.length) return null
  const body = w.slice(a, b)
  return body ? { lead: w.slice(0, a), body, tail: w.slice(b) } : null
}

// joinFramed reads a value cut by a space: "key=AKIAI OSFODNN7EXAMPLE",
// '{"token":"wJalr…/bPx RfiCY…"}', and the bare "wJalr…/bPx RfiCY…". Each
// half is under every floor on its own, and splitKey sets a framed piece aside
// whole (it is the frame's, not the key's), so both went out as written —
// measured: 15 characters of an AWS secret, 34 of a UUID. The run starts where
// the value does (after the frame's last punctuation, or at the word's first
// character when there is no frame), and each following word is joined while
// it is key material. The longest join that reads as a key is the one masked:
// masking the first prefix that read as a key left the rest of an AWS secret
// ("wJalr…K7MDENG") on the terminal. A head that already reads as a key on its
// own is left to the passes that own it, so a truncated key beside a separate
// word keeps the reading it had.
const FRAME_AT = /[=:([{,"'`<>：，；＝（［｛;]/
const KEYCH = /^[A-Za-z0-9+/=_.-]+$/
const STEM = /[^A-Za-z0-9+/=_.-]+$/
function joinFramed(s) {
  // the walk is linear (a head reads at most eight words on) and its only
  // allocation per word is the joined head, so the same 32 KiB bound the other
  // whole-text readings use applies here: an 8 KiB one left a cut key on a
  // 32 KiB line to the per-word pass, which has neither half's join.
  if (s.length > 32 * 1024) return s
  // (an ellipsis is one word's, not the line's: giving the whole value up
  // because it carried a mask anywhere left an AWS secret cut by a space on
  // the terminal — "token=wJalr…bPxRfi CYEXAMPLEKEY …" printed eight
  // characters of its front. A word carrying one is skipped below: its
  // ellipsis stands where key material was, and a join across it rebuilds a
  // "key" out of the mask and the text round it)
  const words = []
  for (const m of s.matchAll(PIECE)) words.push({ text: m[0], at: m.index })
  if (words.length < 2) return s
  // every hit this walk finds is masked in one pass: the reader handed back
  // its first hit and made the caller re-enter on the rest, so a value that
  // carries two keys cut the same way got one mask and the other printed
  // whole (round-30 residual sweep: the last path-shaped key of a three-key
  // list stayed on the terminal with its thirty characters, because argInner
  // calls this once and the readers behind it stop at the ellipsis it wrote)
  const out = []
  let from = 0
  for (let i = 0; i < words.length - 1; i += 1) {
    const t0 = words[i].text
    let cut = -1
    for (let j = 0; j < t0.length; j += 1) if (FRAME_AT.test(t0[j])) cut = j
    // a mark with no key material behind it is not a frame: a word's own
    // closing punctuation ("eyJ…hLW," at a line's end) named a frame, the
    // empty head behind it skipped the walk, and the wrapped tail printed
    // whole — eight characters of the signature in the clear (measured
    // 2026-12-07)
    if (cut >= 0 && !/[A-Za-z0-9]/.test(t0.slice(cut + 1))) cut = -1
    // a label that closes on its separator ("X-Request-Id:", "Content-Type:")
    // names the value in the next word: it is no key's head, and joining it
    // with its value masked the field's own name (round-31 audit, group 3).
    // The value behind it is the per-word readings' or the cell readers' own
    if (cut < 0 && t0.endsWith(":")) continue
    // a vendor front behind a plain mark is where the key starts ("_AKIA
    // IOSFODNN 7EXA MPLE"): the word's own leading mark is not a frame, and a
    // walk that began at the first word key material on its own began one word
    // late — the head printed as written beside the body's mask (measured,
    // eight body characters; the card and the host's log line did the same)
    // ...and the same for a front a letter or two into the word ("xAKIA
    // IOSFODNN7EXAMPLE", "ask-ant-…"): a word does not carry a front inside
    // it, and reading the body behind one alone kept the front's first
    // characters in the clear
    const lead = cut < 0 ? (() => {
      const m = VENDOR_SPAN.exec(t0)
      VENDOR_SPAN.lastIndex = 0
      return m && m.index > 0 && /^[A-Za-z_\-.]{1,3}$/.test(t0.slice(0, m.index)) ? m.index : 0
    })() : 0
    let headAt = (cut >= 0 ? cut : lead - 1) + 1
    let head = t0.slice(headAt)
    // a quote written as an entity sits between the frame and the value
    const esc = head.match(ESC_LEAD)
    if (esc) {
      headAt += esc[0].length
      head = head.slice(esc[0].length)
    }
    // a middot the cut left glued to the head is the display's separator, not
    // the key's: words are whitespace-split, so "token=ghp_AbCd· 1234Ef…"
    // handed the walk a head that carried the middot, the joined body held it
    // and failed isKey, and the piece before the cut printed as written beside
    // the tail's mask ("ghp_AbCd· 1234…3456", eight characters at the seam).
    // A front-led head is trimmed, and so is one a frame just named
    // ("NickName=[AbCd1234EfGh· 5678…"): the frame is the evidence that a value
    // follows, and the value is the key. A caption's own "·" is the middot
    // gap's business below.
    if (fronted(head) || cut >= 0) {
      const trimmed = head.replace(/[ \t]?[·•∙‧・⋅]{1,3}$/, "")
      if (trimmed !== head && trimmed) head = trimmed
    }
    // a word's own closing punctuation is the line's, not the key's
    // ("eyJ…hLW," at a wrapped line's end): the whole-word shape question
    // below rejected the head and the walk skipped the word, so the wrapped
    // tail on the next line printed whole — eight characters of the
    // signature at the seam (measured 2026-12-07). The mask still spans to
    // the word's end, so the mark goes behind it with the gap.
    if (cut < 0) head = head.replace(/[^A-Za-z0-9+/=_.-]+$/, "")
    if (!head || !KEYCH.test(head)) continue
    // a source constant is no key's head ("HTTP_STATUS", "DEFAULT_TIMEOUT_"):
    // the card's chain asks the same question, and a colon-separated line of
    // constants was masked here while it stayed readable there (round-30
    // review). The suite's own constant test above already says a constant
    // keeps its name.
    if (CELL_CONST.test(head)) continue
    // a value a frame names is read from after the frame. With no frame the
    // head has to look like the start of a key and not like a folder or a word:
    // a vendor front ("AKIAI OSFODNN7EXAMPLE"), or a body that is neither
    // path-led nor a capitalised/lower-case word ("wJalrXUtnFEMI/K7MDENG/bPx
    // RfiCY…"). A head like "Users", "Documents", "report" or "/Users" is a
    // folder with a space in its name, which install.md says must keep its
    // shape.
    // with no frame the head must read as the start of a key: a vendor front,
    // or a body of some length that carries a capital after its first letter
    // ("wJalrXUtnFEMI"). A path segment ("q19jry150l16…") and a word
    // ("Documents") do not, and a value starting like a path is a folder.
    if (cut < 0 && !fronted(head)) {
      if (PATHY.test(head) || /^[\\/]/.test(head)) continue
      // (six, not eight: an AWS secret cut one character into its first
      // piece — "wJalrX UtnFEMI/K7MDENG/…" — was rejected as a head and its
      // twenty-plus characters printed whole; a word that begins a sentence
      // carries no capital after its first letter, and the join still has to
      // read as a key)
      // ...and a head that already reads as a key on its own is a key's
      // beginning whatever its case, when the piece behind it starts a new
      // line: a lowercase hex body wraps like any other, and its head
      // carries no capital — the gate turned the whole wrapped key away and
      // the tail line printed beside the first line's mask (eight characters
      // at the seam, measured 2026-12-07 on 16ac80c too). A page of keys
      // side by side on one line stays each its own: two uuid-shaped words
      // after a space are two values, and the line-break test tells the wrap
      // from the list. The join's own shape question still decides.
      const nextBreak = words[i + 1] !== undefined && /[\r\n]/.test(s.slice(words[i].at + headAt + head.length, words[i + 1].at))
      if (head.length < 6 || (!/[A-Z]/.test(head.slice(1)) && !(nextBreak && isKey(head, false)))) continue
      // a segment inside a path is a folder's name, not a key's start: joining
      // it took /var/folders/…/msmoli-two-line-XXXX/ghs_… into one mask
      const before = words[i].at > 0 ? s[words[i].at - 1] : ""
      if (before === "/" || before === "\\") continue
    }
    // a head that is a key already is the passes' own business — unless the
    // words after it are pieces of itself. The walk below stops before a word
    // that is a key on its own, so a head that reads as one and is followed by
    // body material ("x=AKIAAbCd1234  EfGh5678  IjKl9012 …") is still joined,
    // and one followed by a separate key is left alone there. Measured, a head
    // this line skipped while the pieces after it were masked left eight
    // contiguous body characters in the clear ("x=ghp_LmNo24 68Pq Rs1357Tu…"
    // printed "68Pq" as written beside a mask); a short truncated key beside a
    // whole one was read as the whole one's first half
    // ("(ghp_Abcd1234Ef gh5678Ijkl…)" lost the first key's own four ends).
    // the same for the whole piece: a "=" inside a key's body is the key's own
    // ("--token=F5cYjKRtCxkl=K9m1+/lBV8ZjCPs6the", "NickName=[AKIAiXYDw=v/…"),
    // and reading from behind it masked the tail only and then left the front
    // as written — the per-word pass owns the word whole. Only a word with a
    // frame inside it is that case: with no frame the head IS the word, and
    // the walk below decides whether the words after it are the same key
    // ...but a front-led head goes to the walk below even when it reads as key
    // material already: a key cut right after its frame's front
    // ("token=ghp_AbCd1234  EfGh…") is one key, and skipping it here left the
    // seam's eight characters in the clear.
    // ...and whether the word is the per-word pass's whole is read from what
    // sits in front of its last frame mark: key material there ("--token=
    // F5cYjKRtCxkl=…") makes the mark the key's own "=", and the word has to go
    // out as one value from its name — a walk from behind the mark masked the
    // tail and left the front as written. A name and punctuation there
    // ("NickName=[…") is the frame's, and the words after it can be the key's
    // body, so the walk below decides. A word with no word after it has nothing
    // for the walk to join either way.
    if (cut >= 0 && isKey(t0) && !fronted(head)) {
      const front = t0.slice(0, cut)
      const seg = (front.match(/[A-Za-z0-9+/_.-]+$/) ?? [""])[0]
      const keyBehindFrame = /[0-9]/.test(seg) && /[A-Za-z]/.test(seg) && /[=:([{"'`<>]/.test(front.slice(0, front.length - seg.length))
      if (keyBehindFrame || i + 1 >= words.length) continue
    }
    // key material in front of the last mark is the key's own beginning, not a
    // frame's name ("wJal=rXUt=nFEM=I/K7=…=EKEY"): a join from behind the mark
    // masked its tail and printed the front as written — the per-word readings
    // own the word whole. A name in front ("NickName=[AKIA") is no key
    // material, and the words behind it are the key's body.
    if (cut >= 0 && !fronted(head)) {
      const beforeRun = (t0.slice(0, cut).match(/[A-Za-z0-9+/=_.-]+$/) ?? [""])[0]
      const keyishFront = (/\d/.test(beforeRun) && /[A-Za-z]/.test(beforeRun)) || (beforeRun.match(/[a-z][A-Z]/g) ?? []).length >= 2
      if (keyishFront) continue
    }
    // and a frame with key material in front of it is not that value's frame:
    // eight characters of it is longer than any word a name is, and a short
    // head behind it is the key's own next character, not a new value's start.
    // The key runs from behind the frame's punctuation, which may itself sit
    // between the key's halves ("NickName=[AKIAiXYDw=v/tSw…"), through its own
    // "=" — so the per-word pass gets the word whole, and a join from here
    // would cut the key in two
    // ...and the "=" has to be a frame's, not a value's: key material in front
    // of it alone is a variable's name too ("SESSIONID=AKIAI OSFODNN7EXAMPLE",
    // "MY_AWS_KEY_ID=…"), and reading that as one value stopped a cut key from
    // being joined — the whole id went out as written. A frame character
    // somewhere in front of the "=" ("--token=", "NickName=[") is what makes it
    // a value's own.
    if (cut >= 0 && head.length < 8) {
      const front = t0.slice(0, cut)
      const tail = (front.match(/[A-Za-z0-9+/=_.-]+$/) ?? [""])[0]
      // the run has to stand behind a frame character ("--token=<key>"), not
      // begin at the word's start: "NickName=" is the frame itself, and its
      // own name read as key material masked the name into the key
      const runAt = front.length - tail.length
      const framedRun = runAt > 0 && /[=:([{"'`<>]/.test(front[runAt - 1])
      // an "=" between two runs of key material is the key's own
      // ("--token=F5cYjKRtCxkl=K9m1+/…"): only a run standing behind a
      // frame's opening bracket or quote is the value's
      const crafted = /[([{"'`<>]/.test(front) || (tail.length >= 8 && /=/.test(front.slice(0, runAt)) === false && runAt > 0)
      if (tail.length >= 8 && framedRun && crafted && /[=:([{"'`<>]/.test(front)) {
        const q = Math.max(front.lastIndexOf("["), front.lastIndexOf("("), front.lastIndexOf("{"))
        const from = q >= 0 ? q + 1 : front.length - tail.length
        const whole = t0.slice(from).replace(/[^A-Za-z0-9]+$/, "")
        if (from < cut && /[A-Za-z0-9]/.test(t0[from]) && whole.length >= 12 && /\d/.test(whole) && isKey(whole, false)) {
          return s.slice(0, words[i].at + from) + mask(whole) + s.slice(words[i].at + from + whole.length)
        }
        // a word whose key material is a whole key's own body is the per-word
        // pass's, and a join from here would cut it ("NickName=[AKIAiXYDw=
        // v/tSw…" reads "NickName=[AKIAiXYDw=" as a frame's value). A short
        // piece is the key's opening, and the words after it the rest
        // ("NickName=[AKIA · IOSFODNN7EXAMPLE" kept "AKIA" beside the mask)
        continue
      }
    }
    // the line's own punctuation at a word's tail is not key material: the
    // join is read from the head's key characters ("eyJ…hLW," ends a wrapped
    // line, and the comma failed the joined shape question — measured
    // 2026-12-07). The mask still spans to the word's end, so the mark goes
    // behind it with the gap.
    let joined = head.replace(/[^A-Za-z0-9+/=_.-]+$/, "")
    let best = ""
    let bestEnd = 0
    // every piece of the run read so far is a written word or a name: a
    // caption list ("Qwen3-Max, Qwen3-Coder, DeepSeek-V3") flips its case at
    // the joins, which is what a key's alternation looks like, and the run
    // went out as one mask — round-31 audit, group 3
    let wordyAll = wordyPiece(head)
    // the cells a key is cut into can be ten ("5f3a 9c1e … 5a91"), and a head
    // that read eight of them masked the first eight and left the ninth as
    // written: "x=5f3a…c7d3 5a91" is eight contiguous body characters across
    // the mask's own tail. The cap is the length a key can be, as the other
    // readings have it (4 096, the long-base64 reading's own), and the word
    // count is only a second bound — a word a cut leaves is one character, so
    // a key cut one character at a time is as many words as it is long
    // ("x=ghp_A b C d 1 2 3 4 …" stopped at the twenty-fourth and printed the
    // rest as written, measured)
    // (96 was this walk's cap, and a bare key wrapped into three or more
    // pieces stopped there: the pieces up to the bound joined, the rest was
    // read again, and the seam kept four characters of either mask in the
    // clear ("dXJl" + "LW5v" at a 60-column wrap of a JWT signature,
    // measured 2026-12-06). A front-led head was always read past the bound:
    // a fine-grained GitHub PAT runs past ninety characters on its own)
    for (let k = i + 1; k < words.length && (k - i <= 96 || fronted(head)) && (joined.length <= 4096 || fronted(head)); k += 1) {
      // a mark standing as its own word — a wrapped line cut right after the
      // key's own "/", leaving "/," as the break ("…EfGh5678/,\nIjKl…") — is
      // the gap's, not a piece's: breaking here masked the first line alone
      // and the tail printed beside it (eight characters at the seam,
      // measured 2026-12-07)
      if (/^[,.;:!?"'’”)\]}>]+$/.test(words[k].text) && k + 1 < words.length) continue
      const gap = s.slice(words[k - 1].at + words[k - 1].text.length, words[k].at)
      // a middot is a cut's spelling here as it is for the other readings —
      // but only behind a front-led or escaped head, which is the shape the
      // other readings cannot take: a list of captions ("Qwen3-Max ·
      // Qwen3-Coder") is the other readings' to keep, and joining it here
      // masked it whole
      // (the front-led head is the gate, not the escape: "token=ghp_AbCd· 1234…"
      // is a cut in a plain quote's frame, and requiring the escape left the
      // piece before the middot as written)
      const gapOk =
        // a wrapped key carries the line's own punctuation and spacing before
        // the break ("eyJ\u2026hLW,\nNyZW\u2026", "eyJ\u2026hLW  \n  NyZW\u2026" in a log or a
        // pretty-printed value): refusing the gap left eight characters of
        // the signature in plain sight (measured 2026-12-07)
        // ...and the blanks come before the mark as readily ("eyJ\u2026hLW ,\n\u2026":
        // the walk read the two lines as two masks with only a blank between
        // their kept ends, and the fold made "\u2026hLW dGlj\u2026" eight contiguous
        // characters \u2014 found by the round-3 review, measured 2026-12-08)
        /^(?:[ \t\u00a0\u3000]{0,8}[,.;:!?"'\u2019\u201d)\]}]{0,3})?[ \t\r\n\u00a0\u3000/]{1,8}$/.test(gap) ||
        // ...and a head that already reads as a key's own body joins across
        // it too: a secret cut by a middot ("wJalrXUtnFEMI/K7MDEN · G/bPxRfi…")
        // has no front and no frame, and stopping here masked its first half
        // and printed the second beside it
        ((esc !== null || fronted(head) || cut >= 0 || (head.match(/[a-z][A-Z]/g) ?? []).length >= 2) && /^[ \t]{0,1}[\u00b7\u2022\u2219\u2027\u30fb\u22c5]{1,3}[ \t]{0,1}$/.test(gap))
      if (!gapOk) break
      // a middot written with a space on each side is a word of its own; it is
      // the cut's separator, and the walk continues behind it
      if (fronted(head) && /^[·•∙‧・⋅]+$/.test(words[k].text)) continue
      // ...and a middot glued to the next piece's front (" ·1234Ef…") is the
      // same separator
      let stem = words[k].text.replace(ESC_TAIL, "").replace(STEM, "").replace(/^[·•∙‧・⋅]+/, "")
      // a stem that is a "name=value" pair is no piece of a key: the name
      // before the "=" is spelled like a name (all one case, a capitalised
      // word, a camel case, or a word with a numeral tail) and carries no key
      // alphabet's separators. The walk read the growing body at every word
      // of "A=1 B=2 C=3 " — 2 KB took 12 s of cpu on scrub, 6 KB 16 s, and a
      // page of "KEY=1 KEY=2 " is the same quadratic (round-31 audit, group
      // 4). A key's own "=" sits behind key material ("…9012=aaaa",
      // "678+/IjKl9012=aaaa") and is read as before.
      {
        const eq = stem.indexOf("=")
        if (eq > 0) {
          const left = stem.slice(0, eq)
          if (
            left.length <= 16 &&
            /^[A-Za-z][A-Za-z0-9_]*$/.test(left) &&
            (left === left.toLowerCase() || left === left.toUpperCase() || /^[A-Z][a-z]+$/.test(left) || wordyCamel(left))
          )
            break
        }
      }
      // a word whose front is key material and whose tail is a query string
      // ("…EKEY&x=1", "…12==&page=2"): the key the walk is reading ends
      // inside this word, and the query prints as typed behind the mask. The
      // front has to be a cut's piece (eight characters of key material — a
      // parameter's one or two are not), and the join check below still has
      // to read it as a key. Only "&" splits here: it is the query separator
      // (or the head of a quoted entity), while a word's own apostrophe or a
      // line's backslash is prose the walk has never crossed ("ModelScope's",
      // "1893456000175\n" — measured 2026-12-06). The walk stops here either
      // way: what follows a query separator is the text's, not the key's.
      let stopHere = false
      if (stem && !KEYCH.test(stem)) {
        const free = (stem.match(/^[A-Za-z0-9+/=_.-]{8,}(?=&)/) ?? [""])[0]
        if (free.length < 8) break
        stem = free
        stopHere = true
      }
      if (!stem || !KEYCH.test(stem)) break
      // a word that opens its own front, or that is a key on its own, is a
      // second key and not the first one's body: joining them hid both ends
      // behind one mask ("ms-aaaa…5555 ms-zzzz…5555" became one), and a
      // truncated key beside a whole one lost its own four ends (splitKey's
      // walk breaks at a front for the same reason)
      // (a whole key behind a frame is 40 characters for the ghp_/sk_/ms-
      // shapes and 20 for an AKIA id, but the length was a guess at where one
      // value ends: "token=<28-char ghp_ head> AbCd12+EfGh3" came out as two
      // masks with eight contiguous characters at the seam. A front-led head
      // is a key's own beginning at any length, and a key-shaped word after it
      // is its body; only a word that opens a front of its own is a second
      // value)
      // ...and a key-shaped word after a bare head is joined too: two
      // key-shaped halves of one cut key ("AbCd1234EfGh5678 IjKl9012MnOp3456")
      // were masked apart, and the seam kept "5678ijkl"; joining is the safe
      // direction, and a word with a front of its own is still the break that
      // keeps "ms-a…5555 ms-z…5555" two masks
      if (fronted(stem)) break
      // a capitalised word ("Please", "Thanks") is a sentence's, not a key's
      // body: the gate below only asked for the absence of a capital, and a
      // sentence's first word has one — the walk joined "Please" into the
      // key's mask, whose own ends then showed "ease" of it, and the next
      // line lost its first letters (measured 2026-12-07). A key's body
      // alternates case or runs in capitals; a word shaped like a written
      // word is the text's.
      // ...unless the fragment is no written word (a vowel and no run of
      // consonants a syllable cannot carry) and the join still reads as one
      // key: "Qrstuv" and "Failed" are the same written shape, and only the
      // syllables tell them apart — "Qrstuv" continues the key (the seam
      // folded ten contiguous characters without it, found by the round-3
      // review, measured 2026-12-08), "Failed"/"Please" end it as prose
      const stemWord = /[aeiouy]/i.test(stem) && !/[^aeiouy]{4,}/i.test(stem)
      if (/^[A-Z][a-z]{2,}$/.test(stem) && !(!stemWord && isKey(joined + stem, false))) break
      // a word of prose ends the run: a value's body carries a digit or a
      // capital, a sentence's next word does not — unless the word is a piece
      // of a key cut into groups and the join so far already reads as one
      // ("ms-0123456 789abcd ef01234 56789ab cdef" stopped at "cdef" and left
      // the key's last four on the terminal, measured)
      // (the piece rule holds before the join reads as a key too: "x=ghp_A
      // bCd1234E f Gh5678Ij …" stopped at "f" while the join was under the
      // floor, and the masked tail printed beside the head was fourteen
      // contiguous body characters. A word that opens a phrase and no key
      // ("for provider", "is a") has no key-shaped word after it either)
      // (a piece carrying base64 padding is the key's own: the walk stopped
      // before the pad's tail ("2=aaaa") and printed it beside the mask's
      // last four — eight contiguous characters of the body, measured
      // 2026-12-07. The pad has to look like padding — an "=" or "+" with an
      // alphanumeric behind it, or a single "=" ending the piece — because a
      // regex character class spells its alphabet the same letters
      // ("[A-Za-z0-9+/=_-]" ends on a bare "=_-" piece and is prose).
      const padPiece = /^(?:[=+][A-Za-z0-9][A-Za-z0-9+/=_.-]*|[A-Za-z0-9][A-Za-z0-9+/_.-]*=$)/.test(stem)
      // ...and a lower-case fragment is the key's own on the same two terms
      // ("qrstuv" past a wrapped body folded the same ten characters at the
      // seam and carries no syllable; "the" and "value" are words; found by
      // the round-3 review, measured 2026-12-08)
      // (a fragment carries a syllable-less spelling only when it is long
      // enough to be one: single letters and two-letter pieces of a regex
      // class ("[A-Za-z0-9+/=_-]") joined on the same terms would be masked
      // with it — found by the round-3 review, measured 2026-12-08)
      if (!/[0-9]/.test(stem) && !/[A-Z]/.test(stem) && stem.length < 12 && !padPiece && !(keyPiecey(stem) || nextPiecey(words[k + 1]?.text)) && !(stem.length >= 4 && !stemWord && isKey(joined + stem, false))) break
      joined += stem
      wordyAll = wordyAll && wordyPiece(stem)
      if (joined.length >= 12 && /[0-9]/.test(joined) && isKey(joined, false) && !wordyAll) {
        best = joined
        bestEnd = words[k].at + stem.length
      }
      if (stopHere) break
    }
    // a run of written names across a slash is a folder the walk walked through,
    // not one key cut at its slashes
    if (best && !folderTree(s.slice(words[i].at + headAt, bestEnd))) {
      const startAt = words[i].at + headAt
      // a word of nothing but punctuation after the run is the frame's
      // ("(ghp_…7890 )"), not the key's: maskCut pops that word and prints it
      // behind the mask without the gap before it, and a run this walk takes
      // has to leave the same shape behind it
      const rest = s.slice(bestEnd)
      // the gap a frame's closing punctuation stands behind is dropped; a
      // space before a word of any other script ("<key> 中文") is the text's
      // and stays
      const gapOnly = rest.match(/^[ \t]+(?=[)\]}"'`>.,;:!?、。，；：！？]+)/)
      out.push(s.slice(from, startAt), mask(best))
      from = bestEnd + (gapOnly ? gapOnly[0].length : 0)
      // the words the mask covers are no head of their own
      while (i + 1 < words.length && words[i + 1].at < from) i += 1
    }
  }
  return out.length ? out.join("") + s.slice(from) : s
}

// argWords is the per-word judgement: one word key-shaped is masked whole,
// and inside a word that is not, its key-like runs and UUIDs are masked. The
// word in the other spellings a key is printed in — full-width characters,
// mostly — is judged by its folded copy and masked as written.
// a word that is one of this tool's own masks — four characters, the
// ellipsis, one to four more, and the frame's punctuation around them — is
// not a word to judge: its tail can read as a numeral beside capitals
// ("AKIA…H98" is an upper-cased vendor word to isKey), and masking it again
// printed a length instead of the ends the first mask kept
const OUR_MASK = /^[^A-Za-z0-9]*[A-Za-z0-9]{4}…[A-Za-z0-9]{1,4}[^A-Za-z0-9]*$/
// markup round a value is the frame's, and the frame can carry a space of its
// own ("<code class=\"x\">…"): the word pass splits on spaces and never sees
// the element whole, so the text between a tag pair is judged here, with the
// tags set aside. Nested wrappers are covered from the inside out (the inner
// element matches first), and a row of sibling cells is left alone (each cell's
// own text is judged on its own).
// a digest or key a table split across sibling cells ("<tr><td>5f3a9c1e</td>
// <td>8b7d2460</td><td>1a2b3c4d</td></tr>"): each cell is under every floor on
// its own and the word pass keeps markup as written, so the CLI printed the
// whole row while the card read its texts as one value. The row's texts joined
// have to read as a key and carry a digit (a row of capitalised words is a
// table's, not a key's); the tags print as typed around the mask, in the
// card's own shape — the run's first opening tag and last closing tag stay.
const maskCellRows = (t) => {
  if (!/<t[dh][\s>]/i.test(t)) return t
  return t.replace(/(?:<t[dh][^>]*>[^<>]*<\/t[dh]>[ \t\r\n]*){2,}/gi, (run) => {
    const cells = [...run.matchAll(/<t[dh][^>]*>([^<>]*)<\/t[dh]>/gi)].map((m) => m[1])
    // every cell has to be one run of key characters (a cell of prose with a
    // space in it is a cell, not a piece), two captions are a list ("Qwen3-
    // Max", "Qwen3-Coder" — the card's own guard), and the joined value has to
    // carry a digit and read as a key
    if (!cells.every((c) => /^[A-Za-z0-9+/=_.-]{2,16}$/.test(c))) return run
    if (cells.filter((c) => /^[A-Z][a-z]{2,}/.test(c)).length >= 2) return run
    const joined = cells.join("")
    if (joined.length < 16 || !/\d/.test(joined) || !(isKey(joined, false) || wideReads(joined))) return run
    const firstOpen = /<t[dh][^>]*>/i.exec(run)[0]
    return firstOpen + mask(joined) + run.slice(run.lastIndexOf("</"))
  })
}

const maskElementTexts = (t) =>
  t.replace(/<([A-Za-z][A-Za-z0-9]*)(?:\s[^<>]*)?>([^<>]*)<\/\1>/g, (m, _name, inner) => {
    if (!inner) return m
    // a value the display cut with its own ellipsis ("<code>AbCd1234-EfGh…
    // -IjKl9012</code>") is a key inside the tag too: the tags print as typed
    // and the cut is masked between them (the card's reading; the word pass
    // masked the tags with it)
    if (inner.includes("…")) {
      const joined = inner.replace(/…/g, "")
      // a digit is what keeps a camel word of prose ("ReleaseNotes…ChangeLog")
      // out of the mask: the card masks it, and the terminal keeps it
      if (!cutSpanKey(joined) && !(isKey(joined) && /\d/.test(joined))) return m
      const at = m.indexOf(inner)
      return m.slice(0, at) + mask(inner) + m.slice(at + inner.length)
    }
    if (!isKey(inner)) return m
    const at = m.indexOf(inner)
    return m.slice(0, at) + mask(inner) + m.slice(at + inner.length)
  })

// a key a display wrote as a path ("/keys/wJalrXUtnFEMI/K7MDENG/
// bPxRfiCYEXAMPLEKEY"): the path readings keep a folder's shape, and the run
// readings masked the key's last segments only, printing its front beside the
// mask. A run of segments that each carry a key's evidence joins into the key
// when read whole; the folders before and after stay as written.
const pathKeyWord = (w) => {
  if (w.includes("…") || !/[\\/]/.test(w)) return null
  // a word carrying an entity ("%22…", "&#34;…") is the entity-aware
  // readings' own: their digits are frame punctuation
  if (/&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});|%2[27]/i.test(w)) return null
  let hit = false
  const out = w.replace(/[A-Za-z0-9+=_.-]+(?:[\\/][A-Za-z0-9+=_.-]+)+/g, (span) => {
    // a word carrying a frame is the frame readings' own, not a path
    if (/[=:\[\](){}()"'`]/.test(span)) return span
    const segs = span.split(/[\\/]/)
    const keyish = (g) => /[0-9]/.test(g) || /[A-Z]/.test(g) || fronted(g)
    let best = -1
    let last = -1
    for (let t = 0; t < segs.length; t += 1) {
      if (!segs[t] || !keyish(segs[t])) continue
      let e = t
      while (e < segs.length && segs[e] && keyish(segs[e])) e += 1
      if (e - t < 2) { t = e - 1; continue }
      // a one-character folder inside the run is a path's own (the macOS
      // /var/folders/…/T/ stands there), not a display's cut: a cut inserts
      // its separator at a fixed width, so its pieces are that width and
      // only the last one can be short
      if (segs.slice(t, e - 1).some((g) => /^[A-Za-z0-9]$/.test(g))) { t = e - 1; continue }
      const joined = segs.slice(t, e).join("")
      if (joined.length < 20 || !/\d/.test(joined) || (joined.match(/[a-z][A-Z]/g) ?? []).length < 4 || !isKey(joined)) { t = e - 1; continue }
      // a run of capitalised dictionary words is a filesystem's folders, not
      // a key cut by slashes (the card's reading, round 14): key material
      // shows a segment that is no word — and the same gate the cut reading
      // above uses, so a Windows profile chain ("C:\Users\someone\AppData\…")
      // stays a path here too: title-case words, one plain lower-case name
      // and a drive letter are folder material, and a window of those is no
      // key whatever its seam flips say. This gate is the whole reason the
      // joined flip count below can be trusted (measured 2026-12-07: with
      // the word-only test, "someone"'s profile folder was masked as a cut).
      // One material segment is enough here: this reading's old gate was
      // "some segment is no word", and a key cut so that three of its
      // segments read as word-shaped ("/keys/AbCd1234/EfGh5678/IjKl9012/
      // xYz3456") was masked then and printed whole when the gate asked for
      // two (found by the round-2 review, 2026-12-07).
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
      const wordseg = /^[A-Z][a-z]*(?:[A-Z][a-z]*)*[0-9]{0,4}$/
      const material = segs.slice(t, e)
      if (!material.some((g) => !folderseg(g))) { t = e - 1; continue }
      // a vendor front starts its key, never a display cut's seam: a window
      // carrying one anywhere behind its first segment is a path with a
      // whole vendor token inside — "…\Temp\msmoli-two-line-Al59bN\ghs_…"
      // read as one cut body from AppData on, with the folders in the mask
      // (the token was the window's only material and the suffix's own flips
      // carried the count; found by the round-3 review on a plain "someone"
      // profile, measured 2026-12-08 — the CI runner's "RUNNER~1" broke the
      // span at "~" and hid it behind the cut reading's own guard). Only a
      // front the vendor span reading can see is yielded to it — see the cut
      // reading's guard for why (a gsk_/aliyun/ssh-rsa front would leave the
      // key printed whole by every reading).
      const vspanYield = (from, to) => {
        for (let j = from + 1; j < to; j += 1) {
          if (!VSPAN_FRONT.test(segs[j])) continue
          const folderish = (g) => folderseg(g) || !/[a-z][A-Z]/.test(g)
          if (!segs.slice(from, j).every(folderish)) return false
          const frag = segs.slice(j, to).join("/").replace(/[^\p{L}\p{N}]/gu, "")
          return frag.length >= 12
        }
        return false
      }
      if (vspanYield(t, e)) { t = e - 1; continue }
      best = t
      last = e
      break
    }
    if (best < 0) return span
    // a front the other readings know (a vendor's, or a key whose body carries
    // its own "=") keeps its own reading: those mask the key's span with the
    // front kept, and this one would stand in front of them
    const head = segs[best]
    if (fronted(head) || /^glpat-|^pypi-/i.test(head)) return span
    hit = true
    // the folders before and after the key keep their separators as written:
    // the tail used to be joined with "/" whatever the path was spelled with,
    // and a Windows path ("C:\keys\<key>\note.txt") printed one backslash
    // folder and one slash
    let from = 0
    let keyEnd = 0
    for (let i = 0; i < last; i += 1) {
      if (i < best) from += segs[i].length + 1
      keyEnd += segs[i].length + 1
    }
    return span.slice(0, from) + mask(segs.slice(best, last).join("")) + span.slice(keyEnd - 1)
  })
  return hit ? out : null
}

const argWords = (x) =>
  maskElementTexts(maskCellRows(show(x))).replace(/[^\s]+/g, (w) => {
    if (OUR_MASK.test(w)) return w
    // a word of one or two characters with no digit and no capital is no
    // arm's value: it carries no mark, no frame and no separator, and
    // isKey's own floor answers false for it. A page of such words is what a
    // pathological line looks like, and the readings below would ask their
    // questions of every one of them (measured: 2 M of them took the word
    // pass 8.5 s of the 26 the whole value needed).
    if (w.length <= 2 && !/[0-9A-Z]/.test(w)) return w
    // a tag pair around a value the display cut with its own ellipsis has been
    // read by maskElementTexts (or kept as prose there): the tags print as
    // typed, and the word pass would mask them with the value
    const taggedCut = /^(?:<[A-Za-z][A-Za-z0-9]*(?:\s[^<>]*)?>)+[^<>]*…[^<>]*(?:<\/[A-Za-z][A-Za-z0-9]*>)+$/
    if (taggedCut.test(w)) return w
    // a value written inside markup ("<code>…</code>"): the tags are the
    // frame's and the key is what they enclose. Judged whole, the tag's slash
    // read as a path separator and its letters as body — measured, a grouped
    // key inside a code tag went out whole while the bare one was masked. A
    // tag with attributes ("<code class="x">…") and nested wrappers
    // ("<b><code>…</code></b>") are the same frame; a row of cells is not (its
    // closing tags are interrupted by another opening one, and the pattern
    // does not match). The tags print as typed.
    const wrapped = /^(?:<[A-Za-z][A-Za-z0-9]*(?:\s[^<>]*)?>)+([^<>]*)(?:<\/[A-Za-z][A-Za-z0-9]*>)+[^A-Za-z0-9]*$/.exec(w)
    if (wrapped && !wrapped[1].includes("…") && isKey(wrapped[1])) {
      const at = w.indexOf(wrapped[1])
      return w.slice(0, at) + mask(wrapped[1]) + w.slice(at + wrapped[1].length)
    }
    const f = w.normalize("NFKC").toLowerCase()
    // the word as written and its fold. The capitals need no third call: a
    // word that is already all capitals is judged whole by isKey (its slashed
    // arm), and upper-casing a lower-case word to ask the question would read
    // every long provider id with a date in it as a key (modelscope20261031)
    // (what is masked is the key's own span: a word quoted in a frame —
    // "(ghp_…)", "[ghp_…]", '"ghp_…"' — is judged whole, and masking the whole
    // word gave the frame's punctuation the two characters the mask spends on
    // the key's own ends: "(ghp_…Qrst)" printed "(ghp…rst)")
    const inFrame = frameSpan(w)
    // a digest a display cut into colon groups ("5f3a9c1e:8b7d2460:…"): a
    // value's alphabet stops at the first colon and no run reading joins
    // across it. The groups are one width and long enough to be a digest's own
    // (a clock's are two), and joining them still reads as a key.
    // a key the display cut with a colon after a vendor front
    // ("AKIAIOSFOD:NN7EXAMPLE"): the front's span stops at the colon — it
    // frames a value more often than it joins one — and neither half is a key
    // on its own; joined (the colon out) they are one, and only then is the
    // word masked whole
    if (!w.includes("…")) {
      for (const m of w.matchAll(/[0-9a-f]{6,16}(?::[0-9a-f]{6,16})+/gi)) {
        const g = m[0]
        const parts = g.split(":")
        if (parts.some((p) => p.length !== parts[0].length) || !isKey(parts.join(""))) continue
        return `${w.slice(0, m.index)}${mask(g)}${w.slice(m.index + g.length)}`
      }
      const vspan = VENDOR_SPAN.exec(w)
      VENDOR_SPAN.lastIndex = 0
      if (vspan) {
        const at = vspan.index + vspan[0].length
        const tail = /^:[A-Za-z0-9_+\/=.-]+/.exec(w.slice(at))?.[0]
        if (tail && isKey(vspan[0] + tail.slice(1))) return `${w.slice(0, vspan.index)}${mask(vspan[0] + tail)}${w.slice(at + tail.length)}`
      }
      const pk = pathKeyWord(w)
      if (pk !== null) return pk
    }
    // NAME=value: an identifier on the left of "=" or ":" and a key on the
    // right is the variable and its value, and only the value is the secret.
    // Judged before the whole word, because isKey reads "token=ghp_…" as one
    // key (its compact is 20+ and alternates) and masked the variable's name
    // too: a short "token=ghp_Abcd1234Ef" kept its name and a long one did
    // not, so the same shape went out two ways. The left side has to read as a
    // name (letters, digits, underscores, two or more letters) so "retry=true"
    // and "code=ENOENT" are left alone, and the value is still a key on its own.
    const eqMarks = Math.max(w.indexOf("="), w.indexOf(":"))
    // a "=" whose left reads as a name wins over a later mark inside the value
    // ("key=9f8e:7d6c:…": the digest's colons are the cut's marks)
    const leftEq = w.indexOf("=")
    const eq = leftEq > 0 && leftEq !== eqMarks && /^[A-Za-z_][A-Za-z0-9_]*$/.test(w.slice(0, leftEq)) ? leftEq : eqMarks
    // the left of the "=" has to be a name, not the key's own first half: a
    // generated body is letters and digits too ("ghp_BjG8b9JVqbhuYqvQ=…",
    // "t9u5Rf7OkgBfsAWbncAefz0n1zsOHrH=…"), and masking only what follows
    // left the front of the key on the terminal
    // a flag's own dashes ("--token=…") and a JSON object's braces and quotes
    // round the name ("{\"api_key\":\"<value>\"}") are the frame's, not the
    // name: read with them on, the name was no name and the mask covered the
    // field's own name and its value together (the card's maskKeys strips the
    // same frame — round-31 audit, group 3)
    const leftRaw = eq > 0 ? w.slice(0, eq) : ""
    const left = leftRaw.replace(/^-+/, "").replace(/^[\[{,"'`]+/, "").replace(/["'`\]]+$/, "")
    // a name that needed the frame stripped only opens the field reading when
    // the value behind it is a key on its own: a JSON record whose first colon
    // is an outer field's ("{\"nested\":{\"api_key\":\"<key>\"}}") is no
    // "nested: value" pair, and the outer word keeps its reading
    const framedLeft = left !== leftRaw
    // ...and a half of a key is key material, not a name: the ":" has to have
    // two pieces of the key alphabet on both sides of it — the left one is
    // where the key's run began, and the right one is key material long enough
    // to be a key's own — and the value may carry no frame in it. A generated
    // key written "head:body" ("ZlibmV9ovZJYMm:pT3b7KKnQw2glZ443XcrFnhPYi")
    // is one key, and masking the right half alone left 14 characters as
    // written. A variable's name is a word, and its value is the key; a name in
    // front keeps its name ("token=ghp_…", "key=ms-…"), and a name or a frame
    // in the value ("Authorization: Bearer xoxb-…", "token: xoxb-…") is the
    // value's own business, not a half of anything.
    const valueAt = eq + 1
    // a doubled "=" ("key==<body>") is the frame's too
    const rawValue = w.slice(valueAt).replace(/^=+/, "")
    const value = rawValue
    // the value's own leading key-alphabet run: a quote, a bracket or a full
    // stop round it is the frame's or the text's, and masking the raw value
    // with them on spent the mask's four ends on the punctuation
    // ('api_key="AKIA…MPLE"', not 'api_key="AKI…PLE"'). The card's field
    // reading (`maskKeys`) takes the same run.
    const bracketed = /^[\[(\{"'`]/.test(rawValue)
    const val = rawValue.replace(/^[\[(\{"'`]+/, "").match(/^[A-Za-z0-9_+\/=.-]*/)[0].replace(/[^A-Za-z0-9]+$/, "")
    // a closing quote written as an entity ("…4000&#34;") is the frame's, not
    // the value's: judged with it on, the UUID read as a value of another
    // shape and was masked whole, eating the entity's "&" and printing
    // "#34;" beside the mask
    const valueEnt = /&(?:[A-Za-z]{2,10}|#\d{1,7}|#x[0-9a-fA-F]{1,6});$/i.exec(value)?.[0]
    if (valueEnt && !value.includes("…") && isKey(value.slice(0, -valueEnt.length))) {
      const at = w.indexOf(value, valueAt)
      return `${w.slice(0, at)}${mask(value.slice(0, -valueEnt.length))}${valueEnt}`
    }
    // a value of capitalised words behind a field that names no credential is
    // a method or a class name, and the run reading below would mask it
    if (eq > 0 && !CRED_NAME.test(left) && wordyCamel(value)) return w
    if (
      eq > 0 &&
      // a dashed identifier is a field name here too, as it is on the card: asked of the
      // underscore-only shape, a name long enough to push the whole word over the compact
      // floor was read as one key and eaten with its value — content-type="Ab1Cd2Ef3Gh4Ij5K"
      // printed cont…Ij5K" where a shorter api-key="…" kept its name — which is the over-mask
      // the card's branch declines.
      /^[A-Za-z_][A-Za-z0-9_-]*$/.test(left) &&
      // a name inside a frame is a field's name: the quote or bracket is the
      // only frame there is, and a one-letter JSON key ("{\"k\":\"<key>\"}")
      // is a name all the same — the value behind it still has to read as a
      // key, and "x=1" is left alone either way
      (bracketed ? /[A-Za-z]/.test(left) : (left.match(/[A-Za-z]/g) ?? []).length >= 2) &&
      (!framedLeft || isKey(val)) &&
      !VENDOR.test(left) &&
      !keyRun(left) &&
      !isKey(left, false) &&
      !(w[eq] === ":" && (/^[A-Za-z0-9]{12,}$/.test(value) || /^[A-Za-z]+\s+[A-Za-z]+[-_]/.test(value)))
    ) {
      // a quoted value's mask is the key's own: the quotes round it are the
      // frame, and masking the raw value with them on spent the mask's four
      // ends on the frame's punctuation. A bracketed value ("NickName=[…]")
      // keeps the reading it had — its brackets are inside the mask's shape
      // there, and the suite pins it.
      if (!value.includes("…") && /^["']/.test(rawValue) && isKey(val)) {
        const at = w.indexOf(val, valueAt)
        return `${w.slice(0, at)}${mask(val)}${w.slice(at + val.length)}`
      }
      // the same question of a cell whose name is glued outside the frame: that is what
      // this branch masks ('token:"MyDirectory/SomeFolderName2024"'). A cell that spells
      // its name inside the frame (api_key="path") reaches this branch too — what leaves
      // it whole is the framedMember test below, not some earlier reading: pulling this
      // guard out is what makes the branch itself mask that cell (the batch's case prints
      // 'api_key="MyD…024"' then), and the framedMember return further down only sees
      // cells this branch skipped. A short value like a/b never gets masked here, isKey
      // declines it first. Asked of the cell as a whole (framedMember),
      // not of the value again: the value's own tree question is already inside that
      // test, and asking it twice bought a condition that measured inert — putting the
      // second term back leaves the grid and the frame stage byte-identical, and the
      // batch's case green with all three dropped candidates re-added. Asked of a cell
      // that carries no name of its own, the mask stays on the value and off the mark in
      // front of it: declining a folder value here moved the mask onto that mark and ate
      // the field's name
      // ('token:"MyDirectory/SomeFolderName2024"' -> 'toke…024"' instead of 'token:"MyD…024"').
      if (!value.includes("…") && isKey(value) && !framedMember(w)) {
        const at = w.indexOf(value, valueAt)
        return `${w.slice(0, at)}${mask(value)}${w.slice(at + value.length)}`
      }
      // a bracketed value frames its key and isKey cannot read through the
      // brackets: "NickName=[<key>]" went out whole while a bare "[<key>]" was
      // masked. Only the inner span is masked, and only when the value as
      // written is not itself a key (an "=" inside the key is the key's own,
      // "NickName=[AKIAiXYDw=v/tSw…]", and the vendor span below owns that).
      const inner = value.replace(/^[\[(\{"'`]+/, "").replace(/[\])}»”’]+$/, "")
      if (!value.includes("…") && inner !== value && !isKey(value) && !inner.includes("…") && isKey(inner)) {
        const at = w.indexOf(inner, valueAt)
        return `${w.slice(0, at)}${mask(inner)}${w.slice(at + inner.length)}`
      }
      // a quote or a full stop round the value is the text's, and isKey saw it:
      // "key=\"<body>\"" and "key=<body>." went out whole while the same body
      // behind "=" with nothing after it was masked. The key is the value's
      // leading key-alphabet run, and only that run is masked — the quote or
      // the full stop stays. (The bracket arm above is not enough: its tail set
      // has no quote in it, and a trailing "." is not a bracket at all.)
      const bounded = rawValue.replace(/^[\[(\{"'`]+/, "").match(/^[A-Za-z0-9_+\/=.-]*/)[0].replace(/[^A-Za-z0-9]+$/, "")
      if (!rawValue.includes("…") && bounded !== value && bounded.length >= 12 && !isKey(rawValue) && isKey(bounded)) {
        const at = w.indexOf(bounded, valueAt)
        return `${w.slice(0, at)}${mask(bounded)}${w.slice(at + bounded.length)}`
      }
      // a digest cut by the display's colons behind a name ("id=9f8e:7d6c:…
      // :b1a0:x"): the value's alphabet stops at the first colon, and the
      // reading saw four characters — the card's colonCut masks the run and
      // the CLI printed it whole. The groups joined have to read as a key, and
      // a clock ("built_at=12:34:56") has too few of them.
      const colonCut = !value.includes("…") ? /^[0-9a-f]{2,12}(?:[:：()\[\]{}][0-9a-f]{2,12}){4,}/i.exec(rawValue)?.[0] : undefined
      if (colonCut && isKey(colonCut.replace(/[:：()\[\]{}]/g, ""))) {
        const at = w.indexOf(colonCut, valueAt)
        return `${w.slice(0, at)}${mask(colonCut)}${w.slice(at + colonCut.length)}`
      }
    }
    // the word as written and its lowercase fold; a full-width key with no
    // ASCII at all is the whole-value NFKC reading's business (above), which
    // sees it as one value rather than word by word
    // isKey reads through the three dots (they are punctuation to it), so a
    // CamelCase word with a display's cut inside it read as a key: the cut
    // readings above own those shapes (a key cut with dots is masked there),
    // and what reaches here with dots is prose privacy.md keeps as written.
    // The guard has to hold for the folded copy too: NFKC turns our own mask's
    // "…" into three dots, and the slash arm then joined a masked page's tail
    // back into one "key" ("a1a1…1a1a/1/a/…" was masked whole and a second
    // pass collapsed the page to nine characters).
    // (a word far past the run bound — a blob a display glued a key's tail
    // to, "aaaa…xoxb-…" — is still asked whole: isKey's run arm reads the
    // key's own body at the word's end, and the whole word is masked with
    // it. A 4 096-character skip here printed such a key whole, and it was
    // slower on the page-shaped words it was written for, not faster.)
    // a quoted list whose every piece is a written name is a list of names,
    // not a key cut by punctuation ('["status200","retryFalse","codeENOENT"]'
    // went out as one mask) — round-31 audit, group 3
    if (namedList(w)) return w
    // a quoted member that carries its own field name: kept here it stays exactly as
    // typed, while a cell whose name is glued outside the frame is left to the reading
    // below ("token:"MyDirectory/SomeFolderName2024""), where asking the guard of the
    // value alone declined the folder and moved the mask onto the name
    if (framedMember(w)) return w
    if (!w.includes("…") && !/\.{3,}/.test(w) && (isKey(w) || isKey(f))) {
      if (inFrame) return inFrame.lead + mask(inFrame.body) + inFrame.tail
      // a closing quote written as an entity is the frame's: masking it with
      // the key spent the mask's own last characters on "%22"/"#34;" and ate
      // the entity's "&" ("AKIA…E%22", "AKIA…#34;")
      const ent = (ESC_TAIL.exec(w) ?? [""])[0]
      if (ent && isKey(w.slice(0, -ent.length))) return mask(w.slice(0, -ent.length)) + ent
      return mask(w)
    }
    // the frame's own punctuation is not key material, and judging the word
    // with it still on failed a key quoted in brackets: "(5gli9zadx8zg9jez)"
    // went out whole — the parentheses are characters isKey's run never reads,
    // and the word without them is a key
    if (inFrame && isKey(inFrame.body)) return inFrame.lead + mask(inFrame.body) + inFrame.tail
    // a value behind a flag or a frame ("--bad=SK-ANT-…", "NickName=[ghp_…")
    // is judged by what the frame encloses
    const kAt = w.search(/[A-Za-z]/)
    if (kAt > 0 && !/[\\/]/.test(w.slice(0, kAt)) && isKey(w.slice(kAt))) return inFrame ? inFrame.lead + mask(inFrame.body) + inFrame.tail : mask(w)
    // a key behind a flag or a header ("token=ghp_…", "Authorization: ghp_…")
    // is judged by what follows the separator: it names a vendor, and a value
    // that short is under every run floor, so nothing else here would read it
    const sep = Math.max(w.lastIndexOf("="), w.lastIndexOf(":"))
    if (sep > 0 && sep < w.length - 1) {
      const value = w.slice(sep + 1)
      if (!value.includes("…") && VENDOR.test(value) && isKey(value)) {
        const ent = (ESC_TAIL.exec(value) ?? [""])[0]
        if (ent && isKey(value.slice(0, -ent.length))) return `${w.slice(0, sep + 1)}${mask(value.slice(0, -ent.length))}${ent}`
        return `${w.slice(0, sep + 1)}${mask(value)}`
      }
    }
    // a vendor key sits in a word that also carries a URL or a path: "the
    // token at https://h/v1?token=xoxb-…&x=1" is one word to this pass, and
    // marking only the 16+ runs left the front and the 12-13 digit id groups
    // as written (36 characters of an xoxb token reached the terminal). The
    // key's own span starts at the vendor front and runs over key characters:
    // it is masked whole when it is long enough to be a key, and the word keeps
    // its shape around it, as a path keeps the folder.
    // a path keeps its shape (install.md, and the /tmp/ghp_16C7… case): a value
    // that starts like a path, or whose slashes cut it into path segments, is
    // left to the run reading. Only a word that is not path-shaped reaches here
    // a URL is not a folder: "https://h/v1?token=xoxb-…" and
    // "https://h/keys/xoxb-…/info" carry a scheme, a query or a fragment, and
    // their key segment is a value, not a folder the user meant to see
    const urlShaped = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(w) || /[?#]/.test(w)
    const pathShaped = !urlShaped && /[\\/]/.test(w) && (PATHY.test(w) || w.split(/[\\/]/).filter((seg) => seg.length >= 4).length >= 3)
    // a path keeps its shape (install.md, and the /tmp/ghp_16C7… case): only a
    // vendor front that starts its own path segment and carries four letters
    // of its own is read there — its own letters plus the four the mask keeps
    // already make eight after folding ("glpat-AbCd…" folds to "glpatabcd"),
    // so the folder reading install.md promises stays for the short fronts
    // ("ghp_16C7…"); a segment at the end of a longer path is still a value
    // (the front is the whole vendor front, not its first piece: "sk_live_" is
    // six letters and "sk-ant-" five, and judging "sk" alone kept them as
    // folders — ten contiguous characters of the key printed beside the mask,
    // measured 2026-12-06. "sg." is the exception: SendGrid's front is two
    // letters, but its body's own dots cut it into masks that meet with eight
    // characters in the clear, so it is always read)
    const shortFront = (span) => {
      const front = (span.match(VSPAN_FRONT) ?? [span.split(/[-_.\/]/)[0]])[0]
      return !/^sg\./i.test(front) && front.replace(/[^\p{L}\p{N}]/gu, "").length < 4
    }
    const vendorSpans = [...w.matchAll(VENDOR_SPAN)].filter((m) => {
      if (pathShaped) {
        const atSeg = m.index === 0 || /[\\/]/.test(w[m.index - 1])
        if (!atSeg || shortFront(m[0])) return false
      }
      const span = m[0]
      const c = span.replace(/[^\p{L}\p{N}]/gu, "")
      // a vendor key's body is long enough to be a key, not a word. It used to
      // also ask for a digit or a capital, which left an all-lower-case token
      // ("ghp_abc…") as written. Length alone would mask a hyphenated name
      // ("sk-anti-fraud-review-team"), so at least one piece of the body has
      // to be a single unbroken run of 16+ — a key's length is in one piece,
      // a name's is in words.
      if (c.length < 12) return false
      // (the tail off, as the card's vendorSpanOf does: an assignment's "=" sits in the
      // span's own alphabet, and the pieces below are judged as key material — "abcdef=" is
      // a piece no arm reads, so a token glued to a mark was handed back whole)
      const body = span.slice(span.search(/[-_]/) + 1).replace(/[^A-Za-z0-9]+$/, "")
      // a piece of 16+ is the plain case ("ghp_abcdefghijklmnopqrstuvwx");
      // a key whose body is several pieces of 8+ ("sk-ant-api03-…_kbwt") is
      // still no name if the pieces are all key material and the whole body
      // is 20+. A name's pieces are words of prose ("anti-fraud-review-team").
      const pieces = body.split(/[-_.\/\u00b7\u2022\u2219\u2027\u30fb\u22c5]/).filter(Boolean)
      // a single piece of 12+ that carries a digit and both cases is a key's
      // head cut by a space ("ghp_Abcd1234Efgh567 8Ijk…"): a word of prose has
      // no digit, or is all one case.
      // a body cut by its own slashes is one key once they are out
      // ("AKIAABCDEFGH/RgjNpwI" is 19 characters without the slash, and a
      // key): a name carries no slash inside it, so the reading is only taken
      // for a span that has one, and only when the whole reads as a key
      const slashed = span.includes("/") && pieces.join("").length >= 16 && isKey(pieces.join(""), false)
      // the same three narrow readings vendorFrontKey asks of a whole word and the card's
      // vendorSpanOf asks of a span, the two files' shared comment for them: a body of
      // twelve that alternates case with no run of three, a run of eleven digits, an
      // access-key id cut at its tail. The filter carried only the run floor and the
      // multi-piece arms, so "xoxb-123456789012-abcdef" — a twelve-digit group and a short
      // tail, under the run floor on either side — reached the terminal whole in the name
      // position while the card masked it.
      const altKey = (piece) => piece.length >= 12 && /[a-z]/.test(piece) && /[A-Z]/.test(piece) && !/[a-z]{3,}/.test(piece) && !/[A-Z]{3,}/.test(piece)
      const digitRun = (piece) => /^[0-9]{11,}$/.test(piece)
      return /^(?:akia|asia|aida)[A-Z0-9]{11,}$/i.test(body) || slashed || pieces.some((piece) => piece.length >= 16) ||
        pieces.some(altKey) || pieces.some(digitRun) ||
        (body.length >= 20 && pieces.length >= 3 && pieces.every((piece) => /^[A-Za-z0-9]+$/.test(piece)) && pieces.some((piece) => /[0-9]/.test(piece))) ||
        (pieces.length === 1 && body.length >= 12 && /[0-9]/.test(body) && /[a-z]/.test(body) && /[A-Z]/.test(body))
    })
    if (vendorSpans.length) {
      let out = ""
      let last = 0
      for (const m of vendorSpans) {
        out += w.slice(last, m.index) + mask(m[0])
        last = m.index + m[0].length
      }
      return out + w.slice(last)
    }
    // no run under keyRun's shortest floor (16) can be a key, and a UUID is 36
    // characters: a word shorter than 16 is returned as it is, and the two
    // replaces are not run over it (most of a child's prose is here).
    const marks = (y) => (y.length < 16 ? y : y.replace(RUN, (r) => (keyRun(r) ? mask(r) : r)).replace(UUID_ANY, (m) => mask(m)))
    const out = marks(w)
    // the folded copy can be key-shaped where the original is not — a token
    // written in full width has no ASCII runs and no ASCII path prefix, so the
    // passes above saw a word of ordinary text. When the folded copy would be
    // masked, the word is masked whole: mapping the mask back onto the
    // original spelling is not something NFKC can promise, and the whole word
    // is what the user typed anyway. A key already masked ("ms-a…5555") is left
    // as it is: it is a short string of letters now, and the token shape no
    // longer matches it — but its mask is not a word to be judged again.
    // a word with no character that folds has f === w, and marks(f) is then
    // marks(w), which is the answer already in hand (out === w): only a word
    // with a fold of its own is asked a second time. tokenShaped needs a
    // literal "-" in the value (m…s…-), which most words carry none of, so the
    // regex and the array it returns are skipped for them. Both are read in
    // the order the question was asked in before: marks(f) first, and the
    // token shape only when it did not answer.
    // a word carrying a cut mark is the cut readings' own: "ReleaseNotes...
    // ChangeLog" is prose privacy.md keeps as written, and the folded copy
    // read its two runs as key-shaped ("Rele…eLog"). The single-character
    // mark was exempted and the three-dot spelling was not
    if (out === w && !w.includes("…") && !/\.{3,}/.test(w) && ((f !== w && marks(f) !== f) || (f.includes("-") && (f.match(tokenShaped) ?? []).some((m) => msKey(m, x.trim() === w))))) return mask(w)
    return out
  })

// SENDABLE is the plugin's own test (index.mjs's tokenOf): a key with
// anything but visible ASCII in it goes out in a Cookie/Authorization header
// and the runtime rejects it. Both directions of this tool write a key the
// plugin will later send, so both refuse it here — a success this tool
// reports for a key that cannot work is worse than the refusal.
const SENDABLE = /^[\x21-\x7e]+$/
// MAX_TOKEN is the plugin's own bound (index.mjs's MAX_TOKEN, read by
// signInFacts): a sign-in past 4096 characters is refused as unusable, and a
// megabyte of pasted text is what a store that carries one holds. This tool
// writes keys into that store, so it refuses the same length here — a login
// the plugin cannot send is a ✓ the user cannot use.
const MAX_TOKEN = 4096

function hostOf(chat) {
  const c = chatOf(chat)
  return c ? c.host : ""
}

// chatOf reads a provider's chat URL once: the host normalized for DNS's own
// trailing root dot ("api-inference.modelscope.cn." is the same host, and it
// was refused as a foreign one), and whether the scheme is the only one this
// tool writes a token for. A row copied from the preset and pointed at an
// http:// host counted as the preset by hostname, and --to-preset would put
// the key into a chat that carries it in clear text.
const chatOf = (chat) => {
  if (typeof chat !== "string") return null
  try {
    const u = new URL(chat)
    return { host: u.hostname.toLowerCase().replace(/\.+$/, ""), https: u.protocol === "https:" }
  } catch {
    return null
  }
}
// safeChat: no chat at all is a hand-built row and is read as ours; a chat
// that is there has to be https on the built-in host to be a write target.
const safeChat = (chat) => {
  if (chat === undefined || chat === null || chat === "") return true
  const c = chatOf(chat)
  return Boolean(c && c.https && c.host === HOST)
}

// oursOf and keyedOf are the two tests "a provider we could sync" is made of,
// and they are asked in two places: presetCandidates' search, and main's
// no-preset advice (which names the provider the user already has instead of
// telling them to add one). Two copies of the rule would drift — the advice
// naming a provider the search does not consider is exactly the bug that
// pair was written to fix — so there is one copy.
const oursOf = (p) => p?.id === PRESET || p?.preset === PRESET || (safeChat(p?.chat) && hostOf(p?.chat) === HOST)
const keyedOf = (p) => typeof p?.key === "string" && Boolean(p.key.trim())
// a key that is present but of another type is a hand-edited file or a tool
// that wrote a number: "还没有 key" sends the user to add the key the file
// already has, so the two cases are told apart. The advice is the same.
const keyNote = (p) => {
  if (keyedOf(p)) return mask(p.key)
  // presetCandidates normalizes a non-string key to "" and keeps the written
  // value in keyRaw (planToPreset reads the same field); judging the
  // normalized copy alone called a numeric key "还没有 key", the mislabel
  // this note exists to avoid
  const raw = p && "keyRaw" in p ? p.keyRaw : p?.key
  return raw === undefined || (typeof raw === "string" && !raw.trim()) ? "还没有 key" : "key 不是文本"
}

// The plugin-side accounts: the primary key msmoli plus msmoli#xxxxxx, told
// apart by token.
//
// The token is only read from entries with type === "api" — the same rule the
// plugin itself uses (rawKey in index.mjs). Without that rule, a
// plugin-auth.json that puts the key in the wrong place or writes the wrong
// type would make this tool say the plugin already uses the same token and
// nothing needs doing, while the plugin cannot read the token and the card
// always shows signed out: a silent wrong state is harder to notice than an
// error.
// site is the origin the plugin recorded for the account after its own probe
// ("https://modelscope.ai" for an international one, cleared for a domestic
// one). It is empty when the account has never been probed, and an empty site
// is not evidence of either.
export function pluginAccounts(auth) {
  const obj = auth && typeof auth === "object" && !Array.isArray(auth) ? auth : {}
  return Object.entries(obj)
    .filter(([k]) => k === ID || k.startsWith(`${ID}#`))
    .map(([name, v]) => ({
      name,
      token: v?.type === "api" && typeof v.key === "string" ? v.key.trim() : "",
      site: typeof v?.site === "string" ? v.site : "",
    }))
}

// pluginAuthDrift tells "the file has content, but none of it is a sign-in this
// plugin knows" from "there are no sign-ins yet". A file with other plugins'
// providers in it is the second: magpie keeps every provider's sign-in in this
// one file, keyed by provider id (host.js: "the first account is kept under
// the provider's id ... the others under id#<slot>"), so a user who signed in
// to another magpie plugin first has a store with content and no msmoli in it
// — the first `--to-plugin` login must proceed, not be refused as a shape it
// cannot read. Drift is what a shape change looks like: our id moved under
// another key (entries wrapped), or a value that is not an entry at all. A
// foreign entry's own FIELDS are not ours to judge: magpie saves what a plugin
// gives it, as it is (host.js: "all[key] = body"), so another plugin's sign-in
// need not carry OpenCode's `type` — reading that as a drift refused the run
// over a provider this tool never touches. null/undefined is an unreadable
// file the caller already refused, not a drift.
export function pluginAuthDrift(auth) {
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) return false
  const keys = Object.keys(auth)
  if (keys.length === 0) return false
  const ours = (k) => k === ID || k.startsWith(`${ID}#`)
  if (keys.some(ours)) return false
  for (const k of keys) {
    const v = auth[k]
    if (!v || typeof v !== "object" || Array.isArray(v)) return true
    // entries moved under a wrapper: our id is one level down, not at the top
    if (Object.keys(v).some(ours)) return true
  }
  return false
}

// { action: "noop" | "run" | "refuse", lines: string[], cmds: [{ argv, stdin? }] }
export function planToPlugin({ preset, accounts, force }) {
  const lines = []
  // A key field of the wrong type is a source this tool cannot read, not an
  // empty one: SENDABLE.test() would coerce 12345 to "12345" and plan a login
  // with it. Refused here for the same reason planToPreset refuses it.
  // keyRaw is what presetCandidates kept for a non-string field; a caller
  // that hands the raw entry over directly has none, and its `key` still
  // holds the original value.
  const rawKey = "keyRaw" in preset ? preset.keyRaw : preset.key
  if (rawKey !== undefined && typeof rawKey !== "string") {
    lines.push(`✗ 内置预设 ${arg(preset.id)} 的 key 不是字符串（${rawKey === null ? "null" : typeof rawKey}），读不出它现在是什么。`)
    lines.push(`  先修好 providers.json 里那一项（或删掉它），再重跑：magpie provider key ${arg(preset.id)} <key>。`)
    return { action: "refuse", lines, cmds: [] }
  }
  // The SENDABLE guard runs before the "already the same" check: two files
  // holding the same key with a space in it are "the same" and unusable, and
  // reporting noop would tell the user everything is fine while every
  // check-in reports a token it cannot recognise.
  if (preset.key.length > MAX_TOKEN) {
    lines.push(`✗ 内置预设的 key 太长了（${preset.key.length} 个字符，插件最多用 ${MAX_TOKEN} 个），插件发不出去，不登录。`)
    lines.push(`  先修好内置那边的 key（magpie provider key ${arg(preset.id)} <key>）。`)
    return { action: "refuse", lines, cmds: [] }
  }
  if (!SENDABLE.test(preset.key)) {
    lines.push(`✗ 内置预设的 key 含空格、换行或非 ASCII 字符，插件发不出去，不登录。`)
    // the provider the user actually has, not the preset's default id: a
    // vendor found by --from or by its chat host is named "my-ms", and
    // telling them to fix "modelscope" sends them to a provider that isn't
    // there — or, on a machine that has both, to the wrong one.
    lines.push(`  先修好内置那边的 key（magpie provider key ${arg(preset.id)} <key>）。`)
    return { action: "refuse", lines, cmds: [] }
  }
  const same = accounts.find((a) => a.token === preset.key)
  if (same) {
    lines.push(`✓ 插件已用同一把令牌（${mask(preset.key)}），无需操作。`)
    return { action: "noop", lines, cmds: [] }
  }
  if (accounts.length === 0) {
    lines.push(`→ 将把内置预设（${arg(preset.id)}）的令牌登录给插件：magpie plugin login ${ID}（令牌走 stdin）`)
    return { action: "run", lines, cmds: [{ argv: ["plugin", "login", ID], stdin: `${preset.key}\n`, secret: preset.key }] }
  }
  // Every entry is there but none carries a token the plugin itself would read
  // (a msmoli entry of the wrong type, or a key that is not a string). "The
  // tokens differ on the two sides" is a claim we cannot make here — we never
  // read the plugin's side — and --force would not help: the file is the
  // problem, not the choice.
  if (accounts.every((a) => !a.token)) {
    const unreadable = accounts.map((a) => arg(a.name)).join("、")
    lines.push(`✗ 插件里 ${ID} 的条目读不出令牌（type 不是 api，或 key 不是字符串）。`)
    lines.push(`  magpie 也不会把它算作登录。${unreadable} 这些条目请先删掉或重新登录，再重跑。`)
    return { action: "refuse", lines, cmds: [] }
  }
  lines.push(`  插件现有：${accounts.map((a) => `${arg(a.name)}（${mask(a.token)}）`).join("、")}`)
  lines.push(`  内置预设：${arg(preset.id)}（${mask(preset.key)}）`)
  if (!force) {
    lines.push(`✗ 两边令牌不同，未做改动。`)
    lines.push(`  直接 login 会新增第二个账号（宿主按令牌分账号），logout 会登出该 provider 的全部账号，`)
    lines.push(`  两个默认动作都不是你要的。确认要换成内置那把，加 --force 重跑。`)
    return { action: "refuse", lines, cmds: [] }
  }
  if (accounts.length > 1) {
    lines.push(`✗ 插件有 ${accounts.length} 个账号，--force 不适用：替换要先 logout，那会一次登出全部账号。`)
    lines.push(`  请先在 magpie 里删掉多余账号，或手动执行。`)
    return { action: "refuse", lines, cmds: [] }
  }
  lines.push(`→ 将先 logout（登出 ${arg(accounts[0].name)}）再 login 内置那把。当天已签到的记录会重来，昵称下次签到时写回。`)
  return {
    action: "run",
    lines,
    cmds: [
      // logout carries the outgoing token for its output only: `plugin logout`
      // takes no key, and a secret put in argv travels through the process
      // list. A host error that echoes the account ("no key ms-… for
      // provider") is scrubbed by also, as it is for `provider key`.
      { argv: ["plugin", "logout", ID], stdin: "", also: accounts[0].token },
      { argv: ["plugin", "login", ID], stdin: `${preset.key}\n`, secret: preset.key },
    ],
  }
}

// provider key replaces the whole main key and chat requests are using it — so
// this direction demands --force by default too.
// unsafePresetDestination is true when a run would write the key into a
// provider whose chat is not the https ModelScope endpoint. `--from` may name
// such a row to READ (--to-plugin never sends to it), but --to-preset writes
// the token there, and an http/ws chat would carry it in clear text.
export function unsafePresetDestination(to, preset) {
  return to === "preset" && Boolean(preset) && !safeChat(preset.chat)
}

export function planToPreset({ preset, accounts, force }) {
  const lines = []
  const main = accounts.find((a) => a.name === ID)
  // An entry that is there but carries no token the plugin would read (a
  // msmoli entry of the wrong type, or a key that is not a string) is not a
  // missing login: telling the user to log in sends them nowhere, and the
  // `--to-plugin` advice the message below carries refuses the same file. The
  // forward direction already says it this way.
  if (main && !main.token) {
    lines.push(`✗ 插件里 ${arg(main.name)} 的条目读不出令牌（type 不是 api，或 key 不是字符串）。`)
    lines.push(`  magpie 也不会把它算作登录。请先删掉这个条目或重新登录（magpie plugin login ${ID}），再重跑。`)
    return { action: "refuse", lines, cmds: [] }
  }
  if (!main?.token) {
    // A second account holding the token the preset already has is the state
    // a forced replace leaves behind (or a re-login after a nickname write).
    // There is nothing to sync, and "the main account is not signed in" would
    // read as "your plugin is signed out" while --to-plugin answers "nothing
    // to do" for the very same pair of files.
    const same = preset && accounts.find((a) => a.token && a.token === preset.key)
    // SENDABLE runs before the noop, here as in planToPlugin: two sides that
    // hold the same unusable key are "the same", and noop would call that
    // healthy. A key with a space in it cannot be sent at all, whichever side
    // it came from — this is the reverse direction's only early exit, and the
    // main-account and forward paths refuse it.
    if (same && preset && !SENDABLE.test(preset.key)) {
      lines.push(`✗ 两边是同一把令牌，但它含空格、换行或非 ASCII 字符，发不出去。`)
      lines.push(`  先修好内置那边的 key（magpie provider key ${arg(preset.id)} <key>），或重新登录插件。`)
      return { action: "refuse", lines, cmds: [] }
    }
    if (same) {
      lines.push(`✓ 插件的 ${arg(same.name)} 已与内置预设用同一把令牌（${mask(same.token)}），无需操作。`)
      // the same token under a second account while the main row is absent is
      // a legitimate state, but the line above must not read as "the main
      // account is synced": say which row it is
      if (same.name !== ID) lines.push(`  插件里只有 ${arg(same.name)} 这个第二账号，没有 ${ID} 主账号；两边令牌一致。`)
      return { action: "noop", lines, cmds: [] }
    }
    lines.push(`✗ 插件主账号（${ID}）没有登录，没有可同步的令牌。`)
    lines.push(`  先用 magpie plugin login ${ID} 登录，或用 --to-plugin 从内置预设同步。`)
    return { action: "refuse", lines, cmds: [] }
  }
  if (!preset) {
    lines.push(`✗ 内置还没有 ModelScope 预设，没有可写的地方。`)
    lines.push(`  要加的话：magpie provider add ${PRESET} <key>（工具不代建 provider）。`)
    return { action: "refuse", lines, cmds: [] }
  }
  // A key field that is there but is not a string is not an empty slot. keyedOf
  // answers "no key" for any other type, and this direction treats that as a
  // preset with nothing to lose — so {"key": null} was written over without
  // --force, and {"key": 12345} was announced as "现有 key（（不可用））会被整条
  // 替换". Either way the user's replacement decision was skipped or unreadable.
  // Absent and "" are the two spellings of a slot with nothing to lose, and
  // both have a type of "string" (or undefined): the test is the type alone.
  const rawKey = "keyRaw" in preset ? preset.keyRaw : preset.key
  if (rawKey !== undefined && typeof rawKey !== "string") {
    lines.push(`✗ 内置预设 ${arg(preset.id)} 的 key 不是字符串（${rawKey === null ? "null" : typeof rawKey}），读不出它现在是什么。`)
    lines.push(`  请先修好 providers.json 里那一项（或删掉它），再重跑：magpie provider key ${arg(preset.id)} <key>。`)
    return { action: "refuse", lines, cmds: [] }
  }
  // The plugin refuses a key with anything but visible ASCII in it (tokenOf,
  // it would go out in an Authorization header). Writing such a key into the
  // preset would break chat requests while this tool reported success — and
  // "both sides already hold this key" is not a healthy state to call done.
  if (main.token.length > MAX_TOKEN) {
    lines.push(`✗ 插件里那把令牌太长了（${main.token.length} 个字符，插件最多用 ${MAX_TOKEN} 个），发不出去，不写进内置预设。`)
    lines.push(`  先修好插件那边的登录（magpie plugin login ${ID}）。`)
    return { action: "refuse", lines, cmds: [] }
  }
  if (!SENDABLE.test(main.token)) {
    lines.push(`✗ 插件里那把令牌含空格、换行或非 ASCII 字符，发不出去，不写进内置预设。`)
    lines.push(`  先修好插件那边的登录（magpie plugin login ${ID}）。`)
    return { action: "refuse", lines, cmds: [] }
  }
  // An ms- token answers 401 on the site it did not come from, and the plugin
  // records which site an account belongs to after its own probe. The preset
  // this direction writes into chats with api-inference.modelscope.cn only, so
  // an international token there would 401 on every request while this tool
  // said ✓. Measured before the check: `--to-preset --force` wrote it and
  // answered rc=0.
  // A sign-in with NO recorded site passes, and that is deliberate, not the
  // hole it looks like: the plugin records the international site only
  // (index.mjs's rememberAccountFields keeps INTL alone — a probe tries the
  // domestic one first, so recording it saves nothing), so "no site" is this
  // host's own spelling for "domestic, or never probed". Refusing it would
  // refuse every domestic account, this tool's mainline user. Never-probed
  // takes the same first-probe assumption the plugin itself takes (domestic
  // first); an international account picks up its `site` the first time
  // magpie polls usage, and this check fires from then on.
  // (the same key answers first: there is nothing to write, and a refusal
  // that says "写进去聊天会 401" about a write that cannot happen read as a
  // contradiction beside --status's "无需操作" on the same files)
  if (preset.key === main.token) {
    lines.push(`✓ 内置预设已用同一把令牌（${mask(main.token)}），无需操作。`)
    return { action: "noop", lines, cmds: [] }
  }
  if (main.site && main.site !== CN_SITE) {
    // the plugin writes exactly one non-CN site (its own probe's second try);
    // anything else here is a hand edit, and 国际站 would be a wrong name for
    // it (a domestic spelling with a trailing slash included). The advice
    // follows the same split: pointing a hand-edited value at an .ai provider
    // sends the user after the wrong remedy for a token that probably is a
    // domestic one
    if (main.site === INTL_SITE) {
      lines.push(`✗ 插件主账号是国际站（${arg(main.site)}）的令牌，内置预设只对国内站有效，写进去聊天会 401。`)
      lines.push(`  国际站账号请在 magpie 里单独加一个 provider（chat 指向 api-inference.modelscope.ai）。`)
    } else {
      lines.push(`✗ 插件主账号的站点记录不是国内站（${arg(main.site)}），内置预设只对国内站有效，写进去聊天会 401。`)
      lines.push(`  先检查 plugin-auth.json 里 ${ID} 的 site 记录（可以删掉它，插件下次探测会重新判断站点），再重跑。`)
    }
    return { action: "refuse", lines, cmds: [] }
  }
  lines.push(`  插件主账号：${ID}（${mask(main.token)}）`)
  // an empty key is a preset with nothing to lose: this is the write that
  // fills it, and the wording should not claim a key is being replaced
  lines.push(
    preset.key
      ? `  内置预设：${arg(preset.id)}，现有 key（${mask(preset.key)}）会被整条替换。`
      : `  内置预设：${arg(preset.id)}，现在没有 key，会被填上。`,
  )
  // The first argument of provider key is the id: an id starting with "-"
  // would be taken as a flag by magpie's CLI (`provider key --help <token>`
  // only prints help and writes no key).
  if (typeof preset.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(preset.id)) {
    lines.push(`✗ 这个 provider id 不是 magpie 接受的形状（${arg(preset.id)}），不能用 provider key 写入。`)
    return { action: "refuse", lines, cmds: [] }
  }
  // --force is the permission to *replace* a key chat may be using. A preset
  // with no key has nothing to replace: filling it is the whole point, and
  // asking for --force there was a refusal install.md never promised.
  if (!force && preset.key) {
    lines.push(`✗ 内置这把 key 是聊天请求正在用的，替换会让那边跟着换。确认的话加 --force 重跑。`)
    return { action: "refuse", lines, cmds: [] }
  }
  lines.push(`→ 将执行 magpie provider key ${arg(preset.id)}（令牌是该命令的参数，进程列表里短暂可见）。`)
  // Both keys are secrets here, not just the new one: the command replaces
  // the old key, and a host that says what it replaced ("cannot use key
  // ms-… for modelscope") echoes a real credential of the user's. The
  // --to-plugin logout step has kept the outgoing token for the same reason.
  return { action: "run", lines, cmds: [{ argv: ["provider", "key", preset.id, main.token], secret: main.token, also: preset.key }] }
}

// ---- execution

// stalePlan compares the write's premise against the store as it is right
// before the spawns. A plan is a snapshot of reads taken seconds earlier and
// the writes follow it blindly: `plugin logout` signs out every account the
// provider has, not just the one the plan names — an account signed in between
// the snapshot and the logout is signed out silently, and the read-back (which
// only counts what it sees afterwards) cannot tell it ever existed. `provider
// key` writes the snapshot token — a re-login inside the window leaves a dead
// token in the preset, and the read-back then finds exactly what it wrote and
// answers ✓. `plugin login` sends the preset's key as providers.json stood at
// plan time — a key edited since would be replaced by the one read earlier.
// `auth` is the fresh plugin-auth.json read (an object, undefined when the
// file is gone, null when unreadable); `providers` is the fresh providers.json
// providers array, read for both directions — the login step sends the
// preset's key, and `provider key` replaces the preset's row; `presetId` is
// the preset the plan picked. The answer is a refusal line, or null when the
// plan still holds.
export function stalePlan(to, plan, auth, providers, presetId) {
  const cmd = plan.cmds[0]
  // an array (or any other non-object) where the store should be is a store
  // this tool cannot read: pluginAccounts would map it to zero accounts and
  // the login direction would run against a file the plugin itself cannot
  // read either
  const accounts = auth && typeof auth === "object" && !Array.isArray(auth) ? pluginAccounts(auth) : null
  if (to === "plugin") {
    if (plan.cmds.length > 1) {
      // --force: exactly the one account the logout was planned against
      if (accounts === null) {
        return `计划之后插件登录变了（登录态读不出来了），而这一步会 logout 登出该 provider 的全部账号——没有执行。请重跑同一条命令，按现在的状态重新计划。`
      }
      if (accounts.length !== 1) {
        return `计划之后插件登录变了（现在有 ${accounts.length} 个账号），而这一步会 logout 登出该 provider 的全部账号——没有执行。请重跑同一条命令，按现在的状态重新计划。`
      }
      if (accounts[0].token !== cmd.also) {
        // the count still matches, so the old "1 account" line would send the
        // user looking at a number that did not change
        return `计划之后插件里的令牌变了（还是 1 个账号，但不是计划时的那把）——没有执行：logout 会登出计划没有确认过的账号。请重跑同一条命令，按现在的状态重新计划。`
      }
    } else if (auth !== undefined) {
      // a single login runs only when no account exists; one signed in since
      // the snapshot would become the second account the direction refuses
      if (accounts === null) return `计划之后 plugin-auth.json 读不出来了——没有执行。先确认 magpie 正常运行，或备份后重试。`
      if (accounts.length > 0) {
        // an entry of the wrong type (or a key that is not a string) is not a
        // sign-in to magpie either — calling it "登录了账号" would describe an
        // account the plugin shows as signed out
        const signed = accounts.filter((a) => a.token)
        const names = accounts.map((a) => arg(a.name)).join("、")
        const what =
          signed.length === accounts.length
            ? `插件里登录了账号（${names}）`
            : signed.length === 0
              ? `插件里有记录（${names}），但 magpie 读不出令牌，不会把它算作登录`
              : `插件里有记录（${names}），其中 ${signed.length} 个 magpie 能读作登录`
        return `计划之后${what}——没有执行：这次 login 是按「没有账号」计划的，而插件里已经不是空的。请重跑同一条命令。`
      }
    }
    // the login step sends the preset's key as read at plan time; providers
    // is the user's file too and may have moved since — the same stale
    // premise as the store above, one document over
    const loginCmd = plan.cmds[plan.cmds.length - 1]
    if (!presetCandidates(providers, presetId).some((p) => p.key === loginCmd.secret)) {
      return `计划之后内置预设变了（providers.json 读不出来，或那把令牌已经不在了）——没有执行：这次 login 发的是计划时读到的令牌，现在对不上。请重跑同一条命令。`
    }
    return null
  }
  // to === "preset": the source token the plan carries must still be signed in
  if (accounts !== null) {
    const live = accounts.find((a) => a.token === cmd.secret)
    if (live) {
      // the same account re-probed as international is not the account this
      // plan was made for: the preset's address is the CN site, and an INTL
      // token written there will not work; an empty site is not evidence of
      // either way, so it passes
      if (live.site && live.site !== CN_SITE) {
        // same split as the plan-time check: only the one site the plugin
        // itself records is called 国际站; anything else (a hand-edited
        // spelling, a trailing slash) is named for what it says
        const where = live.site === INTL_SITE ? "变成了国际站" : "的站点不是国内站"
        return `计划之后插件里的账号${where}（${arg(live.site)}）——内置预设写的是国内站地址，这把令牌写进去不会工作，没有执行。请重跑同一条命令。`
      }
      // `provider key` replaces the preset's row by id, and the plan line
      // named the key it was about to replace. A providers.json that moved
      // since — read away, the row deleted, its key edited, or the id now
      // answered by two rows — is not the premise the user consented to, the
      // same stale check the login direction gets on providers.json
      if (providers === undefined || providers === null || !Array.isArray(providers)) {
        // {} or {"providers": null} reads fine and has no list: the message
        // says the file moved, not that it could not be read
        return `计划之后 providers.json 变了（读不出来，或里面已经没有 provider 列表）——没有执行：这次写是按计划时读到的那一行做的。请重跑同一条命令，按现在的状态重新计划。`
      }
      // keyed=false: a preset with no key is a destination --to-preset fills,
      // and the plan read that empty row — asking for a keyed row here would
      // call every keyless fill "那一项不见了"
      const cands = presetCandidates(providers, presetId, false)
      if (cands.length !== 1) {
        const what = cands.length === 0 ? "那一项不见了" : `现在有 ${cands.length} 个候选`
        return `计划之后内置预设那边变了（${what}）——没有执行：这一步会整条替换计划时读到的那一行。请重跑同一条命令，按现在的状态重新计划。`
      }
      // the command's `also` is the key the plan read in that row (what the
      // write replaces); `secret` is the new key it writes, which is not in
      // the file yet. An empty `also` is the keyless row --to-preset fills,
      // and mask("") would print "（不可用）" as if the plan's own read failed.
      // A value of another type in that slot (keyRaw) is not the empty slot
      // the plan read: the consent was to fill a hole, not to overwrite a
      // value this tool cannot read — the same rule planToPreset refuses at
      // plan time. A row with no key at all carries keyRaw: undefined and is
      // still the slot the plan fills.
      if (cands[0].keyRaw !== undefined || cands[0].key !== cmd.also) {
        const was = cmd.also ? ` ${mask(cmd.also)}` : "空的（那一行还没有 key）"
        const now = cands[0].keyRaw !== undefined ? "现在那格不是字符串（读不出来）——" : ""
        return `计划之后内置预设那一项的 key 变了（计划时是${was}）——${now}没有执行：这一步替换的是计划时读到的 key，现在对不上。请重跑同一条命令，按现在的状态重新计划。`
      }
      return null
    }
  }
  return `计划之后插件里的令牌变了（${accounts === null ? "登录态读不出来" : "那把令牌已经不在了"}）——内置预设不会被写成一把已经不在的令牌，没有执行。请重跑同一条命令。`
}

// A multi-step sequence (--force's logout→login) failing midway: the logout
// has already happened, so the user is signed out at this moment. Both a
// timeout (r.error) and a nonzero exit code (r.status) must say this.
const RECOVER = `注意：前面的步骤已经执行，现有登录可能已被登出（以回读为准）。重新运行同一条命令即可，它会按现状重新检查。`

// whether a logout step has really been started: the signal note must not
// tell a one-step --to-plugin run (a login only) that its account was signed
// out, and the recovery advice differs with it
let logoutRan = false

// signalled is the exit code a SIGINT/SIGTERM handler chose, 0 while no signal
// arrived. spawnSync blocks the event loop, so a signal that lands inside a
// child is only RUN after that child returns — and the run then stands at the
// top of the next step with a plan that is already wrong. The plan reads this
// before it spawns anything: an interrupted --force must not log the account
// back in on the way out, and must not answer with its own verdict afterwards.
let signalled = 0

function hidden(argv, secret, log) {
  // show() and not the raw argument: an id read out of providers.json can be
  // token-shaped (a token pasted into the wrong field), and this line is the
  // one place a command's arguments are printed whole. The plan line above
  // already goes through show(); the echo must not be the leak.
  const shown = argv.map((a) => (secret && a === secret ? mask(secret) : arg(a)))
  log(`$ magpie ${shown.join(" ")}`)
}

// maskEchoes masks a piece of a secret wherever the text carries one. A split
// on the exact string catches a byte-for-byte echo; a child (or the vendor
// behind it) that printed only the front of a token, or framed it, is no
// longer equal to the secret and split() walked past it. A piece is a run of
// the text that is a contiguous substring of the secret, at least MIN_ECHO
// characters long — below that a coincidence is likelier than an echo. It is
// the same rule index.mjs's cardText carries, and the same reason.
// the same floor as index.mjs's card mask: a piece of the secret this long is
// an echo, and the scan starts one character past a shorter run
const MIN_ECHO = 10
// An echo is compared folded: NFKC (full-width look-alikes are the same
// credential) and lower case (upper-casing a log does not make it another
// key), letters and digits only. Comparing byte for byte let either change
// print the whole secret.
const fold = (s) => (typeof s === "string" ? s.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "") : "")
// The card's reader writes the echoed key's escapes back to the character
// they spell; this door had the matching fold but not the decoding, and a
// child that printed the key as entities, \u / \x escapes or percent
// encodings printed it whole here (the install guide promises the token is
// masked in everything this tool prints, failures included). The rules are
// index.mjs's escapeAt, kept word for word: padded code points, one nesting
// layer, and the span of every escape so the mask replaces it whole.
const HEX = (c) => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1)
const DEC = (c) => (c >= 48 && c <= 57 ? c - 48 : -1)
// PCT_KEY is the set of characters a percent-encoded key byte may decode to:
// the visible token alphabet the masker already treats as key material.
const PCT_KEY = (v) => v > 0x20 && v < 0x7f && /[A-Za-z0-9+/=%_.~-]/.test(String.fromCharCode(v))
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
function maskEchoes(s, secret) {
  if (typeof secret !== "string") return s
  // The secret's own alphanumeric run is what the scan compares against.
  // Collecting "the characters the secret is made of" instead let a character
  // the secret genuinely holds be used as a cutter: a hyphen every 11
  // characters (every ms- key carries hyphens) split the echo into runs each
  // under MIN_ECHO. Punctuation is a separator whether the secret holds it or
  // not; only its letters and digits say "this is the secret". Anything else —
  // a control character, a space, a comma, a piece of punctuation a child
  // wrapped the echo in — is stepped over and the pieces on either side joined
  // for the comparison. It is the same rule index.mjs's cardText carries (a
  // whitelist of separators cannot cover an open set), and here it is what
  // keeps a secret broken across a line, or printed under a prefix, whole.
  //
  // The matching runs over those characters alone, in one pass, and the spans
  // are put back afterwards. Stepping over a character as the scan went — and
  // restarting one position later when the run came up short — cost a run of
  // them its own length at every position it held: a child's output of 20 000
  // control characters took 79 seconds.
  const flat = fold(secret)
  if (flat.length < MIN_ECHO) return s
  const vis = []
  const at = []
  const end = []
  for (let i = 0; i < s.length; ) {
    const esc = escapeAt(s, i)
    if (esc) {
      // the escape's characters are the character it writes, over the span it
      // is written in, so the mask that replaces the run covers the escape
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
      // characters the secret does not hold here, between two pieces of it: a
      // child that prints "01234567x 89abcdefx …" writes pieces under MIN_ECHO
      // with one letter between them, and the pieces together are the key. Up
      // to as many as the run has already matched are stepped over — an echo
      // is mostly the secret — and the run resumes at the first that continues
      // it. Only inside a run: skipping a leading character before anything
      // matched swallows the word in front of the key. The same rule, and the
      // same reason, as index.mjs's card mask.
      if (piece.length === 0) break
      // one character is stepped over however little has matched; more than
      // one only when the run is already long enough to be an echo on its own
      // (MIN_ECHO, the same floor the mask applies). Without that second half,
      // "said: aaaa1111-b" matched the last s of "said" and then skipped "id"
      // to join the piece, and a 9-character slice that the floor is meant to
      // leave alone was masked as if it were longer. Here the source text
      // after the cut is "01234 56789…", and "234 56789" are not a piece to
      // bridge.
      if (piece.length < MIN_ECHO) break
      const stop = Math.min(vis.length, v + 1 + (piece.length - fillers))
      let hit = -1
      for (let j = v + 1; j < stop; j += 1) if (flat.includes(piece + vis[j])) { hit = j; break }
      if (hit < 0) break
      fillers += hit - v
      v = hit
    }
    // the floor counts the secret's own characters, not the punctuation the
    // echo wrote them in — the same rule, and the same reason, as index.mjs's
    // card mask
    if (piece.length >= MIN_ECHO) {
      // a run of the secret's characters inside another token is not that
      // key's echo: two keys sharing a tail made the shorter one's mask stand
      // in for the longer one's, and the longer key's prefix printed beside
      // it (measured, "ms-a…5555-ms-b…5555" and a ten-character leak). An
      // echo is written whole between the text's own separators, so a run
      // glued to key material on its left is read on, one character at a
      // time.
      const prevCh = at[k] > 0 ? s[at[k] - 1] : ""
      // a run glued to key material on its left is a slice of a longer token,
      // not an echo of this key: two keys sharing a tail made the shorter
      // one's mask stand in for the longer one's. An echo starts where the
      // text's own separator does; its right edge may carry the key's own
      // punctuation ("ms-aaaa1111-" is the secret's beginning).
      // "=" and ":" are frames, not body: "token=<piece>" is the most common
      // echo a child writes, and reading the frame's mark as another token's
      // padding printed the piece whole (measured 2026-12-07)
      if (/[A-Za-z0-9+/_.-]/.test(prevCh)) {
        out += s.slice(from, end[k])
        from = end[k]
        k += 1
        continue
      }
      // what sat between the last character written and the run's first one is
      // written out first, so masking does not swallow the words around it
      out += s.slice(from, at[k])
      out += mask(secret)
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

// scrub hides a token in text that came from a child process. Both paths use
// it: the answer printed on success, and the failure printed in the error —
// the failing path is the one most likely to carry the command back verbatim
// ("no key ms-… for provider"), and hiding it only on success was the gap.
//
// It ends in arg(), which is the same door the command line goes through:
// a split only hides the secrets this run knows about, and magpie's output
// can carry a token this tool never held (another provider's key in the
// message, a token the user pasted into the wrong field). show() alone was
// not enough — it masks only the ms- shape, so a child echoing a custom
// vendor's key (a ghp_… GitHub token, an AWS secret) printed it whole. arg()
// masks the shape and strips control characters, so a forged line or an
// escape sequence in the child's output cannot reach the terminal either.
// scrub() alone, with only the known secrets, was the leak the failing path
// had.
export function scrub(out, ...secrets) {
  // the known secrets first: maskEchoes finds a piece of one whatever cut it
  // into and prints it as that key's own mask ("ms-a…5555"), which says more
  // than the shape pass can. Run the other way round, a key echo cut by
  // spaces was already masked as an anonymous run ("aaaa…5555") and the
  // better reading never saw it.
  // (the pair/wide-blank readings are argRun's own, after its whole-run
  // readers: masking here first stopped the joins at the mask and printed the
  // rest of a key the joins would have taken whole)
  // the invisible step is arg()'s own head, but the shape passes below run
  // first and read the raw text: a key with a paste mark before its padding
  // was half-masked here, and arg() then saw a mask instead of the key
  // (measured 2026-12-05, "AbCd…678+/IjKl9012==")
  const labeled = maskLabelValue(maskCredLabels(maskUrlCreds(maskTagJoin(compatGrid(String(out ?? "")).replace(GLUE, "")))))
  const { text: protectedText, names: credNames } = protectCredFields(labeled)
  // the early cut pass keeps the old yield guard: a span whose blank-carried
  // word joins it into a key is the whole-run readers' below, and masking it
  // here preempted them — the value's other piece printed beside the mask
  // ("wJalrXUtnFEMI/P,/oVd7…BF==" — a regression the round-6 fuzz found,
  // measured 2026-12-08). A span no blank word follows is still masked here,
  // as it always was
  let s = wideCutCli(cutWords(cutMid(maskStructured(maskLongB64(maskDotCut(maskPathCut(maskQuotedRun(protectedText), "yield")))))))
  for (const secret of secrets) {
    if (secret) s = maskEchoes(s.split(secret).join(mask(secret)), secret)
  }
  // arg() over the whole text first: its run reading covers a key cut by a
  // line break or by spaces across the child's lines (a wrapped page, a
  // pretty-printed error), which a line at a time cannot see. Then per line,
  // as before: the control-character pass turns "\n" into a space, and both
  // callers split on the line breaks to echo (or quote) the child's answer.
  // a key the child wrapped is one key across the line break: the join is
  // read over the whole text here, before the lines are split. Measured: a UUID
  // cut at a line break went out whole, because each line held a piece under
  // every floor.
  // the folded and framed readings run before splitKey and before maskCut:
  // each reads a key whole up to its own end, and a partial mask written first
  // puts an ellipsis where they would have crossed. Measured, maskCut first:
  // "x=5f3a 9c1e … 5a91" came out "x=5f3a 9c1e…5a91" (eight body characters
  // beside the key's own mask); splitKey first: the same, its walk started at
  // the second cell.
  // (maskCut runs after the join readings only: it masks a key up to the
  // cells it can read, and a mask it writes first is opaque to the joined
  // whole. It runs before arg, which reads the cells again)
  // spacedKey runs first here as it does in arg(): its walk starts at the
  // front, and the framed join masks a run from the middle on, so the "…" it
  // writes first stopped spacedKey where the key went on — measured, "x=m s -
  // LmNo24 68Pq … Hi3597" went out "x=m s - LmNo24 68Pq Rs13…3597", the key's
  // opening eight characters beside its own mask.
  // a grid of cells runs before the joins: spacedKey stops at the first word
  // of the grid and masks a piece ("x=ms-aaaa1111bbbb    qrst …" left 24
  // characters beside the mask), and a mask written first is opaque here
  // dense cells are joined before the cell readings write a mask: a mask is
  // opaque to the join, and a per-character cut printed its front beside it
  s = denseJoin(s)
  {
    const hits = []
    for (let k = 0; ; ) {
      const g = cellGrid(s, k)
      if (!g) break
      hits.push(g)
      k = g.bodyEnd
    }
    const sp0 = spacedKey(s)
    const kept = []
    for (const g of hits) {
      if (!sp0) { kept.push(g); continue }
      const from = sp0.pre.length
      const to = from + sp0.body.length
      if (g.bodyEnd <= to) continue
      if (g.preEnd >= from && g.preEnd - to <= 32 && /^[^A-Za-z0-9]*$/.test(s.slice(to, g.preEnd))) {
        kept.push({ preEnd: g.preEnd, bodyAt: from, body: s.slice(from, g.bodyEnd).replace(/[^A-Za-z0-9+/=_.-]/g, ""), bodyEnd: g.bodyEnd })
        continue
      }
      kept.push(g)
    }
    if (kept.length > 0) {
      let out = ""
      let at = 0
      for (const g of kept) {
        out += s.slice(at, g.bodyAt) + mask(g.body)
        at = g.bodyEnd
      }
      s = out + s.slice(at)
    }
  }
  const sp = spacedKey(s)
  if (sp) {
    const ext = extendCut(sp.body, sp.post)
    const chain = keyChainSpan(sp.pre, ext.body, ext.rest) || keyChainSpan(sp.pre, sp.body, sp.post)
    const body = chain ? chain.body : ext.body
    const rest = chain ? chain.rest : ext.rest
    const core = body.replace(/[._-]+$/, "")
    // a chain already asked the card's question of the whole joined body
    // (flattened); asking msKey of the still-cut spelling again would throw
    // the answer away whenever the first cell is short (msBody sees only
    // "ms-abcdef123" behind the blank)
    const keyBody = chain ? body : msKey(body, false) ? body : core !== body && msKey(core, false) ? core : ""
    if (keyBody) s = sp.pre + mask(keyJoin(keyBody)) + (body.slice(keyBody.length) + rest)
  }
  if (s.length <= 32 * 1024) {
    // (an ellipsis folds to three dots and would read as key material — a mask
    // this tool wrote is opaque here, as it is inside arg)
    if (!s.includes("…")) {
      const folded = foldedSpans(s)
      if (folded) s = folded
    }
    s = joinFramed(s)
  }
  const split = splitKey(s)
  // (the split's body is a key whether or not it carries the ms- front: a UUID
  // or a digest cut by a space was left to maskCut here, and a piece of it
  // with a frame's mark or a full stop went out as written while arg, whose
  // split is not gated, masked it)
  if (split && (msKey(split.body, false) || isKey(split.body, false))) {
    // when the text before the split already carries the key's own front
    // ("ghp  _zffCs … xyj  gJNkKGn5h  nq08E2" is one key cut by spaces),
    // maskCut reads the whole run from that front; masking the split's body
    // alone first broke the run at the mask ("ghp_…Kxyj  gJNk…8E2z" kept
    // eight characters across the seam). Its reading is taken when it leaves
    // none of the body's own material in the clear; the split stays for a
    // frontless key, which maskCut reads only sometimes.
    const cut = s.length <= 32 * 1024 ? maskCut(s) : s
    const bare = (v) => v.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "")
    const b = bare(split.body)
    const c = bare(cut)
    let leaked = false
    for (let i = 0; i + 8 <= b.length; i += 1) if (c.includes(b.slice(i, i + 8))) { leaked = true; break }
    if (cut !== s && !leaked && cut.endsWith(s.slice(split.pre.length + split.body.length))) s = cut
    else {
      // the frame's own name stays outside the mask, under the same bound as
      // the argument's reading: a short capitalised name with a value of its own
      // behind the mark, never a cut's first group
      const named = /^([A-Z]{2,8}\s*[:：=＝])([\s\S]*)$/.exec(split.body)
      const rest = named ? named[2].replace(/\s+/g, "") : ""
      if (named && rest.length >= 12 && !rest.includes("…")) s = split.pre + named[1] + mask(rest) + split.post
      else s = split.pre + mask(split.body.replace(/\s+/g, "")) + split.post
    }
  }

  // a uniform grid is masked before maskCut: maskCut's tiny-run reading takes
  // a share of the middle cells and its mask is opaque to arg, which would
  // otherwise read the same grid whole (measured: a grid of 30+ cells came out
  // with two masks and eight characters between them)
  if (s.length <= 32 * 1024) s = shortGridCli(s)
  // maskCut runs here, on the whole text: it reads a key cut by spaces or
  // middots across a line break, which arg's per-line pass cannot see (a key
  // the child wrapped). The cell reading is left to arg — its mask covers a
  // share of a cut and is opaque to arg's readings, which read the same cut to
  // its end
  if (s.length <= 32 * 1024) s = maskCut(s)
  // a value a frame names is read across a line break too: the lines are split
  // for echoing, and a key cut by the break is one key ("{\"key\":\"123e" and
  // "4567-e89b-…" on the next line). joinFramed runs on the whole text for the
  // same reason the join above does.
  const t = joinFramed(s).replace(/\r\n?/g, "\n")
  const lines = t.split("\n")
  const done = lines.map(arg)
  // ...but joinFramed gives up on a body past 32 KiB, and a long echo (a
  // verbose child, a page of lines) then reads a line at a time: a key the
  // child wrapped across the break is two under-floor pieces, and both print
  // whole ("…wJalrXUtnFEMI\n/K7MDENG…" on a 38 KiB echo). A break with key
  // characters on both sides is read as a pair by the same join; a mask that
  // replaced the break joins the pair exactly as the whole-text read does.
  if (t.length > 32 * 1024) {
    const out = []
    for (let i = 0; i < lines.length; i += 1) {
      const a = lines[i]
      const b = lines[i + 1]
      if (b !== undefined && /[A-Za-z0-9+/=_.-]$/.test(a) && /^[A-Za-z0-9+/=_.-]/.test(b)) {
        const joined = joinFramed(`${a}\n${b}`)
        if (joined !== `${a}\n${b}`) {
          out.push(joined.split("\n").map(arg).join("\n"))
          i += 1
          continue
        }
      }
      out.push(done[i])
    }
    return seamMerge(restoreCredFields(out.join("\n"), credNames))
  }
  return seamMerge(restoreCredFields(done.join("\n"), credNames))
}

// yieldToSignal turns the event loop over for a moment. spawnSync blocks it: a
// SIGTERM that lands inside a child is only delivered, and its handler only
// run, when the loop turns — and the whole --force sequence and the read-back
// after it run synchronously in one turn, so before this the queued TERM never
// ran (the tool went on to the next command and then answered "检查 magpie
// 是否正在正常运行", a wrong name: the logout had run) with exit 1, and the
// promised 143 and recovery note never appeared. A few turns (a short timer,
// not a single setImmediate: the signal is delivered between turns, and one
// immediate can come back before it does) give it the window. The timer is
// unref'd is WRONG here: the awaited continuation is the only thing on the
// loop during the pump, and an unref'd timer let Node exit with the run
// half-finished (measured: the first pump printed nothing after the logout
// and left exit 0). Five milliseconds of ref'd timer cannot hold a process
// that wants to end. The timer alone still has a hole: a timer callback resumes
// its await synchronously inside the timers phase, and when the machine was
// slow enough that the 5 ms were already spent by the time the loop turned,
// poll — where libuv delivers signal callbacks — never ran and the next step
// spawned with the TERM still pending (measured 2026-12-24: the SIGTERM pair
// test went red with the login in the fake's call log). The immediate after
// the timer comes in the check phase, after poll, and closes it.
export const yieldToSignal = () => new Promise((r) => setTimeout(() => setImmediate(r), 5))

async function run(cmds, bin, { dryRun, log, spawn = spawnSync, timeout = 120_000, between = null, stamp = null, binStamp = null }) {
  for (let i = 0; i < cmds.length; i++) {
    // a signal that landed during an earlier step ends the plan here: the
    // handler has already said its piece, and the step about to run is the one
    // the user just asked not to run
    if (signalled) throw Object.assign(new Error("被信号打断，后面的命令没有执行。"), { interrupted: true })
    const { argv, stdin, secret } = cmds[i]
    // every question the next command could invalidate is asked HERE, at the
    // top of the step, and before the command is printed: the plan line reads
    // as a promise that this command runs, so a guard that stops it must speak
    // first. A --force sequence spends seconds inside its logout, and a
    // repointed launcher or a signed-in account can appear in exactly that
    // window; the checks below the last spawn only ever saw the moment before
    // the whole run.
    if (!dryRun) {
      if (stamp && binStamp && !sameStamp(binStamp, stamp(bin))) {
        const e = new Error("magpie 程序在步骤之间发生了变化（可能被替换或链接被改指），已停止，没有执行接下来的命令。")
        e.recover = RECOVER
        throw e
      }
      if (between && i > 0) {
        const stop = between(i - 1)
        if (stop) {
          const e = new Error(stop)
          e.recover = RECOVER
          throw e
        }
      }
    }
    // `also` is a secret this step handles without it being an argument: the
    // preset key a `provider key` replaces, the token a `logout` signs out.
    const secrets = [...new Set(cmds.slice(0, i + 1).flatMap((c) => [c.secret, c.also]).filter(Boolean))]
    hidden(argv, secret, log)
    if (dryRun) continue
    // maxBuffer: magpie's own output is a few lines, but a verbose host must
    // not turn into an ENOBUFS that reads as "the binary would not run" —
    // the write may already have landed by then.
    if (argv[0] === "plugin" && argv[1] === "logout") logoutRan = true
    const r = spawn(bin, argv, { input: stdin, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 })
    // the signal pump goes BEFORE the result is examined, not at the bottom
    // of the step: a command that throws (Ctrl-C reaching the child, a failed
    // login) would skip the pump, and the run would answer with the failure's
    // own message instead of the interruption it really was
    await yieldToSignal()
    // a child that wrote to stdout without a final newline glued its last
    // line to the first line of stderr ("doneerror: …"): put the line break
    // back between the two streams
    const glue = r.stdout && r.stderr && !String(r.stdout).endsWith("\n") ? "\n" : ""
    const out = `${r.stdout ?? ""}${glue}${r.stderr ?? ""}`.trim()
    // a child that closes its stdin closes the write of the token with it,
    // and the runtime reports the broken pipe as an error although the child
    // ran to its own end — the status below is the real answer, and the
    // read-back after the run is what says whether the write landed. Only a
    // pipe with no exit behind it is "the binary would not run" (found by
    // the round-3 review, measured 2026-12-08; the same race reddened one CI
    // launcher fixture on a clock run)
    // a signal death is an exit too: the child closed stdin by dying, the
    // write failed EPIPE, and status is null with signal set -- read as "the
    // binary would not run", it told the user the wrong thing about a login
    // that had in fact run (and been killed).
    const pipeBroken = r.error && r.error.code === "EPIPE" && (typeof r.status === "number" || Boolean(r.signal))
    if (r.error && !pipeBroken) {
      const code = r.error.code ?? ""
      // A .cmd/.bat/.ps1 is a shell wrapper, not something spawnSync can hand
      // a stdin to (Windows answers EINVAL). Saying "use --magpie" to someone
      // who just used --magpie is no help: point at the .exe instead.
      const wrapper = /\.(cmd|bat|ps1)$/i.test(bin)
      const hint =
        code === "ENOBUFS"
          ? "（magpie 的输出过大，没能读完；它可能已经执行完，用 --status 看一眼）"
          : code === "ETIMEDOUT"
            ? `（magpie 超过 ${Math.round(timeout / 1000)} 秒没有结束，可能已经执行完，用 --status 看一眼；它若不响应终止信号，本命令会一直等）`
            : wrapper
              ? "（这是包装脚本，请指向同目录的 magpie.exe）"
              : code === "ENOENT"
                ? "（这个路径上没有 magpie，用 --magpie 指向它安装在哪里）"
                : "（用 --magpie 指定完整路径）"
      // the runtime's own code is the diagnostic word ("ENOBUFS", "EACCES");
      // in its message the same word sits behind the path, and the doors read
      // path and code as one slash-separated value — "spaw…BUFS" told the
      // user nothing. The code is printed on its own first, and the message
      // follows through the same door as a child's output (it is what masks a
      // token-shaped path and any control character in it)
      const detail = scrub(String(r.error.message ?? ""), ...secrets)
      const e = new Error(`跑不动 ${arg(bin)}：${code ? `${String(code)} ${detail}` : detail}${hint}`)
      if (i > 0) e.recover = RECOVER
      throw e
    }
    if (r.status !== 0) {
      // a child killed by a signal has status null; "exit code null" tells nobody anything
      const why = r.status === null && r.signal ? `被信号 ${r.signal} 终止` : `退出码 ${r.status}`
      const said = scrub(out, secret, ...secrets).split("\n").filter(Boolean).slice(-3).join("\n")
      const e = new Error(`magpie 命令失败（${why}）${said ? `：\n${said}` : ""}`)
      // A multi-step sequence (--force's logout→login) failing midway: the
      // logout has already happened, so the user is signed out at this moment.
      // Say so, and tell them a rerun simply continues — with no account left
      // in the plugin, the rerun takes the fresh-login path and needs no --force.
      if (i > 0) e.recover = RECOVER
      throw e
    }
    // magpie itself already displays the token masked; should that ever change,
    // this filters it again as a backstop
    for (const line of scrub(out, secret, ...secrets).split("\n")) if (line.trim()) log(`  ${line}`)
  }
  // and once after the last command: the read-back that follows is the same
  // turn as the final spawn, and a TERM that landed in it should reach the
  // shell as the interruption it was rather than as a "检查 magpie 是否正在
  // 正常运行" from a read-back that could not see the write yet
  await yieldToSignal()
}

// unreadableAfter is the read-back's own failure: the file is there and does
// not parse, which is not the same as a write that did not land. Saying
// "check magpie is running" here sends the user after the wrong thing. The
// direction matters too: the preset side is checked on the providers page,
// the plugin side on the plugins page.
function unreadableAfter(name, dir, want, log, where = "插件列表") {
  log(`? 写入已执行，但回读时 ${showPath(dir, name)} 读不出来，无法确认（${mask(want)}）。`)
  log(`  先确认 magpie 正常，再看一眼${where}里那把 key 在不在。`)
  return 1
}

// runnable is whether spawnSync would start something at bin. Windows runs a
// path with no extension as that path plus .com or .exe (libuv's search, as
// CreateProcess does), which existsSync does not try.
const runnable = (bin, os, exists) =>
  exists(bin) || (os === "win32" && !/\.[^\\/.]+$/.test(bin) && [".com", ".exe"].some((x) => exists(bin + x)))

// wrapperTarget follows a launcher script to the binary it finally runs.
// appdir.Resolve judges the executable as the process really is — what
// os.Executable() answers after an exec chain is the final binary, not the
// shim — so the folder magpie keeps its config in is the exec target's, and a
// shim with a data/ folder beside it must not win the --dir guard: the guard
// passed while the write landed in the wrapped binary's own config, and the
// read-back then blamed "magpie 是否在正常运行". "" means "not a launcher, or
// a launcher whose target we cannot name"; a caller that needs to tell the two
// apart asks isWrapper as well. A chain is followed hop by hop while each
// target is itself a script, bounded and cycle-checked: eight is well past any
// launcher chain a real install builds. The bound is what the result depends
// on — a cycle also ends on it, so removing the cycle check changes nothing a
// caller can see (pinned by the chain test; the check is here to keep a
// longer bound from walking one file forever). Two shapes are deliberately
// left unresolved rather than guessed: a target preceded by a flag
// (`exec -a name /path`), and a target that is not a literal path
// (`exec "$(command -v magpie)"`). A line that only looks like an exec — a
// usage string, a heredoc body, a one-line branch — is not followed as one
// either: a heredoc's body is skipped as text and only counts when it is the
// sole place an exec appears, a line the line-start form does not read marks
// the file unsettled, and the caller refuses it with the --magpie pointer
// rather than follow a target the text never named.
const wrapperTarget = (bin) => {
  let path = bin
  const seen = new Set()
  for (let hop = 0; hop < 8; hop++) {
    if (seen.has(path)) return ""
    seen.add(path)
    // a pipe or a device is no launcher: the open comes first and asks the
    // descriptor what it is (the same guard readConfigText uses), so a file
    // swapped for a named pipe between a stat and the open cannot wait for a
    // writer that may never come — O_NONBLOCK answers at once and the fstat
    // refuses it
    let fd
    try {
      fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
      if (!fstatSync(fd).isFile()) return ""
      const head = Buffer.alloc(4096)
      const n = readSync(fd, head, 0, head.length, 0)
      // a file past the head was cut off mid-text: whatever it says after
      // byte 4096 was never read. It must not be taken for the bottom of the
      // chain — the "no exec line at all" answer is only the file's when the
      // whole file was seen, and a launcher's exec line past the window
      // would otherwise make the shim pass for the binary the chain runs
      let cut = false
      if (n === head.length) {
        try {
          cut = fstatSync(fd).size > n
        } catch {
          cut = true
        }
      }
      const text = head.subarray(0, n).toString("utf8")
      if (!text.startsWith("#!")) return hop === 0 ? "" : path
      // an `exec` line a launcher writes: "exec /path/magpie \"$@\"", with an
      // optional env assignment in front and an optional quote round the path.
      // The first one whose target exists is taken; a target that is not a
      // plain path ("$(command -v magpie)") never exists as one and is passed
      // over, which is what leaves a dynamic launcher unresolved.
      // A shebang that names another program (#!/usr/bin/env node, #!/usr/bin/python3)
      // is not a shell launcher: the file is what runs, and its body is that
      // program's source — a source with a shift ("1 << 16") is not a
      // here-document, and reading it as one refused a launcher whose target is
      // a node entry point.
      if (!/^#![^\n]*\b(?:sh|bash|zsh|dash|ksh|ash)\b/.test(text)) return hop === 0 ? "" : path
      // A here-document is text, not the script: its body is skipped and the
      // exec line after it is the target (a script that prints usage before it
      // starts is an ordinary shape). The word "exec" inside a body only matters
      // when the body is the only place one appears — a script whose sole exec
      // is inside a usage block starts something the text does not name, and
      // that is unresolved rather than guessed.
      // CRLF is a line break too: a launcher saved on Windows ends every line
      // with \r, and a here-document opened in one never matched its own end
      // word — the exec line after it was swallowed as body text and the run
      // was refused, where the same script in LF is followed.
      const lines = text.split(/\r?\n/)
      const live = []
      let heredocExec = false
      for (let li = 0; li < lines.length; li += 1) {
        live.push(lines[li])
        const open = /<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/.exec(lines[li])
        if (!open) continue
        const word = open[1] ?? open[2] ?? open[3]
        const stripTabs = /^<<-/.test(open[0])
        for (li += 1; li < lines.length; li += 1) {
          const body = stripTabs ? lines[li].replace(/^\t+/, "") : lines[li]
          if (body === word) break
          // the word may sit anywhere in the body ("usage: exec /usr/bin/x")
          if (/\bexec\s+\S/.test(lines[li])) heredocExec = true
        }
      }

      let next = ""
      let sawExec = false
      let unsettled = false
      const targets = new Set()
      for (const line of live) {
        // an exec line a launcher writes: "exec /path/magpie \"$@\"", with an
        // optional env assignment or builtin/command in front ("FOO=1 exec …",
        // "builtin exec …") and an optional quote round the path
        const m = /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*|builtin|command)\s+)*exec\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(line)
        if (!m) {
          // a line the line-start form did not read but that mentions an
          // exec — one inside a one-line branch ("if …; then exec A; else
          // exec B; fi"), after another command ("trap 'exec …' EXIT"), a
          // usage echo: the text names an exec this reader did not settle,
          // and reading the file as the chain's bottom answered the wrong
          // folder for where a write lands. Unresolved beats guessing.
          if (/^\s*#/.test(line)) continue
          if (/\bexec\s+\S/.test(line)) unsettled = true
          continue
        }
        sawExec = true
        const target = m[1] ?? m[2] ?? m[3] ?? ""
        if (!target || target.startsWith("-")) continue
        // a relative target is resolved against the shell's working folder,
        // not the script's: what lies beside the script is a guess, and this
        // program has no business writing a credential into a guess. It also
        // spoils the whole launcher: a script with one absolute exec and one
        // relative is two branches, and the branch that runs is not in the
        // text — dropping the one we could not read and calling the rest
        // settled was the same mistake as following the wrong branch.
        if (!isAbsolute(target)) {
          unsettled = true
          continue
        }
        targets.add(target)
        if (existsSync(target)) next = target
      }
      if (!sawExec && heredocExec) return ""
      if (unsettled) return ""
      // Two different exec lines are two possible targets — an if/else, a
      // fallback chain — and which one runs is not something a text read can
      // settle. Unresolved beats following the wrong branch.
      if (targets.size > 1) return ""
      // no exec line at all: this file is the bottom of the chain, the binary
      // the chain finally runs. One that execs a target which exists nowhere
      // claims to run something we cannot find — that launcher stays
      // unresolved, and a write is refused rather than guessed.
      // the head saw an exec but the file ran past the window: a second
      // branch ("if … exec A; else exec B") may sit after it, and which one
      // runs is not in the text that was read. Any truncated launcher is
      // unresolved, not the branch the head happened to show
      if (cut) return ""
      if (!next) return sawExec ? "" : path
      path = next
    } catch {
      return ""
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {}
      }
    }
  }
  return ""
}

// isWrapper is a path that is really a launcher — a file that begins with "#!".
// Two bytes are enough, and a binary that cannot be read is not a wrapper.
// The file is opened first and asked what it is through the descriptor it is
// read from, the way wrapperTarget does: a stat in front of the open left a
// window where the path was swapped for a named pipe and the open then waited
// for a writer that may never come.
const isWrapper = (bin) => {
  let fd
  try {
    fd = openSync(bin, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
    if (!fstatSync(fd).isFile()) return false
    const head = Buffer.alloc(2)
    return readSync(fd, head, 0, 2, 0) === 2 && head[0] === 0x23 && head[1] === 0x21
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

// wrapperNote is the read-back suffix for a launcher we could not follow: the
// guard asked about the script's own folder, so a write that went to the
// wrapped binary's folder instead shows up exactly here, as a token that is
// missing.
const wrapperNote = (bin, label = "--magpie") =>
  isWrapper(bin) && !wrapperTarget(bin) ? `；${label} 是包装脚本，它最终启动的 magpie 定位不到，写入可能落在别的目录里` : ""
// A wrapper whose target IS statically resolvable can still export a different
// XDG_CONFIG_HOME before it starts magpie. The folder guard cannot see that;
// the read-back is where it shows, and the old note was empty exactly then,
// so the failure blamed "magpie may not be running".
const wrapperReadback = (bin, label = "--magpie") =>
  wrapperNote(bin, label) || (isWrapper(bin) ? `；${label} 是包装脚本：确认它没有在内部改写 XDG_CONFIG_HOME 或切到别的配置目录，写入可能落在那里` : "")

// showPath is a file inside the folder the user typed. The folder goes through
// arg() — a token pasted into --dir must not ride along inside the joined path
// — and the file's own name is ours, printed as is.
const showPath = (dir, name) => `${arg(String(dir ?? "").replace(/[\\/]+$/, ""))}${sep}${name}`

// shaped is a file magpie wrote: an object, or not there at all. One that parses
// to an array, a string or a bare null is state we cannot read — before a
// write, and in the read-back after one.
const shaped = (v) => v === undefined || (v !== null && typeof v === "object" && !Array.isArray(v))

// ---- main

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  home = safeHome(),
  os = platform(),
  exists = existsSync,
  stat = (p) => statSync(p),
  spawn = spawnSync,
  stamp = (p) => stampOf(p, os),
  log = (s) => process.stdout.write(`${s}\n`),
} = {}) {
  const args = parseArgs(argv)
  // every way out of a --status report says so, the early give-ups included:
  // a report that ended in "add a provider" read like a half-run command
  const statusNote = () => {
    if (args.status) log(`(--status：以上是计划，未执行)`)
  }
  if (args.help) {
    log(USAGE)
    return 0
  }
  if (args.version) {
    log(`magpie-plugin-msmoli ${VERSION}`)
    return 0
  }

  // No PATH fallback: `magpie` resolved through PATH can be a file the user
  // never installed — npx puts the project's node_modules/.bin first, so a
  // hostile dependency's `magpie` would receive the token on stdin. The
  // binary must come from a known install location or --magpie.
  //
  // A bare name was the same hole from the other side: spawnSync resolves it
  // through PATH, but exists("magpie") does not, so the write guard below saw
  // "no binary" and skipped itself — and the token went to whatever the PATH
  // answered. A name with a path separator in it is not looked up on PATH by
  // either (spawnSync resolves it against the working folder, as existsSync
  // does), so "./magpie" and "bin/magpie" are paths a user named, and the
  // portable magpie's own folder invites exactly that spelling.
  if (args.magpie && !/[\\/]/.test(args.magpie)) {
    log(`✗ --magpie 不接受裸名（${arg(args.magpie)}）：它会按 PATH 解析，PATH 上第一个 magpie 会拿到令牌。`)
    log(`  给一个路径，绝对或相对都行：/Applications/magpie.app/Contents/MacOS/magpie 或 ./magpie。`)
    return 1
  }
  const bin = args.magpie || findMagpieBin({ env, os, exists, home })
  const binStamp = stamp(bin)
  // what the messages below call the binary: the flag the user typed, or the
  // one discovery found. A guard that blames --magpie when it was never given
  // tells the user to remove a flag they never wrote.
  const binLabel = args.magpie ? "--magpie" : "自动找到的 magpie"
  // a folder is not a program, and the same malformed value must be refused
  // whichever mode asked: left below the report-mode returns, a folder fed
  // config-directory inference in every report — --status, a bare run, and
  // the noop/refuse plans that return above the write path without running —
  // while the write path refused it, and the write guards would otherwise
  // infer a config folder from the folder's parent and describe a write that
  // can never happen, hiding the real mistake
  // exists() and the injected stat() are two looks at a path something else
  // may be changing under us (a package upgrade swapping the symlink): the
  // second look can fail where the first succeeded, and the raw ENOENT then
  // reached the last-line catch. A vanished binary is "not a directory" here
  // — the spawn later names the real problem. (findConfigDir takes its own
  // `stat`, defaulting to statSync; the seam injected here is not its.)
  let binIsDir = false
  try {
    binIsDir = Boolean(bin) && exists(bin) && stat(bin).isDirectory()
  } catch {
    binIsDir = false
  }
  if (binIsDir) {
    // the folder may be the one findMagpieBin picked, not a --magpie the user
    // gave: the discovery candidates are existence-checked only, so naming
    // --magpie at them would blame a flag that was never typed
    log(args.magpie ? `✗ --magpie 指向的是目录（${arg(bin)}），不是 magpie 程序。` : `✗ 自动找到的 magpie 路径是目录（${arg(bin)}），不是 magpie 程序。`)
    log(`  请指到那个可执行文件（macOS 在 magpie.app/Contents/MacOS/magpie，便携版在程序旁的 magpie.exe / magpie）。`)
    return 1
  }
  // The folder is the one the binary that actually runs keeps its config in:
  // for a launcher script that is the exec target, not the script's own folder.
  const dir = args.dir || findConfigDir({ env, home, os, exists, binPath: wrapperTarget(bin) || bin })
  if (!dir) {
    log(`✗ 没找到 magpie 的配置目录。`)
    log(
      rooted(env.XDG_CONFIG_HOME, os)
        ? `  已设置 XDG_CONFIG_HOME，只查了 $XDG_CONFIG_HOME/magpie（magpie 此时也不看 ~/.config/magpie）。便携版请用 --dir 指定它的 data 目录。`
        : `  试过 ~/.config/magpie。便携版请用 --dir 指定它的 data 目录。`,
    )
    statusNote()
    return 1
  }
  // a file is not a folder that happens to hold no magpie files: readdirSync
  // answered ENOTDIR and the "里没有 magpie 的配置文件" line sent the user
  // looking for files inside something that is itself a file. A stat that
  // fails under us (a path swapped since the arg was read) stays the old
  // answer — there is nothing to be sure of.
  let notDir = false
  try {
    notDir = !stat(dir).isDirectory()
  } catch (e) {
    // a file with a trailing slash ("plugin-auth.json/") stats ENOTDIR: it is
    // still a file, and a shell completes a directory that way. Any other
    // failure (a path swapped under us) leaves the old answer.
    notDir = e?.code === "ENOTDIR"
  }
  if (notDir) {
    log(`✗ ${arg(dir)} 不是目录——--dir 要给 magpie 的配置目录（一个文件夹）。`)
    statusNote()
    return 1
  }
  if (!looksLikeMagpie(dir, exists, stat)) {
    // existsSync answers false for a folder we may not read into, so "no
    // config files" sent a permission problem to the wrong diagnosis
    let denied = false
    try {
      readdirSync(dir)
    } catch (e) {
      denied = e.code === "EACCES" || e.code === "EPERM"
    }
    if (denied) {
      log(`✗ ${arg(dir)} 存在但读不进去（权限不足），看不到里面有没有 magpie 的配置文件。`)
      statusNote()
      return 1
    }
    log(`✗ ${arg(dir)} 里没有 magpie 的配置文件（providers.json / plugins.json / plugin-auth.json）。`)
    statusNote()
    return 1
  }
  // arg(), not show(): a token pasted into --dir is echoed here
  log(`magpie 配置目录：${arg(dir)}`)

  const providersRaw = readJson(join(dir, "providers.json"), exists)
  // "there but unreadable" is not "not configured": telling the user to add a
  // provider that already exists invites overwriting a file that may be
  // recoverable. Same distinction the auth file below has had since the fix.
  if (providersRaw === null) {
    if (nullLiteral(join(dir, "providers.json"), exists)) {
      log(`✗ ${showPath(dir, "providers.json")} 存在但不是 magpie 写的形状。`)
      log(`  不猜它的内容：先确认 magpie 正常，或备份后重试。`)
      statusNote()
      return 1
    }
    if (oversizedConfig(join(dir, "providers.json"), exists)) {
      log(`✗ ${showPath(dir, "providers.json")} 超过 4 MiB，不像 magpie 写的配置（多半是被别的程序改写，或备份文件放错了位置），没有读取。`)
      log(`  确认文件内容，或从备份恢复后再试。`)
      statusNote()
      return 1
    }
    log(`✗ ${showPath(dir, "providers.json")} 存在但读不出来（可能正在被写或已损坏）。`)
    log(`  不猜它的内容：先确认 magpie 正常，或备份后重试。`)
    statusNote()
    return 1
  }
  const providers = providersRaw?.providers
  const authRaw = readJson(join(dir, "plugin-auth.json"), exists)
  // A file that parses but is not the shape magpie writes (an array, a
  // string, a bare null) is state we cannot read, not "nobody is signed in":
  // a login over it would add a second account over one we could not see.
  // Both exits that say so — the literal null, and everything non-null — say
  // it once: two spellings of one refusal drift apart when copied.
  if (authRaw === null || !shaped(authRaw)) {
    if (authRaw !== null || nullLiteral(join(dir, "plugin-auth.json"), exists)) {
      log(`✗ ${showPath(dir, "plugin-auth.json")} 存在但不是 magpie 写的形状。`)
      log(`  不猜它的内容：先确认 magpie 正常，或备份后重试。`)
      statusNote()
      return 1
    }
    if (authRaw === null && oversizedConfig(join(dir, "plugin-auth.json"), exists)) {
      log(`✗ ${showPath(dir, "plugin-auth.json")} 超过 4 MiB，不像 magpie 写的配置（多半是被别的程序改写，或备份文件放错了位置），没有读取。`)
      log(`  确认文件内容，或从备份恢复后再试。`)
      statusNote()
      return 1
    }
    log(`✗ ${showPath(dir, "plugin-auth.json")} 存在但读不出来（可能正在被写或已损坏）。`)
    log(`  不猜它的内容：先确认 magpie 正常，或备份后重试。`)
    statusNote()
    return 1
  }
  if (providersRaw !== undefined && !shaped(providersRaw)) {
    log(`✗ ${showPath(dir, "providers.json")} 存在但不是 magpie 写的形状。`)
    log(`  不猜它的内容：先确认 magpie 正常，或备份后重试。`)
    statusNote()
    return 1
  }
  // `providers` present but not a list is the same unreadable state one level in
  if (providers !== undefined && providers !== null && !Array.isArray(providers)) {
    log(`✗ ${showPath(dir, "providers.json")} 的 providers 不是列表。`)
    log(`  不猜它的内容：先确认 magpie 正常，或备份后重试。`)
    statusNote()
    return 1
  }
  // a store with content but no sign-in of ours is a shape this tool does
  // not read; logging in on top of it would add a second row magpie's own
  // reader can still see the first one in
  if (pluginAuthDrift(authRaw)) {
    log(`✗ ${showPath(dir, "plugin-auth.json")} 的结构不认识（顶层没有 msmoli 登录条目）。`)
    log(`  不猜它的内容，也不据此登录：先确认 magpie 正常，或备份后重试。`)
    statusNote()
    return 1
  }
  const accounts = pluginAccounts(authRaw)
  // The status line describes what is in the file, not what this run can
  // copy: --to-plugin filters keyless presets out, but a keyless preset that
  // is there is still configured — and --to-preset's job is to fill it. The
  // old line read "未配置" above an advice that named that same preset.
  const shown = presetCandidates(providers, args.from, false)
  // --to-preset writes into the provider, so one that is there but has no key
  // is a destination, not "unconfigured"; --to-plugin needs a key to read.
  const cands = presetCandidates(providers, args.from, args.to !== "preset")
  // When the keyed search skips a preset the unkeyed search still lists, the
  // line above named one provider while the plan below named another. Name
  // the one this run picked on the same line, so an operator reading the
  // status can tell which key is going to be sent. Only a single picked
  // candidate is "the one": with several the run refuses below, and naming
  // them all as the plan would contradict that refusal.
  const differs = cands.length === 1 && (shown.length !== cands.length || shown.some((p, i) => p.id !== cands[i].id || p.key !== cands[i].key))

  const shownPreset = (p) => `${arg(p.id)}（${keyNote(p)}）`
  const status = shown.length === 1 ? shownPreset(shown[0]) : shown.length ? "多个候选" : "未配置"
  // "多个候选" is the later refusal's own line, for rows the keyed search
  // could not separate at all. Here one row was dropped for having no key,
  // and the row picked for this run is named on the status line instead.
  log(`  内置 ModelScope：${differs ? `本次计划用 ${cands.map(shownPreset).join("、")}` : status}`)
  log(`  签到插件 msmoli：${accounts.length ? accounts.map((a) => `${arg(a.name)}（${mask(a.token)}）`).join("、") : "未登录"}`)

  if (cands.length > 1) {
    // --from matches by id, so two providers sharing one id leave it no way
    // to pick: say that rather than telling the user to use --from again.
    const ids = new Set(cands.map((p) => p?.id))
    log(`✗ 内置侧有 ${cands.length} 个候选（${cands.map((p) => arg(p.id)).join("、")}），不确定用哪个。`)
    if (ids.size === 1) {
      log(`  它们用的是同一个 id（${arg(cands[0]?.id)}），--from 也分不开；请在 magpie 里删掉多余的那个 provider。`)
    } else {
      log(`  用 --from <id> 指定。`)
    }
    statusNote()
    return 1
  }
  const preset = cands[0] ?? null
  // --from may name a row the user chose to READ (--to-plugin only prints and
  // sends nothing to it), but --to-preset writes the key into that row's
  // chat: an http (or ws) chat would carry the token in clear text on the
  // next sync. The byId path already refuses such a row; naming it with
  // --from must not get around that.
  if (unsafePresetDestination(args.to, preset)) {
    log(`✗ ${arg(preset.id)} 的 chat 不是 https 的 ModelScope 地址，--to-preset 不会把令牌写进去。`)
    log("  请先在 magpie 的「供应商」页把它的地址改成 https://api-inference.modelscope.cn。")
    statusNote()
    return 1
  }
  // With no preset, both directions deserve guidance: --to-preset has its own
  // wording (in planToPreset), but it is stopped here first so a null does not
  // travel all the way into plan and blow the stack
  if (!preset) {
    const all = Array.isArray(providers) ? providers : []
    // A candidate needs a key, and a provider that is ours but has none is not
    // "not configured": telling the user to add it names one they already
    // have, and the --from message below used to say its chat does not point
    // at ModelScope — about a provider whose chat points at exactly that host.
    if (args.from) {
      // the provider may well exist and simply not be one of ours: saying
      // "there is no provider by that id" sends the user to re-add it
      const any = all.filter((p) => p?.id === args.from)
      const bare = any.filter((p) => oursOf(p) && !keyedOf(p))
      if (bare.length) {
        log(`✗ "${arg(args.from)}" 在，但${keyNote(bare[0]) === "key 不是文本" ? " key 不是文本（providers.json 里的值类型不对）" : "还没有 key"}，没有可同步的令牌。`)
        log(`  用 magpie provider key ${arg(args.from)} <key> 写入。`)
      } else if (any.length) {
        // a row that names itself ModelScope but points its chat elsewhere is
        // not the same as a row that is plainly somebody else's
        const other = any.filter((p) => oursOf(p) && !safeChat(p.chat))
        if (other.length) {
          log(`✗ "${arg(args.from)}" 的 chat 不指向 ${HOST}，这个工具不会把它的令牌发出去。`)
          log(`  这个工具只同步内置的 ModelScope 预设与插件登录态之间的令牌。`)
        } else {
          log(`✗ "${arg(args.from)}" 在，但它不是 ModelScope：chat 不指向 ${HOST}，id/preset 也不是 ${PRESET}。`)
          log(`  这个工具只同步内置的 ModelScope 预设与插件登录态之间的令牌。`)
        }
      } else {
        log(`✗ 内置侧没有 id 为 "${arg(args.from)}" 的 provider。`)
        log(`  用 --status 看现有的，或先 magpie provider add ${arg(args.from)} <key>。`)
      }
    } else {
      const bare = all.filter((p) => oursOf(p) && !keyedOf(p))
      if (bare.length) {
        log(`✗ 内置侧的 ${arg(bare[0].id)} 在，但${keyNote(bare[0]) === "key 不是文本" ? " key 不是文本（providers.json 里的值类型不对）" : "还没有 key"}，没有可同步的令牌。`)
        log(`  用 magpie provider key ${arg(bare[0].id)} <key> 写入，或在 magpie 的「供应商」页填上。`)
      } else {
        log(`✗ 内置侧没有带 key 的 ModelScope 预设。`)
        log(`  先在 magpie 的「供应商」页添加 ModelScope，或 magpie provider add ${PRESET} <key>。`)
      }
    }
    statusNote()
    return 1
  }

  const plan = args.to === "preset" ? planToPreset({ preset, accounts, force: args.force }) : planToPlugin({ preset, accounts, force: args.force })
  for (const line of plan.lines) log(line)
  // --status promises "report only", and the annotation is what says so. It has
  // to cover the noop and refuse answers too: they are conclusions, not plans,
  // and a reader scripting the output could not otherwise tell a report from a
  // run that had happened. The exit code still carries the verdict.
  if (plan.action !== "run") {
    statusNote()
    return plan.action === "noop" ? 0 : 1
  }

  // --status means "report only", and it comes before the direction check: with
  // only --status it should say "this is the plan", not tell the user to pick
  // a direction — a report is exactly what they asked for. Its exit code is the
  // report's verdict, the same one the noop/non-noop branch above carries: 0
  // when the two sides already agree, 1 when there is something to run, so a
  // script does not have to parse the text.
  if (args.status) {
    log(`(--status：以上是计划，未执行)`)
    return 1
  }
  // Without --to-* it only reports the plan: a bare npx run must not silently
  // write a credential
  if (!args.to) {
    log(`(要执行请显式指定方向：--to-plugin 或 --to-preset)`)
    if (args.dryRun) log(`(--dry-run：未执行)`)
    // A bare run is a report, and install.md says so: 0 here means the tool
    // did what it was asked (show the plan), not that the sync happened. Only
    // --status carries "there is work" as a verdict, and that is what --status
    // is for — a script that wants the verdict asks for it.
    return 0
  }
  // --dry-run spawns nothing, so it must not be gated on finding a binary:
  // the machine where magpie is not installed yet is exactly where a preview
  // is worth having, and the old order failed there before printing a command.
  if (!bin && !args.dryRun) {
    log(`✗ 没找到 magpie 可执行文件（找过各平台的安装位置）。`)
    log(`  用 --magpie <路径> 指定，例如 macOS 的 /Applications/magpie.app/Contents/MacOS/magpie。`)
    return 1
  }
  // --dir says where to read; the write goes wherever the binary's own config
  // is, and magpie's CLI takes no --dir. Given both, the two must be the same
  // folder: reading a fixture while writing the real config is how a rehearsal
  // came to sign a test token into the user's own magpie. Only a run that
  // writes is stopped here, and only a binary that can run can write —
  // --status and --dry-run are reads. "Can run" is what spawnSync finds, not
  // what existsSync sees: on Windows a "C:\\…\\magpie" with no extension runs
  // the magpie.exe beside it, and a check gated on exists(bin) alone skipped
  // itself there — a fixture's --dir was read while the real magpie wrote its
  // own folder.
  // The refusal comes first, outside the --dir guard: a run that lets the
  // folder be inferred writes just the same, and an unnameable launcher may
  // write anywhere — the folder it was inferred from is the script's, and the
  // script is not what runs.
  if (!args.dryRun && bin && runnable(bin, os, exists) && isWrapper(bin) && !wrapperTarget(bin)) {
    log(`✗ ${binLabel} 是包装脚本（${arg(bin)}），但看不出它最终启动哪个 magpie，写入会落在它自己的目录里——那可能不是这里读的目录。`)
    log(`  读的是：${arg(dir)}`)
    log(args.magpie ? `  请把 --magpie 指到真正的 magpie 二进制（不是启动脚本），或去掉 --magpie 让它自动探测。` : `  请用 --magpie 指到真正的 magpie 二进制（不是启动脚本）。`)
    return 1
  }
  if (!args.dryRun && args.dir && bin && runnable(bin, os, exists)) {
    // A launcher script writes wherever the binary it execs keeps its config,
    // and that folder is not the one this path implies: a shim beside a data/
    // folder passed this guard while the write landed in the wrapped binary's
    // own config, and the read-back then blamed "magpie 是否在正常运行". The
    // exec target is read out of the script when it names one; a script that
    // names none has no folder of its own either way, and the guard still asks
    // about the path as before.
    const wrapped = wrapperTarget(bin)
    const binDir = findConfigDir({ env, home, os, exists, binPath: wrapped || bin })
    // "" is a mismatch too: the binary has no magpie folder of ours to write
    // to, so it would make one — and that one is not the folder named. Compared
    // by folder identity, not by string: a shell completes a directory with a
    // trailing slash, and "/private/tmp/data" and "/tmp/data" are one folder.
    if (!sameFolder(binDir, args.dir)) {
      log(`✗ --dir 与 ${binLabel} 指向不同的配置目录，而写入只会落在 magpie 自己的那个。`)
      log(`  读的是：${arg(args.dir)}`)
      log(`  magpie 会写到：${binDir ? arg(binDir) : "它自己的默认目录（这里找不到现成的）"}`)
      log(args.magpie ? `  magpie 的命令行没有 --dir。两处用同一个目录，或去掉 --magpie 让它自动探测。` : `  magpie 的命令行没有 --dir。两处用同一个目录，或改用 --magpie 指向你要用的那个二进制。`)
      return 1
    }
  }
  // the plan is a snapshot of reads taken above; the store may have moved
  // under it since (see stalePlan) — refuse rather than act on a premise that
  // no longer holds
  if (!args.dryRun) {
    const raced = stalePlan(args.to, plan, readJson(join(dir, "plugin-auth.json"), exists), readJson(join(dir, "providers.json"), exists)?.providers, preset?.id)
    if (raced) {
      log(`✗ ${raced}`)
      return 1
    }
  }
  // the program checked above is the program that runs: a swap after these
  // checks (a symlink repointed, the file replaced) is refused here
  if (!args.dryRun && !binStamp) {
    // A program absent at the initial read has no identity to compare.
    // A preview does not execute the path, so it needs no stamp.
    if (args.magpie) {
      log(`✗ --magpie 指向的程序不存在或读不到（${arg(bin)}），无法确认它是不是 magpie，没有执行。`)
      log(`  请确认路径存在、文件可读，再重试。`)
    } else {
      log(`✗ 自动找到的 magpie 程序读不到（${arg(bin)}），没有执行。`)
      log(`  请确认路径存在、文件可读，再重试。`)
    }
    return 1
  }
  if (binStamp && !sameStamp(binStamp, stamp(bin))) {
    log("✗ magpie 程序在检查之后发生了变化（可能被替换或链接被改指），已拒绝执行。")
    log("  请确认路径指向的是你要用的那个程序，再重试。")
    return 1
  }
  // --force's two steps are a logout and a login, and the store is a file
  // another writer can touch in between: an account signed in after the
  // logout would make the login a second account. The step in between is the
  // only point the plugin can look.
  const between =
    plan.cmds[0]?.argv[0] === "plugin" && plan.cmds[0]?.argv[1] === "logout"
      ? () => {
          const after = readJson(join(dir, "plugin-auth.json"), exists)
          if (after === undefined) return ""
          if (after === null) {
            return `登出之后 ${showPath(dir, "plugin-auth.json")} 读不出来了——不确定是不是又有账号登录，已停止，没有执行 login。请重跑同一条命令，按现在的状态重新计划。`
          }
          // The store must still be one this tool can read: our id nested
          // under another key ("{"accounts":{"msmoli":…}}") means something
          // wrapped the entries between the two steps, and the login would
          // write into a store whose shape this tool does not know. Another
          // plugin's sign-in in its own shape ({"codar":{"access":"legacy"}})
          // is NOT a drift: magpie saves what a plugin gives it (host.js:
          // "all[key] = body"), so another provider's entry need not carry
          // OpenCode's `type`, and reading that as a change of shape refused
          // the login over a provider this tool never touches.
          if (!shaped(after) || pluginAuthDrift(after)) {
            return `登出之后 ${showPath(dir, "plugin-auth.json")} 的结构无法读取，已停止，没有执行 login。请重跑同一条命令，按现在的状态重新计划。`
          }
          const left = pluginAccounts(after)
          if (left.length === 0) return ""
          // Logout exiting 0 proves nothing about the store (the read-back
          // tests cover a logout that never removed the entry), so the line
          // names both readings instead of asserting a concurrent sign-in.
          return `登出之后 ${showPath(dir, "plugin-auth.json")} 里仍有 ${left.map((a) => arg(a.name)).join("、")}——可能是又有账号登录（magpie 自己的重试或另一个终端），也可能是 logout 没有生效。再执行 login 会变成 ${left.length + 1} 个账号——没有执行。请重跑同一条命令，按现在的状态重新计划。`
        }
      : null
  try {
    await run(plan.cmds, bin, { dryRun: args.dryRun, log, spawn, between, stamp, binStamp })
    // a signal that landed on the LAST step never reached the check inside the
    // loop, and the read-back that follows is a question the interrupted run no
    // longer owns: it can answer "the write is not there yet" about a command
    // the user just stopped. The note already points at --status for that.
    if (signalled) return signalled
  } catch (e) {
    // An interruption is not a failed command: the signal handler already
    // printed the note the user needs, and the run's own verdict would be a
    // guess about a write it did not wait for. The shell gets the signal's code.
    if (e.interrupted) return signalled
    // a child's last lines ride inside the message; printed as one string
    // they reach the terminal unindented while the success path indents the
    // child's own output two spaces
    log(`✗ ${e.message}`.split("\n").map((line, i) => (i === 0 ? line : `  ${line}`)).join("\n"))
    // the recovery note is part of the same output block: indented with the
    // child's own lines it reads as one block, not as a line that jumped left
    if (e.recover) log(`  ${e.recover}`)
    return 1
  }
  if (args.dryRun) {
    log(`(--dry-run：未执行)`)
    return 0
  }

  // Verify by reading back, do not trust only the exit code (the direction
  // check matches the plan line above). An unreadable read-back (null) is a
  // different matter: reporting it as "the token was not found" sends people
  // to check whether magpie is running, when the write actually succeeded —
  // the two failures must be told apart.
  const want = plan.cmds.at(-1).secret
  if (want) {
    if (args.to === "preset") {
      const raw = readJson(join(dir, "providers.json"), exists)
      if (raw === null || !shaped(raw)) return unreadableAfter("providers.json", dir, want, log, "供应商列表")
      if (raw === undefined) {
        log(`✗ 写入后回读：${showPath(dir, "providers.json")} 不在了（这个文件从未有过，或写完之后消失了）——检查 magpie 是否换了配置目录${wrapperReadback(bin, binLabel)}。`)
        return 1
      }
      if (raw.providers !== undefined && raw.providers !== null && !Array.isArray(raw.providers)) {
        log(`✗ 写入后回读：${showPath(dir, "providers.json")} 的 providers 不是列表——文件形状变了，不是 magpie 有没有在运行的问题。`)
        return 1
      }
      const after = presetCandidates(raw?.providers, preset.id)
      // the set --status would count for this run: every row that answers to
      // the preset (a --from run already picked among several, so its id is
      // the filter). A second row beside the plan's is not a replace — the
      // old key is still there and chat resolves the preset ambiguously —
      // yet the read-back looked only at rows with the plan's id and could
      // answer ✓ over exactly the file --status refuses as several candidates
      // (round 19 measured the append with the same id; round 20 the one with
      // a new id beside the replaced row).
      const candidates = presetCandidates(raw?.providers, args.from, false)
      if (after.length > 1 || candidates.length > 1) {
        const count = Math.max(after.length, candidates.length)
        log(`✗ 写入后回读：内置预设现在有 ${count} 个候选——magpie 可能把新 key 追加成了一行，而不是替换旧行，旧 key 还在。`)
        log(`  这不是一次成功的替换：请在 magpie 里删掉多余的那一行后重试（--status 也会把这一项报成多个候选）。`)
        return 1
      }
      if (!after.some((p) => p.key === want)) {
        log(`✗ 写入后回读没找到目标 key（${mask(want)}）——检查 magpie 是否在正常运行${wrapperReadback(bin, binLabel)}。`)
        return 1
      }
    } else {
      const raw = readJson(join(dir, "plugin-auth.json"), exists)
      if (raw === null || !shaped(raw)) return unreadableAfter("plugin-auth.json", dir, want, log)
      if (raw === undefined) {
        log(`✗ 写入后回读：${showPath(dir, "plugin-auth.json")} 不在了（这个文件从未有过，或写完之后消失了）——检查 magpie 是否换了配置目录${wrapperNote(bin, binLabel)}。`)
        // a wrapper that resolves statically can still change the child's
        // environment: the guard checked the folder it can see, the launcher
        // exported another XDG_CONFIG_HOME, and the write landed there (the
        // read-back is the only place that shows it). The host keeps the
        // store it replaced as plugin-auth.json.bak.
        if (isWrapper(bin)) log(`  ${binLabel} 是包装脚本：确认它没有在内部改写 XDG_CONFIG_HOME 或切到别的配置目录，否则令牌写进了那个目录（magpie 的 plugin-auth.json.bak 留有被替换的副本）。`)
        return 1
      }
      const after = pluginAccounts(raw)
      // The read-back must count accounts: when logout did not really delete
      // (exit code 0 but no action), login adds the new token as a second
      // account, and "one account holds the target token" still holds — exactly
      // the state planToPlugin says --force does not apply to and the tool
      // would have created itself.
      if (plan.cmds.length > 1 && after.length > 1) {
        log(`✗ 回读发现插件现在有 ${after.length} 个账号（${after.map((a) => arg(a.name)).join("、")}）。`)
        log(`  旧账号没被登出，login 追加了一个。请在 magpie 里删掉多余账号后重试。`)
        return 1
      }
      // A one-step login runs only when the plugin holds no account at all
      // (a different key refuses at plan time), so it must leave exactly the
      // account it was asked for. A second record holding another token is
      // the "second account by accident" install.md promises not to create —
      // measured, a launcher that wrote a two-account store was answered
      // "✓ 完成". Two records of the same token are the store's own duplicate
      // and pass (the target check below still finds the key).
      if (plan.cmds.length <= 1 && after.some((a) => a.token !== want)) {
        if (after.length > 1) {
          log(`✗ 回读发现插件现在有 ${after.length} 个账号，其中有的不是这次写入的令牌——login 不该新增账号。`)
          log(`  请在 magpie 里删掉多余账号后重试。`)
        } else {
          log(`✗ 回读发现插件里的令牌不是这次写入的那一把——login 没有写进要求的值。`)
          log(`  检查 magpie 是否正常，或重新运行同一条命令。`)
        }
        return 1
      }
      if (!after.some((a) => a.token === want)) {
        log(`✗ 写入后回读没找到目标令牌（${mask(want)}）——检查 magpie 是否正在正常运行。`)
        // a wrapper that resolves statically can still change the child's
        // environment: the guard checked the folder it can see, the launcher
        // exported another XDG_CONFIG_HOME, and the write landed there (the
        // read-back is the only place that shows it). The host keeps the
        // store it replaced as plugin-auth.json.bak.
        if (isWrapper(bin)) log(`  ${binLabel} 是包装脚本：确认它没有在内部改写 XDG_CONFIG_HOME 或切到别的配置目录，否则令牌写进了那个目录（magpie 的 plugin-auth.json.bak 留有被替换的副本）。`)
        return 1
      }
    }
  }
  log(`✓ 完成。签到开关在 magpie 的 设置 → 用量 → 插件 → msmoli。`)
  return 0
}

// npm and npx invoke bin through a symlink: argv[1] is the link's path while
// import.meta.url is the resolved real path, so comparing the strings directly
// misses the "run as a command" case (running `node bin/sync.mjs` directly in
// the tests happened to be equal and hid this bug). So realpath argv[1] too
// before comparing.
//
// href falls short in two places, neither about letter case:
// node --preserve-symlinks-main makes import.meta.url keep the link path while
// realpathSync still resolves it; Windows 8.3 short names
// (C:\Users\RUNNER~1\…) are not expanded by pathToFileURL but are by
// realpathSync. Both fall back to the inode — the file's identity, independent
// of spelling.
//
// A volume that reports ino=0 (exFAT/FAT USB sticks, some SMB shares and subst
// mappings) has no identity to compare, so it falls back to comparing the
// realpath-ed strings: that covers the two href mismatches above, and the only
// thing lost is a letter-case flip, where href matched anyway. Without this,
// isMain would always be false and the whole file would be skipped — printing
// nothing and exiting 0, so the user would think the sync succeeded.
//
// failureText is the last line a run gets. Every other error line goes through
// scrub/arg; the top-level catch printed the raw message — the one printing
// site that skipped the gate — and an unexpected error carrying a token-shaped
// value in its text would have been shown whole. Reading the message itself
// can throw (a hostile proxy object), so the read is guarded and the empty
// answer is its own sentence.
export const failureText = (e) => {
  let said = ""
  try {
    const raw = e?.message
    if (typeof raw === "string") said = raw
    else if (e !== undefined && e !== null) said = String(raw ?? e)
  } catch {
    said = ""
  }
  // a `gated` message already went through arg() where it was written (an
  // argument echo); scrub reads prose like "ms-access 2019" as key material
  // and would mask a word that path deliberately leaves as written
  if (e?.gated === true) return said || "未知错误"
  return scrub(said) || "未知错误"
}

// `stat` and `real` are injectable: an ino=0 volume cannot be conjured up on
// this machine, so the tests can only reach in here.
export function isMain(entry = process.argv[1], self = import.meta.url, stat = statSync, real = realpathSync) {
  if (!entry) return false
  try {
    const here = real(entry)
    if (pathToFileURL(here).href === self) return true
    const theirs = stat(entry)
    const mine = stat(fileURLToPath(self))
    if (theirs.ino !== 0 && theirs.ino === mine.ino && theirs.dev === mine.dev) return true
    return here === real(fileURLToPath(self))
  } catch {
    return false
  }
}

if (isMain()) {
  // `sync --status | head -1` closes the pipe after the first line: without a
  // handler the EPIPE arrives as an unhandled error event and the crash trace
  // — not the plan — is what the user sees. Exiting quietly is what a shell
  // pipeline means; head's own exit code carries the verdict.
  // The verdict still has to reach the shell. `--status` with work left to do
  // exits 1, and a closed pipe used to turn that into 0 — a script that piped
  // the status through anything read a pending sync as done. The handler takes
  // the run down at once (further writes would only raise again), and the code
  // it uses is the run's own: the verdict is written to exitCode before the
  // remaining lines go out, so by the time the pipe closes it is already
  // decided. `head` still gets its lines, and the shell still sees the verdict.
  process.stdout.on("error", (e) => {
    if (!e || e.code !== "EPIPE") throw e
    // a closed pipe stops the writing, not the verdict: the run finishes and
    // its own exit code is what the shell sees. (`process.exit(0)` here made a
    // pending sync read as done to anything that piped --status.)
    process.stdout.write = () => true
  })
  // the same closed-pipe rule for stderr: an unhandled EPIPE here is an
  // uncaught exception, and the one-line diagnosis would be replaced by the
  // runtime's stack (and the exit code wrenched from the run's own)
  process.stderr.on("error", (e) => {
    if (!e || e.code !== "EPIPE") throw e
    process.stderr.write = () => true
  })
  // A Ctrl-C or a TERM during a --force sequence can land between the logout
  // and the login: the logout has run and the account is signed out. The
  // child is left to finish on its own (spawnSync cannot be interrupted
  // mid-wait), but the run says so before it goes, so the shell is not left
  // showing a silent 130/143 and a signed-out account.
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
    process.on(sig, () => {
      // the plan reads this before its next spawn: a signal that lands while a
      // child is running is only delivered when the loop turns, which is
      // exactly the point between the logout and the login of a --force run.
      // Without it the interrupted run signed the account back in and answered
      // with its own verdict (measured: the login ran after the TERM).
      signalled = code
      // the code is decided here, not only at the exit below: a closed stdout
      // means the empty write's callback never runs (the EPIPE handler above
      // replaced write with a stub that ignores it), and an unref'd alarm does
      // not hold the loop — without this the process would end at the plan's
      // own verdict instead of the signal's
      process.exitCode = code
      const note = logoutRan
        ? `\nmagpie-plugin-msmoli: 被 ${sig} 中断。如果正在 --force 的登出→登录之间，现有登录可能已被登出；\n${RECOVER}\n若命令其实已经执行完，--status 会显示两边一致（${sig} 只表示这次运行被打断）。\n`
        : `\nmagpie-plugin-msmoli: 被 ${sig} 中断。命令可能没有执行完；\n重新运行同一条命令即可，它会按现状重新检查。\n若命令其实已经执行完，--status 会显示两边一致（${sig} 只表示这次运行被打断）。\n`
      // written synchronously, before the exit: a pipe's asynchronous write
      // can be dropped by process.exit() (the stdout comment below tells the
      // same story), and this is the one note the user must not lose. A
      // stderr that is already closed raises EPIPE here and the note has
      // nowhere to go; the exit code is still the run's answer.
      try {
        writeSync(2, note)
      } catch {}
      // process.exit would drop a plan or report tail still buffered on a
      // pipe, the same way the exit path at the bottom once did. One empty
      // write's callback fires when everything ahead of it has drained; a
      // closed or blocked pipe must not hold the exit, so a short timer ends
      // the wait.
      let done = false
      const finish = () => {
        if (done) return
        done = true
        process.exit(code)
      }
      try {
        process.stdout.write("", finish)
      } catch {
        finish()
      }
      const alarm = setTimeout(finish, 250)
      if (alarm && typeof alarm.unref === "function") alarm.unref()
    })
  }
  // process.exit() while stdout is a pipe drops whatever is still buffered:
  // a long plan or a big `--status` list would lose its tail — including the
  // ✓ line — and still exit 0. Setting the exit code lets the loop drain the
  // writes first. Nothing here keeps the event loop alive on its own.
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((e) => {
      process.stderr.write(`magpie-plugin-msmoli: ${failureText(e)}\n`)
      process.exitCode = 1
    })
}
