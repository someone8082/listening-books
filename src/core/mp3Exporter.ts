/**
 * 章节音频导出：纯前端 MP3 帧拼接 / WAV PCM 合并
 *
 * 规则：
 * - 全 MP3：剥离每段的 ID3v2（头部）与 ID3v1（尾部 128 字节 TAG），直接拼接 MPEG 帧流
 * - 全 WAV：解析 RIFF，校验 fmt 一致后拼接 PCM 数据并重建 44 字节头
 * - 混合格式：不强行拼接（会产生损坏文件），抛出可读错误，提示统一输出格式
 */

export interface AudioChunk {
  bytes: Uint8Array;
  mimeType: string;
}

export interface ExportResult {
  bytes: Uint8Array;
  mimeType: 'audio/mpeg' | 'audio/wav';
  extension: 'mp3' | 'wav';
  /** 是否因混合格式/规格不一致而走了解码重采样统一为 WAV */
  unifiedToWav?: boolean;
}

export interface DecodedMonoPcm {
  samples: Float32Array;
  sampleRate: number;
}

export interface UnifiedExportDeps {
  /** 可注入自定义解码器（Node 单测用）；浏览器/WebView 默认走 AudioContext.decodeAudioData */
  decodeToMonoPcm?: (chunk: AudioChunk) => Promise<DecodedMonoPcm>;
  /** 统一输出采样率，缺省 24000Hz（与 MiMo 24kHz 音频一致） */
  targetSampleRate?: number;
}

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((value, index) => bytes[offset + index] === value);
}

export function isMp3(bytes: Uint8Array): boolean {
  if (startsWith(bytes, [0x49, 0x44, 0x33])) return true; // 'ID3'
  // 帧同步 + 层号不能为 0（与 voiceRecorder 的魔数判断保持一致）
  return (
    bytes.length > 1 &&
    bytes[0] === 0xff &&
    ((bytes[1] ?? 0) & 0xe0) === 0xe0 &&
    ((bytes[1] ?? 0) & 0x06) !== 0
  );
}

export function isWav(bytes: Uint8Array): boolean {
  return startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x41, 0x56, 0x45], 8);
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16) |
    ((bytes[offset + 3] ?? 0) << 24)
  ) >>> 0;
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8)) >>> 0;
}

function writeUint32LE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

function writeUint16LE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
}

/** 计算 ID3v2 头部长度（含可选 footer）；无 ID3v2 返回 0 */
export function id3v2Length(bytes: Uint8Array): number {
  if (!startsWith(bytes, [0x49, 0x44, 0x33]) || bytes.length < 10) return 0;
  const size =
    (((bytes[6] ?? 0) & 0x7f) << 21) |
    (((bytes[7] ?? 0) & 0x7f) << 14) |
    (((bytes[8] ?? 0) & 0x7f) << 7) |
    ((bytes[9] ?? 0) & 0x7f);
  const hasFooter = ((bytes[5] ?? 0) & 0x10) !== 0;
  return 10 + size + (hasFooter ? 10 : 0);
}

/** 剥离 ID3v2 头与 ID3v1 尾（'TAG' / 'TAG+'） */
export function stripId3(bytes: Uint8Array): Uint8Array {
  let start = id3v2Length(bytes);
  let end = bytes.length;

  if (
    end >= 128 &&
    (startsWith(bytes, [0x54, 0x41, 0x47], end - 128) ||
      startsWith(bytes, [0x54, 0x41, 0x47, 0x2b], end - 128))
  ) {
    end -= 128;
  }

  if (start > end) start = end;
  return bytes.subarray(start, end);
}

/** 全 MP3：逐段剥标签后直接拼接帧流 */
export function concatMp3(chunks: readonly Uint8Array[]): Uint8Array {
  const cleaned = chunks.map((chunk) => stripId3(chunk)).filter((chunk) => chunk.length > 0);
  if (cleaned.length === 0) throw new Error('没有可拼接的 MP3 音频');

  const total = cleaned.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of cleaned) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

interface WavFormat {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  data: Uint8Array;
}

export function parseWav(bytes: Uint8Array): WavFormat {
  if (!isWav(bytes)) throw new Error('不是有效的 WAV 文件');
  let offset = 12;
  let fmt: Omit<WavFormat, 'data'> | null = null;

  while (offset + 8 <= bytes.length) {
    const chunkId = String.fromCharCode(
      bytes[offset] ?? 0,
      bytes[offset + 1] ?? 0,
      bytes[offset + 2] ?? 0,
      bytes[offset + 3] ?? 0,
    );
    const chunkSize = readUint32LE(bytes, offset + 4);
    const body = offset + 8;

    if (chunkId === 'fmt ') {
      fmt = {
        audioFormat: readUint16LE(bytes, body),
        channels: readUint16LE(bytes, body + 2),
        sampleRate: readUint32LE(bytes, body + 4),
        bitsPerSample: readUint16LE(bytes, body + 14),
      };
    } else if (chunkId === 'data') {
      if (!fmt) throw new Error('WAV 缺少 fmt 段，无法合并');
      const end = Math.min(bytes.length, body + chunkSize);
      return { ...fmt, data: bytes.subarray(body, end) };
    }

    offset = body + chunkSize + (chunkSize % 2);
  }

  throw new Error('WAV 缺少 data 段，无法合并');
}

