# one planted fault (or none, or the code before), then the rows that must notice it. Only for measuring
import subprocess,sys
P='src/lean/price/'
S='slow='
M=[('halt','nothing broken',None,None,None),
('halt','OLD: the code of 6fca6c48','OLD',None,None),
('halt','the wait is 20 s','nodes.ts','QUIET_MS = 60_000','QUIET_MS = 20_000'),
('halt','a slow chain counts as standing','nodes.ts','SLOW_MS = 4_000','SLOW_MS = 1_500'),
('halt','a stop is seen after 5 minutes only','nodes.ts','WATCH_MS = 60_000','WATCH_MS = 300_000'),
('halt','a stop is seen after 25 s','nodes.ts','WATCH_MS = 60_000','WATCH_MS = 25_000'),
('halt','the newest slot is not remembered','nodes.ts','top = Math.max(slot, was);','top = slot;'),
('halt','no wait after it goes on','nodes.ts','this.stands = !this.stands; this.stoodAt = t; this.seen = this.stands','this.stands = !this.stands; this.seen = this.stands'),
('halt','it goes on with the first new slot','nodes.ts','this.stands ? rise >= WATCH_MS','this.stands ? rise > 0'),
('halt','nothing is taken from the disk','index.ts','nodes.forEach((n, i) => n.recall(x[i]))','void x'),
('halt','the disk is written every 10 minutes only','index.ts','SAVE_MS = 10_000','SAVE_MS = 600_000'),
('halt','the word counts all the same','index.ts','if (nodes[i]!.stood) {','if (false) {'),
('halt','one that stands silences all','index.ts','if (nodes[i]!.stood) {','if (nodes.some((n) => n.stood)) {'),
('halt','our clock set back is not noticed','nodes.ts','if (last && t < last[0] - 3_000)','if (false)'),
('halt','our clock set back by a second is as by an hour','nodes.ts','t < last[0] - 3_000','t < last[0]'),
('halt','a slot far too high is held','nodes.ts','while (slot < this.top - SOME && error(this.top))','while (false)'),
('halt','the first leap is gone back to for ever','nodes.ts','!low || this.seen[0]![0] > low[0]','!low'),
('halt','a small dip is a return','nodes.ts','slot < this.top - SOME && error','slot < this.top && error'),
('halt','any much lower slot is a return','nodes.ts','near.some((o) => !o.stood && reach(o.top, o.heardAt) < n && others.every((p) => p === o || !p.stands || !!p.before || p.top <= o.top)) && near.every((o) => reach(o.said, o.heardAt) < n)','near.length > 0'),
('halt','a stop that nobody saw does not count','nodes.ts','!this.stands && t - this.wentAt >= WATCH_MS','false'),
('halt','an empty disk is as good as a full one','nodes.ts','!this.stands && t - this.wentAt >= WATCH_MS','!this.stands && Number.isFinite(this.wentAt) && t - this.wentAt >= WATCH_MS'),
('halt','a new slot is of the moment that shows it','nodes.ts','this.wentAt = this.heardAt;','this.wentAt = t;'),
('halt','up to when it went on is not remembered','nodes.ts','if (ok(m.wentAt)) this.wentAt = m.wentAt;',''),
('halt','nobody is asked for his slot','index.ts','BEAT_MS = 15_000','BEAT_MS = 1e12'),
('halt','the room rises in the stop','room.ts','goes ? Math.min','true ? Math.min'),
('halt','a standing chain is seen by the slow rule only','nodes.ts',' || slot <= was && t - this.wentAt >= WATCH_MS',''),
('halt','the mean of just before the stop is posted','index.ts','return !n || !goes() ||','return !n ||'),
('halt','the last reading of just before is given','index.ts','(goes() ? newest.get(id) : undefined)','newest.get(id)'),
('halt','one that is silent counts as going','nodes.ts','!this.stood && this.env.now() - this.wentAt < WATCH_MS','!this.stood'),
('halt','who falls silent counts for a minute from its last answer (as in round 1)','nodes.ts','this.env.now() - this.wentAt < WATCH_MS','this.env.now() - this.heardAt < WATCH_MS'),
('halt','it is held to its newest for half an hour only (as in round 1)','nodes.ts','top = Math.max(slot, was);','top = t - this.heardAt > 1_800_000 ? slot : Math.max(slot, was);'),
('halt','what was before a leap is gone back to unasked, and no other one confirms the leap (as in round 1)','nodes.ts',('(others.length ? near.some','near.some((o) => reach(o.top, o.heardAt) >= last[1])'),('(others.length && !this.before ? near.some','false')),
('halt','a leap is never confirmed','nodes.ts','near.some((o) => reach(o.top, o.heardAt) >= last[1])','false'),
('halt','one that names less is enough to strike out','nodes.ts','near.every((o) => reach(o.said, o.heardAt) < n)','near.some((o) => reach(o.said, o.heardAt) < n)'),
('halt','nobody need have been without that number','nodes.ts','near.some((o) => !o.stood && reach(o.top, o.heardAt) < n && others.every((p) => p === o || !p.stands || !!p.before || p.top <= o.top)) && ','near.length > 0 && '),
('halt','one that stands may strike out','nodes.ts','!o.stood && reach(o.top','reach(o.top'),
('halt','one below where the third stood may strike out','nodes.ts',' && others.every((p) => p === o || !p.stands || !!p.before || p.top <= o.top)',''),
('halt','who was not heard for long has a say','nodes.ts','near = others.filter((o) => t - o.heardAt < WATCH_MS)','near = others'),
('halt','nobody is held to where another one stood','nodes.ts','if (others.some((o) => o.on > 0 && o.on >= was && o.on - was < DEEP && o.said >= o.on - SOME)) this.stoodAt = t;',''),
('halt','held while the other one stands only','nodes.ts','others.some((o) => o.on > 0','others.some((o) => o.stands && o.on > 0'),
('halt','held to a number far too high','nodes.ts',' && o.on - was < DEEP',''),
('halt','who never stood holds those who begin anew','nodes.ts','o.on > 0 && ',''),
('halt','a held one waits from its last old slot','nodes.ts','o.on >= was && o.on - was','o.on >= top && o.on - top'),
('halt','held to a number that is named no more','nodes.ts',' && o.said >= o.on - SOME',''),
('halt','held to a leap that nobody confirmed','nodes.ts','if (this.stands && !this.before && slot >= top','if (this.stands && slot >= top'),
('halt','after a start with nothing the second answer is a stand','nodes.ts','same[0] && t - same[0][0] >= WATCH_MS / 2','same[0]'),
('halt','a number counts as repeated when it was not passed','nodes.ts',' && slot >= top - SOME && same[0]',' && same[0]'),
('halt','where it stood is not on the disk','nodes.ts','if (isSlot(m.on)) this.on = m.on;',''),
('halt','it stands and forgets since when','nodes.ts','this.seen = this.stands ? same : [];','this.seen = [];'),
('halt','since when it repeats its slot is not on the disk','nodes.ts',' || l[i - 1]![1] < x[1] && x[1] === l.at(-1)![1]',''),
('halt','our clock set back: the newest is forgotten','nodes.ts','this.seen = [[t, last[1]]];','this.seen = [];'),
('room','nothing broken',None,None,None),
('room','OLD: the code of 302818a4','OLDROOM',None,None),
('room','the volume counts twice the depth','room.ts','VOLUME_MOST = 1;','VOLUME_MOST = 2;'),
('room','no tie to the depth','room.ts','Math.min(VOLUME_MOST * own, VOLUME_SHARE * fee * dexVol24hUsd)','VOLUME_SHARE * fee * dexVol24hUsd'),
('room','no weight by the fee','room.ts','VOLUME_SHARE * fee * dexVol24hUsd','VOLUME_SHARE * dexVol24hUsd'),
('room','the volume does not count at all','room.ts','VOLUME_MOST = 1;','VOLUME_MOST = 0;'),
('room','a falling fee counts by the first one','pools.ts','Math.max(0, first - (steps * cut) / 1e3)','first'),
('room','a falling fee by parts counts by the first one','pools.ts','Math.max(0, 1 - cut / 1e4) ** steps','1'),
('room','a kind that nobody knows counts by its first fee','pools.ts','** steps : 0;','** steps : first;'),
('room','words by the rule before count','room.ts','s.rule === this.rule ? {}','true ? {}')]
if __name__=='__main__':
    if sys.argv[1]=='n': print(len(M)); sys.exit()
    kind,name,f,a,b=M[int(sys.argv[1])]
    if f=='OLD':
        # the old three files as they were; the merged tests ask for two exports more
        for x in ('nodes','index','room'): open(P+x+'.ts','w').write(subprocess.run(['git','show',f'6fca6c48:{P}{x}.ts'],capture_output=True,text=True,check=True).stdout)
    elif f=='OLDROOM':
        for x in ('pools','room'): open(P+x+'.ts','w').write(subprocess.run(['git','show',f'302818a4:{P}{x}.ts'],capture_output=True,text=True,check=True).stdout)
    elif f:
        s=open(P+f).read(); assert s.count(a)==1,(name,s.count(a)); open(P+f,'w').write(s.replace(a,b))
    o=subprocess.run(['node','--import','tsx/esm','--test',*([P+'halt.test.ts'] if kind=='halt' else [P+'room-volume.test.ts',P+'pools.test.ts'])],capture_output=True,text=True).stdout
    red=sorted({l.split(' (')[0][2:] for l in o.split('\n') if l.startswith('✖') and 'failing' not in l}); green=sum(l.startswith('✔') for l in o.split('\n'))
    print(f'RESULT\t{kind}\t{name}\t{len(red)} red\t{green} green\t'+' || '.join(r[:110] for r in red[:60 if (f or '').startswith('OLD') or not f else 4]))
    if not f: print(o[-6000:])
