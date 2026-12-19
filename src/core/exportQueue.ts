type Release = () => Promise<void>;

/** Serialize cancellation cleanup and a subsequent export. Sharing need not hold the cache. */
export function exportQueue() {
  let tail = Promise.resolve();
  return async <T>(acquire: () => Promise<Release>, work: (release: Release) => Promise<T>): Promise<T> => {
    const prev = tail;
    let unlock!: () => void;
    tail = new Promise<void>(resolve => { unlock = resolve; });
    await prev;
    try {
      const end = await acquire();
      let finished: Promise<void> | undefined;
      const release = () => finished ??= end();
      try { return await work(release); }
      finally { await release(); }
    } finally { unlock(); }
  };
}
export const runExport = exportQueue();

export function formatTaskRate(done: number, total: number, elapsedMs: number): string {
  if (done <= 0 || elapsedMs < 1000 || done >= total) return '';
  const remaining = Math.ceil((total - done) * elapsedMs / done / 1000);
  return ' · ' + (done * 60000 / elapsedMs).toFixed(1) + ' 句/分 · 预计剩余 ' +
    (remaining < 60 ? remaining + ' 秒' : Math.ceil(remaining / 60) + ' 分钟');
}
