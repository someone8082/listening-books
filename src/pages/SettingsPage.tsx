/** 设置路由按功能挂载，切换页面时释放试听与表单状态。 */
import { settingsTitle, type SettingsItemId } from './settings/settingsGroups';
import { ServiceSettings } from './settings/ServiceSettings';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useCurrentSettingsRoute } from '../state/settingsRouter';
import { SettingsSubPage } from './settings/SettingsSubPage';
import { SettingsHomePage } from './settings/SettingsHomePage';
import { AppearanceSettingsPage } from './settings/AppearanceSettingsPage';
import { PlaybackSettingsPage } from './settings/PlaybackSettingsPage';
import { VoiceLibraryPage } from './settings/VoiceLibraryPage';
import type { CloneSceneMode, ClonedVoice } from '../types/models';
import { StorageSettings } from './settings/StorageSettings';
import { testCustomTtsConnection } from '../core/customTts';
import { formatAppBuildLabel } from '../core/buildInfo';
import { formatDiagnosticsAsync, getDiagnostics, logDiag } from '../core/diagnostics';
import { shareTextFile } from '../core/nativeExport';
import { testLlmConnection } from '../core/aiService';
import {
  CLONE_SCENE_OPTIONS,
  MIMO_PRESET_VOICES,
  MimoRateLimitError,
  mimoTtsClient,
  type MimoRequestDiagnostics,
} from '../core/mimoTts';
import { synthesizeThroughGateway } from '../core/synthesisGateway';
import {
  createAudioBlob,
  createBlobFromBase64,
  playAudioBlob,
  type AudioPlaybackHandle,
} from '../core/voiceRecorder';
import {
  removeClonedVoice,
  showToast,
  useAppStore,
} from '../state/store';
import { ConfirmDialog } from '../components/Overlay';
import { VoiceCloneSheet } from '../components/VoiceCloneSheet';
import {
  SparklesIcon,
  StopIcon,
} from '../components/icons';

const VOICE_KIND_LABEL: Record<MimoRequestDiagnostics['voiceKind'], string> = {
  clone: '克隆音色',
  preset: '预置音色',
  design: '文字捏声',
};

/** 试听场景选择：'voice' 表示沿用音色自身保存的场景，不强制覆盖 */
type SceneChoice = 'voice' | CloneSceneMode;

const SCENE_CHOICES: ReadonlyArray<{ id: SceneChoice; label: string; hint: string }> = [
  { id: 'voice', label: '按音色默认', hint: '使用该音色保存的演出场景' },
  ...CLONE_SCENE_OPTIONS,
];

