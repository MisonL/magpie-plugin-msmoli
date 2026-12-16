# Privacy

`login/info` returns `Email` and `GitlabAccessToken` among other fields. The
plugin reads `NickName` / `Name` and drops the rest as soon as the response is
parsed. The token lives only in magpie's own `plugin-auth.json`: the plugin
never writes it anywhere, never logs it, and never sends it anywhere but the
two ModelScope sites (`modelscope.cn` and `modelscope.ai`) — the domestic one
first, and the international one when the domestic one refuses the token, or
when the sign-in is already known to belong there.

The one place a token could still be copied is the account name: a reply whose
`NickName` is the token, or a piece of it, or a key of a vendor's shape
(`sk-…`, `ghp_…`, `AKIA…`) is not written back as `accountId` and is masked
on the card instead. A name that happens to begin like one is refused too: `sk-`
is a key's front before it is a nickname. Whether a name reads as a key is the
card's own question, asked of the name as written — a `ms-` front carrying a
key-shaped body (`ms-AbCdEfGhIjKlMnOp1234`) is masked, while a name that only
begins like one (`ms-office 2016`, `ms-cli 2026.11.9`) is a name and is
written back; an all-capitals name ("CHRISTOPHER LEE 2026") is a name too. Three situations the mask cannot cover: the
first 4 and last 4 characters of the token do appear, that is the mask; a key
of a shape this plugin does not recognise, echoed back in a spelling it does
not fold (the `ms-` shapes are covered in any case and full width); and a word
that is already masked is not judged again, so its ellipsis is printed as the
mask it is.

