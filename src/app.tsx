/**
 * 应用外壳：TopBar + 主内容区 + 4-Tab 导航 + 悬浮播放球 + Toast
 */

import { useEffect, useState } from 'preact/hooks';
import { BookshelfPage } from './pages/BookshelfPage';
import { BookDetailPage } from './pages/BookDetailPage';
import { PlayerPage } from './pages/PlayerPage';
import { SettingsPage } from './pages/SettingsPage';
import { TabBar, type TabKey } from './components/TabBar';
import { FloatingPlayer } from './components/FloatingPlayer';
import { ToastHost } from './components/Overlay';
import { MoonIcon, SunIcon } from './components/icons';
import { refreshBooks, toggleTheme, useAppStore } from './state/store';

const TAB_META: Record<TabKey, { title: string; sub: string }> = {
  shelf: { title: '轻咕听书', sub: 'LOCAL FIRST' },
  book: { title: '本书', sub: '章节与配音' },
  player: { title: '播放', sub: '剧本与甲板' },
  settings: { title: '设置', sub: '音色与引擎' },
};

export function App() {
  const [tab, setTab] = useState<TabKey>('shelf');
  const theme = useAppStore((state) => state.theme);
  const meta = TAB_META[tab];

  // 回到书架时刷新一次，让句级进度反映刚才听到的位置
  useEffect(() => {
    if (tab === 'shelf') void refreshBooks();
  }, [tab]);

  return (
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar__brand">
          <span class="topbar__title">{meta.title}</span>
          <span class="topbar__sub">{meta.sub}</span>
        </div>
        <div class="topbar__actions">
          <button
            type="button"
            class="icon-btn"
            aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            title={theme === 'dark' ? '浅色主题' : '深色主题'}
            onClick={toggleTheme}
          >
            {theme === 'dark' ? <SunIcon size={19} /> : <MoonIcon size={19} />}
          </button>
        </div>
      </header>

      <main class="main-area">
        {tab === 'shelf' ? <BookshelfPage onNavigate={setTab} /> : null}
        {tab === 'book' ? <BookDetailPage onNavigate={setTab} /> : null}
        {tab === 'player' ? <PlayerPage onNavigate={setTab} /> : null}
        {tab === 'settings' ? <SettingsPage /> : null}
      </main>

      <FloatingPlayer hidden={tab === 'player'} onOpen={() => setTab('player')} />

      <TabBar active={tab} onChange={setTab} />
      <ToastHost />
    </div>
  );
}
