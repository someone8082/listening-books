import { describe, expect, it } from 'vitest';
import { estimateCostUsd, summarizeUsage, type UsageRecord } from '../src/core/usageStats';
import { BACKUP_FORMAT, BACKUP_VERSION, BACKUP_VERSION_V2, inspectBackupFile } from '../src/core/backup';

describe('V2.0 用量与费用统计', () => {
  const records: UsageRecord[] = [
    { at: 1, providerId: 'p', modelName: 'm', kind: 'tts', success: true, retries: 1, promptTokens: 100, completionTokens: 50, cacheHit: false },
    { at: 2, providerId: 'p', modelName: 'm', kind: 'tts', success: false, retries: 2, cacheHit: true },
    { at: 3, providerId: 'p', modelName: 'm', kind: 'llm', success: true, promptTokens: 10, completionTokens: 5, cacheHit: true },
  ];

  it('汇总请求数 / 成功失败 / 重试 / Token / 缓存命中率 / 估算费用', () => {
    const summary = summarizeUsage(records);
    expect(summary.requests).toBe(3);
    expect(summary.success).toBe(2);
    expect(summary.failed).toBe(1);
    expect(summary.retries).toBe(3);
    expect(summary.promptTokens).toBe(110);
    expect(summary.completionTokens).toBe(55);
    expect(summary.cacheHits).toBe(2);
    expect(summary.cacheMisses).toBe(1);
    expect(summary.cacheHitRate).toBeCloseTo(2 / 3, 5);
  });

  it('estimateCostUsd 只在给出公开费率时计算，未知返回 0', () => {
    expect(estimateCostUsd(1_000_000, 0)).toBe(0);
    expect(estimateCostUsd(1_000_000, 0, { inputPerMillion: 1 })).toBe(1);
  });
});

describe('V2.0 手动备份 formatVersion 2（兼容 v1）', () => {
  it('BACKUP_VERSION_V2 = 2 且 inspect 同时接受 v1 与 v2 信封', () => {
    expect(BACKUP_VERSION_V2).toBe(2);
    const v1 = JSON.stringify({ format: BACKUP_FORMAT, version: BACKUP_VERSION, encrypted: false, includesApiKeys: false, exportedAt: 1 });
    const v2 = JSON.stringify({ format: BACKUP_FORMAT, version: BACKUP_VERSION_V2, encrypted: true, includesApiKeys: true, exportedAt: 1 });
    expect(inspectBackupFile(v1).encrypted).toBe(false);
    expect(inspectBackupFile(v2).encrypted).toBe(true);
  });

  it('拒绝不支持的版本', () => {
    const v99 = JSON.stringify({ format: BACKUP_FORMAT, version: 99, encrypted: false });
    expect(() => inspectBackupFile(v99)).toThrow();
  });
});
