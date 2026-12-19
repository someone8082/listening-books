"""RC3: isolated mockTest task switch, cancellation, retry and cold recovery."""
from soak import check, q, rc, O, log, act, click, book, clock, time, json, record
import upgrade as fixture


def snap():
 return fixture.db("""const read=n=>req(d.transaction(n).objectStore(n).getAll())
 const books=await read('books'),chs=await read('chapters'),roles=await read('characters')
 return books.map(b=>({id:b.id,done:b.aiParsedChapters,remaining:b.pendingReparse?.remainingChapterIds,
   detailed:b.pendingReparse?.detailedDirecting,roles:roles.filter(c=>c.bookId===b.id).map(c=>c.name),
   committed:chs.filter(c=>c.bookId===b.id&&c.aiAnnotated).map(c=>c.id)}))""")
def wait(test,timeout=20):
 until=clock()+timeout
 while clock()<until:
  if test():return
  time.sleep(.4)
 raise RuntimeError('timeout '+q.cdp("document.body.innerText.slice(0,310)"))
def visible(label):
 return q.cdp("document.body.innerText.includes("+json.dumps(label)+")")
def select(k):
 book(k)
 click('角色与音色')
def new():
 check()
 assert q.adb_shell('pm clear '+q.PKG)=='Success'
 q.adb_shell('pm grant '+q.PKG+' android.permission.POST_NOTIFICATIONS')
 q.cold_start()
 rc.setup_mock_settings()
 fixture.db("""const tx=d.transaction(['books','chapters','characters'],'readwrite')
 const end=new Promise((r,j)=>{tx.oncomplete=r;tx.onabort=()=>j(tx.error)})
 for(const [index,id] of ['A','B','C'].entries()){
  const names=['甲','乙','丙']
  const ids=[]
  tx.objectStore('characters').put({id:id+':narrator',bookId:id,name:'旁白',isNarrator:true,aliases:[],colorIndex:0,engine:'mimo_preset',presetVoice:'冰糖',voiceDescription:'',sentenceCount:32})
  for(let c=0;c<40;c++){
   const cid=id+':'+c;ids.push(cid)
   const lines=[0,1,2,3].map(i=>{const mark='QG'+id+String(c+1).padStart(3,'0')+'L0'+i
    return {id:cid+':'+i,index:i,isDialogue:i%2===0,text:i%2?'夜色渐深。'+mark:'“请问何时出发？'+mark+'”',speakerId:i%2?'narrator':'unknown'}})
   tx.objectStore('chapters').put({id:cid,bookId:id,title:'第'+(c+1)+'章',index:c,charCount:80,aiAnnotated:false,lines})
  }
  tx.objectStore('books').put({id,title:'测试书'+names[index],importedAt:Date.now()+index,chapterCount:40,aiParsedChapters:0,totalChars:3200,castMode:'multi',lastLineIndex:0,lastChapterIndex:0,
    pendingReparse:id==='B'?{kind:'parse',totalChapters:40,remainingChapterIds:ids,completedChapters:0,detailedDirecting:true,updatedAt:Date.now()}:undefined})
 }
 await end;return true""")
 q.cdp('location.reload();1')
 time.sleep(3)
def verify(rows):
 for x in rows:
  assert x['done']==len(x['committed']),x
  if x.get('remaining'):
   assert len(x['remaining'])+x['done']==40,x
   assert all(k.startswith(x['id']+':') for k in x['remaining']),x
   assert not set(x['remaining']).intersection(x['committed']),x
  assert set(x['roles'])<={'旁白',*rc_names[x['id']]},x
  if x['id']=='B' and x.get('remaining'):assert x['detailed']
rc_names={'A':['林夏','陈默'],'B':['顾川','沈月'],'C':['陆沉','白芷']}
def switches():
 new()
 q.mock_reset()
 q.mock_config(llm={'scenario':'normal','delayMs':3400})
 select('甲')
 click('AI 解析全书')
 wait(lambda:len(snap()[0]['committed'])>=1)
 q.cdp("window.confirm=()=>true;1")
 for i in range(20):
  k='乙丙甲'[i%3]
  select(k)
  wait(lambda:visible('暂停原书并切换'))
  click('暂停原书并切换')
  if visible('确认切换'):click('确认切换')
  wait(lambda:visible('暂停解析') and not visible('暂停原书并切换'))
  time.sleep(3.8)
  rows=snap()
  record('cross',dict(i=i,book=k,rows=rows))
  verify(rows)
  log('switch',i,k,[r['done'] for r in rows])
 click('暂停解析')
 time.sleep(5)
 a=snap()
 q.cold_start()
 time.sleep(4)
 b=snap()
 assert a==b
 verify(b)
 brief=q.mock_brief()
 assert not brief['mixedBookRequests']
 fixture.save('cross-book-annotation',dict(after=b,stats=brief))
def fault(code):
 new()
 q.mock_reset()
 q.mock_config(llm={'scenario':'normal','delayMs':180,'failSequence':[code]})
 select('甲')
 click('AI 解析本章')
 wait(lambda:q.native_annotation_stats().get('failed',0)>0)
 time.sleep(6)
 stats=q.native_annotation_stats()
 data=snap()[0]
 log('fault',code,stats,data['done'])
 reqs=q.mock_stats()['requests']
 record('faults',dict(code=code,stats=stats,done=data['done'],requests=[(x['start'],x['end'],x['status']) for x in reqs]))
 if code in ('401','403'):assert len(reqs)==1 and data['done']==0
 else:assert len(reqs)==2 and data['done']==1 and reqs[1]['start']-reqs[0]['end']>=1900
if __name__=='__main__':
 import sys
 if 'switch' in sys.argv:switches()
 else:
  for code in ['401','403','429','500','http504']:fault(code)
