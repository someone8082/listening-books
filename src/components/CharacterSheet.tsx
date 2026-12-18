/**
 * 角色配音面板：选引擎 / 绑克隆音色 / 覆盖演出场景 / 试听
 *
 * 关键设计：角色只决定「在这里演什么」，克隆音色本身（ClonedVoice）不改动，
 * 因此同一份录音可以绑给旁白、主角、配角，各自用不同场景。
 */

import { useEffect, useState } from 'preact/hooks';
import type { AgeTag, CharacterProfile, CloneSceneMode, ClonedVoice, GenderTag, TtsEngine } from '../types/models';
import {
  CLONE_SCENE_OPTIONS,
  MIMO_PRESET_VOICES,
  MimoRateLimitError,
  formatMimoPresetLabel,
  mimoTtsClient,
} from '../core/mimoTts';
import { isCustomTtsReady, synthesizeCustomTts } from '../core/customTts';
import { ttsManager } from '../core/ttsManager';
import { playAudioBlob, type AudioPlaybackHandle } from '../core/voiceRecorder';
import { deleteCharacterProfile, saveCharacterProfile, showToast, useAppStore } from '../state/store';
import { ConfirmDialog } from './Overlay';
import { VoiceCloneSheet } from './VoiceCloneSheet';
import { PlayIcon, SoundWaveIcon, StopIcon, TrashIcon } from './icons';

interface CharacterSheetProps {
  open: boolean;
  character: CharacterProfile | null;
  onClose: () => void;
}

const ENGINE_OPTIONS: ReadonlyArray<{ id: TtsEngine; label: string }> = [
  { id: 'mimo_clone', label: '克隆音色' },
  { id: 'mimo_design', label: '文字捏声' },
  { id: 'mimo_preset', label: '预置音色' },
  { id: 'custom_tts', label: '自定义' },
  { id: 'system_tts', label: '离线音色' },
];

const CHARACTER_COLOR_INDICES: readonly number[] = [0, 1, 2, 3, 4, 5];

const SCENE_CHOICES: ReadonlyArray<{ id: 'inherit' | CloneSceneMode; label: string }> = [
  { id: 'inherit', label: '跟随音色' },
  ...CLONE_SCENE_OPTIONS.map((option) => ({ id: option.id, label: option.label })),
];

