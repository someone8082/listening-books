/**
 * 克隆参考音频预处理、录音与 Blob URL 播放核心
 *
 * 规格依据：设计规格书 v1.1 §3.2 / §3.3.2 / §7.1
 * - 纯 TS 编码器：24kHz 单声道 16-bit PCM WAV、静音裁剪、30s 上限截断、分块 Base64
 * - 格式约束：小米 MiMo 仅支持 mp3/wav（不支持 m4a），非 mp3/wav 或 >2MB 自动转 24kHz WAV
 * - 播放约束：严禁使用 `new Audio("data:...")`，一律使用 `Blob + URL.createObjectURL`
 */

import type { AudioMimeType } from '../types/models';

export const TARGET_SAMPLE_RATE = 24_000;
export const MIN_CLONE_DURATION_SEC = 1;
export const RECOMMENDED_MIN_DURATION_SEC = 10;
export const MAX_CLONE_DURATION_SEC = 30;
export const MAX_RAW_PASSTHROUGH_BYTES = 2 * 1024 * 1024;
export const MAX_MIMO_AUDIO_BYTES = 10 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Base64 与字节转换（分块处理，避免大音频触发 apply 参数栈溢出）
// ---------------------------------------------------------------------------

const BASE64_CHUNK_SIZE = 0x8000;

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  if (!cleaned) return new Uint8Array(0);
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(cleaned, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(cleaned);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 魔数检测（严格识别 mp3 / wav，m4a/ogg/webm 返回 null 触发转码）
// ---------------------------------------------------------------------------

export function detectSupportedAudioMime(
  bytes: Uint8Array,
  fileName?: string,
  declaredType?: string,
): AudioMimeType | null {
  // RIFF....WAVE
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return 'audio/wav';
  }

  // MP4 / M4A (ftyp box) — MiMo 明确不支持，必须转码
  if (
    bytes.length >= 8 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return null;
  }

  // MP3: ID3 tag 或合法 MPEG 音频帧同步字（0xFF + sync 11bit + layer bits != 00，排除 ADTS AAC 0xFFF1/0xFFF9）
  if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return 'audio/mpeg';
  }
  if (
    bytes.length >= 2 &&
    bytes[0] === 0xff &&
    ((bytes[1] ?? 0) & 0xe0) === 0xe0 &&
    ((bytes[1] ?? 0) & 0x06) !== 0
  ) {
    return 'audio/mpeg';
  }

  // 仅当样本极短（<12B，如单测 stub）时才按扩展名/MIME 兜底；正常文件魔数不匹配一律返回 null 触发转码，防止改名 OGG/AAC 绕过
  if (bytes.length >= 12) {
    return null;
  }

  const lowerName = (fileName ?? '').toLowerCase();
  const lowerType = (declaredType ?? '').toLowerCase();
  if (lowerName.endsWith('.m4a') || lowerType.includes('mp4') || lowerType.includes('m4a')) {
    return null;
  }
  if (lowerName.endsWith('.wav') || lowerType === 'audio/wav' || lowerType === 'audio/x-wav') {
    return 'audio/wav';
  }
  if (lowerName.endsWith('.mp3') || lowerType === 'audio/mpeg' || lowerType === 'audio/mp3') {
    return 'audio/mpeg';
  }
  return null;
}

// ---------------------------------------------------------------------------
// 纯 TS PCM 音频处理：混单声道 / 首尾静音裁剪 / 30s 截断 / 16-bit WAV 编码
// ---------------------------------------------------------------------------

export function mixToMono(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0);
  const first = channels[0]!;
  if (channels.length === 1) return new Float32Array(first);
  const length = first.length;
  const mono = new Float32Array(length);
  const scale = 1 / channels.length;
  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    for (let c = 0; c < channels.length; c += 1) {
      sum += channels[c]?.[i] ?? 0;
    }
    mono[i] = sum * scale;
  }
  return mono;
}

