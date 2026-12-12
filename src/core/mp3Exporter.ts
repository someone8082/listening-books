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
