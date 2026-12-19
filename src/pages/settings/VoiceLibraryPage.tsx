/**
 * V2.0 M3 全局独立「音色管理库」二级页（设置 → 音色与配音 → 音色管理库）
 *
 * 分类：全部 / 预置 / 克隆 / 设计 / 自定义·局域网 / 系统 / 收藏
 * 支持搜索、收藏、备注、标签、设为全局默认、引用审计与三选一安全删除。
 */

import { useEffect, useMemo, useState } from 'preact/hooks';
import { SettingsSubPage } from './SettingsSubPage';
import { setGlobalDefaultClonedVoice, setGlobalDefaultPresetVoice, showToast, useAppStore } from '../../state/store';
import { listBooks, listCharacters, listVoices, putVoice } from '../../storage/db';
import type { Book, CharacterProfile, VoiceAsset } from '../../types/models';
import {
  getVoiceUsageSummary,
  planVoiceDeletion,
  replaceVoiceReferencesAndDelete,
  VOICE_CATEGORY_LABEL,
} from '../../core/voiceLibrary';

type VoiceTab = 'all' | 'preset' | 'clone' | 'design' | 'custom' | 'system' | 'favorite';

const TABS: ReadonlyArray<{ id: VoiceTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'preset', label: '预置' },
  { id: 'clone', label: '克隆' },
  { id: 'design', label: '设计' },
  { id: 'custom', label: '自定义/局域网' },
  { id: 'system', label: '系统' },
  { id: 'favorite', label: '收藏' },
];

function matchesTab(voice: VoiceAsset, tab: VoiceTab): boolean {
  switch (tab) {
    case 'all':
      return true;
    case 'preset':
      return voice.category === 'cloud_preset' || voice.category === 'local_preset';
    case 'clone':
      return voice.category === 'cloud_clone' || voice.category === 'local_clone';
    case 'design':
      return voice.category === 'cloud_design' || voice.category === 'local_design';
    case 'custom':
      return voice.category === 'custom_tts' || voice.category === 'lan_tts';
    case 'system':
      return voice.category === 'system_tts';
    case 'favorite':
      return voice.favorite;
  }
}

