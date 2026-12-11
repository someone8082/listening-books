/**
 * 4-Tab 底部导航（书架 / 本书 / 播放 / 设置）
 */

import type { JSX } from 'preact';
import { BooksIcon, BookOpenIcon, PlayIcon, SettingsIcon } from './icons';

export type TabKey = 'shelf' | 'book' | 'player' | 'settings';

interface TabDef {
  key: TabKey;
  label: string;
  Icon: (props: { size?: number }) => JSX.Element;
}

const TABS: readonly TabDef[] = [
  { key: 'shelf', label: '书架', Icon: BooksIcon },
  { key: 'book', label: '本书', Icon: BookOpenIcon },
  { key: 'player', label: '播放', Icon: PlayIcon },
  { key: 'settings', label: '设置', Icon: SettingsIcon },
];

interface TabBarProps {
  active: TabKey;
  onChange: (tab: TabKey) => void;
}

export function TabBar({ active, onChange }: TabBarProps) {
  return (
    <nav class="tabbar" role="tablist" aria-label="主导航">
      {TABS.map(({ key, label, Icon }) => (
        <button
          key={key}
          type="button"
          class="tab"
          role="tab"
          aria-selected={active === key}
          onClick={() => onChange(key)}
        >
          <Icon size={21} />
          <span class="tab__label">{label}</span>
        </button>
      ))}
    </nav>
  );
}
