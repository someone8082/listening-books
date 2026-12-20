/**
 * 设置二级/三级页面通用脚手架：返回入口 + 滚动记忆恢复 + 未保存草稿确认。
 */

import type { ComponentChildren } from 'preact';
import { useLayoutEffect } from 'preact/hooks';
import { ChevronLeftIcon } from '../../components/icons';
import {
  tryGoBackFromSettings,
  rememberSettingsScroll,
  restoreSettingsScroll,
  settingsRouteKey,
  useCurrentSettingsRoute,
} from '../../state/settingsRouter';

interface SettingsSubPageProps {
  title: string;
  subtitle?: string;
  /** 覆盖返回行为（默认弹出设置路由栈） */
  onBack?: () => void;
  children: ComponentChildren;
}

export function SettingsSubPage({ title, subtitle, onBack, children }: SettingsSubPageProps) {
  const route = useCurrentSettingsRoute();
  const routeKey = route ? settingsRouteKey(route) : 'external-annotation';

  useSettingsScroll(routeKey);

  const handleBack = (): void => {
    if (onBack) {
      onBack();
      return;
    }
    tryGoBackFromSettings();
  };

  return (
    <div class="settings-subpage" data-route={routeKey}>
      <header class="settings-subpage__head">
        <button
          type="button"
          class="icon-btn settings-subpage__back"
          aria-label="返回"
          onClick={handleBack}
        >
          <ChevronLeftIcon size={20} />
        </button>
        <div class="settings-subpage__titles">
          <h1 class="settings-subpage__title">{title}</h1>
          {subtitle ? <p class="settings-subpage__sub">{subtitle}</p> : null}
        </div>
      </header>
      <div class="stack settings-stack">{children}</div>
    </div>
  );
}

export function useSettingsScroll(routeKey: string) {
  // 进入子页：恢复该路由上次的滚动位置；离开时由 scroll 监听持续记忆当前 scrollTop
  useLayoutEffect(() => {
    const main = document.querySelector('.main-area') as HTMLElement | null;
    if (!main) return;
    const cleanup = restoreSettingsScroll(routeKey, main);
    const onScroll = (): void => rememberSettingsScroll(routeKey, main.scrollTop);
    main.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      cleanup();
      main.removeEventListener('scroll', onScroll);
    };
  }, [routeKey]);

}
