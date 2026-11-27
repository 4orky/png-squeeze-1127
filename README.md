# PNG Squeeze

[![bounty][badge-bounty]][bounty-page]
[![rank][badge-rank]][leaderboard-page]
[![reward][badge-reward]][bounty-page]

A lossless PNG re-encoder for the [png-squeeze-01-run-20261127 bounty][bounty-page]:
it reads each 1280×720 RGBA screenshot from `/input/<id>/image.png` and writes
the same pixels back as the smallest PNG it can, inside one 60-second run for
the whole set of 8.

## How it works

1. **Decode** — a self-contained PNG reader (chunk walk, CRC check, zlib
   inflate, row unfiltering) recovers the exact RGBA pixels.
2. **Colour form** — the image is analysed (opaque? grey? how many distinct
   colours?) and tried as a palette image (type 3, in count order and in
   luminance order), grey (type 0), grey+alpha (type 4), RGB (type 2, with a
   tRNS key when there is a single transparent value) or RGBA (type 6).
3. **Screen** — every form × filter choice (fixed filters, minimum-sum and
   fewest-pairs heuristics) is compressed once at zlib level 6; the best few
   (within 5%) go on.
4. **Per-row filters** — on the winning form, each row's filter is re-chosen
   by true cost: all five filters deflated at level 4 with the preceding
   32 KiB as dictionary, shortest wins.
5. **Final deflate** — the shortlisted streams are re-compressed at zlib
   level 9, trying memLevel 8 and 9 with the default and the filtered
   strategies; the smallest stream wins. (memLevel 9 is worse than 8 on
   most of these images, but wins on some, so both are tried.)

Only Node built-ins are used (`fs`, `path`, `zlib`); no network, no
randomness, and every decision is data-dependent, so two runs write
identical bytes.

## Local practice results

Run on the kit's practice set (8 screenshots, `node main.ts` with
`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` set):

| instance | theme | bytes | scale bytes | points / 1000 |
|----------|-------|------:|------------:|--------------:|
| i001 | flat  | 12,496 | 13,547 | 718.4 |
| i002 | rich  | 51,852 | 55,063 | 705.5 |
| i003 | alpha | 106,527 | 107,892 | 675.1 |
| i004 | grey  | 105,605 | 110,521 | 696.3 |
| i005 | flat  | 16,552 | 18,669 | 742.3 |
| i006 | rich  | 178,606 | 185,295 | 690.7 |
| i007 | alpha | 60,890 | 64,285 | 701.9 |
| i008 | grey  | 24,897 | 26,807 | 714.2 |

Total practice score **705,542** (mean 705.5 points), against the house
baseline fixed-paeth 1.0.0 at **420,399**. Every output pixel is verified
exact by the kit's own checker. One run takes about 22 seconds for the
whole set, inside the 60-second budget, and two runs produce byte-identical
output.

[badge-bounty]: https://make.fun/badge/png-squeeze-01-run-20261127.svg
[badge-rank]: https://make.fun/badge/png-squeeze-01-run-20261127/4orky/png-squeeze-1127/rank.svg
[badge-reward]: https://make.fun/badge/png-squeeze-01-run-20261127/4orky/png-squeeze-1127/reward.svg
[bounty-page]: https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127
[leaderboard-page]: https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127