export function VoiceLibraryPage() {
  const settings = useAppStore((state) => state.settings);
  const [voices, setVoices] = useState<VoiceAsset[]>([]);
  const [books, setBooks] = useState<Book[]>([]);
  const [characters, setCharacters] = useState<CharacterProfile[]>([]);
  const [tab, setTab] = useState<VoiceTab>('all');
  const [query, setQuery] = useState('');
  const [pendingDelete, setPendingDelete] = useState<VoiceAsset | null>(null);
  const [replacementId, setReplacementId] = useState('');

  const reload = async (): Promise<void> => {
    const [nextVoices, nextBooks] = await Promise.all([listVoices(), listBooks()]);
    setVoices(nextVoices);
    setBooks(nextBooks);
    const allCharacters: CharacterProfile[] = [];
    for (const book of nextBooks) allCharacters.push(...(await listCharacters(book.id)));
    setCharacters(allCharacters);
  };

  useEffect(() => {
    void reload();
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return voices
      .filter((voice) => matchesTab(voice, tab))
      .filter((voice) =>
        q ? `${voice.name} ${voice.notes} ${voice.tags.join(' ')}`.toLowerCase().includes(q) : true,
      );
  }, [voices, tab, query]);

  const toggleFavorite = async (voice: VoiceAsset): Promise<void> => {
    await putVoice({ ...voice, favorite: !voice.favorite, updatedAt: Date.now() });
    await reload();
  };

  const editMeta = async (voice: VoiceAsset): Promise<void> => {
    const name = typeof window !== 'undefined' ? window.prompt('音色名称（纯展示，不影响缓存键）', voice.name) : null;
    if (name === null) return;
    const notes = typeof window !== 'undefined' ? window.prompt('备注', voice.notes) : null;
    if (notes === null) return;
    await putVoice({ ...voice, name: name.trim() || voice.name, notes, updatedAt: Date.now() });
    await reload();
    showToast('音色展示信息已更新（不会使缓存失效）', 'success');
  };

  const setAsGlobalDefault = (voice: VoiceAsset): void => {
    if (voice.legacyV1?.clonedVoiceId) {
      setGlobalDefaultClonedVoice(voice.legacyV1.clonedVoiceId);
      return;
    }
    if (voice.externalVoiceId) {
      setGlobalDefaultPresetVoice(voice.externalVoiceId);
      return;
    }
    showToast('该音色不支持设为全局默认', 'info');
  };

  const usageOf = (voiceId: string): ReturnType<typeof getVoiceUsageSummary> =>
    getVoiceUsageSummary(voiceId, books, characters, settings);

  const confirmDelete = async (strategy: 'replace' | 'fallback' | 'cancel'): Promise<void> => {
    if (!pendingDelete) return;
    const summary = usageOf(pendingDelete.id);
    const plan = planVoiceDeletion(pendingDelete.id, summary, strategy, replacementId || undefined);
    if (!plan.allowed) {
      showToast(plan.message, 'error');
      return;
    }
    if (strategy === 'cancel') {
      setPendingDelete(null);
      return;
    }
    await replaceVoiceReferencesAndDelete(pendingDelete.id, strategy === 'replace' ? replacementId : null);
    setPendingDelete(null);
    setReplacementId('');
    await reload();
    showToast('已执行安全删除 / 批量替换', 'success');
  };

  return (
    <SettingsSubPage title="音色管理库" subtitle="全局独立音色资产 · 跨书复用 · 引用审计 · 安全删除">
      <div class="pill-row" role="tablist" aria-label="音色分类">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            class={`pill${tab === item.id ? ' is-active' : ''}`}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <input
        class="text-input"
        type="search"
        placeholder="搜索音色名称 / 备注 / 标签"
        value={query}
        onInput={(event) => setQuery(event.currentTarget.value)}
      />

      {filtered.length === 0 ? (
        <p class="field__hint">暂无音色。</p>
      ) : (
        <div class="voice-list">
          {filtered.map((voice) => {
            const usage = usageOf(voice.id);
            return (
              <article class="voice-card" key={voice.id} data-voice-id={voice.id}>
                <div class="voice-card__top">
                  <div class="voice-card__body">
                    <div class="voice-card__title-row">
                      <span class="voice-card__name">{voice.name}</span>
                      <span class="chip">{VOICE_CATEGORY_LABEL[voice.category]}</span>
                    </div>
                    <div class="voice-card__meta">
                      {voice.notes || '无备注'} · 引用 {usage.characterCount} 角色 / {usage.bookCount} 书
                    </div>
                  </div>
                </div>
                <div class="voice-card__actions">
                  <button type="button" class="btn btn--ghost btn--sm" onClick={() => void toggleFavorite(voice)}>
                    {voice.favorite ? '取消收藏' : '收藏'}
                  </button>
                  <button type="button" class="btn btn--ghost btn--sm" onClick={() => void editMeta(voice)}>
                    编辑备注/名称
                  </button>
                  <button type="button" class="btn btn--ghost btn--sm" onClick={() => setAsGlobalDefault(voice)}>
                    设为全局默认
                  </button>
                  <button
                    type="button"
                    class="btn btn--ghost btn--sm"
                    onClick={() => {
                      setPendingDelete(voice);
                      setReplacementId('');
                    }}
                  >
                    删除
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {pendingDelete ? (
        <section class="settings-card" data-testid="voice-delete-dialog">
          <div class="settings-card__head">
            <h2 class="settings-card__title">删除音色「{pendingDelete.name}」？</h2>
          </div>
          <p class="field__hint">
            受影响：{usageOf(pendingDelete.id).characterCount} 个角色 ·{' '}
            {usageOf(pendingDelete.id).bookCount} 本书 · 默认书目 {usageOf(pendingDelete.id).defaultForBooks.length}
          </p>
          <select
            class="text-input"
            value={replacementId}
            onChange={(event) => setReplacementId(event.currentTarget.value)}
          >
            <option value="">选择替代音色...</option>
            {voices
              .filter((v) => v.id !== pendingDelete.id)
              .map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
          </select>
          <div class="pill-row">
            <button type="button" class="btn btn--primary btn--sm" onClick={() => void confirmDelete('replace')}>
              选择替代音色并替换
            </button>
            <button type="button" class="btn btn--ghost btn--sm" onClick={() => void confirmDelete('fallback')}>
              回退系统音色
            </button>
            <button type="button" class="btn btn--ghost btn--sm" onClick={() => void confirmDelete('cancel')}>
              取消
            </button>
          </div>
        </section>
      ) : null}
    </SettingsSubPage>
  );
}