export function trimSilence(
  samples: Float32Array,
  sampleRate: number,
  threshold = 0.008,
  padSec = 0.12,
): Float32Array {
  if (samples.length === 0) return samples;
  let start = 0;
  let end = samples.length - 1;

  while (start < samples.length && Math.abs(samples[start] ?? 0) < threshold) {
    start += 1;
  }
  if (start >= samples.length) {
    // 全静音时保留原样，避免返回 0 长度触发编码异常
    return samples;
  }
  while (end > start && Math.abs(samples[end] ?? 0) < threshold) {
    end -= 1;
  }

  const pad = Math.round(padSec * sampleRate);
  const from = Math.max(0, start - pad);
  const to = Math.min(samples.length, end + 1 + pad);
  return samples.subarray(from, to);
}

export function clampSamplesDuration(
  samples: Float32Array,
  sampleRate: number,
  maxDurationSec = MAX_CLONE_DURATION_SEC,
): Float32Array {
  const maxSamples = Math.max(1, Math.floor(sampleRate * maxDurationSec));
  if (samples.length <= maxSamples) return samples;
  return samples.subarray(0, maxSamples);
}

/** 将单声道 Float32 PCM (-1..1) 编码为标准 44 字节头 16-bit PCM WAV */
export function encodeMonoPcmWav(
  samples: Float32Array,
  sampleRate = TARGET_SAMPLE_RATE,
): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

// ---------------------------------------------------------------------------
// 浏览器端音频预处理（Web Audio 重采样至 24kHz 单声道 WAV）
// ---------------------------------------------------------------------------

export interface PreparedVoiceAudio {
  mimeType: AudioMimeType;
  base64Data: string;
  durationSec: number;
  sizeBytes: number;
  wasTranscoded: boolean;
}

export interface PrepareVoiceOptions {
  /** 是否在满足 mp3/wav 且 ≤2MB 时直接保留原文件 */
  preserveOriginal?: boolean;
  targetSampleRate?: number;
  maxDurationSec?: number;
}

function createAudioContext(): AudioContext {
  const Ctor =
    window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) throw new Error('当前浏览器不支持 Web Audio 解码');
  return new Ctor();
}

