/**
 * HTMLAudioElement 播放后端（Blob URL + preservesPitch）
 *
 * 仅此模块接触 Audio；PlayerEngine / player.ts 只拿到位置与时长。
 * Blob URL 在每句结束时立即回收，避免长章节累积内存。
 */

export interface PlayAudioOptions {
  rate: number;
  /** 起播位置（秒），用于跨句快进后的偏移 */
  startAtSec?: number;
}

export interface AudioBackendSnapshot {
  positionSec: number;
  durationSec: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export class HtmlAudioBackend {
  private element: HTMLAudioElement | null = null;
  private objectUrl: string | null = null;

  /** 当前音频是否可做秒级定位 */
  get available(): boolean {
    return this.element !== null && this.objectUrl !== null;
  }

  get positionSec(): number {
    return this.element?.currentTime ?? 0;
  }

  get durationSec(): number {
    const duration = this.element?.duration;
    return typeof duration === 'number' && Number.isFinite(duration) ? duration : 0;
  }

  snapshot(): AudioBackendSnapshot {
    return { positionSec: this.positionSec, durationSec: this.durationSec };
  }

  private ensureElement(): HTMLAudioElement {
    if (this.element) return this.element;
    const element = new Audio();
    element.preload = 'auto';
    // 保持音高不变调（2.0x–3.0x 不尖锐），三种前缀兼容旧内核
    const pitched = element as HTMLAudioElement & {
      preservesPitch?: boolean;
      webkitPreservesPitch?: boolean;
      mozPreservesPitch?: boolean;
    };
    pitched.preservesPitch = true;
    pitched.webkitPreservesPitch = true;
    pitched.mozPreservesPitch = true;
    this.element = element;
    return element;
  }

  /** 播放一段 Blob，resolve 于自然播完或被 stop() */
  async play(blob: Blob, options: PlayAudioOptions): Promise<void> {
    this.stop();

    const url = URL.createObjectURL(blob);
    this.objectUrl = url;
    const element = this.ensureElement();
    element.src = url;
    element.playbackRate = clamp(options.rate, 0.5, 3);
    element.currentTime = options.startAtSec ?? 0;

    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          element.onended = null;
          element.onerror = null;
          element.onpause = null;
        };

        element.onended = () => {
          cleanup();
          resolve();
        };
        element.onerror = () => {
          cleanup();
          reject(new Error('音频播放失败，可能是格式不受支持'));
        };

        element.play().catch((error: unknown) => {
          cleanup();
          reject(error instanceof Error ? error : new Error('音频播放被浏览器拒绝'));
        });
      });
    } finally {
      this.releaseUrl();
      if (this.element) {
        this.element.removeAttribute('src');
        this.element.load();
      }
    }
  }

  pause(): void {
    this.element?.pause();
  }

  resume(): void {
    void this.element?.play().catch(() => {});
  }

  setRate(rate: number): void {
    if (this.element) this.element.playbackRate = clamp(rate, 0.5, 3);
  }

  seek(seconds: number): void {
    const element = this.element;
    if (!element) return;
    const duration = Number.isFinite(element.duration) ? element.duration : seconds;
    element.currentTime = clamp(seconds, 0, Math.max(0, duration));
  }

  stop(): void {
    const element = this.element;
    if (element) {
      element.pause();
      element.onended = null;
      element.onerror = null;
    }
    this.releaseUrl();
  }

  private releaseUrl(): void {
    if (!this.objectUrl) return;
    URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
  }
}

export const audioBackend = new HtmlAudioBackend();
