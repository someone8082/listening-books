import { render } from 'preact';
import { App } from './app';
import { initApp } from './state/store';
import './styles/global.css';

const root = document.getElementById('app');

if (root) {
  render(<App />, root);
  void initApp();
}
