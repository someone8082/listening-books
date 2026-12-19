/**
 * V2.0 M2 用量与费用统计二级页
 */

import { useMemo } from 'preact/hooks';
import { USAGE_DISCLAIMER, getUsageRecords, summarizeUsage } from '../../core/usageStats';
import { SettingsSubPage } from './SettingsSubPage';

export function UsageSettingsPage() {
  const summary = useMemo(() => summarizeUsage(getUsageRecords()), []);
  const percent = (value: number): string => `${Math.round(value * 1000) / 10}%`;

  return (
    <SettingsSubPage title="用量与费用统计" subtitle="请求数 · 成功/失败/重试 · Token · 缓存命中率 · 估算费用">
      <section class="settings-card" data-testid="usage-stats-section">
        <div class="stat-grid">
          <div class="stat-cell">
            <span class="stat-cell__num">{summary.requests}</span>
            <span class="stat-cell__label">请求数</span>
          </div>
          <div class="stat-cell">
            <span class="stat-cell__num">{summary.success}</span>
            <span class="stat-cell__label">成功</span>
          </div>
          <div class="stat-cell">
            <span class="stat-cell__num">{summary.failed}</span>
            <span class="stat-cell__label">失败</span>
          </div>
          <div class="stat-cell">
            <span class="stat-cell__num">{summary.retries}</span>
            <span class="stat-cell__label">重试</span>
          </div>
          <div class="stat-cell">
            <span class="stat-cell__num">{summary.promptTokens}</span>
            <span class="stat-cell__label">输入 Token</span>
          </div>
          <div class="stat-cell">
            <span class="stat-cell__num">{summary.completionTokens}</span>
            <span class="stat-cell__label">输出 Token</span>
          </div>
          <div class="stat-cell">
            <span class="stat-cell__num">{percent(summary.cacheHitRate)}</span>
            <span class="stat-cell__label">本地缓存命中率</span>
          </div>
          <div class="stat-cell">
            <span class="stat-cell__num">${summary.estimatedCostUsd.toFixed(4)}</span>
            <span class="stat-cell__label">估算费用</span>
          </div>
        </div>
      </section>
      <section class="settings-card">
        <p class="field__hint">{USAGE_DISCLAIMER}</p>
        <p class="field__hint">本地缓存命中不发起任何外部请求，不计费用。</p>
      </section>
    </SettingsSubPage>
  );
}
