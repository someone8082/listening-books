"""RC4 disposable emulator only. Set QG_BUILD and reverse mock ports 8443/9443 first."""
import sys,time,subprocess,json,hashlib,os
os.environ['NO_PROXY']='127.0.0.1,localhost'
from pathlib import Path
sys.path.insert(0,'tests/android')
import rc1_mocktest_suite as x
q=x.qg
version=int(os.environ.get('QG_BUILD','32'))
assert version in (32,33,34,35)
out=Path('logs/rc4') if version==32 else Path(f'logs/rc4/build{version}')
def guard():
 if not __debug__ or q.SERIAL!='emulator-5554' or q.PKG!='cn.qinggu.tts.mocktest' or q.adb_shell('getprop ro.kernel.qemu')!='1' or q.adb_shell('getprop ro.boot.qemu.avd_name')!='qinggu_api36_clean':raise RuntimeError('wrong device')
def wait(fn,timeout=40):
 end=time.monotonic()+timeout
 while time.monotonic()<end:
  if fn():return
  time.sleep(.4)
 raise TimeoutError(q.cdp("document.body.innerText.slice(-230)"))
def state():
 s=q.native_state() or {}
 return [s.get('status'),s.get('phase'),s.get('pausedForPlayback'),s.get('manualStopped'),sum(t.get('done',False) for c in s.get('chapters',[]) for t in c['segments']),s.get('message')]
def log(label):
 print(time.strftime('%H:%M:%S'),label,state(),q.native_http_stats(),q.mock_brief()['maxTTS'],flush=True)
def click(label,sel='button'):
 assert q.cdp("(()=>{const b=[...document.querySelectorAll("+json.dumps(sel)+")].find(x=>x.textContent.includes("+json.dumps(label)+"));if(!b||b.disabled)return false;b.click();return true})()"),label
 time.sleep(.55)
def prepare(v):
 guard()
 identity=json.loads(Path('logs/rc3/build31/apk-identity.json' if v==31 else out/'apk-identity.json').read_text(encoding='utf8'))
 assert identity['allPass']
 meta=identity['files']['mocktest']
 path=Path(meta['path'])
 assert meta['versionCode']==v and meta['package']==q.PKG and hashlib.sha256(path.read_bytes()).hexdigest()==meta['fileSha256']
 if q.adb_shell('sha256sum $(pm path '+q.PKG+'|cut -c9-) 2>/dev/null </dev/null').split(' ')[0]!=meta['fileSha256']:
  assert 'Success' in q.adb('install','-r',str(path))
 assert q.adb_shell('pm clear '+q.PKG)=='Success'
 q.adb_shell('pm grant '+q.PKG+' android.permission.POST_NOTIFICATIONS')
 q.adb_shell('svc power stayon true')
 q.mock_reset()
 q.mock_config(tts={'scenario':'normal','delayMs':100})
 q.cold_start()
 x.setup_mock_settings()
def setup(v=31,idx=0,delay=2300,second=False,other=False):
 prepare(v)
 q.cdp('location.reload();1');time.sleep(3)
 def tool(script,*args):subprocess.run([sys.executable,'tests/android/'+script+'.py',*args],check=True,stdout=subprocess.DEVNULL)
 if second:
  tool('cdp_setfile','--port','9333','--target','main','--fixture','B')
  time.sleep(1.5)
  q.click_tab('书架')
 tool('cdp_setfile','--port','9333','--target','main','--fixture','A')
 time.sleep(1.2)
 tool('cdp_book','open','--title','testbook_A_3ch','--expect-chapters','3')
 time.sleep(1)
 q.cdp("""(async()=>{const req=r=>new Promise(res=>r.onsuccess=()=>res(r.result)),d=await req(indexedDB.open('qinggu_tts_db')),tx=d.transaction('chapters','readwrite'),s=tx.objectStore('chapters');for(const c of await req(s.getAll())){for(const l of c.lines){l.styleTag='(轻声)';l.manualDirecting=true;l.isDialogue=true;l.text='“'+l.text+'”'}await req(s.put(c))}d.close();return true})()""")
 q.cdp('location.reload();1');time.sleep(2)
 tool('cdp_book','open','--title','testbook_A_3ch','--expect-chapters','3');time.sleep(.7)
 print(x.open_chapter_paused(idx))
 q.click_tab('本书');time.sleep(.8)
 q.mock_config(tts={'scenario':'normal','delayMs':delay})
 click('闲时缓存')
 if other:
  q.cdp("(()=>{let s=document.querySelectorAll('.modal select')[0];s.value='1';s.dispatchEvent(new Event('change',{bubbles:true}));return s.value})()")
  time.sleep(.5)
 q.cdp("""(()=>{let s=document.querySelectorAll('.modal select')[1];s.value='2';s.dispatchEvent(new Event('change',{bubbles:true}));return s.value})()""")
 time.sleep(.5)
 click('开始缓存','.modal button')
 wait(lambda:q.native_http_stats()['requests']>0)
 click('收起','.modal button')
 q.click_tab('播放');time.sleep(.6)
 log('before')
def export():
 click('','[data-testid=export-chapter-btn]')
 log('export')

