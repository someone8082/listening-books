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
  /** 起播比例（0–1，基于整段时长），用于合并块内「从某一句中途开始」 */
  startAtFraction?: number;
  /** 实际收到 HTMLAudioElement `playing` 事件时回调（区别于调用 play() 本身） */
  onPlaying?: () => void;
}

export interface AudioBackendSnapshot {
  positionSec: number;
  durationSec: number;
}

export interface AudioPreflightOptions {
  /** 有界等待 `canplay`；默认 10 秒。 */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** 播放失败的明确分类：只有 decode 才允许进入「确认内容损坏」的坏缓存处理路径。 */
export type AudioPlaybackFailureKind = 'decode' | 'unsupported' | 'interrupted' | 'permission' | 'unknown';

export class AudioPlaybackError extends Error {
  readonly kind: AudioPlaybackFailureKind;
  constructor(kind: AudioPlaybackFailureKind, message: string) {
    super(message);
    this.name = 'AudioPlaybackError';
    this.kind = kind;
  }
}

function classifyPlayRejection(error: unknown): AudioPlaybackError {
  if (error instanceof AudioPlaybackError) return error;
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError') {
    return new AudioPlaybackError('permission', '音频播放被浏览器拒绝（权限不足或未获得用户手势）');
  }
  if (name === 'AbortError') return new AudioPlaybackError('interrupted', '音频播放被中断');
  if (name === 'NotSupportedError') return new AudioPlaybackError('unsupported', '音频格式不受支持');
  if (name === 'NotReadableError') return new AudioPlaybackError('unknown', '音频设备或系统读取失败');
  return new AudioPlaybackError('unknown', error instanceof Error ? error.message : '音频播放失败');
}

function classifyMediaElementError(element: HTMLAudioElement): AudioPlaybackError {
  const code = element.error?.code;
  // MediaError: 1=MEDIA_ERR_ABORTED, 2=MEDIA_ERR_NETWORK, 3=MEDIA_ERR_DECODE, 4=MEDIA_ERR_SRC_NOT_SUPPORTED
  if (code === 3) return new AudioPlaybackError('decode', '音频解码失败');
  if (code === 4) return new AudioPlaybackError('unsupported', '音频格式不受支持');
  if (code === 1) return new AudioPlaybackError('interrupted', '音频播放被中断');
  return new AudioPlaybackError('unknown', '音频播放失败');
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export class HtmlAudioBackend {
  private element: HTMLAudioElement | null = null;
  private objectUrl: string | null = null;
  /** stop() 时必须主动结束挂起的 play() Promise，否则调用方的 finally 永不执行 */
  private pendingResolve: (() => void) | null = null;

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
    // 元素是复用单例：先清 src 再赋新值，避免上一次已撤销的 URL 干扰元数据
    element.removeAttribute('src');
    element.src = url;
    element.playbackRate = clamp(options.rate, 0.5, 3);

    const self = this;

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        /** 本次 play 注册的 loadedmetadata 监听（stop / 结算时必须摘除，否则会串味到下一句） */
        let seekListener: (() => void) | null = null;
        const playingListener = (): void => {
          options.onPlaying?.();
        };

        function cleanup(): void {
          element.onended = null;
          element.onerror = null;
          element.removeEventListener('playing', playingListener);
          if (seekListener) {
            element.removeEventListener('loadedmetadata', seekListener);
            seekListener = null;
          }
          element.muted = false;
          // 只清理自己挂的结算句柄，避免旧 play 的 finally 抹掉新 play 的
          if (self.pendingResolve === settleFromStop) self.pendingResolve = null;
        }

        function settle(error?: Error): void {
          if (settled) return;
          settled = true;
          cleanup();
          if (error) reject(error);
          else resolve();
        }

        /** stop() 通过它结算：按「正常结束」返回，让调用方 finally 照常清理 */
        function settleFromStop(): void {
          // 播放被 stop() 打断不是「自然结束」：用 interrupted 分类让调用方能区分
          settle(new AudioPlaybackError('interrupted', '音频播放被中断'));
        }

        self.pendingResolve = settleFromStop;

        element.onended = () => settle();
        element.onerror = () => settle(classifyMediaElementError(element));
        element.addEventListener('playing', playingListener, { once: true });

        const startAt = options.startAtSec ?? 0;
        const startFraction = options.startAtFraction ?? 0;
        const needsSeek = startAt > 0 || startFraction > 0;
        if (needsSeek) {
          seekListener = (): void => {
            seekListener = null;
            try {
              if (startFraction > 0) {
                const dur = Number.isFinite(element.duration) ? element.duration : 0;
                element.currentTime = Math.max(0, Math.min(1, startFraction)) * dur;
              } else {
                element.currentTime = startAt;
              }
            } catch {
              // 极短音频可能无法定位到末尾，忽略
            } finally {
              element.muted = false;
            }
          };
          // readyState === 0 时直接赋值会被浏览器忽略，必须等元数据
          if (element.readyState >= 1) seekListener();
          else element.addEventListener('loadedmetadata', seekListener, { once: true });
        }
        // 段内中途起播：元数据就绪前先静音，避免漏出段首几十毫秒声音（保留用户手势不触发 autoplay 拦截）
        if (needsSeek && element.readyState < 1) element.muted = true;

        element.play().catch((error: unknown) => {
          settle(classifyPlayRejection(error));
        });
      });
    } finally {
      // 只有仍持有本次 Blob 时才清理：并发 play() 时旧调用的 finally 不能清掉新句的 src
      if (this.objectUrl === url) {
        this.releaseUrl();
        element.removeAttribute('src');
        element.load();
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
      element.muted = false;
    }
    // 主动结束挂起的 play()，让调用方 finally 正常清理定时器与进度 store
    const resolve = this.pendingResolve;
    this.pendingResolve = null;
    resolve?.();
    this.releaseUrl();
    if (element) {
      element.removeAttribute('src');
      element.load();
    }
  }

  private releaseUrl(): void {
    if (!this.objectUrl) return;
    URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
  }
}

