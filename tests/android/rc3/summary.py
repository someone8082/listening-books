"""Aggregate RC3 evidence offline. Preserve absent targets and failed probes."""
from pathlib import Path
import math, json, re, ast
o=Path('logs/rc3/build31/full')
def rows(name):
 with (o/(name+'.jsonl')).open(encoding='utf8') as f:
  for line in f:
   if line.endswith('\n'): yield json.loads(line)
def dump(name,obj):
 (o/(name+'.json')).write_text(json.dumps(obj,ensure_ascii=False,indent=2),encoding='utf8')
def distribution(xs):
 valid=[x for x in xs if x[1]=='ok']
 ts=[x[0]+x[2]/1000 for x in valid]
 ms=sorted(x[2] for x in valid)
 return {'n':len(ms),'missing':sum(x[1]=='absent' for x in xs),'fail':sum(x[1] not in ['absent','ok'] for x in xs),
 'spanSeconds':round(ts[-1]-ts[0],2) if ts else 0,'maxSuccessGapMs':round(1000*max((b-a for a,b in zip(ts,ts[1:])),default=0),1),
 **{f'p{p}':ms[math.ceil(len(ms)*p/100)-1] if ms else None for p in [50,95,99,100]},
 **{f'ge{t}':sum(v>=t for v in ms) for t in [250,500,1000,5000]},
 'spikes':[x for x in xs if x[2]>=1000][:10]}
log=(o/'soak.log').read_text(encoding='utf8').splitlines()
times={}
for l in log:
 for label in ['start','interactive end','sleep','awake','preplay','playing','played','end']:
  if l[9:].startswith(label+' '):
   t=re.search(r'\b\d{6,7}\.\d+',l)
   if t:times.setdefault(label,float(t[0]))
cycles=[l.split()[:6] for l in log if ' cycle ' in l]
report={'timestamps':times,'cycles':len(cycles),'failures':sum(' failure ' in l for l in log),'lastCycle':cycles[-1] if cycles else None,
 'backups':sum(' manual ' in l for l in log),'resumes':sum(' resume ' in l for l in log)}
for label in ['main','ann']:
 samples=list(rows(label))
 report[label]=distribution(samples)
 report[label+'Interactive']=distribution([x for x in samples if times['start']<=x[0]<times.get('interactive end',float('inf'))])
 report[label+'Awake']=distribution([x for x in samples if x[0]<times.get('sleep',float('inf')) or x[0]>times.get('awake',float('inf'))])
metrics=[x[2] for x in rows('metrics') if x[1]>=times['start']]
if metrics:
 m=metrics[-1]
 report['latest']={k:m[k] for k in ['ann','idle','audio']}
 report['lagMax']=max(x['ui']['eventLoopLag']['maxMs'] for x in metrics)
 report['longest']=max(x['ui']['longTasks']['maxMs'] for x in metrics)
 report['backup']={k:v for k,v in m['backup'].items() if k in ['commitCount','maxCommitMs','maxLockHoldMs','maxLockWaitMs','staleConflicts','cipherCacheHits','cipherCacheMisses']}
 dump('backup-performance',m['backup'])
frames=[x[2] for x in rows('frames') if x[1]>=times['start']]
if frames:
 report['frames']=frames[-1]['frames']
 report['peak']={k:max(x.get(k,0) for x in frames) for k in ['JSHeapUsedSize','Nodes','JSEventListeners']}
for kind in ['llm','tts']:
 xs=[r for r in rows('soak-requests' if (o/'soak-requests.jsonl').exists() else 'mock/mock-requests') if r.get('kind')==kind and r.get('end')]
 if xs:
  report[kind]={'requests':len(xs),'duration':(max(x['end'] for x in xs)-min(x['start'] for x in xs))/1000,'bad':sum(x['status']!=200 for x in xs),'mixed':sum(x['mixedBooks'] for x in xs)}
plays=[l.split(maxsplit=3) for l in log if l[9:].startswith(('playing ','played '))]
if plays:
 counts=[ast.literal_eval(p[-1])['audioEnded'] for p in plays]
 report['playback']={'seconds':float(plays[-1][2])-float(plays[0][2]),'sampleCount':len(plays),
  'minProgress':min((b-a for a,b in zip(counts,counts[1:])),default=0),'last':ast.literal_eval(plays[-1][-1])}
if (o/'extend.log').exists():
 ext=(o/'extend.log').read_text(encoding='utf8').splitlines()
 points={l.split()[1]:float(l.split()[2]) for l in ext if l[9:].startswith(('continuous-start ','second-sleep ','second-awake ','extended-end '))}
 samples=list(rows('extra-main'))
 report['continuous']=dict(points=points,main=distribution(samples),asleep=sum('mWakefulness=Asleep' in l for l in ext),
  cycles=sum(' cycle ' in l for l in ext),backups=sum(' manual ' in l for l in ext))
 for key,lo,hi in [('beforeSleep','continuous-start','second-sleep'),('sleep','second-sleep','second-awake'),('afterSleep','second-awake','extended-end')]:
  if lo in points:report['continuous'][key]=distribution([x for x in samples if points[lo]<=x[0]<points.get(hi,float('inf'))])
 frames=[x[2] for x in rows('extraFrames')]
 if frames:
  report['continuous']['frameFirst']=frames[0]['frames']
  report['continuous']['frameLast']=frames[-1]['frames']
  report['continuous']['peakHeap']=max(x['JSHeapUsedSize'] for x in frames)
dump('performance-summary',report)
for k in ['cycles','failures','lastCycle','mainInteractive','annInteractive','lagMax','longest','llm','tts','frames']: print(k,report.get(k))
