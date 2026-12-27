# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- The round-31 parity sweep's fifteenth batch: a key standing in the field's own name
  position is masked by both doors, and the value behind a dashed name is too. Both doors
  read the left of a mark with readers written for a value, and the key on that left went
  out whole in four places. The terminal's vendor-span filter carried the run floor and the
  multi-piece arms but not the three narrow readings its own `vendorFrontKey` asks of a
  whole word (a body of twelve that alternates case, a run of eleven digits, an access-key
  id cut at its tail), and it judged the body with the assignment's own `=` still on it —
  `abcdef=` is a piece no arm reads — so `xoxb-123456789012-abcdef="Notes/Data"` stayed as
  typed on `arg`/`scrub` against `xoxb…Data"` on the card, with
  `xoxb-2918273645-2837465023-aBcDeFg=…` and `ghp_AbCdEfGhIjKl=…`, the single-quoted and
  JSON-member spellings alike. The card's `vendorSpanOf` asked the id run of the span
  rather than the body, so the mark cut the anchor: `AKIAIOSFODNN7EX="Notes/Data"` and its
  single-quoted twin printed whole on the card while the terminal masked them. The card's
  field reading knew underscore names only, so a value behind a dashed name printed whole
  there while the terminal masked it: `--api-key="wJalrXUtnFEMI/K7MDENG"`, its unquoted
  twin, and the header spelling `x-api-key=…` (the grid spells no dashed name, so the card
  had printed `x-api-key=wJalrXUtnFEMI/K7MDENG` whole on every run). The same shape on the
  other side of the mark ate names instead of leaving them: a dashed name long enough to push
  the whole word over the compact floor was read as one key and masked with its value on both
  doors — `content-type="Ab1Cd2Ef3Gh4Ij5K"` printed `cont…Ij5K"` while the shorter
  `api-key="…"` kept its name. The card's side of that was fixed in the first cut and the
  terminal's only in review: with the card's branch widened and the terminal's still
  underscore-only one shape went out two ways, `content-type="Ab1C…Ij5K"` on the card against
  `cont…Ij5K"` on the terminal. The terminal's filter now strips the tail the card strips and
  asks the card's three narrow readings, the card asks the id of the body, and a dashed
  identifier is a name to both doors' field branch like an underscore one, opening on `_`
  included: the value behind it is asked the same key questions, so `content-type=text/plain`
  and `retry-count=3` keep their readings, and the field name stays outside the
  mask on either door — `well-known=AbCd1234EfGh5678` printed `well…5678` on
  both and prints `well-known=AbCd…5678` now, and
  `_private_key=Ab1Cd2Ef3Gh4Ij5K` prints `_private_key=Ab1C…Ij5K`.
  The sweep now has the stages that see these shapes. The frame stage gained three frames
  the batch-14 rule also reached and the eight it walked before spelled none of — the glued
  `token:"…"`, the flag `--api-key="…"` and the header `x-api-key="…"` — and a name-side
  stage walks the token in the name position: 504 shapes, 14 names x 3 frames x 4 values x
  3 tails. The controls are the whole point of that stage: it spells the dashed names
  (`x-api-key`, `content-type`) and one opening on an underscore (`_private_key`), and it puts
  a key-shaped value (`Ab1Cd2Ef3Gh4Ij5K`) behind them, because whether a door leaves a field
  name outside its mask is only asked where a mask wants to eat it — a stage whose controls
  carry folder and word values alone reads a name eaten by a mask as agreement. On the parent
  commit, with the new stage, the frame stage prints 1122 shapes (11 frames x 34 values x 3
  tails): kept 609, masked 312, divergent 201, and of its 396 secret shapes 9 whole on the
  card, 15 on the terminal, 3 on every door (the quoted `"K7MDENG"` residual of the seventh
  batch); after the batch the holes are 3 / 3 / 3 — masked 351, divergent 162 — and the
  residual alone is left. The name stage on the parent commit prints NAME-CARD-LEAK 12,
  NAME-CLI-LEAK 33, NAME-BOTH-LEAK 18, NAME-CARD-OVER 0, NAME-CLI-OVER 0, NAME-BOTH-OVER 9,
  name-SPAN 132, name-masked-alike 138, name-kept-alike 162; after the batch the two leak
  classes are 0 and all three over-mask classes are 0, with name-SPAN 162 and
  name-masked-alike 162: 54 rows left a bad class, 30 to a width split over the same mask
  decision and 24 to six-door agreement. The batch's own review round is tangled with that
  count and the record sorts it out. Of the 54, nine are the `content-type` rows: already bad at
  the parent, where both doors ate the dashed name (NAME-BOTH-OVER 9), and still bad after the
  first cut, which widened the card's name shape only and left the terminal eating it
  (NAME-CLI-OVER 9: `cont…Ij5K"` on the terminal against `content-type="Ab1C…Ij5K"` on the card)
  until the terminal's shape took dashes too. The other nine are the `_private_key` rows: they
  were `name-masked-alike` at the parent (both doors print `_private_key=Ab1C…Ij5K`) and are
  again at the delivered tree, so they are in no part of the 54 — the first cut's card shape,
  opening on a letter only, dropped the `_` and put them into NAME-CARD-OVER 9 (`_pri…Ij5K` on
  the card against `_private_key=Ab1C…Ij5K` on the terminal), which the review round returned.
  Both regressions are pinned in the case as well as counted on the stage: the first cut's own
  reading of these stages — masked 333, divergent 180, NAME-CARD-OVER 9, NAME-CLI-OVER 9,
  name-masked-alike 144 — is what the review round was handed, and reverting either fix on the
  delivered tree brings its nine rows back (NAME-CARD-OVER 9 for the card's `_`,
  NAME-CLI-OVER 9 for the terminal's dashed name). The 2244-shape grid is unchanged in every
  class (SPAN 172, masked-alike 782, kept-alike 1287, CARD-LEAK 0, CLI-LEAK 0, BOTH-LEAK 3,
  CARD-OVER 0, CLI-OVER 0, terminal self-disagreement 6): its labels put the secret in
  the value position and spell no dashed name.
  Each arm has its own shape and its own row in this batch's case, and pulling one out of the
  delivered tree reddens the case on that row; seven of the eight move a count with them, and
  which ones do is part of the record. The run of eleven digits
  (`arg: {"xoxb-123456789012-abcdef":"Notes/Data"}`, NAME-CLI-LEAK 0 -> 18), the body of twelve
  that alternates (`arg: {"ghp_AbCdEfGhIjKl":"Notes/Data"}`, NAME-CLI-LEAK 0 -> 9), the body
  with the mark left on it (`arg: xoxb-2918273645-2837465023-aBcDeFg="Notes/Data"`,
  NAME-CLI-LEAK 0 -> 6) and the card's id asked of the body (`card: AKIAIOSFODNN7EX="plain"`,
  NAME-CARD-LEAK 0 -> 12) move the name stage alone — the flag and header frames they moved on
  the first cut are read by the field branch now, so the stage's row and the case's row are the
  same row. The two dashed names move the frame stage as well: out on the card, card whole 3 ->
  9, masked 351 -> 336, divergent 162 -> 177, with NAME-CARD-OVER 0 -> 9; out on the terminal,
  masked 351 -> 333, divergent 162 -> 180, with NAME-CLI-OVER 0 -> 9. The card's opening
  underscore moves NAME-CARD-OVER 0 -> 9 and no frame row. The terminal's access-key id moves
  no count at all — grid, frame stage and name stage byte-identical with it pulled — and that
  is not the same as inert; "this reading" is the terminal's. A differential probe run for this
  entry (its script is not carried in the tree) walked 63 cut ids — the three access-key fronts
  at 21 lengths each — through 18 frames and found six of its 1134 rows where the terminal's
  reading is the only reader left, the id nested behind a second name
  (`payload={"api_key":"AKIAIOSFODNN7EX"}`) and glued behind a prefix piece
  (`akia-AKIAIOSFODNN7EX`), each in the three fronts. A second sweep of 63 ids — each front cut
  at lengths 12 to 32 — (its script is not carried either) walked two frames the first did not,
  a `sk-` front and the front's own lower-case spelling, and found six rows of the same kind,
  all six at the 15-character cut. One of those six, `akia-AKIAIOSFODNN7EX`, is a row the first
  sweep had already turned up, so the two sweeps together name eleven spellings and not twelve.
  Five of the eleven are in the case — the two above and `sk-AKIAIOSFODNN7EX`,
  `asia-ASIAIOSFODNN7EX`, `aida-AIDAIOSFODNN7EX` — which is where an arm the stages cannot
  spell has to live, and the five pin a reading on each door rather than one: pulled, the
  terminal's reddens the case on all five rows (arg and scrub, ten assertions), and asking the
  card's id of the span again instead of the body (`index.mjs`, the same test one file over)
  puts four of the five out whole on all four card doors. The family is wider than what is
  pinned, and bounded by where a span's body starts: the reading asks the id of that body — all
  of the span behind its first separator, or the whole span when it carries neither — so it
  reaches an id beginning right behind that separator (`sk-ASIAIOSFODNN7EX`,
  `asia-AKIAIOSFODNN7EX`, and `x-sk-AKIAIOSFODNN7EX`, whose span starts at the `sk-` front with
  the piece glued ahead of it lying outside that span) and an id that is the span's own head,
  which is the span a reader sees when what stands ahead is no front from the front list:
  `zz-AKIAIOSFODNN7EX`, and `github_pat-AKIAIOSFODNN7EX` too, since the front list spells that
  one with an underscore. All of these print whole on `arg`/`scrub` with the reading pulled and
  are not in the case. Where a known front does start the span ahead of the id and the body no
  longer begins on the id, the id arm does not reach it (`github_pat_AKIAIOSFODNN7EX`,
  `sk_live_AKIAIOSFODNN7EX`, `sk-ant-AKIAIOSFODNN7EX`, `ya29.AKIAIOSFODNN7EX` print whole on
  six doors here as on the parent). A second front ahead of the id goes two ways, and either
  list is a sample: `ghp-sk-AKIAIOSFODNN7EX`, `xoxb_sk-AKIAIOSFODNN7EX`,
  `ghp-akia-AKIAIOSFODNN7EX` and `sg.sk-AKIAIOSFODNN7EX` are still this reading's (pulled, they
  print whole on `arg`/`scrub`), while `xoxb-sk-AKIAIOSFODNN7EX`, `sk-akia-AKIAIOSFODNN7EX`,
  `ghp_sk-AKIAIOSFODNN7EX`, `glpat-sk-AKIAIOSFODNN7EX` and `akia-sk-ASIAIOSFODNN7EX` print
  whole on six doors here as on the parent, a hole no reader reaches; those samples are
  recorded in the Known issues below. Spellings some other reader already holds stay masked
  with it pulled (`SK-AKIAIOSFODNN7EX`, `sk-akiaIOSFODNN7EX`, `ms-AKIAIOSFODNN7EX`). The next
  batch either pins that family in the case or adds a frame that walks it, as with the flag arm
  below. What the batch does not move is stated with it: the eight-letter body under every
  floor (`ghp_AbCdEfGh`) prints whole on both doors in this position as it does bare — the name
  stage's NAME-BOTH-LEAK 18 — and the rows both doors mask can still differ by width (the card
  masks the cell it read as one key, the terminal the key's own span and leaves the path it
  frames readable: `AKIA…Data"` against `AKIA…ata"`, `xoxb…Data"` against
  `xoxb…def="Notes/Data"`), recorded in the Known issues below.
