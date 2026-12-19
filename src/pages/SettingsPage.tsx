/**
 * 设置页（阶段 2B-1）：
 * 1. 我的克隆音色库（上传/录音、筛选、原声回放、MiMo 克隆真实试听、设为全局默认）
 * 2. 小米 MiMo 三模型配置（api-key 默认鉴权、Base URL 归一化、preset/voicedesign 连通测试）
 * 3. 外观与播放偏好（深/浅主题、字体、屏幕常亮、悬浮球、单音色通读）
 * 4. 本地存储统计与清空音频缓存
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import { pushSettingsRoute, useCurrentSettingsRoute } from '../state/settingsRouter';
import { SettingsSubPage } from './settings/SettingsSubPage';
import { SettingsHomePage } from './settings/SettingsHomePage';
import { AppearanceSettingsPage } from './settings/AppearanceSettingsPage';
import { PlaybackSettingsPage } from './settings/PlaybackSettingsPage';
import { ParsingSettingsPage } from './settings/ParsingSettingsPage';
import { ModelProviderOverview } from './settings/ModelProviderOverview';
import { UsageSettingsPage } from './settings/UsageSettingsPage';
import { VoiceLibraryPage } from './settings/VoiceLibraryPage';
import { ExternalAnnotationPage } from './settings/ExternalAnnotationPage';
import type { CloneSceneMode, ClonedVoice } from '../types/models';
import { getAudioCacheTotalBytes, getStoreStats, type StoreStat } from '../storage/db';
import { getNativeAudioCacheStats } from '../core/nativeIdleCache';
import { customSpeechEndpoint, testCustomTtsConnection } from '../core/customTts';
import { formatAppBuildLabel } from '../core/buildInfo';
import { formatDiagnosticsAsync, getDiagnostics, logDiag } from '../core/diagnostics';
import { shareTextFile } from '../core/nativeExport';
import { joinEndpoint } from '../core/httpClient';
import { testLlmConnection } from '../core/aiService';
import { LLM_PROVIDER_PRESETS, findProviderPreset } from '../core/llmProviders';
import {
  CLONE_SCENE_OPTIONS,
  MIMO_BASE_URL_PRESETS,
  MIMO_PRESET_VOICES,
  MimoRateLimitError,
  formatMimoPresetLabel,
  mimoTtsClient,
  parseApiKeys,
  type MimoRequestDiagnostics,
} from '../core/mimoTts';
import {
  createBlobFromBase64,
  playAudioBlob,
  type AudioPlaybackHandle,
} from '../core/voiceRecorder';
import {
  clearAllAudioCache,
  clearPendingSettingsRetry,
  initApp,
  pendingSettingsRetryStore,
  removeClonedVoice,
  setGlobalDefaultClonedVoice,
  setGlobalDefaultPresetVoice,
  setPendingSettingsRetry,
  showToast,
  updateAppSettings,
  useAppStore,
} from '../state/store';
import {
  BackupSettingsRestoreError,
  MIN_PASSPHRASE_LENGTH,
  createLocalBackup,
  inspectBackupFile,
  restoreLocalBackup,
  retryRestoreSettings,
} from '../core/backup';
import {
  acknowledgeCurrentStateAndUnfreeze,
  backupStatusStore,
  refreshBackupStatus,
  restoreFromBackupGeneration,
  runEncryptedBackupNow,
  verifyBackupGeneration,
  type BackupStatusView,
} from '../state/backupManager';
import type { BackupGenerationMeta } from '../core/nativeBackup';
import { ConfirmDialog } from '../components/Overlay';
import { VoiceCloneSheet } from '../components/VoiceCloneSheet';
import {
  EditIcon,
  PlayIcon,
  PlusIcon,
  SoundWaveIcon,
  SparklesIcon,
  StarIcon,
  StopIcon,
  TrashIcon,
} from '../components/icons';

const GENDER_LABEL: Record<ClonedVoice['gender'], string> = {
  male: '男',
  female: '女',
  child: '童声',
  neutral: '中性',
};

const AGE_LABEL: Record<ClonedVoice['ageGroup'], string> = {
  child: '童年',
  teen: '少年',
  youth: '青年',
  middle: '中年',
  elder: '老年',
};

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

const FONT_SCALE_OPTIONS: ReadonlyArray<{
  value: 'compact' | 'standard' | 'comfortable' | 'large';
  label: string;
}> = [
  { value: 'compact', label: '紧凑' },
  { value: 'standard', label: '标准' },
  { value: 'comfortable', label: '舒适' },
  { value: 'large', label: '大字' },
];

const STORE_LABELS: Record<StoreStat['name'], string> = {
  books: '书籍',
  chapters: '章节',
  characters: '角色',
  clonedVoices: '克隆音色',
  audioCache: '音频缓存',
  aiHistory: 'AI 记录',
};

function formatKb(bytes: number): string {
  if (bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatBackupTime(ms: number | null): string {
  if (!ms) return '尚未备份';
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}

const BACKUP_REASON_LABEL: Record<string, string> = {
  manual: '手动备份',
  import_book: '导入小说',
  voice_changed: '音色变更',
  character_binding: '角色配音变更',
  ai_annotation: 'AI 解析',
  ai_annotation_batch: 'AI 批量解析',
  ai_background_batch: '后台 AI 解析',
  ai_background_finish: '后台 AI 完成',
  reading_progress: '阅读进度',
  delete_book: '删除书籍',
  delete_voice: '删除音色',
  clear_library: '清空书库',
  auto: '自动保护',
};

export function SettingsPage() {
  const settings = useAppStore((state) => state.settings);
  const clonedVoices = useAppStore((state) => state.clonedVoices);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [presetFilter, setPresetFilter] = useState<'all' | 'zh' | 'en'>('all');
  const [testSentence, setTestSentence] = useState('风轻轻吹过长街，灯影里传来熟悉的声音。');
  const [designSamplePrompt, setDesignSamplePrompt] = useState(
    '一位二十多岁的年轻女性，声音清冷略带慵懒，语速舒缓克制，情感内敛。',
  );

  const [pendingDelete, setPendingDelete] = useState<ClonedVoice | null>(null);
  const [stats, setStats] = useState<StoreStat[]>([]);
  const [audioCacheBytes, setAudioCacheBytes] = useState(0);
  const [llmTesting, setLlmTesting] = useState(false);
  const [llmTestMsg, setLlmTestMsg] = useState('');
  const [customTtsTesting, setCustomTtsTesting] = useState(false);
  const [customTtsTestMsg, setCustomTtsTestMsg] = useState('');
  const [backupIncludeKeys, setBackupIncludeKeys] = useState(false);
  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [backupBusy, setBackupBusy] = useState(false);
  const [pendingRestoreRaw, setPendingRestoreRaw] = useState<string | null>(null);
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [pendingSettingsRetry, setPendingSettingsRetryView] = useState(
    pendingSettingsRetryStore.get,
  );
  const [backupStatus, setBackupStatus] = useState<BackupStatusView>(backupStatusStore.get);
  const [pendingNativeRestoreGen, setPendingNativeRestoreGen] = useState<BackupGenerationMeta | null>(null);
  const [pendingUnfreezeConfirm, setPendingUnfreezeConfirm] = useState(false);
  const [cooldownSec, setCooldownSec] = useState<number>(() =>
    mimoTtsClient.getCooldownRemainingSec(),
  );

  useEffect(() => {
    const sync = (): void => setPendingSettingsRetryView(pendingSettingsRetryStore.get());
    const unsub = pendingSettingsRetryStore.subscribe(sync);
    sync();
    return unsub;
  }, []);

  useEffect(() => {
    const sync = (): void => setBackupStatus(backupStatusStore.get());
    const unsub = backupStatusStore.subscribe(sync);
    void refreshBackupStatus();
    return unsub;
  }, []);

  // 试听场景：默认跟随音色自身设置，避免「刚编辑成旁白，试听还是纯原声」的错觉
  const [cloneScene, setCloneScene] = useState<SceneChoice>('voice');
  // 编辑中的音色；null 表示新建
  const [editingVoice, setEditingVoice] = useState<ClonedVoice | null>(null);
  // 上一次实际生效的 Key（用于 onBlur 判断是否真的换过 Key 才清冷却）
  const lastAppliedKeyRef = useRef(settings.mimo.apiKey.trim());

  /**
   * LLM Base URL 用草稿承接输入，失焦/回车才提交。
   * 直接逐字写设置会导致「先清空再输入同源地址」的中间态被当成换端点而清空 Key。
   */
  const [llmBaseDraft, setLlmBaseDraft] = useState(settings.llm.baseUrl);
  useEffect(() => {
    setLlmBaseDraft(settings.llm.baseUrl);
  }, [settings.llm.baseUrl]);

  const commitLlmBaseUrl = (value: string): void => {
    const next = value.trim();
    if (next === settings.llm.baseUrl) return;
    updateAppSettings({ llm: { baseUrl: next } });
  };

  const [customTtsBaseDraft, setCustomTtsBaseDraft] = useState(settings.customTts.baseUrl);
  useEffect(() => {
    setCustomTtsBaseDraft(settings.customTts.baseUrl);
  }, [settings.customTts.baseUrl]);

  const commitCustomTtsBaseUrl = (value: string): void => {
    const next = value.trim();
    if (next === settings.customTts.baseUrl) return;
    updateAppSettings({ customTts: { baseUrl: next } });
  };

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

  const loadStats = async (): Promise<void> => {
    try {
      const [dbStats, idbAudioBytes, nativeAudio] = await Promise.all([
        getStoreStats(),
        getAudioCacheTotalBytes().catch(() => 0),
        getNativeAudioCacheStats(),
      ]);
      setAudioCacheBytes(idbAudioBytes + nativeAudio.sizeBytes);
      setStats(
        dbStats.map((item) =>
          item.name === 'audioCache'
            ? { ...item, count: item.count + nativeAudio.count }
            : item,
        ),
      );
    } catch {
      // 忽略统计失败
    }
  };

  useEffect(() => {
    void loadStats();
  }, [clonedVoices.length]);

  const exportBackup = async (): Promise<void> => {
    if (backupBusy) return;
    if (backupIncludeKeys && backupPassphrase.trim().length < MIN_PASSPHRASE_LENGTH) {
      showToast(`包含 API Key 时，请设置至少 ${MIN_PASSPHRASE_LENGTH} 位加密口令`, 'error');
      return;
    }
    setBackupBusy(true);
    try {
      const json = await createLocalBackup({
        includeApiKeys: backupIncludeKeys,
        passphrase: backupPassphrase.trim() || undefined,
      });
      const now = new Date();
      const pad = (n: number): string => String(n).padStart(2, '0');
      const stampText =
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
        `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const fileName = `qinggu-tts-backup-${stampText}${backupIncludeKeys ? '.enc' : ''}.json`;
      if (await shareTextFile(fileName, json)) {
        showToast('已打开系统分享面板保存备份', 'success');
      } else {
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = fileName;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        showToast('备份已导出到本地', 'success');
      }
      setBackupPassphrase('');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '导出备份失败', 'error');
    } finally {
      setBackupBusy(false);
    }
  };

  const applyRestore = async (rawText: string, passphrase: string): Promise<void> => {
    setBackupBusy(true);
    try {
      const summary = await restoreLocalBackup(rawText, passphrase);
      await initApp();
      await loadStats();
      setPendingRestoreRaw(null);
      setRestorePassphrase('');
      clearPendingSettingsRetry();
      const crossTip =
        summary.clearedCrossOriginKeys.length > 0
          ? `；检测到端点变化（${summary.clearedCrossOriginKeys.join('/')}），对应 API Key 已清空请重填`
          : '';
      showToast(
        `已恢复 ${summary.books} 本书、${summary.clonedVoices} 个音色` +
          (summary.restoredApiKeys ? '（含加密 API Key）' : '（同源 Key 已保留）') +
          crossTip,
        'success',
      );
    } catch (error) {
      if (error instanceof BackupSettingsRestoreError) {
        await initApp();
        await loadStats();
        setPendingRestoreRaw(null);
        setRestorePassphrase('');
        setPendingSettingsRetry({ settings: error.nextSettings, summary: error.summary });
        showToast(error.message, 'error');
      } else {
        showToast(error instanceof Error ? error.message : '恢复备份失败', 'error');
      }
    } finally {
      setBackupBusy(false);
    }
  };

  const handleRetryRestoreSettings = async (): Promise<void> => {
    if (!pendingSettingsRetry) return;
    try {
      retryRestoreSettings(pendingSettingsRetry.settings);
      await initApp();
      clearPendingSettingsRetry();
      showToast('设置已单独恢复成功', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '重试恢复设置失败', 'error');
    }
  };

  const handleManualNativeBackup = async (): Promise<void> => {
    try {
      // P1-1：普通手动备份绝不绕过异常保护冻结，防止误将受损/缺失书库覆写历史备份
      const res = await runEncryptedBackupNow('manual', { fullRefresh: true });
      if (res.committed && res.generation) {
        showToast(
          `已加密备份 v${res.generation.generation}（${res.generation.summary.bookCount} 书 · ${res.generation.summary.clonedVoiceCount} 音色）`,
          'success',
        );
      } else if (
        res.skippedReason === 'auto_backup_frozen' ||
        res.skippedReason === 'unexpected_missing_protected' ||
        res.skippedReason === 'db_integrity_abnormal' ||
        res.skippedReason === 'abnormal_empty_protected'
      ) {
        showToast('本地数据保护已冻结，未覆盖历史备份；请先恢复历史版本或单独确认解除冻结', 'error');
      } else {
        showToast('当前无可写入或备份暂不可用', 'info');
      }
      await loadStats();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '立即备份失败', 'error');
    }
  };

  const confirmAcknowledgeUnfreeze = async (): Promise<void> => {
    setPendingUnfreezeConfirm(false);
    try {
      const res = await acknowledgeCurrentStateAndUnfreeze();
      if (res.committed && res.generation) {
        showToast(
          `已确认当前书库为新基线并生成加密备份 v${res.generation.generation}`,
          'success',
        );
      }
      await loadStats();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '解除冻结失败', 'error');
    }
  };

  const handleVerifyNativeBackup = async (): Promise<void> => {
    try {
      const report = await verifyBackupGeneration();
      if (report.valid) {
        showToast(
          `备份 v${report.generation} 校验通过（已验证 ${report.verifiedChunks ?? 0} 个加密分片）`,
          'success',
        );
      } else {
        showToast(report.error || `备份 v${report.generation} 校验未通过`, 'error');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '验证备份失败', 'error');
    }
  };

  const confirmRestoreNativeGeneration = async (): Promise<void> => {
    const target = pendingNativeRestoreGen;
    setPendingNativeRestoreGen(null);
    if (!target) return;
    try {
      const result = await restoreFromBackupGeneration(target.generation);
      await loadStats();
      showToast(
        `已恢复至版本 v${result.generation}（${result.summary.bookCount} 本书、${result.summary.clonedVoiceCount} 个音色）`,
        'success',
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : '恢复历史版本失败', 'error');
    }
  };

  const handleRestoreFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    try {
      const rawText = await file.text();
      const meta = inspectBackupFile(rawText);
      if (meta.encrypted) {
        setPendingRestoreRaw(rawText);
        setRestorePassphrase('');
        return;
      }
      await applyRestore(rawText, '');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '读取备份文件失败', 'error');
    }
  };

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
      showToast('请先在下方填写小米 MiMo API Key', 'error');
      return;
    }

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
      const result = await mimoTtsClient.synthesize(
        {
          mode,
          text: presetSample,
          clonedVoice: voice,
          sceneMode:
            (mode === 'mimo_clone' || mode === 'mimo_preset') && cloneScene !== 'voice'
              ? cloneScene
              : undefined,
          designPrompt: mode === 'mimo_design' ? designSamplePrompt : undefined,
          presetVoice: mode === 'mimo_preset' ? presetTarget : undefined,
          priority: 'preview',
          signal: aborter.signal,
        },
        settings.mimo,
      );
      if (abortRef.current !== aborter) return;
      setBusyKey(null);
      setLastDiagnostics(result.diagnostics ?? null);
      showToast(`合成成功（${result.model} · ${formatKb(result.bytes.byteLength)}）`, 'success');
      playBlobWithKey(key, result.blob);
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

  const normalizedPreviewUrl = settings.mimo.baseUrl.trim()
    ? joinEndpoint(settings.mimo.baseUrl, '/chat/completions')
    : '未填写';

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

  const query = filterText.trim().toLowerCase();
  const filteredVoices = query
    ? clonedVoices.filter((voice) => {
        const hay = `${voice.name} ${voice.tags.join(' ')} ${GENDER_LABEL[voice.gender]} ${AGE_LABEL[voice.ageGroup]}`.toLowerCase();
        return hay.includes(query);
      })
    : clonedVoices;

  const confirmDeleteVoice = async (): Promise<void> => {
    const target = pendingDelete;
    setPendingDelete(null);
    if (!target) return;
    if (activePreviewKey === `raw:${target.id}` || activePreviewKey === `clone:${target.id}`) {
      stopAudioPreview();
    }
    await removeClonedVoice(target.id);
    await loadStats();
  };

  const openEditor = (target: ClonedVoice | null): void => {
    stopAudioPreview();
    setEditingVoice(target);
    setSheetOpen(true);
  };

  const settingsRoute = useCurrentSettingsRoute();
  if (settingsRoute === null) return <SettingsHomePage />;
  if (settingsRoute.id === 'appearance') return <AppearanceSettingsPage />;
  if (settingsRoute.id === 'playback') return <PlaybackSettingsPage />;
  if (settingsRoute.id === 'parsing') return <ParsingSettingsPage />;
  if (settingsRoute.id === 'usage') return <UsageSettingsPage />;
  if (settingsRoute.id === 'voice-library') return <VoiceLibraryPage />;
  if (settingsRoute.id === 'external-annotation') return <ExternalAnnotationPage />;

  const subpageTitle = settingsRoute.title ?? settingsRoute.id;
  const legacyRouteId: string = settingsRoute.id;
  return (
    <SettingsSubPage title={subpageTitle}>
      <div class="stack settings-stack">
        {legacyRouteId === 'voices' ? (
          <>
        <div class="settings-card">
          <div class="settings-card__head">
            <div>
              <h2 class="settings-card__title">音色管理库（V2.0）</h2>
              <p class="settings-card__sub">全局独立音色资产 · 分类筛选 / 搜索 / 收藏 / 引用审计 / 安全删除</p>
            </div>
          </div>
          <button type="button" class="btn btn--primary btn--block" onClick={() => pushSettingsRoute({ id: 'voice-library', title: '音色管理库' })}>
            打开音色管理库
          </button>
        </div>
        {/* 1. 我的克隆音色库 */}
        <section class="settings-card">
          <div class="settings-card__head">
            <div>
              <h2 class="settings-card__title">我的克隆音色库</h2>
              <p class="settings-card__sub">
                共 {clonedVoices.length} 个音色 · 支持多人有声书多角色绑定
              </p>
            </div>
            <button
              type="button"
              class="btn btn--primary"
              onClick={() => openEditor(null)}
            >
              <PlusIcon size={16} />
              新建音色
            </button>
          </div>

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
            <span class="field__label">MiMo 克隆 / 连通性试听句</span>
            <input
              type="text"
              class="text-input"
              value={testSentence}
              onInput={(event) => setTestSentence(event.currentTarget.value)}
            />
          </label>

          {clonedVoices.length >= 2 ? (
            <input
              type="search"
              class="text-input"
              placeholder="按名称、性别、标签筛选音色…"
              aria-label="筛选克隆音色"
              value={filterText}
              onInput={(event) => setFilterText(event.currentTarget.value)}
            />
          ) : null}

          {clonedVoices.length === 0 ? (
            <div class="voice-empty">
              <SoundWaveIcon size={28} />
              <p>还没有克隆音色。点击右上角「新建音色」，上传 MP3/WAV 或直接用麦克风录制 10–25 秒人声。</p>
            </div>
          ) : (
            <div class="voice-list">
              {filteredVoices.map((voice) => {
                const isDefault = settings.globalDefaultClonedVoiceId === voice.id;
                const sceneOption = CLONE_SCENE_OPTIONS.find(
                  (option) => option.id === (voice.styleMode ?? 'pure'),
                );
                const rawKey = `raw:${voice.id}`;
                const cloneKey = `clone:${voice.id}`;
                const rawPlaying = activePreviewKey === rawKey;
                const cloneBusy = busyKey === cloneKey;
                const clonePlaying = activePreviewKey === cloneKey;

                return (
                  <article
                    key={voice.id}
                    class={`voice-card${isDefault ? ' is-default' : ''}`}
                  >
                    <div class="voice-card__top">
                      <div class="voice-avatar" aria-hidden="true">
                        {voice.name.charAt(0)}
                      </div>
                      <div class="voice-card__body">
                        <div class="voice-card__title-row">
                          <span class="voice-card__name">{voice.name}</span>
                          {isDefault ? (
                            <span class="chip chip--accent">
                              <StarIcon size={11} filled />
                              全局默认
                            </span>
                          ) : null}
                        </div>
                        <div class="voice-card__meta">
                          <span>
                            {GENDER_LABEL[voice.gender]} · {AGE_LABEL[voice.ageGroup]}
                          </span>
                          <span class="dot-sep">
                            {voice.durationSec > 0 ? `${voice.durationSec}s · ` : ''}
                            {formatKb(voice.sizeBytes)} · {voice.mimeType === 'audio/mpeg' ? 'MP3' : 'WAV'}
                          </span>
                        </div>
                        {sceneOption || voice.tags.length > 0 ? (
                          <div class="voice-card__tags">
                            {sceneOption ? (
                              <span class="chip chip--scene" title={sceneOption.hint}>
                                默认场景 · {sceneOption.label}
                              </span>
                            ) : null}
                            {voice.tags.map((tag) => (
                              <span key={tag} class="chip chip--tag">
                                #{tag}
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        class="icon-btn"
                        aria-label={`编辑音色「${voice.name}」`}
                        onClick={() => openEditor(voice)}
                      >
                        <EditIcon size={16} />
                      </button>
                      <button
                        type="button"
                        class="icon-btn"
                        aria-label={`删除音色「${voice.name}」`}
                        onClick={() => setPendingDelete(voice)}
                      >
                        <TrashIcon size={16} />
                      </button>
                    </div>

                    <div class="voice-card__actions">
                      <button
                        type="button"
                        class="btn btn--ghost btn--sm"
                        onClick={() => handleRawPreview(voice)}
                      >
                        {rawPlaying ? <StopIcon size={13} /> : <PlayIcon size={13} />}
                        {rawPlaying ? '停原声' : '原声'}
                      </button>
                      <button
                        type="button"
                        class="btn btn--primary btn--sm"
                        onClick={() => void runMimoTest(cloneKey, 'mimo_clone', voice)}
                      >
                        {clonePlaying ? <StopIcon size={13} /> : <SparklesIcon size={14} />}
                        {cloneBusy ? '合成中…' : clonePlaying ? '停止试听' : 'MiMo 试听'}
                      </button>
                      <button
                        type="button"
                        class="btn btn--ghost btn--sm"
                        onClick={() =>
                          setGlobalDefaultClonedVoice(isDefault ? undefined : voice.id)
                        }
                      >
                        <StarIcon size={13} filled={isDefault} />
                        {isDefault ? '取消默认' : '设为默认'}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {/* 1.5 MiMo 内置预置音色库（8 个具名音色 + 1 个集群默认） */}
        <section class="settings-card">
          <div class="settings-card__head">
            <div>
              <h2 class="settings-card__title">MiMo 内置预置音色</h2>
              <p class="settings-card__sub">
                免录音直接使用（mimo-v2.5-tts）· 支持自然语言风格指令与音频标签 · 首次云端合成需填写 MiMo Key
              </p>
            </div>
          </div>

          <div class="pill-row">
            {(
              [
                { id: 'all', label: `全部 (${MIMO_PRESET_VOICES.length})` },
                { id: 'zh', label: '中文 (4)' },
                { id: 'en', label: '英文 (4)' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                class={`pill${presetFilter === tab.id ? ' is-active' : ''}`}
                onClick={() => setPresetFilter(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <p class="field__hint">
            提示：<code>mimo_default</code> 随部署集群变化（中国集群默认冰糖，其他集群默认 Mia）；若想固定旁白或角色声线，请直接选用「冰糖 / 茉莉 / 苏打 / 白桦」等具名音色。
          </p>

          <div class="voice-list">
            {MIMO_PRESET_VOICES.filter((voice) =>
              presetFilter === 'all' ? true : voice.lang === presetFilter,
            ).map((voice) => {
              const isDefault =
                !settings.globalDefaultClonedVoiceId &&
                settings.globalDefaultPresetVoice === voice.id;
              const previewKey = `preset:${voice.id}`;
              const isBusy = busyKey === previewKey;
              const isPlaying = activePreviewKey === previewKey;
              const langLabel = voice.lang === 'zh' ? '中文' : voice.lang === 'en' ? '英文' : '随集群';
              const genderLabel =
                voice.gender === 'female' ? '女' : voice.gender === 'male' ? '男' : '集群默认';

              return (
                <article
                  key={voice.id}
                  class={`voice-card${isDefault ? ' is-default' : ''}`}
                >
                  <div class="voice-card__top">
                    <div class="voice-avatar" aria-hidden="true">
                      {voice.label.charAt(0)}
                    </div>
                    <div class="voice-card__body">
                      <div class="voice-card__title-row">
                        <span class="voice-card__name">{voice.label}</span>
                        {isDefault ? (
                          <span class="chip chip--accent">
                            <StarIcon size={11} filled />
                            全局默认
                          </span>
                        ) : null}
                      </div>
                      <div class="voice-card__meta">
                        <span>
                          {langLabel} · {genderLabel} · ID: {voice.id}
                        </span>
                      </div>
                      <p class="field__hint" style={{ margin: '2px 0 0' }}>
                        {voice.desc}
                      </p>
                    </div>
                  </div>

                  <div class="voice-card__actions">
                    <button
                      type="button"
                      class="btn btn--primary btn--sm"
                      onClick={() => void runMimoTest(previewKey, 'mimo_preset', undefined, voice.id)}
                    >
                      {isPlaying ? <StopIcon size={13} /> : <PlayIcon size={13} />}
                      {isBusy ? '合成中…' : isPlaying ? '停止试听' : '试听'}
                    </button>
                    <button
                      type="button"
                      class="btn btn--ghost btn--sm"
                      onClick={() => setGlobalDefaultPresetVoice(isDefault ? undefined : voice.id)}
                    >
                      <StarIcon size={13} filled={isDefault} />
                      {isDefault ? '取消默认' : '设为全局默认'}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
          </>
        ) : null}

        {legacyRouteId === 'models' ? (
          <>
        <ModelProviderOverview />
        {/* 2. 小米 MiMo 三模型配置 */}
        <section class="settings-card">
          <div class="settings-card__head">
            <div>
              <h2 class="settings-card__title">小米 MiMo 语音合成</h2>
              <p class="settings-card__sub">
                免费支持克隆（voiceclone）/ 文字捏声（voicedesign）/ 4 个中文预置
              </p>
            </div>
          </div>

          <div class="field-stack">
            <label class="field">
              <span class="field__label">API Key（仅存本机，不上传）</span>
              <textarea
                class="text-input text-area"
                rows={2}
                placeholder="填写小米 MiMo API Key（支持每行一个，自动轮询）"
                autoComplete="off"
                spellcheck={false}
                value={settings.mimo.apiKey}
                onInput={(event) =>
                  updateAppSettings({ mimo: { apiKey: event.currentTarget.value } })
                }
                onBlur={(event) => {
                  const nextKey = event.currentTarget.value.trim();
                  if (nextKey === lastAppliedKeyRef.current) return;
                  lastAppliedKeyRef.current = nextKey;
                  mimoTtsClient.resetCooldown();
                  setCooldownSec(0);
                }}
              />
              <span class="field__hint">
                支持每行填一个 Key；同一账号下多个 Key 共享 RPM/TPM 配额，仅多账号独立 Key 轮询才可提升吞吐（当前识别{' '}
                {parseApiKeys(settings.mimo.apiKey).length} 个 Key；MiMo LLM 也支持 mimo-v2.6-pro）
              </span>
            </label>

            <div class="field">
              <span class="field__label">接口地址（Base URL，自动归一化防 404）</span>
              <div class="pill-row">
                {MIMO_BASE_URL_PRESETS.map((preset) => (
                  <button
                    key={preset.url}
                    type="button"
                    class={`pill${settings.mimo.baseUrl === preset.url ? ' is-active' : ''}`}
                    onClick={() => updateAppSettings({ mimo: { baseUrl: preset.url } })}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <input
                type="url"
                class="text-input"
                value={settings.mimo.baseUrl}
                onInput={(event) =>
                  updateAppSettings({ mimo: { baseUrl: event.currentTarget.value } })
                }
              />
              <span class="field__hint">实际请求：{normalizedPreviewUrl}</span>
            </div>

            <div class="field">
              <span class="field__label">鉴权请求头</span>
              <div class="segmented">
                <button
                  type="button"
                  class={`segmented__item${settings.mimo.authHeader === 'api-key' ? ' is-active' : ''}`}
                  onClick={() => updateAppSettings({ mimo: { authHeader: 'api-key' } })}
                >
                  api-key（推荐）
                </button>
                <button
                  type="button"
                  class={`segmented__item${settings.mimo.authHeader === 'bearer' ? ' is-active' : ''}`}
                  onClick={() => updateAppSettings({ mimo: { authHeader: 'bearer' } })}
                >
                  Authorization Bearer
                </button>
              </div>
            </div>

            <div class="field-grid">
              <label class="field">
                <span class="field__label">默认预置音色</span>
                <select
                  class="select-input"
                  value={settings.mimo.defaultPresetVoice}
                  onChange={(event) =>
                    updateAppSettings({
                      mimo: { defaultPresetVoice: event.currentTarget.value },
                    })
                  }
                >
                  {MIMO_PRESET_VOICES.map((voice) => (
                    <option key={voice.id} value={voice.id}>
                      {formatMimoPresetLabel(voice)}
                    </option>
                  ))}
                </select>
              </label>

              <label class="field">
                <span class="field__label">输出格式</span>
                <select
                  class="select-input"
                  value={settings.mimo.outputFormat}
                  onChange={(event) =>
                    updateAppSettings({
                      mimo: { outputFormat: event.currentTarget.value as 'mp3' | 'wav' },
                    })
                  }
                >
                  <option value="mp3">MP3（推荐 · 省空间）</option>
                  <option value="wav">WAV（无损）</option>
                </select>
              </label>
            </div>

            <label class="field">
              <span class="field__label">全局兜底风格指令（留空则按纯原声处理，不发 user）</span>
              <input
                type="text"
                class="text-input"
                placeholder="例如：语速偏慢，语气温和"
                value={settings.mimo.globalStyle}
                onInput={(event) =>
                  updateAppSettings({ mimo: { globalStyle: event.currentTarget.value } })
                }
              />
            </label>

            <details class="advanced-box">
              <summary>高级模型名与防限流节流参数（30 RPM / 429 冷却）</summary>
              <div class="field-stack" style={{ marginTop: '10px' }}>
                <label class="field">
                  <span class="field__label">克隆模型（voiceclone）</span>
                  <input
                    type="text"
                    class="text-input"
                    value={settings.mimo.cloneModel}
                    onInput={(event) =>
                      updateAppSettings({ mimo: { cloneModel: event.currentTarget.value } })
                    }
                  />
                </label>
                <label class="field">
                  <span class="field__label">文字捏声模型（voicedesign）</span>
                  <input
                    type="text"
                    class="text-input"
                    value={settings.mimo.designModel}
                    onInput={(event) =>
                      updateAppSettings({ mimo: { designModel: event.currentTarget.value } })
                    }
                  />
                </label>
                <label class="field">
                  <span class="field__label">预置模型（preset）</span>
                  <input
                    type="text"
                    class="text-input"
                    value={settings.mimo.presetModel}
                    onInput={(event) =>
                      updateAppSettings({ mimo: { presetModel: event.currentTarget.value } })
                    }
                  />
                </label>
                <div class="field-grid">
                  <label class="field">
                    <span class="field__label">请求最小间隔 (ms)</span>
                    <input
                      type="number"
                      class="text-input"
                      min={0}
                      max={10000}
                      step={250}
                      value={settings.mimo.minIntervalMs}
                      onChange={(event) =>
                        updateAppSettings({
                          mimo: {
                            minIntervalMs: Math.max(0, Math.round(Number(event.currentTarget.value) || 0)),
                          },
                        })
                      }
                    />
                  </label>
                  <label class="field">
                    <span class="field__label">克隆最小间隔 (ms)</span>
                    <input
                      type="number"
                      class="text-input"
                      min={0}
                      max={10000}
                      step={500}
                      value={settings.mimo.cloneMinIntervalMs}
                      onChange={(event) =>
                        updateAppSettings({
                          mimo: {
                            cloneMinIntervalMs: Math.max(
                              0,
                              Math.round(Number(event.currentTarget.value) || 0),
                            ),
                          },
                        })
                      }
                    />
                  </label>
                  <label class="field">
                    <span class="field__label">429 冷却秒数 (s)</span>
                    <input
                      type="number"
                      class="text-input"
                      min={10}
                      max={300}
                      step={10}
                      value={settings.mimo.rateLimitCooldownSec}
                      onChange={(event) =>
                        updateAppSettings({
                          mimo: {
                            rateLimitCooldownSec: Math.max(
                              10,
                              Math.round(Number(event.currentTarget.value) || 90),
                            ),
                          },
                        })
                      }
                    />
                  </label>
                </div>
              </div>
            </details>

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
                  class="btn btn--ghost"
                  onClick={() => void runMimoTest('preset', 'mimo_preset')}
                >
                  {activePreviewKey === 'preset' ? <StopIcon size={14} /> : <PlayIcon size={14} />}
                  {busyKey === 'preset'
                    ? '合成中…'
                    : activePreviewKey === 'preset'
                      ? '停止预置试听'
                      : '测试预置音色'}
                </button>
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
          </div>
        </section>

        {/* 2.5 自定义 OpenAI 兼容 TTS（M3） */}
        <section class="settings-card" data-testid="custom-tts-section">
          <div class="settings-card__head">
            <div>
              <h2 class="settings-card__title">自定义 OpenAI 兼容 TTS</h2>
              <p class="settings-card__sub">
                接入 OpenAI /audio/speech 兼容语音服务（独立凭据与独立缓存，不与 MiMo 混用）
              </p>
            </div>
          </div>
          <div class="field-stack">
            <label class="switch-row">
              <span>启用自定义 OpenAI 兼容 TTS</span>
              <input
                type="checkbox"
                checked={settings.customTts.enabled}
                onChange={(event) =>
                  updateAppSettings({ customTts: { enabled: event.currentTarget.checked } })
                }
              />
            </label>
            <div class="field-grid">
              <label class="field">
                <span class="field__label">Base URL</span>
                <input
                  type="url"
                  class="text-input"
                  placeholder="https://api.openai.com/v1"
                  value={customTtsBaseDraft}
                  onInput={(event) => setCustomTtsBaseDraft(event.currentTarget.value)}
                  onBlur={(event) => commitCustomTtsBaseUrl(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur();
                  }}
                />
                <span class="field__hint">
                  实际请求：
                  {settings.customTts.baseUrl.trim()
                    ? customSpeechEndpoint(settings.customTts.baseUrl)
                    : '未填写'}
                  （换源会自动清空下方 Key）
                </span>
              </label>
              <label class="field">
                <span class="field__label">API Key（仅存本机，不上传）</span>
                <input
                  type="password"
                  class="text-input"
                  autoComplete="off"
                  placeholder="填写自定义 TTS API Key"
                  value={settings.customTts.apiKey}
                  onInput={(event) =>
                    updateAppSettings({ customTts: { apiKey: event.currentTarget.value } })
                  }
                />
              </label>
            </div>
            <div class="field-grid">
              <label class="field">
                <span class="field__label">模型名（model）</span>
                <input
                  type="text"
                  class="text-input"
                  placeholder="tts-1"
                  value={settings.customTts.model}
                  onInput={(event) =>
                    updateAppSettings({ customTts: { model: event.currentTarget.value } })
                  }
                />
              </label>
              <label class="field">
                <span class="field__label">默认音色（voice）</span>
                <input
                  type="text"
                  class="text-input"
                  placeholder="alloy"
                  value={settings.customTts.voice}
                  onInput={(event) =>
                    updateAppSettings({ customTts: { voice: event.currentTarget.value } })
                  }
                />
              </label>
            </div>
            <div class="input-with-btn">
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                disabled={customTtsTesting}
                onClick={() => void runTestCustomTts()}
              >
                {customTtsTesting ? '测试中…' : '测试连接并试听'}
              </button>
              {customTtsTestMsg ? <span class="field__hint">{customTtsTestMsg}</span> : null}
            </div>
          </div>
        </section>

        {/* AI 解析与阅读模型（BYOK） */}
        <section class="settings-card">
          <div class="settings-card__head">
            <div>
              <h2 class="settings-card__title">AI 解析与阅读模型（BYOK）</h2>
              <p class="settings-card__sub">
                用于「AI 解析角色」与「AI 阅读」问答；支持任意 OpenAI 兼容接口
              </p>
            </div>
          </div>
          <div class="field-stack">
            <div class="field">
              <span class="field__label">供应商预设</span>
              <div class="pill-row">
                {LLM_PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    class={`pill${settings.llm.provider === preset.id ? ' is-active' : ''}`}
                    onClick={() =>
                      updateAppSettings({
                        llm: {
                          provider: preset.id,
                          ...(preset.baseUrl ? { baseUrl: preset.baseUrl } : {}),
                          ...(preset.model ? { model: preset.model } : {}),
                        },
                      })
                    }
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              {findProviderPreset(settings.llm.provider).hint ? (
                <p class="field__hint">{findProviderPreset(settings.llm.provider).hint}</p>
              ) : null}
            </div>
            <div class="field-grid">
              <label class="field">
                <span class="field__label">模型名</span>
                <input
                  type="text"
                  class="text-input"
                  value={settings.llm.model}
                  onInput={(event) => updateAppSettings({ llm: { model: event.currentTarget.value } })}
                />
              </label>
              <label class="field">
                <span class="field__label">Base URL</span>
                <input
                  type="url"
                  class="text-input"
                  value={llmBaseDraft}
                  onInput={(event) => setLlmBaseDraft(event.currentTarget.value)}
                  onBlur={(event) => commitLlmBaseUrl(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur();
                  }}
                />
                <span class="field__hint">失焦或回车后生效；改主机会清空上面的 Key</span>
              </label>
            </div>
            <label class="field">
              <span class="field__label">API Key（仅存本机，不上传）</span>
              <input
                type="password"
                class="text-input"
                autoComplete="off"
                placeholder="填写 LLM API Key"
                value={settings.llm.apiKey}
                onInput={(event) => updateAppSettings({ llm: { apiKey: event.currentTarget.value } })}
              />
              <span class="field__hint">
                Key 只对当前端点生效：切换供应商或改动 Base URL 会自动清空，需为新端点重新填写
              </span>
            </label>
            <div class="input-with-btn">
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                disabled={llmTesting}
                onClick={() => void runTestLlm()}
              >
                {llmTesting ? '测试中…' : '测试连接'}
              </button>
              {llmTestMsg ? <span class="field__hint">{llmTestMsg}</span> : null}
            </div>
          </div>
        </section>
          </>
        ) : null}

        {legacyRouteId === 'appearance' ? (
          <>
        {/* 3. 外观与播放偏好 */}
        <section class="settings-card">
          <div class="settings-card__head">
            <h2 class="settings-card__title">外观与播放偏好</h2>
          </div>

          <div class="field-stack">
            <div class="field">
              <span class="field__label">主题风格（Claude Desktop 温润编辑风）</span>
              <div class="segmented">
                <button
                  type="button"
                  class={`segmented__item${settings.theme === 'dark' ? ' is-active' : ''}`}
                  onClick={() => updateAppSettings({ theme: 'dark' })}
                >
                  深色炭黑
                </button>
                <button
                  type="button"
                  class={`segmented__item${settings.theme === 'light' ? ' is-active' : ''}`}
                  onClick={() => updateAppSettings({ theme: 'light' })}
                >
                  浅色宣纸
                </button>
              </div>
            </div>

            <div class="field">
              <span class="field__label">正文剧本字体</span>
              <div class="segmented">
                <button
                  type="button"
                  class={`segmented__item${settings.readingFont === 'serif' ? ' is-active' : ''}`}
                  onClick={() => updateAppSettings({ readingFont: 'serif' })}
                >
                  温润宋体
                </button>
                <button
                  type="button"
                  class={`segmented__item${settings.readingFont === 'sans' ? ' is-active' : ''}`}
                  onClick={() => updateAppSettings({ readingFont: 'sans' })}
                >
                  简洁无衬线
                </button>
              </div>
            </div>

            <div class="field">
              <span class="field__label">字号大小</span>
              <div class="segmented segmented--four">
                {FONT_SCALE_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    class={`segmented__item${settings.fontScale === option.value ? ' is-active' : ''}`}
                    onClick={() => updateAppSettings({ fontScale: option.value })}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <span class="field__hint">桌面端默认已放大一档；可在此按需调整全局字号</span>
            </div>

            <label class="switch-row">
              <span>播放时保持屏幕常亮（Wake Lock）</span>
              <input
                type="checkbox"
                checked={settings.playback.keepAwake}
                onChange={(event) =>
                  updateAppSettings({ playback: { keepAwake: event.currentTarget.checked } })
                }
              />
            </label>

            <label class="switch-row">
              <span>显示跨页悬浮播放球</span>
              <input
                type="checkbox"
                checked={settings.playback.floatingPill}
                onChange={(event) =>
                  updateAppSettings({ playback: { floatingPill: event.currentTarget.checked } })
                }
              />
            </label>

            <label class="switch-row">
              <span>全书单音色通读（忽略角色分声）</span>
              <input
                type="checkbox"
                checked={settings.playback.forceSingleVoice}
                onChange={(event) =>
                  updateAppSettings({
                    playback: { forceSingleVoice: event.currentTarget.checked },
                  })
                }
              />
            </label>

            <label class="switch-row">
              <span>朗读章节标题（每章开播前以旁白播报标题）</span>
              <input
                type="checkbox"
                checked={Boolean(settings.playback.readChapterTitle)}
                onChange={(event) =>
                  updateAppSettings({
                    playback: { readChapterTitle: event.currentTarget.checked },
                  })
                }
              />
            </label>
          </div>
        </section>
          </>
        ) : null}

        {legacyRouteId === 'storage' ? (
          <>
        {/* 4. 本地存储概览 */}
        <section class="settings-card">
          <div class="settings-card__head">
            <div>
              <h2 class="settings-card__title">本机存储概览</h2>
              <p class="settings-card__sub">全部书籍、克隆音色与音频缓存均保存在本机 IndexedDB</p>
            </div>
          </div>

          <div class="stat-grid">
            {stats.map((item) => (
              <div key={item.name} class="stat-cell">
                <span class="stat-cell__num">{item.count}</span>
                <span class="stat-cell__label">{STORE_LABELS[item.name]}</span>
              </div>
            ))}
            <div class="stat-cell">
              <span class="stat-cell__num">{formatKb(audioCacheBytes)}</span>
              <span class="stat-cell__label">音频缓存占用</span>
            </div>
          </div>

          {audioCacheBytes >= 100 * 1024 * 1024 ? (
            <div class="cooldown-banner" role="status">
              <span>
                本地音频缓存已达 <strong>{formatKb(audioCacheBytes)}</strong>（超过 100 MB 建议阈值），可按需清理释放空间（不影响书架、角色与克隆音色）。
              </span>
            </div>
          ) : null}

          <button
            type="button"
            class="btn btn--ghost btn--block"
            onClick={() => {
              void clearAllAudioCache().then(() => loadStats());
            }}
          >
            清空全部音频缓存
          </button>
        </section>

        {/* 4.5 数据保护与恢复 */}
        <section class="settings-card" data-testid="data-protection-section">
          <div class="settings-card__head">
            <div>
              <h2 class="settings-card__title">数据保护与恢复</h2>
              <p class="settings-card__sub">
                Android Keystore + AES-GCM 本地自动加密备份（独立于 WebView），不含 API Key 与音频缓存
              </p>
            </div>
            <span
              class={`chip${
                !backupStatus.available
                  ? ''
                  : !backupStatus.keystoreHealthy || backupStatus.autoBackupFrozen
                    ? ' chip--warn'
                    : ' chip--accent'
              }`}
            >
              {!backupStatus.available
                ? '仅 Android 端启用'
                : !backupStatus.keystoreHealthy
                  ? '密钥异常'
                  : backupStatus.autoBackupFrozen
                    ? '保护已冻结'
                    : '自动加密保护中'}
            </span>
          </div>

          <div class="field-stack">
            {backupStatus.available ? (
              <>
                <div class="stat-grid">
                  <div class="stat-cell">
                    <span class="stat-cell__num">
                      {backupStatus.generations[0]?.summary.bookCount ?? 0}
                    </span>
                    <span class="stat-cell__label">已保护书籍</span>
                  </div>
                  <div class="stat-cell">
                    <span class="stat-cell__num">
                      {backupStatus.generations[0]?.summary.chapterCount ?? 0}
                    </span>
                    <span class="stat-cell__label">已保护章节</span>
                  </div>
                  <div class="stat-cell">
                    <span class="stat-cell__num">
                      {backupStatus.generations[0]?.summary.clonedVoiceCount ?? 0}
                    </span>
                    <span class="stat-cell__label">克隆音色</span>
                  </div>
                  <div class="stat-cell">
                    <span class="stat-cell__num">{formatKb(backupStatus.storageBytes)}</span>
                    <span class="stat-cell__label">本地备份占用</span>
                  </div>
                </div>

                <div class="backup-meta-line">
                  <span>最近保护时间：{formatBackupTime(backupStatus.lastBackupAt)}</span>
                  <span>保留版本：{backupStatus.generations.length} 个（不可变加密分片）</span>
                </div>

                {!backupStatus.keystoreHealthy || backupStatus.autoBackupFrozen || backupStatus.lastError ? (
                  <div class="cooldown-banner" role="alert">
                    <span>
                      {backupStatus.freezeReason ||
                        backupStatus.lastError ||
                        '加密密钥状态异常，已保留现有历史备份文件，不会覆盖。'}
                    </span>
                  </div>
                ) : null}

                {backupStatus.lastVerifyReport ? (
                  <p class="field__hint" style={{ margin: 0 }}>
                    上次验证（v{backupStatus.lastVerifyReport.generation}）：
                    {backupStatus.lastVerifyReport.valid
                      ? `完整通过（${backupStatus.lastVerifyReport.verifiedChunks ?? 0} 个加密分片）`
                      : `失败（${backupStatus.lastVerifyReport.error || '分片校验异常'}）`}
                  </p>
                ) : null}

                <div class="pill-row">
                  <button
                    type="button"
                    class="btn btn--primary"
                    disabled={backupStatus.busy || !backupStatus.keystoreHealthy || backupStatus.autoBackupFrozen}
                    onClick={() => void handleManualNativeBackup()}
                  >
                    {backupStatus.busy ? '处理中…' : '立即备份'}
                  </button>
                  <button
                    type="button"
                    class="btn btn--ghost"
                    disabled={backupStatus.busy || backupStatus.generations.length === 0}
                    onClick={() => void handleVerifyNativeBackup()}
                  >
                    验证备份
                  </button>
                  {backupStatus.autoBackupFrozen ? (
                    <button
                      type="button"
                      class="btn btn--ghost"
                      disabled={backupStatus.busy || !backupStatus.keystoreHealthy}
                      onClick={() => setPendingUnfreezeConfirm(true)}
                    >
                      确认当前书库为新基线
                    </button>
                  ) : null}
                </div>

                {backupStatus.generations.length > 0 ? (
                  <div class="field">
                    <span class="field__label">最近可恢复的历史版本（保留最近 ≥ 2 版）</span>
                    <div class="backup-version-list">
                      {backupStatus.generations.slice(0, 3).map((gen) => (
                        <div key={gen.generation} class="backup-version-item">
                          <div class="backup-version-item__info">
                            <strong>
                              版本 v{gen.generation} · {formatBackupTime(gen.createdAt)}
                            </strong>
                            <span class="field__hint">
                              {gen.summary.bookCount} 本书 · {gen.summary.chapterCount} 章 ·{' '}
                              {gen.summary.clonedVoiceCount} 个音色 ·{' '}
                              {BACKUP_REASON_LABEL[gen.reason] ?? gen.reason}
                            </span>
                          </div>
                          <button
                            type="button"
                            class="btn btn--ghost btn--sm"
                            disabled={backupStatus.busy}
                            onClick={() => setPendingNativeRestoreGen(gen)}
                          >
                            恢复历史版本
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p class="field__hint" style={{ margin: 0 }}>
                    尚无本地加密快照；导入书籍或点击「立即备份」后会自动生成。
                  </p>
                )}

                <hr class="backup-divider" />
              </>
            ) : (
              <p class="field__hint" style={{ margin: 0 }}>
                当前运行在 Web 浏览器环境，Android 原生自动加密备份仅在 Android App 中启用；下方仍可使用口令加密导出/导入完整备份文件。
              </p>
            )}

            <span class="field__label">导出用户口令加密备份 / 跨设备迁移</span>
            <label class="check-row">
              <input
                type="checkbox"
                checked={backupIncludeKeys}
                onChange={(event) => setBackupIncludeKeys(event.currentTarget.checked)}
              />
              <span>包含 API Key（必须设置口令并使用 AES-GCM 加密，绝不以明文导出）</span>
            </label>

            {backupIncludeKeys ? (
              <label class="field">
                <span class="field__label">备份加密口令（至少 {MIN_PASSPHRASE_LENGTH} 位，恢复时需输入）</span>
                <input
                  type="password"
                  class="text-input"
                  autoComplete="new-password"
                  placeholder="请输入加密口令"
                  value={backupPassphrase}
                  onInput={(event) => setBackupPassphrase(event.currentTarget.value)}
                />
              </label>
            ) : (
              <p class="field__hint">
                默认不导出 API Key；若需换机或重装迁移，建议勾选并设置口令加密导出。
              </p>
            )}

            <div class="pill-row">
              <button
                type="button"
                class="btn btn--primary"
                disabled={backupBusy}
                onClick={() => void exportBackup()}
              >
                {backupBusy ? '处理中…' : backupIncludeKeys ? '导出用户口令加密备份' : '导出备份文件'}
              </button>
              <label class="btn btn--ghost" style={{ cursor: 'pointer' }}>
                从备份文件恢复
                <input
                  type="file"
                  accept=".json,application/json"
                  style={{ display: 'none' }}
                  disabled={backupBusy}
                  onChange={(event) => {
                    const input = event.currentTarget;
                    const file = input.files?.[0];
                    input.value = '';
                    void handleRestoreFile(file);
                  }}
                />
              </label>
            </div>

            {pendingSettingsRetry ? (
              <div class="cooldown-banner" role="alert">
                <span>
                  书库（{pendingSettingsRetry.summary.books} 本书、
                  {pendingSettingsRetry.summary.clonedVoices} 个音色）已导入，但设置
                  {pendingSettingsRetry.summary.restoredApiKeys ? '（含 Key）' : ''}未能写入本机存储。
                </span>
                <div class="pill-row">
                  <button
                    type="button"
                    class="btn btn--primary btn--sm"
                    onClick={() => void handleRetryRestoreSettings()}
                  >
                    重试恢复设置
                  </button>
                  <button
                    type="button"
                    class="btn btn--ghost btn--sm"
                    onClick={() => {
                      clearPendingSettingsRetry();
                      showToast('已放弃本次设置恢复重试', 'info');
                    }}
                  >
                    放弃重试
                  </button>
                </div>
              </div>
            ) : null}

            {pendingRestoreRaw ? (
              <div class="stack" style={{ gap: '8px' }}>
                <label class="field">
                  <span class="field__label">该备份已加密，请输入备份口令以解密恢复</span>
                  <input
                    type="password"
                    class="text-input"
                    autoComplete="off"
                    placeholder="输入备份加密口令"
                    value={restorePassphrase}
                    onInput={(event) => setRestorePassphrase(event.currentTarget.value)}
                  />
                </label>
                <div class="pill-row">
                  <button
                    type="button"
                    class="btn btn--primary btn--sm"
                    disabled={backupBusy}
                    onClick={() => void applyRestore(pendingRestoreRaw, restorePassphrase)}
                  >
                    确认解密并恢复
                  </button>
                  <button
                    type="button"
                    class="btn btn--ghost btn--sm"
                    onClick={() => {
                      setPendingRestoreRaw(null);
                      setRestorePassphrase('');
                    }}
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </section>
          </>
        ) : null}

        {legacyRouteId === 'about' ? (
          <>
        {/* 5. 诊断与日志 */}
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
          </>
        ) : null}
      </div>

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
          该克隆参考音频将从本机移除；绑定该音色的角色后续会自动回退到默认或预置音色。
        </ConfirmDialog>
      ) : null}

      {pendingNativeRestoreGen ? (
        <ConfirmDialog
          title={`恢复至历史备份 v${pendingNativeRestoreGen.generation}？`}
          confirmText="确认恢复"
          onConfirm={() => void confirmRestoreNativeGeneration()}
          onCancel={() => setPendingNativeRestoreGen(null)}
        >
          将把本地书架、章节正文、角色绑定与克隆音色精确恢复到{' '}
          {formatBackupTime(pendingNativeRestoreGen.createdAt)}（
          {pendingNativeRestoreGen.summary.bookCount} 本书 ·{' '}
          {pendingNativeRestoreGen.summary.chapterCount} 章 ·{' '}
          {pendingNativeRestoreGen.summary.clonedVoiceCount} 个音色）。恢复前会自动保存当前状态快照；
          本机设置与 API Key 保持不变。
        </ConfirmDialog>
      ) : null}

      {pendingUnfreezeConfirm ? (
        <ConfirmDialog
          title="确认以当前书库为新基线并解除冻结？"
          confirmText="确认解除冻结并备份"
          danger
          onConfirm={() => void confirmAcknowledgeUnfreeze()}
          onCancel={() => setPendingUnfreezeConfirm(false)}
        >
          当前本地数据保护处于冻结状态（原因：{backupStatus.freezeReason || '检测到异常数据变化'}）。
          若你确认不需要恢复之前消失的书籍或音色，可以继续以当前健康书库创建新备份并解除冻结；否则请取消并优先从上方历史版本恢复。
        </ConfirmDialog>
      ) : null}
    </SettingsSubPage>
  );
}