async function decodeAudioBytes(arrayBuffer: ArrayBuffer): Promise<AudioBuffer> {
  const ctx = createAudioContext();
  try {
    // slice(0) 避免部分浏览器 detach 原始 buffer
    return await ctx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function resampleBufferToMono(
  decoded: AudioBuffer,
  targetSampleRate: number,
): Promise<Float32Array> {
  const channelData: Float32Array[] = [];
  for (let ch = 0; ch < decoded.numberOfChannels; ch += 1) {
    channelData.push(decoded.getChannelData(ch));
  }
  const mono = mixToMono(channelData);

  if (decoded.sampleRate === targetSampleRate || typeof OfflineAudioContext === 'undefined') {
    return mono;
  }

  const targetLength = Math.max(1, Math.ceil((mono.length / decoded.sampleRate) * targetSampleRate));
  const offline = new OfflineAudioContext(1, targetLength, targetSampleRate);
  const srcBuffer = offline.createBuffer(1, mono.length, decoded.sampleRate);
  srcBuffer.copyToChannel(new Float32Array(mono), 0);
  const source = offline.createBufferSource();
  source.buffer = srcBuffer;
  source.connect(offline.destination);
  source.start(0);
  const rendered = await offline.startRendering();
  return new Float32Array(rendered.getChannelData(0));
}

export async function prepareClonedVoiceAudio(
  file: Blob,
  fileName: string,
  options: PrepareVoiceOptions = {},
): Promise<PreparedVoiceAudio> {
  if (file.size === 0) {
    throw new Error('音频文件为空，请选择包含人声的音频');
  }

  const arrayBuffer = await file.arrayBuffer();
  const rawBytes = new Uint8Array(arrayBuffer);
  const detectedMime = detectSupportedAudioMime(rawBytes, fileName, file.type);
  const targetSampleRate = options.targetSampleRate ?? TARGET_SAMPLE_RATE;
  const maxDurationSec = options.maxDurationSec ?? MAX_CLONE_DURATION_SEC;

  // 选项：对 ≤2MB 且时长 ≤30s 的标准 MP3/WAV 直接保留原音（超长则继续走裁剪转码链路）
  if (options.preserveOriginal && detectedMime && rawBytes.byteLength <= MAX_RAW_PASSTHROUGH_BYTES) {
    let durationSec = 0;
    try {
      const decoded = await decodeAudioBytes(arrayBuffer);
      durationSec = Number(decoded.duration.toFixed(2));
    } catch {
      // 解码失败时不能以 0 秒静默放行：那样会绕过 1s / 30s 校验
      throw new Error('无法解码该音频文件，无法校验时长，请提供标准的 MP3 或 WAV');
    }
    if (durationSec > 0 && durationSec < MIN_CLONE_DURATION_SEC) {
      throw new Error(`参考音频过短（${durationSec}s），请提供至少 ${MIN_CLONE_DURATION_SEC} 秒的清晰人声`);
    }
    if (durationSec <= maxDurationSec) {
      return {
        mimeType: detectedMime,
        base64Data: bytesToBase64(rawBytes),
        durationSec,
        sizeBytes: rawBytes.byteLength,
        wasTranscoded: false,
      };
    }
  }

  let decoded: AudioBuffer;
  try {
    decoded = await decodeAudioBytes(arrayBuffer);
  } catch {
    throw new Error('无法解码该音频文件，请提供标准的 MP3 或 WAV 音频');
  }

  const resampled = await resampleBufferToMono(decoded, targetSampleRate);
  const actualRate =
    typeof OfflineAudioContext !== 'undefined' ? targetSampleRate : decoded.sampleRate;
  const trimmed = trimSilence(resampled, actualRate);
  const clamped = clampSamplesDuration(trimmed, actualRate, maxDurationSec);
  const finalDurationSec = Number((clamped.length / actualRate).toFixed(2));
  if (finalDurationSec < MIN_CLONE_DURATION_SEC) {
    throw new Error(`裁剪静音后有效人声不足 ${MIN_CLONE_DURATION_SEC} 秒，请重新录制或换一段清晰人声`);
  }
  const wavBytes = encodeMonoPcmWav(clamped, actualRate);

  if (wavBytes.byteLength > MAX_MIMO_AUDIO_BYTES) {
    throw new Error('处理后的音频仍超过 10MB 上限，请裁剪至 30 秒以内重试');
  }

  return {
    mimeType: 'audio/wav',
    base64Data: bytesToBase64(wavBytes),
    durationSec: finalDurationSec,
    sizeBytes: wavBytes.byteLength,
    wasTranscoded: true,
  };
}

// ---------------------------------------------------------------------------
// 麦克风现场录制
// ---------------------------------------------------------------------------

export interface MicRecordingSession {
  stop(): Promise<Blob>;
  cancel(): void;
}

export function isMicRecordingSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined'
  );
}

export interface MicRecordingOptions {
  /** 实时音量波形回调（16 段 0..1 归一化电平，供录音可视化） */
  onLevel?: (levels: number[]) => void;
}

