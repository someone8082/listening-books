import { render } from 'preact';
import { App } from './app';
import { installGlobalDiagnostics } from './core/diagnostics';
import { initApp } from './state/store';
import './styles/global.css';

installGlobalDiagnostics();

const root = document.getElementById('app');

if (root) {
  render(<App />, root);
  void initApp();
}
