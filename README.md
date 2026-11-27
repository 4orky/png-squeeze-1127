# PNG Squeeze — lossless re-encoding for the make.fun bounty

[![bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/4orky/png-squeeze-1127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/4orky/png-squeeze-1127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

This entry squeezes stored PNG screenshots without losing a single pixel,
built for the [png-squeeze-01-run-20261127 bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).
It takes every 1280x720 RGBA picture from `/input/<id>/image.png` and writes
back the tiniest lossless PNG it can find for those exact pixels, finishing
all eight pictures well inside the sixty-second limit.

## What it does, step by step

1. **Read** — our own PNG reader walks the chunks, checks the CRCs, inflates
   the zlib stream and undoes the row filters to recover exact RGBA pixels.
2. **Pick layouts** — the pixels are surveyed (opaque? monochrome? how many
   distinct colours?), then tried as a palette picture (type 3, ordered by
   frequency and by brightness), grey (type 0), grey-plus-alpha (type 4), RGB
   (type 2, with a tRNS key when a single clear value exists) or RGBA (type 6).
3. **Screen layouts** — each layout times each filter rule gets one level-6
   compression; only the few within five percent of the best survive.
4. **Refine rows** — on the winning layout, every row's filter is re-picked by
   its true compressed size: each of the five filters is deflated at level 4
   using the previous 32 KiB as a dictionary, and the shortest wins.
5. **Finish** — the survivors are squeezed at level 9, trying memory levels 8
   and 9 with the default and filtered strategies, and the smallest file wins.
   (Memory level 9 loses on most of these pictures but wins on a few, so both
   get tried.)

The program uses only Node's own libraries (`fs`, `path`, `zlib`). It never
touches the network, never rolls dice, and every choice follows from the
pixels alone, so two runs write byte-identical files.

## Practice-set numbers

Measured on the kit's practice set of eight screenshots by running
`node main.ts` with `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` pointed at
the kit's practice folders:

| id | theme | bytes | scale | score |
|----|-------|------:|------:|------:|
| i001 | flat | 12496 | 13547 | 718.4 |
| i002 | rich | 51852 | 55063 | 705.5 |
| i003 | alpha | 106527 | 107892 | 675.1 |
| i004 | grey | 105605 | 110521 | 696.3 |
| i005 | flat | 16552 | 18669 | 742.3 |
| i006 | rich | 178606 | 185295 | 690.7 |
| i007 | alpha | 60890 | 64285 | 701.9 |
| i008 | grey | 24897 | 26807 | 714.2 |

Practice total: **705542** (705.5 points on average), against the house
baseline fixed-paeth 1.0.0 at **420399**. The kit's own checker verifies every
output pixel exact. A full run takes about 24 seconds for the set, inside the
sixty-second budget, and repeating it produces byte-identical output.
