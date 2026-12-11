/// <reference types="vitest" />
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';

// vitest / vite-node 会往 os.tmpdir() 写 SSR 缓存，统一重定向到项目内 tmp/
const tmpDir = fileURLToPath(new URL('./tmp', import.meta.url));
process.env.TEMP = tmpDir;
process.env.TMP = tmpDir;

const PROXY_PATH = '/api/cors-proxy';
const MAX_PROXY_BODY_BYTES = 20 * 1024 * 1024;

function readIncomingBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_PROXY_BODY_BYTES) {
        reject(new Error('请求体超过本地代理 20MB 上限'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * 仅本地开发调试生效的轻量 CORS 代理：
 * 浏览器直连 api.xiaomimimo.com / deepseek 时绕过 CORS；
 * Android APK 生产环境走 CapacitorHttp 原生直连，不依赖此代理。
 */
function localCorsProxyPlugin(): Plugin {
  return {
    name: 'qinggu-local-cors-proxy',
    configureServer(server) {
      server.middlewares.use(PROXY_PATH, async (req: IncomingMessage, res: ServerResponse) => {
        const target = req.headers['x-proxy-target'];
        if (typeof target !== 'string' || !/^https?:\/\//i.test(target)) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ error: '缺少合法的 X-Proxy-Target 请求头' }));
          return;
        }

        try {
          const method = (req.method ?? 'POST').toUpperCase();
          const body = method === 'GET' || method === 'HEAD' ? undefined : await readIncomingBody(req);

          const forwardHeaders: Record<string, string> = {};
          for (const key of ['content-type', 'authorization', 'api-key', 'accept']) {
            const val = req.headers[key];
            if (typeof val === 'string' && val) forwardHeaders[key] = val;
          }

          const upstream = await fetch(target, {
            method,
            headers: forwardHeaders,
            body: body ? new Uint8Array(body) : undefined,
          });

          res.statusCode = upstream.status;
          const contentType = upstream.headers.get('content-type');
          if (contentType) res.setHeader('Content-Type', contentType);
          const retryAfter = upstream.headers.get('retry-after');
          if (retryAfter) res.setHeader('Retry-After', retryAfter);

          const arrayBuf = await upstream.arrayBuffer();
          res.end(Buffer.from(arrayBuf));
        } catch (error) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(
            JSON.stringify({
              error: error instanceof Error ? error.message : '本地开发代理转发失败',
            }),
          );
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [preact(), localCorsProxyPlugin()],
  // Capacitor 默认以 https://localhost 提供页面，相对路径同时兼容本地预览与打包产物
  base: './',
  // 缓存统一写入项目内 tmp/，不外溢到系统临时目录（AGENTS.md §1.3）
  cacheDir: 'tmp/.vite',
  server: {
    port: 5310,
    strictPort: false,
  },
  build: {
    target: 'es2020',
    cssCodeSplit: false,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // 串行执行：避免多 worker 并发写 SSR 缓存触发沙箱 EPERM
    fileParallelism: false,
  },
});
