/**
 * 新建克隆音色抽屉（支持本地上传与麦克风直录）
 * 规格依据：设计规格书 v1.1 §3.2 / §7.1
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import type { AgeTag, ClonedVoice, GenderTag } from '../types/models';
import { DEFAULT_GLOBAL_STYLE } from '../core/mimoTts';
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
import { MicIcon, PlayIcon, SoundWaveIcon, StopIcon, UploadIcon } from './icons';

interface VoiceCloneSheetProps {
  open: boolean;
  hasGlobalDefault: boolean;
  onClose: () => void;
}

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

export function VoiceCloneSheet({ open, hasGlobalDefault, onClose }: VoiceCloneSheetProps) {
  const [sourceTab, setSourceTab] = useState<'upload' | 'record'>('upload');
  const [preserveOriginal, setPreserveOriginal] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [prepared, setPrepared] = useState<PreparedVoiceAudio | null>(null);
  const [sourceFileName, setSourceFileName] = useState('');

  const [recording, setRecording] = useState(false);
  const [recordSec, setRecordSec] = useState(0);
  const recorderRef = useRef<MicRecordingSession | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopRecordingRef = useRef<() => Promise<void>>(async () => {});

  const [previewPlaying, setPreviewPlaying] = useState(false);
  const previewHandleRef = useRef<AudioPlaybackHandle | null>(null);

  const [name, setName] = useState('');
  const [gender, setGender] = useState<GenderTag>('female');
  const [ageGroup, setAgeGroup] = useState<AgeTag>('youth');
  const [tagsText, setTagsText] = useState('旁白, 自然');
  const [defaultStyle, setDefaultStyle] = useState(DEFAULT_GLOBAL_STYLE);
  const [setAsDefault, setSetAsDefault] = useState(!hasGlobalDefault);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSetAsDefault(!hasGlobalDefault);
  }, [open, hasGlobalDefault]);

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
    setPrepared(null);
    setSourceFileName('');
    setName('');
    setTagsText('旁白, 自然');
    setDefaultStyle(DEFAULT_GLOBAL_STYLE);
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
      const session = await startMicRecording();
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
    if (!prepared) {
      showToast('请先上传音频或录制一段人声', 'error');
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      showToast('请为这个克隆音色起一个名字', 'error');
      return;
    }
    setSaving(true);
    try {
      const tags = tagsText
        .split(/[,，、\s]+/)
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 6);

      const voice: ClonedVoice = {
        id: newVoiceId(),
        name: trimmedName,
        gender,
        ageGroup,
        tags,
        defaultStyle: defaultStyle.trim() || DEFAULT_GLOBAL_STYLE,
        mimeType: prepared.mimeType,
        base64Data: prepared.base64Data,
        durationSec: prepared.durationSec,
        sizeBytes: prepared.sizeBytes,
        createdAt: Date.now(),
      };
      await saveClonedVoice(voice, { setAsGlobalDefault: setAsDefault });
      showToast(`已保存克隆音色「${voice.name}」`, 'success');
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
        aria-label="新建克隆音色"
        onClick={(event) => event.stopPropagation()}
      >
        <span class="sheet__handle" />
        <h2 class="sheet__title">新建克隆音色</h2>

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
                <span>≤2MB 的标准 MP3 / WAV 直接保留原文件（不二次重采样）</span>
              </label>
            </div>
          ) : (
            <div class="record-box">
              <div class="record-box__timer">
                {formatTimer(recordSec)} / {formatTimer(MAX_CLONE_DURATION_SEC)}
              </div>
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
                      参考音频已就绪 · {prepared.mimeType === 'audio/mpeg' ? 'MP3' : 'WAV 24kHz'}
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
            </>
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

            <label class="field">
              <span class="field__label">默认风格指令（透传给 MiMo user 角色，避免平淡念稿）</span>
              <input
                type="text"
                class="text-input"
                placeholder={DEFAULT_GLOBAL_STYLE}
                value={defaultStyle}
                onInput={(event) => setDefaultStyle(event.currentTarget.value)}
              />
            </label>

            <label class="check-row">
              <input
                type="checkbox"
                checked={setAsDefault}
                onChange={(event) => setSetAsDefault(event.currentTarget.checked)}
              />
              <span>保存后设为全局默认克隆音色</span>
            </label>
          </div>
        </div>

        <div class="sheet__footer">
          <button type="button" class="btn btn--ghost" onClick={resetAndClose}>
            取消
          </button>
          <button
            type="button"
            class="btn btn--primary"
            disabled={saving || processing || !prepared}
            onClick={() => void handleSave()}
          >
            {saving ? '保存中…' : '保存到音色库'}
          </button>
        </div>
      </div>
    </div>
  );
}
