import { render } from 'preact';
import { App } from './app';
import { installGlobalDiagnostics } from './core/diagnostics';
import { initApp } from './state/store';
import { flushAutoBackupOnBackground } from './state/backupManager';
import { aiAnnotationProgress } from './state/aiAnnotation';
import { syncBackgroundAnnotation } from './state/backgroundAnnotation';
import './styles/global.css';

installGlobalDiagnostics();

const root = document.getElementById('app');

if (root) {
  render(<App />, root);
  void initApp().then(() => syncBackgroundAnnotation(aiAnnotationProgress));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      void flushAutoBackupOnBackground();
    } else {
      void syncBackgroundAnnotation(aiAnnotationProgress);
    }
  });
}
