import { describe, expect, it } from 'vitest';
import {
  MimoRateLimitError,
  MimoTtsClient,
  parseApiKeys,
} from '../src/core/mimoTts';
import type { HttpRequest, HttpResponse } from '../src/core/httpClient';
import { bytesToBase64 } from '../src/core/voiceRecorder';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type { MimoSettings } from '../src/types/models';

function makeSettings(overrides: Partial<MimoSettings> = {}): MimoSettings {
  return { ...DEFAULT_SETTINGS.mimo, ...overrides };
}
function fakeMp3(): string {
  return bytesToBase64(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]));
}

describe('parseApiKeys 多 Key 解析', () => {
  it('按换行/逗号/分号拆分、trim、去空、去重（保序）', () => {
    expect(parseApiKeys('a\nb\n c ')).toEqual(['a', 'b', 'c']);
    expect(parseApiKeys('k1, k2；k3;k1')).toEqual(['k1', 'k2', 'k3']);
    expect(parseApiKeys('   ')).toEqual([]);
    expect(parseApiKeys('single')).toEqual(['single']);
  });
});

describe('多 Key 轮询池', () => {
  it('Key A 撞 429 立即切 Key B 成功（不睡、不报错）', async () => {
    const seen: string[] = [];
    const client = new MimoTtsClient({
      transport: async (req: HttpRequest): Promise<HttpResponse> => {
        const key = req.headers?.['api-key'] ?? '';
        seen.push(key);
        if (key === 'kA') {
          return { status: 429, headers: {}, text: 'rate limit' };
        }
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({ choices: [{ message: { audio: { data: fakeMp3() } } }] }),
        };
      },
      now: () => 0,
      sleep: async () => {},
    });

    const result = await client.synthesize(
      { mode: 'mimo_preset', text: '轮询测试', priority: 'realtime' },
      makeSettings({ apiKey: 'kA\nkB', minIntervalMs: 0 }),
    );
    expect(result.mimeType).toBe('audio/mpeg');
    expect(seen).toEqual(['kA', 'kB']);
  });

  it('全部 Key 均 429 且为试听时立即失败', async () => {
    let calls = 0;
    const client = new MimoTtsClient({
      transport: async (): Promise<HttpResponse> => {
        calls += 1;
        return { status: 429, headers: {}, text: 'rate limit' };
      },
      now: () => 0,
      sleep: async () => {},
    });

    await expect(
      client.synthesize(
        { mode: 'mimo_preset', text: '全 429', priority: 'preview' },
        makeSettings({ apiKey: 'kA;kB', minIntervalMs: 0 }),
      ),
    ).rejects.toBeInstanceOf(MimoRateLimitError);
    expect(calls).toBe(2); // 两把 Key 各打一次后放弃
  });

  it('单 Key 行为不变（仍走原冷却与节流）', async () => {
    let calls = 0;
    const client = new MimoTtsClient({
      transport: async (): Promise<HttpResponse> => {
        calls += 1;
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({ choices: [{ message: { audio: { data: fakeMp3() } } }] }),
        };
      },
    });
    const result = await client.synthesize(
      { mode: 'mimo_preset', text: '单 Key' },
      makeSettings({ apiKey: 'only-one', minIntervalMs: 0 }),
    );
    expect(result.mimeType).toBe('audio/mpeg');
    expect(calls).toBe(1);
  });
});
