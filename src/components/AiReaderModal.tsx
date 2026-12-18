/**
 * 「AI 阅读」问答弹窗：本地 BM25 检索全片段 + BYOK LLM 回答，历史落 IndexedDB aiHistory。
 * 严禁一次性把整本书塞给 LLM；仅注入检索到的 TopK 片段。
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import type { Book, Chapter, LlmSettings } from '../types/models';
import {
  answerReading,
  buildBm25Index,
  type Bm25Index,
  type ChatMessage,
} from '../core/aiService';
import { selectReaderContextBlocks, type ReaderDocChunk } from '../core/aiReaderContext';
import { getAiHistory, putAiHistory } from '../storage/db';

interface AiReaderModalProps {
  open: boolean;
  book: Book | null;
  chapters: readonly Chapter[];
  llm: LlmSettings;
  currentChapterIndex?: number;
  onClose: () => void;
}

export function AiReaderModal({
  open,
  book,
  chapters,
  llm,
  currentChapterIndex = 0,
  onClose,
}: AiReaderModalProps) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const [store, setStore] = useState<{ docs: ReaderDocChunk[]; index: Bm25Index } | null>(null);
  const activeBookIdRef = useRef<string | null>(null);
  const askSeqRef = useRef(0);
  const askAborterRef = useRef<AbortController | null>(null);

  useEffect(() => {
    askAborterRef.current?.abort();
    askAborterRef.current = null;
    askSeqRef.current += 1;
    setBusy(false);
    if (!open || !book) {
      activeBookIdRef.current = null;
      return;
    }
    let cancelled = false;
    const activeBookId = book.id;
    activeBookIdRef.current = activeBookId;
    // 按 ~300 字聚合为检索块（长书逐句建索引过碎且打开卡顿）
    const docs: ReaderDocChunk[] = [];
    for (let ci = 0; ci < chapters.length; ci += 1) {
      const chapter = chapters[ci];
      let buffer = '';
      for (const line of chapter.lines) {
        if (line.skip || !line.text.trim()) continue;
        buffer += line.text;
        if (buffer.length >= 300) {
          docs.push({ text: buffer, chapterIndex: ci, chapterTitle: chapter.title });
          buffer = '';
        }
      }
      if (buffer) docs.push({ text: buffer, chapterIndex: ci, chapterTitle: chapter.title });
    }
    setStore({ docs, index: buildBm25Index(docs.map((d) => d.text)) });
    setAnswer('');
    setQuestion('');
    setHistory([]); // 先清空，避免换书串历史
    void getAiHistory(activeBookId).then((record) => {
      if (cancelled) return;
      setHistory(
        record?.messages
          ? record.messages.map((m) => ({ role: m.role, content: m.content }))
          : [],
      );
    });
    return () => {
      cancelled = true;
      askAborterRef.current?.abort();
      askAborterRef.current = null;
      askSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, book?.id]);

  const ask = async (): Promise<void> => {
    const q = question.trim();
    if (!q || !store || busy || !book) return;
    const targetBookId = book.id;
    const seq = askSeqRef.current + 1;
    askSeqRef.current = seq;
    askAborterRef.current?.abort();
    const aborter = new AbortController();
    askAborterRef.current = aborter;
    const historySnapshot = history;
    setBusy(true);
    try {
      // M4：单独保留当前章节上下文，再结合全书 BM25 去重补齐，避免本章未入前 12 名而缺席
      const selectedDocs = selectReaderContextBlocks({
        docs: store.docs,
        index: store.index,
        query: q,
        currentChapterIndex,
        maxBlocks: 8,
        minCurrentChapterBlocks: 2,
      });
      const blocks = selectedDocs.map(
        (doc) => `第 ${doc.chapterIndex + 1} 章《${doc.chapterTitle}》\n${doc.text}`,
      );
      const recent = historySnapshot.filter((m) => m.role !== 'system').slice(-8);
      const result = await answerReading(llm, q, blocks, recent, {}, aborter.signal);
      // 严防请求期间切书或关闭弹窗导致旧书响应污染新书状态/历史
      if (aborter.signal.aborted || askSeqRef.current !== seq || activeBookIdRef.current !== targetBookId) {
        return;
      }
      setAnswer(result);
      setQuestion('');
      const next = [
        ...historySnapshot,
        { role: 'user' as const, content: q },
        { role: 'assistant' as const, content: result },
      ];
      setHistory(next);
      await putAiHistory({
        bookId: targetBookId,
        messages: next
          .filter((m) => m.role !== 'system')
          .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.content })),
        updatedAt: Date.now(),
      });
    } catch (error) {
      if (aborter.signal.aborted || askSeqRef.current !== seq || activeBookIdRef.current !== targetBookId) {
        return;
      }
      setAnswer(error instanceof Error ? error.message : 'AI 阅读失败');
    } finally {
      if (askAborterRef.current === aborter) askAborterRef.current = null;
      if (askSeqRef.current === seq) setBusy(false);
    }
  };

  if (!open || !book) return null;

  return (
    <div class="scrim" role="presentation" onClick={onClose}>
      <div class="modal" role="dialog" aria-modal="true" aria-label="AI 阅读" onClick={(e) => e.stopPropagation()}>
        <h2 class="modal__title">AI 阅读</h2>
        <label class="field">
          <span class="field__label">就《{book.title}》提问</span>
          <input
            type="text"
            class="text-input"
            placeholder="例如：顾念为什么离开长街？"
            value={question}
            onInput={(event) => setQuestion(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void ask();
            }}
          />
        </label>
        <div class="modal__actions">
          <button type="button" class="btn btn--primary btn--sm" disabled={busy} onClick={() => void ask()}>
            {busy ? '思考中…' : '提问'}
          </button>
          <button type="button" class="btn btn--ghost btn--sm" onClick={onClose}>
            关闭
          </button>
        </div>
        {answer ? (
          <div class="ai-answer">
            <span class="field__label">回答</span>
            <p class="ai-answer__text">{answer}</p>
          </div>
        ) : (
          <p class="sheet__hint">基于全书检索片段回答，引用章节号；不代表完整剧情。</p>
        )}
        {history.length > 0 ? (
          <details class="ai-reader-history">
            <summary>历史（{history.length} 条）</summary>
            <ul>
              {history.map((m, i) => (
                <li key={i}>
                  <strong>{m.role === 'user' ? '问' : '答'}：</strong>
                  {m.content}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
    </div>
  );
}
