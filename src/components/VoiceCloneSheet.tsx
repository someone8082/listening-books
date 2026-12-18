/**
 * 音色抽屉（新建 / 编辑双模式，支持本地上传与麦克风直录）
 * 规格依据：设计规格书 v1.1 §3.2 / §7.1
 *
 * 编辑模式只改元信息与参考音频，Voice id 保持不变，已绑定的书籍/角色不会失联。
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import type { AgeTag, CloneSceneMode, ClonedVoice, GenderTag } from '../types/models';
import { CLONE_SCENE_OPTIONS, resolveCloneScenePrompt } from '../core/mimoTts';
import {
  MAX_CLONE_DURATION_SEC,
  RECOMMENDED_MIN_DURATION_SEC,
  createBlobFromBase64,
  isMicRecordingSupported,
  playAudioBlob,
  prepareClonedVoiceAudio,
  startMicRecording,
  type AudioPlaybackHandle,
  type MicRecordingSession,
  type PreparedVoiceAudio,
} from '../core/voiceRecorder';
import { saveClonedVoice, showToast } from '../state/store';
import { digestBase64 } from '../core/contentDigest';
import { MicIcon, PlayIcon, SoundWaveIcon, StopIcon, UploadIcon } from './icons';

interface VoiceCloneSheetProps {
  open: boolean;
  hasGlobalDefault: boolean;
  /** 新建时是否默认勾选「设为全局默认」；书籍/角色就地创建必须关闭，避免污染全局设置。 */
  setAsGlobalDefaultByDefault?: boolean;
  /** 禁止时隐藏全局默认选项并确保保存不会修改全局设置。 */
  allowSetAsGlobalDefault?: boolean;
  /** 传入则为编辑模式：保留 id / createdAt，可选择性替换参考音频 */
  voice?: ClonedVoice | null;
  /** 新建或保存后回传音色；用于从角色编辑页就地绑定。 */
  onSaved?: (voice: ClonedVoice) => void | Promise<void>;
  onClose: () => void;
}

const STYLE_PLACEHOLDER = '例如：语速放慢，压低音量，像在耳边说话';

const GENDER_OPTIONS: ReadonlyArray<{ value: GenderTag; label: string }> = [
  { value: 'female', label: '女声' },
  { value: 'male', label: '男声' },
  { value: 'child', label: '童声' },
  { value: 'neutral', label: '中性' },
];

const AGE_OPTIONS: ReadonlyArray<{ value: AgeTag; label: string }> = [
  { value: 'child', label: '童年' },
  { value: 'teen', label: '少年' },
  { value: 'youth', label: '青年' },
  { value: 'middle', label: '中年' },
  { value: 'elder', label: '老年' },
];

