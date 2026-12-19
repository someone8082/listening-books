import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  getBook,
  listVoices,
  openDb,
  putBook,
  putCharacter,
  putVoice,
  resetDbCacheForTest,
  listCharacters,
} from '../src/storage/db';
import {
  buildVoiceLibraryProjection,
  buildVoicePreviewCacheKey,
  getVoiceUsageSummary,
  planVoiceDeletion,
  replaceVoiceReferencesAndDelete,
  VOICE_PREVIEW_DEFAULT_TEXT,
  voiceIdForMimoPreset,
} from '../src/core/voiceLibrary';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type { Book, CharacterProfile, VoiceAsset } from '../src/types/models';

async function clearAll(): Promise<void> {
  resetDbCacheForTest();
  const db = await openDb();
  const names = Array.from(db.objectStoreNames);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(names, 'readwrite');
    for (const name of names) tx.objectStore(name).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

beforeEach(async () => {
  await clearAll();
});

const voice: VoiceAsset = {
  id: 'v1',
  name: '测试音色',
  notes: '',
  tags: [],
  favorite: false,
  gender: 'female',
  ageGroup: 'youth',
  category: 'cloud_clone',
  providerId: 'provider-mimo-default',
  refClonedVoiceId: 'clone-1',
  version: 1,
  createdAt: 1,
  updatedAt: 1,
};

const book: Book = {
  id: 'b1',
  title: '书一',
  importedAt: 1,
  chapterCount: 1,
  totalChars: 1,
  lastChapterIndex: 0,
  lastLineIndex: 0,
  castMode: 'multi',
  aiParsedChapters: 0,
  defaultVoiceId: 'v1',
};

const character: CharacterProfile = {
  id: 'c1',
  bookId: 'b1',
  name: '林夏',
  aliases: [],
  isNarrator: false,
  colorIndex: 1,
  engine: 'mimo_clone',
  clonedVoiceId: 'clone-1',
  voiceDescription: '',
  sentenceCount: 1,
  voiceId: 'v1',
};

describe('V2.0 音色库引用审计与安全删除', () => {
  it('getVoiceUsageSummary 统计跨书引用', () => {
    const summary = getVoiceUsageSummary('v1', [book], [character]);
    expect(summary.characterCount).toBe(1);
    expect(summary.bookCount).toBe(1);
    expect(summary.usages[0]?.characterName).toBe('林夏');
    expect(summary.defaultForBooks).toEqual(['b1']);
  });

  it('planVoiceDeletion：有引用时必须选 replace/fallback，cancel 不允许', () => {
    const summary = getVoiceUsageSummary('v1', [book], [character]);
    expect(planVoiceDeletion('v1', summary, 'cancel').allowed).toBe(false);
    expect(planVoiceDeletion('v1', summary, 'replace').allowed).toBe(false);
    expect(planVoiceDeletion('v1', summary, 'replace', 'v2').allowed).toBe(true);
    expect(planVoiceDeletion('v1', summary, 'fallback').allowed).toBe(true);
    const empty = getVoiceUsageSummary('none', [book], [character]);
    expect(planVoiceDeletion('none', empty, 'cancel').allowed).toBe(true);
  });

  it('replaceVoiceReferencesAndDelete 单事务替换角色/书并删除原音色', async () => {
    await putVoice(voice);
    await putVoice({ ...voice, id: 'v2', name: '替身' });
    await putBook(book);
    await putCharacter(character);

    const result = await replaceVoiceReferencesAndDelete('v1', 'v2');
    expect(result.characters).toBe(1);
    expect(result.books).toBe(1);
    expect((await getBook('b1'))?.defaultVoiceId).toBe('v2');
    expect((await listCharacters('b1'))[0]?.voiceId).toBe('v2');
    expect((await listVoices()).map((v) => v.id)).toEqual(['v2']);
  });
});

describe('V2.0 缓存键稳定性（纯展示字段不入键）', () => {
  it('改音色名称/备注/标签/收藏不改变试听缓存键', () => {
    const base = buildVoicePreviewCacheKey('v1', VOICE_PREVIEW_DEFAULT_TEXT);
    const changed = { ...voice, name: '新名字', notes: '新备注', tags: ['a'], favorite: true };
    expect(buildVoicePreviewCacheKey(changed.id, VOICE_PREVIEW_DEFAULT_TEXT)).toBe(base);
    expect(buildVoicePreviewCacheKey('v1', '换一句')).not.toBe(base);
  });

  it('音色库投影的预置音色 ID 为确定性', () => {
    const voices = buildVoiceLibraryProjection({
      clonedVoices: [],
      characters: [],
      settings: DEFAULT_SETTINGS,
      now: 1,
    });
    expect(voices.some((v) => v.id === voiceIdForMimoPreset('冰糖'))).toBe(true);
    expect(voices.some((v) => v.id === voiceIdForMimoPreset('冰糖'))).toBe(true);
  });
});
