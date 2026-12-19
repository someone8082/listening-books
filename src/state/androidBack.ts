/**
 * Android 系统返回键 / 手势返回的前端桥（V2.0 M1）。
 *
 * MainActivity 通过 OnBackPressedCallback 调起 window.__qgHandleAndroidBack()：
 *  - 返回 true：前端已消费（弹窗 → 设置路由栈 → 非书架 Tab 回书架）
 *  - 返回 false：交给系统默认行为（moveTaskToBack，不杀播放/缓存）
 */

type AndroidBackHandler = () => boolean;

const handlers: AndroidBackHandler[] = [];

declare global {
  interface Window {
    __qgHandleAndroidBack?: () => boolean;
  }
}

export function registerAndroidBackHandler(handler: AndroidBackHandler): () => void {
  handlers.push(handler);
  return () => {
    const index = handlers.indexOf(handler);
    if (index >= 0) handlers.splice(index, 1);
  };
}

export function dispatchAndroidBack(): boolean {
  // 后注册的先处理（App 级注册晚于页面级）
  for (let i = handlers.length - 1; i >= 0; i -= 1) {
    try {
      if (handlers[i]!()) return true;
    } catch {
      // 单个 handler 异常不应阻断其余 handler
    }
  }
  return false;
}

/**
 * 优先处理最上层模态弹窗：点它的「取消/关闭/返回」按钮。
 * 返回 true 表示事件已消费（含「有弹窗但没找到关闭按钮」：吞掉本次返回避免穿透到背后路由）。
 */
export function tryCloseTopModal(): boolean {
  if (typeof document === 'undefined') return false;
  const modal = document.querySelector<HTMLElement>('[aria-modal="true"]');
  if (!modal) return false;
  const preferred = modal.querySelector<HTMLElement>(
    '[data-back-close], [aria-label*="关闭"], [aria-label*="取消"]',
  );
  const fallback = Array.from(modal.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
    /取消|关闭|返回/.test(button.textContent ?? ''),
  );
  const target = preferred ?? fallback;
  if (target) {
    target.click();
    return true;
  }
  return true;
}

export function installAndroidBackBridge(): () => void {
  if (typeof window === 'undefined') return () => {};
  window.__qgHandleAndroidBack = () => dispatchAndroidBack();
  const onCustomEvent = (): void => {
    dispatchAndroidBack();
  };
  window.addEventListener('qg:android-back', onCustomEvent);
  return () => {
    if (window.__qgHandleAndroidBack) {
      delete window.__qgHandleAndroidBack;
    }
    window.removeEventListener('qg:android-back', onCustomEvent);
  };
}
