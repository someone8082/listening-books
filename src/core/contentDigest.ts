/**
 * 参考音频内容摘要（缓存键用）
 *
 * 只取 id + 字节数 + base64 头部会在「同长度、同格式、头部相同」的两段录音上碰撞，
 * 导致替换参考音频后仍命中旧声线。这里对完整 base64 内容做双路 FNV-1a（各 32 位），
 * 拼成 16 位十六进制；不依赖 crypto.subtle（浏览器/Node 同步可用，无需 async）。
 */

export function digestBase64(base64: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < base64.length; i += 1) {
    const code = base64.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  // 混入长度，避免极短前缀的偶然相同
  h2 = Math.imul(h2 ^ base64.length, 0xc2b2ae35) >>> 0;
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}
