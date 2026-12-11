import { describe, expect, it } from 'vitest';
import {
  MAX_CLONE_DURATION_SEC,
  TARGET_SAMPLE_RATE,
  base64ToBytes,
  bytesToBase64,
  clampSamplesDuration,
  detectSupportedAudioMime,
  encodeMonoPcmWav,
  mixToMono,
  trimSilence,
} from '../src/core/voiceRecorder';

describe('base64 字节往返', () => {
  it('支持空数组与大块二进制无损往返', () => {
    expect(bytesToBase64(new Uint8Array(0))).toBe('');
    expect(base64ToBytes('')).toEqual(new Uint8Array(0));

    // 超过 32KB 分块阈值测试
    const large = new Uint8Array(70_000);
    for (let i = 0; i < large.length; i += 1) large[i] = (i * 31) & 0xff;
    const encoded = bytesToBase64(large);
    const decoded = base64ToBytes(encoded);
    expect(decoded.length).toBe(large.length);
    expect(decoded[0]).toBe(large[0]);
    expect(decoded[69_999]).toBe(large[69_999]);
  });

  it('base64ToBytes 自动剥离 data URI 前缀', () => {
    const raw = new Uint8Array([1, 2, 3, 4]);
    const b64 = bytesToBase64(raw);
    expect(base64ToBytes(`data:audio/wav;base64,${b64}`)).toEqual(raw);
  });
});

describe('encodeMonoPcmWav', () => {
  it('写出合法的 44 字节 RIFF/WAVE 24kHz 单声道 16-bit PCM 头', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1.5, -1.5]);
    const wav = encodeMonoPcmWav(samples, TARGET_SAMPLE_RATE);

    expect(wav.byteLength).toBe(44 + samples.length * 2);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

    // RIFF....WAVEfmt ....data
    expect(String.fromCharCode(wav[0]!, wav[1]!, wav[2]!, wav[3]!)).toBe('RIFF');
    expect(String.fromCharCode(wav[8]!, wav[9]!, wav[10]!, wav[11]!)).toBe('WAVE');
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(24_000); // 24kHz
    expect(view.getUint16(34, true)).toBe(16); // 16-bit
    expect(view.getUint32(40, true)).toBe(samples.length * 2);

    // 过载采样被安全夹紧到 Int16 边界
    expect(view.getInt16(44 + 3 * 2, true)).toBe(32767);
    expect(view.getInt16(44 + 4 * 2, true)).toBe(-32768);
  });
});

describe('mixToMono / trimSilence / clampSamplesDuration', () => {
  it('双声道平均混为单声道', () => {
    const left = new Float32Array([0.2, 0.6, -0.4]);
    const right = new Float32Array([0.4, 0.2, 0.4]);
    const mono = mixToMono([left, right]);
    expect(mono[0]).toBeCloseTo(0.3, 5);
    expect(mono[1]).toBeCloseTo(0.4, 5);
    expect(mono[2]).toBeCloseTo(0, 5);
  });

  it('裁剪首尾静音并保留安全留白', () => {
    const sr = 100;
    const samples = new Float32Array(200); // 2s
    for (let i = 80; i < 120; i += 1) samples[i] = 0.4; // 中间 0.4s 有声
    const trimmed = trimSilence(samples, sr, 0.01, 0.1); // 留白 10 samples
    expect(trimmed.length).toBe(60); // 70..130
  });

  it('全静音样本原样保留，不产生空音频', () => {
    const silent = new Float32Array(100);
    expect(trimSilence(silent, 100).length).toBe(100);
  });

  it('超长音频截断至最大 30 秒', () => {
    const longSamples = new Float32Array(TARGET_SAMPLE_RATE * 45);
    const clamped = clampSamplesDuration(longSamples, TARGET_SAMPLE_RATE, MAX_CLONE_DURATION_SEC);
    expect(clamped.length).toBe(TARGET_SAMPLE_RATE * 30);
  });
});

describe('detectSupportedAudioMime', () => {
  it('通过魔数识别 WAV 与 MP3，明确拒绝 M4A(ftyp)', () => {
    const wav = encodeMonoPcmWav(new Float32Array([0.1, -0.1]), 24_000);
    expect(detectSupportedAudioMime(wav)).toBe('audio/wav');

    const mp3Id3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00]);
    expect(detectSupportedAudioMime(mp3Id3)).toBe('audio/mpeg');

    const mp3Sync = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
    expect(detectSupportedAudioMime(mp3Sync)).toBe('audio/mpeg');

    // ISO BMFF / M4A header (....ftyp)
    const m4a = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
    expect(detectSupportedAudioMime(m4a, 'voice.m4a', 'audio/mp4')).toBeNull();
  });

  it('拒绝 ADTS AAC 与改名成 .mp3 的非 MP3 文件（>=12B 不走扩展名兜底）', () => {
    // ADTS AAC (0xFF 0xF1 / 0xFF 0xF9，layer 位为 00)
    const aac1 = new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc, 0, 0, 0, 0, 0]);
    const aac2 = new Uint8Array([0xff, 0xf9, 0x50, 0x80, 0x00, 0x1f, 0xfc, 0, 0, 0, 0, 0]);
    expect(detectSupportedAudioMime(aac1, 'clip.aac')).toBeNull();
    expect(detectSupportedAudioMime(aac2, 'clip.mp3')).toBeNull();

    // OGG 容器改名为 .mp3
    const ogg = new Uint8Array([
      0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    expect(detectSupportedAudioMime(ogg, 'disguised.mp3', 'audio/mpeg')).toBeNull();
  });
});
