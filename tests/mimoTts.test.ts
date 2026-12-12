import { describe, expect, it } from 'vitest';
import {
  MimoApiError,
  MimoRateLimitError,
  MimoTtsClient,
  buildMimoHeaders,
  buildMimoPayload,
  cleanTextForTts,
  composeAssistantContent,
  composeUserContent,
  decodeMimoAudioResponse,
} from '../src/core/mimoTts';
import {
  joinEndpoint,
  maskSensitiveHeaders,
  normalizeBaseUrl,
  parseRetryAfterSec,
  type HttpRequest,
  type HttpResponse,
} from '../src/core/httpClient';
import { bytesToBase64, encodeMonoPcmWav } from '../src/core/voiceRecorder';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type { MimoSettings } from '../src/types/models';

function makeSettings(overrides: Partial<MimoSettings> = {}): MimoSettings {
  return {
    ...DEFAULT_SETTINGS.mimo,
    apiKey: 'sk-test-mimo-key-1234',
    ...overrides,
  };
}

function makeFakeMp3Base64(): string {
  return bytesToBase64(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]));
}

describe('httpClient URL 归一化与工具', () => {
  it('自动去除结尾斜杠与重复 /chat/completions，杜绝 404 双重拼接', () => {
    expect(normalizeBaseUrl('https://api.xiaomimimo.com/v1/')).toBe('https://api.xiaomimimo.com/v1');
    expect(normalizeBaseUrl('https://token-plan-cn.xiaomimimo.com/v1/chat/completions')).toBe(
      'https://token-plan-cn.xiaomimimo.com/v1',
    );
    expect(normalizeBaseUrl('https://api.xiaomimimo.com/v1/chat/completions/')).toBe(
      'https://api.xiaomimimo.com/v1',
    );
    expect(joinEndpoint('https://api.xiaomimimo.com/v1/chat/completions', '/chat/completions')).toBe(
      'https://api.xiaomimimo.com/v1/chat/completions',
    );
  });

  it('解析 Retry-After 秒数与脱敏敏感请求头', () => {
    expect(parseRetryAfterSec('45')).toBe(45);
    expect(parseRetryAfterSec('bad')).toBeNull();
    expect(
      maskSensitiveHeaders({
        'api-key': 'tp-1234567890abcd',
        Authorization: 'Bearer sk-999999',
        'Content-Type': 'application/json',
      }),
    ).toEqual({
      'api-key': 'tp-1***abcd',
      Authorization: 'Bear***9999',
      'Content-Type': 'application/json',
    });
  });
});

describe('TTS 朗读前清洗与指令拼装', () => {
  it('清洗颜文字、伪图片后缀与残尾破折号，【】仅去括号保留正文（防吞系统流正文）', () => {
    expect(cleanTextForTts('【系统提示：任务完成】救命啊 T^T 笑死.jpg——')).toBe(
      '系统提示：任务完成救命啊 笑死',
    );
    expect(cleanTextForTts('“你怎么还没到？”她问！……')).toBe('“你怎么还没到？”她问！……');
    expect(cleanTextForTts('阿·棠说 QAQ')).toBe('阿棠说');
  });

  it('user 指令全空时兜底默认自然朗读，不传空字符串', () => {
    expect(composeUserContent({})).toBe('');
    expect(
      composeUserContent({
        roleStyle: '温柔慢速',
        directingHint: '语尾上扬',
        globalStyle: '自然清晰',
      }),
    ).toBe('温柔慢速。语尾上扬。自然清晰');
  });

  it('assistant 正文保留段首情绪标签且不重复叠加', () => {
    expect(composeAssistantContent('风吹过长街。', '(温柔)')).toBe('(温柔)风吹过长街。');
    expect(composeAssistantContent('(温柔)风吹过长街。', '(温柔)')).toBe('(温柔)风吹过长街。');
  });
});