def share():
 wait(lambda:bool(q.list_exported_files()),90)
 wait(lambda:'Chooser' in q.top_activity(),12)
 log('file')
 q.adb_shell('input keyevent 4')
 wait(lambda:'重新分享' in q.cdp('document.body.innerText'))
 click('关闭','.modal button')

def run(n,report):
 setup(version,0,36000 if n==1 else 6200,n==6,n==2)
 first=q.native_state()
 keys=lambda s:[t['cacheKey'] for c in s['chapters'] for t in c['segments']]
 original=keys(first)
 precached={t['cacheKey'] for c in first['chapters'] for t in c['segments'] if t.get('done')}
 if n==2:assert len(original)==24 and not precached
 report.update(start=q.mock_brief()['tts'],initial=state(),segments=len(original))
 assert first['status']=='running' and q.mock_brief()['activeTTS']==1
 q.mock_config(tts={'scenario':'normal','delayMs':480 if n in (3,6,7,8,10) else 150,'failSequence':['401'] if n==4 else []})
 if n==10:
  click('','button[aria-label="播放"]')
  x.pause_if_playing()
 export()
 if n==10:
  wait(lambda:state()[2])
  assert not q.native_state().get('exportOwner')
 else:
  wait(lambda:(q.native_state() or {}).get('exportOwner'),10)
 report['held']=state()
 if n in (3,6,7,8):
  wait(lambda:q.mock_brief()['tts']>report['start'] and bool((q.native_state() or {}).get('exportOwner')),20)
 if n==3:
  click('取消','.modal button')
  if version>=35:
   assert q.cdp("document.querySelector('.modal__title')?.innerText")=='已取消导出'
 elif n==4:
  wait(lambda:'导出失败' in q.cdp('document.body.innerText'))
  report['error']=q.mock_brief()['status']
  assert '401' in report['error']
 elif n==6:
  q.click_tab('书架')
  time.sleep(.7)
  q.cdp("""(()=>{let b=[...document.querySelectorAll('.book-card')].find(x=>x.innerText.includes('testbook_B'));return [...b.querySelectorAll('button')].find(x=>x.textContent.includes('打开本书')).click()})()""")
  wait(lambda:'testbook_B' in q.cdp('document.body.innerText'))
 elif n==7:
  q.cdp("Capacitor.Plugins.IdleCacheNative.stop({}).then(()=>true)")
  share()
  time.sleep(3)
  assert state()[3] and not q.native_state().get('exportOwner') and q.mock_brief()['maxTTS']==1
  return
 elif n==8:
  q.adb_shell('am force-stop '+q.PKG)
  wait(lambda:not q.mock_brief()['activeTTS'])
  q.cold_start()
 else:
  share()
 if n==10:
  assert state()[2] and not state()[3]
  q.click_tab('本书')
  time.sleep(.6)
  click('闲时缓存')
  click('继续缓存','.modal button')
  click('收起','.modal button')
  q.click_tab('播放')
 wait(lambda:state()[0]=='done',80)
 final=q.native_state()
 assert keys(final)==original and first['bookId']==final['bookId']
 assert not final.get('exportOwner') and state()[4]==len(original)
 files=q.native_audio_files()
 native={Path(f).stem for f in files}
 local=set(q.cdp("new Promise(res=>{const r=indexedDB.open('qinggu_tts_db');r.onsuccess=()=>{const a=r.result.transaction('audioCache').objectStore('audioCache').getAll();a.onsuccess=()=>res(a.result.filter(x=>x.blob?.size>44).map(x=>x.key))}})"))
 missing=set(original)-native
 report.update(native=len(native.intersection(original)),idbOnly=len(missing.intersection(local)),preCached=len(precached))
 assert missing<=precached and missing<=local,(missing,precached)
 if n in (1,5,9):assert q.mock_brief()['tts']==len(original)
 if n in (3,4,8):assert not q.list_exported_files()
 if n==9:
  count=q.mock_brief()['tts']
  export()
  share()
  q.click_tab('本书')
  time.sleep(.6)
  click('闲时缓存')
  if q.cdp("document.querySelector('.modal').innerText.includes('选择章节')"):click('选择章节','.modal button')
  click('开始缓存','.modal button')
  time.sleep(2)
  assert state()[0]=='done' and q.mock_brief()['tts']==count
 if n==10:
  click('','button[aria-label="播放"]')
  wait(lambda:q.cdp("!!document.querySelector('button[aria-label=暂停]')"))
  x.pause_if_playing()
 assert q.mock_brief()['maxTTS']==1,q.mock_brief()
 log('done')

if __name__=='__main__':
 import traceback
 failed=[]
 for n in map(int,sys.argv[1:] or range(1,11)):
  print('C%02d'%n)
  report={'build':version,'case':n,'pass':False}
  try:
   run(n,report)
   report['pass']=True
  except Exception:
   report['error']=traceback.format_exc()
   print(report['error'][-600:])
   failed.append(n)
  finally:
   guard()
   report.update(final=state(),stats=q.mock_brief(),files=q.list_exported_files())
   (out/('C%02d-%s.json'%(n,time.time_ns()))).write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8')
 print('failed',failed)
 sys.exit(bool(failed))
