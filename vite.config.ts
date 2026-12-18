/// <reference types="vitest" />
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';

function resolveBuildMetadata(): { version: string; build: string; commit: string } {
  let pkgVersion = '0.1.0';
  try {
    const raw = readFileSync(new URL('./package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      pkgVersion = parsed.version.trim();
    }
  } catch {
    // 忽略读取异常，回退默认版本号
  }

  const version = process.env.QINGGU_VERSION_NAME?.trim() || pkgVersion;
  const build = process.env.QINGGU_VERSION_CODE?.trim() || 'dev';

  let commit = process.env.QINGGU_GIT_SHA?.trim().slice(0, 7) || '';
  if (!commit) {
    try {
      commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      commit = 'local';
    }
  }
  return { version, build, commit: commit || 'local' };
}

const buildMeta = resolveBuildMetadata();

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

/**
 * 构建期注入 PWA 应用壳预缓存清单（M5）：
 * 把 dist/assets 下的主页面 JS/CSS 与静态图标写入 dist/sw.js，
 * 确保首次安装无需二次刷新即可断网冷启动；严格排除 API/音频/书稿/后台注解入口。
 */
function pwaShellPrecachePlugin(): Plugin {
  let outDir = 'dist';
  return {
    name: 'qinggu-pwa-shell-precache',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir || 'dist';
    },
    closeBundle() {
      const distRoot = resolve(process.cwd(), outDir);
      const swPath = resolve(distRoot, 'sw.js');
      if (!existsSync(swPath)) return;

      const precache: string[] = ['./', './index.html'];
      for (const staticName of ['manifest.webmanifest', 'favicon.svg', 'icon-192.svg', 'icon-512.svg']) {
        if (existsSync(resolve(distRoot, staticName))) {
          precache.push(`./${staticName}`);
        }
      }

      const assetsDir = resolve(distRoot, 'assets');
      if (existsSync(assetsDir)) {
        const assetFiles = readdirSync(assetsDir)
          .filter(
            (name) =>
              /\.(?:js|mjs|css|svg|png|woff2?)$/i.test(name) &&
              !/^annotation[-.]/i.test(name),
          )
          .sort();
        for (const name of assetFiles) {
          precache.push(`./assets/${name}`);
        }
      }

      const hash = createHash('sha256');
      hash.update(buildMeta.version);
      hash.update('|');
      hash.update(buildMeta.build);
      for (const rel of precache) {
        if (rel === './') continue;
        const full = resolve(distRoot, rel.replace(/^\.\//, ''));
        if (existsSync(full)) {
          hash.update(rel);
          hash.update(readFileSync(full));
        }
      }
      const cacheName = `qinggu-app-shell-${hash.digest('hex').slice(0, 12)}`;
      const template = readFileSync(swPath, 'utf8');
      const rendered = template
        .replace('__QINGGU_SHELL_CACHE__', cacheName)
        .replace('__QINGGU_SHELL_PRECACHE__', JSON.stringify(precache));
      writeFileSync(swPath, rendered, 'utf8');
    },
  };
}

export default defineConfig({
  plugins: [preact(), localCorsProxyPlugin(), pwaShellPrecachePlugin()],
  define: {
    __APP_VERSION__: JSON.stringify(buildMeta.version),
    __APP_BUILD__: JSON.stringify(buildMeta.build),
    __APP_COMMIT__: JSON.stringify(buildMeta.commit),
  },
  // Capacitor 默认以 https://localhost 提供页面，相对路径同时兼容本地预览与打包产物
  base: './',
  // 缓存统一写入项目内 tmp/，不外溢到系统临时目录（AGENTS.md §1.3）
  cacheDir: 'tmp/.vite',
  server: {
    port: 5310,
    strictPort: false,
  },
  build: {
    rollupOptions: { input: ['index.html', 'annotation.html'] },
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
