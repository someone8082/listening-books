from stress import *
import base64,hashlib,math,wave,io,struct

hashes={30:'f286cf28c8485273f7b71e621ab72a8a0ebf88fd445cce0256d13ac21b3a7e65'}
def save(name,x):
 (O/(name+'.json')).write_text(json.dumps(x,ensure_ascii=False,indent=2),encoding='utf8')
def install(v):
 f=pathlib.Path('tmp/build%d/qinggu-tts-preview-apk/app-preview.apk'%v)
 assert hashlib.sha256(f.read_bytes()).hexdigest()==hashes[v]
 args=['install','-r',str(f)]
 r=q.adb(*args)
 log(args,r)
 assert 'Success' in r
 verify(hashes[v])
 log(q.adb_shell('dumpsys package '+q.PKG+'|grep -E "versionName|versionCode|firstInstallTime|lastUpdateTime|userId="'))
def wavebytes(freq):
 b=io.BytesIO()
 with wave.open(b,'wb') as w:
  w.setparams((1,2,16000,0,'NONE','not compressed'))
  w.writeframes(b''.join(struct.pack('<h',int(5500*math.sin(2*math.pi*freq*i/16000))) for i in range(48000)))
 return b.getvalue()
def db(body):
 return q.cdp("""(async()=>{
 const req=r=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)})
 const d=await req(indexedDB.open('qinggu_tts_db'))
 const key='qinggu_tts_settings_v1'
 try{ """+body+""" }finally{d.close()}
 })()""")
def enrich():
 js="""const data='DATA', bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0))
 const voice={id:'rc2-synthetic',name:'测试正弦波',gender:'neutral',ageGroup:'youth',tags:['合成'],styleMode:'pure',defaultStyle:'',mimeType:'audio/wav',base64Data:data,durationSec:3,sizeBytes:bytes.length,createdAt:1700000000000}
 localStorage.setItem(key,JSON.stringify({theme:'light',fontScale:'large',playback:{rate:1.25,seekStepSec:12,prefetchCount:0},mimo:{apiKey:'offline-fixture',outputFormat:'wav'}}))
 const t=d.transaction([...d.objectStoreNames],'readwrite'),s=n=>t.objectStore(n)
 const done=new Promise((res,rej)=>{t.oncomplete=res;t.onabort=()=>rej(t.error)})
 s('clonedVoices').put(voice)
 s('aiHistory').put({bookId:'rc2-book-1',messages:[{role:'user',content:'码头在哪里？'},{role:'assistant',content:'在雾港。'}],updatedAt:1700000000000})
 async function patch(store,id,fields){const v=await req(s(store).get(id));s(store).put({...v,...fields})}
 await patch('books','rc2-book-1',{defaultClonedVoiceId:voice.id,pendingReparse:{kind:'reparse',remainingChapterIds:['rc2-book-1:69'],totalChapters:70,completedChapters:69,detailedDirecting:false,updatedAt:1700000000000}})
 await patch('books','rc2-book-3',{pendingReparse:{kind:'parse',remainingChapterIds:Array.from({length:65},(_,i)=>'rc2-book-3:'+i),totalChapters:65,completedChapters:0,detailedDirecting:true,updatedAt:1700000000000}})
 await patch('characters','rc2-book-1:reg-0',{engine:'mimo_clone',clonedVoiceId:voice.id,manualVoice:true,manualProfile:true})
 await patch('characters','rc2-book-1:reg-1',{engine:'mimo_design',designPrompt:'清亮松弛的女中音。',manualVoice:true})
 const ch=await req(s('chapters').get('rc2-book-2:0'))
 Object.assign(ch.lines[1],{manualSpeaker:true,manualDirecting:true,styleTag:'(轻声)',inlineTag:'[轻叹]',audioVersion:7})
 Object.assign(ch.lines[3],{manualSpeaker:true,manualDirecting:true,speakerId:'rc2-book-2:narrator',audioVersion:2})
 s('chapters').put(ch)
 const keys=ch.lines.concat(Array.from({length:40},(_,i)=>({...ch.lines[0],text:'语音夹具'+i}))).map((l,i)=>{
 const parts=['mimo_preset','preset:'+(i===1?'茉莉':'冰糖'),'inherit','','',l.speakerId,l.styleTag||'','','','wav']
 if(l.inlineTag)parts.push(l.inlineTag)
 if(l.audioVersion)parts.push('line-version:'+l.id+':'+l.audioVersion)
 parts.push(l.text)
 let h=0xcbf29ce484222325n
 for(const c of parts.join('|'))h=BigInt.asUintN(64,(h^BigInt(c.charCodeAt(0)))*0x100000001b3n)
 const k=h.toString(16).padStart(16,'0')
 if(i!==1)s('audioCache').put({key:k,bookId:ch.bookId,mimeType:'audio/wav',blob:new Blob([bytes],{type:'audio/wav'}),sizeBytes:bytes.length,createdAt:1700000000000})
 return k})
 await done
 return keys"""
 keys=db(js.replace('DATA',base64.b64encode(wavebytes(330)).decode()))
 save('expectedKeys',keys)
 raw=wavebytes(440)
 f=O/'synthetic.wav'
 f.write_bytes(raw)
 assert 'pushed' in q.adb('push',str(f),'/data/local/tmp/qg_rc2.wav') or q.adb_shell('stat -c %s /data/local/tmp/qg_rc2.wav')==str(len(raw))
 q.runas('mkdir -p files/audio_cache')
 path='files/audio_cache/'+keys[1]+'.wav'
 q.adb_shell('cat /data/local/tmp/qg_rc2.wav | run-as '+q.PKG+' sh -c "cat > '+path+'"')
 assert q.runas_bytes('cat '+path)==raw
 log('enriched',keys)
