import sys,time,json,threading,inspect,pathlib,traceback
sys.path.insert(0,'tests/android')
import rc2_emulator_perf_suite as rc
q=rc.qg
O=pathlib.Path('logs/rc3/build31/full')
if not __debug__: raise RuntimeError('Assertions required for disposable emulator guard')
assert q.adb_shell('getprop ro.kernel.qemu')=='1' and q.SERIAL=='emulator-5554' and q.adb_shell('getprop ro.boot.qemu.avd_name')=='qinggu_api36_clean'
def verify(h):
 assert q.adb_shell('sha256sum $(pm path '+q.PKG+'|cut -c9-)').split()[0]==h
def log(*a):
 print(time.strftime('%H:%M:%S'),*a,flush=True)
def seed(n=410):
 js=next(i for i in rc.seed_xiaomi_scale_library.__code__.co_consts if isinstance(i,str) and 'indexedDB' in i)
 js=js.replace('120','70').replace('15章','65章').replace('c < 15;', 'c < 65;').replace('chapterCount: 15','chapterCount: 65').replace('k < 20;',f'k < {n};').replace('length: 16',f'length: c===0 ? 16 : {n}')
 js=js.replace("tx.objectStore('characters').put(b3Narr);","""tx.objectStore('characters').put(b3Narr);
 for(let i=0;i<84;i++)tx.objectStore('characters').put({...b2Lead,id:b2Id+':extra-'+i,name:'配角'+i,sentenceCount:0});""")
 log(q.cdp(js))
 q.cdp('location.reload();1')
 time.sleep(3)
def act(js,delay=.4):
 r=q.cdp(js)
 if not r: raise ValueError(js[:120])
 time.sleep(delay)
 return r
def click(label,sel='button'):
 act("(()=>{let b=[...document.querySelectorAll('"+sel+"')].find(x=>x.textContent.includes('"+label+"'));if(b&&!b.disabled){b.click();return true}return false})()")
def book(k):
 q.click_tab('书架')
 time.sleep(.45)
 act("(()=>{let c=[...document.querySelectorAll('.book-card')].find(x=>x.textContent.includes('书"+k+"'));let b=[...c.querySelectorAll('button')].find(x=>x.textContent.includes('打开本书'));b.click();return true})()",.7)
stop=threading.Event()
def probe(ann,prefix=''):
 p=rc.DualWebViewProber()
 with (O/(prefix + ('ann.jsonl' if ann else 'main.jsonl'))).open('w') as f:
  while not stop.is_set():
   t=time.monotonic()
   state='absent'
   try:
    target=next((x for x in rc.list_cdp_targets() if x.get('type')=='page' and ('annotation.html' in x.get('url',''))==ann),None)
    if target:
     ok,ms=p._probe_ws(target['webSocketDebuggerUrl'],30)
     state='ok' if ok else 'error'
   except Exception as e: state=str(e)
   print(json.dumps([round(t,3),state,round((time.monotonic()-t)*1000,2)]),file=f,flush=True)
   stop.wait(.25)
