/**
 * V2.0 M4 外部解析工具二级页（本书 → 角色与音色 → 外部解析工具）
 * 全流程不依赖应用内 AI API Key，不发起任何应用内云端 LLM 请求。
 */

import { useEffect, useMemo, useState } from 'preact/hooks';
import { SettingsSubPage } from './SettingsSubPage';
import { openBook, refreshBooks, useAppStore } from '../../state/store';
import {
  applyExternalResult,
  buildExternalPrompt,
  parseExternalResultText,
  planExternalTasks,
  undoExternalImport,
  validateExternalResult,
  type ExternalTaskMode,
  type ExternalTaskPayload,
  type ExternalValidationResult,
} from '../../core/externalAnnotation';
import { listExternalTasks } from '../../storage/db';
import type { ExternalTaskRecord } from '../../types/models';

export function ExternalAnnotationPage({ onBack }: { onBack: () => void }) {
  const activeBook = useAppStore((state) => state.activeBook);
  const activeChapters = useAppStore((state) => state.activeChapters);
  const characters = useAppStore((state) => state.characters);

  const [mode, setMode] = useState<ExternalTaskMode>('normal');
  const [strategy, setStrategy] = useState<'chapter' | 'chapters' | 'chars' | 'tokens'>('chapters');
  const [perBatch, setPerBatch] = useState(3);
  const [maxChars, setMaxChars] = useState(12000);
  const [maxTokens, setMaxTokens] = useState(8000);
  const [selectedTask, setSelectedTask] = useState<ExternalTaskPayload | null>(null);
  const [rawText, setRawText] = useState('');
  const [parsed, setParsed] = useState<unknown>(null);
  const [validation, setValidation] = useState<ExternalValidationResult | null>(null);
  const [allowPartial, setAllowPartial] = useState(false);
  const [message, setMessage] = useState('');
  const [tasks, setTasks] = useState<ExternalTaskRecord[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    if (!activeBook) return;
    void listExternalTasks(activeBook.id).then(setTasks).catch(() => undefined);
  }, [activeBook?.id, refreshTick]);

  const planned = useMemo(() => {
    if (!activeBook || activeChapters.length === 0) return [];
    return planExternalTasks({
      book: activeBook,
      chapters: activeChapters,
      mode,
      strategy,
      chaptersPerBatch: perBatch,
      maxChars,
      maxTokens,
      knownCharacters: characters.map((c) => ({
        id: c.id,
        name: c.name,
        gender: c.gender,
        ageGroup: c.ageGroup,
        aliases: c.aliases ?? [],
      })),
    });
  }, [activeBook, activeChapters, characters, mode, strategy, perBatch, maxChars, maxTokens]);

  const ctx = activeBook ? { book: activeBook, chapters: activeChapters, characters } : null;

  const runPreview = (): void => {
    if (!ctx) return;
    const parsedText = parseExternalResultText(rawText);
    if (!parsedText.ok) {
      setValidation(null);
      setParsed(null);
      setMessage(parsedText.error?.message ?? 'JSON 解析失败');
      return;
    }
    const result = validateExternalResult(parsedText.value, ctx, { allowPartial });
    setParsed(parsedText.value);
    setValidation(result);
    setMessage(result.ok ? '校验通过，可确认导入' : `校验未通过：${result.errors[0]?.message ?? ''}`);
  };

  const confirmImport = async (): Promise<void> => {
    if (!ctx || parsed === null) return;
    const bookId = activeBook?.id;
    if (!bookId) return;
    const result = await applyExternalResult(parsed, ctx, { allowPartial });
    setMessage(result.ok ? (result.idempotent ? '重复导入（幂等，未重复写入）' : '导入成功') : (result.errors?.[0]?.message ?? '导入失败'));
    if (result.ok && !result.idempotent) {
      await refreshBooks();
      await openBook(bookId, activeBook?.lastChapterIndex);
    }
    setRefreshTick((v) => v + 1);
  };

  if (!activeBook) {
    return (
      <SettingsSubPage onBack={onBack} title="外部解析工具" subtitle="不依赖应用内 AI API Key 的网页版大模型解析">
        <p class="field__hint">请先在书架打开一本书（本书 Tab），再进入外部解析工具。</p>
      </SettingsSubPage>
    );
  }

  return (
    <SettingsSubPage onBack={onBack} title="外部解析工具" subtitle={activeBook.title}>
      <section class="settings-card">
        <div class="settings-card__head">
          <h2 class="settings-card__title">1. 生成解析任务</h2>
        </div>
        <div class="pill-row">
          <button type="button" class={`pill${mode === 'normal' ? ' is-active' : ''}`} onClick={() => setMode('normal')}>
            普通解析
          </button>
          <button type="button" class={`pill${mode === 'detailed' ? ' is-active' : ''}`} onClick={() => setMode('detailed')}>
            精标解析
          </button>
        </div>
        <div class="pill-row">
          {(['chapter', 'chapters', 'chars', 'tokens'] as const).map((s) => (
            <button key={s} type="button" class={`pill${strategy === s ? ' is-active' : ''}`} onClick={() => setStrategy(s)}>
              {s === 'chapter' ? '按单章' : s === 'chapters' ? '多章 / 批' : s === 'chars' ? '按字数' : '按 Token'}
            </button>
          ))}
        </div>
        <div class="field-grid">
          <label class="field">
            <span class="field__label">每批章数</span>
            <input class="text-input" type="number" value={perBatch} onInput={(e) => setPerBatch(Number(e.currentTarget.value) || 1)} />
          </label>
          <label class="field">
            <span class="field__label">字数上限</span>
            <input class="text-input" type="number" value={maxChars} onInput={(e) => setMaxChars(Number(e.currentTarget.value) || 12000)} />
          </label>
          <label class="field">
            <span class="field__label">Token 上限</span>
            <input class="text-input" type="number" value={maxTokens} onInput={(e) => setMaxTokens(Number(e.currentTarget.value) || 8000)} />
          </label>
        </div>
        <p class="field__hint">已生成 {planned.length} 个批次任务（共 {activeChapters.length} 章）</p>
        <div class="pill-row">
          {planned.map((t) => (
            <button key={t.taskId} type="button" class={`pill${selectedTask?.taskId === t.taskId ? ' is-active' : ''}`} onClick={() => setSelectedTask(t)}>
              #{t.batchIndex}/{t.batchTotal}
            </button>
          ))}
        </div>
        {selectedTask ? (
          <div class="field-stack">
            <p class="field__hint">taskId：{selectedTask.taskId}</p>
            <p class="field__hint">章节：{selectedTask.chapters.map((c) => c.chapterTitle).join('、')}</p>
            <div class="pill-row">
              <button
                type="button"
                class="btn btn--primary btn--sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(buildExternalPrompt(selectedTask, mode));
                  setMessage('已复制提示词（含任务 JSON）');
                }}
              >
                复制提示词
              </button>
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                onClick={() => {
                  const blob = new Blob([JSON.stringify(selectedTask, null, 2)], { type: 'application/json' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `${selectedTask.taskId}.json`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
              >
                下载任务 JSON
              </button>
            </div>
          </div>
        ) : null}
      </section>

      <section class="settings-card">
        <div class="settings-card__head">
          <h2 class="settings-card__title">2. 粘贴外部模型返回结果</h2>
        </div>
        <textarea
          class="text-input"
          rows={8}
          placeholder="粘贴模型返回的 JSON（可带 ```json 围栏）"
          value={rawText}
          onInput={(e) => setRawText(e.currentTarget.value)}
        />
        <div class="pill-row">
          <button type="button" class="btn btn--primary btn--sm" onClick={runPreview}>
            校验并预览
          </button>
          <label class="btn btn--ghost btn--sm">
            选择 .json 文件
            <input
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                if (file) void file.text().then((text) => setRawText(text));
              }}
            />
          </label>
        </div>
        {message ? <p class="field__hint">{message}</p> : null}
        {validation?.preview ? (
          <div class="stat-grid">
            <div class="stat-cell"><span class="stat-cell__num">{validation.preview.affectedChapters}</span><span class="stat-cell__label">受影响章</span></div>
            <div class="stat-cell"><span class="stat-cell__num">{validation.preview.updatedLines}</span><span class="stat-cell__label">拟更新句</span></div>
            <div class="stat-cell"><span class="stat-cell__num">{validation.preview.newCharacters}</span><span class="stat-cell__label">新角色</span></div>
            <div class="stat-cell"><span class="stat-cell__num">{validation.preview.skippedByManualLock}</span><span class="stat-cell__label">人工锁跳过</span></div>
            <div class="stat-cell"><span class="stat-cell__num">{validation.preview.guardCorrected}</span><span class="stat-cell__label">Guard 纠偏</span></div>
            <div class="stat-cell"><span class="stat-cell__num">{validation.preview.invalidatedCacheLines}</span><span class="stat-cell__label">失效缓存句</span></div>
          </div>
        ) : null}
        {validation && !validation.ok ? (
          <div class="cooldown-banner" role="alert">
            <span>{validation.errors.slice(0, 5).map((e) => e.message).join('；')}</span>
          </div>
        ) : null}
        {validation?.preview?.missingLines.length ? (
          <label class="check-row">
            <input
              type="checkbox"
              checked={allowPartial}
              onChange={(event) => {
                setAllowPartial(event.currentTarget.checked);
                if (parsed !== null && ctx) {
                  setValidation(validateExternalResult(parsed, ctx, { allowPartial: event.currentTarget.checked }));
                }
              }}
            />
            <span>允许仅导入已返回的行，并将缺行章节标记为“部分解析”</span>
          </label>
        ) : null}
        {validation?.ok ? (
          <button type="button" class="btn btn--primary btn--block" onClick={() => void confirmImport()}>
            确认导入
          </button>
        ) : null}
      </section>

      <section class="settings-card">
        <div class="settings-card__head">
          <h2 class="settings-card__title">3. 最近导入与一键撤销</h2>
        </div>
        {tasks.length === 0 ? (
          <p class="field__hint">暂无导入记录</p>
        ) : (
          <div class="field-stack">
            {tasks.slice(0, 5).map((task) => (
              <div key={task.id} class="pill-row">
                <span class="field__hint">
                  {task.id} · {task.status}
                </span>
                {task.status === 'imported' ? (
                  <button
                    type="button"
                    class="btn btn--ghost btn--sm"
                    onClick={() =>
                      void undoExternalImport(task.id).then(async (undo) => {
                        setMessage(undo.ok ? '已撤销导入' : (undo.message ?? '撤销失败'));
                        if (undo.ok) {
                          await refreshBooks();
                          await openBook(activeBook.id, activeBook.lastChapterIndex);
                        }
                        setRefreshTick((v) => v + 1);
                      })
                    }
                  >
                    一键撤销
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>
    </SettingsSubPage>
  );
}
