import { useEffect, useState } from 'preact/hooks';
import { idleCacheProgress, startIdleCache, stopIdleCache, type IdleCacheInput } from '../state/idleCache';

interface IdleCacheDialogProps extends IdleCacheInput {
  activeIndex: number;
  onClose: () => void;
}

export function IdleCacheDialog({ activeIndex, onClose, ...input }: IdleCacheDialogProps) {
  const [progress, setProgress] = useState(idleCacheProgress.get);
  const [showResult, setShowResult] = useState(
    () => progress?.status === 'running' || progress?.bookId === input.book.id,
  );
  const [first, setFirst] = useState(activeIndex);
  const [last, setLast] = useState(activeIndex);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now);
  const cooldownUntil = progress?.cooldownUntil ?? 0;

  useEffect(() => {
    const sync = (): void => setProgress(idleCacheProgress.get());
    const unsubscribe = idleCacheProgress.subscribe(sync);
    sync();
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!cooldownUntil) return;
    setNow(Date.now());
    const ticker = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(ticker);
  }, [cooldownUntil]);

  const start = (): void => {
    try {
      startIdleCache({ ...input, chapters: input.chapters.slice(first, last + 1) });
      setError('');
      setShowResult(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法开始缓存');
    }
  };

  const running = progress?.status === 'running';
  const result = running || showResult ? progress : null;
  const complete = result ? result.ready + result.offline : 0;
  const percent = result?.total ? Math.round((complete / result.total) * 100) : 0;
  const cooldownSec = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));

  return (
    <div class="scrim" role="presentation" onClick={onClose}>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="idle-cache-title"
        onClick={(event) => event.stopPropagation()}>
        <h2 class="modal__title" id="idle-cache-title">闲时缓存</h2>
        {result ? (
          <div class="modal__body stack">
            <p>{result.bookTitle} · 第 {result.chapterNumber}/{result.chapterCount} 个所选章节</p>
            <p>{result.chapterTitle}</p>
            <div role="progressbar" aria-label="章节音频处理进度" aria-valuenow={percent}>
              <div class="progress"><span class="progress__fill" style={{ width: `${percent}%` }} /></div>
            </div>
            <p>音频已就绪 {result.ready}/{result.total} 句 · 复用已有缓存 {result.hits} 句</p>
            {result.offline > 0 ? <p>系统语音 {result.offline} 句，将在播放时朗读。</p> : null}
            {cooldownSec > 0 ? <p role="status">MiMo 限流冷却 {cooldownSec} 秒，结束后自动继续。</p> : null}
            {result.status === 'done' ? <p role="status">缓存完成，播放时会自动复用。</p> : null}
            {result.message ? <p role="status">{result.message}</p> : null}
          </div>
        ) : (
          <div class="modal__body stack">
            <p>按当前配音配置提前合成 MiMo 音频。任务可收起，请保持应用打开。</p>
            <div class="stack">
              <label class="field">
                <span class="field__label">起始章节</span>
                <select class="select-input" value={first} onChange={(event) => {
                  const index = Number(event.currentTarget.value);
                  setFirst(index);
                  if (index > last) setLast(index);
                }}>
                  {input.chapters.map((chapter, index) => (
                    <option key={chapter.id} value={index}>{chapter.title}</option>
                  ))}
                </select>
              </label>
              <label class="field">
                <span class="field__label">结束章节</span>
                <select class="select-input" value={last} onChange={(event) => setLast(Number(event.currentTarget.value))}>
                  {input.chapters.slice(first).map((chapter, index) => (
                    <option key={chapter.id} value={first + index}>{chapter.title}</option>
                  ))}
                </select>
              </label>
            </div>
            <p>共 {last - first + 1} 章。开始播放会停止任务，已缓存的音频会保留。</p>
            {error ? <p role="alert">{error}</p> : null}
          </div>
        )}
        <div class="modal__actions">
          <button type="button" class="btn btn--ghost btn--sm" onClick={onClose}>{running ? '收起' : '关闭'}</button>
          {running ? (
            <button type="button" class="btn btn--danger btn--sm" onClick={() => void stopIdleCache()}>停止缓存</button>
          ) : result ? (
            <button type="button" class="btn btn--primary btn--sm" onClick={() => setShowResult(false)}>选择章节</button>
          ) : (
            <button type="button" class="btn btn--primary btn--sm" onClick={start}>开始缓存</button>
          )}
        </div>
      </div>
    </div>
  );
}
