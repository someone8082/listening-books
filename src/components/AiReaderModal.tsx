/**
 * 「AI 阅读」问答弹窗：本地 BM25 检索全片段 + BYOK LLM 回答，历史落 IndexedDB aiHistory。
 * 严禁一次性把整本书塞给 LLM；仅注入检索到的 TopK 片段。
 */

import { useEffect, useState } from 'preact/hooks';
import type { Book, Chapter, LlmSettings } from '../types/models';
import {
  answerReading,
  buildBm25Index,
  searchBm25,
  type Bm25Index,
  type ChatMessage,
} from '../core/aiService';
import { getAiHistory, putAiHistory } from '../storage/db';

interface AiReaderModalProps {
  open: boolean;
  book: Book | null;
  chapters: readonly Chapter[];
  llm: LlmSettings;
  onClose: () => void;
}

interface DocRef {
  text: string;
  chapterIndex: number;
  chapterTitle: string;
}

export function AiReaderModal({ open, book, chapters, llm, onClose }: AiReaderModalProps) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const [store, setStore] = useState<{ docs: DocRef[]; index: Bm25Index } | null>(null);

  useEffect(() => {
    if (!open || !book) return;
    const docs: DocRef[] = [];
    for (let ci = 0; ci < chapters.length; ci += 1) {
      const chapter = chapters[ci];
      for (const line of chapter.lines) {
        if (!line.skip && line.text.trim()) {
          docs.push({ text: line.text, chapterIndex: ci, chapterTitle: chapter.title });
        }
      }
    }
    setStore({ docs, index: buildBm25Index(docs.map((d) => d.text)) });
    setAnswer('');
    setQuestion('');
    void getAiHistory(book.id).then((record) => {
      if (record?.messages) setHistory(record.messages.map((m) => ({ role: m.role, content: m.content })));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, book?.id]);

  const ask = async (): Promise<void> => {
    const q = question.trim();
    if (!q || !store || busy) return;
    setBusy(true);
    try {
      const hits = searchBm25(store.index, q, 8);
      const blocks = hits.map((hit) => {
        const doc = store.docs[hit.index];
        return `第 ${doc.chapterIndex + 1} 章《${doc.chapterTitle}》\n${doc.text}`;
      });
      const result = await answerReading(llm, q, blocks, history);
      setAnswer(result);
      const next = [
        ...history,
        { role: 'user' as const, content: q },
        { role: 'assistant' as const, content: result },
      ];
      setHistory(next);
      if (book) {
        await putAiHistory({
          bookId: book.id,
          messages: next
            .filter((m) => m.role !== 'system')
            .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.content })),
          updatedAt: Date.now(),
        });
      }
    } catch (error) {
      setAnswer(error instanceof Error ? error.message : 'AI 阅读失败');
    } finally {
      setBusy(false);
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
