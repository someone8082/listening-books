import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearDiagnostics,
  describeError,
  formatDiagnostics,
  getDiagnostics,
  installGlobalDiagnostics,
  logDiag,
  maskSecrets,
  sanitizeDetail,
} from '../src/core/diagnostics';
import { isNativePlatform, shareAudioFile, shareTextFile } from '../src/core/nativeExport';

describe('诊断日志脱敏', () => {
  beforeEach(() => {
    clearDiagnostics();
  });

  it('掩码 Key 值与 Bearer，但保留可读上下文', () => {
    expect(maskSecrets('key=sk-abcdef123456')).toBe('key=***');
    expect(maskSecrets('Authorization: Bearer abcdefghijklmnop')).toBe('Authorization: Bearer ***');
    expect(maskSecrets('使用 tp-1234567890 调用')).toBe('使用 *** 调用');
    // 普通文本不受影响
    expect(maskSecrets('第三章合成失败')).toBe('第三章合成失败');
  });

  it('无 sk- 前缀的凭据也会按键名掩码（服务端回显请求头）', () => {
    expect(maskSecrets('upstream 401: api-key: demoValue12345')).toBe('upstream 401: api-key: ***');
    expect(maskSecrets('{"authorization":"Bearer abcdefghijkl"}')).toBe('{"authorization":"***"}');
    expect(maskSecrets("x-api-key='demoValue'")).toBe("x-api-key='***'");
  });

  it('Basic 认证与单引号字典里的凭据同样被掩码', () => {
    expect(maskSecrets('Authorization: Basic ZGVtbzpwYXNzd29yZA==')).toBe(
      'Authorization: Basic ***',
    );
    expect(maskSecrets("{'api-key': 'demoValue12345'}")).toBe("{'api-key': '***'}");
    // 带引号的值整体替换，避免引号内再残留任何凭据片段
    expect(maskSecrets("headers={'authorization': 'Basic ZGVtbw=='}")).toBe(
      "headers={'authorization': '***'}",
    );
  });

  it('内联 base64 音频被截断', () => {
    const masked = maskSecrets('voice: data:audio/wav;base64,UklGRgAAAABXQVZFZm10IBAAAAAB');
    expect(masked).toBe('voice: data:audio/wav;base64,***');
  });

  it('结构化日志按敏感键整体掩码', () => {
    const detail = sanitizeDetail({
      apiKey: 'sk-secret-value',
      headers: { Authorization: 'Bearer token-1234567890', 'Content-Type': 'application/json' },
      nested: { list: [{ token: 'abc', note: '第三句' }] },
    }) as {
      apiKey: string;
      headers: Record<string, string>;
      nested: { list: Array<{ token: string; note: string }> };
    };

    expect(detail.apiKey).toBe('***');
    expect(detail.headers.Authorization).toBe('***');
    expect(detail.headers['Content-Type']).toBe('application/json');
    expect(detail.nested.list[0].token).toBe('***');
    expect(detail.nested.list[0].note).toBe('第三句');
  });

  it('导出文本不含任何密钥，且包含事件与平台信息', () => {
    logDiag('error', 'player.speak.failed', {
      apiKey: 'sk-should-never-appear',
      message: '请求失败 Authorization: Bearer abcdefghijkl',
    });
    const text = formatDiagnostics();

    expect(text).toContain('player.speak.failed');
    expect(text).toContain('版本：');
    expect(text).toContain('平台：');
    expect(text).not.toContain('sk-should-never-appear');
    expect(text).not.toContain('abcdefghijkl');
  });

  it('导出端到端：虚构 Key 不出现在可分享日志里', () => {
    logDiag('error', 'player.speak.failed', {
      message: 'HTTP 401 Unauthorized: api-key: demoValue12345',
      headers: '{"Authorization":"Bearer demoBearerValue"}',
      basic: 'Authorization: Basic ZGVtbzpwYXNzd29yZA==',
      dict: "{'api-key': 'demoDictValue'}",
    });
    const text = formatDiagnostics();
    expect(text).not.toContain('demoValue12345');
    expect(text).not.toContain('demoBearerValue');
    expect(text).not.toContain('ZGVtbzpwYXNzd29yZA==');
    expect(text).not.toContain('demoDictValue');
    expect(text).toContain('api-key: ***');
  });

  it('describeError 只保留名称/状态码，不记录服务端正文', () => {
    const error = Object.assign(new Error('upstream 401: api-key: demoValue12345'), {
      name: 'MimoApiError',
      status: 401,
      reason: '请求被拒绝',
    });
    const summary = describeError(error);
    expect(summary).toEqual({ name: 'MimoApiError', status: 401, reason: '请求被拒绝' });
    expect(JSON.stringify(summary)).not.toContain('demoValue12345');
  });

  it('环形缓冲只保留最近 1500 条', () => {
    for (let i = 0; i < 1505; i += 1) logDiag('info', `e${i}`);
    const entries = getDiagnostics();
    expect(entries).toHaveLength(1500);
    expect(entries[0].event).toBe('e5');
    expect(entries[1499].event).toBe('e1504');
  });

  it('installGlobalDiagnostics 幂等，且捕获未处理异常', () => {
    const handlers = new Map<string, (event: Event) => void>();
    const fakeWindow = {
      addEventListener: (type: string, handler: (event: Event) => void) => {
        handlers.set(type, handler);
      },
    } as unknown as Window;

    installGlobalDiagnostics(fakeWindow);
    installGlobalDiagnostics(fakeWindow);
    // 重复安装不应覆盖/重复注册
    expect(handlers.size).toBe(2);

    handlers.get('unhandledrejection')?.({ reason: new Error('boom sk-live-key-123') } as unknown as Event);
    const entries = getDiagnostics();
    const last = entries[entries.length - 1];
    expect(last?.event).toBe('unhandledrejection');
    expect(JSON.stringify(last?.detail)).not.toContain('sk-live-key-123');
  });
});

describe('原生导出通道', () => {
  it('Web/Node 环境不加载原生插件，直接返回 false', async () => {
    expect(isNativePlatform()).toBe(false);
    await expect(shareAudioFile('a.mp3', new Uint8Array([1, 2, 3]))).resolves.toBe(false);
    await expect(shareTextFile('a.log', 'hello')).resolves.toBe(false);
  });
});
