"""Re-run the Android regression suites against the verified RC4 mockTest only."""
from cases import guard, q, x, out, sys, json, version
guard()
meta=json.loads((out/'apk-identity.json').read_text(encoding='utf8'))
apk=meta['files']['mocktest']
assert meta['allPass'] and apk['versionCode']==version
assert q.adb_shell('sha256sum $(pm path '+q.PKG+'|cut -c9-)').split()[0]==apk['fileSha256']
if 'switch' in sys.argv:
 sys.path.insert(0,'tests/android/rc3')
 import stress
 stress.O=out
 import switch_cases
 switch_cases.switches()
else:
 x.OUT_DIR=str(out/'mocktest')
 x.EXPORT_DIR=str(out/'mocktest'/'exports')
 (out/'mocktest'/'exports').mkdir(parents=True,exist_ok=True)
 sys.exit(x.main())
