# Examples, not bounds
Printed by `scripts/room-figures.ts`; `room-volume.test.ts` compares this file with it, whole.

**No sum here is a limit of anything.** The room is compared once, when somebody opens. Another path of the price, positions from before, more markets or several of these ways together bring other sums, larger ones too.
What a pool of ours can lose is not worked out here: that is the program's loss book, percolator-lean `companions/docs/pool-orders.md`, "Whoever can move the price".

**Assumed in every table, unless it says otherwise.** The token's pool is an ordinary one (x*y = k) that takes its fee from what is put in. Nobody else trades while he pushes. Our mark follows the pool at once. He fills his side whole at the room of the start, which does not move meanwhile. He pays us 1.1 % of what he opens and nothing for a close. The program's own limits (loss book, margin, stop) do not get in his way: with a small pool of ours they do. "Others' volume" is 2.2 times the depth in a day, from where on more volume adds nothing at 25 bp. "Before" is the rule before #657.

## 1. One push, begun with empty hands
Long while the price goes to k times what it was; at the top he closes and goes short; he sells back what he bought and fills the short up as the price falls.

| price to | depth | pool's fee | others' volume | room | long brings | short brings | pool's fees | he keeps | room before | he kept before |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1.5 times | $2,000,000 | 1 bp | none | $88 | $43 | $34 | $41 | $37 | $88 | $37 |
| 1.5 times | $2,000,000 | 1 bp | 2.2 times the depth | $176 | $86 | $69 | $41 | $114 | $2,288 | $1,970 |
| 1.5 times | $1,000,000 | 25 bp | none | $1,100 | $538 | $429 | $510 | $457 | $1,100 | $457 |
| 1.5 times | $1,000,000 | 25 bp | 2.2 times the depth | $2,200 | $1,076 | $858 | $510 | $1,424 | $2,200 | $1,424 |
| 1.5 times | $9,100,000 | 25 bp | none | $10,010 | $4,895 | $3,904 | $4,644 | $4,155 | $10,010 | $4,155 |
| 1.5 times | $9,100,000 | 25 bp | 2.2 times the depth | $20,000 | $9,780 | $7,800 | $4,644 | $12,936 | $20,000 | $12,936 |
| 1.5 times | $18,200,000 | 25 bp | none | $20,000 | $9,780 | $7,800 | $9,288 | $8,292 | $20,000 | $8,292 |
| 1.5 times | $18,200,000 | 25 bp | 2.2 times the depth | $20,000 | $9,780 | $7,800 | $9,288 | $8,292 | $20,000 | $8,292 |
| 2 times | $2,000,000 | 1 bp | none | $88 | $87 | $59 | $71 | $76 | $88 | $76 |
| 2 times | $2,000,000 | 1 bp | 2.2 times the depth | $176 | $174 | $119 | $71 | $222 | $2,288 | $3,735 |
| 2 times | $1,000,000 | 25 bp | none | $1,100 | $1,088 | $742 | $884 | $946 | $1,100 | $946 |
| 2 times | $1,000,000 | 25 bp | 2.2 times the depth | $2,200 | $2,176 | $1,484 | $884 | $2,776 | $2,200 | $2,776 |
| 2 times | $9,100,000 | 25 bp | none | $10,010 | $9,900 | $6,752 | $8,043 | $8,609 | $10,010 | $8,609 |
| 2 times | $9,100,000 | 25 bp | 2.2 times the depth | $20,000 | $19,780 | $13,490 | $8,043 | $25,227 | $20,000 | $25,227 |
| 2 times | $18,200,000 | 25 bp | none | $20,000 | $19,780 | $13,490 | $16,087 | $17,184 | $20,000 | $17,184 |
| 2 times | $18,200,000 | 25 bp | 2.2 times the depth | $20,000 | $19,780 | $13,490 | $16,087 | $17,184 | $20,000 | $17,184 |
| 3 times | $2,000,000 | 1 bp | none | $88 | $175 | $95 | $115 | $154 | $88 | $154 |
| 3 times | $2,000,000 | 1 bp | 2.2 times the depth | $176 | $350 | $189 | $115 | $424 | $2,288 | $6,896 |
| 3 times | $1,000,000 | 25 bp | none | $1,100 | $2,188 | $1,183 | $1,443 | $1,928 | $1,100 | $1,928 |
| 3 times | $1,000,000 | 25 bp | 2.2 times the depth | $2,200 | $4,376 | $2,366 | $1,443 | $5,299 | $2,200 | $5,299 |
| 3 times | $9,100,000 | 25 bp | none | $10,010 | $19,910 | $10,766 | $13,135 | $17,541 | $10,010 | $17,541 |
| 3 times | $9,100,000 | 25 bp | 2.2 times the depth | $20,000 | $39,780 | $21,511 | $13,135 | $48,156 | $20,000 | $48,156 |
| 3 times | $18,200,000 | 25 bp | none | $20,000 | $39,780 | $21,511 | $26,269 | $35,021 | $20,000 | $35,021 |
| 3 times | $18,200,000 | 25 bp | 2.2 times the depth | $20,000 | $39,780 | $21,511 | $26,269 | $35,021 | $20,000 | $35,021 |
| 10 times | $2,000,000 | 1 bp | none | $88 | $791 | $199 | $285 | $706 | $88 | $706 |
| 10 times | $2,000,000 | 1 bp | 2.2 times the depth | $176 | $1,582 | $399 | $285 | $1,696 | $2,288 | $25,467 |
| 10 times | $1,000,000 | 25 bp | none | $1,100 | $9,888 | $2,493 | $3,558 | $8,823 | $1,100 | $8,823 |
| 10 times | $1,000,000 | 25 bp | 2.2 times the depth | $2,200 | $19,776 | $4,986 | $3,558 | $21,204 | $2,200 | $21,204 |
| 10 times | $9,100,000 | 25 bp | none | $10,010 | $89,980 | $22,685 | $32,374 | $80,291 | $10,010 | $80,291 |
| 10 times | $9,100,000 | 25 bp | 2.2 times the depth | $20,000 | $179,780 | $45,325 | $32,374 | $192,731 | $20,000 | $192,731 |
| 10 times | $18,200,000 | 25 bp | none | $20,000 | $179,780 | $45,325 | $64,748 | $160,357 | $20,000 | $160,357 |
| 10 times | $18,200,000 | 25 bp | 2.2 times the depth | $20,000 | $179,780 | $45,325 | $64,748 | $160,357 | $20,000 | $160,357 |

