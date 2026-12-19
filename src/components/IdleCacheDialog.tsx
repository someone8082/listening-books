import { formatTaskRate } from '../core/exportQueue';
import { useEffect, useState } from 'preact/hooks';
import {
  MIMO_PRESET_VOICES,
  formatMimoPresetLabel,
  parseApiKeys,
} from '../core/mimoTts';
import {
  analyzeIdleCacheChapters,
  idleCacheNotificationDeniedStore,
  idleCacheNotificationPermissionStore,
  idleCacheProgress,
  getIdleCacheBatteryOptimizationIgnored,
  loadPersistedIdleQueue,
  openIdleCacheAppSettings,
  openIdleCacheNotificationSettings,
  pauseIdleCache,
  requestIdleCacheNotificationPermission,
  subscribeIdleCacheBatteryOptimization,
  resumeIdleCacheAsync,
  startIdleCacheAsync,
  stopIdleCache,
  syncIdleCacheFromNative,
  type IdleCacheInput,
  type IdleCachePhase,
} from '../state/idleCache';
import { isNativeIdleCacheAvailable } from '../core/nativeIdleCache';
import { saveCharacterProfile } from '../state/store';

interface IdleCacheDialogProps extends IdleCacheInput {
  activeIndex: number;
  onClose: () => void;
}

const PHASE_LABEL: Record<IdleCachePhase, string> = {
  queued: '排队中',
  synthesizing: '正在合成',
  cooldown: '限流冷却',
  paused: '已暂停（保留待办）',
  retry_wait: '等待重试（已保留队列）',
  done: '已完成',
  stopped: '已停止',
  error: '失败',
};

const CHAPTER_STATE_LABEL: Record<'queued' | 'running' | 'done', string> = {
  queued: '排队中',
  running: '合成中',
  done: '已完成',
};

function defaultNarratorChoice(input: IdleCacheInput): string {
  const { settings, clonedVoices } = input;
  if (
    settings.globalDefaultClonedVoiceId &&
    clonedVoices.some((v) => v.id === settings.globalDefaultClonedVoiceId)
  ) {
    return `clone:${settings.globalDefaultClonedVoiceId}`;
  }
  const preset = settings.globalDefaultPresetVoice?.trim() || settings.mimo.defaultPresetVoice || 'mimo_default';
  return `preset:${preset}`;
}

