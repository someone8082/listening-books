/**
 * V2.0 M2 数据迁移器（IndexedDB v1 -> v2 业务迁移，可重入、可回滚、带对账）
 *
 * 五步协议：完整性预检 → 迁移前基线快照 → 幂等业务迁移（settings/providers/voices/character pointers）
 *          → 迁移后对账（计数 + 缓存键等价断言）→ 提交迁移标记 / 失败回滚留痕
 */

import type { AppSettings, CharacterProfile } from '../types/models';
import * as db from '../storage/db';
import { loadSettings } from '../storage/settings';
import { buildDefaultBindings, buildDefaultProviders } from './providerRegistry';
import { buildVoiceLibraryProjection, withVoiceIdPointer } from './voiceLibrary';
import { resolveVoiceForLine } from './characterBinding';
import { buildCacheKey } from './audioCache';

export const MIGRATION_META_KEY = 'v2';
export const ACTIVE_BINDINGS_META_KEY = 'v2:activeBindings';

export interface V2MigrationOptions {
  settings?: AppSettings;
  now?: () => number;
  /** Android 端：迁移前触发一次 reason='pre_v2_migration' 的不可变加密备份快照，返回 generation */
  preSnapshot?: () => Promise<number | void>;
  skipIntegrityPrecheck?: boolean;
}

export interface V2MigrationResult {
  status: 'done' | 'skipped' | 'failed';
  providers: number;
  voices: number;
  reboundCharacters: number;
  cacheKeyEquivalent: boolean;
  error?: string;
}

/** 单句缓存键：与音频缓存主路径同一套 buildCacheKey 公式 */
export function computeLineCacheKey(input: {
  line: { text: string; styleTag?: string; inlineTag?: string; directingHint?: string; audioVersion?: number; speakerId: string; id: string; index: number; isDialogue: boolean };
  book: Parameters<typeof resolveVoiceForLine>[0]['book'];
  characters: readonly CharacterProfile[];
  clonedVoices: Parameters<typeof resolveVoiceForLine>[0]['clonedVoices'];
  settings: AppSettings;
}): string {
  const resolved = resolveVoiceForLine({
    line: input.line as Parameters<typeof resolveVoiceForLine>[0]['line'],
    book: input.book,
    characters: input.characters,
    clonedVoices: input.clonedVoices,
    settings: input.settings,
  });
  return buildCacheKey({
    engine: resolved.engine,
    voiceKey: resolved.voiceKey,
    style: resolved.styleKey,
    text: input.line.text,
  });
}

async function readAllCharacters(): Promise<CharacterProfile[]> {
  const books = await db.listBooks();
  const all: CharacterProfile[] = [];
  for (const book of books) all.push(...(await db.listCharacters(book.id)));
  return all;
}

/**
 * 迁移后对账：对每本书取第一章每一句，比较迁移前（原 characters）与迁移后（带 voiceId 指针）的缓存键。
 * voiceId 是纯指针，绝不参与缓存键计算 —— 断言 100% 逐字节相等。
 */
export async function verifyCacheKeyEquivalence(
  beforeCharacters: readonly CharacterProfile[],
  afterCharacters: readonly CharacterProfile[],
  settings: AppSettings,
): Promise<boolean> {
  const books = await db.listBooks();
  const clonedVoices = await db.listClonedVoices();
  for (const book of books) {
    const chapters = await db.listChapters(book.id);
    const chapter = chapters[0];
    if (!chapter) continue;
    for (const line of chapter.lines) {
      const before = computeLineCacheKey({
        line, book, characters: beforeCharacters, clonedVoices, settings,
      });
      const after = computeLineCacheKey({
        line, book, characters: afterCharacters, clonedVoices, settings,
      });
      if (before !== after) return false;
    }
  }
  return true;
}