export function CharacterSheet({ open, character, onClose }: CharacterSheetProps) {
  const clonedVoices = useAppStore((state) => state.clonedVoices);
  const settings = useAppStore((state) => state.settings);

  const [name, setName] = useState('');
  const [gender, setGender] = useState<GenderTag | ''>('');
  const [ageGroup, setAgeGroup] = useState<AgeTag | ''>('');
  const [engine, setEngine] = useState<TtsEngine>('system_tts');
  const [clonedVoiceId, setClonedVoiceId] = useState<string>('');
  const [presetVoice, setPresetVoice] = useState<string>('mimo_default');
  const [sceneMode, setSceneMode] = useState<'inherit' | CloneSceneMode>('inherit');
  const [description, setDescription] = useState('');
  const [colorIndex, setColorIndex] = useState<number>(0);
  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [cloneSheetOpen, setCloneSheetOpen] = useState(false);

  const characterId = character?.id ?? null;

  useEffect(() => {
    if (!open || !character) return;
    setName(character.name);
    setGender(character.gender ?? '');
    setAgeGroup(character.ageGroup ?? '');
    setEngine(character.engine);
    setClonedVoiceId(character.clonedVoiceId ?? '');
    setPresetVoice(character.presetVoice ?? settings.mimo.defaultPresetVoice);
    setSceneMode(character.sceneMode ?? 'inherit');
    setDescription(character.voiceDescription);
    setColorIndex(character.colorIndex % 6);
    // 仅在切换到不同角色时重置表单
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, characterId]);

  if (!open || !character) return null;

  const handleSave = async (): Promise<void> => {
    const trimmed = name.trim();
    if (!trimmed) {
      showToast('请填写角色名', 'error');
      return;
    }
    if (engine === 'mimo_clone' && !clonedVoiceId) {
      showToast('请选择一个克隆音色，或改用其它引擎', 'error');
      return;
    }

    setSaving(true);
    try {
      const nextGender = gender || undefined;
      const nextAgeGroup = ageGroup || undefined;
      const profileChanged =
        nextGender !== character.gender || nextAgeGroup !== character.ageGroup;
      const voiceChanged =
        engine !== character.engine ||
        (clonedVoiceId || undefined) !== character.clonedVoiceId ||
        (engine === 'mimo_preset' && presetVoice !== (character.presetVoice ?? ''));
      await saveCharacterProfile({
        ...character,
        name: trimmed,
        gender: nextGender,
        ageGroup: nextAgeGroup,
        engine,
        clonedVoiceId: clonedVoiceId || undefined,
        presetVoice,
        sceneMode: sceneMode === 'inherit' ? undefined : sceneMode,
        voiceDescription: description.trim(),
        colorIndex,
        manualVoice: voiceChanged ? true : character.manualVoice,
        manualProfile: profileChanged ? true : character.manualProfile,
      });
      showToast(`已更新角色「${trimmed}」`, 'success');
      onClose();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存角色失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handlePreview = async (): Promise<void> => {
    if (previewing) return;

    // 离线音色试听不需要 Key，直接走系统语音
    if (engine === 'system_tts') {
      setPreviewing(true);
      try {
        await ttsManager.speak(
          { text: '风轻轻吹过长街，灯影里传来熟悉的声音。', engine: 'system_tts', rate: 1 },
          undefined,
        );
      } catch (error) {
        showToast(error instanceof Error ? error.message : '离线试听失败', 'error');
      } finally {
        setPreviewing(false);
      }
      return;
    }

    // 自定义 OpenAI 兼容 TTS 试听
    if (engine === 'custom_tts') {
      if (!isCustomTtsReady(settings.customTts)) {
        showToast('请先在设置中启用并填写自定义 OpenAI 兼容 TTS 配置', 'error');
        return;
      }
      setPreviewing(true);
      let handle: AudioPlaybackHandle | null = null;
      try {
        const result = await synthesizeCustomTts(
          { text: '风轻轻吹过长街，灯影里传来熟悉的声音。' },
          settings.customTts,
        );
        handle = playAudioBlob(result.blob);
        await handle.finished.catch(() => undefined);
      } catch (error) {
        showToast(error instanceof Error ? error.message : '自定义 TTS 试听失败', 'error');
      } finally {
        handle?.stop();
        setPreviewing(false);
      }
      return;
    }

    if (!settings.mimo.apiKey.trim()) {
      showToast('请先在设置中填写小米 MiMo API Key', 'error');
      return;
    }

    const voice = clonedVoices.find((item) => item.id === clonedVoiceId);
    if (engine === 'mimo_clone' && !voice) {
      showToast('请先选择克隆音色', 'error');
      return;
    }

    setPreviewing(true);
    let handle: AudioPlaybackHandle | null = null;
    try {
      const result = await mimoTtsClient.synthesize(
        {
          mode: engine === 'mimo_design' ? 'mimo_design' : engine === 'mimo_preset' ? 'mimo_preset' : 'mimo_clone',
          text: '风轻轻吹过长街，灯影里传来熟悉的声音。',
          clonedVoice: voice,
          presetVoice,
          designPrompt: engine === 'mimo_design' ? description.trim() || trimmedNameFallback(name) : undefined,
          sceneMode: sceneMode === 'inherit' ? undefined : sceneMode,
          roleStyle: description.trim() || undefined,
          priority: 'preview',
        },
        settings.mimo,
      );
      handle = playAudioBlob(result.blob);
      await handle.finished.catch(() => undefined);
    } catch (error) {
      if (error instanceof MimoRateLimitError) {
        showToast(error.message, 'error');
      } else {
        showToast(error instanceof Error ? error.message : '试听失败', 'error');
      }
    } finally {
      handle?.stop();
      setPreviewing(false);
    }
  };

  return (
    <>
    <div class="scrim scrim--bottom" role="presentation" onClick={onClose}>
      <div
        class="sheet sheet--tall"
        role="dialog"
        aria-modal="true"
        aria-label={`编辑角色「${character.name}」`}
        onClick={(event) => event.stopPropagation()}
      >
        <span class="sheet__handle" />
        <h2 class="sheet__title">
          {character.isNarrator ? '旁白配音' : `角色 · ${character.name}`}
        </h2>

        <div class="sheet__scroll">
          <label class="field">
            <span class="field__label">角色名</span>
            <input
              type="text"
              class="text-input"
              value={name}
              maxLength={20}
              disabled={character.isNarrator}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </label>

          {!character.isNarrator ? (
            <div class="field-grid">
              <label class="field">
                <span class="field__label">角色性别</span>
                <select
                  class="select-input"
                  value={gender}
                  onChange={(event) => setGender(event.currentTarget.value as GenderTag | '')}
                >
                  <option value="">未指定</option>
                  <option value="female">女</option>
                  <option value="male">男</option>
                  <option value="child">童声</option>
                  <option value="neutral">中性</option>
                </select>
              </label>
              <label class="field">
                <span class="field__label">年龄段</span>
                <select
                  class="select-input"
                  value={ageGroup}
                  onChange={(event) => setAgeGroup(event.currentTarget.value as AgeTag | '')}
                >
                  <option value="">未指定</option>
                  <option value="child">童年</option>
                  <option value="teen">少年</option>
                  <option value="youth">青年</option>
                  <option value="middle">中年</option>
                  <option value="elder">老年</option>
                </select>
              </label>
            </div>
          ) : null}

          {!character.isNarrator ? (
            <div class="field">
              <span class="field__label">角色标识色（剧本与气泡着色）</span>
              <div class="color-swatch-row" role="radiogroup" aria-label="角色标识色">
                {CHARACTER_COLOR_INDICES.map((idx) => (
                  <button
                    key={idx}
                    type="button"
                    role="radio"
                    aria-checked={colorIndex === idx}
                    aria-label={`配色 ${idx + 1}`}
                    class={`color-swatch${colorIndex === idx ? ' is-active' : ''}`}
                    style={{ background: `var(--speaker-${idx})` }}
                    onClick={() => setColorIndex(idx)}
                  />
                ))}
              </div>
            </div>
          ) : null}

          <div class="field">
            <span class="field__label">配音引擎</span>
            <div class="segmented">
              {ENGINE_OPTIONS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  class={`segmented__item${engine === option.id ? ' is-active' : ''}`}
                  onClick={() => setEngine(option.id)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          {engine === 'mimo_clone' ? (
            <div class="field">
              <span class="field__label">绑定的克隆音色</span>
              <select
                class="select-input"
                value={clonedVoiceId}
                onChange={(event) => setClonedVoiceId(event.currentTarget.value)}
              >
                <option value="">未选择</option>
                {clonedVoices.map((voice) => (
                  <option key={voice.id} value={voice.id}>
                    {voice.name}
                  </option>
                ))}
              </select>
              <button type="button" class="btn btn--ghost btn--sm" onClick={() => setCloneSheetOpen(true)}>
                ＋ 就地创建克隆音色
              </button>
              <span class="field__hint">创建完成后会自动回到此处并选中新音色，当前编辑内容会保留。</span>
            </div>
          ) : null}

          {engine === 'mimo_preset' ? (
            <label class="field">
              <span class="field__label">MiMo 预置音色（mimo-v2.5-tts）</span>
              <select
                class="select-input"
                value={presetVoice}
                onChange={(event) => setPresetVoice(event.currentTarget.value)}
              >
                {MIMO_PRESET_VOICES.map((voice) => (
                  <option key={voice.id} value={voice.id}>
                    {formatMimoPresetLabel(voice)}
                  </option>
                ))}
              </select>
              {presetVoice === 'mimo_default' ? (
                <span class="field__hint">
                  mimo_default 随集群变化（中国集群为冰糖，其他集群为 Mia）；如需固定声线建议改选具名音色。
                </span>
              ) : null}
            </label>
          ) : null}

          {engine === 'custom_tts' ? (
            <div class="engine-note">
              <SoundWaveIcon size={15} />
              <span>
                {isCustomTtsReady(settings.customTts)
                  ? `将使用自定义 TTS（${settings.customTts.model} · 音色 ${settings.customTts.voice}），独立缓存键存储。`
                  : '尚未完成自定义 TTS 配置，请先前往「设置 → 自定义 OpenAI 兼容 TTS」启用并填写端点与 API Key。'}
              </span>
            </div>
          ) : null}

          <div class="field">
            <span class="field__label">演出场景（只改语气节奏，不改音色）</span>
            <div class="pill-row">
              {SCENE_CHOICES.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  class={`pill${sceneMode === option.id ? ' is-active' : ''}`}
                  onClick={() => setSceneMode(option.id)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <p class="sheet__hint">
              同一份克隆音色绑给不同角色时，可在这里各自覆盖场景，互不影响。
            </p>
          </div>

          <label class="field">
            <span class="field__label">
              {engine === 'mimo_design'
                ? '声音描述（1–4 句白描声音本身，捏声必填）'
                : sceneMode === 'pure'
                  ? '声音设定（纯原声模式不会下发；切到场景预设或自定义才生效）'
                  : '声音设定（可选：语气 / 节奏 / 场景；会追加在场景文案之后，别写性别与音高）'}
            </span>
            <textarea
              class="text-input text-area"
              rows={3}
              value={description}
              placeholder={
                engine === 'mimo_design'
                  ? '二十多岁女性，声音清冷略带慵懒，语速舒缓克制'
                  : '例如：压低声音，语速偏慢，带一点南方口音'
              }
              onInput={(event) => setDescription(event.currentTarget.value)}
            />
          </label>

          <div class="engine-note">
            <SoundWaveIcon size={15} />
            <span>
              音色资产与演出身份已解耦：改这里不会影响音色库里的原始录音，也不会影响其它角色的绑定。
            </span>
          </div>
          {engine !== 'system_tts' ? (
            <p class="sheet__hint">MiMo 试听会发起云端合成请求，可能消耗 API 额度；未填写 Key 时不会发起请求。</p>
          ) : null}

          {!character.isNarrator ? (
            <button
              type="button"
              class="text-btn"
              style={{ color: 'var(--danger)', padding: '8px 0' }}
              onClick={() => setConfirmDelete(true)}
            >
              <TrashIcon size={12} /> 删除这个角色（其台词将归回旁白）
            </button>
          ) : null}
        </div>

        <div class="sheet__footer">
          <button type="button" class="btn btn--ghost" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            class="btn btn--ghost"
            disabled={previewing}
            onClick={() => void handlePreview()}
          >
            {previewing ? <StopIcon size={14} /> : <PlayIcon size={14} />}
            {previewing ? '试听中…' : '试听'}
          </button>
          <button
            type="button"
            class="btn btn--primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>

    {confirmDelete ? (
      <ConfirmDialog
        title={`删除角色「${character.name}」？`}
        danger
        confirmText="删除"
        onConfirm={() => {
          setConfirmDelete(false);
          void (async () => {
            await deleteCharacterProfile(character.id);
            showToast(`已删除角色「${character.name}」，台词已归回旁白`, 'success');
            onClose();
          })();
        }}
        onCancel={() => setConfirmDelete(false)}
      >
        该角色绑定的音色会一并解绑，原本属于它的台词将统一归到旁白，不会丢失。
      </ConfirmDialog>
    ) : null}
    <VoiceCloneSheet
      open={cloneSheetOpen}
      hasGlobalDefault={Boolean(settings.globalDefaultClonedVoiceId)}
      setAsGlobalDefaultByDefault={false}
      allowSetAsGlobalDefault={false}
      onSaved={(voice: ClonedVoice) => {
        setClonedVoiceId(voice.id);
        setEngine('mimo_clone');
        setCloneSheetOpen(false);
      }}
      onClose={() => setCloneSheetOpen(false)}
    />
    </>
  );
}

function trimmedNameFallback(name: string): string {
  return name.trim() || '自然的声音';
}