function formatKb(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatTimer(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function newVoiceId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function VoiceCloneSheet({
  open,
  hasGlobalDefault,
  setAsGlobalDefaultByDefault = true,
  allowSetAsGlobalDefault = true,
  voice,
  onSaved,
  onClose,
}: VoiceCloneSheetProps) {
  const editing = voice ?? null;
  const [sourceTab, setSourceTab] = useState<'upload' | 'record'>('upload');
  // 默认保留原文件：二次重采样会损伤声纹细节，只有非标准格式/超限时才转码
  const [preserveOriginal, setPreserveOriginal] = useState(true);
  const [processing, setProcessing] = useState(false);
  const [prepared, setPrepared] = useState<PreparedVoiceAudio | null>(null);
  const [sourceFileName, setSourceFileName] = useState('');

  const [recording, setRecording] = useState(false);
  const [recordSec, setRecordSec] = useState(0);
  const [recordLevels, setRecordLevels] = useState<number[]>(() => Array.from({ length: 16 }, () => 0.12));
  const recorderRef = useRef<MicRecordingSession | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopRecordingRef = useRef<() => Promise<void>>(async () => {});

  const [previewPlaying, setPreviewPlaying] = useState(false);
  const previewHandleRef = useRef<AudioPlaybackHandle | null>(null);

  const [name, setName] = useState('');
  const [gender, setGender] = useState<GenderTag>('female');
  const [ageGroup, setAgeGroup] = useState<AgeTag>('youth');
  const [tagsText, setTagsText] = useState('');
  const [styleMode, setStyleMode] = useState<CloneSceneMode>('pure');
  const [defaultStyle, setDefaultStyle] = useState('');
  const [setAsDefault, setSetAsDefault] = useState(
    allowSetAsGlobalDefault && setAsGlobalDefaultByDefault && !hasGlobalDefault,
  );
  const [saving, setSaving] = useState(false);

  const editingId = editing?.id ?? null;

  useEffect(() => {
    if (!open) return;
    setName(editing?.name ?? '');
    setGender(editing?.gender ?? 'female');
    setAgeGroup(editing?.ageGroup ?? 'youth');
    setTagsText(editing && editing.tags.length > 0 ? editing.tags.join(', ') : '');
    setStyleMode(editing?.styleMode ?? 'pure');
    setDefaultStyle(editing?.defaultStyle ?? '');
    setSetAsDefault(
      !editing && allowSetAsGlobalDefault && setAsGlobalDefaultByDefault && !hasGlobalDefault,
    );
    setPrepared(null);
    setSourceFileName('');
    setSourceTab('upload');
    // editing 以 id 为稳定标识，避免同 id 内容变化时反复重置表单
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editingId, hasGlobalDefault]);

  const stopPreview = (): void => {
    previewHandleRef.current?.stop();
    previewHandleRef.current = null;
    setPreviewPlaying(false);
  };

  const clearRecordTimer = (): void => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  const resetAndClose = (): void => {
    stopPreview();
    clearRecordTimer();
    recorderRef.current?.cancel();
    recorderRef.current = null;
    setRecording(false);
    setRecordSec(0);
    setRecordLevels(Array.from({ length: 16 }, () => 0.12));
    setPrepared(null);
    setSourceFileName('');
    setName('');
    setTagsText('');
    setStyleMode('pure');
    setDefaultStyle('');
    onClose();
  };

  useEffect(() => {
    return () => {
      previewHandleRef.current?.stop();
      if (timerRef.current !== null) clearInterval(timerRef.current);
      recorderRef.current?.cancel();
    };
  }, []);

  const handleAudioBlob = async (blob: Blob, fileName: string): Promise<void> => {
    stopPreview();
    setProcessing(true);
    try {
      const result = await prepareClonedVoiceAudio(blob, fileName, { preserveOriginal });
      setPrepared(result);
      setSourceFileName(fileName);
      if (!name.trim()) {
        const inferred = fileName.replace(/\.[^.]+$/, '').trim();
        if (inferred && inferred !== 'mic-recording') setName(inferred.slice(0, 20));
      }
      showToast(
        result.wasTranscoded
          ? `已标准化为 24kHz WAV · ${result.durationSec}s · ${formatKb(result.sizeBytes)}`
          : `已保留原音频 · ${formatKb(result.sizeBytes)}`,
        'success',
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : '处理音频失败', 'error');
    } finally {
      setProcessing(false);
    }
  };

  const handleStopRecording = async (): Promise<void> => {
    const session = recorderRef.current;
    recorderRef.current = null;
    clearRecordTimer();
    setRecording(false);
    setRecordLevels(Array.from({ length: 16 }, () => 0.12));
    if (!session) return;
    try {
      const blob = await session.stop();
      await handleAudioBlob(blob, 'mic-recording.webm');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '录音保存失败', 'error');
    }
  };
  stopRecordingRef.current = handleStopRecording;

  const handleStartRecording = async (): Promise<void> => {
    stopPreview();
    try {
      const session = await startMicRecording({
        onLevel: (levels) => setRecordLevels(levels),
      });
      recorderRef.current = session;
      setRecording(true);
      setRecordSec(0);
      let elapsed = 0;
      timerRef.current = setInterval(() => {
        elapsed += 1;
        setRecordSec(elapsed);
        if (elapsed >= MAX_CLONE_DURATION_SEC) {
          // 通过 ref 调用最新闭包，避免读取到开始录音时的旧 preserveOriginal / name
          void stopRecordingRef.current();
        }
      }, 1000);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '无法开启麦克风，请检查权限', 'error');
    }
  };

  const togglePreview = (): void => {
    if (!prepared) return;
    if (previewPlaying) {
      stopPreview();
      return;
    }
    const blob = createBlobFromBase64(prepared.base64Data, prepared.mimeType);
    const handle = playAudioBlob(blob);
    previewHandleRef.current = handle;
    setPreviewPlaying(true);
    void handle.finished
      .catch((error: unknown) => {
        showToast(error instanceof Error ? error.message : '回放失败', 'error');
      })
      .finally(() => {
        if (previewHandleRef.current === handle) {
          previewHandleRef.current = null;
          setPreviewPlaying(false);
        }
      });
  };

  const handleSave = async (): Promise<void> => {
    if (!prepared && !editing) {
      showToast('请先上传音频或录制一段人声', 'error');
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      showToast('请为这个克隆音色起一个名字', 'error');
      return;
    }
    if (styleMode === 'custom' && !defaultStyle.trim()) {
      showToast('自定义场景请填写情绪、语速或场景描述', 'error');
      return;
    }

    setSaving(true);
    try {
      const tags = tagsText
        .split(/[,，、\s]+/)
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 6);

      // 未重新上传时沿用原参考音频，避免「改个名字就要重传 10MB」
      const audio = prepared ?? (editing
        ? {
            mimeType: editing.mimeType,
            base64Data: editing.base64Data,
            durationSec: editing.durationSec,
            sizeBytes: editing.sizeBytes,
          }
        : null);
      if (!audio) {
        showToast('缺少参考音频，请重新上传', 'error');
        return;
      }

      const next: ClonedVoice = {
        id: editing?.id ?? newVoiceId(),
        name: trimmedName,
        gender,
        ageGroup,
        tags,
        styleMode,
        defaultStyle: defaultStyle.trim(),
        mimeType: audio.mimeType,
        base64Data: audio.base64Data,
        durationSec: audio.durationSec,
        sizeBytes: audio.sizeBytes,
        // 任何一次保存都补算摘要：旧记录没有摘要时，用户改个名字保存即可让旧缓存失效
        audioDigest: digestBase64(audio.base64Data),
        createdAt: editing?.createdAt ?? Date.now(),
      };
      await saveClonedVoice(next, { setAsGlobalDefault: allowSetAsGlobalDefault && setAsDefault });
      await onSaved?.(next);
      showToast(
        editing ? `已更新音色「${next.name}」` : `已保存克隆音色「${next.name}」`,
        'success',
      );
      resetAndClose();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存音色失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  const micSupported = isMicRecordingSupported();

  return (
    <div class="scrim scrim--bottom" role="presentation" onClick={resetAndClose}>
      <div
        class="sheet sheet--tall"
        role="dialog"
        aria-modal="true"
        aria-label={editing ? '编辑克隆音色' : '新建克隆音色'}
        onClick={(event) => event.stopPropagation()}
      >
        <span class="sheet__handle" />
        <h2 class="sheet__title">{editing ? `编辑音色 · ${editing.name}` : '新建克隆音色'}</h2>

        <div class="segmented" role="tablist" aria-label="音频采集方式">
          <button
            type="button"
            role="tab"
            class={`segmented__item${sourceTab === 'upload' ? ' is-active' : ''}`}
            aria-selected={sourceTab === 'upload'}
            onClick={() => setSourceTab('upload')}
          >
            <UploadIcon size={15} />
            上传音频
          </button>
          <button
            type="button"
            role="tab"
            class={`segmented__item${sourceTab === 'record' ? ' is-active' : ''}`}
            aria-selected={sourceTab === 'record'}
            onClick={() => setSourceTab('record')}
          >
            <MicIcon size={15} />
            麦克风直录
          </button>
        </div>

        <div class="sheet__scroll">
          <p class="tip-box">
            <strong>音质建议：</strong>
            请在安静无背景音乐环境中，用自然聊天的抑扬顿挫录 10–25 秒，避免平调念稿；小米 MiMo 仅支持 MP3/WAV，M4A 等格式会自动转为 24kHz 单声道 WAV。
          </p>

          {sourceTab === 'upload' ? (
            <div class="field-stack">
              <div class="upload-mini">
                <input
                  type="file"
                  accept="audio/*,.mp3,.wav,.m4a,.ogg,.webm"
                  aria-label="选择参考音频文件"
                  disabled={processing}
                  onChange={(event) => {
                    const input = event.currentTarget;
                    const file = input.files?.[0];
                    input.value = '';
                    if (file) void handleAudioBlob(file, file.name);
                  }}
                />
                <UploadIcon size={18} />
                <span>
                  {processing
                    ? '正在解码与标准化…'
                    : sourceFileName
                      ? `重新选择（当前：${sourceFileName}）`
                      : '点击选择本地人声（MP3 / WAV / M4A / OGG）'}
                </span>
              </div>

              <label class="check-row">
                <input
                  type="checkbox"
                  checked={preserveOriginal}
                  onChange={(event) => setPreserveOriginal(event.currentTarget.checked)}
                />
                <span>≤2MB 的标准 MP3 / WAV 默认原文件直传（不重采样、不裁静音）</span>
              </label>
            </div>
          ) : (
            <div class="record-box">
              <div class="record-box__timer">
                {formatTimer(recordSec)} / {formatTimer(MAX_CLONE_DURATION_SEC)}
              </div>
              {recording ? (
                <div class="record-waveform" aria-hidden="true">
                  {recordLevels.map((lvl, idx) => (
                    <span
                      key={idx}
                      class="record-waveform__bar"
                      style={{ height: `${Math.round(Math.max(12, Math.min(100, lvl * 100)))}%` }}
                    />
                  ))}
                </div>
              ) : null}
              {micSupported ? (
                <button
                  type="button"
                  class={`btn ${recording ? 'btn--danger' : 'btn--primary'}`}
                  disabled={processing}
                  onClick={() => (recording ? void handleStopRecording() : void handleStartRecording())}
                >
                  {recording ? <StopIcon size={16} /> : <MicIcon size={16} />}
                  {recording ? '停止录制并处理' : prepared ? '重新录制' : '开始录制人声'}
                </button>
              ) : (
                <p class="sheet__hint">当前浏览器不支持麦克风录制，请切换至「上传音频」。</p>
              )}
            </div>
          )}

          {prepared ? (
            <>
              <div class="prepared-card">
                <div class="prepared-card__info">
                  <SoundWaveIcon size={18} />
                  <div>
                    <div class="prepared-card__title">
                      参考音频已就绪 ·{' '}
                      {prepared.wasTranscoded
                        ? 'WAV 24kHz（已标准化）'
                        : prepared.mimeType === 'audio/mpeg'
                          ? '原 MP3（直传）'
                          : '原 WAV（直传）'}
                    </div>
                    <div class="prepared-card__meta">
                      {prepared.durationSec > 0 ? `${prepared.durationSec}s · ` : ''}
                      {formatKb(prepared.sizeBytes)}
                    </div>
                  </div>
                </div>
                <button type="button" class="btn btn--ghost btn--sm" onClick={togglePreview}>
                  {previewPlaying ? <StopIcon size={13} /> : <PlayIcon size={13} />}
                  {previewPlaying ? '停止' : '原声回放'}
                </button>
              </div>
              {prepared.durationSec > 0 && prepared.durationSec < RECOMMENDED_MIN_DURATION_SEC ? (
                <p class="warn-box" role="alert">
                  当前参考音频偏短（{prepared.durationSec}s，建议 {RECOMMENDED_MIN_DURATION_SEC}–25 秒），克隆音色相似度可能会明显下降。
                </p>
              ) : null}
              {prepared.durationSec > 15 || prepared.sizeBytes > 300 * 1024 ? (
                <p class="warn-box" role="alert">
                  参考音频较大（{prepared.durationSec}s · {formatKb(prepared.sizeBytes)}）：克隆每次请求都会重传整段音频，越大越容易触发 429 限流；建议截取最清晰的 10–12 秒或改用 MP3 样本。
                </p>
              ) : null}
            </>
          ) : null}

          {!prepared && editing ? (
            <div class="prepared-card">
              <div class="prepared-card__info">
                <SoundWaveIcon size={18} />
                <div>
                  <div class="prepared-card__title">沿用当前参考音频</div>
                  <div class="prepared-card__meta">
                    {editing.mimeType === 'audio/mpeg' ? 'MP3' : 'WAV'}
                    {editing.durationSec > 0 ? ` · ${editing.durationSec}s` : ''} ·{' '}
                    {formatKb(editing.sizeBytes)}
                  </div>
                </div>
              </div>
              <span class="chip">重新上传可替换</span>
            </div>
          ) : null}

          <div class="field-stack">
            <label class="field">
              <span class="field__label">音色名称 *</span>
              <input
                type="text"
                class="text-input"
                placeholder="例如：我的旁白 / 清冷女主 / 沉稳大叔"
                value={name}
                maxLength={24}
                onInput={(event) => setName(event.currentTarget.value)}
              />
            </label>

            <div class="field-grid">
              <label class="field">
                <span class="field__label">性别</span>
                <select
                  class="select-input"
                  value={gender}
                  onChange={(event) => setGender(event.currentTarget.value as GenderTag)}
                >
                  {GENDER_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label class="field">
                <span class="field__label">年龄段</span>
                <select
                  class="select-input"
                  value={ageGroup}
                  onChange={(event) => setAgeGroup(event.currentTarget.value as AgeTag)}
                >
                  {AGE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label class="field">
              <span class="field__label">声线标签（逗号或空格分隔）</span>
              <input
                type="text"
                class="text-input"
                placeholder="例如：温柔, 旁白, 磁性"
                value={tagsText}
                onInput={(event) => setTagsText(event.currentTarget.value)}
              />
            </label>

            <div class="field">
              <span class="field__label">默认演出场景（只控语气与节奏，不改音色本体）</span>
              <div class="pill-row">
                {CLONE_SCENE_OPTIONS.map((option) => (
                  <button
                    type="button"
                    key={option.id}
                    class={`pill${styleMode === option.id ? ' is-active' : ''}`}
                    onClick={() => setStyleMode(option.id)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <p class="sheet__hint">
                {CLONE_SCENE_OPTIONS.find((option) => option.id === styleMode)?.hint}
              </p>

              {styleMode === 'custom' ? (
                <textarea
                  class="text-input text-area"
                  rows={3}
                  placeholder={STYLE_PLACEHOLDER}
                  value={defaultStyle}
                  onInput={(event) => setDefaultStyle(event.currentTarget.value)}
                />
              ) : null}

              <p class="sheet__hint sheet__hint--accent">
                实际下发：{resolveCloneScenePrompt(styleMode, defaultStyle) || '（不发送 user 指令）'}
              </p>
            </div>

            {/* 编辑模式不显示：音色卡已有独立的「设为默认 / 取消默认」 */}
            {!editing && allowSetAsGlobalDefault ? (
              <label class="check-row">
                <input
                  type="checkbox"
                  checked={setAsDefault}
                  onChange={(event) => setSetAsDefault(event.currentTarget.checked)}
                />
                <span>保存后设为全局默认克隆音色</span>
              </label>
            ) : null}
          </div>
        </div>

        <div class="sheet__footer">
          <button type="button" class="btn btn--ghost" onClick={resetAndClose}>
            取消
          </button>
          <button
            type="button"
            class="btn btn--primary"
            disabled={saving || processing || (!prepared && !editing)}
            onClick={() => void handleSave()}
          >
            {saving ? '保存中…' : editing ? '保存修改' : '保存到音色库'}
          </button>
        </div>
      </div>
    </div>
  );
}