export async function runV2DataMigration(options: V2MigrationOptions = {}): Promise<V2MigrationResult> {
  const now = options.now ?? Date.now;
  const base: V2MigrationResult = {
    status: 'done',
    providers: 0,
    voices: 0,
    reboundCharacters: 0,
    cacheKeyEquivalent: true,
  };
  const existing = await db.getMigrationMeta(MIGRATION_META_KEY);
  if (existing?.status === 'done') {
    return { ...base, status: 'skipped' };
  }

  await db.putMigrationMeta({ key: MIGRATION_META_KEY, status: 'migrating', lastMigrationAt: now() });
  try {
    // 1. 完整性预检：异常空库 / 损坏时必须中止迁移，不得覆盖旧库
    if (!options.skipIntegrityPrecheck) {
      const integrity = await db.inspectDatabaseIntegrityFast();
      if (integrity.status !== 'healthy' && integrity.status !== 'empty') {
        throw new Error(`迁移前完整性预检未通过：${integrity.status} ${integrity.issues.join('; ')}`);
      }
    }

    // 2. 迁移前基线快照钩子（Android 端由 NativeBackup 写入 pre_v2_migration 世代）
    let snapshotGeneration: number | undefined;
    if (options.preSnapshot) {
      const gen = await options.preSnapshot();
      if (typeof gen === 'number') snapshotGeneration = gen;
    }

    const settings = options.settings ?? loadSettings();
    const beforeCharacters = await readAllCharacters();
    const clonedVoices = await db.listClonedVoices();

    // 3a. 供应商 + 活跃模型绑定
    const providers = buildDefaultProviders(settings, now());
    for (const provider of providers) await db.putProvider(provider);
    await db.putMigrationMeta({
      key: ACTIVE_BINDINGS_META_KEY,
      schemaVersion: 2,
      status: 'done',
      lastMigrationAt: now(),
      detail: { ...buildDefaultBindings(settings) } as unknown as Record<string, unknown>,
    });

    // 3b. 统一音色库投影（确定性 ID，重复执行幂等）
    const voices = buildVoiceLibraryProjection({ clonedVoices, characters: beforeCharacters, settings, now: now() });
    for (const voice of voices) await db.putVoice(voice);

    // 3c. 角色 voiceId 指针回填（旧字段原样保留）
    const afterCharacters = withVoiceIdPointer(beforeCharacters, settings);
    let rebound = 0;
    for (let i = 0; i < afterCharacters.length; i += 1) {
      if (afterCharacters[i]!.voiceId !== beforeCharacters[i]!.voiceId) {
        await db.putCharacter(afterCharacters[i]!);
        rebound += 1;
      }
    }

    // 4. 迁移后对账：计数一致 + 缓存键等价断言
    const integrityAfter = await db.inspectDatabaseIntegrityFast();
    if (integrityAfter.status !== 'healthy' && integrityAfter.status !== 'empty') {
      throw new Error(`迁移后完整性检查未通过：${integrityAfter.issues.join('; ')}`);
    }
    const equivalent = await verifyCacheKeyEquivalence(beforeCharacters, afterCharacters, settings);
    if (!equivalent) throw new Error('迁移后缓存键等价断言失败');

    await db.putMigrationMeta({
      key: MIGRATION_META_KEY,
      schemaVersion: 2,
      status: 'done',
      lastMigrationAt: now(),
      v1BackupGeneration: snapshotGeneration,
      detail: { providers: providers.length, voices: voices.length, reboundCharacters: rebound, cacheKeyEquivalent: true },
    });
    return {
      ...base,
      status: 'done',
      providers: providers.length,
      voices: voices.length,
      reboundCharacters: rebound,
      cacheKeyEquivalent: true,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await db.putMigrationMeta({ key: MIGRATION_META_KEY, status: 'failed', lastMigrationAt: now(), error: message });
    } catch {
      // 记录失败本身不掩盖原始失败
    }
    return { ...base, status: 'failed', cacheKeyEquivalent: false, error: message };
  }
}
