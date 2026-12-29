# The goal of #628 for round 10, frozen before the run (29 Dec 2026)

**What changed, who changed it and why.** Rule 4 of GOAL.md said: "at most twice its set rate in any 60 s, and at most 1.35 times on average over a run of two minutes or more". The orchestrator, 29 Dec 21:10Z, after round 9: "CLOSES COUNT MORE than requests. New rule 4: at most 2.0 times the rate in any 60 s, at most 1.35 over any 5 minutes; a close is never the one that waits for it." Why: a burst of 96 requests a minute hurts nobody, an owner who can not close does. My form of round 9 kept the old rule better and cost owners closes: 83 of 150 where 25 markets are launched at once, round 8's code fills 150.
Rules 1, 2, 3 and 5, the list of 2,156 scenes, its groups and its noise are those of GOAL.md, unchanged (../frozen/, commit b0e50e95).

**What is judged first:** the code of round 8, 1025ce18, as it is, with the sentences of round 8's finding 2 only. A new form only if that one does not hold.

**Added scenes** (`list10.txt`, made by `make_list10.py`), because the old list has none of these and nearly all of its runs are shorter than five minutes:
- starts: 10, 15, 20, 25 and 40 markets launched at once, an owner in each asks, at 60 and at 120 a minute; 25 markets one after the other;
- crowds of 60 owners, no stranger;
- the strangers of the councils of rounds 8 and 9 with their seeds, new seeds, and the control without him;
- long runs of eight minutes or more: each of those strangers at work all the time beside owners who go on asking, and crowds without one.
Seeds 98101 and up were never run before.

**Rules on them.** o = 5b7098fb, r = 1025ce18, x = the code that is judged.
4. With a node that is well, on both lists: at most 2.00 times the set rate in any 60 s, at most 1.35 times 5 minutes' worth in any 5 minutes. (A shorter run says nothing about five minutes; it is not counted for that.)
6. Each kind of the added scenes, all its seeds together: x fills no fewer than r and no fewer than o, beyond two standard errors of a count of that size, 2 * sqrt(2 * n * q * (1 - q)) and at least one close. Every kind in which x is below r or o at all is named.

**Seen before this was written:** round 8's code on the council's scenes of rounds 8 and 9 in their short form: up to 1.95 in 60 s, up to 1.57 on average over two minutes. None of the long runs and none of the new seeds on it; the long runs were tried on o, to see that they work.

If the code has to change after the run, lists, rules and judge stay and all is run again.
