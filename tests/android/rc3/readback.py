"""Read back synthetic books, two backup generations and idle audio after the timed run."""
from soak import q, check, O, time, json, log
import upgrade as fixture


def readback(name):
    check()
    q.forward_cdp()
    data = fixture.db("""const read=n=>req(d.transaction(n).objectStore(n).getAll())
    const books=await read('books'),chs=await read('chapters'),roles=await read('characters')
    return {books:books.map(b=>({id:b.id,parsed:b.aiParsedChapters,remaining:b.pendingReparse?.remainingChapterIds.length,
      annotated:chs.filter(c=>c.bookId===b.id&&c.aiAnnotated).length})),
      lines:chs.reduce((n,c)=>n+c.lines.length,0), chapters:chs.length, roles:roles.length,
      voice:roles.find(x=>x.id==='rc2-book-2:lead').presetVoice}""")
    state = q.native_state() or {}
    files = {f.rsplit('.',1)[0] for f in q.native_audio_files()}
    keys = {s['cacheKey'] for c in state.get('chapters',[]) for s in c['segments']}
    data.update(status=state.get('status'), planned=len(keys), missing=len(keys-files),
                native=len(files), idb=len(q.idb_keys()), idle=q.native_http_stats(),
                ann=q.native_annotation_stats(), audio=q.telemetry())
    data['verified'] = [q.cdp('Capacitor.Plugins.NativeBackup.verifyGeneration({generation:%d})'%g['generation'])
                        for g in fixture.status()['generations']]
    fixture.save(name,data)
    log(name,data)
    return data

if __name__=='__main__':
    assert any(l[9:].startswith('end ') for l in (O/'soak.log').read_text(encoding='utf8').splitlines())
    before=readback('beforeCold')
    q.cold_start()
    time.sleep(5)
    after=readback('afterCold')
    for k in ('books','lines','chapters','roles','voice','native','idb'):
        assert before[k]==after[k],k
    for d in (before,after):
        assert d['chapters']==186
        b=next(b for b in d['books'] if b['id']=='rc2-book-3')
        assert b['annotated']==b['parsed']==65 and not b.get('remaining')
        assert d['planned']==1640 and not d['missing']
        assert len(d['verified'])==2 and all(g['valid'] and g['verifiedChunks']==g['totalChunks'] for g in d['verified'])