export function IdleCacheDialog({ activeIndex, onClose, ...input }: IdleCacheDialogProps) {
  const [progress, setProgress] = useState(idleCacheProgress.get);
  const [notificationDenied, setNotificationDenied] = useState(idleCacheNotificationDeniedStore.get);
  const [notifPermission, setNotifPermission] = useState(idleCacheNotificationPermissionStore.get);
  const [batteryIgnored, setBatteryIgnored] = useState(true);
  const [showResult, setShowResult] = useState(
    () =>
      progress?.status === 'running' ||
      progress?.status === 'paused' ||
      (progress?.status === 'error' && Boolean(progress.recoverable)) ||
      (progress?.status === 'done' && progress.bookId === input.book.id),
  );
  const [appendOpen, setAppendOpen] = useState(false);
  const [first, setFirst] = useState(activeIndex);
  const [last, setLast] = useState(activeIndex);
  const [switchNarrator, setSwitchNarrator] = useState(false);
  const [narratorVoiceChoice, setNarratorVoiceChoice] = useState(() => defaultNarratorChoice(input));
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now);
  const cooldownUntil = progress?.cooldownUntil ?? 0;

  useEffect(() => {
    const sync = (): void => setProgress(idleCacheProgress.get());
    const unsubscribe = idleCacheProgress.subscribe(sync);
    sync();
    const syncNotif = (): void => setNotificationDenied(idleCacheNotificationDeniedStore.get());
    const unsubNotif = idleCacheNotificationDeniedStore.subscribe(syncNotif);
    syncNotif();
    const syncPerm = (): void => setNotifPermission(idleCacheNotificationPermissionStore.get());
    const unsubPerm = idleCacheNotificationPermissionStore.subscribe(syncPerm);
    syncPerm();
    if (isNativeIdleCacheAvailable()) {
      void getIdleCacheBatteryOptimizationIgnored().then(setBatteryIgnored);
    }
    let batteryCleanup: (() => Promise<void> | void) | null = null;
    void subscribeIdleCacheBatteryOptimization((ignoring) => setBatteryIgnored(ignoring)).then((c) => {
      batteryCleanup = c;
    });
    void syncIdleCacheFromNative();
    return () => {
      unsubscribe();
      unsubNotif();
      unsubPerm();
      if (batteryCleanup) void batteryCleanup();
    };
  }, []);

  useEffect(() => {
    if (!cooldownUntil) return;
    setNow(Date.now());
    const ticker = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(ticker);
  }, [cooldownUntil]);

  const selectedChapters = input.chapters.slice(first, last + 1);
  const analysis = analyzeIdleCacheChapters({ ...input, chapters: selectedChapters });
  const hasMimoKey = parseApiKeys(input.settings.mimo.apiKey).length > 0;
  const narratorNeedsSwitch =
    hasMimoKey &&
    analysis.narrator !== null &&
    analysis.narratorEngine === 'system_tts' &&
    analysis.narratorLineCount > 0;

  const persistedQueue = loadPersistedIdleQueue();
  const recoverableChapters =
    !progress && persistedQueue && persistedQueue.bookId === input.book.id
      ? persistedQueue.chapterIds
          .map((id) => input.chapters.find((c) => c.id === id))
          .filter((c): c is NonNullable<typeof c> => Boolean(c))
      : [];

  const applyNarratorSwitchIfNeeded = async (): Promise<IdleCacheInput['characters']> => {
    if (!narratorNeedsSwitch || !switchNarrator || !analysis.narrator) {
      return input.characters;
    }
    const narrator = analysis.narrator;
    const isClone = narratorVoiceChoice.startsWith('clone:');
    const voiceId = narratorVoiceChoice.slice(isClone ? 6 : 7);
    const updatedNarrator = isClone
      ? {
          ...narrator,
          engine: 'mimo_clone' as const,
          clonedVoiceId: voiceId,
          manualVoice: true,
        }
      : {
          ...narrator,
          engine: 'mimo_preset' as const,
          presetVoice: voiceId,
          manualVoice: true,
        };
    await saveCharacterProfile(updatedNarrator);
    return input.characters.map((c) => (c.id === updatedNarrator.id ? updatedNarrator : c));
  };

  const enqueueSelection = async (): Promise<void> => {
    try {
      const characters = await applyNarratorSwitchIfNeeded();
      await startIdleCacheAsync({
        ...input,
        characters,
        chapters: selectedChapters,
      });
      setError('');
      setShowResult(true);
      setAppendOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法开始缓存');
    }
  };

  const recoverPersisted = async (): Promise<void> => {
    if (recoverableChapters.length === 0) return;
    try {
      await startIdleCacheAsync({ ...input, chapters: recoverableChapters });
      setError('');
      setShowResult(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法恢复缓存队列');
    }
  };

  const handleResume = async (): Promise<void> => {
    try {
      await resumeIdleCacheAsync({
        book: input.book,
        chapters: input.chapters,
        characters: input.characters,
        clonedVoices: input.clonedVoices,
        settings: input.settings,
      });
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法继续缓存');
    }
  };

  const running = progress?.status === 'running';
  const paused = progress?.status === 'paused';
  const retryWait = progress?.status === 'error' && Boolean(progress.recoverable);
  const activeQueue = running || paused || retryWait;
  const result = activeQueue || showResult ? progress : null;
  const [baseline, setBaseline] = useState({ ready: 0, at: 0 });
  useEffect(() => {
    setBaseline({ ready: result?.ready ?? 0, at: Date.now() });
  }, [open, result?.bookId, result?.status, result?.cacheableTotal]);
  const sameBookQueue = result?.bookId === input.book.id;
  // 进度严格按可缓存 MiMo 句数计算，不把跳过的系统离线句算进已完成
  const percent =
    result && result.cacheableTotal > 0
      ? Math.min(100, Math.round((result.ready / result.cacheableTotal) * 100))
      : 0;
  const cooldownSec = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));

  const renderRangePicker = (isAppend: boolean) => (
    <div class="stack">
      <div class="field-grid">
        <label class="field">
          <span class="field__label">起始章节</span>
          <select
            class="select-input"
            value={first}
            onChange={(event) => {
              const index = Number(event.currentTarget.value);
              setFirst(index);
              if (index > last) setLast(index);
            }}
          >
            {input.chapters.map((chapter, index) => (
              <option key={chapter.id} value={index}>
                {chapter.title}
              </option>
            ))}
          </select>
        </label>
        <label class="field">
          <span class="field__label">结束章节</span>
          <select
            class="select-input"
            value={last}
            onChange={(event) => setLast(Number(event.currentTarget.value))}
          >
            {input.chapters.slice(first).map((chapter, index) => (
              <option key={chapter.id} value={first + index}>
                {chapter.title}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div class="engine-note" style={{ alignItems: 'flex-start' }}>
        <div class="stack" style={{ gap: '4px' }}>
          <span>
            <strong>旁白</strong>：{analysis.narratorVoiceLabel}（共 {analysis.narratorLineCount} 句）
          </span>
          <span>
            <strong>所选 {selectedChapters.length} 章</strong>：共 {analysis.totalLines} 句 · 可缓存{' '}
            {analysis.cacheableLines} 句
            {analysis.offlineLines > 0 ? ` · 系统离线跳过 ${analysis.offlineLines} 句` : ''}
          </span>
          {analysis.customTtsLines > 0 && isNativeIdleCacheAvailable() ? (
            <span class="field__hint" style={{ margin: 0 }}>
              含 {analysis.customTtsLines} 句「自定义 TTS」：Android 原生后台服务仅托管 MiMo 协议；
              {analysis.cacheableLines > analysis.customTtsLines
                ? '自定义 TTS 句将在前台播放时按需合成并缓存。'
                : '本次将改用应用前台队列缓存。'}
            </span>
          ) : null}
        </div>
      </div>

      {narratorNeedsSwitch ? (
        <div class="stack" style={{ gap: '8px' }}>
          <label class="check-row">
            <input
              type="checkbox"
              checked={switchNarrator}
              onChange={(event) => setSwitchNarrator(event.currentTarget.checked)}
            />
            <span>
              将本书旁白切换为 MiMo 音色并一并缓存（共 {analysis.narratorLineCount} 句，缓存后断网可连播旁白与对白）
            </span>
          </label>
          {switchNarrator ? (
            <label class="field">
              <span class="field__label">旁白切换为</span>
              <select
                class="select-input"
                value={narratorVoiceChoice}
                onChange={(event) => setNarratorVoiceChoice(event.currentTarget.value)}
              >
                {input.clonedVoices.length > 0 ? (
                  <optgroup label="我的克隆音色">
                    {input.clonedVoices.map((voice) => (
                      <option key={voice.id} value={`clone:${voice.id}`}>
                        克隆 · {voice.name}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                <optgroup label="MiMo 预置音色">
                  {MIMO_PRESET_VOICES.map((voice) => (
                    <option key={voice.id} value={`preset:${voice.id}`}>
                      {formatMimoPresetLabel(voice)}
                    </option>
                  ))}
                </optgroup>
              </select>
            </label>
          ) : (
            <p class="field__hint">
              未勾选时，旁白共 {analysis.narratorLineCount} 句仍保持系统离线语音，本次不会缓存。
            </p>
          )}
        </div>
      ) : null}

      {isAppend ? (
        <div class="pill-row">
          <button type="button" class="btn btn--primary btn--sm" onClick={() => void enqueueSelection()}>
            追加这 {selectedChapters.length} 章到队列
          </button>
          <button type="button" class="btn btn--ghost btn--sm" onClick={() => setAppendOpen(false)}>
            收起选章
          </button>
        </div>
      ) : null}
    </div>
  );

  return (
    <div class="scrim" role="presentation" onClick={onClose}>
      <div
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="idle-cache-title"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 class="modal__title" id="idle-cache-title">
          闲时缓存
        </h2>
        {result ? (
          <div class="modal__body stack">
            <div class="pill-row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
              <span>
                {result.bookTitle} · 第 {result.chapterNumber}/{result.chapterCount} 章
              </span>
              <span class={`chip${running || paused ? ' chip--accent' : ''}`}>
                {PHASE_LABEL[result.phase]}
              </span>
            </div>

            <p>
              当前：{result.chapterTitle}
              {running && result.segmentCount > 0
                ? ` · 第 ${Math.min(result.segmentNumber, result.segmentCount)}/${result.segmentCount} 段`
                : ''}
            </p>

            <div role="progressbar" aria-label="MiMo 音频缓存进度" aria-valuenow={percent}>
              <div class="progress">
                <span class="progress__fill" style={{ width: `${percent}%` }} />
              </div>
            </div>

            <p>
              可缓存音频已就绪 {result.ready}/{result.cacheableTotal} 句（{percent}%）· 复用已有缓存{' '}
              {result.hits} 句{running && baseline.at > 0 && formatTaskRate(result.ready - baseline.ready, result.cacheableTotal - baseline.ready, Date.now() - baseline.at)}
            </p>
            {result.offline > 0 ? (
              <p class="field__hint">
                另有系统离线语音 {result.offline} 句（不计入缓存进度，播放时由系统朗读）。
              </p>
            ) : null}
            {cooldownSec > 0 ? (
              <p role="status">MiMo 限流冷却倒计时 {cooldownSec} 秒，结束后自动继续。</p>
            ) : null}
            {result.status === 'done' ? (
              <p role="status">队列已全部缓存完成，断网播放时会自动复用已缓存音频。</p>
            ) : null}
            {result.nativeBackground && running ? (
              <p class="field__hint">
                已由 Android 前台服务托管：划掉最近任务后在系统允许时仍会继续；手动点击「停止缓存」后会彻底停止并保持停止。
              </p>
            ) : null}
            {notificationDenied && (result.nativeBackground || isNativeIdleCacheAvailable()) ? (
              <div class="field__hint" role="status">
                <span>
                  {notifPermission === 'rationale'
                    ? '未开启通知权限，后台缓存仍可运行；可点「开启通知权限」授权，或在应用内直接「停止缓存」。'
                    : '未开启通知权限，后台缓存仍可运行；如需停止任务，请直接点击下方「停止缓存」。'}
                </span>
                {notifPermission === 'rationale' ? (
                  <button type="button" class="btn btn--ghost btn--sm" onClick={() => void requestIdleCacheNotificationPermission()}>
                    开启通知权限
                  </button>
                ) : (
                  <button type="button" class="btn btn--ghost btn--sm" onClick={() => void openIdleCacheNotificationSettings()}>
                    去系统设置开启通知
                  </button>
                )}
              </div>
            ) : null}
            {result.message ? <p role="status">{result.message}</p> : null}

            {result.chapters.length > 0 ? (
              <div class="stack" style={{ gap: '4px', maxHeight: '140px', overflowY: 'auto' }}>
                {result.chapters.map((ch) => (
                  <div
                    key={ch.chapterId}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      fontSize: '12px',
                      gap: '8px',
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {ch.title}
                    </span>
                    <span class="chip" style={{ flexShrink: 0 }}>
                      {CHAPTER_STATE_LABEL[ch.state]} · {ch.readyLines}/{ch.cacheableLines}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            {activeQueue && sameBookQueue && appendOpen ? renderRangePicker(true) : null}
            {error ? <p role="alert">{error}</p> : null}
          </div>
        ) : (
          <div class="modal__body stack">
            <p>
              {isNativeIdleCacheAvailable()
                ? '按当前配音配置通过 Android 后台服务串行合成 MiMo 音频并逐段落盘。划掉最近任务后系统允许时继续；中途可随时追加章节，手动停止后保持停止。'
                : '按当前配音配置串行合成 MiMo 音频并持久化队列。缓存途中可随时追加章节；试听已缓存段时自动暂停并保留待办。'}
            </p>
            {notificationDenied && isNativeIdleCacheAvailable() ? (
              <div class="field__hint" role="status">
                <span>未开启通知权限，开始后仍会后台缓存且可随时停止。</span>
                {notifPermission === 'rationale' ? (
                  <button type="button" class="btn btn--ghost btn--sm" onClick={() => void requestIdleCacheNotificationPermission()}>
                    开启通知权限
                  </button>
                ) : (
                  <button type="button" class="btn btn--ghost btn--sm" onClick={() => void openIdleCacheNotificationSettings()}>
                    去系统设置开启通知
                  </button>
                )}
              </div>
            ) : null}
            {batteryIgnored === false && isNativeIdleCacheAvailable() ? (
              <div class="field__hint" role="status">
                <span>小米/HyperOS 建议把本应用「省电策略」设为「无限制」，否则划掉最近任务可能被系统强杀、缓存中断。</span>
                <button type="button" class="btn btn--ghost btn--sm" onClick={() => void openIdleCacheAppSettings()}>
                  去应用设置
                </button>
              </div>
            ) : null}
            {recoverableChapters.length > 0 ? (
              <div class="cooldown-banner" role="status">
                <span>检测到上次未完成的队列（剩余 {recoverableChapters.length} 章）</span>
                <button type="button" class="btn btn--primary btn--sm" onClick={() => void recoverPersisted()}>
                  恢复队列
                </button>
              </div>
            ) : null}
            {renderRangePicker(false)}
            {error ? <p role="alert">{error}</p> : null}
          </div>
        )}
        <div class="modal__actions">
          <button type="button" class="btn btn--ghost btn--sm" onClick={onClose}>
            {activeQueue ? '收起' : '关闭'}
          </button>
          {activeQueue && sameBookQueue && !appendOpen ? (
            <button type="button" class="btn btn--ghost btn--sm" onClick={() => setAppendOpen(true)}>
              + 追加章节
            </button>
          ) : null}
          {running ? (
            <>
              <button type="button" class="btn btn--ghost btn--sm" onClick={() => void pauseIdleCache()}>
                暂停
              </button>
              <button type="button" class="btn btn--danger btn--sm" onClick={() => { setShowResult(true); void stopIdleCache(); }}>
                停止缓存
              </button>
            </>
          ) : paused || retryWait ? (
            <>
              <button type="button" class="btn btn--primary btn--sm" onClick={() => void handleResume()}>
                {retryWait ? '重试继续' : '继续缓存'}
              </button>
              <button type="button" class="btn btn--danger btn--sm" onClick={() => { setShowResult(true); void stopIdleCache(); }}>
                清空队列
              </button>
            </>
          ) : result ? (
            <button type="button" class="btn btn--primary btn--sm" onClick={() => setShowResult(false)}>
              选择章节
            </button>
          ) : (
            <button type="button" class="btn btn--primary btn--sm" onClick={() => void enqueueSelection()}>
              开始缓存
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
