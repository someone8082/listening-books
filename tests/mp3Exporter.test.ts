import { describe, expect, it } from 'vitest';
import {
  buildExportAudio,
  buildExportFileName,
  concatMp3,
  id3v2Length,
  isMp3,
  isWav,
  mergeWav,
  parseWav,
  stripId3,
} from '../src/core/mp3Exporter';

function makeId3v2(payload: number[]): Uint8Array {
  const header = new Uint8Array(10);
  header.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, payload.length]);
  return new Uint8Array([...header, ...payload]);
}

function makeId3v1(): Uint8Array {
  const tag = new Uint8Array(128);
  tag.set([0x54, 0x41, 0x47]); // 'TAG'
  return tag;
}

function makeMp3Frames(count = 4): Uint8Array {
  const frames: number[] = [];
  for (let i = 0; i < count; i += 1) {
    frames.push(0xff, 0xfb, 0x90, 0x64, i, i, i, i);
  }
  return new Uint8Array(frames);
}

function makeWav(sampleRate: number, samples: number[]): Uint8Array {
  const data = new Uint8Array(samples.length * 2);
  samples.forEach((value, index) => {
    data[index * 2] = value & 0xff;
    data[index * 2 + 1] = (value >> 8) & 0xff;
  });
  const total = 44 + data.length;
  const wav = new Uint8Array(total);
  const write = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) wav[offset + i] = text.charCodeAt(i);
  };
  write(0, 'RIFF');
  wav[4] = (36 + data.length) & 0xff;
  wav[5] = ((36 + data.length) >> 8) & 0xff;
  wav[6] = ((36 + data.length) >> 16) & 0xff;
  write(8, 'WAVE');
  write(12, 'fmt ');
  wav[16] = 16;
  wav[20] = 1;
  wav[22] = 1;
  wav[24] = sampleRate & 0xff;
  wav[25] = (sampleRate >> 8) & 0xff;
  wav[26] = (sampleRate >> 16) & 0xff;
  wav[28] = (sampleRate * 2) & 0xff;
  wav[29] = ((sampleRate * 2) >> 8) & 0xff;
  wav[32] = 2;
  wav[34] = 16;
  write(36, 'data');
  wav[40] = data.length & 0xff;
  wav[41] = (data.length >> 8) & 0xff;
  wav.set(data, 44);
  return wav;
}

describe('ID3 剥离', () => {
  it('识别 ID3v2 头长度', () => {
    const bytes = makeId3v2([1, 2, 3]);
    expect(id3v2Length(bytes)).toBe(13);
  });

  it('同时剥离头部 ID3v2 与尾部 ID3v1', () => {
    const frames = makeMp3Frames(2);
    const bytes = new Uint8Array([
      ...makeId3v2([9, 9]),
      ...frames,
      ...makeId3v1(),
    ]);
    const stripped = stripId3(bytes);
    expect(stripped.length).toBe(frames.length);
    expect(Array.from(stripped)).toEqual(Array.from(frames));
  });

  it('无标签时原样返回', () => {
    const frames = makeMp3Frames();
    expect(Array.from(stripId3(frames))).toEqual(Array.from(frames));
  });
});

describe('MP3 拼接', () => {
  it('逐段剥离后拼接，长度等于干净帧之和', () => {
    const a = new Uint8Array([...makeId3v2([1]), ...makeMp3Frames(2)]);
    const b = new Uint8Array([...makeMp3Frames(3), ...makeId3v1()]);
    const merged = concatMp3([a, b]);
    expect(merged.length).toBe(2 * 8 + 3 * 8);
    expect(isMp3(merged)).toBe(true);
  });

  it('空输入抛错', () => {
    expect(() => concatMp3([])).toThrow(/没有可拼接/);
  });
});

describe('WAV 合并', () => {
  it('识别 RIFF/WAVE', () => {
    expect(isWav(makeWav(24000, [1, 2, 3]))).toBe(true);
    expect(isWav(makeMp3Frames())).toBe(false);
  });

  it('同格式拼接 PCM 并重建头部', () => {
    const merged = mergeWav([makeWav(24000, [1, 2]), makeWav(24000, [3, 4, 5])]);
    const parsed = parseWav(merged);
    expect(parsed.sampleRate).toBe(24000);
    expect(parsed.channels).toBe(1);
    expect(parsed.data.length).toBe((2 + 3) * 2);
    expect(merged[40]).toBe(parsed.data.length & 0xff);
  });

  it('采样率不一致时拒绝合并', () => {
    expect(() => mergeWav([makeWav(24000, [1]), makeWav(16000, [2])])).toThrow(/不一致/);
  });
});

describe('buildExportAudio', () => {
  it('全 MP3 导出 mp3', () => {
    const result = buildExportAudio([
      { bytes: makeMp3Frames(2), mimeType: 'audio/mpeg' },
      { bytes: makeMp3Frames(2), mimeType: 'audio/mpeg' },
    ]);
    expect(result.mimeType).toBe('audio/mpeg');
    expect(result.extension).toBe('mp3');
  });

  it('全 WAV 导出 wav', () => {
    const result = buildExportAudio([
      { bytes: makeWav(24000, [1, 2]), mimeType: 'audio/wav' },
      { bytes: makeWav(24000, [3]), mimeType: 'audio/wav' },
    ]);
    expect(result.mimeType).toBe('audio/wav');
    expect(result.extension).toBe('wav');
  });

  it('混合格式直接拒绝，避免产出损坏文件', () => {
    expect(() =>
      buildExportAudio([
        { bytes: makeMp3Frames(), mimeType: 'audio/mpeg' },
        { bytes: makeWav(24000, [1]), mimeType: 'audio/wav' },
      ]),
    ).toThrow(/同时包含 MP3 与 WAV/);
  });

  it('空章节抛错', () => {
    expect(() => buildExportAudio([])).toThrow(/没有可导出的音频/);
  });
});

describe('buildExportFileName', () => {
  it('去除文件系统非法字符', () => {
    expect(buildExportFileName('灯下/长街', '第一章: 夜市', 'mp3')).toBe(
      '灯下_长街-第一章_ 夜市.mp3',
    );
  });

  it('空标题回退默认值', () => {
    expect(buildExportFileName('  ', '', 'wav')).toBe('未命名-章节.wav');
  });
});
