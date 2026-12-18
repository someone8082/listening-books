import {build,preview} from 'vite'
import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
const config={build:{outDir:'tmp/rc3-browser'},logLevel:'error',preview:{host:'127.0.0.1',port:0}};await build({...config,plugins:[{name:'fixture',enforce:'pre',transform(code,id){if(id.endsWith('/src/main.tsx'))return code+ "\nimport * as db from './storage/db';import * as state from './state/aiAnnotation';Object.assign(window,{db,state});"}}]});const s=await preview(config)

let b
try{
b=await chromium.launch({executablePath:process.env.CHROME,headless:true})
let p=await b.newPage({viewport:{width:393,height:840}})
p.setDefaultTimeout(6000)
console.log(s.resolvedUrls);await p.goto(s.resolvedUrls.local[0],{waitUntil:'domcontentloaded'});p.on('pageerror',e=>console.log(e.message))
await p.evaluate(async()=>{
 const {saveBookWithChapters}=window.db
 for(let id of ['甲','乙']){
 let ch=Array.from({length:82},(_,index)=>({id:id+':'+index,index,bookId:id,title:'第'+index+'章',charCount:1,aiAnnotated:index<25,lines:[{id:id+':'+index+':0',index:0,text:'风',isDialogue:false,speakerId:'narrator'}]}))
 await saveBookWithChapters({id,title:id,importedAt:Date.now(),chapterCount:82,totalChars:82,lastChapterIndex:0,lastLineIndex:0,castMode:'multi',aiParsedChapters:25,pendingReparse:id==='乙'?{kind:'parse',totalChapters:82,completedChapters:25,remainingChapterIds:ch.slice(25).map(x=>x.id),detailedDirecting:true,updatedAt:Date.now()}:undefined},ch)
 }
})
await p.reload({waitUntil:'domcontentloaded'})
await p.waitForSelector('.book-card')
await p.evaluate(async()=>{window.a=(window.state).aiAnnotationProgress;window.a.set({bookId:'甲',bookTitle:'甲',status:'running',message:'甲书进度',mode:'book'})})
await p.locator('.book-card').filter({hasText:'乙'}).getByText('打开本书').click()
await p.getByRole('tab',{name:'角色与音色'}).click()
let bt=p.getByRole('button',{name:/继续本轮精标解析/})
for(let theme of ['light','dark']){
await p.evaluate(t=>document.documentElement.dataset.theme=t,theme)
await p.getByText(/本书进度已保留，剩 57 章/).waitFor()
assert(await bt.isDisabled())
assert(await p.getByRole('button',{name:'暂停原书并切换'}).isEnabled())
assert.equal(await p.evaluate(async()=> (await window.db.getBook('乙')).pendingReparse.remainingChapterIds.length),57)
assert.equal(await p.getByText(/尚未启动|甲书进度/).count(),0)
assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
await p.screenshot({path:'logs/rc3/build31/'+theme+'.png'});console.log(theme,await bt.textContent())
}
await p.evaluate(()=>window.a.set({...window.a.get(),status:'paused'}))
await p.getByText(/本书进度已保留/).waitFor({state:'hidden'})
assert(await bt.isEnabled())
console.log('resume enabled after pause')
}finally{await b?.close();s.httpServer.close();console.log('closed')}
