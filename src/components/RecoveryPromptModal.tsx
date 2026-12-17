/**
 * 启动异常数据恢复弹窗：
 * 仅在检测到异常空库 / 读取异常 / 部分缺失且存在可验证历史备份时显示。
 * 绝不静默自动恢复，也绝不在异常状态下覆盖既有历史备份。
 */

import { useEffect, useState } from 'preact/hooks';
import {
  dismissRecoveryPrompt,
  recoveryPromptStore,
  restoreFromBackupGeneration,
  type RecoveryPromptState,
} from '../state/backupManager';
import { showToast } from '../state/store';

function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

const ANOMALY_LABEL: Record<RecoveryPromptState['anomalyKind'], string> = {
  abnormal_empty: '本地书库意外变空',
  read_error: '本地数据库读取异常',
  partial_missing: '本地书库记录不完整',
};

export function RecoveryPromptModal() {
  const [prompt, setPrompt] = useState<RecoveryPromptState | null>(recoveryPromptStore.get);
  const [showDetails, setShowDetails] = useState(false);
  const [selectedGen, setSelectedGen] = useState<number | null>(null);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    const sync = (): void => {
      const next = recoveryPromptStore.get();
      setPrompt(next);
      if (next) {
        setSelectedGen((prev) =>
          prev && next.availableGenerations.some((g) => g.generation === prev)
            ? prev
            : next.recommendedGeneration.generation,
        );
      }
    };
    sync();
    return recoveryPromptStore.subscribe(sync);
  }, []);

  if (!prompt || prompt.dismissed) return null;

  const targetMeta =
    prompt.availableGenerations.find((g) => g.generation === selectedGen) ??
    prompt.recommendedGeneration;

  const handleRestore = async (): Promise<void> => {
    if (restoring) return;
    setRestoring(true);
    try {
      const result = await restoreFromBackupGeneration(targetMeta.generation);
      showToast(
        `已从历史备份 v${result.generation} 恢复 ${result.summary.bookCount} 本书、${result.summary.clonedVoiceCount} 个克隆音色`,
        'success',
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : '恢复数据失败', 'error');
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div class="scrim" role="presentation">
      <div
        class="modal modal--wide"
        role="dialog"
        aria-modal="true"
        aria-label="检测到本地书库数据异常，发现可用的历史备份。"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 class="modal__title">检测到本地书库数据异常，发现可用的历史备份。</h2>
        <div class="modal__body stack" style={{ gap: '10px' }}>
          <p class="field__hint" style={{ margin: 0 }}>
            异常类型：<strong>{ANOMALY_LABEL[prompt.anomalyKind]}</strong>
            （已自动冻结写入，不会覆盖历史备份）
          </p>

          <div class="recovery-summary-box">
            <div>
              <span>推荐备份时间：</span>
              <strong>{formatTimestamp(targetMeta.createdAt)}</strong>（版本 v{targetMeta.generation}）
            </div>
            <div>
              <span>备份内容：</span>
              <strong>
                {targetMeta.summary.bookCount} 本书 · {targetMeta.summary.chapterCount} 章 ·{' '}
                {targetMeta.summary.clonedVoiceCount} 个克隆音色
              </strong>
            </div>
            <div>
              <span>恢复范围：</span>
              书架书籍、章节正文、AI 角色与配音绑定、克隆音色参考音频、阅读进度与解析断点；
              不影响当前 API Key 与应用设置，不含可重新合成的音频缓存。
            </div>
          </div>

          {showDetails ? (
            <div class="recovery-detail-box">
              {prompt.issues.length > 0 ? (
                <div class="recovery-detail-section">
                  <div class="field__label">检测到的异常项</div>
                  <ul class="recovery-issue-list">
                    {prompt.issues.map((issue, idx) => (
                      <li key={idx}>{issue}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div class="recovery-detail-section">
                <div class="field__label">
                  可用历史版本（共 {prompt.availableGenerations.length} 个）
                </div>
                <div class="backup-version-list">
                  {prompt.availableGenerations.map((gen) => {
                    const active = gen.generation === targetMeta.generation;
                    return (
                      <button
                        key={gen.generation}
                        type="button"
                        class={`backup-version-pick${active ? ' is-active' : ''}`}
                        onClick={() => setSelectedGen(gen.generation)}
                      >
                        <span>
                          <strong>v{gen.generation}</strong> · {formatTimestamp(gen.createdAt)}
                        </span>
                        <span class="field__hint">
                          {gen.summary.bookCount} 书 / {gen.summary.chapterCount} 章 /{' '}
                          {gen.summary.clonedVoiceCount} 音色 · 摘要 {gen.contentDigest.slice(0, 8)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {targetMeta.summary.bookTitles.length > 0 ? (
                <div class="recovery-detail-section">
                  <div class="field__label">包含书目预览</div>
                  <p class="field__hint" style={{ margin: 0 }}>
                    {targetMeta.summary.bookTitles.slice(0, 8).join('、')}
                    {targetMeta.summary.bookTitles.length > 8 ? ' 等' : ''}
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div class="modal__actions">
          <button
            type="button"
            class="btn btn--ghost"
            disabled={restoring}
            onClick={() => dismissRecoveryPrompt()}
          >
            暂不恢复
          </button>
          <button
            type="button"
            class="btn btn--ghost"
            disabled={restoring}
            onClick={() => setShowDetails((prev) => !prev)}
          >
            {showDetails ? '收起详情' : '查看详情'}
          </button>
          <button
            type="button"
            class="btn btn--primary"
            disabled={restoring}
            onClick={() => void handleRestore()}
          >
            {restoring ? '正在恢复…' : '恢复数据'}
          </button>
        </div>
      </div>
    </div>
  );
}
