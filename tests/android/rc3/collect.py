"""Collect machine-readable checks from the isolated local run only."""
from pathlib import Path
import json, hashlib
root=Path('logs/rc3/build31')
out=root/'full'
def load(path):
    return json.loads(path.read_text(encoding='utf8'))
def write(name,data):
    (out/name).write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding='utf8')
def lines(name):
    return [json.loads(x) for x in (out/name).read_text(encoding='utf8').splitlines()]
identity=load(out/'apk-identity.json')
apk=identity['files']['preview']
sha=hashlib.sha256(Path(apk['path']).read_bytes()).hexdigest()
assert identity['allPass'] and sha==apk['fileSha256']
m=load(out/'performance-summary.json')
cross=load(out/'cross-audit.json')
cold=load(out/'afterCold.json')
suite=load(root/'mocktest/rc1-mocktest-summary.json')
requests=lines('mock/mock-requests.jsonl')
write('real-api-quota-ledger.json',dict(scope='Build 31 full local emulator suite only',
    mockCompletedRecords=len(requests),realCallsLaunchedByRunner=0,actualBill=None,
    basis='Local mock TLS endpoints and synthetic credentials. No real API suite launched.'))
observed=lines('extra-main.jsonl')
timeline=[x[0] for x in observed]
write('regression-summary.json',dict(head=identity['runMeta']['headSha'],previewSha256=sha,
    upgradeEqual=load(root/'before30.json')==load(root/'after31.json')==load(root/'restart31.json'),
    continuousSeconds=timeline[-1]-timeline[0],largestProbeIntervalSeconds=max(b-a for a,b in zip(timeline,timeline[1:])),
    probe=m['continuous']['main'],playback=m['playback'],missing=cold['missing'],backup=cold['verified'],
    crossBookRepeats=len(cross['repeats']),alreadyCommitted=sum(x['previouslyCommitted'] for x in cross['repeats']),
    fault=[x[2] for x in lines('faults.jsonl')],coldFault=lines('coldFault.jsonl')[-1][2],
    X={k:v['status'] for k,v in suite['cases'].items()},real='NOT RUN',
    priorBrowser={k:load(root/(k+'.json'))['allPass'] for k in ['m4','pwa']}))
assert len(suite['cases'])==12 and suite['allPass']
