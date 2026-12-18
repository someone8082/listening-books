import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDiagnostics,
  formatDiagnostics,
  getDiagnostics,
  getTelemetrySnapshot,
  resetTelemetryForTest,
} from '../src/core/diagnostics';
import { httpRequest, type HttpTransport } from '../src/core/httpClient';
import {
  buildExportAudioUnified,
  decodePcmWavToMono,
  encodePcm16Wav,
  parseWav,
} from '../src/core/mp3Exporter';
import {
  isShareCanceledError,
  sha256Hex,
} from '../src/core/nativeExport';
import { selectReaderContextBlocks, type ReaderDocChunk } from '../src/core/aiReaderContext';
import { buildBm25Index } from '../src/core/aiService';

function makeSineWav(sampleRate: number, freqHz: number, durationSec: number): Uint8Array {
  const n = Math.floor(sampleRate * durationSec);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    samples[i] = 0.35 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return encodePcm16Wav(samples, sampleRate);
}

describe('RC1: Verifiable HTTP Telemetry & Diagnostics', () => {
  beforeEach(() => {
    clearDiagnostics();
    resetTelemetryForTest();
  });

  it('tracks positive online requests, non-2xx errors, aborts, and network failures without leaking secrets', async () => {
    const okTransport: HttpTransport = async () => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      text: '{"ok":true}',
    });
    const errTransport: HttpTransport = async () => ({
      status: 429,
      headers: { 'retry-after': '3' },
      text: '{"error":"rate limited"}',
    });
    const netFailTransport: HttpTransport = async () => {
      throw new Error('ECONNREFUSED');
    };

    await httpRequest(
      {
        url: 'https://api.xiaomimimo.com/v1/chat/completions?secret=should_not_log',
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-super-secret-value-9999',
          'api-key': 'sk-another-secret-8888',
        },
        body: '{}',
      },
      okTransport,
    );
    await httpRequest(
      { url: 'https://api.agnes-ai.cn/v1/chat/completions', method: 'POST', body: '{}' },
      errTransport,
    );
    await expect(
      httpRequest({ url: 'https://custom-tts.example/v1/audio/speech', method: 'POST' }, netFailTransport),
    ).rejects.toThrow('ECONNREFUSED');

    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      httpRequest(
        {
          url: 'https://api.xiaomimimo.com/v1/chat/completions',
          signal: ctrl.signal,
        },
        async () => {
          throw new DOMException('aborted', 'AbortError');
        },
      ),
    ).rejects.toThrow();

    const snap = getTelemetrySnapshot();
    expect(snap.httpRequests).toBe(4);
    expect(snap.httpSuccess).toBe(1);
    expect(snap.httpError).toBe(1);
    expect(snap.httpNetworkErrors).toBe(1);
    expect(snap.httpAborted).toBe(1);
    expect(snap.httpByHost['api.xiaomimimo.com']).toBe(2);
    expect(snap.httpByHost['api.agnes-ai.cn']).toBe(1);
    expect(snap.httpByHost['custom-tts.example']).toBe(1);

    const events = getDiagnostics().map((e) => e.event);
    expect(events.filter((e) => e === 'http.request')).toHaveLength(4);
    expect(events.filter((e) => e === 'http.response')).toHaveLength(2);
    expect(events.filter((e) => e === 'http.error')).toHaveLength(2);

    const exported = formatDiagnostics();
    expect(exported).not.toContain('sk-super-secret-value-9999');
    expect(exported).not.toContain('sk-another-secret-8888');
    expect(exported).not.toContain('should_not_log');
    expect(exported).toContain('统计摘要：');
  });
});

