# Examples and measurements, not bounds
Printed by `scripts/halt-figures.ts`; `halt.test.ts` compares this file with it, whole.

**No sum and no time here is a limit of anything.** A larger move, positions from before that are worth more by now, several markets or another failure of the providers bring other ones, larger ones too.

## 1. The price of before is served after a stop: what a pool of ours loses
**Assumed.** A pool of $10,000. $1,900 is opened on a side, for 1.8 %; a close is free. The price of the token has moved while the chain stood, and nobody has traded in its pools yet. One new order at the old price; and the losing side, opened at the old price, closes at it and does not pay what it lost.

| the price moved by | one new order | closes of the losing side | together | run on the program files, 29 Dec 2026 |
| --- | --- | --- | --- | --- |
| 0.5 % | $0 | $9.50 | $9.50 | no |
| 1 % | $0 | $19 | $19 | no |
| 1.3 % | $0 | $24.70 | $24.70 | no |
| 1.5 % | $0 | $28.50 | $28.50 | no |
| 1.8 % | $0 | $34.20 | $34.20 | no |
| 2 % | $3.80 | $38 | $41.80 | the same |
| 3 % | $22.80 | $57 | $79.80 | the same |
| 5 % | $60.80 | $95 | $155.80 | the same |
| 10 % | $155.80 | $190 | $345.80 | the same |
| 20 % | $345.80 | $380 | $725.80 | the same |
| 30 % | $535.80 | $570 | $1,105.80 | no |
| 50 % | $915.80 | $950 | $1,865.80 | no |

The same with a losing side from before: longs that were opened at a lower price, the token has risen to m times that before the stop, and falls by 20 % in it. They are worth m times what was opened, and the limit on openings does not bind them (arithmetic only):

| m | the losing side is worth | its closes | with one new order |
| --- | --- | --- | --- |
| 1 | $1,900 | $380 | $725.80 |
| 1.5 | $2,850 | $570 | $915.80 |
| 2.5 | $4,750 | $950 | $1,295.80 |
| 5 | $9,500 | $1,900 | $2,245.80 |
| 10 | $19,000 | $3,800 | $4,145.80 |

Ten markets priced in SOL, a pool of $10,000 each, SOL 20 % up, all opened at the old price: $7,258.00.

## 2. What the wait costs, measured in made-up time
From which length on a stop counts, for a provider that is asked for its slot every 3 s (a look) or every 15 s (nothing else is wanted of it): the shortest that can, and the shortest that does whenever it begins (6 beginnings tried):

| slots of | asked every 3 s: can | does | asked every 15 s: can | does |
| --- | --- | --- | --- | --- |
| 220 ms | 54 s | 57 s | 30 s | 43 s |
| 400 ms | 54 s | 55 s | 30 s | 43 s |
| 600 ms | 52 s | 52 s | 30 s | 43 s |
| 1000 ms | 46 s | 46 s | 30 s | 43 s |
| 1500 ms | 38 s | 38 s | 29 s | 38 s |
| 2000 ms | 31 s | 31 s | 29 s | 31 s |

The chain stands for ten minutes and goes on from a slot that lies before the newest one that was named. Nobody has a price until two providers have a word, and that is a minute after the chain has passed that one: there is no shorter way by itself, because nodes that start again in a stop show the same numbers. Slots of 400 ms, asked every 3 s. The program lets anybody end a market whose mark is more than 4,500 slots old, and the robot posts a new one at 3,375 at the latest while it has a price. So by this wait alone those can be ended whose mark was already so old when the chain went on (arithmetic, not run):

| it goes on so many slots before | two have a word after | slots made until then | can be ended: marks older than |
| --- | --- | --- | --- |
| 0 | 66 s | 165 | none |
| 100 | 108 s | 270 | none |
| 1,000 | 468 s | 1,170 | 3,330 slots |
| 3,000 | 1266 s | 3,165 | 1,335 slots |
| 5,000 | 2067 s | 5,168 | every market |

No stop, but one provider names slots that are 100,000 too high for 90 s and is right again: 0 s without a word after that. When it leaps by 100,000 once more before it is right again: 0 s. The two others are right all the time.

The feed and the robots with the code of e1dc0ce5 (GitHub 52810646629) in a made-up world: three providers, one market priced in SOL. SOL is 20 % up when the chain goes on, and the pools hear of it 40 slots later. Seconds from the end of the stop to the first price: the middle one of 5 seeds, the longest in brackets. "Old": prices of before that were served after the end.