For a dollar of room: 0.88 at 1.5 times, 1.66 at 2 times, 3.06 at 3 times, 11.26 at 10 times.

## 2. The same push by somebody who holds positions from before
He filled a long and a short, one in each of two seats, when the price was lower. The price then went to m times that without him. Both are worth m times what they were, and the room does not bind them. He closes the short, doubles the price, closes the long, and goes short on the way back as in 1. The depth has gone with the root of the price.

| price went to, without him | depth then | others' volume | room then | room now | each side is worth | from us | times the room now | pool's fees | he keeps |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 times | $9,100,000 | 2.2 times the depth | $20,000 | $20,000 | $20,000 | $33,050 | 1.65 | $8,043 | $25,007 |
| 1.5 times | $9,100,000 | 2.2 times the depth | $20,000 | $20,000 | $30,000 | $43,050 | 2.15 | $9,851 | $33,199 |
| 2 times | $9,100,000 | 2.2 times the depth | $20,000 | $20,000 | $40,000 | $53,050 | 2.65 | $11,375 | $41,675 |
| 2.5 times | $9,100,000 | 2.2 times the depth | $20,000 | $20,000 | $50,000 | $63,050 | 3.15 | $12,718 | $50,333 |
| 3 times | $9,100,000 | 2.2 times the depth | $20,000 | $20,000 | $60,000 | $73,050 | 3.65 | $13,931 | $59,119 |
| 5 times | $9,100,000 | 2.2 times the depth | $20,000 | $20,000 | $100,000 | $113,050 | 5.65 | $17,985 | $95,065 |
| 10 times | $9,100,000 | 2.2 times the depth | $20,000 | $20,000 | $200,000 | $213,050 | 10.65 | $25,435 | $187,615 |
| 1 times | $1,000,000 | none | $1,100 | $1,100 | $1,100 | $1,818 | 1.65 | $884 | $934 |
| 1.5 times | $1,000,000 | none | $1,100 | $1,347 | $1,650 | $2,535 | 1.88 | $1,083 | $1,452 |
| 2 times | $1,000,000 | none | $1,100 | $1,556 | $2,200 | $3,225 | 2.07 | $1,250 | $1,975 |
| 2.5 times | $1,000,000 | none | $1,100 | $1,739 | $2,750 | $3,899 | 2.24 | $1,398 | $2,501 |
| 3 times | $1,000,000 | none | $1,100 | $1,905 | $3,300 | $4,561 | 2.39 | $1,531 | $3,030 |
| 5 times | $1,000,000 | none | $1,100 | $2,460 | $5,500 | $7,135 | 2.90 | $1,976 | $5,158 |
| 10 times | $1,000,000 | none | $1,100 | $3,479 | $11,000 | $13,322 | 3.83 | $2,795 | $10,527 |

On the program files (controller 9db90da0, signed limit $20,000, council rw-room657-1230-r2, `prepush.out`; what the pool lost, sides of $19,900):

|  | our pool | way up | way back | together | times the limit |
| --- | --- | --- | --- | --- | --- |
| empty hands | $1,000,000 | $19,930 | $13,073 | $33,003 | 1.65 |
| both sides from before, price at 2.5 times | $1,000,000 | $49,794 | $13,027 | $62,821 | 3.14 |
| the same, way up only | $300,000 | $49,794 | not run |  |  |

