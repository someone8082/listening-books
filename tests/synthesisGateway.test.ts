import { describe, expect, it } from 'vitest';
import type { MimoAudioResult, MimoSynthesisRequest } from '../src/core/mimoTts';
import {
  engineModeForGateway,
  synthesizeThroughGateway,
} from '../src/core/synthesisGateway';
import { DEFAULT_SETTINGS } from '../src/storage/settings';

function mimoResult(mode: MimoSynthesisRequest['mode']): MimoAudioResult {
  return {
    bytes: new Uint8Array([0xff, 0xfb, 0x90, 0x64]),
    mimeType: 'audio/mpeg',
    blob: new Blob(['audio']),
    model: `model:${mode}`,
    diagnostics: {
      model: `model:${mode}`,
      format: 'mp3',
      voiceKind: mode === 'mimo_clone' ? 'clone' : mode === 'mimo_design' ? 'design' : 'preset',
      userContent: null,
    },
  };
}

describe('M4.5 synthesis gateway', () => {
  it('maps all MiMo engines to the matching protocol mode', () => {
    expect(engineModeForGateway('mimo_clone')).toBe('mimo_clone');
    expect(engineModeForGateway('mimo_design')).toBe('mimo_design');
    expect(engineModeForGateway('mimo_preset')).toBe('mimo_preset');
    expect(engineModeForGateway('system_tts')).toBeNull();
  });

  it.each([
    ['mimo_clone', 'mimo_clone'],
    ['mimo_design', 'mimo_design'],
    ['mimo_preset', 'mimo_preset'],
  ] as const)('routes %s through the injected MiMo client', async (engine, mode) => {
    let request: MimoSynthesisRequest | undefined;
    const result = await synthesizeThroughGateway(
      {
        engine,
        presetVoice: '白桦',
        roleStyle: '克制',
        directingHint: '轻声',
        sceneMode: 'dialogue',
      },
      '测试文本',
      {
        settings: DEFAULT_SETTINGS,
        priority: 'preview',
        styleTag: '温柔',
        inlineTag: '[轻叹]',
        deps: {
          synthesizeMimo: async (next) => {
            request = next;
            return mimoResult(next.mode);
          },
        },
      },
    );

    expect(request).toMatchObject({
      mode,
      text: '测试文本',
      priority: 'preview',
      styleTag: '温柔',
      inlineTag: '[轻叹]',
      roleStyle: '克制',
      directingHint: '轻声',
      sceneMode: 'dialogue',
    });
    expect(result.model).toBe(`model:${mode}`);
    expect(result.diagnostics?.voiceKind).toBe(mode === 'mimo_clone' ? 'clone' : mode === 'mimo_design' ? 'design' : 'preset');
  });

  it('passes the same abort signal to the custom backend', async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const result = await synthesizeThroughGateway(
      { engine: 'custom_tts', presetVoice: '冰糖' },
      '自定义文本',
      {
        settings: { ...DEFAULT_SETTINGS, customTts: { ...DEFAULT_SETTINGS.customTts, voice: 'alloy' } },
        priority: 'batch',
        signal: controller.signal,
        deps: {
          synthesizeCustom: async (request) => {
            expect(request.voice).toBe('alloy');
            receivedSignal = request.signal;
            return {
              bytes: new Uint8Array([1, 2, 3]),
              mimeType: 'audio/mpeg',
              blob: new Blob(['audio']),
              model: 'custom-model',
              voice: request.voice ?? '',
            };
          },
        },
      },
    );

    expect(receivedSignal).toBe(controller.signal);
    expect(result.mimeType).toBe('audio/mpeg');
    expect(result.model).toBeUndefined();
  });

  it('does not silently fall back from an unsupported offline engine', async () => {
    await expect(
      synthesizeThroughGateway({ engine: 'system_tts' }, '离线文本', {
        settings: DEFAULT_SETTINGS,
      }),
    ).rejects.toThrow('当前音色不支持在线合成');
  });
});
