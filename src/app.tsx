/**
 * 应用外壳：TopBar + 主内容区 + 4-Tab 导航 + 悬浮播放球 + Toast
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import { BookshelfPage } from './pages/BookshelfPage';
import { BookDetailPage } from './pages/BookDetailPage';
import { PlayerPage } from './pages/PlayerPage';
import { SettingsPage } from './pages/SettingsPage';
import { TabBar, type TabKey } from './components/TabBar';
import { FloatingPlayer } from './components/FloatingPlayer';
import { ToastHost } from './components/Overlay';
import { RecoveryPromptModal } from './components/RecoveryPromptModal';
import { MoonIcon, SunIcon } from './components/icons';
import { openBook, refreshBooks, toggleTheme, useAppStore } from './state/store';
import {
  consumeIdleCacheOpenAction,
  pendingOpenIdleCacheDialogBookId,
  subscribeIdleCacheOpenAction,
} from './state/idleCache';
import { next, playerEngine, prev, setRate, skipBy, toggle } from './state/player';
import {
  installAndroidBackBridge,
  registerAndroidBackHandler,
  tryCloseTopModal,
} from './state/androidBack';
import {
  isSettingsDirty,
  tryGoBackFromSettings,
  useCurrentSettingsRoute,
  resetSettingsRoutes,
  setSettingsDirty,
  settingsOpenRequestStore,
} from './state/settingsRouter';

const TAB_META: Record<TabKey, { title: string; sub: string }> = {
  shelf: { title: '轻咕听书', sub: 'LOCAL FIRST' },
  book: { title: '本书', sub: '章节与配音' },
  player: { title: '播放', sub: '剧本与甲板' },
  settings: { title: '设置', sub: '' },
};

export function App() {
  const [tab, setTab] = useState<TabKey>('shelf');
  const theme = useAppStore((state) => state.theme);
  const meta = TAB_META[tab];
  const route = useCurrentSettingsRoute();
  const origin = useRef<TabKey | null>(null);
  const navigate = (nextTab: TabKey): void => {
    if (tab === 'settings' && isSettingsDirty()) {
      if (!window.confirm('放弃未保存的配置修改？')) return;
      setSettingsDirty(false);
    }
    origin.current = null;
    if (nextTab === 'settings') resetSettingsRoutes();
    setTab(nextTab);
  };
  const tabRef = useRef<TabKey>(tab);
  tabRef.current = tab;

  // Android 系统返回键/手势：弹窗 → 设置路由栈（未保存草稿先确认）→ 非书架 Tab 回书架 → 系统退回后台
  useEffect(() => {
    const unregister = registerAndroidBackHandler(() => {
      if (tryCloseTopModal()) return true;
      if (tabRef.current === 'settings') {
        if (tryGoBackFromSettings()) return true;
      }
      if (tabRef.current !== 'shelf') {
        setTab('shelf');
        return true;
      }
      return false;
    });
    const removeBridge = installAndroidBackBridge();
    return () => {
      unregister();
      removeBridge();
    };
  }, []);

  useEffect(() => {
    if (tab === 'settings' && !route && origin.current) {
      setTab(origin.current);
      origin.current = null;
    }
    if (tab !== 'settings') origin.current = null;
  }, [tab, route]);

  // 离开设置 Tab 时回到设置一级首页（重新进入时展示一级入口）
  useEffect(() => {
    if (tab !== 'settings') resetSettingsRoutes();
  }, [tab]);

  // 非设置 Tab 页面请求打开设置子页（如 书架 → 音色库）
  useEffect(() => {
    return settingsOpenRequestStore.subscribe(() => {
      if (settingsOpenRequestStore.get()) {
        origin.current = tabRef.current;
        setTab('settings');
        settingsOpenRequestStore.set(null);
      }
    });
  }, []);

  // 回到书架时刷新一次，让句级进度反映刚才听到的位置
  useEffect(() => {
    if (tab === 'shelf') void refreshBooks();
  }, [tab]);

  // 通知深链：冷启动用 consumePendingOpenAction；热切回用实时事件 → 选书 + 切「本书」+ 让 BookDetailPage 打开缓存面板
  useEffect(() => {
    let cancelled = false;
    let cleanup: (() => Promise<void> | void) | null = null;
    const handle = async (action: { open: boolean; bookId: string | null }): Promise<void> => {
      if (cancelled || !action.open) return;
      if (action.bookId) await openBook(action.bookId);
      setTab('book');
      pendingOpenIdleCacheDialogBookId.set(action.bookId ?? '');
    };
    void consumeIdleCacheOpenAction().then((action) => void handle(action));
    void subscribeIdleCacheOpenAction((action) => {
      void handle(action);
    }).then((c) => {
      cleanup = c;
    });
    return () => {
      cancelled = true;
      if (cleanup) void cleanup();
    };
  }, []);

  // 桌面端键盘快捷键（空格播放/暂停、←/→ 快退/快进、↑/↓ 切句、[ ] 调倍速）
  // 规则：模态弹窗打开时全部放行；输入控件内全部放行；
  //       按钮/链接聚焦时仅放行空格（保留原生点击），方向键与倍速键照常生效。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      // 任何模态弹窗打开时，快捷键不得穿透到背后的播放器
      if (document.querySelector('[aria-modal="true"]')) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      const isSpace = event.key === ' ' || event.key === 'Spacebar';
      // 按钮/链接聚焦时，空格交给原生点击处理，其余快捷键照常
      if ((tag === 'BUTTON' || tag === 'A') && isSpace) return;
      const snapshot = playerEngine.getSnapshot();
      if (snapshot.lines.length === 0) return;
      switch (event.key) {
        case ' ':
        case 'Spacebar':
          event.preventDefault();
          toggle();
          break;
        case 'ArrowLeft':
          event.preventDefault();
          skipBy(-snapshot.seekStepSec);
          break;
        case 'ArrowRight':
          event.preventDefault();
          skipBy(snapshot.seekStepSec);
          break;
        case 'ArrowUp':
          event.preventDefault();
          prev();
          break;
        case 'ArrowDown':
          event.preventDefault();
          next();
          break;
        case '[':
          event.preventDefault();
          setRate(Math.max(0.5, Math.round((snapshot.rate - 0.25) * 100) / 100));
          break;
        case ']':
          event.preventDefault();
          setRate(Math.min(3, Math.round((snapshot.rate + 0.25) * 100) / 100));
          break;
        default:
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div class="app-shell">
      {tab === 'settings' && route ? null : <header class="topbar">
        <div class="topbar__brand">
          <span class="topbar__title">{meta.title}</span>
          {meta.sub && <span class="topbar__sub">{meta.sub}</span>}
        </div>
        {tab !== 'settings' && <div class="topbar__actions">
          <button
            type="button"
            class="icon-btn"
            aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            title={theme === 'dark' ? '浅色主题' : '深色主题'}
            onClick={toggleTheme}
          >
            {theme === 'dark' ? <SunIcon size={19} /> : <MoonIcon size={19} />}
          </button>
        </div>}
      </header>}

      <main class="main-area">
        {tab === 'shelf' ? <BookshelfPage onNavigate={setTab} /> : null}
        {tab === 'book' ? <BookDetailPage onNavigate={setTab} /> : null}
        {tab === 'player' ? <PlayerPage onNavigate={setTab} /> : null}
        {tab === 'settings' ? <SettingsPage /> : null}
      </main>

      <FloatingPlayer hidden={tab === 'player'} onOpen={() => navigate('player')} />

      <TabBar active={tab} onChange={navigate} />
      <RecoveryPromptModal />
      <ToastHost />
    </div>
  );
}
