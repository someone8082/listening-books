import {createServer} from 'vite'
import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
const s=await createServer({server:{host:'127.0.0.1',port:10220,open:false},logLevel:'error'})
await s.listen()
let b
try{
b=await chromium.launch({executablePath:process.env.CHROME,headless:true,args:['--no-proxy-server']})
let p=await b.newPage({viewport:{width:393,height:840}})
p.setDefaultTimeout(30000)
console.log(s.resolvedUrls);await p.goto(s.resolvedUrls.local[0],{waitUntil:'domcontentloaded'});p.on('pageerror',e=>console.log(e.message))
await p.evaluate(async()=>{
 const {saveBookWithChapters}=await import('/src/storage/db.ts')
 for(let id of ['甲','乙']){
 let ch=Array.from({length:82},(_,index)=>({id:id+':'+index,index,bookId:id,title:'第'+index+'章',charCount:1,aiAnnotated:index<25,lines:[{id:id+':'+index+':0',index:0,text:'风',isDialogue:false,speakerId:'narrator'}]}))
 await saveBookWithChapters({id,title:id,importedAt:Date.now(),chapterCount:82,totalChars:82,lastChapterIndex:0,lastLineIndex:0,castMode:'multi',aiParsedChapters:25,pendingReparse:id==='乙'?{kind:'parse',totalChapters:82,completedChapters:25,remainingChapterIds:ch.slice(25).map(x=>x.id),detailedDirecting:true,updatedAt:Date.now()}:undefined},ch)
 }
})
await p.reload()
await p.waitForSelector('.book-card')
await p.evaluate(async()=>{window.a=(await import('/src/state/aiAnnotation.ts')).aiAnnotationProgress;window.a.set({bookId:'甲',bookTitle:'甲',status:'running',message:'甲书进度',mode:'book'})})
await p.locator('.book-card').filter({hasText:'乙'}).getByText('打开本书').click()
await p.getByRole('tab',{name:'角色与音色'}).click()
let bt=p.getByRole('button',{name:/继续本轮精标解析/})
for(let theme of ['light','dark']){
await p.evaluate(t=>document.documentElement.dataset.theme=t,theme)
await p.getByText(/本书进度已保留，剩 57 章/).waitFor()
assert(await bt.isDisabled())
assert.equal(await p.getByText(/尚未启动|甲书进度/).count(),0)
assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
await p.getByText('暂停原书并切换',{exact:true}).click()
await p.getByRole('alertdialog').waitFor()
assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
await p.screenshot({path:'logs/rc4/confirm-'+theme+'.png'})
await p.getByRole('alertdialog').getByText('取消').click()
assert(await bt.isDisabled())
await p.screenshot({path:'logs/rc4/'+theme+'.png'});console.log(theme,await bt.textContent())
}
await p.evaluate(()=>window.a.set({...window.a.get(),status:'paused'}))
await p.getByText(/本书进度已保留/).waitFor({state:'hidden'})
assert(await bt.isEnabled())
console.log('resume enabled after pause')
await p.getByText('章节目录',{exact:true}).first().click()
await p.locator('.chapter-item__main').first().click()
await p.locator('.player-head__sub').waitFor()
await p.getByText('设置',{exact:true}).last().click()
await p.getByText(/数据保护与恢复/).first().waitFor()
assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
console.log('player and settings opened')
}finally{await b?.close();await s.close();console.log('closed')}
