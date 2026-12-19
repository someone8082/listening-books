/**
 * 轻量设置路由栈（V2.0 M1）
 *
 * 不引入 react-router：用纯 signal store 管理 SettingsRoute[]。
 * - 进入子页前记录当前滚动容器的 scrollTop → Map<routeKey, number>
 * - 返回上一级后由页面在 requestAnimationFrame 中恢复滚动位置
 * - 设置路由栈与 App 级播放器 / AI 解析 / 闲时缓存完全解耦：切换子页不会卸载它们
 */

import { useEffect, useState } from 'preact/hooks';
import { createStore } from './signal';

export type SettingsRouteId =
  | 'voices'
  | 'models'
  | 'playback'
  | 'parsing'
  | 'appearance'
  | 'storage'
  | 'about'
  | 'voice-library'
  | 'external-annotation'
  | 'local-models'
  | 'usage'
  | 'provider-detail';

export interface SettingsRoute {
  id: SettingsRouteId;
  /** 展示用标题（可由调用方覆盖，不参与身份） */
  title?: string;
  /** 三级页参数，如 providerId */
  params?: Record<string, string>;
}

const stackStore = createStore<SettingsRoute[]>([]);

/** 路由身份键：id + 排序后的 params（用于滚动记忆与去重） */
export function settingsRouteKey(route: SettingsRoute): string {
  const params = route.params
    ? Object.keys(route.params)
        .sort()
        .map((key) => `${key}=${route.params?.[key] ?? ''}`)
        .join('&')
    : '';
  return params ? `${route.id}?${params}` : route.id;
}

export function getSettingsStack(): SettingsRoute[] {
  return stackStore.get();
}

export function getCurrentSettingsRoute(): SettingsRoute | null {
  const stack = stackStore.get();
  return stack.length > 0 ? stack[stack.length - 1]! : null;
}

export function pushSettingsRoute(route: SettingsRoute): void {
  const stack = stackStore.get();
  stackStore.set([...stack, route]);
}

export function replaceSettingsRoute(route: SettingsRoute): void {
  const stack = stackStore.get();
  stackStore.set([...stack.slice(0, -1), route]);
}

/** 返回上一级；根页返回 false（由 App 继续按 Android 返回优先级处理） */
export function popSettingsRoute(): boolean {
  const stack = stackStore.get();
  if (stack.length === 0) return false;
  stackStore.set(stack.slice(0, -1));
  return true;
}

export function resetSettingsRoutes(): void {
  if (stackStore.get().length === 0) return;
  stackStore.set([]);
}

export function subscribeSettingsRoute(listener: () => void): () => void {
  return stackStore.subscribe(listener);
}

/** Preact hook：订阅当前设置路由栈 */
export function useSettingsStack(): SettingsRoute[] {
  const [stack, setStack] = useState<SettingsRoute[]>(() => stackStore.get());
  useEffect(() => stackStore.subscribe(() => setStack([...stackStore.get()])), []);
  return stack;
}

export function useCurrentSettingsRoute(): SettingsRoute | null {
  const stack = useSettingsStack();
  return stack.length > 0 ? stack[stack.length - 1]! : null;
}

// ---------------------------------------------------------------------------
// 滚动位置记忆
// ---------------------------------------------------------------------------

const scrollMemory = new Map<string, number>();

export function rememberSettingsScroll(routeKey: string, scrollTop: number): void {
  if (!Number.isFinite(scrollTop)) return;
  scrollMemory.set(routeKey, Math.max(0, scrollTop));
}

export function getRememberedSettingsScroll(routeKey: string): number | undefined {
  return scrollMemory.get(routeKey);
}

export function clearSettingsScrollMemory(): void {
  scrollMemory.clear();
}

/**
 * 返回上一级后恢复滚动位置：在下一帧设置容器的 scrollTop。
 * 返回清理函数（取消尚未执行的 rAF）。
 */
export function restoreSettingsScroll(
  routeKey: string,
  container: { scrollTop: number } | null | undefined,
): () => void {
  if (!container) return () => {};
  const target = scrollMemory.get(routeKey);
  if (target === undefined) {
    container.scrollTop = 0;
    return () => {};
  }
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(() => {
      container.scrollTop = target;
    });
    return () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
    };
  }
  container.scrollTop = target;
  return () => {};
}

// ---------------------------------------------------------------------------
// 未保存草稿标记（供 Android 返回键与返回按钮统一提示）
// ---------------------------------------------------------------------------

let settingsDirty = false;

export function setSettingsDirty(dirty: boolean): void {
  settingsDirty = dirty;
}

export function isSettingsDirty(): boolean {
  return settingsDirty;
}

/** 尝试返回上一级；dirty 时先确认。返回 true 表示已处理（消费了返回事件） */
export function tryGoBackFromSettings(confirmFn?: (message: string) => boolean): boolean {
  const stack = stackStore.get();
  if (stack.length === 0) return false;
  if (settingsDirty) {
    const confirm = confirmFn ?? ((message: string) => window.confirm(message));
    if (!confirm('有未保存的配置修改，是否放弃？')) return true;
    settingsDirty = false;
  }
  stackStore.set(stack.slice(0, -1));
  return true;
}


/** 供非设置 Tab 页面（如 BookDetailPage）请求打开某个设置子页：App 监听后切到设置 Tab */
export const settingsOpenRequestStore = createStore<SettingsRoute | null>(null);

export function requestOpenSettingsRoute(route: SettingsRoute): void {
  pushSettingsRoute(route);
  settingsOpenRequestStore.set(route);
}