- The round-31 parity sweep's fourteenth batch: the folder path a quote frame holds stays
  whole. `"api_key":"MyDirectory/SomeFolderName2024"` is the same statement as
  `api_key: MyDirectory/SomeFolderName2024`, which both doors keep, but every reader that
  judges a word whole saw a quote where the tree's first name starts, declined the folder
  question and masked the member: the card printed `"api_…2024"`, spending one of the mask's
  four characters on the field's own underscore, and the terminal printed `"api…024"`,
  spending two on the frame's quotes. The frame's punctuation now comes off before the tree
  is asked (`framedFolder`), so a member, an object, an assignment and a flag read the way the
  bare label does: `"api_key":"…path…"`, `{"api_key":"…path…"}`, `api_key="…path…"`,
  `--api-key="…path…"`, `payload={"api_key":"…path…"}`, `'api_key':'…path…'` and
  `"api_key":\`…path…\`` all stay as typed on all six doors. Four sites carry the rule — the
  card's `maskKeys`, the terminal's `show()` flag arm, its `argWords` assignment branch and its
  word pass — and three more were dropped once measured inert. For the next batch to re-add them
  as they were tried: `bin/sync.mjs`'s quoted-value arm also asked `!folderTree(val)` beside
  `isKey(val)`, the card's spaced run asked `rest.some(framedMember)` beside
  `rest.some(folderTree)` (`index.mjs`), and the assignment branch's guard read
  `(!framedFolder(value) || !framedMember(w))` where it now reads `!framedMember(w)`
  (`bin/sync.mjs`). Re-adding the three together, or each one alone, leaves this batch's case
  green and the grid and the frame stage byte-identical (re-added once more on the fifteenth
  batch's tree, where that stage walks eleven frames and a name stage sits beside it: all three
  surfaces still byte-identical, both batches' cases green). Pulling each kept site
  out once is caught, though not each by the same surface: the card's word pass moves CARD-OVER
  0 -> 3, kept-alike 1287 -> 1284 and the frame stage back to kept 387 with divergent 219 on
  this batch's eight frames (kept 609 -> 567, masked 351 -> 321, divergent 162 -> 234 on the
  eleven the fifteenth batch walks, with NAME-CARD-OVER 0 -> 54 and name-kept-alike 162 -> 108
  there; a frame row counts as kept only where both doors agree, so either word site alone
  undoes the whole move), and the terminal's word pass does the same with CLI-OVER 0 -> 3 (the
  same three frame numbers, NAME-CLI-OVER 0 -> 54 and name-kept-alike 162 -> 108 there); the
  flag arm and the assignment branch moved no count on either surface as the stage then stood —
  the grid holds no flag label and no glued `name=` frame, and the eight frames held neither —
  so those two were caught by this batch's case alone: without the flag arm its flag row prints
  `--ap…024"`, and pulling the assignment branch's guard out prints `api_key="MyD…024"` on the
  member row that guard protects (`toke…024"` on the glued row is what asking that branch of the
  value rather than the cell does, two sentences on); and with the name gate out, the case's
  card row prints `AKIAIOSFODNN7EXAMPLE="Notes/2024"` with its key whole. Measured again on the
  fifteenth batch's tree the two sites do move counts, which is what adding the three frames
  bought: out with the flag arm's guard, this frame stage goes kept 609 -> 606 and divergent 162
  -> 165 and this batch's case reddens; out with the assignment branch's guard, kept 609 -> 606,
  divergent 162 -> 165, and the name stage goes name-SPAN 162 -> 198 and name-kept-alike 162 ->
  126, and both cases redden. Taking the flag term out altogether moves six frame rows the other
  way (masked 351 -> 357, divergent 162 -> 156), reddens neither batch's case and frees no
  secret on any of the three surfaces, because the dashed field branch the fifteenth batch
  widened reads the flag spelling wherever it reads the name: with the term out,
  `--api-key="AKIAIOSFODNN7EXAMPLE"` falls from the arm's `--ap…PLE"` to the branch's
  `--api-key="AKIA…MPLE"`. It does not read it wherever the arm does — the branch wants two
  letters in the name, no dot in it and no digit at its head (two letters when the value carries
  no frame: `--x="q19jry150l16"` carries one, so a single letter is enough and both trees mask
  it), and declines a name that fails any of the three — and there the term is the only reader
  left: with it out, `--x=q19jry150l16` and `--x=tkx5y0cs2vrn4bpsktexha`, the same two values
  behind `--_x=` and behind `--api-key.x=`, and `--123-key=AbCd1234+/EfGh5678+/IjKl9012==` —
  fourteen spellings, each with and without a trailing word — print whole on `arg` and `scrub`
  (28 cells over the four names, the three values and those two tails, found in review and
  listed here after reproducing every one of them; the count rides on the tail set, since a
  comma tail adds `--123-key=AbCd1234+/EfGh5678+/IjKl9012==,` and makes it 30). Those fourteen
  are a sample of the declined names, not the list: the same two tails over fifteen of them
  (`--a=`, `--k=`, `--z=`, `--A=`, `--_a=`, `--1x=`, `--9x=`, `--x9=`, `--x-=`, `--a.b=`,
  `--x.y=` beside the four above) leave 116 cells, 58 spellings, to the arm alone. So the guard
  is measured and the term is load-bearing beside the branch, not redundant with it; the two
  stages spell none of those spellings, which is registered in Known issues.

  The rule is asked only of a word that names itself (`framedMember`). Asked of a bare quoted
  value it moved the mask onto the mark in front of it: `token:"…path…"` went from
  `token:"MyD…024"` to `toke…024"`, spending the mask's leading characters on the field's own
  name, which the pinned rule forbids (found in review, reproduced here, pinned both ways).
  The name the frame reads has to be a name: `AKIAIOSFODNN7EXAMPLE="Notes/2024"` is a key with
  a path behind it, and declining the word on the path alone sent the key out whole on all six
  doors. `framedName` asks the same three questions the readers around it already ask of a
  field name (`VENDOR`, `keyRun`, the key floor), and the case now pins seven such spellings
  (found in review, reproduced here).
  Measured on the 2244-shape grid: SPAN 175 -> 172, kept-alike 1284 -> 1287, masked-alike 782
  unchanged, and the leak side unmoved (CARD-LEAK 0, CLI-LEAK 0, BOTH-LEAK 3, CLI-OVER 0,
  CARD-OVER 0, one whole secret of the 792 secret shapes on each door before and after, the
  terminal's self-disagreement still at 6). The grid walks one quoted label (`'"api_key":"'`) and
  leaves the value bare behind every other one, so a member is all the frame it can spell: no
  assignment, flag, single-quoted, CJK-marked or two-member frame is in it. The sweep now carries
  a frame stage of its own for that
  (`tools/parity-corpus.mjs`, and it is where the next batch of frame work reads its numbers; the
  fifteenth batch took it to 11 frames and 1122 shapes, so these are this batch's own reading):
  816 shapes, 8 frames x 34 values x 3 tails, kept 387 -> 423, divergent 219 -> 153, and the one
  the stage exists to watch — secrets whole on every door — 3 before and 3 after, out of 288
  secret shapes. So the rule moved 36 shapes to being kept whole and settled 66 of the
  disagreements without touching how many keys escape.
  What the frame must not buy stays masked to the same width on all six doors, on the rows the
  case pins: the numeral-led tree `"api_key":"2024/SomeFolderName"` (the shape a key cut after
  its first group has), a component carrying a digit inside it (`q19jry150l16/…`, `version1/…`),
  and a real key quoted as a value (`wJalrXUtnFEMI/K7MDENG`, `AKIA…`, a three-group `+/` run
  ending in `==`). A two-group base64 run quoted as a value (`AbCd1234+/EfGh5678`) is not among
  the pinned rows — the card keeps it whole there, a leak recorded in the Known issues below.
  What the floors inside `treeBehind` are worth is stated honestly: taking the
  numeral-led decline out of one copy or out of both moves nothing — grid, frame stage and this
  case all unchanged (the stage walks `2024/SomeFolderName` in every frame it has, eleven of them
  as of the fifteenth batch, and the decline was re-measured there: still nothing), because
  the readings that mask those shapes today catch them first — so it stays as the helper's
  definition rather than a proven
  guard, while the digit-inside-component decline does move 3 rows of the frame stage: its
  removal settles them from divergent to masked-alike, 153 -> 150 and 240 -> 243 on this batch's
  eight frames and 162 -> 159 and 351 -> 354 on the eleven the fifteenth batch walks
  (re-measured). The two-component floor is definitional — a quoted value with no slash is not a
  tree — and inside `treeBehind` it is inert then and now: with `segs.length >= 2` out of both
  copies the grid, the frame stage and the name stage print byte-identical and both cases stay
  green on the fifteenth batch's tree, as the grid, the eight frames and direct one-component
  probes (`{"token":"AbCdEfGh"}`, a sixteen- and a twenty-two-character run; called directly at
  the time, no script kept) printed the same on the two trees then. Where the bound is the
  folder readers' own it moves four grid rows: out of the card's `folderTree` (and the
  terminal's copy) the grid goes SPAN 172 -> 168 and masked-alike 782 -> 786 with the frame and
  name stages unchanged and both cases green (found in review). Not because such values go
  unmasked — the runs do come out masked, `AbCd…MnOp` and
  `tkx5…exha` on all six doors, and so does `api_key="SingleFolderName"` — but because the
  readers that mask them are the key readers, not the frame rule, so the floor moves them
  identically in or out.
  Six of the case's rows pin doors that still part, and they are recorded rather than fixed: a
  quoted value arriving as its own word differs by width (`"api_key": "MyDi…2024"` on the card
  against `"MyD…024"` in the terminal), the card prints the frame's closing quote twice behind a
  space (`token: "MyD…024""`), a numeral-led tree inside a frame stays masked on the terminal and
  not on the card, and the last three — a comma, a second member or a bracket behind the frame —
  are kept by the card while the terminal still masks the cell. The terminal's mask on those is
  the one it had at 252835e; what this batch changed is that the card stopped masking them. Two
  of the frame stage's then-eight frames are exactly those shapes with a key in the second member
  (the stage walks eleven since the fifteenth batch), and its whole-secret count is 3 before and
  3 after, so no door hands a key back in them.
  The suite's existing 200 000-character punctuation case (`a pasted-back card keeps its mask
  instead of masking around it`) caught a cost regression the first draft introduced: written as
  `X+$`, peeling a word's trailing frame backtracks once per character of a run of marks. The peel
  now finds the first and last word character by two linear scans (`frameCore`), and the cost of
  the whole rule is at parity with the commit before it: the two 200 000-character lines this
  batch's case walks (a title of `a!…!a` and a run of quotes) take 197–213 ms and 240–247 ms of
  CPU here, both doors, against 197–204 ms and 235–245 ms at 252835e (two samples per tree on one
  machine, the same order within their run-to-run drift). The new case pins that bound, and putting the
  quadratic peel back reddens it at 89551 ms of CPU (measured here). Two arbitrary bounds tried
  first (a length cap and a quote-presence bail) were dropped once the linear peel made them
  unnecessary.

### Known issues (carried to the next sweep batch, recorded here so they are not folklore)

- The card prints a two-group base64 run whole where the terminal masks it:
  `"api_key":"AbCd1234+/EfGh5678"` stays as typed on the card and prints `"api…5678"` in the
  terminal. The card's run reader splits at `+/`, so each half is 8 characters and neither
  reaches the 16-character run floor. The grid cannot see it (`VALUES` holds a three-group
  run only), so the first move is adding that class there, then fixing the card.
- With a key in the name position the two doors still differ by width on some rows
  (name-SPAN 162 of the name stage's 504 shapes): the card masks the cell it read as one
  key (`AKIA…Data"`, `xoxb…Data"`), the terminal masks the key's own vendor span and
  leaves the path it frames readable (`AKIA…ata"`, `xoxb…def="Notes/Data"`,
  `ghp_…jKl="Notes/Data"`). Both mask; the next name batch either settles the width or
  pins it.
- NAME-BOTH-LEAK 18 in the name stage: a vendor front over a body of eight alternating
  letters (`ghp_AbCdEfGh`) is under the twelve of the alternation arm and the sixteen of
  the run arm, so both doors keep it whole in the name position as they keep it bare;
  closing it would need a floor below those.
- A glued `name=value` spends mask characters on the field's own name on both doors:
  `token=MyDirectory/SomeFolderName2024` prints `toke…2024` and `api_key=…` prints `api_…2024`,
  against the rule that a field's name stays outside the mask of the value it names. The card's
  reading of `token:"MyDirectory/SomeFolderName2024"` (`toke…2024"`) is pinned in this batch's
  case as the wrong shape, not as the wanted one.
- The frame stage walks eleven frames (1122 shapes) — the three the fifteenth batch added were
  the glued `token:"…"`, the flag `--api-key="…"` and the header `x-api-key="…"` — and a
  name-side stage beside it walks the token in the name position (504 shapes); those two stages
  are the numbers the next frame or name batch reads. The batch-14 flag arm in the terminal's
  `show()` was measured apart on them: its `!framedFolder(flagVal)` guard is load-bearing (out,
  kept 609 -> 606, divergent 162 -> 165, batch 14's case red) and so is its term (out, masked
  351 -> 357, divergent 162 -> 156, no case red, no corpus secret freed) — but the term's own
  work is invisible to the stages, because the field branch the fifteenth batch widened covers
  the flag spellings the stages walk and not the ones it declines. A flag probe found in review
  and re-run for this entry (24 spellings: the four declined names, three values, the tails blank
  and " end") has 28 cells that only the arm masks: with the term out `--x=q19jry150l16` and
  `--x=tkx5y0cs2vrn4bpsktexha`, the same two values behind `--_x=` and behind `--api-key.x=`, and
  `--123-key=AbCd1234+/EfGh5678+/IjKl9012==` — fourteen spellings, each with and without a
  trailing word — print whole on `arg`/`scrub`; the branch wants two letters in the name when the
  value carries no frame, no dot and no digit at its head, and these names have none of that. The
  count is the tail set's as much as the names' (a comma tail brings it to 30) and the fourteen
  are a sample of the declined names (fifteen of them over the same values and tails leave 116
  cells to the arm). The script is not carried in the tree, so only the shapes written here are
  re-runnable from here. So the arm is a measured site without a stage count, and the next batch
  either pins the family in the case or adds a frame that walks it. Four older gaps sit beside
  it and are not this batch's — all four reproduce on the fourteenth batch's tree as they do on
  this one: some access-key ids with two other pieces ahead of them print whole on every door
  (`xoxb-sk-AKIAIOSFODNN7EX`, `sk-akia-AKIAIOSFODNN7EX`, `ghp_sk-AKIAIOSFODNN7EX`,
  `glpat-sk-AKIAIOSFODNN7EX`, `akia-sk-ASIAIOSFODNN7EX`), while other spellings of that shape
  are reached by one terminal reading on this tree (`ghp-sk-AKIAIOSFODNN7EX`,
  `xoxb_sk-AKIAIOSFODNN7EX`, `ghp-akia-AKIAIOSFODNN7EX`, `sg.sk-AKIAIOSFODNN7EX`); the card
  prints those same `--x=`, `--_x=` and `--api-key.x=` shapes whole on both trees (it masks
  `--123-key=`: `--123-key=AbCd…12==`); a single-dash `-x=q19jry150l16` is printed whole by all
  six doors; and the terminal leaves whole a flag value that ends on a mark when the name is
  declined and no value reader reaches that value inside the cell either — `--x=q19jry150l16,`,
  `--x=q19jry150l16;`, `--x=q19jry150l16*` and `--x=q19jry150l16|` print whole on `arg`/`scrub`
  where the card masks them, and `--x=q19jry150l16.` prints whole on six doors, as do `!`, `:`,
  `'`, `)`, `]`, `~`, `^`, `#` and `$` behind the same name — the marks named here are the ones
  tried. Key-likeness is not the line: `tkx5y0cs2vrn4bpsktexha` and `q19jry150l16ab` stand
  masked on six doors bare and whole on the terminal behind `--x=` with a comma, while
  `--x=Ab1Cd2Ef3Gh4Ij5K,` stays masked because a value reader does reach it there. Nor is it
  every mark behind every name: `--api-key=q19jry150l16,` and `token=q19jry150l16,` are read by
  the branch, and `--x=Ab1Cd2Ef3Gh4Ij5K,` and `--123-key=AbCd1234+/EfGh5678+/IjKl9012==,` by a
  value reader or by the arm (that last one is the cell that takes the arm-only count from 28 to
  30 above), all six doors masked. The last of the four is a leak on the terminal's side for
  `,`, `;`, `*` and `|` and on both doors for the rest named above, in a frame no stage walks:
  the first move is a tail that spells it, then each door ending the value at the mark instead
  of giving up on the word.
- The frame's punctuation is still counted as a mask character in some shapes
  (`--api-key="AKIAIOSFODNN7EXAMPLE"` prints `--ap…PLE"` on the terminal, where the frame's own
  quote is inside the mask, against `--api-key="AKIA…MPLE"` on the card), and a whole JSON object
  arriving as one word is masked end to end by the terminal while the card reads it member by
  member.
- `密钥：` as an attribute mark and `token、` as a list mark are the same question with no ruling
  yet; the sixth batch's `toke…DENG` pin stands until that decision is made.
- BOTH-LEAK 3 (the bare `K7MDENG` fragment) stays an accepted residual from the seventh batch.

- The round-31 parity sweep's thirteenth batch: the word a sentence wrote behind a key
  stays out of the mask. "token: wJalrXUtnFEMI/K7MDENG end" is a key and the sentence's
  own word, and both of the card's run readers joined the two before masking, so the
  mask's four trailing characters came from "end" and the key's own tail never appeared:
  "token: wJal…Gend" against "token: wJal…DENG end" on every other door, and
  "2024/SomeFolderName end" printed "2024…eend" beside the folder's name cut short. The
  tail is now asked as a word, not as the end of a joined string: two to six plain
  lower-case letters, with a body in front of it long enough to be a key on its own. The
  bound matters in both directions — a key's own last group ("AKIAIOSF ODNN7EXA MPLE")
  carries capitals and stays inside the mask, and a name longer than six letters
  ("Rebecca Deborah Bradford") is prose the reader never calls a key. Measured on the
  2244-shape grid: SPAN 180 -> 175, masked-alike 777 -> 782, five shapes come to six-door
  agreement and three more move to the card's correct side without reaching it, and the
  leak side is unmoved: CARD-LEAK 0, CLI-LEAK 0, BOTH-LEAK 3, one whole secret of the 792
  secret shapes on each door, CLI-OVER 0, and the terminal's self-disagreement still at 6.
  The reading lives at one site: an identical peel first went into the spaced run
  reader too, and the grid, the suite and a prose probe all came back byte-identical
  without it, so it was dropped rather than kept as insurance. A second probe is what
  kept the two bounds: widening the tail class to any length and dropping the body floor
  peeled "9012" out of "password: XyZ123456789012 authentication" and printed it whole.


- The round-31 parity sweep's twelfth batch: the terminal leaves a field's name outside
  the mask it writes. "TOKEN: AKIAIOSFODNN7EXAMPLE" came out "TOKE…MPLE" from the argument
  and the scrub alike, while the card and the pinned policy ("a field's own name stays
  outside the mask of the value it names") print the name and mask the value. Three of the
  terminal's spaced readings joined a capitalised name to the value behind its mark: the
  run reader that pairs a chain of cells, the pair reader that joins the two words either
  side of a spaced mark, and the character-cut reader whose head test only knew a lower-case
  name. The glued spelling "token=AbCdEfGh1234IjKlMnOp," was the mark cut's, which recognised
  a semicolon as a label mark and no other, and the split-hunk path that masks a hunk whole
  took the name with it in both the argument's walk and the scrub's line reader. A name is
  now a name under one bound everywhere it is asked: two to eight capital letters, its mark,
  and behind the mark a piece long enough to be the value on its own. The bound is what keeps
  a real cut joined -- "AKIAIOSFOD: NN7EXAMP: LE" is a key in three groups, and an early
  version of this change peeled its first group as a name and printed eight characters of the
  key in the clear; the pinned case that caught it is "a key cut into colon groups with a
  slash or base64 padding is masked whole". Measured on the 2244-shape grid: SPAN 194 -> 180,
  masked-alike 763 -> 777, kept-alike 1281 -> 1284, CLI-OVER 3 -> 0, and the leak side
  unmoved: CARD-LEAK 0, CLI-LEAK 0, BOTH-LEAK 3, one whole secret of the 792 secret shapes on
  each door, with the terminal's self-disagreement still at 6. Still open in this family: a
  name whose mark hangs off a blank ("TOKEN =sk_live_…") reaches the split reader with the
  blank already gone, so the terminal prints "TOKEN=…" where the card prints "TOKEN =…", and
  three of its shapes still take the name into the mask.
- The two terminal doors are also pinned against each other on the spelling whose
  blank ("TOKEN =AKIA…") the split readers fold away: the card keeps it and the
  terminal cannot, so that shape is agreed between `arg` and `scrub` rather than
  across all six. Without that second binding, each door's own name test could go
  missing and only the parity grid would notice (measured: the terminal's
  self-disagreement 6 -> 9).


- The round-31 parity sweep's eleventh batch: a card run that opens on a field's name
  masks the value, not the name. "token: AbCdEfGh1234IjKlMnOp" is a name, its mark, a
  blank and a value, and the card's joined run read the three as one key cut in pieces:
  it spent the mask's four leading characters on the name and printed "toke…MnOp" where
  every terminal door already printed "token: AbCd…MnOp". The same shape behind an
  all-capital name ("TOKEN: xoxb-123456789012-abcdef" printed "TOKE…cdef") came from the
  other spaced reader, whose label guard only recognised a lower-case name. Both now read
  it the way the pinned policy says: a name that ends in a frame mark, or is an ordinary
  capitalised word, stands outside the mask, while a head carrying key material joins.
  Measured on the 2244-shape grid: 15 shapes come to six-door agreement and 14 more move
  to the card's correct side (they now disagree with the terminal, which is the next
  batch's work), SPAN 198 -> 194, masked-alike 762 -> 763, and three shapes surface as
  CLI-OVER because the card stopped agreeing with the terminal's over-mask. The leak side
  is unmoved: CARD-LEAK 0, CLI-LEAK 0, CARD-OVER 0, BOTH-LEAK 3, one whole secret of the
  792 secret shapes on each door. Two guards were tried and dropped as measured inert:
  asking the value to look like a key on its own, and asking the name to carry no digit,
  both of which left the grid and a prose probe unchanged.
- The parity grid's own accounting, so its numbers name work rather than blanks. The card
  trims a line on its three display paths and not on `maskAll`, so a line whose label
  opens with blanks is reported as four identical strings plus two with the indent kept:
  102 shapes were counted as a card self-disagreement and 101 of the SPANs were the same
  blanks seen sideways. The grid now says which is which ("maskAll alone, display doors
  agree: 102", "101 of them differ only by a label's leading blanks") and prints the
  intra-side count split by side, with `--only card` and `--only cli` listing one side's
  self-disagreement alone. No masking behaviour changed and no class count moved.
- The gate's own comment arithmetic: it described a full Linux run as "1352 passing and
  2 skipped" against a 1355-test suite, one short of the 1353 the CI log reports
  (`test (24)`, run 51624058990). Corrected alongside this batch's floor, so the margin it
  argues for is the margin it has.

- The round-31 parity sweep's tenth batch, second part: one of our own masks keeps a field's
  glued name out of it. "token:AbCd…MnOp," is a line this tool wrote a moment ago — name
  outside, value masked — and the pass that looks for a key a display cut in two read it
  again, saw an ellipsis with key material either side, took the field's name into the mask
  and printed "toke…MnOp,". It has guards for exactly that case, but each wanted four
  characters in front of the ellipsis and nothing else, so every frame that glues a name to
  the value fell through: an ASCII ":" or "=", a full-width one, a name written in CJK. A
  name in any script now passes the guard, while a screen's own cut ("AKIAIOSF…MPLE", eight
  in front) stays that pass's business. Measured on the 2244-shape grid: the terminal's two
  doors stop disagreeing with each other on 5 of the remaining 11 shapes (SPAN 203 -> 198,
  masked-alike 757 -> 762, kept-alike 1281 unchanged), and the leak side is unmoved:
  CARD-LEAK 0, CLI-LEAK 0, BOTH-LEAK 3, one whole secret of the 792 secret shapes on each
  door. Six shapes are left and all six are the label rather than the tail: "token、" behind
  a list mark (the card masks the stretch from the name on, pinned since the seventh batch)
  and "密钥：" (a CJK name the terminal's frame reader does not recognise at all). Those two
  need a ruling on whether a field's name belongs inside a mask, not another guard.

- The round-31 parity sweep's tenth batch, first part: the terminal's fold masks the value,
  not the mark the sentence wrote behind it. "token：wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY,"
  came off the `arg` door as "token：wJal…KEY," where every other reader shows four of the
  key's own characters at the end ("token：wJal…EKEY,"): the fold had masked the span with
  the comma inside the body. It peels the mark first now and prints it behind the mask.
  Only ASCII marks are peeled — a value written in full-width characters is nobody's
  punctuation, and the first cut of this peel called it that and handed such a key back in
  the clear (two pinned cases, "（4 字符）ａａａ…" and "（8 字符）ＯＤＮＮ…"). Measured on the
  2244-shape grid, the terminal's two doors no longer disagree with each other on 10 of the
  21 shapes they did (SPAN 233 -> 203, masked-alike 727 -> 757, kept-alike 1281 unchanged),
  and the leak side is unmoved: CARD-LEAK 0, CLI-LEAK 0, BOTH-LEAK 3, one whole secret of
  the 792 secret shapes on each door as before. A floor under the peel (do not peel what
  leaves fewer than twelve characters) was dropped once it proved inert: the suite and the
  grid are identical without it, and untested insurance is not protection. Eleven shapes
  stay, all of them the label rather than the tail, and they are the next two batches.
  The suite is 1354 tests; the new case pins the ten shapes across all six doors and the
  full-width agreement — removing the peel reddens it, and widening the mark class to
  full-width characters reddens it together with the pinned full-width case.

- The round-31 parity sweep's ninth batch: a folder tree stays whole on both doors,
  whatever a reader glued beside it. "access_key_id: MyDirectory/SomeFolderName2024"
  names a folder, yet the terminal's framed join walked across its slash, read the
  two written names as one thirty-character body and masked it
  ("access_key_id: MyDi…2024") while the card kept the line — the four CLI-OVER
  shapes the grid still reported. The card over-masked the same tree the other way,
  and the grid hid it as SPAN: a field's name glued in front
  ("token: MyDirectory/SomeFolderName2024" -> "toke…2024") or the sentence's word
  behind ("MyDirectory/SomeFolderName2024 end" -> "MyDirectory/Some…4end", against
  the terminal's "MyDi…2024 end"). Both doors now ask one folder question
  (folderTree): every slash component a name a person wrote — a word, a camel run of
  words, such a name with a year glued on, or a bare year — and a component carrying
  a digit inside it ("K7MDENG", "version1", "AbCdEfGh123456") is no name, so a
  slashed secret keeps its reading. The card asks it of the body its reader had
  already built, glue and all (folderFused), at the spaced-run and the cut join; the
  terminal asks it of the run its framed join was about to mask. The two versions
  differ in one place, deliberately: the card's does not hold a numeral-led tree
  back, because a reading declined there is still asked by the word pass, which
  masks the value alone ("token: 2024/SomeFolderName end" and
  "密钥：2024/SomeFolderName end" mask to the terminal's width on all six doors),
  while on the terminal the framed join is the only reader for
  "key=2024/SomeFolderName" — dropping that condition there handed the value back
  whole, which is the red the new test shows. Measured on the 2244-shape grid:
  CLI-OVER 4 -> 0, CARD-OVER 0, SPAN 277 -> 233, kept-alike 1263 -> 1281, and the
  leak side unmoved: CARD-LEAK 0, CLI-LEAK 0, BOTH-LEAK 3 (the bare "K7MDENG"
  residual the seventh batch documented), one secret whole of the 792 secret shapes
  on three doors as before, and intra-card / intra-side counts unchanged. A separate
  probe of folder paths sharing a line with a real secret (12 secrets x 5 paths x 8
  sentence shapes, all six doors) found no value this change handed back. The suite
  is 1353 tests. Each guard here is load-bearing, shown by removal in an isolated
  copy: dropping the terminal's join test, either term of the card's spaced-run test
  (the tree among the pieces, or the tree under its glue), the card's cut-join test,
  either door's year-named arm, the card's two-capital-name arm or the terminal's
  rule that the tree open with a name turns the new six-door case red — and that
  last one reddens three older tests too, which is where the card/terminal
  asymmetry is pinned. One clause that looked natural did not: asking the card's
  spaced run about the path it read before the field's name. It changed nothing on
  the 2244-shape grid, nor across 1020 lines of paths beside a secret, so it was
  dropped instead of kept as insurance no test can spend.

- A signal that lands while a step's child is running no longer lets the next step
  spawn. The CLI blocks the event loop inside `spawnSync`, so `yieldToSignal` turns
  the loop over on a 5 ms timer and lets libuv deliver the pending SIGTERM before the
  plan continues. A timer callback resumes its `await` synchronously inside the loop's
  timer phase, and when the machine had already spent those 5 ms by the time the loop
  turned, poll — where signal callbacks are delivered — never ran: a `--force` pair
  logged the account back in and only then answered 143 (measured 2026-12-24, on a
  loaded Mac: `a SIGTERM with stdout already closed exits 143 and does not run the
  next step` went red with both steps in the fake launcher's call log, and the same
  case failed 1 of 3 runs in isolation). The pump now takes the timer and then a
  `setImmediate`, which runs in the check phase, after poll. Pinned by a test that
  forces the order rather than waiting for it: send ourselves a SIGTERM inside a
  blocking `spawnSync`, schedule the pump, spin past its 5 ms, and read the flag the
  await sees. That test is red on the old pump every time (`got=0`) and green on the
  new one, under both node and bun; it declines on Windows, whose skip allowance
  therefore moves 9 -> 10 and the passing floor's margin 13 -> 14, and Bun's Windows
  allowance 11 -> 12 (CI run 51532584290 measured the twelfth skip there; the
  allowance said 11 and failed a green suite).

- The round-31 parity sweep's eighth batch, second part: "token、2024/SomeFolderName
  end" is kept whole on the card, as the terminal keeps it. The card read the
  folder path behind the list mark as a key body in two readings: the spaced-run
  reading glued the sentence's word behind the path onto its last name
  ("2024/SomeFolderNameend") and masked from the word in front, and the cut
  reader joined the path's mixed-case name as a whole on its own. Both now ask
  the same question first (folderPath): a slash path whose components are all
  written names — a year-like numeral, a camel run of words, or a plain
  lowercase word, no digit inside a name — is a path, not a key cut by its
  slashes; a wrapped secret's slashed pieces carry digits and fail the test
  ("token=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" masks as before). Measured
  with tools/parity-corpus.mjs over the 2244 shapes (792 secrets): card
  over-masks went 1 -> 0 and kept-alike 1262 -> 1263, and two shapes that both
  doors already masked now stop where the terminal stops ("2024/SomeFolderName
  end" and the same behind "密钥：" print "2024…Name end" on every door instead
  of the card's "2024/Some…eend"), so masked-alike 695 -> 697 and spans
  279 -> 277. Leaks (0 / 0 / 3), the terminal's 4 over-masks and every other
  family are unchanged. One plugin test pins the shape and its controls; the
  per-file floor follows (805).

- The round-31 parity sweep's eighth batch, first part: a directory path behind a
  word is kept on the card as the terminal keeps it. The card's spaced-run
  reading joins a slash-led piece to the word in front of it, because a key
  wrapped at a line width breaks right before its slash ("…EfGh /56XyZ9"), and a
  directory tree is the same spelling: "Bearer /home/user/docs" lost its slashes
  inside the join and the lowercase run left over read as a key, so the card
  masked a path whole ("Bear…docs") on all three of its tails while both
  terminal readers kept it as written. A slash-led piece with three or more
  components of four letters is a path and ends the run there, which is what the
  terminal's own PATHY guards already say. A wrapped secret's piece carries
  digits and fails the count, so "token=AbCd1234EfGh5678 /IjKl9012MnOp" and
  "token=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" mask on every door as before.
  Measured with tools/parity-corpus.mjs over the 2244 shapes (792 secrets):
  card over-masks went 4 -> 1 and kept-alike 1259 -> 1262; card, terminal and
  both-door leaks (0 / 0 / 3), the terminal's 4 over-masks and the 279 spans are
  unchanged. The one shape left is "token、2024/SomeFolderName end", where three
  card readings each take the path plus the word behind it, so the guard belongs
  at the card's mask-writing points rather than in one reading — recorded as the
  batch's open item rather than patched reader by reader.

- The round-31 parity sweep's seventh batch, third part: a credential label is
  evidence for the value behind it. 129 shapes still printed a secret whole —
  128 on both doors ("token: q19jry150l16" and its families, 62 shapes;
  "token: K7MDENG" and its families, 66) and 1 on the terminal
  ("token=q19jry150l16 end"). Two holes, two fixes. The card and the terminal
  both kept a list of words with numerals out of the random-run arm (LISTY),
  and read "q19jry150l16" as that list because its groups end in digits — but
  a list's pieces have to read as words, and this one's (q, jry, l) carry no
  vowel a word would; "file1file2file3" and "hello1234567890" stay lists. The
  run is now asked with its pieces, and the bare shape masks on both doors.
  "K7MDENG" is seven characters, and no bare seven-character id can be told
  from a product code, so its floor stays; behind "token=", "Bearer " or
  "密钥：" the label is the evidence the run lacks. A new arm on both doors
  masks the value alone in that case, and the card speaks the terminal's short
  mask form ("（7 字符）") so both doors print one string. The shape floors
  still hold: a field's name needs a mark before its value, a blank alone is a
  separator only behind "Bearer", and letters-only bodies, digit runs and
  vowel-carrying words stay ("token: version1", "token: 1234567890"). A value
  whose key goes on past the mark belongs to the join readers, which mask the
  whole cut key ("token=123e4567-e89b-12d3-a456-426614174000" prints
  "token=123e…4000"). Measured with tools/parity-corpus.mjs over the 2244
  shapes (792 secrets): card leaks 0, terminal leaks 1 -> 0, both-door leaks
  128 -> 3, spans 292 -> 279, masked-alike 556 -> 695; kept-alike 1259 and the
  two over-mask counts (4 / 4) unchanged. 3 shapes still print a secret whole
  on both doors — the bare "K7MDENG" behind no label at all, where neither
  door has evidence and both agree to keep it.

- The round-31 parity sweep's seventh batch, second part: a full-width cut mark
  and a spaced equals peel a field name on both doors. Both doors already read
  the full-width label marks (`＝`, `（`) as field-name marks between name and
  value, but neither door's cut-mark set carried them. On the card,
  "token＝wJalrXUtnFEMI/K7MDENG" was not cut at the mark at all and printed
  whole ("token＝wJal…DENG" now, all four card readers and both terminal
  readers alike). On the terminal, a name behind `＝`/`（` was read through to
  the word's end and ate a vendor front ("token＝ghp_AbCdEfGhIjKl" printed
  "toke…IjKl"; now "token＝ghp_…IjKl" on both doors). On the card,
  "TOKEN =wJalrXUtnFEMI/K7MDENG" left the `=` inside the body (the walk after
  a field name took `=` as key alphabet), so the body was asked as a bare word
  and printed whole; a leading `=` is now a frame mark like `:`, and the card
  prints "TOKEN =wJal…DENG" as the terminal already did. Measured with
  tools/parity-corpus.mjs over the 2244 shapes (792 secrets): card leaks went
  9 -> 0, terminal over-masks 6 -> 4 (two kept paths behind a full-width mark
  or a spaced equals now mask the same on every door), spans 292, masked-alike
  556, kept-alike 1259 and card over-masks 4 unchanged. 129 shapes still print
  a secret whole on at least one door: 1 on the terminal ("token=q19jry150l16
  end") and 128 on both.

- The round-31 parity sweep's seventh batch: a field's name glued to its value
  by a cut mark masks as the card masks it. The card's stretch reader peels a
  field name at the mark it is written with and asks the value alone
  (`maskSepStretch`'s LABEL_MARKS reading), and at a list mark it masks the
  whole stretch from the name on ("toke…DENG"). The terminal's copy joined the
  name to the value and asked the join, so the name's letters raised the vowel
  share over the run's own floor and the value went out whole while both doors
  of the card masked it. Measured on the parity corpus, 9 shapes were that
  leak — "token;tkx5y0cs2vrn4bpsktexha" and "token、tkx5y0cs2vrn4bpsktexha" in
  each of its three tails — and 3 more printed the same key at different spans
  ("token;AbCdEfGh1234IjKlMnOp", the card peeling its name, the terminal
  masking from the word's start). The terminal's stretch reader now peels a
  name behind a semicolon and asks the value isKey, and at a list mark it asks
  the joined piece the card's bare question — a key word by word, or one run
  long enough to be a key's own, which is how "token、wJalrXUtnFEMI/K7MDENG"
  joins to a run of 18 mixed-case characters. A vendor front on a body that
  reaches none of the front's floors is the card's to keep
  ("token;ghp_AbCdEf12" stays whole there), so the peeled value is not asked
  isKey's own vendor arm. Measured with tools/parity-corpus.mjs over the 2244
  shapes (792 secrets): 9 went from the terminal printing a secret whole to
  masked alike, 3 more from a span difference to masked alike, and 1259
  kept-alike shapes, 4 card over-masks and 10 terminal over-masks are the same
  shapes they were. 138 shapes still print a secret whole on at least one
  door: 9 on the card (a full-width `＝` or `（` frame the card does not peel
  at), 1 on the terminal, 128 on both (values whose only evidence is the
  label beside them).

- The round-31 parity sweep's sixth batch: a vendor front's short body is key
  material on both doors. The card's vendor reading and the terminal's both ask
  a body behind the front three floors - one unbroken piece of 16+, 20+ of key
  alphabet in three pieces with a numeral, or 12+ as a single piece mixing both
  cases with a numeral - and a body that reached none of them was printed whole
  whatever stood in front of it. Three real shapes are like that: an access-key
  id copied with its tail cut ("AKIAIOSFODNN7EX" is fifteen characters, the full
  id twenty), a token whose body is letters alone ("ghp_AbCdEfGhIjKl" carries no
  numeral, so no arm saw it), and a value whose only long run is its number
  ("xoxb-123456789012-abcdef", the shape Slack writes, with two pieces under
  every floor). Measured on the parity corpus, 210 of its 2244 shapes were these
  values printed whole on both doors. The two readings now share three more arms:
  twelve or more characters that alternate case with no run of three either way,
  eleven or more digits, or AKIA/ASIA/AIDA with eleven more of capitals and
  digits, and a front a copy glued behind other front's letters ("skghp_…") is
  reached inside the word on the terminal as it always was on the card - through
  letters only, never through a frame's mark, which moved the terminal's mask off
  the span the card masks. A name behind the same front keeps its words
  ("sk-anti-fraud-review-team", "ghp_management_console", "xoxb-slack-bot-token"
  each carry a lower-case run of three). "ms-" is asked the two new body
  questions like any other front: it is ModelScope's own, and the terminal had
  already masked "ms-AbCdEfGhIjKl" and "ms-202612231200" through its other
  readings while the card printed them whole. Measured with
  tools/parity-corpus.mjs over the 2244 shapes (792 secrets): 125 went to masked
  alike, and 34 more went from printing the secret to masking it on both doors at
  different spans (a card that reaches back into its own label, a terminal that
  masks from the word's start instead of the front's) - the span family, recorded
  below. 147 shapes still print a secret whole on at least one door: 9 on the
  card, 10 on the terminal, 128 on both. Nothing the corpus asks to keep is now
  masked: the two over-mask counts are unchanged (4 on the card, 10 on the
  terminal), and its 1259 kept-alike shapes are the same 1259.

- The round-31 parity sweep's fifth batch: a vendor-fronted token in a cut
  stretch masks on the terminal as it does on the card. The card's stretch
  reader masks a stretch whose value a vendor front leads when the body reads
  as key material (a digit in a printable run, an 11+ hex run), and the same
  front behind a field's name a cut mark glued on ("token;xoxb-…",
  "token=xoxb-…,"); the terminal's copy had only the ms- and the all-capitals
  arms, so a lower-case fronted token with a digit run went out whole while
  the card masked it ("xoxb-123456789012-abcdef," printed whole on arg and
  scrub, "xoxb…cdef," on the card; 35 of the parity corpus's 2244 shapes were
  this value). The terminal's stretch reader now asks the card's two questions
  - a vendor front leading the stretch, and a vendor front inside it behind
  the name it peels - and keeps the sentence's trailing mark after a masked
  stretch as the card does (a comma, a semicolon: a masked "AKIA…MPLE" lost
  its comma on the terminal and kept it on the card). Measured with
  tools/parity-corpus.mjs over the 2244 label, value and tail shapes (792
  secrets): 31 fewer shapes the terminal prints a secret whole, 25 fewer
  span-only differences, 56 more masked alike, no card number changed. The
  trade the card's rule already made is now the terminal's too: a word behind
  "sk-" carrying a digit ("sk-learn-2024-10-01,", "sk-preset-20261031,") is
  key material to the card's question, and both doors mask it; with no cut
  mark in the stretch both still keep the word. What is left of this family
  is recorded rather than fixed: the terminal's folded-span reader still
  masks a full-width-labelled stretch with the trailing comma inside its mask
  ("token：xoxb…def," against the card's "token：xoxb…cdef,"), the card masks
  a stretch whole where its vendor-body question misses a front that carries
  its own separator ("token;sk_live_AbCdEfGh1234" now keeps its name on the
  terminal), and a value behind a space-separated ASCII label is still read
  only when a cut mark follows ("TOKEN: xoxb-…" and "access_key_id: xoxb-…,"
  without one, both of which the sixth batch below reads).
- The round-31 parity sweep's fourth batch: a secret behind a full-width label
  mark masks on the terminal as it does on the card. Both doors keep a field's
  name outside the mask of the value it names ("token:AKIAIOSFODNN7EXAMPLE"),
  but every table that says where a value starts named the ASCII marks only, so
  the Chinese spelling of one was no label: "token：wJalrXUtnFEMI/K7MDENG"
  printed the AWS pair whole from the terminal's two doors, and the card masked
  it from inside the name ("toke…DENG" printed) because a
  full-width colon is a cut mark there and its stretch ran across it. The
  terminal's frame, grid and masked-name tables now admit "： ， ； ＝ （ ［ ｛"
  and the ASCII ";", and the card's cut-stretch reader peels a field's name the
  way its vendor-front rule already does, so a line written with either twin
  masks the same on all six doors. A mark is a boundary here, never part of a
  key: no full-width form is in the key alphabet, so admitting one cannot cut a
  key's own text. Measured with tools/parity-corpus.mjs over 2244 label, value
  and tail shapes (792 of them secrets): 32 fewer shapes the terminal prints a
  secret whole, no shape the card newly prints whole, 9 fewer card false masks
  against 4 more terminal ones - the last are the folder pairs behind a label,
  which the terminal already masks behind an ASCII one. What is left of this
  family is recorded rather than fixed: the card still takes a name into the
  mask for a value front-led in one word ("token：sk_live_AbCdEfGh1234"), and
  the terminal still masks from inside the label where the name ends a word
  ("akia： AKIAIOSFODNN7EXAMPLE"); both are pinned in the tests as divergences.
- The round-31 parity sweep's third batch: a secret cut once by its own slash
  masks on the card as it does in the terminal. "wJalrXUtnFEMI/K7MDENG" is an
  AWS secret's first two pieces, 13 characters and 7; the card's slash reading
  asked two pieces of 12+ that mix cases, so neither half reached it and the
  pair printed whole on all four card doors while the terminal masked it. The
  card now asks the terminal's cut reading of such a pair — each piece letters
  and digits rather than a folder's word, the join carrying a numeral and a run
  long enough to be a key's body — and keeps what that reading keeps: a Windows
  path's backslash, a folder in front of a key's run ("src/AbCdEfGh123456"), a
  page of lowercase pieces the terminal's runs-off reading leaves
  ("v1/tkx5y0cs2vrn4bpsktexha"), a prose head whose every piece is prose
  ("version1/wJalrXUtnFEMI"), and a pair of two written names behind a frame
  ("key=wJalrXUtnFEMI/version1", which is the frame's case and not the cut one).
  The reading answers only for a word the text wrote: a body the run reading
  glued together ("PUT /v1/objects/src/…" joined to "PUTv1/objectssrcAbCd")
  keeps the span that reading made, as on the terminal. Measured over 20808
  framed shapes and 6000 sentence shapes: 1104 and 275 more the card masks with
  the terminal that it had left, and none it masks alone.
- The publish gate's floors follow the suite (1346 tests, per file
  800/516/8/22).
- The terminal's own interrupted-`--force` fixture raced its runner: the step's
  child slept a fixed three seconds, so a starved CI machine woke the poll that
  waits for the first call after that child had finished, the signal landed
  inside the next step's child (where `spawnSync` cannot be interrupted) and the
  login had run by the time the handler spoke. The child now waits on a file the
  test opens after the signal is in flight, so the interruption always lands in
  the window the handler exists for. Test only; the tool's behaviour is
  unchanged, and dropping the handler's `signalled` record still turns it red.
- The round-31 parity sweep's second batch: the two doors read a cut the same
  way again. On the card a key cut by a wide blank run ("AKIAIOSF
  ODNN7EXAMPLE" in a column layout), by a display's math mark (the minus
  U+2212, the asterisk operator U+2217, the low asterisk U+204E, the
  four-dot punctuation U+2055, the full-width and ASCII asterisks) or by an
  astral mark standing as its own word between blanks is masked whole, as on
  the terminal; the terminal's run now counts its gap in characters, so one
  astral mark in the gap no longer breaks the join. A value written half in
  ASCII and half in full width ("AKIAIOSF ＯＤＮＮ７ＥＸＡＭＰＬＥ", a vendor
  key followed by its full-width tail) is read as the span the terminal's
  folded reading takes, and the mask keeps the value's own ends as typed. On
  the terminal a vendor front cut by spaces ("glpat-AbCdEfGh IjKl
  MnOpQrStUvWx") is read without a digit, a base64 value cut by " /" seams is
  masked from its first segment instead of leaving the head printed beside
  the tail cells, and a quoted list joining to one key ('key: "ms-aaaa",
  "1111-b", "2222-cccc", "3333-dddd"') is masked whole. A key cut into two
  quoted pieces is masked whole on the card as it was on the terminal: the
  card took the second piece on its own and left the first printed.

- Round-31 audit, group 3 (the false-positive readings):
  - A value written in groups whose head is not a vendor front but joins the
    rest into a key ("ms_abcdef 12345678 90abcd ef12", one key when written
    together) is masked whole on both doors; the head's nine characters
    printed beside the mask on every exit. A name in front ("token 12345678
    90abcd ef12", "token: …") still prints.
  - A JSON log line ('{"level":"info","time":1734566400000,"msg":"check-in
    ok"}') is left readable again: the compact digest reading joined the
    line's own words and numbers into one 32+ character body and masked the
    whole line on every exit. Structure punctuation (a quote, a comma, a
    brace, a semicolon) is no key-separator; a key written in JSON is still
    masked.
  - A constant's name with a number at its tail ("DEFAULT_TIMEOUT 30000",
    "CHECKIN_BUDGET_MS 25", "DEFAULT_TIMEOUT30000") is left readable on both
    doors: it read as a key cut into underscore groups. A key whose groups
    carry no spelled words ("AKIAIOSF_ODNN7EXAMPLE") keeps its mask.
  - A value that is a whole key masks where it stands, not with the field
    after it: a JSON line's request id ('{"request_id":"3f2b1c4d5e6f7a8b",
    "status":200}') came out with the next field's name inside the mask on
    both doors. A list of cut groups ("AKIA", "IOSF", ...) is still one key.
  - A quoted list whose every piece is a written name ('["status200",
    "retryFalse", "codeENOENT"]') and a comma row of model names
    ("Qwen3-Max, Qwen3-Coder, DeepSeek-V3") stay readable on both doors: the
    case flips at their joins are what a key's alternation looks like, and
    the readings joined them into one mask.
  - A field's own name stays outside its value's mask: a header name carrying
    a digit ("Content-MD5: 5d8cc72b7c0f6d5f" came out "Cont…6d5f"), a JSON
    field ('{"api_key":"AKIAIOSFODNN7EXAMPLE"}' lost its name), a dashed flag
    and a quoted value behind a label are read as the name and its value, not
    as one key.
  - A header line's date and an error line's prose stay readable: "ETag:
    W/\"5d8cc72b7c0f6d5f\"; Last-Modified: Mon, 01 Jan 2024 00:00:00 GMT"
    masks the digest alone (the card read the whole line into one mask), and
    '{"msg":"failed","err":"connect ECONNREFUSED 127.0.0.1:443"}' keeps its
    words: a frame's carried fragment that spells a plain word names a value
    that begins with prose.
  - A mailto: URI is text, not a key cut by its separators: the compact
    reading joined the line's own words into one body and masked it whole.
  - A page of short lines ("aa bb 0", "aa bb 1" in a subprocess's error) is
    not one key across its line breaks: a wrapped key's continuation is a
    piece of the key, and a page of three-word lines is no continuation.
  - A key cut by a hyphen bullet (U+2043), a reversed semicolon (U+204F), a
    low macron (U+02CD) or a heavy equals sign (U+1F7F0) still masks on every
    door: the run's mark class covered the common typographic separators, not
    these.
  - A vendor front the display cut across a space ("github_pa t_…", "sk_liv
    e_…") is one key on both doors: the terminal masked only the second word
    and the card read the front as a frame.
  - A field whose own name spells a vendor front ("akia: AKIA…") is a label:
    its name prints and the mask covers the value, as the terminal read it
    already. And a value behind a label is judged by its own body — the front
    it carries is the marker, not key material — so "abcdef12:
    ghp_AbCdEfGhIjKl" (a twelve-character body) prints whole on the card as
    it does on the terminal, while a body that carries a numeral or reaches a
    key's length without its front still masks.
  - A vendor key cut once by a space at the front's own short length
    ("ms-vqmjh75qa 651i", sixteen characters joined) masks on the card as it
    does on the terminal: the run floor asked twenty, and the ModelScope
    head's eleven characters are not always what follows the front. The body
    after the front has to be a key's own alphabet with a numeral and no
    spoken word in it, so "sk-preset-20261031 is a provider id" and
    "ms-cli 2026.11.9" stay readable.

- Round-31 audit, group 4 (the pages that were quadratic):
  - A page of name=value pairs ("A=1 B=2 C=3 " repeated) is read in linear
    time: 2 KB took 12 s of cpu on scrub and 24 KB 75 s, because the framed
    join re-read the growing body at every word. A key's own "=" is padding
    at its end, so a stem that spells a name=value pair can never extend a
    key, and the walk ends there.
  - A page of comma prose is read in linear time: maskAll took 6 s of cpu on
    20 KB and did not finish 80 KB, because the cross-line guard built the
    page's whole tail at every stretch. The window is fixed, and the
    continuation token behind it is still read to its own end.

- Round-31 audit, group 5 (the gate and the docs):
  - the round-30 cut floors get tests of their own: a label ending on its
    colon is no cut's head on either door, two vendor fronts round a mark are
    two values rather than one key, a key-material tail after a chain stays
    with its mask, and a gap of nothing but an invisible mark is no cut
    between two values
  - the passing floor's margin covers one platform's own skips (a Windows
    node run spends 13; the margin was 9), and a gate test holds the margin
    to it
  - the gate scans the repository root for test-named files node --test
    collects, and knows the TS spellings; a packed source's bare import, a
    runtime createRequire and a computed import fail the tarball check
    instead of passing as relative-only misses
  - the ticking marker is read at its last occurrence, as the shifted marker
    already was; the CI bun job reads the summary's counts and skips instead
    of only the exit code
  - a ledger nested past the walk's bound is refused instead of settling the
    day as empty; a day whose only row is a known spend is not called
    unrecognized; a read-back that never saw the file says so rather than
    claiming the file vanished; a bare "--" ends the CLI's options; the help
    names the argv exposure of --to-preset; the docs' ledger page caps and
    the leak floor match the code

- A run interrupted between two magpie steps (SIGINT/SIGTERM) no longer goes
  on to the next step: the plan stops at the interruption, and the exit code
  is the signal's (143), not the success of a run that never finished.
- A first `--force` login no longer refuses because another provider's sign-in
  sits in `plugin-auth.json` in its own shape (magpie saves what a plugin
  gives it, so that entry need not carry OpenCode's `type`). What still
  refuses the run: our id nested under another key, or a value that is not an
  entry at all.
- `--force` checks the store and the program's identity right before each
  spawn instead of once between the two steps, so an account signed in or a
  launcher swapped in that window is caught.
- A preset key or a plugin token past the length the plugin can send
  (4096 characters) is refused before anything is written, in both
  directions.
- `--from` no longer picks a row that merely declares `preset: modelscope`
  while its chat points at a third party (its key would be logged into the
  plugin and sent to modelscope.cn). A named row's chat must be ours, or the
  row has no chat at all; an http row on our host is still ours to read, and
  `--to-preset` still refuses to write into one.
- A key cut into groups by any punctuation mark — the compatibility dashes
  and invisible blocks included, the typographic ones now too — is masked on
  both doors in every shape the sweep covers: one character a cell, groups of
  four, uneven groups, groups spaced with blanks, and all of it behind a
  field's name (`token=…`), which stays outside the mask. A run of
  capitalised words behind a field that names no credential stays prose.
- The spaced-cut chains on both doors now read the same wide mark class the
  grid does: a key cut into uneven groups by a typographic dash, a paste's
  compatibility form, a full-width or astral mark between the groups is
  masked whole on the card, in the host log line and on the terminal. The
  mask spans the value, not a part of it: a vendor-fronted cut behind a
  prose word is masked from its front to its end (the round-30 follow-up
  review measured "HTTP ghp_…" leaving the value's middle raw), a value's
  own vendor head ("AKIA IOSFODN ‐ …") joins the mask instead of being
  printed beside it, a field's name (`token=`) stays printed, a value whose
  tail is another blank-joined cell is handed back to the space readers
  whole rather than half-masked with the tail raw, and the sentence's full
  stop behind the mask prints once. A source constant with underscore
  groups ("HTTP_STATUS : VERSION_2 : MAX_SIZE") is a word, not a grid: a
  list of them stays readable on both doors, and a 32 KiB page of them is
  read once instead of walked from every mark (4.5 s of CPU on the card and
  2.7 s on the terminal before the fix measured against HEAD's 0.3 s; the
  reading is back at HEAD's cost). On the terminal a nine-unit blank gap is
  a gap again (a folded key behind an indented line break printed whole), a
  mark the word split counts as whitespace (U+FEFF, U+2028, U+2029) is the
  space readers' own rather than a cut spelling, the mark step-over keeps
  the span's 96-character bound (a three-hundred-character constant behind
  a mark was asked as a key), and the caps join measures its gap in
  characters, not UTF-16 units, so one astral mark in the gap no longer
  breaks the join. The wider class keeps the reading's established
  tradeoff — a key-shaped pair such as "GMT+8 ‐ Qwen3-Coder" is masked on
  the card as the en-dash spelling already was — while a capitalised-word
  list behind a field that names no credential stays prose.
- The residual shapes the round-30 corpus sweep left open are closed. On the
  terminal a framed value is masked at every occurrence in the line, not the
  first one a scan reaches (a list of three whole keys printed its last two
  raw). The card's spaced gap accepts a mark run the next group's own leading
  hyphen continues, so a UUID dilated with blanks masks like the same line
  without the hyphen. On the terminal a quoted list's comma is read as a cut
  spelling rather than a frame, so `("AKIAIOSF", "AKIAIOSFODNN7EXA")` and a
  key split across three quoted items mask whole, bounded to a list of short
  cells whose far side is a key piece — an order-number list and a
  `["Qwen3-Max", "Qwen3-Coder"]` pair stay printed, and one value per item
  keeps one mask per value. Two vendor-fronted cells beside one another join
  as one key only when each is a key on its own, so a fronted fragment
  printed ahead of its key no longer pulls a second, unrelated front into the
  same mask.
- The ledger reader follows the site a walk switched to, a day crossing
  Beijing midnight reports what its touch granted on the day it touched for,
  a ledger wrapped twice (`data.result.page.records`) fails the read instead
  of settling an empty day, and `windowOf(null)` is the default window.
- The publish gate sees a test file nested under `test/` or named `.js`,
  `.cjs`; its floors follow the suite (1312 tests, per file 772/512/8/20);
  a packed source's relative template import (`import(\`./${name}.mjs\`)`)
  is refused instead of skipped; the clock markers are read at their last
  occurrence.

### Added

- `docs/` manual, split out of the README; the README is now the landing page.
- `AGENTS.md` with the repository's commands, boundaries, masking contract,
  and file map.
- Connection-string password masking (`scheme://user:password@host`) and
  `PASSWORD=`/`PASSWD=` assignment masking.
- Both directions re-read `plugin-auth.json` (and, for `--to-plugin`,
  `providers.json`) immediately before the magpie commands run, and refuse
  with one line and exit 1 when the plan's premise moved since the snapshot:
  an account signed in or out, a re-login that killed the planned token, an
  unreadable or non-object store, a preset key edited since (the login would
  send the old one), an account re-probed as international (a `--to-preset`
  write of an INTL token would not work), or entries magpie cannot read as
  sign-ins. The planned `plugin logout` signs out every account of the
  provider, and the read-back cannot see a race that removed one, so the
  check happens before anything runs.
- A 401 whose key is spelled like a URL or a path says so first (`填的像是
  地址或路径，不是令牌`), ahead of the expired/invalid wording.

- A compatibility dash (U+FF0D and the other dash punctuation) or an
  invisible block (U+2065 and its neighbours) between a key's pieces no longer
  splits it: the card and the CLI mask the joined value whole.
- The CLI refuses a program that was absent at its identity check instead of
  running a file another process created there in the meantime, and `--force`
  stops between its logout and login when the store changed, became unreadable
  or gained an account in that window.
- The sign-in file may hold other providers' entries when the first
  `--to-plugin` login runs; only a changed shape is a drift.
- The card names an account from a sign-in whose `accountId` getter throws
  instead of failing the card, and a write queued behind another hook's set
  no longer holds this hook past its budget.
- The publish gate reads static template-literal imports, refuses a test file
  outside its named suite, holds bun to the exact suite total, and the shifted
  clock probe prints the day the plugin's own reading makes of the shift.

### Changed

- The card's check-in hint uses the moment the day was read at: at the
  midnight edge it paired yesterday's day with the new minute and printed
  yesterday's target for today.
- The nickname cooldown and the afternoon deferral compare on the monotonic
  clock the budget already uses, so a wall-clock rollback extends neither.
- Two terminal timing guards read CPU time like the rest of the suite
  (`Date.now` is ticked a second per read in the ticking-clock run).
- The publish gate's Bun skip allowance follows the platform (macOS 3, Linux
  5, Windows 10), and a failing gate exits through `process.exitCode` so the
  mode output is no longer truncated on a pipe; the linear-time masking guard
  takes the best of three runs per size.
- A provider is matched by its chat's `https` scheme; the engine reads the
  card's and the CLI's echoed-escape rules from one shape, kept in step.

- A usage poll with nothing to write back (no new name, no INTL site the
  sign-in does not already carry, no site to clear) no longer re-reads the
  host's sign-in store: the re-read takes the store's lock, and it was paid on
  every ask only to learn there was nothing to write. The INTL arm fired on
  every international poll, so that account paid the lock on every ask.
- The day walk checks a page's total at the merge point, before the page's new
  rows are pushed: for a page with new rows the loop's own next pass re-decides
  the day from the pushed count, and the branch the check exists for is the
  page that adds nothing (every row already known), whose ending reads
  `complete` off the day's proof. That page is the one a total still counting
  rows has to reopen.
- A run of control or invisible characters with nothing key-shaped after it is
  read in one pass. The glued-run reader's head arm restarted its scan inside
  the lookahead's check at every position, so 20,000 zero-width spaces took
  11.6 s of cpu in the card's masking and 23.4 s in the CLI's scrub — quadratic
  in the run, against a CLI that reads up to 16 MiB of child output. Anchored to
  the run's first character the same input takes milliseconds, and the output is
  byte-identical.
- The CLI says one refusal for an unreadable `plugin-auth.json` shape from
  one place, not two spellings of the same words, and the launcher-following
  note now says what the code does (unresolved and refused, not followed).
- The terminal masks a base64 body with `+` or `=` past the shape readers'
  bound whole, instead of masking only its first part.
- A long lowercase run with no word's vowel share is treated as a key.
- A page of one-character middot pieces, slash cells or key-shaped cells
  (`a·b·…`, `a/1/…`, `AbCd1234/…`) is read in linear time: the word walk
  reads at most 4 096 pieces, a run of key characters is probed once instead
  of once per position, and words of one or two characters pass the word pass
  by. A 4 MB page of these shapes dropped from 26–38 s of cpu to 5–11 s.
- A page of glued queries (`abcdefg&amp;` repeated) is read in linear time:
  the grid walk's query-tail test scanned to the line end from every cell and
  re-sliced the rest of the line each time, and 94 KB took 5.4 s of cpu. The
  tail test reads a bounded prefix now, and the answer is the same — its
  pattern is anchored at the `&`, not at a line end.
- A child that closes its stdin early (EPIPE) no longer reads as "跑不动"
  on the CLI: the exit status it still answered is the answer, and the
  read-back after the run says whether the write landed.
- README install, accounts, check-in, privacy, scope, and troubleshooting
  details now live in `docs/`.
- The card's run walk keeps its per-piece verdicts as pieces are read
  (`wordyRun`): the question re-scanned every piece of the growing run at
  every step, and once the walk's cap moved to a key's length an 8 KB page
  of id-like lines (`abcdef12` a line) cost 3.4 s of cpu, 2.1 s of it in
  those scans. The page reads in about a second now (it is the failure-page
  shape the join readings cannot mask and must read through), and the same
  verdicts are answered identically — a run of capitalised-word pieces is
  still the text's own.

- The manual now matches the code where it did not: the check-in guide's
  `done` row and flow chart (a day whose touch finds a grant it did not have
  answers `claimed` with the growth, and an already-claimed day with an
  unknown nickname touches once to read the name), the scope page's request
  count for that day, the card's claim-time hint (it lasts until the target
  minute, not until the grant lands), the risk page's site and call counts
  (the first probe of an account with no recorded site goes to modelscope.cn,
  and an unsettled day is touched again on the host's retries), the credits
  exception's wording ("nothing to claim"), the nickname's first write (the
  first ask after the window opens), the XDG folder note (only an absolute
  `$XDG_CONFIG_HOME` counts, and the snippet ignores a relative one), and the
  window-config pointer (the check-in guide, not the install guide).

- A test now pins the card's one-width colon-grid rule: a timestamp-and-hash
  pair with unequal groups is not a display cut and stays as written
  (`1701234567890:abcdef123456` was masked whole with the rule removed).
  The equal-width digest through the same reading keeps its mask.

- A one-bound window (`"09:00"`, `["09:00"]`) claims at that minute: both
  bounds read as the same instant and `plan()` targets it. It used to be an
  unusable value and fell back to the default 08:30–10:00 with nothing said.
- A window the 23:00 cap truncates onto its own start (`["23:00", "23:30"]`)
  claims at 23:00, the same answer a single `"23:00"` gets. It used to fall
  back to the morning default, claiming at a time the user never named.
- `--status` exits 1 when the plan would run (or is refused) and 0 when
  there is nothing to do, so a script can ask without parsing the text; a
  bare run without a direction only reports — exit 0 when the plan is
  runnable or there is nothing to do, and 1 when the plan is refused.
- `engines.node` is now `>=18.19` (was `>=18.13`): 18.13/18.14's TAP reader
  throws on a test name with Chinese in it, and 18.15–18.18's runner does not
  exit past a referenced `setInterval` — both reproduced on the 18.x line,
  see `CONTRIBUTING.md`.

### Fixed

- An echo of the key written one character at a time — numeric entities
  (`&#109;`), `m` escapes or percent-encodings (`%6d`) — is masked
  whole. The echo reader compared the text as written, so "&", "#", the
  digits and ";" were other characters and the entire key reached the card;
  both doors now match the decoded characters over the span each escape is
  written in. The reader also skips a code point's leading zeros
  (`&#x0000006d;`), reads one nesting layer (`&#38;#109;`, `%256d`) and
  JavaScript's `\xHH` spelling, so a scrubber that encoded the escape itself
  no longer leaves the key decodable.
- A connection string whose password carries an `@` (`app:S3cr3tP@ssw0rd@db`)
  is one value: the password arm stopped at the first `@` and printed the
  rest of the password beside a mask of its front.
- A ledger stamp with trailing whitespace or a CRLF line ending still names
  its day, and a fractional second (`…09:13:40.123`) still names the second:
  the space arm took a bare CR only, and a dropped row settled the day as
  unclaimed while the countdown read the same field as no time at all.
- A `msmoli.json` written as UTF-16LE or UTF-16BE with its BOM (Notepad and
  Windows PowerShell 5.1's `Out-File`) is read instead of silently replaced
  by the default window; a home that is set but not absolute is no home, as
  the empty one; the 4 MiB ceiling is enforced on the bytes read, not only on
  the `fstat` snapshot.
- A `plugin-auth.json` or `msmoli.json` that is a dangling symlink is "there
  and unreadable", not absent: the CLI no longer plans a login that would
  write through the link's place, and the plugin no longer invents the
  default window.
- A provider chat that is not `https` on the built-in host is not a
  `--to-preset` target, and neither is a row copied from the preset and
  pointed at another host (it keeps `preset: "modelscope"`), so the token is
  not written into a chat that would carry it in clear text. A trailing-dot
  FQDN is the same host and is recognised.
- A single `"24:00"` check-in window claims at the documented 23:00 cap
  instead of falling back to 08:30–10:00 at a time the user never named.
- A host fetch whose `body` is not a Web stream, whose answer comes from
  another origin, or that ignores its abort signal is answered in Chinese
  ("响应无法读取", "遇到了重定向", the timeout); an abandoned request's body
  is cancelled instead of streaming into a host nobody holds.
- Two write-backs for the same token are serialized, so the check-in's name
  and the usage poll's site no longer overwrite each other from stale reads.
- A CLI whose home lookup throws (win32 with the home variables empty) reads
  no home instead of failing before `--help`; a single-24:00 window is read
  as above. The gate's Linux count comment is current again (1256 + 2).
- A ledger timestamp carrying a zone suffix (`2026-12-15 08:00:00+08:00`,
  `…Z`, `…+0800`) or ending in a CR names its day. The `T` spelling already
  accepted the zone; the space spelling — the site's own shape — did not, so
  a grant that really was today's read as no day at all: the check-in said
  "no credit landed today" and touched `login/info` for an account that had
  already claimed.
- A page whose `total` is spelled as a plain integer string (`"60"`) is the
  number it spells, not a contradicted ledger. The string was dropped with
  its whole page and the day answered "账单读取不完整" on every ask for a
  full-page account, while a numeric total ended the day normally. Anything
  else of another type (`"60.0"`, 5.5) is still the contradiction, and
  amount and balance already took decimal strings.
- A check-in window written `"ＯＦＦ"` (the full-width letters a Chinese IME
  produces) is read as "off", and a one-element list holding the whole
  window (`["13:00-15:00"]`) is read as the string spelling. Both used to
  fall back to the default window, claiming at a time the user never named.
  An end written `24:00` is midnight and is capped at 23:00 like any other
  end past it.
- A launcher saved with CRLF line endings is followed like its LF twin. Its
  usage here-document never matched its own end word, the `exec` line after
  it was swallowed as body text, and the run was refused ("包装脚本") where
  the identical script in LF runs.
- A response object with neither `body` nor `text()` (a host-injected
  fetch) is answered "响应无法读取" instead of the internal English
  `res.text is not a function`.
- With `HOME` set but empty, the config path is no longer a relative
  `.config/magpie/msmoli.json` resolved against magpie's working folder:
  there is no config file to read, the same way the CLI refuses a relative
  home. On Windows the home lookup throws when the variables are empty; a
  lookup that cannot answer is read as no home too.
- The ledger and the balance are read in the key case the envelope already
  accepts: a body that spells its keys `Records`/`Total` (the login layer
  answers in Pascal case) read as an empty ledger, the card said "今日用 0 /
  领 0" and the check-in answered `inactive` — which settles the day. The
  lower-case key still wins when both are there, and a row shape that changed
  with the keys still fails rather than settling.
- A page whose printed `total` falls below the rows already counted is
  refuted even when page one repeated rows: the comparison used the deduped
  length, so a total below the rows in hand (50 rows sent, `total 49`) was
  adopted, the walk read on to the end, and an unclaimed day answered
  `inactive` over a ledger that had just contradicted itself.
- A total a later page prints above the count that page was proven against
  reopens the numbers where the count is final — after the page is merged,
  and at once for an empty, repeated or all-known page. A page of repeats
  added none of its rows to the count and the walk stayed proven one row
  short of a total that still counted it.
- A balance or a ledger amount written as hex or an exponent (`"0x10"`,
  `"1e3"`) is not converted: the string form reads decimal only, the same
  refusal `"1,234"` already gets.
- A cancelled usage poll cuts the wait on the host's own sign-in store
  short, instead of sitting out the rest of the 18 s budget for an answer the
  host has thrown away.
- The failed-ledger card carries an empty `runsOutAt`: a missing key could
  let a host merging window fields keep the previous poll's countdown beside
  "the ledger failed".
- The ledger failure reason is cut to 80 characters before it enters the
  card's one line; a 300-character message printed whole ran the line past
  the card's own fields. The server's own words take the same bound.
- A provider container that is an array is replaced, not written through:
  `typeof []` is "object", the entry became a non-index property, and a host
  that round-trips its config through JSON lost the provider's entry with no
  sign. An entry that is an array is replaced the same way, and a provider
  name of nothing but blanks falls back to the default name instead of
  showing a blank label.
- A sign-in reader that is not a function is answered as a failed read
  ("登录信息读取失败，稍后再试"), not as a missing sign-in: a host that handed
  over its reader wrongly used to tell a signed-in user to sign in again.
- Rows a later page merged into one already in hand are counted by every
  proof in the day walk, not just by the streak: the walk compared the
  deduped rows against the server's `total`, read a finished ledger as one
  it could not follow, and answered a claimed day with "账单未读完，数字偏低"
  and an unclaimed day `failed` on every ask (measured: page 2 rewrote one
  row, page 3 empty, the ledger read to its end).
- A page the streak walk reads that repeats a row from the page before is
  still a full page: the reader hands back only the rows it has not counted,
  and the walk took that filtered length for the page's size, ending the run
  on a full page whose total it accounted for instead of reading one more
  page.
- A page whose rows were all already known leaves the last counted page
  standing for the streak: its size was overwritten before the all-known
  branch, and a reordered page made the walk read a page with room to spare
  where the counted page was full.
- A launcher script's exec line written with an env assignment or `builtin`/
  `command` in front (`FOO=1 exec …`, `builtin exec …`) is followed to the
  binary it runs, and any other exec shape the text reader does not settle
  (`trap 'exec …'`, an echoed usage line) leaves the launcher unresolved and
  refused — the shim had been taken for the chain's bottom and its own
  folder passed the --dir guard while the wrapped binary's config took the
  write.
- The write guards and the read-back's wrapper note name the binary the way
  it was chosen: --magpie when the flag was given, 自动找到的 magpie when
  discovery picked it — they said --magpie and advised removing a flag the
  user never typed, which runs discovery again to the same binary.
- A relative LOCALAPPDATA/ProgramFiles value no longer produces a Windows
  install candidate: it would sit under the working folder and be resolved
  there by both exists and spawn.
- A plugin-auth.json that parses but is not the shape magpie writes (an
  array, a string, a number) is reported as 不是 magpie 写的形状 instead of
  "存在但读不出来（可能正在被写或已损坏）".
- A child's stdout without a final newline and its stderr no longer run into
  one line ("doneerror: …").
- A folder named providers.json (or plugins.json, plugin-auth.json) no
  longer counts as magpie's store: a --dir holding only that says no config
  files, not a torn file.
- A relative --magpie that does not exist is not read beside the working
  folder: its failed realpath kept the relative spelling, and ./data in the
  shell's folder was taken for the config directory instead of the installed
  one.
- A ledger page the day walk drops for a contradicted total no longer counts
  as read: the streak walk continues from the last page whose rows were
  counted, and the dropped page — which may hold yesterday's grant — is asked
  for again. Before, the run stopped at that page boundary and a definite,
  short `N-day streak` was printed (measured: 1 where the ledger held 3).
- The streak walk no longer adopts the refuted total a dropped page still
  carries: the reader asks that page again on purpose, and its total — below
  the rows already counted, the very number the day walk refused — ended the
  streak on a count the walk had thrown away (measured: a 4-day streak
  printed as 3).
- `--to-preset` re-reads `providers.json` immediately before it writes, the
  same last read `--to-plugin` already had: the row `provider key` replaces
  is a premise, and a plan made before an edit (the row deleted, its key
  changed, a second row now answering to the id, a keyless row filled) is
  refused with one line and exit 1. A keyless preset — the row `--to-preset`
  fills — is still a candidate, not `那一项不见了`.
- The `--to-preset` read-back no longer answers ✓ when the host added the
  new key as a second row beside the old one: it reports the count and says
  to delete the extra row. That was exactly the state the tool's own
  `--status` refuses as several candidates, with chat still on the old key.
- A `--dir` that names a file says it is not a folder, instead of
  `里没有 magpie 的配置文件`.
- The interrupt note (SIGTERM/SIGINT) now says `--status` shows whether the
  two sides already match, so a run interrupted after its step wrote is not
  read as "nothing happened".
- The streak walk follows a full page whose total it accounts for instead of
  trusting the number: the server's total has been seen to lag a full page,
  and ending on it printed the run short (measured: 1 where the ledger held
  2). It reads one more page — an empty one confirms the number, a grant
  after it carries the run on — and a total below the rows in hand is
  treated as refuted rather than as an end. The extra request happens only
  when the ledger is exactly a full page.
- A page that answered with the page before it is asked again for the
  streak: it counted nothing, yet the reader started after it and the real
  page behind it — holding yesterday's grant — was never read (measured: 1
  where the ledger held 2). A server that keeps repeating the page still
  ends the run unsaid instead of counting the same rows twice.
- The streak's count includes rows a later page merged into one already in
  hand (same id, new numbers): the server counted them in `total`, and the
  deduped rows fell one short, so a finished ledger read as one the walk
  could not follow and the streak was dropped.
- A malformed time after a valid date (`2026-12-13Tgarbage`) no longer
  counts as that day in the streak: `onDay` has refused it since round 13,
  while the streak's day readers took the first ten characters. Both share
  one judgment now (`stampDay`), which also refuses an impossible calendar
  day.
- `--to-preset`'s read-back judges the same candidate set `--status` does
  (honouring `--from`): a replaced row beside a second preset row used to
  print ✓ over exactly the file `--status` refuses as two candidates.
- The `--to-preset` premise check refuses a keyless fill whose slot has
  turned into a value that is not a string — the plan was "fill an empty
  slot", not "overwrite something this tool cannot read".
- A `--dir` that names a file with a trailing slash says it is not a folder,
  and a `providers.json` that turned into `{}` between the plan and the run
  is reported as changed, not as unreadable.
- The ledger walk reads a row's day only from a string stamp: `String()` on
  an array (`["2025-01-01"]`) spelled a day the row never carried, the walk
  read it as an old row and stopped, and the check-in settled `inactive`
  over a grant on the page it never read.
- The evening check-in reads the clock once: the hour and the day came from
  two `Date.now()` reads, and an answer straddling Beijing midnight kept the
  hour side's afternoon branch with the new day's name — the `until` promise
  was stored under the new day, half an hour past midnight, and the new
  day's first noon answer found it spent and settled the day with no
  `until` at all.
- The check-in's extra page answers its question or the day stays a floor:
  a page that repeated the page before it, or one whose rows were all
  already counted, called the day whole while the grant question was still
  open, and the check-in settled `inactive` on it. Both now leave the day
  open and answer `failed`, which magpie retries.
- A short page whose rows account for a total that grew is the ledger's
  end: the day was read to its end and still answered `failed`, because a
  total that grew kept the walk "open" past the page that proved it.
- `cnTime` refuses a stamp that is not a plain string (an array wrapping the
  stamp read as an expiry time) and a year below 1000 (`Date.UTC` reads 0-99
  as 19xx).
- `--dry-run --magpie <folder>` is documented as refused like every other
  mode; the install manual said the folder check does not run there.

- The hook-side readers of `msmoli.json` / `providers.json` open first and
  read through the descriptor they asked about (`O_NONBLOCK`), as the CLI's
  do: a stat in front of the read left a window where a regular file
  swapped for a named pipe waited on a writer that never comes — inside the
  host's hook, where the 25-second budget cannot fire. A non-regular file
  answers EISDIR and one past the CLI reader's 4 MiB ceiling EFBIG; both
  read as "window off".
- A `msmoli.json` that is there and cannot be read — no permission, a
  folder, a self-pointing link, a socket, past the ceiling — keeps the
  window off instead of applying the default: a user who wrote
  `checkinWindow: false` got the default 08:30–10:00 back, silently, on
  every ask. Only a missing file and a half-written one read as "no
  overrides"; the test is a whitelist of those two, so an errno this
  reader has not met yet also keeps the window off (a denylist let a
  socket's platform-specific errno through as the default window,
  measured 2026-12-10).
- `--version` resolves the entry through `realpath` before looking for
  `package.json`: a `.bin` link run with `--preserve-symlinks-main` made the
  relative lookup resolve against the link, and a packaged install answered
  `unknown` for its own version.
- Two keys printed side by side are two masks again on both doors: the seam
  merge took any short bridge for one value cut twice, and a blank between
  two masked keys merged them into one mask over both ends
  (`ms-a…5555 ms-z…5555` printed `ms-a…5555`). A blank-only bridge merges
  only when it carries a line break — a wrapped value's own spelling — and
  a mark between blanks without one (` | `) is a separator between values.
- Every seam is asked, not just the first: the seam merge matched a whole
  mask pair at once, and a pair it kept carried its right mask away with
  the match, so that mask's own bridge to a third was never read —
  `AbCd…1111 Wxyz…2222\nQqqq…3333` folded eight characters of the wrapped
  value in the clear on both doors.
- The blank-carried cells of a cut key are masked with its path on both
  doors: the cut reading takes the joined value itself, where the earlier
  yield handed the span to the space readers and they refused it once
  folders rode in front (`/var/folders/…/bPx RfiCYEXAMPLEKEY` printed its
  tail, and the scrub printed the lead cell `wJalrXUt nFEMI/…`).
- A key whose front an earlier reading already masked
  (`/keys/wJal…GbPx RfiCYEXAMPLEKEY`) folds the blank-carried tail cell
  into the mask on the CLI instead of printing it whole.
- A wrapped value on the card that starts behind an earlier mask's line is
  read from the first line that mask left as written: the cluster skipped
  any line an earlier mask touched, and a framed key's last short line
  (`token: eyJ… !\nJV_adQssw5c`) printed whole at every wrap width.
- A wrapped key whose last line is base64 of a payload word
  (`…LWNyZWRlbnRpYWw` is base64 of `-credential`) masks with its head on
  both doors: the pure-letters piece read as a word and ended the join one
  line short (the mask's kept tail and the printed line folded ten
  contiguous characters). The three dot-separated segments of a JWT are the
  token's own spelling.
- A line's own mark standing as a word (` ,` before the break, and `!` the
  same way) is read past by the card's wrapped cluster, and the cluster no
  longer re-masks a line an earlier mask already covers — it printed one
  mask's first four characters beside another's last four (`LWNypeHR`
  folded eight) when the free-standing comma let the run walk start a mask
  at the mark itself.
- A lower-case fragment with no syllable shape (`qrstuv`, four consonants
  in a row) continues a wrapped or space-cut key instead of ending the run
  as prose — ten contiguous characters folded at the seam.
- An AWS secret's first half (`…/K7MDENG/bPx RfiCYEXAMPLEKEY`) no longer
  reads as a display path cut: a blank-carried word whose join still reads
  as one key is masked with the path (it printed as a half mask beside
  fifteen characters).
- A Windows app's package folder
  (`…\Packages\Microsoft.WindowsTerminal_8wekyb3d8bbwe\LocalState\…`) is
  a path again on both doors: the family name's thirteen-character
  publisher hash is folder material, not a key's cut.
- A key whose path-cut window rides a vendor front the span reading cannot
  see (`gsk_`, `aliyun`, `ssh-rsa`, a PEM marker) stays in the window and is
  masked with it: the window was yielded to the span reading on the front's
  own name, the span could not read that front, and the key printed whole by
  every reading (a mask with eighteen contiguous characters behind it). A PEM
  marker makes its window a key's span outright.
- A key the display cut into path segments is masked when its only evidence
  is the case flips the cut's own separators wrote
  (`/keys/qHinlVuE/xd0AUVSy/JWn`): the flip count was taken inside each
  segment, and a `yJ` at the seam is a flip the key wrote. The key was masked
  before 16ac80c and printed whole on it.
- A Windows profile folder (`C:\Users\<name>\AppData\Local\Temp\…`) is a
  path on both doors again: the path readers' folder gate counts a plain
  lower-case name and a drive letter as folder material, so a real profile
  name no longer reads as a key's cut. The regression test uses real names —
  the CI runner's `RUNNER~1` only escaped through its one-character piece.
- A key wrapped past two lines is one mask at every wrap width on both
  doors. Three holes: the CLI's dotted-JWT reading masked the first line as a
  whole value before the framed join could see the pair (a 130-column wrap
  printed the tail's thirteen characters whole); the card's run walk stopped
  at 96 characters (a 33-column wrap printed eight characters beside the mask
  and the fifth line whole); and the card's chain join ignored a last piece
  under eight characters (a 40-column wrap printed six). The card's bounds
  are the CLI's own (a key's length, 4 096), and a width sweep of six key
  shapes is clean on all four doors.
- A wrapped key is one mask whatever the broken line carries at its end, and
  the sentence's own word behind the key stays as written. The line's
  trailing comma or spacing (`eyJ…hLW,` and indents before the break) hid
  the continuation from every reading that joins a cut — eight characters of
  the signature at the seam on both doors; a plain word on the continuation
  line (`unauthorized`, `value of the field`) was joined into the mask's own
  last four by the dotted deferral; and a chained key followed by a short
  word (`AbCd1234+/EfGh5678 IjKl9012== the`) printed its first thirteen
  characters because the chain was handed back whole instead of being read
  up to the word. The line joins accept the line's punctuation and indent on
  both doors, a multi-line cluster is masked as one, and both deferrals ask
  the continuation for a digit or a capital, as every key fragment has one.
  A digit-bearing continuation (`…\n2026`) still joins, as it does for a key
  written bare.
- A query string glued to a cut key's cell (`… · e4d3c2b1a0&page=2`) is the
  page's, not the key's: the grid, chain and split readers on both doors now
  take the material in front of the `&` and print the tail behind the mask.
  Every door printed the last cell whole (10 contiguous characters) and the
  terminal printed a two-cell digest whole.
- A display-cut value in a compact JSON frame (`{"key":"AKIAIOSF...MPLE"}`)
  is masked on both doors; the label readers knew `key=value` and
  `key: value` but not the compact spelling.
- A value cut by a wide blank behind an entity-written quote
  (`token=&quot;wJalr…    bPxR…&quot;`) is masked whole on the card; the
  wide-cut reader knew the quote mark but not its entity or percent spelling.
- A sentence that opens with a digit-bearing name (`qwen2026 is …`,
  `ModelScope20261031 is a provider id`, `ECONNREFUSED 127.0.0.1:8080`) is
  kept as written: the sentence guards' head test knew only pure letters, and
  the run readers masked the whole sentence as one key's cut.
- An already masked `PASSWORD=` value is not masked again, and its field name
  is not taken for a key on a second pass.
- All-caps constants with underscores (`CHECKIN_BUDGET_MS`, `DEFAULT_TIMEOUT`,
  `REQUEST_TIMEOUT`) are no longer mistaken for keys and masked.
- Constant names made of several capitalised words (`DEFAULT_TIMEOUT_SECONDS`)
  are kept as written; so are two-word names that spell words
  (`DEFAULT_THRESHOLD`, `REQUEST_THRESHOLD`) and a name with one lowercase word
  inside it (`CN_ORIGINandINTL_ORIGIN`, `CN_ORIGIN and INTL_ORIGIN`). The
  two-group all-caps key shape (`ABCDEFGH_IJKLMNOP`) keeps its mask.
- A key cut by a bare middot or bullet inside one word
  (`ark-AbCd1234·EfGh5678…`, `AbCd1234+/Ef·Gh5678…`, `hf_AbCd…·…`) is masked
  whole on the terminal instead of printing its first cell or leaving eight
  characters at the seam.
- A key the display cut into path segments
  (`/keys/sk-ant-a/pi03-AbC/…`, `C:\keys\SG.AbCd1\…`,
  `/keys/AbCd1234/+/EfGh56/…`) is masked whole on both doors, and the folders
  before and after it stay as written.
- A masked path value (`/keys/AbCd…12==`, `/keys/sk-a…7890`) is not read as a
  display cut again on a second pass; the terminal's output is idempotent.
- A middot-cut key inside a page-sized token (`a·b·…` up to 4 MB, past the
  4 096-character token skip) is masked whole on the terminal instead of
  printing its front beside the mask.
- A vendor key glued to the tail of a long blob (`aaaa…xoxb-…` is one word to
  the readers) is masked whole on the terminal; the whole-word key test is
  never skipped for a long word.
- A masked page is not read as a key again on a second pass
  (`a1a1…1a1a/1/a/…` stayed as it was; the folded copy's dots had rebuilt a
  "key" from the mask and the text after it and collapsed the page to nine
  characters).
- A key cut into path segments beside masks the page readers wrote, and one
  whose base64 padding is glued to the page's next cell
  (`IjKl9012==a/1/…`), is masked whole on the terminal: a span is cut at the
  masks and each stretch between them is read on its own, and "=" padding is
  recognized inside its segment.
- A base64 key glued to a word or a page (`AbCd1234+/EfGh5678+/IjKl9012==aaaa`,
  or beside a long page on either side) is masked on the card too: the reading
  runs after the join passes, anchors on the "=" padding, and keeps phrases
  with a plus, arithmetic, "name=value" and regex character classes as
  written. Its walks are bounded by the body's own 256 characters: a page
  whose plus marks sit at its head walked 800 million characters and took
  45 s of cpu on the card before the bound (measured), and now reads in
  fractions of a second.
- The card's b64 reading also reads the full-width spelling of the key
  (`ＡｂＣｄ１２３４＋／…＝＝aaaa`): the run folds to its ASCII form one
  character per index and is masked as that form would be. It printed whole
  on every card door before (measured, also before the b64 reading existed).
- A base64 key whose padding is a single "=" (`…9012=aaaa`, 23 data
  characters and one "=") is masked whole on both doors, glued to a word or
  inside a page of path segments. A character class's "/=" pairs
  (`[A-Za-z0-9+/=_.-]`) and "name=value" chains stay as written.
- A macOS temporary walk (`/var/folders/<xx>/<random>_…/T/…`) is not read as
  a display-cut key on either door: a cut inserts its separator at a fixed
  width, so its interior pieces are that width and only its last one can be
  short — the one-character `T` folder is a path's own. Measured on a
  prepublish run whose mkdtemp name carried two case flips: the folder the
  message named printed masked (`/var/folders/hq/q19j…bSuN`).
- A full-width base64 key glued behind a word is masked on the terminal too:
  the run folds to its ASCII form one code point per index and is read as
  that form, the same reading the card got in the previous entry. It printed
  whole before (measured), the "==" spelling included.
- A base64 key cut into slash segments with a single "=" of padding
  (`AbCd1234/EfGh5678/IjKl9012=aaaa`) is masked on the card; the terminal's
  path-cut reading reads it too. Both printed it whole before (measured; the
  released 0.3.0 card leaks the same text).
- A key the display cut into path segments inside a page of numbered path
  segments (`1/1/…/AbCd1234/+/EfGh56/…`, `123/…`, key at either end or in
  the middle) is masked whole on the terminal, and so is one whose base64
  padding is followed by another path segment (`/keys/…9012==/info`). A "="
  that is not its segment's padding (a quoted regex class) is still text.
- A long base64 body in its full-width spelling (a page of
  `ＡｂＣｄ１２３４＋／…` glued behind a word) is masked whole on both doors:
  past the readers' 256-character window the body printed its tail from the
  first clear character after the window (measured). The long-body reading
  (97–4 096 characters with a "+" or "=" inside) now runs on the folded run
  before the window search.
- A key glued to a page longer than the terminal's 32 KiB reading chunk is
  masked whole across the cut: the page's one-letter run was taken for the
  page, and the key's middle — runs under the shape floors, sitting between
  its "+" and "/" — printed between the page's mask and the key's own ends
  (measured, 32 754-character page). A word carrying "/" that is at least 97
  characters of the key alphabet and ends in padding (or holds "==", or a
  "+" beside a case mix) is now read as one key. Shorter words stay with the
  run and path readings: taking them here masked a regex character class
  (`[A-Za-z0-9+/=_-]`) and the quoted samples in this file's own comments.
- A key pasted with an invisible character in front of it, or with a Hangul
  filler (U+115F, U+1160, U+3164, U+FFA0 — blank, but Unicode letters, so no
  invisible class named them) inside its body or beside its padding, is
  masked whole on both doors: the invisible step asked for a key character on
  both sides of the run, so a mark in front of the token stopped every
  reading and the key printed whole behind it (measured 2026-12-05), and a
  filler cut the spans in two. A mark in front is now stepped over when eight
  or more key-alphabet characters follow — a key's body clears that, while a
  regular expression's character class keeps its invisible members — and the
  fillers joined the invisible class. The terminal's scrub pipeline steps the
  mark before its own shape passes, which had half-masked a key and left the
  rest for arg(). A braille blank (U+2800) is a visible-width cell and is
  left alone; an invisible character with nothing key-shaped after it keeps
  its text.
- A key cut by a line break or a blank is masked whole on the card: every
  word reading judges one word, and a body cut in two is two words under
  every floor — the first half printed beside a mask over the second
  ("AbCd1234+/Ef\nGh56…aaaa" on every door, measured 2026-12-05; the "=="
  family survived because maskSpaced's run reading joins across blanks, the
  single "=" families had no such joiner). The chain of b64 pieces is joined
  and handed to the two readers that own the uncut form — the b64 run
  reading and the path-cut reading — and only a body either of them masks is
  masked; a frame in front ("token=") keeps its name and the mask stands for
  the value alone, and a chain past 4 096 characters is a page, not a key. An
  AWS secret cut by a space ("wJalr…/K7MDENG/bPxRfi CYEXAMPLEKEY") is one
  mask now instead of three.
- A key cut by inline markup (`<b>AbCd1234+/Ef</b><span>Gh5678+/
  IjKl9012==</span>`, `<em>AbCd1234+/EfGh</em> 5678+/IjKl9012==`) is masked
  piece by piece on both doors: the word readings judge one word, and the
  tags' own letters broke every shape question, so the halves' windows
  printed beside a mask (measured 2026-12-06). The tags are markup around one
  key: the chain of pieces (a blank or a tag run between them) joined is
  asked the door's own questions and, when it reads as a key, each piece is
  masked where it stands — tags, their order, and a frame's name ("token=")
  stay as written. A plain grid of cells (`<td>9f8e7d6c</td>…`) is the cell
  readings' own and keeps its single mask, and prose markup keeps its words.
- A query string glued to a key with "&" (`access_token=<b64 key>&x=1`,
  `wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY&page=2`, the URL and the bare
  forms alike) is masked whole on the terminal and the parameter prints as
  typed behind the mask: the framed walk's last word held the key's tail and
  the next parameter together, failed the key alphabet, and the run stopped
  before it — the front's mask and the tail's own mask printed with the key's
  slash between them in the clear (measured 2026-12-06, "wJal…DENG/bPxR…EKEY"
  and "AbCd…678+/IjKl9012==" with "&x=1" behind them). The walk now reads the
  word's key-material front when "&" follows it — the query separator, or the
  head of a quoted entity — and stops there, so the parameter stays readable.
  The terminal also no longer reads its own masked URL value as a display cut
  on the second pass ("child: https://h/…ge=2" for the whole segment); a
  display-cut value with a digit and a case mix is still read across its mark.
- A token with no vendor front wrapped onto three or more lines is one mask:
  the framed walk stopped at its 96-character bound, so a 60-column wrap of a
  JWT was masked as two — the pieces up to the bound joined, the rest was read
  again, and the seam kept four characters of either mask in the clear
  ("dXJl" + "LW5v", measured 2026-12-06, at every wrap width past two lines).
  The walk now reads on to the same 4 096-character bound the other readings
  use; a wrapped sentence keeps its words, and no line of this repository's
  own text reads differently.
- A vendor key inside a path is masked from the whole front on both doors:
  the folder reading judged the front by its first piece ("sk" of "sk_live_",
  two letters) and kept the rest as a folder, printing ten contiguous
  characters of the key beside the mask ("sk_live_AbCd", folds to
  "skliveabcd", measured 2026-12-06; "sk-ant-" and "sk-proj-" the same). The
  front is now the whole vendor front, and a four-letter front keeps its
  folder as the README promises ("/tmp/ghp_16C7…"). A SendGrid key inside a
  path is one mask: its own dots cut it into two that met with "Kl90.AbCd" in
  the clear. The path's own output is not read again as a display cut (the
  folders stayed as written), while a bare "ghp_AbCd…QrSt" is still a display
  cut and is still masked.
- A known secret echoed behind a frame is masked whatever the piece: the
  shared-tail rule read the frame's "=" or ":" as another token's padding and
  left "token=<twelve characters of the secret>" whole on the terminal
  (measured 2026-12-07; a frame's mark is not key material). A piece glued to
  real key material still stays with the other token.
- A capitalised word after a key is not read into its mask: the framed walk
  broke at a word with no capital, and a sentence's first word has one —
  "error: <key>\nPlease retry" joined "Please" into the key, whose mask then
  showed "ease" of it and the next line lost its first letters (measured
  2026-12-07). Words shaped like written words ("Please", "Thanks") are the
  text's; key material that alternates case or carries a digit or a longer
  run is still joined into one mask.
- On Windows, a config folder under a long temp path
  (`…\AppData\Local\Temp\msmoli-…`) was read as a key cut across its folder
  seams and printed as one mask ("AppD…k5ga") on every line that named it —
  the config-dir line, both sides of the `--dir`/`--magpie` refusal, the
  report header (measured on windows-latest CI). The path reader now counts
  a key's case flips inside each segment and asks a window for material a
  folder name does not write, so the folders read as written; a key inside a
  folder name is still masked with its vendor front.
- The card's countdown rides the host contract's `runsOutAt` (when the
  soonest credits left are lost), not `resetsAt` (when the window resets):
  magpie read the daily grants' expiry as a reset that had already passed and
  stamped the real card "reset Dec 7 10:03, not read since · expired window;
  current allowance unknown" from that minute (measured 2026-12-07 on
  magpie 0.1.5861). There is no window reset to name — credits arrive daily
  and expire 24 h after they land — so no `resetsAt` is sent any more.
- The terminal's cut reading now runs on the source text first, before the
  word readers can mask one half of a value a blank, a line break or a wide
  blank cut: the half already masked was no piece to join, and the other half
  printed beside it ("KEY= wJalrXUt", "…/bPx RfiCYEXAMPLEKEY" on the arg
  door, measured 2026-12-08). The reading takes only spans that consume a
  blank-carried cell; the ordinary path cut stays with the word readers.
- The echo door's first cut pass keeps its old yield: a span whose
  blank-carried word joins it into one key is left to the whole-run readers
  below (masking it there printed the value's other piece beside the mask —
  found by an old-vs-new differential fuzz, measured 2026-12-08). A span no
  blank word follows is still masked there, and a span nothing else reads is
  still masked by the per-line pass at the end.
- A key cut more than once by blanks joins cell by cell
  ("…/bP xRfi CYEXAMPLEKEY" — joining only the first cell printed the rest
  whole once the mask stood between them), and the continuation fold reads a
  cell on the next line ("…GbPx\nRfiCYEXAMPLEKEY", the terminal's own wrap).
- A written year after the mask stays the sentence's: the cell join asked
  its question of a four-digit word too easily, and "… 2026 arrived" lost
  its year into the mask's tail.
- An assignment frame ("TOKEN=") stays outside the mask: joining it printed
  the field's name into the mask's head ("TOKE…K8lM").
- The overlap scan in the seam fold reads every mask, overlapping ones
  included: a pair of masks one or two characters apart could seam with the
  second pair's mate and rebuild key material ("RIc4…VEeJ…qwZX" beside
  another mask), on both the card and the terminal.
- A covered continuation on the card extends the mask in front of it instead
  of starting its own: the second pass re-read a 4+4 split value with the
  first half already masked, and the tail printed whole behind a second mask.
- The card's vendor-span search does not re-read a mask's own kept head as a
  vendor token: on Windows a temp-folder path with the token already masked
  printed a second mask over the folders.
- A display path in front of a masked front does not strand the key's tail
  ("/keys/wJal…GbPx" + "RfiCYEXAMPLEKEY" on the next line prints one mask).
- A long line carrying a mask and a slash is read in linear time: the span
  scan's backtracking was quadratic on a digitless key-alphabet run with one
  "…" behind a "/", and a 100 KB line took 28 s.
- The terminal's cut reading bounds the two chunks a start inside one
  unbroken run has to give back (the lead word and the span's first
  segment): a 50 KB digit-carrying line took 10 s of cpu and is linear now
  (0.25 s at 50 KB, 0.12 s at 100 KB). A masked window is under 256
  characters, so a first segment past the bound never reached a mask anyway.
- The card's path scan bounds its first segment the same way (a 50 KB word
  took 2.4 s of cpu; about 0.1 s now), and its word-tail scan walks from the
  end instead of matching an unanchored `/[A-Za-z0-9]+$/`, which re-read a
  long word from every position (1.3-2.3 s of cpu on a 32 KB word inside the
  32 KiB guard; about 55 ms now).
- A never-reachable branch in the terminal's cut reading (it read
  "…"-carrying spans in pieces, but the span pattern's alphabet has no "…")
  is removed; a panic probe over the suite and 4000 fuzz cases never entered
  it.
- The card path span's twin guard (same alphabet argument) is removed too: a
  throw probe ran the whole plugin suite (674/674) and 6000 fuzzed cards
  without a hit, and 20000 differential cases over the three doors are
  byte-identical to 8dba004.
- A 403 whose body nests deeper than `JSON.stringify` can flatten threw out
  of the site walk (`JSON.parse` takes the same body fine — its parser is
  iterative): the other site was never asked, and the card carried
  "账单格式不认识：嵌套过深" for what was a path's 403. A body this reading
  cannot flatten is no evidence of risk control; the other site's answer
  stands.
- The check-in's getAuth-throw exit marks the sign-in expired but skipped the
  "请重新登录" ask the hook's end promises to every expired exit — and it
  returns before that fixup's `answer` exists. checkinOf drops `signIn`, so
  the message is the only place the card can learn the token is dead; it is
  there now (without inventing an HTTP status the host's word never carried).
- The terminal's last-line catch printed `e.message` raw — the one printing
  site that skipped scrub/arg. It goes through the same masking now. The
  unknown-argument echo is already `arg`-gated wherever it is written and is
  carried through untouched (pinned as written: "Microsoft ms-access 2019
  document"; a second scrub pass joined it into one mask).
- stderr got the stdout side's closed-pipe rules: an EPIPE error event is
  handled instead of surfacing as an uncaught exception, and the
  interruption note is written synchronously so the `process.exit(143)` that
  follows cannot drop it before the pipe drains.
- A config file past 4 MiB no longer shares "可能正在被写或已损坏" with a torn
  file — the size is its own diagnosis. Config reads (and the launcher-script
  probe) now open first and fstat through the descriptor they read, with
  `O_NONBLOCK`, closing the stat-then-open window where a file swapped for a
  named pipe could wait on a writer that never comes; the `--magpie` directory
  guard survives the binary vanishing between its two looks instead of
  surfacing a raw ENOENT.

- An alias set while the hook ran is not written over: the name decision was
  taken from a read at the start of the hook, and the sign-in re-read before
  the write was not consulted — a `magpie accounts alias` landing between
  the two reads was replaced by the server's nickname. The name is
  re-decided from the copy the write is based on, and the write path
  re-reads the sign-in once more right before writing, so a key pasted in
  between is not replaced with the old one either.
- A row whose amount will not read does not un-claim a day that was already
  claimed: the daily rows are summed before the already-claimed branch
  answers, and one unreadable sibling (`total_amount` not a number) threw
  out of the sum into the hook's catch, so a day whose `daily_active` row
  sat in the same page answered `failed` — the outcome the host retries
  every half hour — and the card read "check-in failed" for the rest of the
  day. With the claim on the page and its amount readable, a sibling rule's
  unreadable row is left unsaid; an unclaimed day, or an unreadable
  `daily_active` row, still refuses the sum.
- A refused ledger page does not un-claim a day that was claimed: a later
  page answering 401 while the day's numbers were unproven threw the dead
  token through the walk and read as `failed` for a day that had landed.
  The refusal is counted the way a courtesy page's already was (`refused`,
  the walk ends, the numbers in hand are a floor), and the walk reads a 200
  carrying `{"Code":401}` on a later page the way the first page's gate
  does, so the expiry is reported instead of the host retrying a dead
  token as a broken ledger.
- A write-back that waits past its cap releases the name cooldown: the wait
  answered `undefined` on timeout, which the read path reads as "no
  answer" and the write path could not tell from a successful write, so
  the cooldown stayed set and later asks skipped the write-back. The write
  path passes a TIMEUP sentinel and the failed path frees the cooldown.
- A config that is a link to itself (ELOOP) keeps the window off instead of
  falling back to the default window: the error joined the catch-all `{}`,
  which is "no overrides", and moved the claim to a time the user never
  named. It is the same shape as EISDIR — there and unreadable, never JSON
  — and takes the same answer (no wait: the next ask claims).
- An `inactive` answer carries `signIn: "expired"` when the token was seen
  refused (all three inactive exits), completing the field the other exits
  report; `checkinOf` drops it, so the re-login ask rides the message and an
  inactive day on a refused token reads as one to re-login rather than a
  day that simply granted nothing.
- A cancel that never settles no longer holds the hook: both refuse paths
  awaited the body's `cancel()`, and a promise that never settles held
  usage and check-in past their budgets. The cancel is asked for and its
  rejection observed; the wait is not taken. A claim that lands on a token
  the site then refuses says so on the card (`checkinOf` drops `signIn`,
  so the refusal rides the message), and a body whose records are not rows
  is a body this plugin does not understand, not junk to walk.
- The streak is read from the page whose total matches as the walk grows:
  `streakOf` stopped at the first page's row total, so a ledger that grew
  while the walk ran was stopped a page early and a 4-day streak printed
  as 3. A page's own total updates the count.
- The card asks who refused on a 200 whose envelope carries code 401, the
  question the HTTP 401 path already asked: a proxy's
  `{"code":401,"message":"proxy authentication required","proxy":
  "upstream"}` no longer reads as the token being refused, and a 403 that
  names a proxy challenge (`WWW-Authenticate: Basic realm=corp`) is the
  path's again, not ModelScope's risk control.
- A control character can no longer reach the terminal through `mask()`: a
  value in `plugin-auth.json` holding a mask shape followed by an ESC
  sequence went out whole, and a terminal that reads `ESC [ 2 J` clears
  the screen over the output the user was reading. It goes through the
  control-character pass the other shapes already used.
- A long output is read in chunks: `arg()` handed a whole value to
  readings that each skip a body past 32 KiB, so a child process's verbose
  error could mask a key at 30 075 characters and print the same key at
  32 841 — the AWS secret, a split AWS id, a caps run and a UUID all went
  out whole. The value is cut into chunks first (at a line break, else
  whitespace, else the size), each read through `arg()`.
- A key beside one of this tool's own masks is read on each side of the
  mask: the guard recursed into the tail only, so "ghp_…!abcd…efg" printed
  whole, and the word pass's own-mask guard judged what was left by a
  narrower set of shapes than the pass uses, so a mixed-case or base64 key
  beside a mask was skipped. Each side is judged and read on its own; the
  guard asks `isKeyWord`. A failed caps join moves on by one word instead
  of skipping the rest whole: the key after a run of capitals with no
  digit in it ("ABCD ABCD … 12ABCD") was never the start of a read.
- The publish gate also refuses a mode whose summary names cancelled
  tests, not only failed ones; and it reads Node 18/22's `# pass N` TAP
  summary — the engine floor is 18 — instead of watching a count it never
  had.
- `--to-preset`'s refusal for a site record that is neither site now gives
  advice that fits it: it points at the `site` record in `plugin-auth.json`
  (it can be deleted; the plugin's next probe re-judges the site — a
  domestic account records none) instead of the international site's
  provider recipe, which sent a hand-edited domestic spelling after the
  wrong fix. The .ai branch keeps that recipe, and both branches' advice
  lines are pinned against the other's remedy.
- The prepublish gate skips the optional bun mode loudly on Windows again
  when bun is not installed: the mode spawns through a shell there (a
  PATH-resolved `.cmd` wrapper is EINVAL otherwise), and a shell answers a
  missing command with its own exit code (9009 from `cmd.exe`, 127 from
  `sh`) rather than ENOENT — the skip branch read only ENOENT, so a machine
  without bun failed the gate instead of skipping that mode. A bun that
  exists and fails still fails the gate.
- The test suite's clock stays inside the Beijing day it starts in: a run
  whose shifted clock crossed a Beijing midnight stamped its fixtures with
  one day while the plugin read the next (measured with an offset 200 ms
  before midnight: 1–4 of the 27 date-sensitive tests failed on every try,
  the count depending on how long the run took to get there). The offset
  the gate ships (08:00) is bit-identical, and a plain run that begins
  inside the last moment of a Beijing day is covered the same way.
- The ticking clock shim is anchored the same way: every read is bounded to
  the Beijing day the run started in — the tick wraps inside it, and the
  plugin's real-time reads clamp at its last millisecond — so a run that
  crosses real midnight no longer has the test files ticking in the next
  day while `index.mjs` filters rows by it, against fixtures stamped with
  the day they loaded in (a controlled-clock probe: the crossing answered
  the next day, and `plan()` called a 23:59 target not due).
- A sign-in whose getter throws no longer makes the nickname/site
  write-back vanish: its field reads are guarded, and a throw goes through
  the same one-warn-line report as a failed write (nothing is written over
  a store whose fields cannot be read; the next ask decides again).
- An unreadable `msmoli.json` is described by what it does: the claim goes
  out on the next ask (the window reads as off, never as the morning
  default), and the code comment now says so instead of promising the
  opposite.
- The check-in guide's window table now says an end at or before the start
  is unusable — a hand-written equal pair like `["09:00", "09:00"]` falls
  back to the default window (write a single bound to name that minute) — and
  the one-bound row no longer reads as "the next minute": the claim lands
  on the host's first ask at or after that minute.
- The accounts guide's probe section names the one ranking rule between
  two answering sites: a ModelScope-shaped 403 (risk control) outranks
  every other failure however the sites were ordered.
- A cancelled usage poll and a sign-in that outlived the hook's budget now
  carry `signIn: ""` like the hook's other error exits (their shapes had no
  key at all).
- `--magpie` that names a folder is refused in every mode — `--status` and a
  bare run included; before, the report modes fed the folder into
  config-directory inference while the write path refused it.
- The argument parser's refusals now all end with the `--help` pointer (a
  missing value or a repeated flag named no next step), a whitespace-only
  argument shows as （空参数） instead of a blank, a child's failure lines
  are indented like its success output, and the token read-back's wrapper
  advice appears once instead of twice.
- A ledger page whose printed total contradicts its own rows is a floor, not
  a proven day: the walk dropped the page and answered as if the numbers were
  whole, so a grant sitting on it went uncounted and unmentioned. And a
  printed total the rows in hand already exceed no longer counts as
  "accounted for" when a later page fails — the page cap cutting that same
  walk has always said 数字偏低, and the two endings now read alike.
- A check-in whose first ledger page is full and whose printed total merely
  equals that page's rows reads one page more before it answers `inactive`:
  the total has been measured lagging the ledger, and a grant on the page
  behind it is still the day's claim (it settled a claimed day as unclaimed,
  with a re-check time, while the usage card beside it showed the amount).
  The extra page is asked once, and only when the day's grant is not already
  in hand — a claimed day costs what it cost before; if the page cannot be
  read, the day is `failed` (which the host retries), not settled.
- A magpie folder found by auto-discovery is named as that (自动找到的
  magpie 路径是目录), not blamed on a `--magpie` nobody typed; and the CLI's
  recovery note is indented with the child's failure lines it follows.

- The plugin's config reader tells a `msmoli.json` that is absent from one
  whose symlink target is gone: the second is unreadable state, not a fresh
  install, so the claim no longer falls back to the default window (the CLI's
  reader has done this since the round-25 fix; the plugin's had not).
- A `providers.json` whose top level carries content but none of the two
  containers this reader knows (a renamed container, or one of the wrong
  type) is "could not look", not "no alias": the nickname write-back no
  longer re-keys the user's own name to a label nothing carries.
- A ledger whose row list was renamed (`rows`, `RecordsV2`) now fails the
  read instead of reading as an empty day; a day that holds rows the check-in
  cannot type says so instead of claiming no credits arrived.
- A 200 whose envelope says success but carries no readable data is not
  remembered as the token's site: the walk moves on to the other site
  instead of pinning every later ask to a site that cannot answer. The site
  is cached only after the payload's shape checks pass.
- A body abandoned mid-read is cancelled through the reader that holds it:
  cancelling the locked stream itself rejects, and the transport stayed open
  past the hook's budget.
- A write-back chain now waits for the host's `auth.set` to actually settle
  (up to six seconds) before the next write for that token starts, so a write
  abandoned at the hook's cap cannot land after a newer one and replace its
  fields; a write whose queue would start past the hook's budget is not sent
  at all. A host that answers `false` (or `{ok:false}`) refused the write,
  and the cooldown is cleared for the retry.
- Two check-ins for the same token are serial in this process: the second
  answers `failed` ("in progress") instead of recording a second login touch
  and reporting the same grant as claimed twice.
- A key longer than 4096 characters is refused with its own sentence instead
  of being sent as a header and kept in the token maps; the name, site,
  deferral and cooldown maps hold 256 entries (the 65th account no longer
  evicts the first one's promises).
- The nickname is read in the lower-case spelling the OpenAPI layer uses
  (`nickname`/`name`) as well as the login layer's Pascal case, and a card
  that has not learned a name yet shows the sign-in's own `accountId` before
  the key's tail. A host that does not hand `input.directory` over is told
  once per account that the name write-back is off, instead of skipping it
  silently.
- The CLI's `--from` may still read an http provider row, but `--to-preset`
  refuses to write the key into one; a `.cmd`/`.ps1`/`.bat` launcher killed
  by a signal is reported as the child's own exit, not "the binary would not
  run"; a relative `APPIMAGE` no longer moves the portable data folder under
  the working directory; a per-user `~/Applications` install is a
  discovery candidate; a `plugin-auth.json` with entries under a wrapper is
  refused as an unread shape instead of planned as zero accounts; and the
  program's identity is re-checked immediately before it runs, so a path
  swapped between the checks and the spawn is refused.
- The publish gate fails a file that grew past its per-file floor until the
  floor is raised with it, fails a tarball whose packed files import a
  relative module the tarball does not carry, and holds the Bun mode to its
  own three-skip allowance.

## [0.3.0] - 2026-11-12

The package release documented by this repository: two-site ModelScope
check-in, the usage card, the sync CLI, and masked output.

## [0.2.0] - 2026-11-04

International-site support (`modelscope.ai`) alongside `modelscope.cn`.

## [0.1.0] - 2026-11-04

Initial release for `modelscope.cn`.
