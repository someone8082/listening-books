import { useEffect, useMemo, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { setGlobalDefaultClonedVoice, setGlobalDefaultPresetVoice, showToast, useAppStore } from '../../state/store';
import { listBooks, listCharacters, listVoices, putVoice } from '../../storage/db';
import type { Book, CharacterProfile, ClonedVoice, VoiceAsset } from '../../types/models';
import { buildVoiceLibraryProjection, getVoiceUsageSummary, voiceIdForCharacter, voiceIdForMimoClone, VOICE_CATEGORY_LABEL } from '../../core/voiceLibrary';

interface VoiceLibraryProps {
  children: ComponentChildren;
  onCreate: () => void;
  onEdit: (voice: ClonedVoice) => void;
  onRemove: (voice: ClonedVoice) => void;
  onRaw: (voice: ClonedVoice) => void;
  onPreview: (voice?: ClonedVoice, preset?: string) => void;
  active: string | null;
  busy: string | null;
}

type VoiceTab = 'all' | 'preset' | 'clone' | 'design' | 'custom' | 'system' | 'favorite';

const TABS: ReadonlyArray<{ id: VoiceTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'preset', label: '预置' },
  { id: 'clone', label: '克隆' },
  { id: 'design', label: '设计' },
  { id: 'custom', label: '自定义' },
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

export function VoiceLibraryPage(props: VoiceLibraryProps) {
  const settings = useAppStore((state) => state.settings);
  const clones = useAppStore((state) => state.clonedVoices);
  const [stored, setStored] = useState<VoiceAsset[]>([]);
  const [books, setBooks] = useState<Book[]>([]);
  const [characters, setCharacters] = useState<CharacterProfile[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState<VoiceTab>('all');
  const [query, setQuery] = useState('');

  useEffect(() => {
    let cancelled = false;
    async function load() {
      const [assets, library] = await Promise.all([listVoices(), listBooks()]);
      const cast = await Promise.all(library.map((book) => listCharacters(book.id)));
      if (cancelled) return;
      setStored(assets);
      setBooks(library.map((book) => book.defaultClonedVoiceId
        ? { ...book, defaultVoiceId: voiceIdForMimoClone(book.defaultClonedVoiceId) } : book));
      setCharacters(cast.flat().map((c) => ({ ...c, voiceId: voiceIdForCharacter(c, settings) ?? c.voiceId })));
      setLoaded(true);
    }
    void load().catch(() => showToast('未能读取音色引用，请重新打开音色库', 'error'));
    return () => { cancelled = true; };
  }, []);

  // 当前使用的声源决定可选音色，voices 表只补充展示信息，避免显示已删除的旧克隆。
  const voices = useMemo(() => {
    const metadata = new Map(stored.map((v) => [v.id, v]));
    return buildVoiceLibraryProjection({ clonedVoices: clones, settings, characters }).map((v) => {
      const saved = metadata.get(v.id);
      return saved ? { ...v, favorite: saved.favorite, notes: saved.notes,
        name: v.refClonedVoiceId ? v.name : saved.name } : v;
    });
  }, [clones, settings, characters, stored]);

  async function save(voice: VoiceAsset) {
    const updated = { ...voice, updatedAt: Date.now() };
    try {
      await putVoice(updated);
      setStored((prev) => [...prev.filter((item) => item.id !== voice.id), updated]);
    } catch {
      showToast('保存音色信息失败', 'error');
    }
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return voices
      .filter((voice) => matchesTab(voice, tab))
      .filter((voice) =>
        q ? `${voice.name} ${voice.notes} ${voice.tags.join(' ')}`.toLowerCase().includes(q) : true,
      );
  }, [voices, tab, query]);

  return (
    <>
      <button type="button" class="btn btn--primary btn--block" onClick={props.onCreate}>新建克隆音色</button>
      {props.children}
      <div class="pill-row" role="group" aria-label="音色分类">
        {TABS.filter((item) => ['all', 'clone', 'favorite'].includes(item.id) || voices.some((v) => matchesTab(v, item.id))).map((item) => (
          <button
            key={item.id}
            type="button"
            class={`pill${tab === item.id ? ' is-active' : ''}`}
            aria-pressed={tab === item.id} onClick={() => setTab(item.id)}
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
            const usage = getVoiceUsageSummary(voice.id, books, characters, settings);
            const clone = clones.find((c) => c.id === voice.refClonedVoiceId);
            const preset = voice.category === 'cloud_preset' ? voice.externalVoiceId : undefined;
            const isDefault = clone ? settings.globalDefaultClonedVoiceId === clone.id
              : Boolean(preset && !settings.globalDefaultClonedVoiceId && settings.globalDefaultPresetVoice === preset);
            const key = clone ? 'clone:' + clone.id : 'preset:' + preset;
            const inUse = usage.characterCount || usage.defaultForBooks.length;
            const bookCount = new Set([...usage.defaultForBooks, ...usage.usages.map((u) => u.bookId)]).size;
            return (
              <article class={`voice-card${isDefault ? ' is-default' : ''}`} key={voice.id} data-voice-id={voice.id}>
                <div class="voice-card__top">
                  <div class="voice-card__body">
                    <div class="voice-card__title-row">
                      <span class="voice-card__name">{voice.name}</span>
                      <span class="chip">{VOICE_CATEGORY_LABEL[voice.category]}</span>
                    </div>
                    <div class="voice-card__meta">
                      {voice.notes || voice.tags.join(' · ')}
                      {isDefault && <strong> · 全局默认</strong>}
                    </div>
                  </div>
                  <button type="button" class="btn btn--ghost btn--sm" aria-pressed={voice.favorite}
                    onClick={() => void save({ ...voice, favorite: !voice.favorite })}>
                    {voice.favorite ? '取消收藏' : '收藏'}
                  </button>
                </div>
                <div class="voice-card__actions">
                  {clone && <button class="btn btn--ghost btn--sm" onClick={() => props.onRaw(clone)}>
                    {props.active === 'raw:' + clone.id ? '停止原声' : '原声'}
                  </button>}
                  {(clone || preset) && <>
                    <button class="btn btn--primary btn--sm" onClick={() => props.onPreview(clone, preset)}>
                      {props.busy === key ? '取消合成' : props.active === key ? '停止试听' : '试听'}
                    </button>
                    <button class="btn btn--ghost btn--sm" onClick={() => clone
                      ? setGlobalDefaultClonedVoice(isDefault ? undefined : clone.id)
                      : setGlobalDefaultPresetVoice(isDefault ? undefined : preset)}>
                      {isDefault ? '取消默认' : '设为全局默认'}
                    </button>
                  </>}
                  {clone && <button class="btn btn--ghost btn--sm" onClick={() => props.onEdit(clone)}>编辑</button>}
                </div>
                <details class="advanced-box">
                  <summary>管理 · {loaded ? `${bookCount} 本书 / ${usage.characterCount} 个角色` : '正在读取引用'}</summary>
                  {usage.defaultForBooks.map((id) => <p class="field__hint" key={id}>{books.find((b) => b.id === id)?.title} · 本书默认</p>)}
                  {usage.usages.map((entry) => <p class="field__hint" key={entry.characterId}>{entry.bookTitle} · {entry.characterName}</p>)}
                  <button class="btn btn--ghost btn--sm" onClick={() => {
                    const notes = window.prompt('音色备注', voice.notes);
                    if (notes !== null) void save({ ...voice, notes });
                  }}>编辑备注</button>
                  {!clone && <button class="btn btn--ghost btn--sm" onClick={() => {
                    const name = window.prompt('音色库显示名称', voice.name)?.trim();
                    if (name) void save({ ...voice, name });
                  }}>重命名</button>}
                  {clone && (inUse ? <p class="field__hint">请先在本书中更换绑定音色，再删除此克隆。</p>
                    : <button class="btn btn--ghost btn--sm" disabled={!loaded} onClick={() => props.onRemove(clone)}>删除克隆</button>)}
                </details>
              </article>
            );
          })}
        </div>
      )}
    </>
  );
}
