/**
 * Capacitor 原生工程配置（Android）
 *
 * 约定：
 * - `webDir` 指向 Vite 产物；资源一律相对路径（vite.config.ts 已设 `base: './'`）
 * - `androidScheme: 'https'`：WebView 以 https://localhost 提供页面，
 *   相对路径资源与 fetch 相对 URL 均按同源处理；不影响 CapacitorHttp 直连外部 API
 * - 明文 HTTP 不允许（allowMixedContent=false），所有外部端点必须走 https
 * - 权限最小化：仅 INTERNET 与 RECORD_AUDIO，见 android/app/src/main/AndroidManifest.xml
 * - 本机不安装 Android SDK（AGENTS 决策 A），APK 由 GitHub Actions 云端构建
 */

import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'cn.qinggu.tts',
  loggingBehavior: 'none',
  appName: '轻咕听书',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
  android: {
    allowMixedContent: false,
    webContentsDebuggingEnabled: false,
  },
  plugins: {
    // 原生端由 httpClient.ts 通过 CapacitorHttp 直连第三方 API，绕开 WebView CORS
    CapacitorHttp: {
      enabled: true,
    },
  },
};

export default config;