describe('buildMimoHeaders 与 buildMimoPayload（三模型）', () => {
  it('默认使用 api-key 请求头，支持切换 Bearer', () => {
    expect(buildMimoHeaders(makeSettings())).toEqual({
      'Content-Type': 'application/json',
      'api-key': 'sk-test-mimo-key-1234',
    });
    expect(buildMimoHeaders(makeSettings({ authHeader: 'bearer' }))).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-test-mimo-key-1234',
    });
  });

  it('voiceclone 默认纯原声：不发 user 指令，仅保留 assistant 正文', () => {
    const payload = buildMimoPayload(
      {
        mode: 'mimo_clone',
        text: '灯还得有人点着。',
        styleTag: '[轻叹]',
        clonedVoice: {
          mimeType: 'audio/wav',
          base64Data: 'UklGRg==',
          defaultStyle: '沉稳磁性男声',
        },
      },
      makeSettings({ globalStyle: '' }),
    );
    expect(payload.model).toBe('mimo-v2.5-tts-voiceclone');
    expect(payload.messages).toEqual([{ role: 'assistant', content: '[轻叹]灯还得有人点着。' }]);
    expect(payload.audio).toEqual({
      format: 'mp3',
      voice: 'data:audio/wav;base64,UklGRg==',
    });
  });

  it('voiceclone 选导演场景时下发不改音色的语气指令', () => {
    const payload = buildMimoPayload(
      {
        mode: 'mimo_clone',
        text: '夜色渐深。',
        sceneMode: 'narration',
        clonedVoice: {
          mimeType: 'audio/wav',
          base64Data: 'UklGRg==',
          defaultStyle: '沉稳磁性男声',
        },
      },
      makeSettings({ globalStyle: '' }),
    );
    expect(payload.messages[0]?.role).toBe('user');
    expect(payload.messages[0]?.content).toContain('保持参考音频的原始音色特质');
    expect(payload.messages[1]?.role).toBe('assistant');
  });

  it('voiceclone 自定义场景使用填入文案', () => {
    const payload = buildMimoPayload(
      {
        mode: 'mimo_clone',
        text: '嗯。',
        sceneMode: 'custom',
        roleStyle: '压低音量，语速放慢，像在耳边说话',
        clonedVoice: {
          mimeType: 'audio/mpeg',
          base64Data: 'SUQz',
          defaultStyle: '',
        },
      },
      makeSettings({ globalStyle: '' }),
    );
    expect(payload.messages[0]?.content).toContain('像在耳边说话');
  });

  it('音色自带的默认场景会被继承（未显式覆盖时）', () => {
    const payload = buildMimoPayload(
      {
        mode: 'mimo_clone',
        text: '她抬头看了一眼。',
        clonedVoice: {
          mimeType: 'audio/wav',
          base64Data: 'UklGRg==',
          defaultStyle: '',
          styleMode: 'dialogue',
        },
      },
      makeSettings({ globalStyle: '' }),
    );
    expect(payload.messages[0]?.content).toContain('自然聊天');
  });

  it('纯原声模式忽略非空 globalStyle，仍只发 assistant', () => {
    const payload = buildMimoPayload(
      {
        mode: 'mimo_clone',
        text: '夜色渐深。',
        clonedVoice: {
          mimeType: 'audio/wav',
          base64Data: 'UklGRg==',
          defaultStyle: '',
          styleMode: 'pure',
        },
      },
      // 模拟旧 localStorage 里残留的历史默认值
      makeSettings({ globalStyle: '自然、清晰地朗读' }),
    );
    expect(payload.messages).toHaveLength(1);
    expect(payload.messages[0]?.role).toBe('assistant');
  });

  it('voicedesign 模型严禁在 audio 中传 voice 字段', () => {
    const payload = buildMimoPayload(
      {
        mode: 'mimo_design',
        text: '因为写的人还活着。',
        designPrompt: '二十多岁女性，声音清冷慵懒，语速舒缓',
      },
      makeSettings(),
    );
    expect(payload.model).toBe('mimo-v2.5-tts-voicedesign');
    expect(payload.audio).toEqual({ format: 'mp3' });
    expect('voice' in payload.audio).toBe(false);
    expect(payload.messages[0]?.content).toContain('声音清冷慵懒');
  });

  it('preset 模型使用指定的中文预置音色', () => {
    const payload = buildMimoPayload(
      {
        mode: 'mimo_preset',
        text: '夜市热闹起来。',
        presetVoice: '茉莉',
      },
      makeSettings(),
    );
    expect(payload.model).toBe('mimo-v2.5-tts');
    expect(payload.audio).toEqual({ format: 'mp3', voice: '茉莉' });
  });
});

