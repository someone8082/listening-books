import { useEffect, useState } from 'preact/hooks';
import { getAudioCacheTotalBytes, getStoreStats, type StoreStat } from '../../storage/db';
import { getNativeAudioCacheStats } from '../../core/nativeIdleCache';
import { shareTextFile } from '../../core/nativeExport';
import {
  clearAllAudioCache,
  clearPendingSettingsRetry,
  initApp,
  pendingSettingsRetryStore,
  setPendingSettingsRetry,
  showToast,
} from '../../state/store';
import {
  BackupSettingsRestoreError,
  MIN_PASSPHRASE_LENGTH,
  createLocalBackup,
  inspectBackupFile,
  restoreLocalBackup,
  retryRestoreSettings,
} from '../../core/backup';
import {
  acknowledgeCurrentStateAndUnfreeze,
  backupStatusStore,
  refreshBackupStatus,
  restoreFromBackupGeneration,
  runEncryptedBackupNow,
  verifyBackupGeneration,
  type BackupStatusView,
} from '../../state/backupManager';
import type { BackupGenerationMeta } from '../../core/nativeBackup';
import { ConfirmDialog } from '../../components/Overlay';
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

export function StorageSettings() {
  const [stats, setStats] = useState<StoreStat[]>([]);
  const [audioCacheBytes, setAudioCacheBytes] = useState(0);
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
  }, []);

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
      await retryRestoreSettings(pendingSettingsRetry.settings);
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

  return (
    <>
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
            if (window.confirm('清空本机全部音频缓存？再次合成可能消耗额度。')) {
              void clearAllAudioCache().then(() => loadStats());
            }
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
    </>
  );
}
