/// <reference types="vitest" />
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

export default defineConfig({
  plugins: [preact()],
  // Capacitor WebView 以 file:// 加载 dist，必须用相对路径引用资源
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
  },
});