def status():
 return q.cdp('Capacitor.Plugins.NativeBackup.getStatus()')
def backup():
 q.click_tab('设置')
 time.sleep(1)
 before=status().get('latestRecoverableGeneration',0)
 click('立即备份','[data-testid="data-protection-section"] button')
 for i in range(90):
  a=status()
  if a.get('latestRecoverableGeneration',0)>before:
   log('generation',a['latestRecoverableGeneration'],a['storageBytes'])
   return
  time.sleep(.7)
 raise RuntimeError(a)
def cold():
 q.cold_start()
 time.sleep(3)
def snap(name):
 data=db("""const enc=new TextEncoder()
 async function sha(b){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),x=>x.toString(16).padStart(2,'0')).join('')}
 let o={stores:{},settings:await sha(enc.encode(localStorage.getItem(key))),theme:document.documentElement.dataset.theme,font:document.documentElement.dataset.fontScale}
 for(const n of d.objectStoreNames){
 let rows=await req(d.transaction(n).objectStore(n).getAll())
 if(n==='audioCache')for(let v of rows)v.blob={sha:await sha(await v.blob.arrayBuffer()),size:v.blob.size,type:v.blob.type}
 if(n==='books')o.books=rows
 if(n==='characters')o.engines=rows.filter(v=>v.manualVoice)
 if(n==='chapters'){o.lines=rows.reduce((a,c)=>a+c.lines.length,0);o.manual=rows.flatMap(c=>c.lines.filter(l=>l.manualSpeaker))}
 if(n==='audioCache')o.audio=rows
 if(n==='clonedVoices')o.cloneSha=await sha(Uint8Array.from(atob(rows[0].base64Data),c=>c.charCodeAt(0)))
 o.stores[n]={count:rows.length,sha:await sha(enc.encode(JSON.stringify(rows)))}
 }
 return o""")
 data['native']=q.runas('sha256sum files/audio_cache/'+q.native_audio_files()[0])
 a=status()
 save(name+'Status',a)
 data['generations']=[(g['generation'],g['contentDigest'],g['recoverable']) for g in a['generations']]
 data['keystore']=a['keystoreHealthy']
 reports=[q.cdp('Capacitor.Plugins.NativeBackup.verifyGeneration({generation:%d})'%g[0]) for g in data['generations']]
 save(name+'Verify',reports)
 log('verified',reports)
 data['cipherFiles']=sorted(q.runas('find files/backup -name "*.enc" -exec sha256sum {} +').splitlines())
 save(name,data)
 log(name,data['stores'],data['theme'],data['font'],data['generations'],len(data['cipherFiles']))
 return data
def prepare():
 verify(hashes[30])
 assert q.adb_shell('pm clear '+q.PKG)=='Success'

 cold()
 seed()
 enrich()
 time.sleep(1)
 cold()
 backup()
 time.sleep(2)
 db("""let t=d.transaction('books','readwrite'),s=t.objectStore('books'),b=await req(s.get('rc2-book-1'));b.lastLineIndex=9;await req(s.put(b));return true""")
 cold()
 backup()
 time.sleep(2)
 cold()
 a=snap('before30')
 assert len(a['generations'])==2 and a['keystore'] and all(g[2] for g in a['generations'])
def upgrade():
 q.adb_shell('am force-stop '+q.PKG)
 verify(hashes[30])
 identity=json.loads((O/'apk-identity.json').read_text(encoding='utf8'))
 hashes[31]=identity['files']['preview']['fileSha256']
 assert identity['files']['preview']['versionCode']==31
 install(31)
 cold()
 snap('after31')
 cold()
 snap('restart31')
 compare()
def compare():
 a=json.loads((O/'before30.json').read_text(encoding='utf8'))
 for name in ['after31','restart31']:
  b=json.loads((O/(name+'.json')).read_text(encoding='utf8'))
  changes=[k for k in a if a[k]!=b[k]]
  log(name,'changed',changes)
  save(name+'Diff',changes)
def play():
 verify(hashes[31])
 q.forward_cdp()
 book('乙')
 click('章节目录')
 click('','.chapter-item__main')
 time.sleep(.6)
 log('player',q.cdp('document.body.innerText.slice(0,95)'))
 before=q.telemetry()
 q.cdp("""document.querySelector('button[aria-label="播放"]')?.click();1""")
 time.sleep(3.15)
 q.cdp("""document.querySelector('button[aria-label="暂停"]')?.click();1""")
 save('playback',dict(before=before,after=q.telemetry()))
 diag=q.diagnostics_text()
 (O/'playback.log').write_text(diag,encoding='utf8')
 log('playback',[l[:240] for l in diag.splitlines() if 'player.cache.' in l][-10:])
if __name__=='__main__':
 q.PKG='cn.qinggu.tts.preview'
 assert q.adb_shell('cmd connectivity airplane-mode').endswith('enabled')
 prepare()
 upgrade()
 play()
