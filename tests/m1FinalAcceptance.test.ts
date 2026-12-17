/**
 * M1 最终确定性验收：R01、R02、R03、R04、R06、R07、R09。
 * R05 的别名/同名/人工锁定/伪角色已有 characterDisambiguation 与 m1CharacterBaseline 回归；
 * R08/R10 的实际浏览器交互证据见 docs/m1-pre-review-report.md 与 logs/m1 验收记录。
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as audioBackendCore from '../src/core/audioBackend';
import { getCachedAudio, getCachedAudioWithSource, putCachedAudio } from '../src/core/audioCache';
import { makeNarratorCharacter, resolveVoiceForLine } from '../src/core/characterBinding';
import { mimoTtsClient } from '../src/core/mimoTts';
import { applyAnnotationToLines } from '../src/core/aiService';
import {
  computeSegmentCacheKey,
  forceSynthesizeLineAudio,
  planChapterExportSegments,
  planChapterSegments,
  playerEngine,
  setVoiceResolver,
  syncLoadedChapter,
} from '../src/state/player';
import { appStore, openBook, saveLineCorrection } from '../src/state/store';
import { isCorrectionRestoreContextCurrent, isLineCorrectionContextCurrent } from '../src/pages/PlayerPage';
import { lineCorrectionSpeakerFallbackLabel } from '../src/components/LineCorrectionSheet';
import { clearAllStores, listChapters, saveBookWithChapters } from '../src/storage/db';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type { Book, Chapter, ScriptLine } from '../src/types/models';
import { validWav } from './audioFixtures';

const BOOK_ID = 'm1-acceptance-book';
const settings = { ...DEFAULT_SETTINGS, mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'test-key' } };

function makeBook(): Book {
  return {
    id: BOOK_ID,
    title: 'M1 确定性验收书',
    importedAt: 1,
    chapterCount: 1,
    totalChars: 20,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    castMode: 'multi',
    aiParsedChapters: 0,
  };
}

function line(index: number, text: string, extra: Partial<ScriptLine> = {}): ScriptLine {
  return {
    id: `${BOOK_ID}:line:${index}`,
    index,
    text,
    isDialogue: true,
    speakerId: `${BOOK_ID}:narrator`,
    ...extra,
  };
}

function makeChapter(lines: ScriptLine[]): Chapter {
  return {
    id: `${BOOK_ID}:0`,
    bookId: BOOK_ID,
    index: 0,
    title: '第一章',
    charCount: 100,
    lines,
  };
}

function audioResult(bytes: Uint8Array) {
  return { bytes, mimeType: 'audio/wav' as const, blob: new Blob([new Uint8Array(bytes)], { type: 'audio/wav' }), model: 'test' };
}

async function seed(lines: ScriptLine[]): Promise<Chapter> {
  await clearAllStores();
  const narrator = makeNarratorCharacter(BOOK_ID, { presetVoice: '白桦' });
  const chapter = makeChapter(lines.map((item) => ({ ...item, speakerId: item.speakerId || narrator.id })));
  await saveBookWithChapters(makeBook(), [chapter], [narrator]);
  await openBook(BOOK_ID);
  setVoiceResolver((current) => {
    const state = appStore.get();
    return resolveVoiceForLine({
      line: current,
      book: state.activeBook!,
      characters: state.characters,
      clonedVoices: [],
      settings,
    });
  });
  return chapter;
}

function planOf(lines: ScriptLine[]) {
  return planChapterSegments(lines, (current) => {
    const state = appStore.get();
    return resolveVoiceForLine({
      line: current,
      book: state.activeBook!,
      characters: state.characters,
      clonedVoices: [],
      settings,
    });
  });
}

function bytesOf(marker: number): Uint8Array {
  const copy = validWav(16);
  copy[copy.length - 1] = marker;
  return copy;
}

beforeEach(async () => {
  vi.spyOn(audioBackendCore, 'validateAudioBlobPlayable').mockResolvedValue(undefined);
  await clearAllStores();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('M1-R01/R02/R09 单句重合成版本隔离', () => {
  it('R01：三句同声合并段只重合成中间一句，重播及重启后使用新音频', async () => {
    const chapter = await seed([line(0, '早。'), line(1, '嗯。'), line(2, '晚。')]);
    const before = planOf(chapter.lines);
    expect(before.segments).toHaveLength(1);
    const oldKey = computeSegmentCacheKey(before.plans[0], before.segments[0]);
    const oldBytes = bytesOf(1);
    await putCachedAudio({ key: oldKey, bookId: BOOK_ID, bytes: oldBytes, mimeType: 'audio/wav' });

    const newBytes = bytesOf(9);
    const synth = vi.spyOn(mimoTtsClient, 'synthesize').mockResolvedValue(audioResult(newBytes));
    const corrected = { ...chapter.lines[1], audioVersion: 1 };
    const result = await forceSynthesizeLineAudio(corrected, { cacheMode: 'replace', settings: settings.mimo });

    const saved = await saveLineCorrection(chapter.id, chapter.lines[1].id, { audioVersion: 1 });
    expect(saved?.lines[1].audioVersion).toBe(1);
    expect(saved?.lines[1].manualDirecting).toBeUndefined();

    const after = planOf(saved!.lines);
    expect(after.segments.map((seg) => [seg.startIndex, seg.endIndex])).toEqual([[0, 0], [1, 1], [2, 2]]);
    const hit = await getCachedAudioWithSource(result.key);
    expect([...new Uint8Array(await hit!.entry.blob.arrayBuffer())]).toEqual([...newBytes]);
    expect(await getCachedAudio(oldKey)).toBeTruthy();

    appStore.set((prev) => ({ ...prev, activeBookId: null, activeBook: null, activeChapters: [], characters: [] }));
    await openBook(BOOK_ID);
    const afterRestart = (await listChapters(BOOK_ID))[0].lines;
    const planRestart = planOf(afterRestart);
    expect(computeSegmentCacheKey(planRestart.plans[1], planRestart.segments[1])).toBe(result.key);
    expect(synth).toHaveBeenCalledTimes(1);
  });

  it('R02：同文同声两句只替换其中一句，另一句原音频不变', async () => {
    const chapter = await seed([line(0, '嗯。', { audioVersion: 1 }), line(1, '嗯。', { audioVersion: 1 })]);
    const before = planOf(chapter.lines);
    expect(before.segments).toHaveLength(2);
    const key0 = computeSegmentCacheKey(before.plans[0], before.segments[0]);
    const key1 = computeSegmentCacheKey(before.plans[1], before.segments[1]);
    expect(key0).not.toBe(key1);
    const bytes0 = bytesOf(1);
    const bytes1Old = bytesOf(2);
    await putCachedAudio({ key: key0, bookId: BOOK_ID, bytes: bytes0, mimeType: 'audio/wav' });
    await putCachedAudio({ key: key1, bookId: BOOK_ID, bytes: bytes1Old, mimeType: 'audio/wav' });

    const newBytes = bytesOf(7);
    vi.spyOn(mimoTtsClient, 'synthesize').mockResolvedValue(audioResult(newBytes));
    const corrected = { ...chapter.lines[1], audioVersion: 2 };
    const result = await forceSynthesizeLineAudio(corrected, { cacheMode: 'replace', settings: settings.mimo });
    await saveLineCorrection(chapter.id, chapter.lines[1].id, { audioVersion: 2 });

    expect([...new Uint8Array(await (await getCachedAudio(key0))!.blob.arrayBuffer())]).toEqual([...bytes0]);
    expect([...new Uint8Array(await (await getCachedAudio(result.key))!.blob.arrayBuffer())]).toEqual([...newBytes]);
    expect(result.key).not.toBe(key0);
  });

  it('R09：播放、闲时缓存、导出段规划和播放读取同一个重合成版本；试听不污染缓存', async () => {
    const chapter = await seed([line(0, '早。'), line(1, '嗯。'), line(2, '晚。')]);
    const before = planOf(chapter.lines);
    await putCachedAudio({ key: computeSegmentCacheKey(before.plans[0], before.segments[0]), bookId: BOOK_ID, bytes: bytesOf(1), mimeType: 'audio/wav' });

    const newBytes = bytesOf(5);
    vi.spyOn(mimoTtsClient, 'synthesize').mockResolvedValue(audioResult(newBytes));
    const corrected = { ...chapter.lines[1], audioVersion: 1 };
    const result = await forceSynthesizeLineAudio(corrected, { cacheMode: 'replace', settings: settings.mimo });
    const saved = await saveLineCorrection(chapter.id, chapter.lines[1].id, { audioVersion: 1 });

    const plan = planOf(saved!.lines);
    const segment = plan.segments.find((item) => item.startIndex === 1)!;
    expect(computeSegmentCacheKey(plan.plans[1], segment)).toBe(result.key);
    const exportSegment = planChapterExportSegments(saved!)[1];
    expect(computeSegmentCacheKey(plan.plans[1], exportSegment)).toBe(result.key);

    const previewBytes = bytesOf(99);
    vi.spyOn(mimoTtsClient, 'synthesize').mockResolvedValue(audioResult(previewBytes));
    await forceSynthesizeLineAudio({ ...saved!.lines[1], styleTag: '(哽咽)' }, { cacheMode: 'preview', settings: settings.mimo });
    expect([...new Uint8Array(await (await getCachedAudio(result.key))!.blob.arrayBuffer())]).toEqual([...newBytes]);
  });
});

describe('M1-R03 重合成失败与取消保护', () => {
  it('请求失败、取消、写入失败都保留旧的可用音频', async () => {
    const chapter = await seed([line(0, '嗯。')]);
    const before = planOf(chapter.lines);
    const key = computeSegmentCacheKey(before.plans[0], before.segments[0]);
    const oldBytes = bytesOf(1);
    await putCachedAudio({ key, bookId: BOOK_ID, bytes: oldBytes, mimeType: 'audio/wav' });
    const corrected = { ...chapter.lines[0], audioVersion: 1 };

    const synth = vi.spyOn(mimoTtsClient, 'synthesize').mockRejectedValueOnce(new Error('provider failure'));
    await expect(forceSynthesizeLineAudio(corrected, { cacheMode: 'replace', settings: settings.mimo })).rejects.toThrow();
    expect(await getCachedAudio(key)).toBeTruthy();

    const controller = new AbortController();
    synth.mockImplementationOnce((request) => new Promise((_resolve, reject) => {
      request.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      controller.abort();
    }));
    await expect(
      forceSynthesizeLineAudio(corrected, { cacheMode: 'replace', settings: settings.mimo, signal: controller.signal }),
    ).rejects.toThrow();
    expect(await getCachedAudio(key)).toBeTruthy();

    const cacheModule = await import('../src/core/audioCache');
    vi.spyOn(cacheModule, 'putCachedAudioIfCurrent').mockRejectedValueOnce(new Error('idb write failed'));
    synth.mockResolvedValueOnce(audioResult(bytesOf(4)));
    await expect(forceSynthesizeLineAudio(corrected, { cacheMode: 'replace', settings: settings.mimo })).rejects.toThrow();
    expect([...new Uint8Array(await (await getCachedAudio(key))!.blob.arrayBuffer())]).toEqual([...oldBytes]);
    expect(await getCachedAudioWithSource(key)).toBeTruthy();
  });
});

describe('M1-R04 人工语气在普通/精标和省略分支都受保护', () => {
  it('manualDirecting 行在 lines 返回与省略旁白分支都保留语气字段和主动清空', () => {
    const withFields = line(0, '旁白。', { isDialogue: false, manualDirecting: true, styleTag: '(克制)', inlineTag: '[轻叹]', directingHint: '压低声音' });
    const cleared = line(1, '旁白二。', { isDialogue: false, manualDirecting: true });
    const output = applyAnnotationToLines(
      [withFields, cleared],
      { characters: [], lines: [{ i: 0, speaker: '旁白', tag: '(愤怒)', inlineTag: '[轻笑]', hint: '放慢' }], omitPlainNarrator: true },
      new Map(),
      `${BOOK_ID}:narrator`,
    );
    expect(output.lines[0]).toMatchObject({ styleTag: '(克制)', inlineTag: '[轻叹]', directingHint: '压低声音' });
    expect(output.lines[1].styleTag).toBeUndefined();
    expect(output.lines[1].inlineTag).toBeUndefined();
    expect(output.lines[1].directingHint).toBeUndefined();
  });
});

describe('M1-R06 A/B 书音色选择独立', () => {
  it('A 跟随全局、B 固定同一音色；全局改变只影响 A，删除音色后安全回退', () => {
    const makeVoice = (id: string): import('../src/types/models').ClonedVoice => ({
      id, name: id, gender: 'female', ageGroup: 'youth', tags: [], defaultStyle: '',
      mimeType: 'audio/wav', base64Data: 'AA==', durationSec: 1, sizeBytes: 2, createdAt: 1,
    });
    const voices = [makeVoice('voice-a'), makeVoice('voice-b')];
    const bookA = makeBook();
    const bookB = { ...makeBook(), id: 'book-b', defaultClonedVoiceId: 'voice-a' };
    const aLine = line(0, '早。');
    const global1 = { ...settings, globalDefaultClonedVoiceId: 'voice-a' };
    const resolve = (book: Book, currentSettings: typeof settings, currentVoices: typeof voices) =>
      resolveVoiceForLine({ line: { ...aLine, speakerId: `${book.id}:narrator` }, book, characters: [makeNarratorCharacter(book.id)], clonedVoices: currentVoices, settings: currentSettings });

    expect(resolve(bookA, global1, voices).voiceKey).toContain('voice-a');
    expect(resolve(bookB, global1, voices).voiceKey).toContain('voice-a');
    const global2 = { ...settings, globalDefaultClonedVoiceId: 'voice-b' };
    expect(resolve(bookA, global2, voices).voiceKey).toContain('voice-b');
    expect(resolve(bookB, global2, voices).voiceKey).toContain('voice-a');
    expect(resolve(bookB, global2, [voices[1]]).voiceKey).toContain('voice-b');
  });
});

describe('M1-R07 无 Key 仅保存修改', () => {
  it('无 Key 的保存只写章节不改音色也不发起合成', async () => {
    const chapter = await seed([line(0, '嗯。')]);
    const synth = vi.spyOn(mimoTtsClient, 'synthesize');
    appStore.set((prev) => ({ ...prev, settings: { ...prev.settings, mimo: { ...prev.settings.mimo, apiKey: '' } } }));

    const updated = await saveLineCorrection(chapter.id, chapter.lines[0].id, { styleTag: '(低沉)' });
    expect(updated?.lines[0].styleTag).toBe('(低沉)');
    expect(synth).not.toHaveBeenCalled();

    appStore.set((prev) => ({ ...prev, activeBookId: null, activeBook: null, activeChapters: [], characters: [] }));
    await openBook(BOOK_ID);
    expect((await listChapters(BOOK_ID))[0].lines[0].styleTag).toBe('(低沉)');
  });
});

describe('M1-R08 取消与播放隔离（上下文守卫）', () => {
  it('取消、切章、换书后的迟到响应会被上下文守卫拒绝', () => {
    const base = {
      signalAborted: false,
      sequence: 3,
      currentSequence: 3,
      activeBookId: 'book-a',
      expectedBookId: 'book-a',
      playerChapterId: 'book-a:0',
      expectedChapterId: 'book-a:0',
      chapterHasLine: true,
    };
    expect(isLineCorrectionContextCurrent(base)).toBe(true);
    expect(isLineCorrectionContextCurrent({ ...base, signalAborted: true })).toBe(false);
    expect(isLineCorrectionContextCurrent({ ...base, currentSequence: 4 })).toBe(false);
    expect(isLineCorrectionContextCurrent({ ...base, activeBookId: 'book-b' })).toBe(false);
    expect(isLineCorrectionContextCurrent({ ...base, playerChapterId: 'book-a:1' })).toBe(false);
  });

  it('旧操作的恢复只在上下文未变、未挪句且未开始新播放时允许', () => {
    const base = {
      activeBookId: 'book-a',
      expectedBookId: 'book-a',
      playerChapterId: 'book-a:0',
      restoreChapterId: 'book-a:0',
      playerLineIndex: 2,
      restoreLineIndex: 2,
      playerStatus: 'paused',
    };
    expect(isCorrectionRestoreContextCurrent(base)).toBe(true);
    expect(isCorrectionRestoreContextCurrent({ ...base, playerStatus: 'playing' })).toBe(false);
    expect(isCorrectionRestoreContextCurrent({ ...base, playerLineIndex: 5 })).toBe(false);
    expect(isCorrectionRestoreContextCurrent({ ...base, playerChapterId: 'book-a:1' })).toBe(false);
    expect(isCorrectionRestoreContextCurrent({ ...base, activeBookId: 'book-b' })).toBe(false);
  });
});

describe('M1-X08 逐句校正弹层说话人预填', () => {
  it('旁白与未知说话人没有 CharacterProfile 时仍有可见下拉选项文案', () => {
    expect(lineCorrectionSpeakerFallbackLabel('narrator')).toBe('旁白');
    expect(lineCorrectionSpeakerFallbackLabel('unknown')).toBe('未知说话人');
    expect(lineCorrectionSpeakerFallbackLabel('book:guchen')).toBeUndefined();
  });
});

describe('M1-X05/P1-2 仅保存同步', () => {
  it('syncLoadedChapter 只刷新行内容，不改变当前句索引与播放状态', () => {
    const base = makeChapter([line(0, '一。'), line(1, '二。')]);
    playerEngine.loadChapter(base, 1);
    playerEngine.play();
    const updated = { ...base, lines: base.lines.map((l, i) => (i === 0 ? { ...l, styleTag: '(低沉)' } : l)) };
    syncLoadedChapter(updated);
    const snap = playerEngine.getSnapshot();
    expect(snap.lineIndex).toBe(1);
    expect(snap.status).toBe('playing');
    expect(snap.lines[0].styleTag).toBe('(低沉)');
    playerEngine.pause();
    playerEngine.loadChapter(makeChapter([]), 0);
  });
});
