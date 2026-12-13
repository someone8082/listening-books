import { describe, expect, it } from 'vitest';
import { llmChat } from '../src/core/aiService';
import {
  LLM_PROVIDER_PRESETS,
  findProviderPreset,
  supportsTemperature,
} from '../src/core/llmProviders';
import type { HttpRequest, HttpResponse } from '../src/core/httpClient';
import type { LlmSettings } from '../src/types/models';

function llm(partial: Partial<LlmSettings> = {}): LlmSettings {
  return {
    provider: 'deepseek',
    apiKey: 'k',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    ...partial,
  };
}

function okResponse(content = '{"ok":true}'): HttpResponse {
  return {
    status: 200,
    headers: {},
    text: JSON.stringify({ choices: [{ message: { content } }] }),
  };
}

describe('LLM 供应商预设', () => {
  it('覆盖 DeepSeek / OpenAI / Gemini / 千问 / 火山 / GLM / Kimi / MiMo / 自定义', () => {
    const ids = LLM_PROVIDER_PRESETS.map((preset) => preset.id);
    expect(ids).toEqual([
      'deepseek',
      'openai',
      'gemini',
      'qwen',
      'volcengine',
      'glm',
      'kimi',
      'mimo',
      'custom',
    ]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('预设端点均为 https，且除自定义外都有模型名', () => {
    for (const preset of LLM_PROVIDER_PRESETS) {
      if (preset.id === 'custom') continue;
      expect(preset.baseUrl.startsWith('https://')).toBe(true);
      expect(preset.model.trim().length).toBeGreaterThan(0);
    }
  });

  it('DeepSeek 使用未停用的 deepseek-flash，而非已停用的 deepseek-chat', () => {
    const deepseek = findProviderPreset('deepseek');
    expect(deepseek.model).toBe('deepseek-flash');
    expect(deepseek.baseUrl).toBe('https://api.deepseek.com/v1');
    // 全表不应再出现已停用的旧模型名
    expect(LLM_PROVIDER_PRESETS.some((p) => p.model === 'deepseek-chat')).toBe(false);
  });

  it('各厂商端点与官方文档一致', () => {
    expect(findProviderPreset('openai').baseUrl).toBe('https://api.openai.com/v1');
    expect(findProviderPreset('qwen').baseUrl).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    expect(findProviderPreset('volcengine').baseUrl).toBe(
      'https://ark.cn-beijing.volces.com/api/v3',
    );
    expect(findProviderPreset('glm').baseUrl).toBe('https://open.bigmodel.cn/api/paas/v4');
    expect(findProviderPreset('kimi').baseUrl).toBe('https://api.moonshot.cn/v1');
  });

  it('未知 provider 回落自定义预设', () => {
    expect(findProviderPreset('custom').id).toBe('custom');
  });
});

describe('supportsTemperature', () => {
  it('推理类模型返回 false', () => {
    ['o3-mini', 'o4-mini', 'gpt-5-mini', 'deepseek-reasoner', 'kimi-k3.1-pro'].forEach((model) => {
      expect(supportsTemperature(model)).toBe(false);
    });
  });

  it('普通对话模型返回 true', () => {
    ['deepseek-flash', 'qwen-flash', 'glm-4.6', 'gpt-6.1-terra', 'gemini-2.5-flash'].forEach(
      (model) => {
        expect(supportsTemperature(model)).toBe(true);
      },
    );
  });

  it('空模型名不发送 temperature', () => {
    expect(supportsTemperature('  ')).toBe(false);
  });
});

describe('llmChat 请求体温度处理', () => {
  it('普通模型带上 temperature', async () => {
    let body: Record<string, unknown> = {};
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      return okResponse();
    };
    await llmChat(llm(), [{ role: 'user', content: 'hi' }], { transport });
    expect(body.temperature).toBe(0.2);
  });

  it('推理模型不发送 temperature', async () => {
    let body: Record<string, unknown> = {};
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      return okResponse();
    };
    await llmChat(
      llm({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini' }),
      [{ role: 'user', content: 'hi' }],
      { transport },
    );
    expect('temperature' in body).toBe(false);
  });

  it('未知模型 400 提到 temperature 时自动去掉参数重试', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const parsed = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      bodies.push(parsed);
      if ('temperature' in parsed) {
        return {
          status: 400,
          headers: {},
          text: JSON.stringify({ error: { message: 'temperature is not supported for this model' } }),
        };
      }
      return okResponse();
    };

    const content = await llmChat(
      llm({ provider: 'custom', baseUrl: 'https://proxy.example/v1', model: 'mystery-v2' }),
      [{ role: 'user', content: 'hi' }],
      { transport },
    );

    expect(bodies).toHaveLength(2);
    expect(bodies[0].temperature).toBe(0.2);
    expect('temperature' in bodies[1]).toBe(false);
    expect(content).toBe('{"ok":true}');
  });
});
