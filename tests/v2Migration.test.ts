import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { getMigrationMeta, listProviders, listVoices, openDb, resetDbCacheForTest } from '../src/storage/db';
import { computeLineCacheKey, runV2DataMigration } from '../src/core/v2Migration';
import {
  buildVoiceLibraryProjection,
  voiceIdForCharacter,
  voiceIdForMimoDesign,
  voiceIdForMimoPreset,
  withVoiceIdPointer,
} from '../src/core/voiceLibrary';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type { CharacterProfile } from '../src/types/models';

async function freshDb(): Promise<void> {
  resetDbCacheForTest();
  const db = await openDb();
  const names = Array.from(db.objectStoreNames);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(names, 'readwrite');
    for (const name of names) tx.objectStore(name).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

beforeEach(async () => {
  await freshDb();
});

describe('V2.0 v1 → v2 数据迁移器', () => {
  it('空库迁移可完成：写 providers / voices / migrationMeta 并标记 done', async () => {
    const result = await runV2DataMigration({ settings: DEFAULT_SETTINGS, now: () => 1000 });
    expect(result.status).toBe('done');
    expect(result.providers).toBeGreaterThanOrEqual(2);
    expect(result.voices).toBeGreaterThan(0);
    expect(await listProviders()).toHaveLength(result.providers);
    expect(await listVoices()).toHaveLength(result.voices);
    expect((await getMigrationMeta('v2'))?.status).toBe('done');
  });

  it('可重入：第二次 run 直接 skipped，不重复写入', async () => {
    const first = await runV2DataMigration({ settings: DEFAULT_SETTINGS, now: () => 1000 });
    const second = await runV2DataMigration({ settings: DEFAULT_SETTINGS, now: () => 2000 });
    expect(first.status).toBe('done');
    expect(second.status).toBe('skipped');
  });

  it('迁移前快照钩子被调用一次并记录 generation', async () => {
    let called = 0;
    const result = await runV2DataMigration({
      settings: DEFAULT_SETTINGS,
      now: () => 1000,
      preSnapshot: async () => {
        called += 1;
        return 7;
      },
    });
    expect(result.status).toBe('done');
    expect(called).toBe(1);
    expect((await getMigrationMeta('v2'))?.v1BackupGeneration).toBe(7);
  });
});

describe('V2.0 音色投影与 voiceId 确定性', () => {
  const character: CharacterProfile = {
    id: 'c1',
    bookId: 'b1',
    name: '林夏',
    aliases: [],
    isNarrator: false,
    colorIndex: 1,
    engine: 'mimo_design',
    voiceDescription: '年轻女性，声音清冷',
    sentenceCount: 1,
  };

  it('mimo_design 读取 voiceDescription（兼容 V1.0 历史事实）', () => {
    expect(voiceIdForCharacter(character, DEFAULT_SETTINGS)).toBe(
      voiceIdForMimoDesign('年轻女性，声音清冷'),
    );
    expect(voiceIdForCharacter({ ...character, voiceDescription: '' }, DEFAULT_SETTINGS)).toBe(
      voiceIdForMimoDesign('林夏'),
    );
  });

  it('withVoiceIdPointer 只添加 voiceId，不改旧字段', () => {
    const [updated] = withVoiceIdPointer([character], DEFAULT_SETTINGS);
    expect(updated?.voiceId).toBe(voiceIdForMimoDesign('年轻女性，声音清冷'));
    expect(updated?.engine).toBe(character.engine);
    expect(updated?.voiceDescription).toBe(character.voiceDescription);
  });

  it('统一音色库投影含预置 / 设计 / 系统音色（确定性 ID）', () => {
    const voices = buildVoiceLibraryProjection({
      clonedVoices: [],
      characters: [character],
      settings: DEFAULT_SETTINGS,
      now: 1,
    });
    expect(voices.some((v) => v.id === voiceIdForMimoPreset('冰糖'))).toBe(true);
    expect(voices.some((v) => v.id === voiceIdForMimoDesign('年轻女性，声音清冷'))).toBe(true);
    expect(voices.some((v) => v.id === 'voice:system:default')).toBe(true);
    expect(new Set(voices.map((v) => v.id)).size).toBe(voices.length);
  });

  it('cacheKey 等价断言辅助函数可用（同一输入稳定）', () => {
    const line = { id: 'l1', index: 0, text: '你好。', isDialogue: true, speakerId: 'c1' };
    const book = {
      id: 'b1',
      title: 't',
      importedAt: 1,
      chapterCount: 1,
      totalChars: 3,
      lastChapterIndex: 0,
      lastLineIndex: 0,
      castMode: 'multi' as const,
      aiParsedChapters: 0,
    };
    const key = computeLineCacheKey({
      line,
      book,
      characters: [character],
      clonedVoices: [],
      settings: DEFAULT_SETTINGS,
    });
    expect(key).toMatch(/^[0-9a-f]{16}$/);
  });
});
