/**
 * 应用外壳：TopBar + 主内容区 + 4-Tab 导航 + Toast
 */

import { useState } from 'preact/hooks';
import { BookshelfPage } from './pages/BookshelfPage';
import { TabBar, type TabKey } from './components/TabBar';
import { ToastHost } from './components/Overlay';
import { MoonIcon, SunIcon } from './components/icons';
import { toggleTheme, useAppStore } from './state/store';

const TAB_META: Record<TabKey, { title: string; sub: string }> = {
  shelf: { title: '轻咕听书', sub: 'LOCAL FIRST' },
  book: { title: '本书', sub: '章节与配音' },
  player: { title: '播放', sub: '剧本与甲板' },
  settings: { title: '设置', sub: '音色与引擎' },
};

const UPCOMING: Record<Exclude<TabKey, 'shelf'>, { stage: string; title: string; desc: string }> = {
  book: {
    stage: '阶段 2',
    title: '本书：章节与角色配音',
    desc: '章节列表、角色与音色绑定、多人 / 单音色模式切换、一键智能匹配，将在下一阶段接入。',
  },
  player: {
    stage: '阶段 3',
    title: '播放：剧本台词与播放甲板',
    desc: '逐句朗读、0.5–3.0x 倍速、自定义秒数跨句快进 / 快退、整章 MP3 导出，将在下一阶段接入。',
  },
  settings: {
    stage: '阶段 4',
    title: '设置：克隆音色库与引擎',
    desc: '上传或现场录制克隆音色、MiMo / 自定义 TTS / 系统离线 TTS 配置、存储管理，将在下一阶段接入。',
  },
};

export function App() {
  const [tab, setTab] = useState<TabKey>('shelf');
  const theme = useAppStore((state) => state.theme);
  const meta = TAB_META[tab];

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
        {tab === 'shelf' ? (
          <BookshelfPage onNavigate={setTab} />
        ) : (
          <UpcomingPage tab={tab} />
        )}
      </main>

      <TabBar active={tab} onChange={setTab} />
      <ToastHost />
    </div>
  );
}

function UpcomingPage({ tab }: { tab: Exclude<TabKey, 'shelf'> }) {
  const info = UPCOMING[tab];
  return (
    <div class="placeholder">
      <span class="placeholder__badge">{info.stage}</span>
      <h2 class="empty-state__title">{info.title}</h2>
      <p class="empty-state__desc">{info.desc}</p>
    </div>
  );
}
