/**
 * LLM 供应商预设与能力判断
 *
 * 约定：
 * - 所有供应商都走 OpenAI 兼容 `/chat/completions` + Bearer 鉴权
 * - 端点与模型名只是「一键预填」，用户可在设置页改成对应地域/工作空间的地址
 * - 模型名会随厂商迭代下线，这里只保证是当前官方文档给出的可用标识
 */

import type { LlmProvider } from '../types/models';

export interface LlmProviderPreset {
  id: LlmProvider;
  label: string;
  baseUrl: string;
  model: string;
  /** 设置页展示的补充说明（地域/工作空间等） */
  hint?: string;
}

export const LLM_PROVIDER_PRESETS: ReadonlyArray<LlmProviderPreset> = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-6.1-terra',
    hint: '模型名以账号可用列表为准，可改成 gpt-6.1-sol',
  },
  {
    id: 'gemini',
    label: 'Gemini(兼容)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    // gemini-2.5-flash 自 2026-12-01 起自动转发到 flash-lite，预设直接用新模型
    model: 'gemini-3.5-flash-lite',
  },
  {
    id: 'qwen',
    label: '通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-flash',
    hint: '如使用专属工作空间，请换成对应地域的 {WorkspaceId}.cn-beijing.maas.aliyuncs.com',
  },
  {
    id: 'volcengine',
    label: '火山引擎',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'doubao-seed-2-1-pro-260915',
    hint: '模型名可替换为方舟控制台里的推理接入点 ID',
  },
  {
    id: 'glm',
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.6',
  },
  {
    id: 'kimi',
    label: 'Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'kimi-k3.1-pro',
    hint: '海外账号请改用 https://api.moonshot.ai/v1',
  },
  {
    id: 'mimo',
    label: 'MiMo LLM',
    baseUrl: 'https://api.xiaomimimo.com/v1',
    model: 'mimo-v2.6-flash',
  },
  { id: 'custom', label: '自定义', baseUrl: '', model: '' },
];

/**
 * 已知不接受 `temperature` 的模型族。
 *
 * 只是启发式：真正的兜底是 llmChat 收到 400 且错误正文提到 temperature 时
 * 自动去掉该参数重试一次，因此未知模型也不会因此连不上。
 */
const NO_TEMPERATURE_PATTERNS: ReadonlyArray<RegExp> = [
  /^o[1-9](?:[-.]|$)/i, // OpenAI o 系列推理模型
  /^gpt-5/i, // GPT-5 系列
  /reasoner|thinking/i, // DeepSeek R1 / QwQ / 各类思维链模型
  /^kimi-k3/i, // Kimi K3 始终思考，不接受自定义温度
];

export function supportsTemperature(model: string): boolean {
  const name = model.trim();
  if (!name) return false;
  return !NO_TEMPERATURE_PATTERNS.some((pattern) => pattern.test(name));
}

/** 按 id 取预设（未知返回自定义兜底） */
export function findProviderPreset(id: LlmProvider): LlmProviderPreset {
  return (
    LLM_PROVIDER_PRESETS.find((preset) => preset.id === id) ??
    (LLM_PROVIDER_PRESETS[LLM_PROVIDER_PRESETS.length - 1] as LlmProviderPreset)
  );
}