Text from the server that carries a key cut by whitespace is masked the same
way as the CLI's (`ghp_ 1234 AbCd …`, `sk-a nt-a pi03 …`), via the same
reading: a run of words that joins back into a key. The cut it reads across
is a space, a no-break or ideographic space, a line break, a middot or a
bullet (one or two in a row, at most one space either side), or one of the
marks a display cuts a key's cells with — a comma, an ideographic comma, a
full-width stop or colon, a semicolon, a bar, or a dash —
and the same holds for cells separated by a tab, four spaces or a spaced bar.
A gap of three to eight blanks is read as a value's cut only when the words joined
across it read as a key — a front-led or slashed shape (`AKIAIOSF    ODNN7EXAMPLE`,
`wJalrXUtnFEMI/K7MDENG    bPxRfiCYEXAMPLEKEY`), or key material on both sides of the
gap (`AbCdEfGhIjKlMnOp    QrStUvWxYz012345`, `9f8e7d6c    5b4a3928`) — so a table's
columns or a status line (`Windows 11    24H2    build 26100.2314`) stay as written;
a value cut into short cells behind one of those marks (`AK , IA , QW , …`) is read
as one key when five or more uniform cells join into one — a cell of one to four
characters, a vendor's front, the word pass's key, a hex digest or a slashed
value (an AWS secret the display cut in two) — and a run whose cell width changes
part-way (`wJal rXUt nFEM I/K7 MDEN G/bPx RfiC`) is read on over the short cells
after it, so a list of short cells stays as written; a
key cut once with single spaces is read across them while each piece is
key material the walk can take — a digit or a capital in the piece, a vendor's
front (`ghp_16C7 e42F… 292c…`) — a piece that reads as a word ends the run, as
it does anywhere else. A front-led value is read on past the length other
readings cap at: a fine-grained GitHub PAT runs past ninety characters on its
own, and a bound there masked the front and left the rest beside the mask.
A value copied out of a web page or a Chinese IME carries these as often as
plain spaces. A middot is read across when a piece beside it is not a word
(`A·K·I·A·…`, `9f8e·7d6c·…`, the pieces of a key cut in fours), a middot with
the space after it (`ghp_AbCd· 1234…`) is the same cut as one without, and a
key cut right behind a frame's name (`token=`, `NickName=[`) or a quote
written as an entity (`&#34;`, `&quot;`, `%22`) is read from behind the frame —
that is where the value begins (a backtick frames a value too, and so does an
angle bracket when key material follows it, so an HTML tag line is not read as
one). A key wrapped before its last
slash-separated piece (`wJalrXUtnFEMI/K7MDENG /bPxRfi…`) is masked from its
first piece, and a key cut after a character with a space before the next
line's slash (`AbCd /1234…`, `123e4567 /-e89b-…`, and a UUID cut inside one
of its groups, `123e4567-e89 /b-…`) is one key across that slash, since the
joined value still has to read as a key — a path's segments do not, and a path
keeps its shape. A run of single-character pieces is read
whatever the separator (`A· K· I· A· …`, `x=m s - LmNo 2468 …`). The card's
own middot sits between words on both sides ("Qwen3-Max · 调用返还") and stays
as written;
a middot inside a key stays in its mask when the mask shows only its ends,
because the mask keeps everything between the first four characters and the
last four. A full-width hyphen
(`－`, which NFKC folds to `-`) is read as the key's own. A run that also
reads as an ordinary sentence is left alone, and so is a row of HTML cells
(`<th>From GitHub</th> <td>Qwen3-Coder</td>`): the tags frame nothing that
reads as a key, and the capitalised words on either side of a space are the
page's own. A key that does read as one inside a tag (`<code>AbCd1234-EfGh…-IjKl9012</code>`)
is masked inside it and the tags print as typed — the opening and closing
tags are the frame's, not key material.
A frame's closing mark glued to the key's last piece (`…4000)`, `…4000&#34;`,
or a sentence's full stop) is the frame's: the mask covers the key's own
characters and the mark prints after it. A value a display truncated with its own
ellipsis (`AKIAIOSF…MPLE`, `123e4567…4000`, `ghp_AbCd…QrSt`, a slash-cut
`wJalrXUtnFEMI/K7MDENG…EKEY`, or the digit-less `wJalrXUt…EKEY`) is read as
the cut value it is and masked on both doors. The evidence is the vendor front
glued to key material, or letters that alternate case the way an id's do while
a word's do not: the CLI keeps prose cut the same way (`ReleaseNotes…ChangeLog`)
as written, and the card's safe direction masks a capitalised camel word there
too (`Rele…eLog`). On that shape the two doors can differ, and the card is the
one that masks. They can also differ where the card's echo scan bridges a run
with a filler: a value that shares ten folded characters with the token is
replaced by the token's own mask, and the characters beside that run print as
written (never eight of the token's own); the CLI keeps the value's own cut.
A value under twelve characters, with no ends to show, is `…` on the card and
`（N 字符）` on the terminal.

The card's own doors read at most 4096 characters of a value, cut on a mask's
own ellipsis so a value is never half-printed beside its mask: a hostile
error of megabytes put the readings past the JS stack, and the rejection
escaped the hooks' own catch. The masking runs on a window past the cut and
the cut comes after it, so a key that crosses the 4096th character is masked
whole, not printed as its own prefix. What a door shows is a clean prefix of
what it read, plus the tail of the one mask the cut may have crossed (a mask
spends four of its own characters at each end, so the shown text can run a
few characters past 4096).

The run readings give up on a body past 32 KiB and only the per-word pass
runs: a body of thousands of one-word pieces ("s k - a n t" repeated) costs
two orders of magnitude more reading than any message this pass exists for,
and a key stored inside such a body as whole words is still masked. The
bound exists so a hostile server's error cannot eat a hook's budget. A key
cut by a space or a line break is still joined up to that bound, on the card
and in the CLI alike.

A piece is masked only when it carries ten characters of the key's own —
**letters and digits, not the hyphens or spaces the token was written in**. A
five-character slice of a hyphenated key (`ms-…`'s middle `c-3333`) is left as
it is written: no one can read a full key out of a slice that short, and
masking every string that shares six characters would eat ordinary words. The
same floor is what keeps a nickname a person actually picked ("Mison 2026")
from being refused as an echo.

A key quoted in a frame keeps the frame: `(ghp_…Qrst)`, `[ghp_…]`, `"ghp_…"`.
The mask spends four characters at each end on the key's own, so the brackets
are printed as written rather than eaten by it.

Two key-shaped halves with no vendor front (`AbCd1234EfGh5678 IjKl9012MnOp3456`)
are read as one cut key and masked once: they can be a cut key's halves, and
two masks kept eight characters at the seam. Two long keys that show their
fronts (`ms-aaaa1111-…-5555 ms-zzzz9999-…-5555`) stay two masks. Two short
ones joined by a space may read as one mask (`ms-aaaa1234bbbb5678
ms-zzzz1234bbbb5678` is hidden as `ms-a…5678` on the card): a mask that covers
both is the safe direction, and the CLI still shows two (`ms-a…5678
ms-z…5678`).

Some ordinary text is masked because it cannot be told from a key: a source
line of capitalised words (`calculateMonthlyInvoiceTotal`), a comma-joined list
of model names, and a table of columns all have the shape of a key cut up the
same way, and a reading that left them alone would leave that key alone too.
This is the mask's safe direction, and it is the trade it makes.

The plugin writes two things, both onto the sign-in it already has and through
the host's own `client.auth.set`: the nickname, as `accountId` (so the card
reads "Mison" instead of "API key …a1b2"), and, for an international account,
the site as `site`. It re-reads the sign-in through the host first and writes
onto that copy, so a key you paste or a field you add while a check-in runs is
not replaced by an older read. It hands back what the host gave it with those
fields added, so the token is still stored once. An account on the domestic
site carries no `site`: a probe tries that one first anyway.

It reads `providers.json` for one thing only: whether you already named the
account yourself. A name you chose is never overwritten. The `site` of an
international account is written even then — it is not a name, and it only
saves the probe.

[Back to README](../README.md)
