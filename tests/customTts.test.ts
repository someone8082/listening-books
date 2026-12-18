import { describe, expect, it } from 'vitest';
import type { AppSettings, Book, Chapter, CharacterProfile, ScriptLine } from '../src/types/models';
import {
  CustomTtsError,
  customSpeechEndpoint,
  isCustomTtsReady,
  synthesizeCustomTts,
  testCustomTtsConnection,
} from '../src/core/customTts';
import type { HttpRequest, HttpResponse } from '../src/core/httpClient';
import { resolveVoiceForLine } from '../src/core/characterBinding';
import { DEFAULT_SETTINGS, patchSettings, saveSettings } from '../src/storage/settings';
import { analyzeIdleCacheChapters } from '../src/state/idleCache';

function makeMp3Sample(): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes[0] = 0xff;
  bytes[1] = 0xfb;
  bytes[2] = 0x90;
  bytes[3] = 0x64;
  return bytes;
}

describe('M3: Custom OpenAI-compatible TTS protocol, isolation & fallback', () => {
  it('sends OpenAI /audio/speech request with Bearer auth and detects MP3 bytes', async () => {
    const captured: HttpRequest[] = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      captured.push(req);
      return {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
        text: '',
        bytes: makeMp3Sample(),
      };
    };

    const res = await synthesizeCustomTts(
      { text: '风轻轻吹过长街。', responseFormat: 'mp3' },
      {
        enabled: true,
        baseUrl: 'https://tts.example.com/v1',
        apiKey: 'sk-custom-secret-test',
        model: 'tts-1',
        voice: 'alloy',
      },
      { transport },
    );

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('https://tts.example.com/v1/audio/speech');
    expect(captured[0].headers?.['Authorization']).toBe('Bearer sk-custom-secret-test');
    expect(captured[0].responseType).toBe('binary');
    const body = JSON.parse(captured[0].body ?? '{}') as Record<string, unknown>;
    expect(body).toEqual({
      model: 'tts-1',
      voice: 'alloy',
      input: '风轻轻吹过长街。',
      response_format: 'mp3',
    });
    expect(res.mimeType).toBe('audio/mpeg');
    expect(res.bytes.byteLength).toBe(64);
  });

  it('normalizes speech endpoint without duplicating /audio/speech', () => {
    expect(customSpeechEndpoint('https://tts.example.com/v1/')).toBe(
      'https://tts.example.com/v1/audio/speech',
    );
    expect(customSpeechEndpoint('https://tts.example.com/v1/audio/speech')).toBe(
      'https://tts.example.com/v1/audio/speech',
    );
  });

  it('clears customTts.apiKey on origin change without touching MiMo or LLM keys', () => {
    const mem = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, String(v));
      },
      removeItem: (k: string) => {
        mem.delete(k);
      },
      clear: () => mem.clear(),
    };
    try {
      saveSettings(DEFAULT_SETTINGS);
      patchSettings({
        mimo: { apiKey: 'mimo-key-stay' },
        llm: { apiKey: 'llm-key-stay' },
        customTts: {
          enabled: true,
          baseUrl: 'https://tts-a.example.com/v1',
          apiKey: 'custom-secret-a',
        },
      });

      // Same-origin path tweak preserves customTts.apiKey
      const sameOrigin = patchSettings({
        customTts: { baseUrl: 'https://tts-a.example.com/v2' },
      });
      expect(sameOrigin.customTts.apiKey).toBe('custom-secret-a');

      // Cross-origin change clears ONLY customTts.apiKey
      const crossOrigin = patchSettings({
        customTts: { baseUrl: 'https://tts-b.example.com/v1' },
      });
      expect(crossOrigin.customTts.apiKey).toBe('');
      expect(crossOrigin.mimo.apiKey).toBe('mimo-key-stay');
      expect(crossOrigin.llm.apiKey).toBe('llm-key-stay');
    } finally {
      (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  });

  it('routes custom_tts characters with independent cache key and never collides with MiMo', () => {
    const book: Book = {
      id: 'book-m3',
      title: '测试书',
      importedAt: 1,
      chapterCount: 1,
      totalChars: 20,
      totalLines: 2,
      lastChapterIndex: 0,
      lastLineIndex: 0,
      castMode: 'multi',
      aiParsedChapters: 0,
    };
    const narrator: CharacterProfile = {
      id: 'book-m3:narrator',
      bookId: 'book-m3',
      name: '旁白',
      aliases: [],
      isNarrator: true,
      colorIndex: 0,
      engine: 'mimo_preset',
      presetVoice: 'bingtang',
      voiceDescription: '',
      sentenceCount: 1,
    };
    const customChar: CharacterProfile = {
      id: 'book-m3:char:lin',
      bookId: 'book-m3',
      name: '林晚',
      aliases: [],
      isNarrator: false,
      colorIndex: 1,
      engine: 'custom_tts',
      voiceDescription: '',
      sentenceCount: 1,
    };
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'mimo-test-key' },
      customTts: {
        enabled: true,
        baseUrl: 'https://tts.example.com/v1',
        apiKey: 'custom-test-key',
        model: 'tts-1-hd',
        voice: 'nova',
      },
    };
    const narrLine: ScriptLine = {
      id: 'c0:L0',
      index: 0,
      text: '天亮了。',
      isDialogue: false,
      speakerId: 'narrator',
    };
    const charLine: ScriptLine = {
      id: 'c0:L1',
      index: 1,
      text: '出发吧。',
      isDialogue: true,
      speakerId: customChar.id,
    };

    const planNarr = resolveVoiceForLine({
      book,
      characters: [narrator, customChar],
      clonedVoices: [],
      settings,
      line: narrLine,
    });
    const planCustom = resolveVoiceForLine({
      book,
      characters: [narrator, customChar],
      clonedVoices: [],
      settings,
      line: charLine,
    });

    expect(planNarr.engine).toBe('mimo_preset');
    expect(planCustom.engine).toBe('custom_tts');
    expect(planCustom.voiceKey).toContain('custom:');
    expect(planCustom.voiceKey).not.toBe(planNarr.voiceKey);

    // Idle cache analysis identifies both cacheableLines and customTtsLines accurately
    const chapter: Chapter = {
      id: 'book-m3:0',
      bookId: 'book-m3',
      index: 0,
      title: '第一章',
      charCount: 8,
      lines: [narrLine, charLine],
    };
    const analysis = analyzeIdleCacheChapters({
      book,
      chapters: [chapter],
      characters: [narrator, customChar],
      clonedVoices: [],
      settings,
    });
    expect(analysis.cacheableLines).toBe(2);
    expect(analysis.customTtsLines).toBe(1);
    expect(analysis.offlineLines).toBe(0);

    // When customTts is disabled, falls back safely without crashing
    const disabledSettings: AppSettings = {
      ...settings,
      customTts: { ...settings.customTts, enabled: false },
    };
    expect(isCustomTtsReady(disabledSettings.customTts)).toBe(false);
    const fallbackPlan = resolveVoiceForLine({
      book,
      characters: [narrator, customChar],
      clonedVoices: [],
      settings: disabledSettings,
      line: charLine,
    });
    expect(fallbackPlan.engine).not.toBe('custom_tts');
  });

  it('throws structured CustomTtsError on HTTP error without leaking API key', async () => {
    const secret = 'sk-never-leak-this-secret';
    const transport = async (): Promise<HttpResponse> => ({
      status: 401,
      headers: { 'content-type': 'application/json' },
      text: '{"error":"invalid api key"}',
    });

    await expect(
      synthesizeCustomTts(
        { text: '测试失败。' },
        {
          enabled: true,
          baseUrl: 'https://tts.example.com/v1',
          apiKey: secret,
          model: 'tts-1',
          voice: 'alloy',
        },
        { transport },
      ),
    ).rejects.toBeInstanceOf(CustomTtsError);

    const conn = await testCustomTtsConnection(
      {
        enabled: true,
        baseUrl: 'https://tts.example.com/v1',
        apiKey: secret,
        model: 'tts-1',
        voice: 'alloy',
      },
      { transport },
    );
    expect(conn.ok).toBe(false);
    expect(conn.message).toContain('401');
    expect(conn.message).not.toContain(secret);
  });
});