export async function startMicRecording(options: MicRecordingOptions = {}): Promise<MicRecordingSession> {
  if (!isMicRecordingSupported()) {
    throw new Error('当前环境不支持麦克风录音，请改用本地上传 MP3/WAV');
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const preferredTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', ''];
  const mimeType = preferredTypes.find((type) => !type || MediaRecorder.isTypeSupported(type)) ?? '';

  const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  const chunks: Blob[] = [];

  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) chunks.push(event.data);
  };

  let meterCtx: AudioContext | null = null;
  let meterTimer: ReturnType<typeof setInterval> | null = null;
  if (options.onLevel && typeof window !== 'undefined') {
    try {
      const ctx = createAudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const barCount = 16;
      meterCtx = ctx;
      meterTimer = setInterval(() => {
        analyser.getByteTimeDomainData(data);
        const step = Math.max(1, Math.floor(data.length / barCount));
        const levels: number[] = [];
        for (let b = 0; b < barCount; b += 1) {
          let peak = 0;
          const start = b * step;
          const end = Math.min(data.length, start + step);
          for (let i = start; i < end; i += 1) {
            const dev = Math.abs((data[i] ?? 128) - 128) / 128;
            if (dev > peak) peak = dev;
          }
          levels.push(Math.min(1, Math.max(0.08, peak * 2.6)));
        }
        options.onLevel?.(levels);
      }, 80);
    } catch {
      // 波形分析器不可用时静默降级，不影响录音本身
    }
  }

  const cleanupResources = (): void => {
    if (meterTimer !== null) {
      clearInterval(meterTimer);
      meterTimer = null;
    }
    if (meterCtx) {
      const toClose = meterCtx;
      meterCtx = null;
      void toClose.close().catch(() => {});
    }
    for (const track of stream.getTracks()) track.stop();
  };

  recorder.start(250);

  return {
    stop() {
      return new Promise<Blob>((resolve, reject) => {
        if (recorder.state === 'inactive') {
          cleanupResources();
          resolve(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
          return;
        }
        recorder.onstop = () => {
          cleanupResources();
          resolve(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
        };
        recorder.onerror = () => {
          cleanupResources();
          reject(new Error('录音过程中发生错误，请重试'));
        };
        recorder.stop();
      });
    },
    cancel() {
      if (recorder.state !== 'inactive') {
        recorder.onstop = null;
        recorder.stop();
      }
      cleanupResources();
    },
  };
}

// ---------------------------------------------------------------------------
// Blob URL 安全播放器（严禁使用 data: URI + Audio）
// ---------------------------------------------------------------------------

export interface AudioPlaybackHandle {
  stop(): void;
  readonly finished: Promise<void>;
}

const MEDIA_ERROR_LABELS: Record<number, string> = {
  1: '音频播放被中止',
  2: '音频网络读取错误',
  3: '音频解码失败',
  4: '当前浏览器不支持该音频格式',
};

export function createAudioBlob(bytes: Uint8Array, mimeType: string): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], { type: mimeType });
}

export function createBlobFromBase64(base64: string, mimeType: string): Blob {
  return createAudioBlob(base64ToBytes(base64), mimeType);
}

/** 使用 ObjectURL 播放音频 Blob，结束或停止后自动 revoke 释放内存 */
export function playAudioBlob(
  blob: Blob,
  options: { rate?: number } = {},
): AudioPlaybackHandle {
  const objectUrl = URL.createObjectURL(blob);
  const audio = new Audio(objectUrl);

  if (options.rate && Number.isFinite(options.rate)) {
    audio.playbackRate = options.rate;
  }
  const pitchAware = audio as HTMLAudioElement & {
    preservesPitch?: boolean;
    mozPreservesPitch?: boolean;
    webkitPreservesPitch?: boolean;
  };
  pitchAware.preservesPitch = true;
  pitchAware.mozPreservesPitch = true;
  pitchAware.webkitPreservesPitch = true;

  let settled = false;
  let revokeDone = false;

  const cleanup = (): void => {
    if (!revokeDone) {
      revokeDone = true;
      URL.revokeObjectURL(objectUrl);
    }
  };

  let resolveFinished!: () => void;
  let rejectFinished!: (error: Error) => void;

  const finished = new Promise<void>((resolve, reject) => {
    resolveFinished = resolve;
    rejectFinished = reject;
  });

  const finishOk = (): void => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveFinished();
  };

  const finishErr = (error: Error): void => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectFinished(error);
  };

  audio.onended = finishOk;
  audio.onerror = () => {
    const code = audio.error?.code ?? 0;
    finishErr(new Error(MEDIA_ERROR_LABELS[code] ?? '音频播放失败'));
  };

  void audio.play().catch((error: unknown) => {
    finishErr(error instanceof Error ? error : new Error('音频播放被浏览器阻止'));
  });

  return {
    stop() {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.src = '';
      finishOk();
    },
    finished,
  };
}
