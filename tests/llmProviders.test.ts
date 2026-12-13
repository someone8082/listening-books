import { beforeEach, describe, expect, it } from 'vitest';
import { annotateChapter, llmChat, resetLlmCapabilitiesForTest } from '../src/core/aiService';
import {
  LLM_PROVIDER_PRESETS,
  findProviderPreset,
  supportsTemperature,
} from '../src/core/llmProviders';
import type { HttpRequest, HttpResponse } from '../src/core/httpClient';
import type { LlmSettings } from '../src/types/models';

beforeEach(() => {
  resetLlmCapabilitiesForTest();
});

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

  it('Gemini 预设使用未退役的 gemini-3.5-flash-lite', () => {
    expect(findProviderPreset('gemini').model).toBe('gemini-3.5-flash-lite');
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

describe('批量标注的参数能力记忆', () => {
  it('同一端点+模型只探测一次 temperature，后续批次不再重复失败', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as {
        messages: Array<{ role: string; content: string }>;
        temperature?: number;
      };
      bodies.push(body as unknown as Record<string, unknown>);
      if ('temperature' in body) {
        return {
          status: 400,
          headers: {},
          text: JSON.stringify({ error: { message: 'temperature is not supported' } }),
        };
      }
      const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const nums = [...user.matchAll(/^(\d{3}):/gm)].map((m) => Number(m[1]));
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  characters: [],
                  lines: nums.map((i) => ({ i, speaker: '旁白' })),
                }),
              },
            },
          ],
        }),
      };
    };

    const lines = Array.from({ length: 200 }, (_, i) => `第${i}句内容`);
    await annotateChapter(llm(), { lines, knownNames: [], detailedDirecting: false }, { transport });

    // 3 批标注：仅第 1 批多一次温度探测 = 4 次请求（修复前为 6 次）
    expect(bodies).toHaveLength(4);
    expect(bodies.filter((body) => 'temperature' in body)).toHaveLength(1);
  });
});

describe('参数降级缓存的边界', () => {
  const messages = [{ role: 'user' as const, content: 'hi' }];

  it('上下文超长等无关 400 不会关闭后续请求的 JSON 模式', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let failOnce = true;
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      bodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
      if (failOnce) {
        failOnce = false;
        return {
          status: 400,
          headers: {},
          text: JSON.stringify({ error: { message: 'maximum context length exceeded' } }),
        };
      }
      return okResponse();
    };

    await expect(
      llmChat(llm(), messages, { transport }, { json: true }),
    ).rejects.toThrow(/HTTP 400/);

    await llmChat(llm(), messages, { transport }, { json: true });
    expect(bodies).toHaveLength(2);
    expect('response_format' in bodies[1]).toBe(true);
  });

  it('确认供应商拒绝 response_format 且重试成功后，才记住并省略', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      bodies.push(body);
      if ('response_format' in body) {
        return {
          status: 400,
          headers: {},
          text: JSON.stringify({ error: { message: 'response_format is not supported' } }),
        };
      }
      return okResponse();
    };

    await llmChat(llm(), messages, { transport }, { json: true });
    await llmChat(llm(), messages, { transport }, { json: true });

    // 第一条：带 response_format 失败 + 降级成功；第二条：直接省略
    expect(bodies).toHaveLength(3);
    expect('response_format' in bodies[0]).toBe(true);
    expect('response_format' in bodies[1]).toBe(false);
    expect('response_format' in bodies[2]).toBe(false);
  });

  it('路径大小写不同不共享能力缓存', async () => {
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      bodies.push({ url: req.url, body });
      if (req.url.includes('/TeamA/') && 'response_format' in body) {
        return {
          status: 400,
          headers: {},
          text: JSON.stringify({ error: { message: 'response_format is not supported' } }),
        };
      }
      return okResponse();
    };

    const teamA = llm({ provider: 'custom', baseUrl: 'https://proxy.example/TeamA/v1', model: 'm' });
    const teamLower = llm({ provider: 'custom', baseUrl: 'https://proxy.example/teama/v1', model: 'm' });

    await llmChat(teamA, messages, { transport }, { json: true });
    await llmChat(teamA, messages, { transport }, { json: true });
    await llmChat(teamLower, messages, { transport }, { json: true });

    const teamABody = bodies.filter((entry) => entry.url.includes('/TeamA/'));
    const lowerBody = bodies.filter((entry) => entry.url.includes('/teama/'));
    // TeamA 第一次失败后重试 + 第二次省略 response_format
    expect(teamABody).toHaveLength(3);
    expect('response_format' in teamABody[2]?.body).toBe(false);
    // 另一条路由不受影响，仍带 response_format
    expect(lowerBody).toHaveLength(1);
    expect('response_format' in (lowerBody[0]?.body ?? {})).toBe(true);
  });
});

