# PNG Squeeze — Lossless PNG Recompressor

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun rank](https://make.fun/badge/skwanz001/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun reward](https://make.fun/badge/skwanz001/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG recompressor for 1280×720 RGBA screenshots, written for the
[make.fun bounty "Squeeze screenshots into the smallest PNG"](https://make.fun/bounty/png-squeeze-01-run-20261127)
(`png-squeeze-01-run-20261127`). Node 22, standard library only — no installs,
no external binaries.

## How it squeezes

1. **Decode** the stored, unfiltered RGBA input to raw pixels.
2. **Pick the cheapest exact form** for what the picture holds: a palette
   (colour type 3, transparent entries first so tRNS stays short) when there
   are at most 256 colours; grey (type 0) or grey+alpha (type 4) when every
   pixel is grey; RGB (type 2) or RGBA (type 6) otherwise; a single fully
   transparent colour becomes a tRNS key instead of an alpha channel.
3. **Choose a filter per row** — every row tried under all five PNG filters
   and kept by the cheapest of several yardsticks (least absolute filtered
   bytes, fewest distinct byte pairs, brute-force per-row zlib at level 4
   with the 32 KiB before it as dictionary). Each full candidate is weighed
   by zlib at level 6; the smallest wins.
4. **Re-encode** the winner with the best of three DEFLATE writers: a
   from-scratch encoder (hash-chain LZ77, 16,384 candidates a position, lazy
   matching, dynamic or fixed Huffman per block by exact bit cost) and zlib
   at level 9 with the default and filtered strategies. The smallest stream
   wins. Everything is a pure function of the input, so two runs write
   byte-identical files.

## Practice-set results (kit, 8 instances)

| instance | theme | bytes | scale | points |
|----------|-------|-------|-------|--------|
| i001 | flat | 12,053 | 13,547 | 740.2 |
| i002 | rich | 50,029 | 55,063 | 727.6 |
| i003 | alpha | 104,651 | 107,892 | 686.7 |
| i004 | grey | 105,392 | 110,521 | 697.6 |
| i005 | flat | 16,237 | 18,669 | 753.5 |
| i006 | rich | 178,840 | 185,295 | 689.9 |
| i007 | alpha | 60,106 | 64,285 | 710.0 |
| i008 | grey | 24,474 | 26,807 | 724.7 |

Mean 716.3 points — **score 716,268**. House baseline fixed-paeth scores
420,399 on the same set. All 8 outputs verified exact (every RGBA channel,
including fully-transparent pixels' colours) by the kit checker. Two runs
write byte-identical output. Runtime ≈ 35 s for all 8 (limit 60 s).

## Run it

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png`.

## License

MIT — see [LICENSE](LICENSE).
