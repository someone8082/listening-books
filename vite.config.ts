/// <reference types="vitest" />
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// vitest / vite-node 会往 os.tmpdir() 写 SSR 缓存，统一重定向到项目内 tmp/
const tmpDir = fileURLToPath(new URL('./tmp', import.meta.url));
process.env.TEMP = tmpDir;
process.env.TMP = tmpDir;

export default defineConfig({
  plugins: [preact()],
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
