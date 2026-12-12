/**
 * 极简响应式 store（订阅 + 快照），供 store.ts 与 player.ts 共用，
 * 避免 player ↔ store 循环依赖。不引入任何状态管理框架。
 */

export type Unsubscribe = () => void;

export interface ReadableStore<T> {
  get(): T;
  subscribe(listener: () => void): Unsubscribe;
}

export interface WritableStore<T> extends ReadableStore<T> {
  set(next: T | ((prev: T) => T)): void;
}

export function createStore<T>(initial: T): WritableStore<T> {
  let value = initial;
  const listeners = new Set<() => void>();

  return {
    get: () => value,
    set(next) {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(value) : next;
      if (Object.is(resolved, value)) return;
      value = resolved;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
