# make_list10.py -> list10.txt : "TREE script args", trees o, r (and x once there is another form than r)
import json,sys
J=lambda d: "\\'"+json.dumps(d,separators=(',',':')).replace('"','\\"')+"\\'"; S=[]; new=iter(range(98101,99000)); N=lambda n:[next(new) for _ in range(n)]
def add(s,d,seeds): S.extend(f"{s} {J(d)} {x}" for x in seeds)
for pm in (60,120):
    for m in (10,15,20,25,40): add('risk9-first',{'M':m,'N':m,'pm':pm},N(6))
add('risk9-first',{'M':25,'N':25,'pm':60},[7002,7012,7013,99321,99322,99323]); add('risk9-first',{'M':25,'N':25,'each':8},[7002]+N(5)); add('risk9-first',{'M':0,'old':25,'N':25},[7041]+N(3))
for m,g in ((30,0),(30,2),(30,4),(30,6),(12,4),(60,4),(12,0)): add('attacker7-byhand',{'K':0,'M':m,'N':60,'gap':g},N(6))
add('attacker7-byhand',{'K':0,'M':30,'N':60,'gap':4},range(99121,99127))
L={'kind':'launch','every':3,'seats':4,'M':12,'N':60,'gap':3}; add('conv8-kinds',L,[8613,8614,*range(8621,8627)]+N(6)); add('conv8-kinds',{'kind':'end'},list(range(8651,8657))+N(4))
X5={'XM':50,'dust':40,'every':80,'M':24,'N':24,'gap':0,'warm':330}; X7={'XM':70,'unit':True,'dust':40,'every':100,'H':4,'hev':100,'M':6,'N':40,'gap':10,'tail':100}
add('attacker9-mix',X5,[9301,9302]+N(4)); add('attacker9-mix',{**X5,'XM':0,'dust':0,'every':0},[9301]+N(3)); add('attacker9-mix',X7,[9201,9204,99301,99302,99303]+N(3)); add('attacker9-mix',{'M':6,'N':40,'gap':10,'tail':100},[99301]+N(3))
add('risk9-buffer',{},[7101,99311,99312,99313]+N(4)); add('risk9-buffer',{'every':0},[99311]+N(3))
# eight minutes and more
add('attacker9-mix',{**{k:v for k,v in X7.items() if k!='tail'},'N':240,'gap':8},N(4)); add('attacker9-mix',{**X5,'N':240,'gap':8},N(4)); add('attacker9-mix',{**X7,'N':480,'gap':4,'M':24,'pm':120,'tail':0},N(3))
add('risk9-buffer',{'N':480,'gap':4},N(4)); add('risk9-buffer',{'N':600,'gap':3,'pm':120},N(2)); add('conv8-kinds',{**L,'N':480,'gap':4,'most':660},N(4)); add('conv8-kinds',{'kind':'end','N':240,'gap':8},N(4))
add('conv8-kinds',{'kind':'flick','N':240,'gap':8},N(3)); add('attacker7-byhand',{'K':0,'M':30,'N':480,'gap':4},N(4)); add('attacker9-mix',{'M':24,'N':240,'gap':8},N(3))
for w in ('new','flat'): S.extend(f"attacker3-flow 300 40 60 8 {w} {x} 40" for x in N(3))
open(sys.argv[1],'w').write('\n'.join(f'{t} {l}' for l in S for t in 'or')+'\n'); print(len(S),'scenes')