describe('结构化错误字段与能力缓存键', () => {
  const messages = [{ role: 'user' as const, content: 'hi' }];

  /** 只给出 error.param、消息里不出现参数名的错误体（部分兼容网关的写法） */
  function paramOnlyError(param: string, code = 'unsupported_parameter'): HttpResponse {
    return {
      status: 400,
      headers: {},
      text: JSON.stringify({
        error: { message: '当前模型不支持该参数', type: 'invalid_request_error', param, code },
      }),
    };
  }

  it('参数名只在 error.param 时也会降级 response_format', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      bodies.push(body);
      return 'response_format' in body ? paramOnlyError('response_format') : okResponse();
    };

    await expect(llmChat(llm(), messages, { transport }, { json: true })).resolves.toBe('{"ok":true}');

    // 第一次被拒 + 降级重试成功
    expect(bodies).toHaveLength(2);
    expect('response_format' in bodies[0]!).toBe(true);
    expect('response_format' in bodies[1]!).toBe(false);
  });

  it('参数名只在 error.param 时也会降级 temperature，并记住结论', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      bodies.push(body);
      return 'temperature' in body ? paramOnlyError('temperature') : okResponse();
    };

    await llmChat(llm(), messages, { transport });
    await llmChat(llm(), messages, { transport });

    // 第二次直接不带 temperature；总计 1 次探测 + 2 次成功
    expect(bodies).toHaveLength(3);
    expect(bodies.filter((body) => 'temperature' in body)).toHaveLength(1);
  });

  it('泛化 code 但 param 缺失时不算「拒绝该参数」', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      bodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
      return {
        status: 400,
        headers: {},
        text: JSON.stringify({
          error: { message: 'maximum context length exceeded', code: 'unsupported_parameter' },
        }),
      };
    };

    await expect(llmChat(llm(), messages, { transport }, { json: true })).rejects.toThrow(/HTTP 400/);
    // 没有降级重试
    expect(bodies).toHaveLength(1);
  });

  it('/v1 与 /v1/chat/completions 发往同一地址，只探测一次', async () => {
    const urls: string[] = [];
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      urls.push(req.url);
      const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      bodies.push(body);
      return 'response_format' in body ? paramOnlyError('response_format') : okResponse();
    };

    await llmChat(llm({ baseUrl: 'https://proxy.example/v1' }), messages, { transport }, { json: true });
    await llmChat(
      llm({ baseUrl: 'https://proxy.example/v1/chat/completions' }),
      messages,
      { transport },
      { json: true },
    );

    // 两次请求地址一致，且只探测一次（失败 1 + 重试 1 + 第二次调用 1）
    expect(new Set(urls).size).toBe(1);
    expect(urls[0]).toBe('https://proxy.example/v1/chat/completions');
    expect(bodies).toHaveLength(3);
    expect(bodies.filter((body) => 'response_format' in body)).toHaveLength(1);
    expect('response_format' in bodies[2]!).toBe(false);
  });
});

describe('自定义网关的 detail 错误体', () => {
  const messages = [{ role: 'user' as const, content: 'hi' }];

  it('detail 字符串指向 response_format 时降级，并记住结论', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      bodies.push(body);
      return 'response_format' in body
        ? { status: 400, headers: {}, text: '{"detail":"response_format is not supported"}' }
        : okResponse();
    };

    await expect(llmChat(llm(), messages, { transport }, { json: true })).resolves.toBe('{"ok":true}');
    expect(bodies).toHaveLength(2);
    expect('response_format' in bodies[1]!).toBe(false);

    // 第二次调用直接省略（1 次探测 + 2 次成功）
    await llmChat(llm(), messages, { transport }, { json: true });
    expect(bodies).toHaveLength(3);
    expect('response_format' in bodies[2]!).toBe(false);
  });

  it('detail 对象形式同样可识别', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      bodies.push(body);
      return 'response_format' in body
        ? { status: 400, headers: {}, text: '{"detail":{"message":"json mode unsupported"}}' }
        : okResponse();
    };

    await expect(llmChat(llm(), messages, { transport }, { json: true })).resolves.toBe('{"ok":true}');
    expect(bodies).toHaveLength(2);
  });

  it('detail 文案会出现在抛出的错误信息里，而不是只有 HTTP 400', async () => {
    const transport = async (): Promise<HttpResponse> => ({
      status: 401,
      headers: {},
      text: '{"detail":"invalid api key"}',
    });

    await expect(llmChat(llm(), messages, { transport })).rejects.toThrow(/invalid api key/);
  });
});

describe('原文回退不得参与降级判定', () => {
  it('超长请求的错误体回显 response_format 时不降级，下一条短请求仍带该字段', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as { messages?: Array<{ content: string }> };
      bodies.push(body as unknown as Record<string, unknown>);
      const long = (body.messages?.[0]?.content ?? '').length > 100;
      if (long) {
        return {
          status: 400,
          headers: {},
          text: JSON.stringify({
            error: {
              message: 'maximum context length is 8192 tokens',
              code: 'context_length_exceeded',
              type: 'invalid_request_error',
            },
            // 网关把收到的请求字段一并回显：不能据此认定「不支持该参数」
            request: { response_format: { type: 'json_object' }, temperature: 0.2 },
          }),
        };
      }
      return okResponse();
    };

    await expect(
      llmChat(llm(), [{ role: 'user', content: 'x'.repeat(200) }], { transport }, { json: true }),
    ).rejects.toThrow(/HTTP 400/);
    // 没有降级重试
    expect(bodies).toHaveLength(1);

    await llmChat(llm(), [{ role: 'user', content: 'short' }], { transport }, { json: true });
    expect(bodies).toHaveLength(2);
    expect('response_format' in bodies[1]!).toBe(true);
  });

  it('纯文本错误体仍按文本判断降级', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      bodies.push(body);
      return 'response_format' in body
        ? { status: 400, headers: {}, text: 'response_format is not supported' }
        : okResponse();
    };

    await expect(llmChat(llm(), [{ role: 'user', content: 'hi' }], { transport }, { json: true })).resolves.toBe(
      '{"ok":true}',
    );
    expect(bodies).toHaveLength(2);
    expect('response_format' in bodies[1]!).toBe(false);
  });

  it('detail 为数组时既不降级也不崩，界面仍显示原文', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      bodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
      return {
        status: 400,
        headers: {},
        text: JSON.stringify({
          detail: [{ loc: ['body', 'response_format'], msg: 'extra fields not permitted' }],
        }),
      };
    };

    await expect(llmChat(llm(), [{ role: 'user', content: 'hi' }], { transport }, { json: true })).rejects.toThrow(
      /response_format/,
    );
    expect(bodies).toHaveLength(1);
  });
});