/** 全 WAV：要求格式完全一致，拼接 PCM 并重建 44 字节头 */
export function mergeWav(chunks: readonly Uint8Array[]): Uint8Array {
  const parsed = chunks.map((chunk) => parseWav(chunk));
  if (parsed.length === 0) throw new Error('没有可合并的 WAV 音频');

  const first = parsed[0];
  if (!first) throw new Error('没有可合并的 WAV 音频');
  if (first.audioFormat !== 1) {
    throw new Error('仅支持 PCM WAV 合并导出，请改用 MP3 输出格式');
  }

  for (const current of parsed) {
    if (
      current.audioFormat !== first.audioFormat ||
      current.channels !== first.channels ||
      current.sampleRate !== first.sampleRate ||
      current.bitsPerSample !== first.bitsPerSample
    ) {
      throw new Error('各句 WAV 的采样率 / 声道 / 位深不一致，无法无损合并，请统一输出为 MP3');
    }
  }

  const dataLength = parsed.reduce((sum, item) => sum + item.data.length, 0);
  const output = new Uint8Array(44 + dataLength);
  const view = output;
  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view[offset + i] = text.charCodeAt(i);
  };

  writeAscii(0, 'RIFF');
  writeUint32LE(view, 4, 36 + dataLength);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  writeUint32LE(view, 16, 16);
  writeUint16LE(view, 20, 1);
  writeUint16LE(view, 22, first.channels);
  writeUint32LE(view, 24, first.sampleRate);
  const blockAlign = first.channels * (first.bitsPerSample / 8);
  writeUint32LE(view, 28, first.sampleRate * blockAlign);
  writeUint16LE(view, 32, blockAlign);
  writeUint16LE(view, 34, first.bitsPerSample);
  writeAscii(36, 'data');
  writeUint32LE(view, 40, dataLength);

  let offset = 44;
  for (const item of parsed) {
    output.set(item.data, offset);
    offset += item.data.length;
  }
  return output;
}

/** 统一导出入口：全 MP3 / 全 WAV，混合则拒绝 */
export function buildExportAudio(chunks: readonly AudioChunk[]): ExportResult {
  if (chunks.length === 0) throw new Error('本章没有可导出的音频');

  const mp3Chunks: Uint8Array[] = [];
  const wavChunks: Uint8Array[] = [];
  for (const chunk of chunks) {
    if (isWav(chunk.bytes) || chunk.mimeType === 'audio/wav') wavChunks.push(chunk.bytes);
    else if (isMp3(chunk.bytes) || chunk.mimeType === 'audio/mpeg') mp3Chunks.push(chunk.bytes);
    else throw new Error('存在无法识别的音频格式，无法导出');
  }

  if (mp3Chunks.length > 0 && wavChunks.length > 0) {
    throw new Error('本章音频同时包含 MP3 与 WAV，请统一输出格式后重试');
  }

  if (wavChunks.length > 0) {
    return { bytes: mergeWav(wavChunks), mimeType: 'audio/wav', extension: 'wav' };
  }
  return { bytes: concatMp3(mp3Chunks), mimeType: 'audio/mpeg', extension: 'mp3' };
}

/** 将单声道 Float32 PCM 线性重采样到目标采样率 */
export function resampleMonoPcm(
  samples: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate || samples.length === 0) return samples;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const a = samples[idx] ?? 0;
    const b = samples[Math.min(samples.length - 1, idx + 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** 将单声道 Float32 PCM 编码为标准 16-bit PCM WAV */
export function encodePcm16Wav(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataLength = samples.length * 2;
  const output = new Uint8Array(44 + dataLength);
  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) output[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, 'RIFF');
  writeUint32LE(output, 4, 36 + dataLength);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  writeUint32LE(output, 16, 16);
  writeUint16LE(output, 20, 1); // PCM
  writeUint16LE(output, 22, 1); // mono
  writeUint32LE(output, 24, sampleRate);
  writeUint32LE(output, 28, sampleRate * 2);
  writeUint16LE(output, 32, 2);
  writeUint16LE(output, 34, 16);
  writeAscii(36, 'data');
  writeUint32LE(output, 40, dataLength);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    output[offset] = int16 & 0xff;
    output[offset + 1] = (int16 >>> 8) & 0xff;
    offset += 2;
  }
  return output;
}