## 3. Another share of the depth instead of 0.11 %, no volume part
$1,000,000 of depth at 25 bp, push as in 1, from empty hands. Below the multiple in the second column the sum is negative.

| share of the depth | positive from | 1.5 times | 2 times | 3 times | 5 times | 10 times |
| --- | --- | --- | --- | --- | --- | --- |
| 0.11 % | 1.03 times | $457 | $946 | $1,928 | $3,891 | $8,823 |
| 0.053 % | 2.02 times | -$44 | -$2 | $181 | $716 | $2,408 |
| 0.05 % | 2.46 times | -$71 | -$52 | $89 | $549 | $2,070 |
| 0.04 % | 5.06 times | -$159 | -$218 | -$218 | -$8 | $945 |
| 0.03 % | 11.52 times | -$247 | -$385 | -$524 | -$565 | -$181 |

## 4. Other ways on the same push
A doubling at 25 bp unless it says otherwise. "$1m": no volume, a room of $1,100. "$9.1m": others' volume, a room of $20,000.

| way | $1m | $9.1m |
| --- | --- | --- |
| as in 1 | $946 | $25,227 |
| down first (short), then up again (long): the same two legs, the short first | $946 | $25,227 |
| the token's pool holds nothing further than 25 % from the price, so past that the push is free | $1,550 | $30,727 |
| the liquidity in the token's pool is his, or something else pays for the push (a perp elsewhere, tokens that he sells anyway) | $1,830 | $33,270 |
| all that he pays us comes back to him (creator's share, stake) | $979 | $25,820 |
| the last two together | $1,862 | $33,863 |
| three times the price, and the pool is empty past 25 % | $3,091 | $58,747 |
| 2 markets of ours on the same token, each with the whole room | $2,776 | $58,498 |
| 3 markets of ours on the same token, each with the whole room | $4,606 | $91,768 |
| 50 % of our pool is his | $31 | $8,592 |
| 100 % of our pool is his | -$884 | -$8,043 |

## 5. Volume is paid once and counts for 24 hours
He trades 2.2 times the depth with himself and pays the pool's fee on it. The push of the day after which that has brought more than it cost:

| pool's fee | 1.5 times the price | doubled | three times |
| --- | --- | --- | --- |
| 1 bp | number 6 | number 4 | number 2 |
| 16 bp | number 6 | number 4 | number 2 |
| 25 bp | number 6 | number 4 | number 2 |

One push alone: from 4.53 times the price on (25 bp).
What one doubling brings with volume of his own, the best of 121 volumes from $1,000 to $1,000,000,000, its fees taken off:

| depth | pool's fee | before | now | now, without his volume |
| --- | --- | --- | --- | --- |
| $50,000 | 1 bp | $29,134 | $2 | $2 |
| $400,000 | 1 bp | $29,147 | $15 | $15 |
| $2,000,000 | 1 bp | $29,208 | $76 | $76 |
| $50,000 | 25 bp | $47 | $47 | $47 |
| $400,000 | 25 bp | $378 | $378 | $378 |
| $2,000,000 | 25 bp | $1,892 | $1,892 | $1,892 |

A doubling each half hour or quarter of an hour, a whole day, by the code of the room; the only volume is that of the pushes:

| every | depth | pushes | the first keeps | the last keeps | together |
| --- | --- | --- | --- | --- | --- |
| 30 min | $1,000,000 | 48 | $946 | $2,776 | $117,803 |
| 30 min | $9,100,000 | 48 | $8,609 | $25,227 | $1,070,842 |
| 15 min | $1,000,000 | 96 | $946 | $2,776 | $238,192 |
| 15 min | $9,100,000 | 96 | $8,609 | $25,227 | $2,165,099 |

## 6. Silence
A room of $2,100; then no provider answers, then two do again. The room by the code:

| silent for | after 1 minute | 1 hour | 5 hours | 10 hours |
| --- | --- | --- | --- | --- |
| 0 min | $2,100 | $2,100 | $2,100 | $2,100 |
| 30 min | $2,100 | $2,100 | $2,100 | $2,100 |
| 58 min | $2,100 | $2,100 | $2,100 | $2,100 |
| 59 min | $4 | $210 | $1,050 | $2,100 |
| 90 min | $4 | $210 | $1,050 | $2,100 |

## 7. What #657 changed
|  | room before | room now |
| --- | --- | --- |
| $100 left in a pool of 25 bp, $40m traded in the last 24 hours | $20,000 | $0.22 |
| $50,000 at 1 bp, $10m of volume (its fees: $1,000) | $5,002 | $4.40 |
| $2,000,000 at 1 bp, others' volume | $2,288 | $176 |
| $631,000 in a Meteora DAMM v2 pool whose fee fell from 99 % to 1 %, $256,000 of volume (1WIN; the fee was read as none before) | $128 | $822 |
| the same with $40m of volume | $20,000 | $1,388 |
| $1,000,000 at 25 bp, others' volume | $2,200 | $2,200 |
