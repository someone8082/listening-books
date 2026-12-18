/**
 * 原生端文件导出（Android WebView）
 *
 * WebView 里 `a[download]` + Blob URL 不会落盘，改用
 * Filesystem 写入 Cache 目录 → Share 拉起系统分享（保存到文件 / 发送到其它 App）。
 * Web 端不加载这两个插件，继续走 anchor 下载。
 */

import { bytesToBase64 } from './voiceRecorder';
import { isNativePlatform } from './platform';

export { isNativePlatform };

interface FilesystemPluginLike {
  writeFile(options: {
    path: string;
    data: string;
    directory: string;
    recursive?: boolean;
  }): Promise<{ uri: string }>;
}

interface SharePluginLike {
  share(options: { title?: string; url?: string; dialogTitle?: string }): Promise<{ activityType?: string } | unknown>;
}

export interface NativeExportWriteResult {
  uri: string;
  path: string;
  fileName: string;
  bytesLength: number;
  sha256: string;
}

export interface NativeShareResult {
  shared: boolean;
  canceled: boolean;
  activityType?: string;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await crypto.subtle.digest('SHA-256', copy.buffer as ArrayBuffer);
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // 非安全上下文或无 SubtleCrypto 时回退空摘要
  }
  return '';
}

export function isShareCanceledError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /share\s*cancel|cancel(?:ed|led)|user\s*cancel/i.test(msg);
}

/**
 * 仅把音频写入原生缓存目录（`Cache/exports/<safeName>`），返回可校验的 URI 与摘要。
 * 非原生端返回 null（调用方回退浏览器下载）。
 */
export async function writeNativeAudioFile(
  fileName: string,
  bytes: Uint8Array,
): Promise<NativeExportWriteResult | null> {
  if (!isNativePlatform()) return null;
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const plugin = Filesystem as unknown as FilesystemPluginLike;
  const safeName = fileName.replace(/[\\/:*?"<>|]+/g, '_');
  const relPath = `exports/${safeName}`;
  const [written, sha256] = await Promise.all([
    plugin.writeFile({
      path: relPath,
      data: bytesToBase64(bytes),
      directory: Directory.Cache,
      recursive: true,
    }),
    sha256Hex(bytes),
  ]);
  return {
    uri: written.uri,
    path: relPath,
    fileName: safeName,
    bytesLength: bytes.byteLength,
    sha256,
  };
}

/**
 * 拉起 Android 系统分享面板分享已落盘文件。
 * 区分「用户取消分享」与真实错误：取消不视为导出失败，文件仍完整保留可随时再次分享。
 */
export async function shareWrittenNativeFile(
  fileName: string,
  uri: string,
  dialogTitle = '导出音频',
): Promise<NativeShareResult> {
  const { Share } = await import('@capacitor/share');
  const share = Share as unknown as SharePluginLike;
  try {
    const res = await share.share({
      title: fileName,
      url: uri,
      dialogTitle,
    });
    const activityType =
      res && typeof res === 'object' && typeof (res as { activityType?: unknown }).activityType === 'string'
        ? (res as { activityType: string }).activityType
        : undefined;
    return { shared: true, canceled: false, activityType };
  } catch (error) {
    if (isShareCanceledError(error)) {
      return { shared: false, canceled: true };
    }
    throw error;
  }
}

/**
 * 把音频写入缓存目录并拉起系统分享（兼容旧调用方）。
 * 返回 true 表示已走原生路径（含用户取消分享）；false 表示不在原生端（调用方回退到浏览器下载）。
 */
export async function shareAudioFile(fileName: string, bytes: Uint8Array): Promise<boolean> {
  const written = await writeNativeAudioFile(fileName, bytes);
  if (!written) return false;
  await shareWrittenNativeFile(written.fileName, written.uri, '导出音频');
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
