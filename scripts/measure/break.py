# one planted fault (or none, or the old code), then the rows that must notice it. Only for measuring
import subprocess,sys,shutil
P='src/lean/price/'
M=[('base','the code before (ba5f4778)',None,None,None),('halt','nothing broken',None,None,None),
('halt','the wait is 20 s','nodes.ts','QUIET_MS = 60_000','QUIET_MS = 20_000'),
('halt','a slow chain counts as standing','nodes.ts','SLOW_MS = 4_000','SLOW_MS = 1_500'),
('halt','a stop is seen after 5 minutes only','nodes.ts','WATCH_MS = 60_000','WATCH_MS = 300_000'),
('halt','a stop is seen after 25 s','nodes.ts','WATCH_MS = 60_000','WATCH_MS = 25_000'),
('halt','the newest slot is not remembered','nodes.ts','let top = Math.max(slot, this.seen.at(-1)?.[1] ?? 0);','let top = slot;'),
('halt','no wait after it goes on','nodes.ts','this.stoodAt = t; this.seen','this.seen'),
('halt','it goes on with the first new slot','nodes.ts','this.stands ? rise >= WATCH_MS','this.stands ? rise > 0'),
('halt','nothing is taken from the disk','index.ts','nodes.forEach((n, i) => n.recall(x[i]))','void x'),
('halt','the disk is not written when it changes','index.ts','stand = st; rooms.save();','stand = st;'),
('halt','the word counts all the same','index.ts','if (nodes[i]!.stood) {','if (false) {'),
('halt','one that stands silences all','index.ts','if (nodes[i]!.stood) {','if (nodes.some((n) => n.stood)) {'),
('halt','our clock set back is not noticed','nodes.ts','if (last && t < last[0])','if (false)'),
('halt','a slot far too high is held','nodes.ts','this.before ??= this.seen','void this.seen'),
('halt','a small dip is a return','nodes.ts','slot < last[1] - SOME','slot < last[1]'),
('halt','any lower slot is a return','nodes.ts','&& slot > low[1] && !leaps(low)','&& !leaps(low)'),
('room','the volume counts twice the depth','room.ts','VOLUME_MOST = 1;','VOLUME_MOST = 2;'),
('room','no tie to the depth','room.ts','Math.min(VOLUME_MOST * own, VOLUME_SHARE * fee * dexVol24hUsd)','VOLUME_SHARE * fee * dexVol24hUsd'),
('room','no weight by the fee','room.ts','VOLUME_SHARE * fee * dexVol24hUsd','VOLUME_SHARE * dexVol24hUsd'),
('room','the volume does not count at all','room.ts','VOLUME_MOST = 1;','VOLUME_MOST = 0;')]
kind,name,f,a,b=M[int(sys.argv[1])]
if kind=='base':
    for x in ('nodes','index','room'): open(P+x+'.ts','w').write(subprocess.run(['git','show',f'ba5f4778:{P}{x}.ts'],capture_output=True,text=True,check=True).stdout)
if kind=='room':
    for x in ('room.ts','room-volume.test.ts','market.ts'): shutil.copy('scripts/measure/room/'+x,P+x)
if f:
    s=open(P+f).read(); assert s.count(a)==1,(name,s.count(a)); open(P+f,'w').write(s.replace(a,b))
o=subprocess.run(['node','--import','tsx/esm','--test',P+('room-volume' if kind=='room' else 'halt')+'.test.ts'],capture_output=True,text=True).stdout
red=sorted({l.split(' (')[0][2:] for l in o.split('\n') if l.startswith('✖') and 'failing' not in l}); green=sum(l.startswith('✔') for l in o.split('\n'))
print(f'RESULT\t{kind}\t{name}\t{len(red)} red\t{green} green\t'+' || '.join(r[:90] for r in red[:4]))