/**
 * 在独立、静音且不调用 play() 的 HTMLAudioElement 上做可播放预检。
 * 只监听 canplay/error，不触碰共享的 active playback element，因此不会打断当前句。
 */
export function validateAudioBlobPlayable(
  blob: Blob,
  options: AudioPreflightOptions = {},
): Promise<void> {
  if (!blob || blob.size === 0) return Promise.reject(new AudioPlaybackError('decode', '音频内容为空'));
  if (options.signal?.aborted) {
    return Promise.reject(new AudioPlaybackError('interrupted', '音频预检已取消'));
  }
  if (typeof Audio === 'undefined') {
    return Promise.reject(new AudioPlaybackError('unsupported', '当前环境不支持音频可播放预检'));
  }

  return new Promise<void>((resolve, reject) => {
    const element = new Audio();
    element.preload = 'auto';
    element.muted = true;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let url: string | null = null;

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      element.removeEventListener('canplay', onCanPlay);
      element.removeEventListener('error', onError);
      options.signal?.removeEventListener('abort', onAbort);
      element.pause();
      element.removeAttribute('src');
      element.load();
      if (url) {
        URL.revokeObjectURL(url);
        url = null;
      }
    };

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };

    const onCanPlay = (): void => finish();
    const onError = (): void => finish(classifyMediaElementError(element));
    const onAbort = (): void =>
      finish(new AudioPlaybackError('interrupted', '音频预检已取消'));

    element.addEventListener('canplay', onCanPlay, { once: true });
    element.addEventListener('error', onError, { once: true });
    options.signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(
      () => finish(new AudioPlaybackError('unknown', '等待音频可播放状态超时')),
      Math.max(1, options.timeoutMs ?? 10_000),
    );

    try {
      url = URL.createObjectURL(blob);
      element.src = url;
      element.load();
    } catch (error) {
      finish(
        error instanceof Error
          ? error
          : new AudioPlaybackError('unknown', '无法读取待验证音频'),
      );
    }
  });
}

export const audioBackend = new HtmlAudioBackend();