describe('RC1: Export Share Cancel Detection & Mixed-Rate Unified Export', () => {
  it('detects Android Capacitor Share canceled errors cleanly without false positives', () => {
    expect(isShareCanceledError(new Error('Share canceled'))).toBe(true);
    expect(isShareCanceledError('User cancelled sharing')).toBe(true);
    expect(isShareCanceledError(new Error('ENOSPC: no space left on device'))).toBe(false);
    expect(isShareCanceledError(new Error('Permission denied'))).toBe(false);
  });

  it('computes deterministic SHA-256 hex digest for exported audio bytes', async () => {
    const wav = makeSineWav(24_000, 440, 0.1);
    const digest = await sha256Hex(wav);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await sha256Hex(wav)).toBe(digest);
  });

  it('unifies mixed 16kHz MiMo WAV + 24kHz Custom TTS WAV into valid 24kHz PCM WAV with intact audio', async () => {
    const mimoWav16k = makeSineWav(16_000, 330, 0.2);
    const customWav24k = makeSineWav(24_000, 660, 0.2);

    const out = await buildExportAudioUnified([
      { bytes: mimoWav16k, mimeType: 'audio/wav' },
      { bytes: customWav24k, mimeType: 'audio/wav' },
    ]);

    expect(out.extension).toBe('wav');
    expect(out.mimeType).toBe('audio/wav');
    expect(out.unifiedToWav).toBe(true);

    const parsed = parseWav(out.bytes);
    expect(parsed.audioFormat).toBe(1);
    expect(parsed.channels).toBe(1);
    expect(parsed.sampleRate).toBe(24_000);
    expect(parsed.bitsPerSample).toBe(16);

    const mono = decodePcmWavToMono(out.bytes);
    // ~0.4s @ 24kHz = 9600 samples
    expect(mono.samples.length).toBeGreaterThanOrEqual(9500);
    expect(mono.samples.length).toBeLessThanOrEqual(9700);
    // Second half (Custom TTS segment) must preserve exact 660Hz non-silent waveform
    const tail = mono.samples.subarray(4900, 9500);
    let maxAmp = 0;
    for (let i = 0; i < tail.length; i += 1) {
      maxAmp = Math.max(maxAmp, Math.abs(tail[i] ?? 0));
    }
    expect(maxAmp).toBeGreaterThan(0.25);
  });
});

describe('RC1: M4 AI Reader Context Priority & Same-Name Book Isolation', () => {
  it('always retains current chapter context even when 15 other chapters dominate BM25 query terms', () => {
    const docs: ReaderDocChunk[] = [];
    for (let i = 0; i < 15; i += 1) {
      docs.push({
        chapterIndex: i,
        chapterTitle: `第 ${i + 1} 章 星港旧案`,
        text: `星港旧案线索档案第${i + 1}卷：陆沉在北码头查验集装箱编号，发现旧案星港记录。`,
      });
    }
    // Current chapter (index 15) has NO exact BM25 match for "星港旧案"
    docs.push({
      chapterIndex: 15,
      chapterTitle: '第十六章 医院走廊',
      text: '陆沉站在白色长廊尽头，听见医生宣布手术已经顺利结束。',
    });

    const index = buildBm25Index(docs.map((d) => d.text));
    const selected = selectReaderContextBlocks({
      docs,
      index,
      query: '星港旧案里陆沉现在在哪里？',
      currentChapterIndex: 15,
      maxBlocks: 8,
      minCurrentChapterBlocks: 2,
    });

    expect(selected.some((d) => d.chapterIndex === 15)).toBe(true);
    expect(selected[0]?.chapterIndex).toBe(15);
    expect(selected.length).toBeLessThanOrEqual(8);
  });

  it('keeps independent BM25 retrieval contexts for two books sharing the same protagonist name', () => {
    const bookADocs: ReaderDocChunk[] = [
      { chapterIndex: 0, chapterTitle: '第一章 雾港码头', text: '陆沉是一名海事调查员，在雾港码头追查失踪货轮「青鲸号」。' },
    ];
    const bookBDocs: ReaderDocChunk[] = [
      { chapterIndex: 0, chapterTitle: '第一回 青云剑宗', text: '陆沉是青云剑宗三师兄，腰悬寒霜剑，奉命下山寻回镇宗玉佩。' },
    ];
    const selA = selectReaderContextBlocks({
      docs: bookADocs,
      index: buildBm25Index(bookADocs.map((d) => d.text)),
      query: '陆沉是什么身份？',
      currentChapterIndex: 0,
    });
    const selB = selectReaderContextBlocks({
      docs: bookBDocs,
      index: buildBm25Index(bookBDocs.map((d) => d.text)),
      query: '陆沉是什么身份？',
      currentChapterIndex: 0,
    });
    expect(selA[0]?.text).toContain('海事调查员');
    expect(selA[0]?.text).not.toContain('青云剑宗');
    expect(selB[0]?.text).toContain('青云剑宗');
    expect(selB[0]?.text).not.toContain('海事调查员');
    vi.restoreAllMocks();
  });
});