describe('decodeMimoAudioResponse', () => {
  it('按魔数识别 WAV 与 MP3 并返回 Blob', () => {
    const wavBytes = encodeMonoPcmWav(new Float32Array([0.1, -0.1]), 24_000);
    const wavRes = decodeMimoAudioResponse(
      { choices: [{ message: { audio: { data: bytesToBase64(wavBytes) } } }] },
      'mp3',
      'mimo-v2.5-tts-voiceclone',
    );
    expect(wavRes.mimeType).toBe('audio/wav');
    expect(wavRes.blob.type).toBe('audio/wav');

    const mp3Res = decodeMimoAudioResponse(
      { choices: [{ message: { audio: { data: makeFakeMp3Base64() } } }] },
      'mp3',
      'mimo-v2.5-tts',
    );
    expect(mp3Res.mimeType).toBe('audio/mpeg');
    expect(mp3Res.bytes.byteLength).toBe(8);
  });
});

describe('MimoTtsClient 30 RPM 节流与 429 冷却', () => {
  it('连续两次请求自动遵守 minIntervalMs 串行间隔', async () => {
    let clock = 10_000;
    const sleeps: number[] = [];
    const seenUrls: string[] = [];

    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      seenUrls.push(req.url);
      clock += 200; // 模拟请求耗时
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        text: JSON.stringify({
          choices: [{ message: { audio: { data: makeFakeMp3Base64() } } }],
        }),
      };
    };

    const client = new MimoTtsClient({
      transport,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    const settings = makeSettings({
      baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1/chat/completions/',
      minIntervalMs: 2000,
    });

    await client.synthesize({ mode: 'mimo_preset', text: '第一句' }, settings);
    await client.synthesize({ mode: 'mimo_preset', text: '第二句' }, settings);

    expect(seenUrls).toEqual([
      'https://token-plan-cn.xiaomimimo.com/v1/chat/completions',
      'https://token-plan-cn.xiaomimimo.com/v1/chat/completions',
    ]);
    expect(sleeps).toEqual([2000]);
  });

  it('realtime 模式遇 429 记录冷却截止时间，冷却期内二次请求直接拦截不重复撞上游', async () => {
    let clock = 100_000;
    let transportCalls = 0;

    const client = new MimoTtsClient({
      transport: async (): Promise<HttpResponse> => {
        transportCalls += 1;
        if (transportCalls === 1) {
          return {
            status: 429,
            headers: { 'retry-after': '65' },
            text: JSON.stringify({ error: { message: 'rate limit' } }),
          };
        }
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{ message: { audio: { data: makeFakeMp3Base64() } } }],
          }),
        };
      },
      now: () => clock,
      sleep: async () => {},
    });

    await expect(
      client.synthesize(
        { mode: 'mimo_preset', text: '限流测试', priority: 'realtime' },
        makeSettings({ minIntervalMs: 0 }),
      ),
    ).rejects.toMatchObject({
      name: 'MimoRateLimitError',
      status: 429,
      retryAfterSec: 65,
    } satisfies Partial<MimoRateLimitError>);

    // 3 秒后再次请求：应直接拦截，不再请求上游
    clock += 3_000;
    expect(client.getCooldownRemainingSec()).toBe(62);
    await expect(
      client.synthesize(
        { mode: 'mimo_preset', text: '冷却期内请求', priority: 'realtime' },
        makeSettings({ minIntervalMs: 0 }),
      ),
    ).rejects.toMatchObject({
      name: 'MimoRateLimitError',
      status: 429,
      retryAfterSec: 62,
    } satisfies Partial<MimoRateLimitError>);
    expect(transportCalls).toBe(1);

    // 冷却期结束后恢复正常请求
    clock += 63_000;
    expect(client.getCooldownRemainingSec()).toBe(0);
    const ok = await client.synthesize(
      { mode: 'mimo_preset', text: '冷却后恢复', priority: 'realtime' },
      makeSettings({ minIntervalMs: 0 }),
    );
    expect(transportCalls).toBe(2);
    expect(ok.mimeType).toBe('audio/mpeg');
  });

  it('batch 模式遇 429 按配置长冷却重试并在恢复后成功', async () => {
    let calls = 0;
    const cooldownEvents: Array<{ waitSec: number; attempt: number }> = [];
    const sleeps: number[] = [];

    const client = new MimoTtsClient({
      transport: async (): Promise<HttpResponse> => {
        calls += 1;
        if (calls === 1) {
          return { status: 429, headers: {}, text: 'too many requests' };
        }
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{ message: { audio: { data: makeFakeMp3Base64() } } }],
          }),
        };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const result = await client.synthesize(
      {
        mode: 'mimo_preset',
        text: '导出长冷却重试',
        priority: 'batch',
        onRateLimitCooldown: (waitSec, attempt) => cooldownEvents.push({ waitSec, attempt }),
      },
      makeSettings({ minIntervalMs: 0, rateLimitCooldownSec: 90 }),
    );

    expect(calls).toBe(2);
    expect(cooldownEvents).toEqual([{ waitSec: 90, attempt: 1 }]);
    expect(sleeps).toEqual([90_000]);
    expect(result.mimeType).toBe('audio/mpeg');
  });

  it('401 鉴权失败返回可读中文提示', async () => {
    const client = new MimoTtsClient({
      transport: async () => ({
        status: 401,
        headers: {},
        text: JSON.stringify({ error: { message: 'invalid api key' } }),
      }),
    });

    await expect(
      client.synthesize({ mode: 'mimo_preset', text: '鉴权测试' }, makeSettings({ minIntervalMs: 0 })),
    ).rejects.toThrow(MimoApiError);
  });

  it('冷却期内实时试听直接 fast-fail，不再发请求', async () => {
    let transportCalls = 0;
    const clock = 0;

    const client = new MimoTtsClient({
      transport: async () => {
        transportCalls += 1;
        return { status: 429, headers: {}, text: 'rate limit' };
      },
      now: () => clock,
      sleep: async () => {},
    });

    const settings = makeSettings({ minIntervalMs: 0, rateLimitCooldownSec: 90 });

    await expect(
      client.synthesize({ mode: 'mimo_preset', text: '第一句', priority: 'realtime' }, settings),
    ).rejects.toBeInstanceOf(MimoRateLimitError);
    expect(transportCalls).toBe(1);

    // 冷却窗口内：实时请求不排队、不重发
    await expect(
      client.synthesize({ mode: 'mimo_preset', text: '第二句', priority: 'realtime' }, settings),
    ).rejects.toBeInstanceOf(MimoRateLimitError);
    expect(transportCalls).toBe(1);
  });

  it('冷却期内批量请求先等待，并回传 attempt=0 的冷却提示', async () => {
    let clock = 0;
    let calls = 0;
    const sleeps: number[] = [];
    const cooldownEvents: Array<[number, number]> = [];

    const client = new MimoTtsClient({
      transport: async (): Promise<HttpResponse> => {
        calls += 1;
        if (calls === 1) {
          return { status: 429, headers: {}, text: 'rate limit' };
        }
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{ message: { audio: { data: makeFakeMp3Base64() } } }],
          }),
        };
      },
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    const settings = makeSettings({ minIntervalMs: 0, rateLimitCooldownSec: 30 });

    await expect(
      client.synthesize({ mode: 'mimo_preset', text: '触发限流', priority: 'realtime' }, settings),
    ).rejects.toBeInstanceOf(MimoRateLimitError);

    const result = await client.synthesize(
      {
        mode: 'mimo_preset',
        text: '批量续跑',
        priority: 'batch',
        onRateLimitCooldown: (sec, attempt) => cooldownEvents.push([sec, attempt]),
      },
      settings,
    );

    expect(result.blob.size).toBeGreaterThan(0);
    expect(cooldownEvents[0]?.[1]).toBe(0);
    expect(sleeps).toContain(30_000);
  });
});
