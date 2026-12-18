/**
 * 轻量级、可长期复用的前端性能诊断模块（RC2 §9）。
 *
 * 设计约束：
 * - 单调时间（performance.now()）采样，支持区分前台活跃阻塞与正常后台挂起/休眠，防止误报；
 * - 有界环形缓冲区（零高频落盘、低内存占用、无第三方依赖、零新增权限）；
 * - 严格脱敏，绝不记录 API Key、私人音频或完整小说正文；
 * - 统一分级：>100ms 关注、>250ms 明显延迟、>500ms 严重卡顿、>1000ms 界面阻塞、>3000ms 严重冻结。
 */

export type PerfPageContext = 'main' | 'annotation_worker';

export type PerfCategory =
  | 'idb'
  | 'chapter_refresh'
  | 'character_refresh'
  | 'disambiguation'
  | 'backup'
  | 'native_bridge'
  | 'ai_parse'
  | 'ui';

export type PerfSeverity = 'ok' | 'attention' | 'noticeable' | 'severe' | 'block' | 'freeze';

export interface PerfSlowSpan {
  traceId: string;
  at: number;
  category: PerfCategory;
  name: string;
  durationMs: number;
  severity: PerfSeverity;
  page: PerfPageContext;
  meta?: Record<string, string | number | boolean>;
}

export interface PerfCategoryStats {
  count: number;
  totalMs: number;
  maxMs: number;
  over100ms: number;
  over500ms: number;
  over1000ms: number;
}

export interface PerfSummarySnapshot {
  page: PerfPageContext;
  visibility: string;
  uptimeSec: number;
  eventLoopLag: {
    samples: number;
    maxMs: number;
    p95Ms: number;
    p99Ms: number;
    over100ms: number;
    over250ms: number;
    over500ms: number;
    over1000ms: number;
    over3000ms: number;
    skippedBackgroundResumes: number;
  };
  longTasks: {
    supported: boolean;
    count: number;
    maxMs: number;
    totalMs: number;
  };
  categories: Partial<Record<PerfCategory, PerfCategoryStats>>;
  recentSlowSpans: PerfSlowSpan[];
  jsHeapMB?: {
    used: number;
    total: number;
    limit: number;
  };
}

const LAG_INTERVAL_MS = 500;
const MAX_LAG_SAMPLES = 240;
const MAX_SLOW_SPANS = 60;
const SLOW_SPAN_RECORD_THRESHOLD_MS = 50;

let pageContext: PerfPageContext = 'main';
let startedAtMonotonic = nowMs();
let traceSeq = 0;
let lagTimer: ReturnType<typeof setInterval> | null = null;
let lastLagTickMonotonic = 0;
let monitorStarted = false;
let skippedBackgroundResumes = 0;

let lagSampleCount = 0;
let lagMaxMs = 0;
let lagOver100 = 0;
let lagOver250 = 0;
let lagOver500 = 0;
let lagOver1000 = 0;
let lagOver3000 = 0;
const lagSamplesRing: number[] = [];

let longTaskSupported = false;
let longTaskCount = 0;
let longTaskMaxMs = 0;
let longTaskTotalMs = 0;
let longTaskObserver: PerformanceObserver | null = null;

const categoryMap = new Map<PerfCategory, PerfCategoryStats>();
const slowSpansRing: PerfSlowSpan[] = [];
let visibilityListenerAttached = false;

export function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function nextPerfTraceId(prefix = 'pf'): string {
  traceSeq += 1;
  return `${prefix}-${traceSeq}`;
}

