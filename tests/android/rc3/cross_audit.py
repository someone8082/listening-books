"""Compare repeated mock requests with the last observed durable checkpoint."""
from pathlib import Path
import json
o=Path('logs/rc3/build31/full')
snapshots=[json.loads(x) for x in (o/'cross.jsonl').read_text(encoding='utf8').splitlines()]
requests=json.loads((o/'cross-stats.json').read_text(encoding='utf8'))['requests']
final=json.loads((o/'cross-book-annotation.json').read_text(encoding='utf8'))['after']
seen=set()
report=[]
for r in sorted(requests,key=lambda x:x['start']):
    assert len(r['chapterIds'])==1 and not r['mixedBooks']
    k=r['chapterIds'][0]
    cid=k[0]+':'+str(int(k[1:])-1)
    if cid in seen:
        previous=[x for t,_,s in snapshots if t*1000<r['start'] for x in s['rows'] if x['id']==k[0]]
        assert previous
        report.append(dict(id=cid,previouslyCommitted=cid in previous[-1]['committed'],pending=cid in previous[-1].get('remaining',[])))
    seen.add(cid)
committed={cid for b in final for cid in b['committed']}
audit=dict(count=len(requests),unique=len(seen),committed=len(committed),uncommitted=sorted(seen-committed),repeats=report)
(o/'cross-audit.json').write_text(json.dumps(audit,indent=2),encoding='utf8')
print(len(requests),len(seen),len(committed),seen-committed,len(report),sum(x['previouslyCommitted'] for x in report),sum(x['pending'] for x in report))
assert len(snapshots)==20 and committed<=seen
assert all(x['pending'] and not x['previouslyCommitted'] for x in report)
