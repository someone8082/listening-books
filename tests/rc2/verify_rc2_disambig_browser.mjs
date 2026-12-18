#!/usr/bin/env node
/**
 * RC2 Real Chromium Browser Verification for:
 * - PERF10: Repeated open/close of CharacterDisambiguationModal (DOM & JS Heap stability)
 * - PERF11: Repeated filter tab switching (all / alias_conflict / suspected_duplicate / low_frequency)
 * - PERF12: Real DOM node & <option> count at Xiaomi-14 scale (46 chars, 19 candidates) AND 500 chars!
 * - On-demand Target Picker search + selection + merge confirmation preview
 * - Dark/Light theme contrast + mobile 390x844 viewport touch targets >= 40px
 *
 * Serves `dist/` locally on an ephemeral port and runs real Chromium via `playwright-core`.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const DIST_DIR = path.join(ROOT, 'dist');
const OUT_DIR = path.join(ROOT, 'logs', 'rc2');
fs.mkdirSync(OUT_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const full = path.join(DIST_DIR, rel);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const ext = path.extname(full);
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        fs.createReadStream(full).pipe(res);
      } else {
        res.writeHead(404);
        res.end('Not Found');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

async function seedScaleBookInPage(page, { bookId, title, chapterCount, nonNarratorCount, aliasConflictPairs, lowFreqCount }) {
  return page.evaluate(
    async ({ bookId, title, chapterCount, nonNarratorCount, aliasConflictPairs, lowFreqCount }) => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('qinggu_tts_db', 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          for (const [name, keyPath, idx] of [
            ['books', 'id', null],
            ['chapters', 'id', 'bookId'],
            ['characters', 'id', 'bookId'],
            ['clonedVoices', 'id', null],
            ['audioCache', 'key', 'bookId'],
            ['aiHistory', 'bookId', null],
          ]) {
            if (!d.objectStoreNames.contains(name)) {
              const s = d.createObjectStore(name, { keyPath });
              if (idx) s.createIndex('by_bookId', idx, { unique: false });
            }
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      const tx = db.transaction(['books', 'chapters', 'characters'], 'readwrite');
      tx.objectStore('books').clear();
      tx.objectStore('chapters').clear();
      tx.objectStore('characters').clear();

      const surnames = ['林', '顾', '周', '沈', '陆', '谢', '苏', '江', '唐', '许', '陈', '叶', '季', '程', '白', '秦', '韩', '宋', '温', '裴'];
      const gA = ['晚', '沉', '明', '知', '安', '清', '远', '念', '然', '川', '泽', '宁', '辰', '景', '墨', '言', '书', '衡', '舟', '澜', '雪', '风', '行', '止', '青'];
      const gB = ['晴', '舟', '微', '夏', '辞', '昭', '初', '白', '深', '野', '尘', '月', '星', '河', '山', '海', '声', '影', '光', '岚'];

      const chars = [
        {
          id: `${bookId}:narrator`,
          bookId,
          name: '旁白',
          aliases: [],
          isNarrator: true,
          engine: 'mimo_preset',
          presetVoice: 'bingtang',
          voiceDescription: '',
          colorIndex: 0,
          sentenceCount: chapterCount * 2,
        },
      ];

      let created = 0;
      const cnNums = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十', '廿一', '廿二', '廿三', '廿四', '廿五'];
      const numLabel = (i) => cnNums[i] || `第${String.fromCharCode(0x4e00 + (i % 200))}号`;

      // Alias conflict pairs (each adds 2 characters sharing an alias)
      for (let p = 0; p < aliasConflictPairs && created + 2 <= nonNarratorCount; p += 1) {
        const sharedAlias = `代号${numLabel(p)}`;
        chars.push({
          id: `${bookId}:alias-a-${p}`,
          bookId,
          name: `主名甲${numLabel(p)}`,
          aliases: [sharedAlias],
          gender: 'male',
          ageGroup: 'youth',
          isNarrator: false,
          engine: 'mimo_preset',
          presetVoice: 'bingtang',
          voiceDescription: '',
          colorIndex: (created % 12) + 1,
          sentenceCount: 24,
        });
        chars.push({
          id: `${bookId}:alias-b-${p}`,
          bookId,
          name: `别名乙${numLabel(p)}`,
          aliases: [sharedAlias],
          gender: 'male',
          ageGroup: 'youth',
          isNarrator: false,
          engine: 'mimo_preset',
          presetVoice: 'moli',
          voiceDescription: '',
          colorIndex: ((created + 1) % 12) + 1,
          sentenceCount: 5,
        });
        created += 2;
      }

      // Low-frequency fragments
      for (let lf = 0; lf < lowFreqCount && created < nonNarratorCount; lf += 1) {
        chars.push({
          id: `${bookId}:low-${lf}`,
          bookId,
          name: `配角${numLabel(lf)}`,
          aliases: [],
          gender: 'female',
          ageGroup: 'youth',
          isNarrator: false,
          engine: 'mimo_preset',
          presetVoice: 'bingtang',
          voiceDescription: '',
          colorIndex: (created % 12) + 1,
          sentenceCount: 1,
        });
        created += 1;
      }

      // Regular distinct characters up to nonNarratorCount
      let idx = 0;
      while (created < nonNarratorCount) {
        const s = surnames[idx % surnames.length];
        const a = gA[Math.floor(idx / surnames.length) % gA.length];
        const b = gB[Math.floor(idx / (surnames.length * gA.length)) % gB.length];
        chars.push({
          id: `${bookId}:reg-${idx}`,
          bookId,
          name: `${s}${a}${b}${idx >= 400 ? idx : ''}`,
          aliases: [],
          gender: idx % 2 === 0 ? 'male' : 'female',
          ageGroup: 'youth',
          isNarrator: false,
          engine: 'mimo_preset',
          presetVoice: 'bingtang',
          voiceDescription: '',
          colorIndex: (created % 12) + 1,
          sentenceCount: 15,
        });
        idx += 1;
        created += 1;
      }

      const chapters = [];
      for (let c = 0; c < chapterCount; c += 1) {
        const chId = `${bookId}:${c}`;
        const lines = [
          { id: `${chId}:0`, index: 0, text: `第${c + 1}章雾港清晨。`, isDialogue: false, speakerId: `${bookId}:narrator` },
        ];
        // Ensure non-low-frequency characters have >= 3 actual lines across chapters 0..2 so
        // detectDisambiguationCandidates classifies ONLY the intended lowFreqCount chars as low_frequency!
        if (c < 3) {
          let lineIdx = 1;
          for (let k = 1; k < chars.length; k += 1) {
            const ch = chars[k];
            const isLowFreq = ch.id.includes(':low-');
            if (isLowFreq && c > 0) continue;
            // For large 500-char scale, keep chapter 0..2 bounded to <= 500 lines/ch
            lines.push({
              id: `${chId}:${lineIdx}`,
              index: lineIdx,
              text: `“这是${ch.name}在第${c + 1}章的台词示例。”`,
              isDialogue: true,
              speakerId: ch.id,
            });
            lineIdx += 1;
          }
        }
        chapters.push({
          id: chId,
          bookId,
          index: c,
          title: `第${c + 1}章`,
          charCount: lines.reduce((s, l) => s + l.text.length, 0),
          aiAnnotated: true,
          aiAnnotationStatus: 'complete',
          lines,
        });
      }

      tx.objectStore('books').put({
        id: bookId,
        title,
        chapterCount,
        totalChars: chapters.reduce((s, c) => s + c.charCount, 0),
        importedAt: Date.now(),
        lastChapterIndex: 0,
        lastLineIndex: 0,
        castMode: 'multi',
        aiParsedChapters: chapterCount,
      });
      for (const ch of chapters) tx.objectStore('chapters').put(ch);
      for (const ch of chars) tx.objectStore('characters').put(ch);

      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return { totalCharacters: chars.length, chapterCount };
    },
    { bookId, title, chapterCount, nonNarratorCount, aliasConflictPairs, lowFreqCount },
  );
}

async function run() {
  const { server, port } = await startStaticServer();
  const exe = findChromeExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(exe ? { executablePath: exe } : {}),
    args: ['--no-sandbox', '--disable-gpu', '--js-flags=--expose-gc'],
  });
  const report = { startedAt: new Date().toISOString(), xiaomiScale46: {}, scale500: {}, themeAndTouch: {}, allPass: false };

  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('HeapProfiler.enable');

    const url = `http://127.0.0.1:${port}/`;
    await page.goto(url, { waitUntil: 'networkidle' });

    // =========================================================================
    // 1. Xiaomi 14 Scale: 186 chapters, 46 non-narrator chars, 9 alias conflicts + 10 low-freq = 19 candidates!
    // =========================================================================
    await seedScaleBookInPage(page, {
      bookId: 'rc2-xiaomi-46',
      title: '小米14对标书-186章46角',
      chapterCount: 186,
      nonNarratorCount: 46,
      aliasConflictPairs: 9,
      lowFreqCount: 10,
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('.book-card', { hasText: '小米14对标书-186章46角' }).getByRole('button', { name: '打开本书' }).click();
    await page.locator('.detail-toggle').waitFor({ state: 'visible' });
    await page.getByRole('tab', { name: '角色与音色' }).click();
    await page.locator('.disambig-entry').waitFor({ state: 'visible' });

    const getMetrics = async (forceGc = true) => {
      if (forceGc) {
        await cdp.send('HeapProfiler.collectGarbage');
        await page.evaluate(() => {
          if (typeof window.gc === 'function') window.gc();
        });
        await cdp.send('HeapProfiler.collectGarbage');
      }
      const { metrics } = await cdp.send('Performance.getMetrics');
      const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
      const liveDomNodes = await page.evaluate(() => document.querySelectorAll('*').length);
      return {
        nodes: map.Nodes,
        liveDomNodes,
        jsHeapMB: Math.round((map.JSHeapUsedSize / (1024 * 1024)) * 100) / 100,
        listeners: map.JSEventListeners,
      };
    };

    const closedBefore = await getMetrics();
    const tOpen0 = Date.now();
    await page.locator('.disambig-entry').click();
    await page.locator('.disambig-sheet').waitFor({ state: 'visible' });
    const openMs = Date.now() - tOpen0;

    // Measure DOM inside .disambig-sheet across all 4 filter tabs (PERF11)
    const tabMeasurements = {};
    for (const tabName of ['全部', '别名冲突', '疑似重复', '低频碎片', '全部']) {
      const t0 = Date.now();
      await page.locator('.disambig-filters button', { hasText: tabName }).click();
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const dur = Date.now() - t0;
      const dom = await page.evaluate(() => {
        const sheet = document.querySelector('.disambig-sheet');
        return {
          cards: sheet ? sheet.querySelectorAll('.disambig-card').length : 0,
          selects: sheet ? sheet.querySelectorAll('select').length : 0,
          options: sheet ? sheet.querySelectorAll('option').length : 0,
          nodes: sheet ? sheet.querySelectorAll('*').length : 0,
          pickerBtns: sheet ? sheet.querySelectorAll('[data-testid="disambig-target-picker"]').length : 0,
        };
      });
      tabMeasurements[tabName] = { ms: dur, ...dom };
    }

    // Exercise on-demand Target Picker search + selection + merge confirm preview!
    await page.locator('[data-testid="disambig-target-picker"]').first().click();
    await page.locator('.disambig-picker-sheet').waitFor({ state: 'visible' });
    await page.locator('.disambig-picker-search input').fill('主名甲二');
    await page.waitForTimeout(100);
    const searchMatchCount = await page.locator('.disambig-picker-item').count();
    await page.locator('.disambig-picker-item').first().click();
    await page.locator('.disambig-picker-sheet').waitFor({ state: 'detached' });
    const updatedBtnText = await page.locator('[data-testid="disambig-target-picker"]').first().innerText();

    // PERF10: 6x repeated open/close cycle -> check DOM node & JS heap stability
    const openCloseHistory = [];
    for (let i = 0; i < 6; i += 1) {
      await page.locator('.disambig-sheet .sheet__footer button', { hasText: '完成' }).click();
      await page.locator('.disambig-sheet').waitFor({ state: 'detached' });
      const closedM = await getMetrics();
      await page.locator('.disambig-entry').click();
      await page.locator('.disambig-sheet').waitFor({ state: 'visible' });
      const openM = await getMetrics();
      openCloseHistory.push({
        cycle: i + 1,
        closedNodes: closedM.nodes,
        closedLiveDom: closedM.liveDomNodes,
        closedListeners: closedM.listeners,
        openNodes: openM.nodes,
        openLiveDom: openM.liveDomNodes,
        openHeapMB: openM.jsHeapMB,
      });
    }
    await page.locator('.disambig-sheet .sheet__footer button', { hasText: '完成' }).click();
    await page.locator('.disambig-sheet').waitFor({ state: 'detached' });
    const closedAfter = await getMetrics();

    report.xiaomiScale46 = {
      status:
        tabMeasurements['全部'].cards === 19 &&
        tabMeasurements['全部'].options === 0 &&
        tabMeasurements['全部'].selects === 0 &&
        tabMeasurements['全部'].nodes < 750 &&
        searchMatchCount >= 1 &&
        updatedBtnText.includes('主名甲二') &&
        Math.abs(closedAfter.liveDomNodes - closedBefore.liveDomNodes) <= 4 &&
        Math.abs(closedAfter.nodes - closedBefore.nodes) < 120 &&
        Math.abs(closedAfter.listeners - closedBefore.listeners) <= 10
          ? 'PASS'
          : 'FAIL',
      openMs,
      tabMeasurements,
      onDemandPicker: { searchMatchCount, updatedBtnText },
      closedBefore,
      closedAfter,
      openCloseHistory,
    };

    // =========================================================================
    // 2. 500-Character Scale DOM test (PERF12 in real browser)
    // =========================================================================
    await seedScaleBookInPage(page, {
      bookId: 'rc2-scale-500',
      title: '超大角色库-500角色',
      chapterCount: 20,
      nonNarratorCount: 500,
      aliasConflictPairs: 25,
      lowFreqCount: 40,
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('.book-card', { hasText: '超大角色库-500角色' }).getByRole('button', { name: '打开本书' }).click();
    await page.locator('.detail-toggle').waitFor({ state: 'visible' });
    await page.getByRole('tab', { name: '角色与音色' }).click();
    await page.locator('.disambig-entry').waitFor({ state: 'visible' });
    const t500Open = Date.now();
    await page.locator('.disambig-entry').click();
    await page.locator('.disambig-sheet').waitFor({ state: 'visible' });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const open500Ms = Date.now() - t500Open;
    const dom500 = await page.evaluate(() => {
      const sheet = document.querySelector('.disambig-sheet');
      return {
        cardsRenderedInitially: sheet ? sheet.querySelectorAll('.disambig-card').length : 0,
        selects: sheet ? sheet.querySelectorAll('select').length : 0,
        options: sheet ? sheet.querySelectorAll('option').length : 0,
        nodes: sheet ? sheet.querySelectorAll('*').length : 0,
        hasLoadMore: Boolean(sheet && [...sheet.querySelectorAll('button')].some((b) => (b.textContent || '').includes('加载更多候选'))),
      };
    });
    // Open target picker on 500-char book -> should batch to <= 40 items initially!
    await page.locator('[data-testid="disambig-target-picker"]').first().click();
    await page.locator('.disambig-picker-sheet').waitFor({ state: 'visible' });
    const picker500Items = await page.locator('.disambig-picker-item').count();
    await page.locator('.disambig-picker-sheet button', { hasText: '取消' }).click();
    await page.locator('.disambig-sheet .sheet__footer button', { hasText: '完成' }).click();
    report.scale500 = {
      status:
        dom500.options === 0 &&
        dom500.cardsRenderedInitially <= 30 &&
        dom500.hasLoadMore &&
        picker500Items <= 40 &&
        open500Ms < 500
          ? 'PASS'
          : 'FAIL',
      open500Ms,
      dom500,
      picker500Items,
    };

    // =========================================================================
    // 3. Dark / Light Theme Contrast + Touch Target Height >= 40px
    // =========================================================================
    const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await page.locator('header.topbar button[aria-label*="主题"]').click();
    await page.waitForTimeout(150);
    const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await page.locator('.disambig-entry').click();
    await page.locator('.disambig-sheet').waitFor({ state: 'visible' });
    const minTargetHeight = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('.disambig-sheet button.btn, .disambig-target-btn, .disambig-filters .pill')];
      const hs = btns.map((b) => Math.round(b.getBoundingClientRect().height)).filter((h) => h > 0);
      return hs.length ? Math.min(...hs) : 0;
    });
    report.themeAndTouch = {
      status: darkBg !== lightBg && minTargetHeight >= 40 ? 'PASS' : 'FAIL',
      darkBg,
      lightBg,
      minTargetHeight,
    };

    report.allPass =
      report.xiaomiScale46.status === 'PASS' &&
      report.scale500.status === 'PASS' &&
      report.themeAndTouch.status === 'PASS';
  } finally {
    await browser.close();
    server.close();
  }

  const outFile = path.join(OUT_DIR, 'disambig-browser-perf.json');
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
  if (!report.allPass) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
