import { render } from 'preact';
import { App } from './app';
import { installGlobalDiagnostics } from './core/diagnostics';
import { isNativePlatform } from './core/platform';
import { initApp } from './state/store';
import { flushAutoBackupOnBackground } from './state/backupManager';
import { aiAnnotationProgress } from './state/aiAnnotation';
import { syncBackgroundAnnotation } from './state/backgroundAnnotation';
import './styles/global.css';

installGlobalDiagnostics();

const root = document.getElementById('app');

if (root) {
  void initApp().then(() => {
    render(<App />, root);
    return syncBackgroundAnnotation(aiAnnotationProgress);
  }, () => {
    root.textContent = '初始化失败，已停止写入。请检查本地存储和凭据库后重试。';
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      void flushAutoBackupOnBackground();
    } else {
      void syncBackgroundAnnotation(aiAnnotationProgress);
    }
  });
  // M5 Web/PWA 离线应用壳：仅在纯 Web 浏览器注册，Android 原生端绝不注册
  if (!isNativePlatform() && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      void navigator.serviceWorker.register('./sw.js').catch(() => undefined);
    });
  }
}
