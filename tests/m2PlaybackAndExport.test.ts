import { describe, expect, it } from 'vitest';
import type { Chapter, ScriptLine } from '../src/types/models';
import { coalesceLines, resolveSegmentSkip } from '../src/core/segmentPlanner';
import {
  buildExportAudioUnified,
  decodePcmWavToMono,
  encodePcm16Wav,
  isMp3,
  isWav,
  parseWav,
} from '../src/core/mp3Exporter';
import { inspectChapterExportability, setVoiceResolver } from '../src/state/player';
import { DEFAULT_SETTINGS, loadSettings, patchSettings, saveSettings } from '../src/storage/settings';

function makeLine(index: number, text: string, speakerId = 'narrator'): ScriptLine {
  return {
    id: `ch0:L${index}`,
    index,
    text,
    isDialogue: speakerId !== 'narrator',
    speakerId,
  };
}

function makeFakeMp3WithId3(payloadBytes: number[]): Uint8Array {
  // ID3v2.3 header (10 bytes) + 4 bytes body
  const id3v2 = [0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x41, 0x42, 0x43, 0x44];
  // MPEG1 Layer3 sync header + payload
  const frame = [0xff, 0xfb, 0x90, 0x64, ...payloadBytes];
  // ID3v1 footer (128 bytes starting with 'TAG')
  const id3v1 = new Array<number>(128).fill(0);
  id3v1[0] = 0x54;
  id3v1[1] = 0x41;
  id3v1[2] = 0x47;
  return new Uint8Array([...id3v2, ...frame, ...id3v1]);
}

function makeSineWav(sampleRate: number, durationSec: number, freq = 440): Uint8Array {
  const count = Math.round(sampleRate * durationSec);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.25;
  }
  return encodePcm16Wav(samples, sampleRate);
}

