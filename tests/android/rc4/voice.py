"""Verify chapter 1 native cache, playback and export across later AI annotation."""
from cases import prepare, q, x, click, wait, state, out, version, time, hashlib, json, Path

prepare(version)
x.EXPORT_DIR = str(out / 'voice')
Path(x.EXPORT_DIR).mkdir(exist_ok=True)
q.mock_config(llm={'scenario':'normal','delayMs':200}, tts={'scenario':'normal','delayMs':350})
q.cdp("""(async()=>{
 const d=await new Promise(r=>{let a=indexedDB.open('qinggu_tts_db');a.onsuccess=()=>r(a.result)})
 const tx=d.transaction(['books','chapters','characters'],'readwrite')
 const end=new Promise((r,j)=>{tx.oncomplete=r;tx.onabort=()=>j(tx.error)})
 tx.objectStore('books').put({id:'A',title:'QG35',chapterCount:2,totalChars:140,castMode:'multi',aiParsedChapters:1,lastChapterIndex:0,lastLineIndex:0,importedAt:Date.now()})
 for(const [id,name,desc,voice] of [['A:narrator','旁白','沉稳','冰糖'],['A:actor','林夏','清亮','苏打']])
  tx.objectStore('characters').put({id,bookId:'A',name,aliases:[],isNarrator:name==='旁白',colorIndex:1,engine:'mimo_preset',presetVoice:voice,voiceDescription:desc,sentenceCount:2})
 for(let c=0;c<2;c++){
  const id='A:'+c
  const lines=[0,1,2,3].map(i=>({id:id+':'+i,index:i,isDialogue:i%2===0,
    text:(i%2?'窗外有风。':c&&i===2?'“陈默，你好。”':'“林夏，你好。”')+'QGA00'+(c+1)+'L0'+i+(c?'QG35VOICE':''),
    speakerId:i%2?'A:narrator':'A:actor',styleTag:'(轻声)'}))
  tx.objectStore('chapters').put({id,bookId:'A',title:'第'+(c+1)+'章',index:c,charCount:70,aiAnnotated:c===0,lines})
 }
 await end;d.close();return true})()""")

def open_book():
    q.click_tab('书架')
    wait(lambda:q.cdp("!!document.querySelector('.book-card')"))
    click('打开本书')
    wait(lambda:q.cdp("document.querySelectorAll('.chapter-item__main').length===2"))

def export_first(label):
    assert '第 1 / 2 章' in x.open_chapter_paused(0,2)
    result=x.trigger_real_export_and_verify(label)
    f=result['exportedFile']
    assert f and f['valid'] and result['mockTtsDelta']==0, result
    return hashlib.sha256(Path(f['localFile']).read_bytes()).hexdigest()

q.cdp('location.reload();1')
time.sleep(3)
open_book()
click('闲时缓存')
q.cdp("(()=>{let a=document.querySelectorAll('.modal select')[1];a.value='0';a.dispatchEvent(new Event('change',{bubbles:true}));return true})()")
time.sleep(.5)
click('开始缓存','.modal button')
wait(lambda:state()[0]=='done')
print('cached',state(),q.mock_brief()['tts'])
assert state()[4]==4
click('关闭','.modal button')
before=export_first('before')
q.click_tab('本书')
assert '第 2 / 2 章' in x.open_chapter_paused(1,2)
q.click_tab('本书')
click('角色与音色')
click('AI 解析本章')
wait(lambda:'已解析 2/2 章' in q.cdp('document.body.innerText'))
q.cold_start()
book=x.dump_book('QG35')
roles={c['name']:c['voiceDescription'] for c in book['characters']}
print('roles',roles)
assert roles['林夏']=='清亮' and roles['旁白']=='沉稳' and roles['陈默']=='急促'
open_book()
count=q.mock_brief()['tts']
after=export_first('after')
assert before==after and q.mock_brief()['tts']==count
result=dict(build=version,roles=roles,sha256=after,ttsBeforeReplay=count,ttsAfterReplay=q.mock_brief()['tts'])
(out/'voice.json').write_text(json.dumps(result,ensure_ascii=False),encoding='utf8')
print('PASS',result)