export function classifyPerfSeverity(durationMs: number): PerfSeverity {
  if (durationMs >= 3000) return 'freeze';
  if (durationMs >= 1000) return 'block';
  if (durationMs >= 500) return 'severe';
  if (durationMs >= 250) return 'noticeable';
  if (durationMs >= 100) return 'attention';
  return 'ok';
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function onVisibilityChange(): void {
  if (!isDocumentHidden()) {
    // 回到前台时重置基线，防止把后台挂起/锁屏时间误判为事件循环冻结
    lastLagTickMonotonic = nowMs();
    skippedBackgroundResumes += 1;
  }
}

export function recordEventLoopLagSample(lagMs: number): void {
  const safe = Math.max(0, Math.round(lagMs * 10) / 10);
  lagSampleCount += 1;
  if (safe > lagMaxMs) lagMaxMs = safe;
  if (safe >= 100) lagOver100 += 1;
  if (safe >= 250) lagOver250 += 1;
  if (safe >= 500) lagOver500 += 1;
  if (safe >= 1000) lagOver1000 += 1;
  if (safe >= 3000) lagOver3000 += 1;
  lagSamplesRing.push(safe);
  if (lagSamplesRing.length > MAX_LAG_SAMPLES) {
    lagSamplesRing.splice(0, lagSamplesRing.length - MAX_LAG_SAMPLES);
  }
}

export function startPerfMonitor(context: PerfPageContext = 'main'): void {
  pageContext = context;
  if (monitorStarted) return;
  monitorStarted = true;
  startedAtMonotonic = nowMs();
  lastLagTickMonotonic = startedAtMonotonic;

  if (typeof document !== 'undefined' && !visibilityListenerAttached) {
    document.addEventListener('visibilitychange', onVisibilityChange);
    visibilityListenerAttached = true;
  }

  if (typeof setInterval === 'function' && typeof window !== 'undefined') {
    lagTimer = setInterval(() => {
      const now = nowMs();
      if (isDocumentHidden()) {
        // 页面处于后台时仅刷新基线，不计入前台事件循环阻塞
        lastLagTickMonotonic = now;
        return;
      }
      const expected = lastLagTickMonotonic + LAG_INTERVAL_MS;
      const lag = Math.max(0, now - expected);
      lastLagTickMonotonic = now;
      recordEventLoopLagSample(lag);
    }, LAG_INTERVAL_MS);
    if (typeof (lagTimer as unknown as { unref?: () => void })?.unref === 'function') {
      (lagTimer as unknown as { unref: () => void }).unref();
    }
  }

  if (typeof PerformanceObserver !== 'undefined') {
    try {
      const supported = (PerformanceObserver as unknown as { supportedEntryTypes?: string[] })
        .supportedEntryTypes;
      if (!supported || supported.includes('longtask')) {
        longTaskObserver = new PerformanceObserver((list) => {
          if (isDocumentHidden()) return;
          for (const entry of list.getEntries()) {
            const dur = Math.round(entry.duration * 10) / 10;
            longTaskCount += 1;
            longTaskTotalMs = Math.round((longTaskTotalMs + dur) * 10) / 10;
            if (dur > longTaskMaxMs) longTaskMaxMs = dur;
          }
        });
        longTaskObserver.observe({ entryTypes: ['longtask'] });
        longTaskSupported = true;
      }
    } catch {
      longTaskSupported = false;
    }
  }
}

export function stopPerfMonitor(): void {
  if (lagTimer !== null) {
    clearInterval(lagTimer);
    lagTimer = null;
  }
  if (longTaskObserver) {
    try {
      longTaskObserver.disconnect();
    } catch {
      // ignore
    }
    longTaskObserver = null;
  }
  if (typeof document !== 'undefined' && visibilityListenerAttached) {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    visibilityListenerAttached = false;
  }
  monitorStarted = false;
}

export function recordPerfSpan(
  category: PerfCategory,
  name: string,
  durationMs: number,
  meta?: Record<string, string | number | boolean>,
  traceId?: string,
): PerfSeverity {
  const safeDur = Math.max(0, Math.round(durationMs * 10) / 10);
  const severity = classifyPerfSeverity(safeDur);
  let stats = categoryMap.get(category);
  if (!stats) {
    stats = { count: 0, totalMs: 0, maxMs: 0, over100ms: 0, over500ms: 0, over1000ms: 0 };
    categoryMap.set(category, stats);
  }
  stats.count += 1;
  stats.totalMs = Math.round((stats.totalMs + safeDur) * 10) / 10;
  if (safeDur > stats.maxMs) stats.maxMs = safeDur;
  if (safeDur >= 100) stats.over100ms += 1;
  if (safeDur >= 500) stats.over500ms += 1;
  if (safeDur >= 1000) stats.over1000ms += 1;

  if (safeDur >= SLOW_SPAN_RECORD_THRESHOLD_MS) {
    slowSpansRing.push({
      traceId: traceId ?? nextPerfTraceId(category.slice(0, 2)),
      at: Date.now(),
      category,
      name,
      durationMs: safeDur,
      severity,
      page: pageContext,
      ...(meta ? { meta } : {}),
    });
    if (slowSpansRing.length > MAX_SLOW_SPANS) {
      slowSpansRing.splice(0, slowSpansRing.length - MAX_SLOW_SPANS);
    }
  }
  return severity;
}

export async function measurePerfAsync<T>(
  category: PerfCategory,
  name: string,
  fn: (traceId: string) => Promise<T>,
  meta?: Record<string, string | number | boolean>,
): Promise<T> {
  const traceId = nextPerfTraceId(category.slice(0, 2));
  const t0 = nowMs();
  try {
    return await fn(traceId);
  } finally {
    recordPerfSpan(category, name, nowMs() - t0, meta, traceId);
  }
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

export function getPerfSummary(): PerfSummarySnapshot {
  const sortedLags = [...lagSamplesRing].sort((a, b) => a - b);
  const categories: Partial<Record<PerfCategory, PerfCategoryStats>> = {};
  for (const [k, v] of categoryMap.entries()) {
    categories[k] = { ...v };
  }
  const mem = (performance as unknown as {
    memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number };
  })?.memory;
  return {
    page: pageContext,
    visibility: typeof document !== 'undefined' ? document.visibilityState : 'unknown',
    uptimeSec: Math.max(0, Math.round((nowMs() - startedAtMonotonic) / 1000)),
    eventLoopLag: {
      samples: lagSampleCount,
      maxMs: lagMaxMs,
      p95Ms: percentile(sortedLags, 0.95),
      p99Ms: percentile(sortedLags, 0.99),
      over100ms: lagOver100,
      over250ms: lagOver250,
      over500ms: lagOver500,
      over1000ms: lagOver1000,
      over3000ms: lagOver3000,
      skippedBackgroundResumes,
    },
    longTasks: {
      supported: longTaskSupported,
      count: longTaskCount,
      maxMs: longTaskMaxMs,
      totalMs: longTaskTotalMs,
    },
    categories,
    recentSlowSpans: slowSpansRing.slice(-20),
    ...(mem
      ? {
          jsHeapMB: {
            used: Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 100) / 100,
            total: Math.round((mem.totalJSHeapSize / (1024 * 1024)) * 100) / 100,
            limit: Math.round((mem.jsHeapSizeLimit / (1024 * 1024)) * 100) / 100,
          },
        }
      : {}),
  };
}

export function resetPerfMonitorForTest(): void {
  stopPerfMonitor();
  pageContext = 'main';
  startedAtMonotonic = nowMs();
  traceSeq = 0;
  skippedBackgroundResumes = 0;
  lagSampleCount = 0;
  lagMaxMs = 0;
  lagOver100 = 0;
  lagOver250 = 0;
  lagOver500 = 0;
  lagOver1000 = 0;
  lagOver3000 = 0;
  lagSamplesRing.length = 0;
  longTaskCount = 0;
  longTaskMaxMs = 0;
  longTaskTotalMs = 0;
  categoryMap.clear();
  slowSpansRing.length = 0;
}
