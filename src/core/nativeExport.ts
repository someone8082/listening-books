/**
 * 原生端文件导出（Android WebView）
 *
 * WebView 里 `a[download]` + Blob URL 不会落盘，改用
 * Filesystem 写入 Cache 目录 → Share 拉起系统分享（保存到文件 / 发送到其它 App）。
 * Web 端不加载这两个插件，继续走 anchor 下载。
 */

import { bytesToBase64 } from './voiceRecorder';

interface CapacitorGlobalLike {
  isNativePlatform?: () => boolean;
}

interface FilesystemPluginLike {
  writeFile(options: {
    path: string;
    data: string;
    directory: string;
    recursive?: boolean;
  }): Promise<{ uri: string }>;
}

interface SharePluginLike {
  share(options: { title?: string; url?: string; dialogTitle?: string }): Promise<unknown>;
}

export function isNativePlatform(): boolean {
  const cap = (globalThis as { Capacitor?: CapacitorGlobalLike }).Capacitor;
  return Boolean(cap?.isNativePlatform?.());
}

/**
 * 把音频写入缓存目录并拉起系统分享。
 * 返回 true 表示已交给原生分享面板；false 表示不在原生端（调用方回退到浏览器下载）。
 */
export async function shareAudioFile(fileName: string, bytes: Uint8Array): Promise<boolean> {
  if (!isNativePlatform()) return false;

  const [{ Filesystem, Directory }, { Share }] = await Promise.all([
    import('@capacitor/filesystem'),
    import('@capacitor/share'),
  ]);

  const plugin = Filesystem as unknown as FilesystemPluginLike;
  const share = Share as unknown as SharePluginLike;

  const safeName = fileName.replace(/[\\/:*?"<>|]+/g, '_');
  const written = await plugin.writeFile({
    path: safeName,
    data: bytesToBase64(bytes),
    directory: Directory.Cache,
    recursive: true,
  });

  await share.share({
    title: safeName,
    url: written.uri,
    dialogTitle: '导出音频',
  });

  return true;
}

/** 导出纯文本（诊断日志）：原生端走分享，Web 端回退下载 */
export async function shareTextFile(fileName: string, content: string): Promise<boolean> {
  if (!isNativePlatform()) return false;

  const [{ Filesystem, Directory }, { Share }] = await Promise.all([
    import('@capacitor/filesystem'),
    import('@capacitor/share'),
  ]);

  const written = await (Filesystem as unknown as FilesystemPluginLike).writeFile({
    path: fileName,
    data: bytesToBase64(new TextEncoder().encode(content)),
    directory: Directory.Cache,
    recursive: true,
  });

  await (Share as unknown as SharePluginLike).share({
    title: fileName,
    url: written.uri,
    dialogTitle: '导出诊断日志',
  });
  return true;
}
