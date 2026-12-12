/**
 * 角色配音面板：选引擎 / 绑克隆音色 / 覆盖演出场景 / 试听
 *
 * 关键设计：角色只决定「在这里演什么」，克隆音色本身（ClonedVoice）不改动，
 * 因此同一份录音可以绑给旁白、主角、配角，各自用不同场景。
 */

import { useEffect, useState } from 'preact/hooks';
import type { CharacterProfile, CloneSceneMode, TtsEngine } from '../types/models';
import { CLONE_SCENE_OPTIONS, MIMO_PRESET_VOICES, MimoRateLimitError, mimoTtsClient } from '../core/mimoTts';
import { playAudioBlob, type AudioPlaybackHandle } from '../core/voiceRecorder';
import { saveCharacterProfile, showToast, useAppStore } from '../state/store';
import { PlayIcon, SoundWaveIcon, StopIcon } from './icons';

interface CharacterSheetProps {
  open: boolean;
  character: CharacterProfile | null;
  onClose: () => void;
}

const ENGINE_OPTIONS: ReadonlyArray<{ id: TtsEngine; label: string }> = [
  { id: 'mimo_clone', label: '克隆音色' },
  { id: 'mimo_design', label: '文字捏声' },
  { id: 'mimo_preset', label: '预置音色' },
  { id: 'system_tts', label: '离线音色' },
];

const SCENE_CHOICES: ReadonlyArray<{ id: 'inherit' | CloneSceneMode; label: string }> = [
  { id: 'inherit', label: '跟随音色' },
  ...CLONE_SCENE_OPTIONS.map((option) => ({ id: option.id, label: option.label })),
];

export function CharacterSheet({ open, character, onClose }: CharacterSheetProps) {
  const clonedVoices = useAppStore((state) => state.clonedVoices);
  const settings = useAppStore((state) => state.settings);

  const [name, setName] = useState('');
  const [engine, setEngine] = useState<TtsEngine>('system_tts');
  const [clonedVoiceId, setClonedVoiceId] = useState<string>('');
  const [presetVoice, setPresetVoice] = useState<string>('mimo_default');
  const [sceneMode, setSceneMode] = useState<'inherit' | CloneSceneMode>('inherit');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);

  const characterId = character?.id ?? null;

  useEffect(() => {
    if (!open || !character) return;
    setName(character.name);
    setEngine(character.engine);
    setClonedVoiceId(character.clonedVoiceId ?? '');
    setPresetVoice(character.presetVoice ?? settings.mimo.defaultPresetVoice);
    setSceneMode(character.sceneMode ?? 'inherit');
    setDescription(character.voiceDescription);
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
      await saveCharacterProfile({
        ...character,
        name: trimmed,
        engine,
        clonedVoiceId: clonedVoiceId || undefined,
        presetVoice,
        sceneMode: sceneMode === 'inherit' ? undefined : sceneMode,
        voiceDescription: description.trim(),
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
          priority: 'realtime',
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
            <label class="field">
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
            </label>
          ) : null}

          {engine === 'mimo_preset' ? (
            <label class="field">
              <span class="field__label">MiMo 预置音色</span>
              <select
                class="select-input"
                value={presetVoice}
                onChange={(event) => setPresetVoice(event.currentTarget.value)}
              >
                {MIMO_PRESET_VOICES.map((voice) => (
                  <option key={voice.id} value={voice.id}>
                    {voice.label}
                  </option>
                ))}
              </select>
            </label>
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
                : '声音设定（可选：语气 / 年龄 / 方言，会拼进指令）'}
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
  );
}

function trimmedNameFallback(name: string): string {
  return name.trim() || '自然的声音';
}
