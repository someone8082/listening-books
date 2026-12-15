(() => new Promise((res) => {
  const r = indexedDB.open('qinggu_tts_db');
  r.onsuccess = () => {
    const db = r.result;
    const tx = db.transaction(['books', 'chapters', 'characters'], 'readonly');
    const bq = tx.objectStore('books').getAll();
    const cq = tx.objectStore('chapters').getAll();
    const hq = tx.objectStore('characters').getAll();
    let left = 3; const all = {};
    const done = () => { if (--left === 0) res(JSON.stringify(all)); };
    bq.onsuccess = () => { all.books = bq.result; done(); };
    cq.onsuccess = () => { all.chapters = cq.result; done(); };
    hq.onsuccess = () => { all.characters = hq.result; done(); };
  };
}))()
