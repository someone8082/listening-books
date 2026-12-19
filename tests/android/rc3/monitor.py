"""Collect only app performance counters. Does not read content or secrets."""
from soak import check, q, record, clock, time, O
import cdp_eval as c
import json, sys
extension = "extend" in sys.argv
check()
start=clock()
while clock()-start<7400:
 if extension and (O/'extend.log').exists() and ' extended-end ' in (O/'extend.log').read_text(encoding='utf8'): break
 if not extension and (O/'soak.log').exists() and any(l[9:].startswith('end ') for l in (O/'soak.log').read_text(encoding='utf8').splitlines()[-5:]): break
 try:
  ws=c.pick_ws_url(9333,'main')
  sock=c.ws_connect(ws)
  try:
   sock.settimeout(8)
   stats={}
   for n,method in enumerate(['Performance.enable','Performance.getMetrics','Memory.getDOMCounters','Runtime.evaluate'],1):
    msg={'id':n,'method':method}
    if n==4:
     msg['params']={'returnByValue':True,'expression':"""(()=>{
      if(!window.frameProbe){
       const o=window.frameProbe={count:0,max:0,slow:0,verySlow:0}
       let last=0
       document.addEventListener('visibilitychange',()=>{last=0})
       function sample(t){if(last&&document.visibilityState==='visible'){let ms=t-last;o.count++;o.max=Math.max(o.max,ms);if(ms>=250)o.slow++;if(ms>=1000)o.verySlow++}
       last=t;requestAnimationFrame(sample)}
       requestAnimationFrame(sample)
      }
      return {...window.frameProbe,vis:document.visibilityState}
     })()"""}
    c.send_text(sock,json.dumps(msg))
    res=json.loads(c.recv_text(sock))
    if n==2:stats.update({x['name']:x['value'] for x in res['result']['metrics'] if x['name'] in ['JSHeapUsedSize','Nodes','JSEventListeners','TaskDuration','LayoutCount']})
    if n==3:stats.update(res.get('result',{}))
    if n==4:stats['frames']=res['result']['result']['value']
   record('extraFrames' if extension else 'frames',stats)
  finally:sock.close()
 except (Exception,SystemExit) as e:record('monitorErrors',str(e)[:120])
 time.sleep(12)