/** 从标准 PCM WAV 直接解出单声道 Float32 PCM（不依赖浏览器 AudioContext） */
export function decodePcmWavToMono(bytes: Uint8Array): DecodedMonoPcm {
  const wav = parseWav(bytes);
  if (wav.audioFormat !== 1 || (wav.bitsPerSample !== 16 && wav.bitsPerSample !== 8)) {
    throw new Error(`不支持直接解析此 WAV 格式（format=${wav.audioFormat}, bits=${wav.bitsPerSample}）`);
  }
  const bytesPerSample = wav.bitsPerSample / 8;
  const frameStride = wav.channels * bytesPerSample;
  const frameCount = Math.floor(wav.data.length / frameStride);
  const out = new Float32Array(frameCount);
  for (let f = 0; f < frameCount; f += 1) {
    let sum = 0;
    for (let ch = 0; ch < wav.channels; ch += 1) {
      const off = f * frameStride + ch * bytesPerSample;
      if (wav.bitsPerSample === 16) {
        const lo = wav.data[off] ?? 0;
        const hi = wav.data[off + 1] ?? 0;
        const signed = ((hi << 8) | lo) << 16 >> 16;
        sum += signed / 32768;
      } else {
        sum += ((wav.data[off] ?? 128) - 128) / 128;
      }
    }
    out[f] = sum / wav.channels;
  }
  return { samples: out, sampleRate: wav.sampleRate };
}

async function defaultDecodeChunkToMonoPcm(chunk: AudioChunk): Promise<DecodedMonoPcm> {
  if (isWav(chunk.bytes)) {
    try {
      return decodePcmWavToMono(chunk.bytes);
    } catch {
      // 回退到 Web Audio API 解码
    }
  }
  const Ctx =
    typeof globalThis !== 'undefined'
      ? ((globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ??
        (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
  if (!Ctx) {
    throw new Error('当前环境缺少音频解码器，无法将混合 MP3/WAV 统一重编码为 WAV');
  }
  const ctx = new Ctx();
  try {
    const copy = new Uint8Array(chunk.bytes.byteLength);
    copy.set(chunk.bytes);
    const audioBuffer = await ctx.decodeAudioData(copy.buffer as ArrayBuffer);
    const len = audioBuffer.length;
    const mono = new Float32Array(len);
    const chCount = audioBuffer.numberOfChannels;
    for (let ch = 0; ch < chCount; ch += 1) {
      const data = audioBuffer.getChannelData(ch);
      for (let i = 0; i < len; i += 1) mono[i] += data[i] / chCount;
    }
    return { samples: mono, sampleRate: audioBuffer.sampleRate };
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

/**
 * 统一异步导出入口（M2-2）：
 * - 全 MP3：无损剥离 ID3 并拼接 MP3 帧流；
 * - 全 WAV 且规格一致：无损合并 PCM WAV；
 * - 混合 MP3/WAV 或 WAV 采样率/声道不一致：逐段解码为单声道 PCM、重采样对齐后输出标准 16-bit WAV（绝不改扩展名伪装）。
 */
export async function buildExportAudioUnified(
  chunks: readonly AudioChunk[],
  deps: UnifiedExportDeps = {},
): Promise<ExportResult> {
  if (chunks.length === 0) throw new Error('本章没有可导出的音频');
  let mp3Count = 0;
  let wavCount = 0;
  for (const chunk of chunks) {
    if (isWav(chunk.bytes) || chunk.mimeType === 'audio/wav') wavCount += 1;
    else if (isMp3(chunk.bytes) || chunk.mimeType === 'audio/mpeg') mp3Count += 1;
    else throw new Error('存在无法识别的音频格式，无法导出');
  }

  if (mp3Count > 0 && wavCount === 0) {
    return { bytes: concatMp3(chunks.map((c) => c.bytes)), mimeType: 'audio/mpeg', extension: 'mp3', unifiedToWav: false };
  }
  if (wavCount > 0 && mp3Count === 0) {
    try {
      return { bytes: mergeWav(chunks.map((c) => c.bytes)), mimeType: 'audio/wav', extension: 'wav', unifiedToWav: false };
    } catch {
      // WAV 规格不一致时走统一重采样 PCM 合并
    }
  }

  // 混合 MP3/WAV 或 WAV 规格不一致：逐段解码、重采样对齐后输出标准 PCM WAV
  const decoder = deps.decodeToMonoPcm ?? defaultDecodeChunkToMonoPcm;
  const targetRate = deps.targetSampleRate ?? 24_000;
  const decodedList: Float32Array[] = [];
  let totalSamples = 0;
  for (const chunk of chunks) {
    const pcm = await decoder(chunk);
    const aligned = resampleMonoPcm(pcm.samples, pcm.sampleRate, targetRate);
    decodedList.push(aligned);
    totalSamples += aligned.length;
  }
  const merged = new Float32Array(totalSamples);
  let offset = 0;
  for (const part of decodedList) {
    merged.set(part, offset);
    offset += part.length;
  }
  return {
    bytes: encodePcm16Wav(merged, targetRate),
    mimeType: 'audio/wav',
    extension: 'wav',
    unifiedToWav: true,
  };
}

/** 书名-章节名.mp3（去掉文件系统非法字符） */
export function buildExportFileName(bookTitle: string, chapterTitle: string, extension: string): string {
  const sanitize = (text: string): string =>
    text
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
  const book = sanitize(bookTitle) || '未命名';
  const chapter = sanitize(chapterTitle) || '章节';
  return `${book}-${chapter}.${extension}`;
}
