/** 运行环境判定（Web / Capacitor 原生），供核心模块共享，避免各文件重复读全局 */

interface CapacitorGlobalLike {
  isNativePlatform?: () => boolean;
}

export function isNativePlatform(): boolean {
  const cap = (globalThis as { Capacitor?: CapacitorGlobalLike }).Capacitor;
  try {
    return Boolean(cap?.isNativePlatform?.());
  } catch {
    return false;
  }
}
