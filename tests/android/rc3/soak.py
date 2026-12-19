"""Disposable emulator only. Run at repo root after APK verification and mock startup."""
from stress import *
import hashlib
from pathlib import Path
from time import monotonic as clock
M=json.loads((O/'apk-identity.json').read_text(encoding='utf8'))['files']['mocktest']
assert M['versionCode']==({Path('logs/rc4'):32,Path('logs/rc4/build33'):33,Path('logs/rc4/build34'):34}.get(O,31)) and M['package']==q.PKG=='cn.qinggu.tts.mocktest'
def check():
 assert q.PKG==M['package']
 verify(M['fileSha256'])
def setup():
 path=Path(M['path'])
 assert hashlib.sha256(path.read_bytes()).hexdigest()==M['fileSha256']
 assert 'Success' in q.adb('install','-r',str(path))
 check()
 assert q.adb_shell('pm clear '+q.PKG)=='Success'
 q.adb_shell('pm grant '+q.PKG+' android.permission.POST_NOTIFICATIONS')
 q.adb_shell('svc power stayon true')
 q.mock_reset()
 q.mock_config(llm={'scenario':'normal','delayMs':64000},tts={'scenario':'normal','delayMs':3200})
 q.cold_start()
 rc.setup_mock_settings()
 seed()
 import upgrade as u
 u.enrich()
 u.db("""const t=d.transaction('books','readwrite'),s=t.objectStore('books');for(const b of await req(s.getAll())){delete b.pendingReparse;delete b.defaultClonedVoiceId;await req(s.put(b))}return true""")
 rc.setup_mock_settings()
 q.cdp('location.reload();1')
 time.sleep(4)
 check()
 assert len(q.idb_keys())>=53
 log('first',rc.trigger_manual_backup_via_ui())
def idle():
 book('乙')
 click('章节目录')
 click('闲时缓存')
 for i,n in enumerate([2,5]):
  act("(()=>{let s=document.querySelectorAll('.modal select')["+str(i)+"];s.value='"+str(n)+"';s.dispatchEvent(new Event('change',{bubbles:true}));return s.value})()")
 click('开始缓存','.modal button')
 time.sleep(4)
 log('idle start',q.cdp("document.querySelector('.modal')?.innerText.slice(0,220)"))
 close_idle()
def close_idle():
 for _ in range(40):
  if q.native_http_stats().get('success',0)>0:break
  time.sleep(1)
 assert q.native_http_stats()['success']>0
 act("""(()=>{let m=document.querySelector('.modal');if(!m)return true;let b=[...m.querySelectorAll('button')].find(x=>['收起','关闭'].includes(x.textContent.trim()));b.click();return true})()""")
def record(name,x):
 with (O/(name+'.jsonl')).open('a',encoding='utf8') as f:print(json.dumps([time.time(),clock(),x],ensure_ascii=False),file=f)
def measure():
 i=0
 while not stop.is_set():
  try:
   info={'ui':q.perf_summary(),'ann':q.native_annotation_stats(),'audio':q.telemetry(),'idle':q.native_http_stats(),'backup':rc.read_native_backup_perf()['perf']}
   if i%4==0:
    info['memory']=q.adb_shell('dumpsys meminfo '+q.PKG+' |grep -E "TOTAL PSS|Native Heap|Java Heap"')
    info['gfx']=q.adb_shell('dumpsys gfxinfo '+q.PKG+'|sed -n "6,16p"')
    info['power']=q.adb_shell('dumpsys power|grep mWakefulness=')
   record('metrics',info)
  except Exception as err:record('errors',str(err)[:250])
  i+=1
  stop.wait(15)
def launch():
 check()
 q.forward_cdp()
 for a in [False,True]:threading.Thread(target=probe,args=(a,),daemon=True).start()
 threading.Thread(target=measure,daemon=True).start()
def run():
 setup()
 launch()
 book('丙')
 click('AI 解析全书')
 log('parse start',clock())
 idle()
 sustain()
def sustain():
 t=clock()
 log('start',t)
 i=0
 while clock()-t<1810:
  i+=1
  try:
   cycle(i,t)
  except Exception:
   traceback.print_exc()
   log('failure',i,q.cdp("document.body.innerText.slice(0,180)"))
   time.sleep(2)
 log('interactive end',clock())
 q.adb_shell('input keyevent 223')
 log('sleep',q.adb_shell('dumpsys power|grep mWakefulness='),clock())
 time.sleep(1810)
 q.adb_shell('input keyevent 224')
 q.adb_shell('wm dismiss-keyguard')
 time.sleep(4)
 log('awake',clock(),q.native_annotation_stats(),q.native_http_stats())
 for i in range(20):
  q.adb_shell('input keyevent KEYCODE_HOME')
  time.sleep(1.4)
  q.adb_shell('am start -W -n '+q.PKG+'/cn.qinggu.tts.MainActivity')
  time.sleep(1.6)
  log('resume',i,q.cdp('document.visibilityState'))
 while clock()-t<4300 and q.native_annotation_stats().get('success',0)<65:time.sleep(15)
 log('preplay',clock(),q.native_annotation_stats(),q.native_http_stats())
 q.mock_config(tts={'scenario':'normal','delayMs':180})
 book('乙')
 click('章节目录')
 act("(()=>{document.querySelectorAll('.chapter-item__main')[2].click();return true})()")
 play=clock()
 while clock()-play<1820:
  log('playing',clock(),q.telemetry())
  time.sleep(30)
 log('played',clock(),q.telemetry())
 q.cdp("""document.querySelector('button[aria-label="暂停"]')?.click();1""")
 while clock()-t<7210:
  book('甲')
  click('章节目录')
  q.adb_shell('input swipe 520 1650 520 810 350')
  book('丙')
  time.sleep(25)
 log('end',clock(),rc.read_native_backup_perf())
 stop.set()
def cycle(i,t):
   book('甲')
   click('角色与音色')
   click('','.disambig-entry')
   for s in ['别名冲突','低频碎片','全部']:click(s,'.disambig-filters button')
   nodes=act("document.querySelector('.disambig-sheet').querySelectorAll('*').length")
   click('完成','.disambig-sheet .sheet__footer button')
   book('乙')
   click('角色与音色')
   act("(()=>{let it=[...document.querySelectorAll('.character-item')].find(x=>x.textContent.includes('林夏'));(it.querySelector('button')||it).click();return true})()")
   v='苏打' if i%2 else '茉莉'
   act("(()=>{let s=[...document.querySelectorAll('.sheet select')].find(x=>[...x.options].some(o=>o.value==='苏打'));s.value='"+v+"';s.dispatchEvent(new Event('change',{bubbles:true}));return s.value})()")
   click('保存','.sheet .sheet__footer button')
   assert q.cdp("new Promise(res=>{let r=indexedDB.open('qinggu_tts_db');r.onsuccess=()=>{let d=r.result,x=d.transaction('characters').objectStore('characters').get('rc2-book-2:lead');x.onsuccess=()=>{res(x.result.manualVoice&&x.result.presetVoice);d.close()}}})")==v
   book('丙')
   log('cycle',i,round(time.monotonic()-t,2),nodes,v,q.native_annotation_stats(),q.native_http_stats())
   if i%6==0:log('manual',rc.trigger_manual_backup_via_ui())

if __name__=='__main__':run()
