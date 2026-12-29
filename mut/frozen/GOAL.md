# The goal of #628, frozen before the run (29 Dec 2026)

The decision (orchestrator, 29 Dec): "over a fixed list of scenes and seeds, written down BEFORE the run, the new helper fills at least as many closes in each group within the noise (state it), clearly more in all, no stranger can push it below the old one, and it stays inside its request limit. Scenes of rounds 1 to 7 are on that list with the counts as they are, better and worse."

Written down here and pushed before any of it was run on the code that it judges. What was seen of that code before: some 25 scenes at starts, with records away and with strangers, by hand; the rest of the old list was seen on its predecessor b6151be9.

* The list: `list.txt`, made by `make_list.py` from `old.txt` and `council7.txt` (1,894 scenes of rounds 1 to 7, the councils' own too, with their seeds) and new scenes with seeds that were never run (97001 and up). Each on o = 5b7098fb, which runs now, and x = the head. y = cd0d18f3 (round 6) for the strangers' markets, for comparison only, no rule.
* What is counted: closes that owners asked for and that were filled in time, as the scene prints them. A scene without a figure fails the run.
* `judge.py` puts each scene into a group by its script and arguments, not by its result.

1. In each group x fills at least as many as o within the noise. The noise is one standard error of the paired differences, the root of the sum of their squares (a scene with the same seeds on both codes is one pair). Allowed is a shortfall of two of them, and never more than 2 % of the closes asked for in the group.
2. In all: more by at least three standard errors and by at least 5 % of the closes asked for.
3. Scenes with a stranger, each kind for itself (the same arguments, all seeds together): x not below o by more than two standard errors of a count of that size, 2 * sqrt(2 * n * q * (1 - q)).
4. The helper's requests with a node that has no fault: at most twice its set rate in any 60 s (half a minute is saved up, a start included), and at most 1.35 times on average over a run of two minutes or more. With a node that refuses, loses or fails, what failed is asked again; that is given for both codes, without a bound.
5. No rule, but all are named: every kind in which x filled fewer than o, with its size.

The run decides. If the code has to change after it, the list, the groups and the numbers above stay, and the whole list is run again.
