/**
 * 屏幕常亮适配器（Web Wake Lock API）。
 * 不支持或用户拒绝时返回 null，调用方静默降级，不阻塞播放。
 */

interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
  addEventListener(type: 'release', listener: () => void): void;
}

interface WakeLockLike {
  request(type: 'screen'): Promise<WakeLockSentinelLike>;
}

export interface WakeLockHandle {
  release(): Promise<void>;
  readonly active: boolean;
}

function getWakeLock(): WakeLockLike | null {
  if (typeof navigator === 'undefined') return null;
  return (navigator as Navigator & { wakeLock?: WakeLockLike }).wakeLock ?? null;
}

export function isWakeLockSupported(): boolean {
  return getWakeLock() !== null;
}

export async function requestWakeLock(): Promise<WakeLockHandle | null> {
  const wakeLock = getWakeLock();
  if (!wakeLock) return null;

  try {
    const sentinel = await wakeLock.request('screen');
    let active = true;

    const handle: WakeLockHandle = {
      get active() {
        return active && !sentinel.released;
      },
      async release() {
        if (sentinel.released) return;
        active = false;
        await sentinel.release();
      },
    };

    sentinel.addEventListener('release', () => {
      active = false;
    });

    return handle;
  } catch {
    // 页面不可见、电量过低或被系统策略拒绝：静默失败
    return null;
  }
}