describe('M2: multi-segment precise seek, unified audio export & chapter title setting', () => {
  it('traverses multiple segments forward and backward with exact second landing', () => {
    const lines = [
      makeLine(0, '第一段旁白内容。', 'narrator'),
      makeLine(1, '第二段角色对白。', 'char-a'),
      makeLine(2, '第三段长旁白内容。', 'narrator'),
    ];
    const segments = coalesceLines(lines, (line) => line.speakerId, { maxChars: 120 });
    expect(segments).toHaveLength(3);

    // Durations: seg0 = 3s, seg1 = 4s, seg2 = 8s
    const durations = [3, 4, 8];

    // Forward +10s from seg0 @ 1s => crosses seg0 (2s left) + seg1 (4s) => lands in seg2 @ 4s
    const fwd = resolveSegmentSkip({
      segments,
      segmentIndex: 0,
      positionSec: 1,
      deltaSec: 10,
      durationSec: 3,
      segmentDurations: durations,
    });
    expect(fwd.kind).toBe('next-segment');
    if (fwd.kind === 'next-segment') {
      expect(fwd.targetSegmentIndex).toBe(2);
      expect(fwd.targetLineIndex).toBe(2);
      expect(fwd.offsetSec).toBeCloseTo(4, 5);
      expect(fwd.crossedSegments).toBe(2);
    }

    // Backward -7s from seg2 @ 2s => crosses back 5s into seg1 (4s) then 1s into seg0 => lands in seg0 @ 2s
    const bwd = resolveSegmentSkip({
      segments,
      segmentIndex: 2,
      positionSec: 2,
      deltaSec: -7,
      durationSec: 8,
      segmentDurations: durations,
    });
    expect(bwd.kind).toBe('prev-segment');
    if (bwd.kind === 'prev-segment') {
      expect(bwd.targetSegmentIndex).toBe(0);
      expect(bwd.targetLineIndex).toBe(0);
      expect(bwd.offsetSec).toBeCloseTo(2, 5);
      expect(bwd.crossedSegments).toBe(2);
    }
  });

  it('degrades gracefully when adjacent segment durations are unknown', () => {
    const lines = [
      makeLine(0, '第一段。', 'narrator'),
      makeLine(1, '第二段。', 'char-a'),
      makeLine(2, '第三段。', 'narrator'),
    ];
    const segments = coalesceLines(lines, (line) => line.speakerId, { maxChars: 120 });

    const fwd = resolveSegmentSkip({
      segments,
      segmentIndex: 0,
      positionSec: 2,
      deltaSec: 10,
      durationSec: 3,
      segmentDurations: [3, null, null],
    });
    expect(fwd.kind).toBe('next-segment');
    if (fwd.kind === 'next-segment') {
      expect(fwd.targetSegmentIndex).toBe(1);
      expect(fwd.offsetSec).toBe(9);
    }

    const bwd = resolveSegmentSkip({
      segments,
      segmentIndex: 2,
      positionSec: 1,
      deltaSec: -10,
      durationSec: 5,
      segmentDurations: [null, null, 5],
    });
    expect(bwd.kind).toBe('prev-segment');
    if (bwd.kind === 'prev-segment') {
      expect(bwd.targetSegmentIndex).toBe(1);
      expect(bwd.targetLineIndex).toBe(1);
      expect(bwd.offsetSec).toBe(0);
    }
  });

  it('strips ID3v2/ID3v1 tags and losslessly concatenates all-MP3 chapters', async () => {
    const a = makeFakeMp3WithId3([0x11, 0x22, 0x33, 0x44]);
    const b = makeFakeMp3WithId3([0x55, 0x66, 0x77, 0x88]);
    const res = await buildExportAudioUnified([
      { bytes: a, mimeType: 'audio/mpeg' },
      { bytes: b, mimeType: 'audio/mpeg' },
    ]);
    expect(res.extension).toBe('mp3');
    expect(res.mimeType).toBe('audio/mpeg');
    expect(res.unifiedToWav).toBe(false);
    expect(isMp3(res.bytes)).toBe(true);
    // Two 8-byte frames, zero ID3 headers/footers
    expect(res.bytes.byteLength).toBe(16);
    expect(res.bytes[0]).toBe(0xff);
    expect(res.bytes[8]).toBe(0xff);
  });

  it('unifies mixed MP3 + WAV and mismatched-rate WAV into valid 16-bit PCM WAV', async () => {
    const wav16k = makeSineWav(16_000, 0.2, 440);
    const wav24k = makeSineWav(24_000, 0.25, 660);

    // 1) Mismatched WAV sample rates (pure TS decode + resample, no AudioContext required)
    const mismatched = await buildExportAudioUnified([
      { bytes: wav16k, mimeType: 'audio/wav' },
      { bytes: wav24k, mimeType: 'audio/wav' },
    ]);
    expect(mismatched.extension).toBe('wav');
    expect(mismatched.unifiedToWav).toBe(true);
    expect(isWav(mismatched.bytes)).toBe(true);
    const parsedMismatch = parseWav(mismatched.bytes);
    expect(parsedMismatch.sampleRate).toBe(24_000);
    expect(parsedMismatch.channels).toBe(1);
    expect(parsedMismatch.bitsPerSample).toBe(16);
    // 0.2s + 0.25s = 0.45s @ 24kHz => ~10800 samples => 21600 bytes
    expect(parsedMismatch.data.byteLength).toBe(21_600);

    // 2) Mixed MP3 + WAV with injected decoder
    const mp3 = makeFakeMp3WithId3([0xaa, 0xbb, 0xcc, 0xdd]);
    const mixed = await buildExportAudioUnified(
      [
        { bytes: mp3, mimeType: 'audio/mpeg' },
        { bytes: wav24k, mimeType: 'audio/wav' },
      ],
      {
        targetSampleRate: 24_000,
        decodeToMonoPcm: async (chunk) => {
          if (isWav(chunk.bytes)) return decodePcmWavToMono(chunk.bytes);
          return { samples: new Float32Array(2400).fill(0.1), sampleRate: 24_000 };
        },
      },
    );
    expect(mixed.extension).toBe('wav');
    expect(mixed.unifiedToWav).toBe(true);
    const parsedMixed = parseWav(mixed.bytes);
    expect(parsedMixed.sampleRate).toBe(24_000);
    // 2400 (0.1s) + 6000 (0.25s) = 8400 samples => 16800 bytes
    expect(parsedMixed.data.byteLength).toBe(16_800);
  });

  it('pre-checks chapter exportability and reports offline character names before synthesis', () => {
    const chapter: Chapter = {
      id: 'b1:0',
      bookId: 'b1',
      index: 0,
      title: '第一章',
      charCount: 30,
      lines: [
        makeLine(0, '夜风吹过长街。', 'narrator'),
        makeLine(1, '你是谁？', 'b1:char:zhou'),
        makeLine(2, '别过来！', 'b1:char:zhou'),
      ],
    };

    setVoiceResolver((line) => ({
      bookId: 'b1',
      engine: line.speakerId === 'narrator' ? 'mimo_preset' : 'system_tts',
      voiceKey: line.speakerId === 'narrator' ? 'mimo:bingtang' : 'sys',
      styleKey: '',
      presetVoice: 'bingtang',
    }));

    const report = inspectChapterExportability(chapter, (id) =>
      id === 'b1:char:zhou' ? '周明' : '旁白',
    );
    expect(report.exportableLines).toBe(1);
    expect(report.offlineLines).toBe(2);
    expect(report.offlineCharacters).toEqual([{ speakerId: 'b1:char:zhou', name: '周明', count: 2 }]);
  });

  it('persists readChapterTitle playback setting cleanly without breaking defaults', () => {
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
      expect(DEFAULT_SETTINGS.playback.readChapterTitle).toBe(false);
      expect(loadSettings().playback.readChapterTitle).toBe(false);
      const next = patchSettings({ playback: { readChapterTitle: true } });
      expect(next.playback.readChapterTitle).toBe(true);
      expect(loadSettings().playback.readChapterTitle).toBe(true);
    } finally {
      (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  });
});
