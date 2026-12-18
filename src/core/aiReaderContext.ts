/**
 * AI 阅读上下文检索器（M4，纯 TypeScript，可独立单测）
 *
 * 规则：
 * - 单独保留当前章节相关片段（即便当前章节未命中全书 BM25 前 12 名，也能稳定进入上下文）；
 * - 与全书 BM25 命中片段去重后合并，最多返回 maxBlocks 块；
 * - 严禁把整本书一次性塞进 LLM。
 */

import { searchBm25, type Bm25Index } from './aiService';

export interface ReaderDocChunk {
  text: string;
  chapterIndex: number;
  chapterTitle: string;
}

export function selectReaderContextBlocks(input: {
  docs: readonly ReaderDocChunk[];
  index: Bm25Index;
  query: string;
  currentChapterIndex: number;
  maxBlocks?: number;
  minCurrentChapterBlocks?: number;
}): ReaderDocChunk[] {
  const maxBlocks = Math.max(1, input.maxBlocks ?? 8);
  const minCurrent = Math.min(maxBlocks, Math.max(1, input.minCurrentChapterBlocks ?? 2));
  if (input.docs.length === 0) return [];

  const globalHits = searchBm25(input.index, input.query, Math.max(12, maxBlocks * 2));
  const selectedIndices: number[] = [];
  const seen = new Set<number>();

  const pushIdx = (docIdx: number): void => {
    if (docIdx < 0 || docIdx >= input.docs.length || seen.has(docIdx)) return;
    seen.add(docIdx);
    selectedIndices.push(docIdx);
  };

  // 1) 优先从全书 BM25 命中的当前章片段选入
  for (const hit of globalHits) {
    if (selectedIndices.length >= minCurrent) break;
    if (input.docs[hit.index]?.chapterIndex === input.currentChapterIndex) {
      pushIdx(hit.index);
    }
  }

  // 2) 若当前章在全书前 12 名未命中（或不足 minCurrent 块），直接从当前章自身片段补足，保证本章上下文不缺席
  if (selectedIndices.length < minCurrent) {
    const chapterDocIndices: number[] = [];
    for (let i = 0; i < input.docs.length; i += 1) {
      if (input.docs[i].chapterIndex === input.currentChapterIndex) {
        chapterDocIndices.push(i);
      }
    }
    // 对当前章内部按查询词简单打分，优先命中提问词的段落；无命中则取当前章开篇片段
    const queryChars = [...new Set(input.query.replace(/\s+/g, '').split('').filter(Boolean))];
    const scoredChapterDocs = chapterDocIndices
      .map((docIdx) => {
        const text = input.docs[docIdx].text;
        let overlap = 0;
        for (const ch of queryChars) {
          if (text.includes(ch)) overlap += 1;
        }
        return { docIdx, overlap };
      })
      .sort((a, b) => b.overlap - a.overlap || a.docIdx - b.docIdx);

    for (const item of scoredChapterDocs) {
      if (selectedIndices.length >= minCurrent) break;
      pushIdx(item.docIdx);
    }
  }

  // 3) 结合全书 BM25 命中去重补齐至 maxBlocks
  for (const hit of globalHits) {
    if (selectedIndices.length >= maxBlocks) break;
    pushIdx(hit.index);
  }

  return selectedIndices.map((idx) => input.docs[idx]);
}
