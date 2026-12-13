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

  it('preset 模型使用指定的中文预置音色并支持自然语言风格场景与音频标签', () => {
    const payload = buildMimoPayload(
      {
        mode: 'mimo_preset',
        text: '夜市热闹起来。',
        presetVoice: '白桦',
        sceneMode: 'narration',
        inlineTag: '[轻叹]',
      },
      makeSettings(),
    );
    expect(payload.model).toBe('mimo-v2.5-tts');
    expect(payload.audio).toEqual({ format: 'mp3', voice: '白桦' });
    expect(payload.messages[0]?.role).toBe('user');
    expect(payload.messages[0]?.content).toContain('从容平和');
    expect(payload.messages[0]?.content).not.toContain('参考音频');
    expect(payload.messages[1]?.content).toBe('[轻叹]夜市热闹起来。');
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

  it('实时听书 429 走阶梯短冷却（15s）后自动重试成功', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const cooldownEvents: Array<{ waitSec: number; attempt: number }> = [];

    const client = new MimoTtsClient({
      transport: async (): Promise<HttpResponse> => {
        calls += 1;
        if (calls === 1) return { status: 429, headers: {}, text: 'rate limit' };
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{ message: { audio: { data: makeFakeMp3Base64() } } }],
          }),
        };
      },
      now: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const result = await client.synthesize(
      {
        mode: 'mimo_preset',
        text: '自动续播',
        priority: 'realtime',
        onRateLimitCooldown: (waitSec, attempt) => cooldownEvents.push({ waitSec, attempt }),
      },
      makeSettings({ minIntervalMs: 0 }),
    );

    expect(result.mimeType).toBe('audio/mpeg');
    expect(calls).toBe(2);
    expect(sleeps).toEqual([15_000]);
    expect(cooldownEvents).toEqual([{ waitSec: 15, attempt: 1 }]);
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

  it('克隆模型按 cloneMinIntervalMs 拉宽间隔（其余模型仍用 minIntervalMs）', async () => {
    const sleeps: number[] = [];
    const clock = 50_000;

    const client = new MimoTtsClient({
      transport: async (): Promise<HttpResponse> => ({
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [{ message: { audio: { data: makeFakeMp3Base64() } } }],
        }),
      }),
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const settings = makeSettings({ minIntervalMs: 500, cloneMinIntervalMs: 4000 });
    const cloneReq = {
      mode: 'mimo_clone' as const,
      text: '克隆第一句',
      clonedVoice: { mimeType: 'audio/wav' as const, base64Data: 'UklGRg==', defaultStyle: '' },
    };
    await client.synthesize(cloneReq, settings);
    await client.synthesize({ ...cloneReq, text: '克隆第二句' }, settings);

    // 第二次克隆请求前等待克隆专用间隔 4000ms，而非全局 500ms
    expect(sleeps).toEqual([4000]);
  });

  it('分模型冷却互不连坐：克隆限流不禁用预置音色', async () => {
    let cloneCalls = 0;
    let presetCalls = 0;

    const client = new MimoTtsClient({
      transport: async (req: HttpRequest): Promise<HttpResponse> => {
        const payload = JSON.parse(req.body ?? '{}') as { model: string };
        if (payload.model.includes('voiceclone')) {
          cloneCalls += 1;
          return { status: 429, headers: {}, text: 'rate limit' };
        }
        presetCalls += 1;
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{ message: { audio: { data: makeFakeMp3Base64() } } }],
          }),
        };
      },
      now: () => 0,
      sleep: async () => {},
    });

    const settings = makeSettings({ minIntervalMs: 0, cloneMinIntervalMs: 0 });
    await expect(
      client.synthesize(
        {
          mode: 'mimo_clone',
          text: '克隆限流',
          priority: 'realtime',
          clonedVoice: { mimeType: 'audio/wav', base64Data: 'UklGRg==', defaultStyle: '' },
        },
        settings,
      ),
    ).rejects.toBeInstanceOf(MimoRateLimitError);
    expect(cloneCalls).toBe(4);

    // 克隆冷却中，但预置音色冷却桶独立，可立即成功
    expect(client.getCooldownRemainingSec('mimo_clone')).toBeGreaterThan(0);
    expect(client.getCooldownRemainingSec('mimo_preset')).toBe(0);
    const ok = await client.synthesize(
      { mode: 'mimo_preset', text: '预置不受影响', presetVoice: '茉莉', priority: 'realtime' },
      settings,
    );
    expect(ok.mimeType).toBe('audio/mpeg');
    expect(presetCalls).toBe(1);
  });

  it('实时阶梯冷却耗尽后抛错（sleep 15/30/60、打 4 次上游）', async () => {
    let transportCalls = 0;
    const sleeps: number[] = [];

    const client = new MimoTtsClient({
      transport: async (): Promise<HttpResponse> => {
        transportCalls += 1;
        return { status: 429, headers: {}, text: 'rate limit' };
      },
      now: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const settings = makeSettings({ minIntervalMs: 0 });
    await expect(
      client.synthesize({ mode: 'mimo_preset', text: '阶梯耗尽', priority: 'realtime' }, settings),
    ).rejects.toMatchObject({ name: 'MimoRateLimitError', status: 429, retryAfterSec: 60 });
    expect(transportCalls).toBe(4);
    expect(sleeps).toEqual([15_000, 30_000, 60_000]);
  });

  it('preview 遇 429 只打一次上游并立即失败，冷却期二次点击本地拦截', async () => {
    let transportCalls = 0;

    const client = new MimoTtsClient({
      transport: async (): Promise<HttpResponse> => {
        transportCalls += 1;
        return { status: 429, headers: {}, text: 'rate limit' };
      },
      now: () => 0,
      sleep: async () => {},
    });

    const settings = makeSettings({ minIntervalMs: 0 });
    await expect(
      client.synthesize({ mode: 'mimo_preset', text: '试听 429', priority: 'preview' }, settings),
    ).rejects.toBeInstanceOf(MimoRateLimitError);
    expect(transportCalls).toBe(1);
    expect(client.getCooldownRemainingSec('mimo_preset')).toBeGreaterThan(0);

    // 冷却期内再次点击：本地拦截，不撞上游
    await expect(
      client.synthesize({ mode: 'mimo_preset', text: '冷却内', priority: 'preview' }, settings),
    ).rejects.toBeInstanceOf(MimoRateLimitError);
    expect(transportCalls).toBe(1);
  });

  it('实时连播在残留冷却期内先等待（回传 attempt=0）再继续，不直接报错', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const cooldownEvents: Array<[number, number]> = [];

    const client = new MimoTtsClient({
      transport: async (): Promise<HttpResponse> => {
        calls += 1;
        if (calls === 1) return { status: 429, headers: {}, text: 'rate limit' };
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{ message: { audio: { data: makeFakeMp3Base64() } } }],
          }),
        };
      },
      now: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const settings = makeSettings({ minIntervalMs: 0 });
    // 先用 preview 打一次 429，写入 15s 冷却
    await expect(
      client.synthesize({ mode: 'mimo_preset', text: '试听撞限流', priority: 'preview' }, settings),
    ).rejects.toBeInstanceOf(MimoRateLimitError);
    expect(calls).toBe(1);

    // 连播请求进来：应等待冷却（attempt=0）而不是直接抛错
    const ok = await client.synthesize(
      {
        mode: 'mimo_preset',
        text: '冷却后续播',
        priority: 'realtime',
        onRateLimitCooldown: (sec, attempt) => cooldownEvents.push([sec, attempt]),
      },
      settings,
    );
    expect(ok.mimeType).toBe('audio/mpeg');
    expect(sleeps).toContain(15_000);
    expect(cooldownEvents).toContainEqual([15, 0]);
  });
});
