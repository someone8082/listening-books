/**
 * V2.0 M2 用量与费用统计（纯 TypeScript，本地记录，本机内存 + localStorage）
 *
 * 只做估算，不接任何计费接口；明确标注账单免责说明。
 */

export type UsageKind = 'llm' | 'tts' | 'test' | 'other';

export interface UsageRecord {
  at: number;
  providerId: string;
  modelName: string;
  kind: UsageKind;
  success: boolean;
  retries?: number;
  promptTokens?: number;
  completionTokens?: number;
  cacheHit?: boolean;
  /** 单位：美元（仅估算） */
  estimatedCostUsd?: number;
}

export interface UsageSummary {
  requests: number;
  success: number;
  failed: number;
  retries: number;
  promptTokens: number;
  completionTokens: number;
  cacheHits: number;
  cacheMisses: number;
  cacheHitRate: number;
  estimatedCostUsd: number;
}

const STORAGE_KEY = 'qinggu_tts_usage_v1';
const MAX_RECORDS = 5000;

let memoryRecords: UsageRecord[] = [];
let loaded = false;

function hasStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined';
  } catch {
    return false;
  }
}

function load(): UsageRecord[] {
  if (loaded) return memoryRecords;
  loaded = true;
  if (!hasStorage()) return memoryRecords;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) memoryRecords = parsed as UsageRecord[];
    }
  } catch {
    memoryRecords = [];
  }
  return memoryRecords;
}

function persist(): void {
  if (!hasStorage()) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(memoryRecords.slice(-MAX_RECORDS)));
  } catch {
    // 配额不足：不破坏内存记录
  }
}

export function recordUsage(record: UsageRecord): void {
  const list = load();
  list.push(record);
  if (list.length > MAX_RECORDS) list.splice(0, list.length - MAX_RECORDS);
  persist();
}

export function getUsageRecords(): UsageRecord[] {
  return [...load()];
}

export function clearUsageRecords(): void {
  memoryRecords = [];
  loaded = true;
  persist();
}

/** 只重置内存缓存（仅测试用） */
export function resetUsageStatsForTest(): void {
  memoryRecords = [];
  loaded = false;
}

export function summarizeUsage(records: readonly UsageRecord[]): UsageSummary {
  let success = 0;
  let failed = 0;
  let retries = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let cost = 0;
  for (const record of records) {
    if (record.success) success += 1;
    else failed += 1;
    retries += record.retries ?? 0;
    promptTokens += record.promptTokens ?? 0;
    completionTokens += record.completionTokens ?? 0;
    if (record.cacheHit === true) cacheHits += 1;
    if (record.cacheHit === false) cacheMisses += 1;
    cost += record.estimatedCostUsd ?? 0;
  }
  const lookupTotal = cacheHits + cacheMisses;
  return {
    requests: records.length,
    success,
    failed,
    retries,
    promptTokens,
    completionTokens,
    cacheHits,
    cacheMisses,
    cacheHitRate: lookupTotal === 0 ? 0 : cacheHits / lookupTotal,
    estimatedCostUsd: cost,
  };
}

/** 按公开单价估算（仅当 pricing 明确时才计算；未知一律 0，不臆造费用） */
export function estimateCostUsd(
  promptTokens: number,
  completionTokens: number,
  pricing?: { inputPerMillion?: number; outputPerMillion?: number },
): number {
  if (!pricing) return 0;
  const input = (promptTokens / 1_000_000) * (pricing.inputPerMillion ?? 0);
  const output = (completionTokens / 1_000_000) * (pricing.outputPerMillion ?? 0);
  return Math.round((input + output) * 1_000_000) / 1_000_000;
}

export const USAGE_DISCLAIMER =
  '费用为按公开费率的本地估算，仅作参考，不代表供应商实际账单；请以服务商账单为准。零价格表示按已核验的限时免费/本机免费政策估算。';