| slots of | a stop of | orders | old | robots | old | orders before #661 | old | robots before #661 | old |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 220 ms | 30 s | 0 s (0) | 89 | 1 s (1) | 160 | 0 s (0) | 89 | 1 s (1) | 164 |
| 220 ms | 61 s | 64 s (64) | 0 | 75 s (77) | 0 | 2 s (2) | 90 | 1 s (1) | 170 |
| 220 ms | 70 s | 64 s (64) | 0 | 74 s (75) | 0 | 2 s (2) | 87 | 1 s (1) | 170 |
| 220 ms | 80 s | 64 s (64) | 0 | 75 s (75) | 0 | 1 s (1) | 89 | 1 s (1) | 165 |
| 220 ms | 90 s | 64 s (64) | 0 | 75 s (76) | 0 | 0 s (0) | 89 | 1 s (1) | 160 |
| 220 ms | 120 s | 64 s (64) | 0 | 75 s (76) | 0 | 0 s (0) | 90 | 1 s (1) | 164 |
| 220 ms | 600 s | 64 s (64) | 0 | 75 s (76) | 0 | 0 s (0) | 89 | 1 s (1) | 160 |
| 220 ms | 1500 s | 64 s (64) | 0 | 75 s (76) | 0 | 0 s (0) | 90 | 1 s (1) | 164 |
| 400 ms | 30 s | 0 s (0) | 127 | 1 s (1) | 220 | 0 s (0) | 130 | 1 s (1) | 220 |
| 400 ms | 61 s | 67 s (67) | 0 | 77 s (79) | 0 | 2 s (2) | 126 | 1 s (1) | 210 |
| 400 ms | 70 s | 67 s (67) | 0 | 77 s (78) | 0 | 2 s (2) | 125 | 1 s (1) | 210 |
| 400 ms | 80 s | 67 s (67) | 0 | 77 s (79) | 0 | 1 s (1) | 129 | 1 s (1) | 221 |
| 400 ms | 90 s | 67 s (67) | 0 | 78 s (79) | 0 | 0 s (0) | 129 | 1 s (1) | 220 |
| 400 ms | 120 s | 67 s (67) | 0 | 78 s (79) | 0 | 0 s (0) | 128 | 1 s (1) | 220 |
| 400 ms | 600 s | 67 s (67) | 0 | 78 s (79) | 0 | 0 s (0) | 131 | 1 s (1) | 220 |
| 400 ms | 1500 s | 67 s (67) | 0 | 78 s (79) | 0 | 0 s (0) | 129 | 1 s (1) | 220 |
| 600 ms | 30 s | 0 s (0) | 172 | 1 s (1) | 268 | 0 s (0) | 174 | 1 s (1) | 280 |
| 600 ms | 61 s | 70 s (71) | 0 | 81 s (82) | 0 | 2 s (2) | 168 | 1 s (1) | 270 |
| 600 ms | 70 s | 70 s (71) | 0 | 81 s (82) | 0 | 2 s (2) | 168 | 1 s (1) | 270 |
| 600 ms | 80 s | 70 s (70) | 0 | 81 s (82) | 0 | 1 s (1) | 170 | 1 s (1) | 265 |
| 600 ms | 90 s | 70 s (70) | 0 | 80 s (81) | 0 | 0 s (0) | 170 | 1 s (1) | 268 |
| 600 ms | 120 s | 70 s (70) | 0 | 80 s (82) | 0 | 0 s (0) | 171 | 1 s (1) | 276 |
| 600 ms | 600 s | 70 s (70) | 0 | 81 s (82) | 0 | 0 s (0) | 175 | 1 s (1) | 276 |
| 600 ms | 1500 s | 70 s (71) | 0 | 81 s (82) | 0 | 0 s (0) | 172 | 1 s (1) | 268 |

The chain goes on all the time; ours is away and starts again. The longest time without a price for an order, the absence included:

| away for | disk kept | disk empty | before #661 |
| --- | --- | --- | --- |
| 2 s | 3 s (3) | 71 s (71) | 2 s (3) |
| 10 s | 10 s (10) | 79 s (79) | 10 s (10) |
| 20 s | 20 s (20) | 89 s (89) | 20 s (20) |
| 30 s | 30 s (30) | 99 s (99) | 30 s (30) |
| 40 s | 40 s (40) | 109 s (110) | 40 s (40) |
| 45 s | 45 s (45) | 114 s (114) | 45 s (45) |
| 50 s | 119 s (119) | 119 s (119) | 50 s (50) |
| 60 s | 129 s (130) | 129 s (130) | 60 s (60) |
| 120 s | 189 s (189) | 189 s (189) | 120 s (120) |

Nothing stops, but providers are at fault. Provider 1 does what is said, the two others have few calls (0.6 and 0.9 a second) and refuse a part of them. An order every 2 s. The longest time without a price in 1,200 s: the middle one of 12 seeds, the least and the most in brackets:

| provider 1 | the others refuse | now | readings | before #661 | readings |
| --- | --- | --- | --- | --- | --- |
| all well | 0 % | 5 s (5 to 5) | 990 | 5 s (4 to 5) | 990 |
| all well | 30 % | 86 s (59 to 169) | 253 | 75 s (55 to 88) | 287 |
| 1 stands | 0 % | 7 s (7 to 8) | 796 | 6 s (5 to 7) | 939 |
| 1 stands | 10 % | 62 s (49 to 82) | 248 | 26 s (18 to 31) | 440 |
| 1 stands | 30 % | 306 s (177 to 488) | 28 | 72 s (57 to 90) | 116 |
| 1 dead | 30 % | 276 s (225 to 466) | 24 | 219 s (130 to 430) | 30 |