function formatKb(bytes: number): string {
  if (bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function SettingsPage() {
  const route = useCurrentSettingsRoute();
  if (!route) return <SettingsHomePage />;
  if (route.id === 'appearance') return <AppearanceSettingsPage />;
  if (route.id === 'playback') return <PlaybackSettingsPage />;
  return <SettingsDetail key={route.id} page={route.id} />;
}

function SettingsDetail({ page }: { page: SettingsItemId }) {
  const settings = useAppStore((state) => state.settings);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [testSentence, setTestSentence] = useState('风轻轻吹过长街，灯影里传来熟悉的声音。');
  const [designSamplePrompt, setDesignSamplePrompt] = useState(
    '一位二十多岁的年轻女性，声音清冷略带慵懒，语速舒缓克制，情感内敛。',
  );

  const [pendingDelete, setPendingDelete] = useState<ClonedVoice | null>(null);
  const [llmTesting, setLlmTesting] = useState(false);
  const [llmTestMsg, setLlmTestMsg] = useState('');
  const [customTtsTesting, setCustomTtsTesting] = useState(false);
  const [customTtsTestMsg, setCustomTtsTestMsg] = useState('');
  const [cooldownSec, setCooldownSec] = useState<number>(() =>
    mimoTtsClient.getCooldownRemainingSec(),
  );

  // 试听场景：默认跟随音色自身设置，避免「刚编辑成旁白，试听还是纯原声」的错觉
  const [cloneScene, setCloneScene] = useState<SceneChoice>('voice');
  // 编辑中的音色；null 表示新建
  const [editingVoice, setEditingVoice] = useState<ClonedVoice | null>(null);
  const runTestCustomTts = async (): Promise<void> => {
    if (customTtsTesting) return;
    setCustomTtsTesting(true);
    setCustomTtsTestMsg('');
    try {
      const res = await testCustomTtsConnection(settings.customTts);
      setCustomTtsTestMsg(res.message);
      showToast(res.message, res.ok ? 'success' : 'error');
      if (res.ok && res.result) {
        playBlobWithKey('custom_tts_test', res.result.blob);
      }
    } finally {
      setCustomTtsTesting(false);
    }
  };

  /**
   * 上一次试听实际发出的请求参数，便于定位是参考音频问题还是提示词问题
   */
  const [lastDiagnostics, setLastDiagnostics] = useState<MimoRequestDiagnostics | null>(null);

  // 当前正在播放或合成试听的标识（如 `raw:id` / `clone:id` / `preset` / `design`）
  const [activePreviewKey, setActivePreviewKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const audioHandleRef = useRef<AudioPlaybackHandle | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (cooldownSec <= 0) return;
    const timer = setInterval(() => {
      setCooldownSec(mimoTtsClient.getCooldownRemainingSec());
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownSec > 0]);

  /** 导出诊断日志（已脱敏）：原生端拉起分享面板，Web 端直接下载 */
  const exportDiagnostics = async (): Promise<void> => {
    const text = await formatDiagnosticsAsync();
    const now = new Date();
    const pad = (n: number): string => String(n).padStart(2, '0');
    const stampText =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
      `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const fileName = `qinggu-tts-diagnostics-${stampText}.log`;
    try {
      if (await shareTextFile(fileName, text)) {
        showToast('已打开系统分享面板', 'success');
        return;
      }
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      showToast('诊断日志已导出（已脱敏）', 'success');
    } catch (error) {
      logDiag('warn', 'diagnostics.export.failed', {
        message: error instanceof Error ? error.message : String(error),
      });
      showToast('导出诊断日志失败', 'error');
    }
  };

  const stopAudioPreview = (): void => {
    abortRef.current?.abort();
    abortRef.current = null;
    audioHandleRef.current?.stop();
    audioHandleRef.current = null;
    setActivePreviewKey(null);
    setBusyKey(null);
  };

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      audioHandleRef.current?.stop();
    };
  }, []);

  const playBlobWithKey = (key: string, blob: Blob): void => {
    stopAudioPreview();
    const handle = playAudioBlob(blob);
    audioHandleRef.current = handle;
    setActivePreviewKey(key);
    void handle.finished
      .catch((error: unknown) => {
        showToast(error instanceof Error ? error.message : '音频播放失败', 'error');
      })
      .finally(() => {
        if (audioHandleRef.current === handle) {
          audioHandleRef.current = null;
          setActivePreviewKey(null);
        }
      });
  };

  const handleRawPreview = (voice: ClonedVoice): void => {
    const key = `raw:${voice.id}`;
    if (activePreviewKey === key) {
      stopAudioPreview();
      return;
    }
    const blob = createBlobFromBase64(voice.base64Data, voice.mimeType);
    playBlobWithKey(key, blob);
  };

  const runMimoTest = async (
    key: string,
    mode: 'mimo_clone' | 'mimo_design' | 'mimo_preset',
    voice?: ClonedVoice,
    presetVoiceOverride?: string,
  ): Promise<void> => {
    if (activePreviewKey === key || busyKey === key) {
      stopAudioPreview();
      return;
    }
    if (!settings.mimo.apiKey.trim()) {
      showToast('请先在「设置 → 小米 MiMo 语音合成」填写密钥', 'error');
      return;
    }

    const model = mode === 'mimo_clone' ? settings.mimo.cloneModel
      : mode === 'mimo_design' ? settings.mimo.designModel : settings.mimo.presetModel;
    if (!window.confirm(`向 ${settings.mimo.baseUrl} 请求 ${model} 试听？${voice ? '会发送参考音频。' : ''}可能消耗服务额度。`)) return;
    stopAudioPreview();
    const aborter = new AbortController();
    abortRef.current = aborter;
    setBusyKey(key);

    try {
      const presetTarget = presetVoiceOverride ?? settings.mimo.defaultPresetVoice;
      const presetSample =
        mode === 'mimo_preset' &&
        MIMO_PRESET_VOICES.find((v) => v.id === presetTarget)?.lang === 'en' &&
        testSentence.trim() === '风轻轻吹过长街，灯影里传来熟悉的声音。'
          ? 'The night breeze drifts through the quiet street as the lanterns glow warmly.'
          : testSentence.trim() || '你好，这是一段小米 MiMo 语音合成试听。';
      const result = await synthesizeThroughGateway(
        {
          engine: mode,
          clonedVoice: voice,
          sceneMode:
            (mode === 'mimo_clone' || mode === 'mimo_preset') && cloneScene !== 'voice'
              ? cloneScene
              : undefined,
          designPrompt: mode === 'mimo_design' ? designSamplePrompt : undefined,
          presetVoice: mode === 'mimo_preset' ? presetTarget : undefined,
        },
        presetSample,
        {
          priority: 'preview',
          signal: aborter.signal,
          settings,
        },
      );
      if (abortRef.current !== aborter) return;
      setBusyKey(null);
      setLastDiagnostics(result.diagnostics ?? null);
      showToast(`合成成功（${result.model ?? 'MiMo'} · ${formatKb(result.bytes.byteLength)}）`, 'success');
      playBlobWithKey(key, createAudioBlob(result.bytes, result.mimeType));
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      setBusyKey(null);
      if (error instanceof MimoRateLimitError) {
        setCooldownSec(mimoTtsClient.getCooldownRemainingSec() || error.retryAfterSec || 90);
      }
      showToast(error instanceof Error ? error.message : 'MiMo 试听失败', 'error');
    } finally {
      if (abortRef.current === aborter) abortRef.current = null;
    }
  };

  const runTestLlm = async (): Promise<void> => {
    setLlmTesting(true);
    setLlmTestMsg('');
    try {
      const result = await testLlmConnection(settings.llm);
      setLlmTestMsg(result.message);
      showToast(result.message, result.ok ? 'success' : 'error');
    } finally {
      setLlmTesting(false);
    }
  };

  const confirmDeleteVoice = async (): Promise<void> => {
    const target = pendingDelete;
    setPendingDelete(null);
    if (!target) return;
    if (activePreviewKey === `raw:${target.id}` || activePreviewKey === `clone:${target.id}`) {
      stopAudioPreview();
    }
    await removeClonedVoice(target.id);
  };

  const openEditor = (target: ClonedVoice | null): void => {
    stopAudioPreview();
    setEditingVoice(target);
    setSheetOpen(true);
  };


  const serviceTest = (id: 'llm' | 'customTts') => {
    const config = settings[id];
    if (!config.baseUrl.trim() || !config.model.trim()) {
      showToast('请先填写服务地址和模型名', 'error');
      return;
    }
    if (!window.confirm(`向 ${config.baseUrl} 测试 ${config.model}？可能消耗服务额度。`)) return;
    if (id === 'llm') void runTestLlm();
    else void runTestCustomTts();
  };
  return (
    <SettingsSubPage title={settingsTitle(page)}>
      {page === 'voices' && (
        <VoiceLibraryPage
          onCreate={() => openEditor(null)}
          onEdit={openEditor}
          onRemove={setPendingDelete}
          onRaw={handleRawPreview}
          onPreview={(voice, preset) => voice
            ? void runMimoTest('clone:' + voice.id, 'mimo_clone', voice)
            : void runMimoTest('preset:' + preset, 'mimo_preset', undefined, preset)}
          active={activePreviewKey}
          busy={busyKey}
        >
          <details class="advanced-box">
            <summary>试听设置与声音设计</summary>
          <div class="scene-bar">
            <div class="scene-bar__head">
              <span class="scene-bar__label">试听场景</span>
              {cloneScene !== 'voice' ? (
                <span class="chip chip--accent">临时覆盖 · 不改音色设置</span>
              ) : (
                <span class="scene-bar__hint">跟随音色</span>
              )}
            </div>
            <div class="pill-row">
              {SCENE_CHOICES.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  class={`pill${cloneScene === option.id ? ' is-active' : ''}`}
                  title={option.hint}
                  onClick={() => setCloneScene(option.id)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <p class="scene-bar__note">
              {cloneScene === 'voice'
                ? '跟随音色自身保存的场景；点其它档位可临时覆盖做 A/B 对比，不会改动音色设置。'
                : '本次试听会临时覆盖音色场景；纯原声不发 user 指令，先确认参考音频本身的相似度。'}
            </p>
          </div>

          {lastDiagnostics ? (
            <details class="advanced-box">
              <summary>上次试听实际请求（{lastDiagnostics.model}）</summary>
              <dl class="diag-list">
                <div>
                  <dt>音频格式</dt>
                  <dd>{lastDiagnostics.format.toUpperCase()}</dd>
                </div>
                <div>
                  <dt>音色类型</dt>
                  <dd>{VOICE_KIND_LABEL[lastDiagnostics.voiceKind]}</dd>
                </div>
                {lastDiagnostics.sceneMode ? (
                  <div>
                    <dt>演出场景</dt>
                    <dd>
                      {CLONE_SCENE_OPTIONS.find((option) => option.id === lastDiagnostics.sceneMode)
                        ?.label ?? lastDiagnostics.sceneMode}
                    </dd>
                  </div>
                ) : null}
                <div>
                  <dt>user 指令</dt>
                  <dd>{lastDiagnostics.userContent ?? '（未发送 · 纯原声）'}</dd>
                </div>
              </dl>
            </details>
          ) : null}

          {cooldownSec > 0 ? (
            <div class="cooldown-banner" role="status">
              <span>
                MiMo 限流冷却中（剩余 <strong>{cooldownSec}s</strong>），期间可先使用系统离线音色朗读。
              </span>
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                onClick={() => {
                  mimoTtsClient.resetCooldown();
                  setCooldownSec(0);
                }}
              >
                清除冷却
              </button>
            </div>
          ) : null}

          <label class="field">
            <span class="field__label">试听文本</span>
            <input
              type="text"
              class="text-input"
              value={testSentence}
              onInput={(event) => setTestSentence(event.currentTarget.value)}
            />
          </label>

            <div class="test-panel">
              <label class="field">
                <span class="field__label">
                  文字捏声试听提示词（1–4 句白描声音本身，不写剧情与抽象词）
                </span>
                <textarea
                  class="text-input text-area"
                  rows={2}
                  value={designSamplePrompt}
                  onInput={(event) => setDesignSamplePrompt(event.currentTarget.value)}
                />
              </label>

              <div class="test-panel__actions">
                <button
                  type="button"
                  class="btn btn--primary"
                  onClick={() => void runMimoTest('design', 'mimo_design')}
                >
                  {activePreviewKey === 'design' ? (
                    <StopIcon size={14} />
                  ) : (
                    <SparklesIcon size={15} />
                  )}
                  {busyKey === 'design'
                    ? '捏声中…'
                    : activePreviewKey === 'design'
                      ? '停止捏声试听'
                      : '测试文字捏声'}
                </button>
              </div>
            </div>

          </details>
        </VoiceLibraryPage>
      )}
      {page === 'mimo' && <ServiceSettings service="mimo">
        <p class="field__hint">请在音色库中选择预置音色或克隆音色试听。</p>
      </ServiceSettings>}
      {page === 'customTts' && <ServiceSettings service="customTts">
        <div class="input-with-btn">
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            disabled={customTtsTesting}
            onClick={() => serviceTest('customTts')}
          >
            {customTtsTesting ? '测试中…' : '测试连接并试听'}
          </button>
          {customTtsTestMsg ? <span class="field__hint">{customTtsTestMsg}</span> : null}
        </div>
      </ServiceSettings>}
      {page === 'llm' && <ServiceSettings service="llm">
        <div class="input-with-btn">
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            disabled={llmTesting}
            onClick={() => serviceTest('llm')}
          >
            {llmTesting ? '测试中…' : '测试连接'}
          </button>
          {llmTestMsg ? <span class="field__hint">{llmTestMsg}</span> : null}
        </div>
      </ServiceSettings>}
      {page === 'storage' && <StorageSettings />}
      {page === 'about' && (
        <section class="settings-card">
          <div class="settings-card__head">
            <div>
              <h2 class="settings-card__title">诊断与日志</h2>
              <p class="settings-card__sub">
                仅保存在本机内存，导出时自动掩码 API Key / Authorization 与内联音频
              </p>
            </div>
          </div>
          <div class="input-with-btn">
            <span class="field__hint">
              版本 {formatAppBuildLabel()} · 当前缓存 {getDiagnostics().length} 条运行记录
            </span>
            <button type="button" class="btn btn--ghost btn--sm" onClick={() => void exportDiagnostics()}>
              导出诊断日志
            </button>
          </div>
        </section>
      )}

      <VoiceCloneSheet
        open={sheetOpen}
        hasGlobalDefault={Boolean(settings.globalDefaultClonedVoiceId)}
        voice={editingVoice}
        onClose={() => {
          setSheetOpen(false);
          setEditingVoice(null);
        }}
      />

      {pendingDelete ? (
        <ConfirmDialog
          title={`删除音色「${pendingDelete.name}」？`}
          confirmText="删除"
          danger
          onConfirm={() => void confirmDeleteVoice()}
          onCancel={() => setPendingDelete(null)}
        >
          将从本机移除这段参考音频。删除后无法撤销。
        </ConfirmDialog>
      ) : null}

    </SettingsSubPage>
  );
}
