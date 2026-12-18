/**
 * 自定义 OpenAI 兼容 TTS 协议客户端（M3，纯 TypeScript，统一走 httpClient）
 *
 * 规格依据：设计规格书 §1.2、主线交付计划 M3
 * - 端点：POST {baseUrl}/audio/speech（OpenAI Audio Speech 兼容接口）
 * - 鉴权：Authorization: Bearer {apiKey}
 * - 独立凭据、独立缓存键，换端点清 Key
 * - 串行队列（并发度 1）+ AbortController 中断 + 魔数识别 MP3/WAV
 */

import type { AudioMimeType, CustomTtsSettings } from '../types/models';
import {
  defaultHttpTransport,
  httpRequest,
  joinEndpoint,
  type HttpTransport,
} from './httpClient';
import { isMp3, isWav } from './mp3Exporter';
import { cleanTextForTts } from './mimoTts';

export interface CustomTtsRequest {
  text: string;
  voice?: string;
  speed?: number;
  responseFormat?: 'mp3' | 'wav';
  signal?: AbortSignal;
}

export interface CustomTtsResult {
  bytes: Uint8Array;
  mimeType: AudioMimeType;
  blob: Blob;
  model: string;
  voice: string;
}

export interface CustomTtsDeps {
  transport?: HttpTransport;
}

export class CustomTtsError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'CustomTtsError';
    this.status = status;
  }
}

export function isCustomTtsReady(settings: CustomTtsSettings | undefined): boolean {
  if (!settings || !settings.enabled) return false;
  return Boolean(
    settings.apiKey.trim() &&
      settings.baseUrl.trim() &&
      settings.model.trim() &&
      settings.voice.trim(),
  );
}

export function customSpeechEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (/\/audio\/speech$/i.test(trimmed)) return trimmed;
  return joinEndpoint(trimmed, '/audio/speech');
}

function detectAudioMime(bytes: Uint8Array, contentTypeHeader = ''): AudioMimeType {
  if (isWav(bytes)) return 'audio/wav';
  if (isMp3(bytes)) return 'audio/mpeg';
  if (/wav/i.test(contentTypeHeader)) return 'audio/wav';
  return 'audio/mpeg';
}

class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

const customQueue = new SerialQueue();

export async function synthesizeCustomTts(
  request: CustomTtsRequest,
  settings: CustomTtsSettings,
  deps: CustomTtsDeps = {},
): Promise<CustomTtsResult> {
  if (!settings.enabled) {
    throw new CustomTtsError('尚未启用自定义 OpenAI 兼容 TTS', 400);
  }
  const apiKey = settings.apiKey.trim();
  const baseUrl = settings.baseUrl.trim();
  const model = settings.model.trim();
  const voice = (request.voice ?? settings.voice).trim();
  if (!apiKey) throw new CustomTtsError('请先填写自定义 TTS API Key', 401);
  if (!baseUrl) throw new CustomTtsError('请先填写自定义 TTS Base URL', 400);
  if (!model) throw new CustomTtsError('请先填写自定义 TTS 模型名', 400);
  if (!voice) throw new CustomTtsError('请先填写自定义 TTS 音色名', 400);

  const input = cleanTextForTts(request.text);
  if (!input) {
    throw new CustomTtsError('待合成文本为空', 400);
  }

  const url = customSpeechEndpoint(baseUrl);
  if (!/^https?:\/\//i.test(url)) {
    throw new CustomTtsError('自定义 TTS Base URL 无效，需以 https:// 或 http:// 开头', 400);
  }

  const responseFormat = request.responseFormat ?? 'mp3';
  const body = JSON.stringify({
    model,
    voice,
    input,
    response_format: responseFormat,
    ...(request.speed ? { speed: request.speed } : {}),
  });

  return customQueue.enqueue(async () => {
    if (request.signal?.aborted) {
      const err = new Error('请求已取消');
      err.name = 'AbortError';
      throw err;
    }

    const resp = await httpRequest(
      {
        url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body,
        responseType: 'binary',
        signal: request.signal,
      },
      deps.transport ?? defaultHttpTransport,
    );

    if (resp.status !== 200) {
      let detail = resp.text?.slice(0, 160).trim() ?? '';
      if (!detail && resp.bytes && resp.bytes.length > 0) {
        try {
          detail = new TextDecoder('utf-8').decode(resp.bytes).slice(0, 160).trim();
        } catch {
          detail = '';
        }
      }
      throw new CustomTtsError(
        `自定义 TTS 合成失败（HTTP ${resp.status}）${detail ? `：${detail}` : ''}`,
        resp.status,
      );
    }

    let bytes = resp.bytes;
    if ((!bytes || bytes.length === 0) && resp.text) {
      // 兼容少数网关返回 JSON { audio: base64 }
      try {
        const parsed = JSON.parse(resp.text) as { audio?: string; data?: string };
        const b64 = parsed.audio ?? parsed.data;
        if (typeof b64 === 'string' && b64.length > 0) {
          const binary = atob(b64.replace(/^data:[^;]+;base64,/, ''));
          const out = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
          bytes = out;
        }
      } catch {
        // ignore
      }
    }

    if (!bytes || bytes.length < 32) {
      throw new CustomTtsError('自定义 TTS 返回音频为空或格式无效', 200);
    }

    const contentType = resp.headers['content-type'] ?? '';
    const mimeType = detectAudioMime(bytes, contentType);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy.buffer as ArrayBuffer], { type: mimeType });
    return { bytes: copy, mimeType, blob, model, voice };
  });
}

export async function testCustomTtsConnection(
  settings: CustomTtsSettings,
  deps: CustomTtsDeps = {},
): Promise<{ ok: boolean; message: string; result?: CustomTtsResult }> {
  try {
    const result = await synthesizeCustomTts(
      { text: '风轻轻吹过长街，这是自定义语音合成试听。', responseFormat: 'mp3' },
      { ...settings, enabled: true },
      deps,
    );
    return {
      ok: true,
      message: `连接成功（${result.model} · ${result.voice} · ${Math.round(result.bytes.byteLength / 1024)} KB）`,
      result,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : '自定义 TTS 测试失败',
    };
  }
}
