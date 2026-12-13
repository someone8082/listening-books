import { describe, expect, it } from 'vitest';
import { digestBase64 } from '../src/core/contentDigest';

describe('digestBase64', () => {
  it('输出 16 位十六进制且稳定', () => {
    const first = digestBase64('UklGRgAAAABXQVZFZm10IBAAAAAB');
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(digestBase64('UklGRgAAAABXQVZFZm10IBAAAAAB')).toBe(first);
  });

  it('等长、头部相同但内容不同必须得到不同摘要', () => {
    const a = 'UklGRgAAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQ==';
    const b = 'UklGRgAAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQ=='.replace('ZGF0YQ==', 'ZGF0YQ==');
    const c = 'UklGRgAAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0bQ==';
    expect(a.length).toBe(c.length);
    expect(digestBase64(a)).not.toBe(digestBase64(c));
    expect(digestBase64(a)).toBe(digestBase64(b));
  });

  it('长度不同不会碰撞到同一摘要', () => {
    expect(digestBase64('AAAA')).not.toBe(digestBase64('AAAAA'));
  });
});
