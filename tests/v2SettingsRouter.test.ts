import { SETTINGS_GROUPS, settingsTitle } from '../src/pages/settings/settingsGroups';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearSettingsScrollMemory,
  getCurrentSettingsRoute,
  getRememberedSettingsScroll,
  getSettingsStack,
  isSettingsDirty,
  popSettingsRoute,
  pushSettingsRoute,
  rememberSettingsScroll,
  resetSettingsRoutes,
  restoreSettingsScroll,
  setSettingsDirty,
  settingsRouteKey,
  tryGoBackFromSettings,
} from '../src/state/settingsRouter';

beforeEach(() => {
  resetSettingsRoutes();
  clearSettingsScrollMemory();
  setSettingsDirty(false);
});

describe('settingsRouter 路由栈', () => {
  it('首页每个功能只有一个入口，连续点击不会重复入栈', () => {
    const ids = SETTINGS_GROUPS.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of SETTINGS_GROUPS) {
      expect(settingsTitle(item.id)).toBe(item.title);
      pushSettingsRoute(item);
      pushSettingsRoute(item);
      expect(getSettingsStack()).toHaveLength(1);
      popSettingsRoute();
    }
  });

  it('初始为空（设置一级首页）', () => {
    expect(getCurrentSettingsRoute()).toBeNull();
    expect(getSettingsStack()).toEqual([]);
  });

  it('push 进入二级页、pop 返回上一级、根页 pop 返回 false', () => {
    pushSettingsRoute({ id: 'voices', title: '音色与配音' });
    expect(getCurrentSettingsRoute()?.id).toBe('voices');
    pushSettingsRoute({ id: 'mimo', title: '小米 MiMo 语音合成' });
    expect(getSettingsStack().map((r) => r.id)).toEqual(['voices', 'mimo']);
    expect(popSettingsRoute()).toBe(true);
    expect(getCurrentSettingsRoute()?.id).toBe('voices');
    expect(popSettingsRoute()).toBe(true);
    expect(getCurrentSettingsRoute()).toBeNull();
    expect(popSettingsRoute()).toBe(false);
  });

  it('reset 清空路由栈', () => {
    pushSettingsRoute({ id: 'llm' });
    resetSettingsRoutes();
    expect(getSettingsStack()).toEqual([]);
  });

  it('settingsRouteKey 将 params 排序后拼入身份键', () => {
    expect(settingsRouteKey({ id: 'llm' })).toBe('llm');
    expect(settingsRouteKey({ id: 'customTts', params: { b: '2', a: '1' } })).toBe(
      'customTts?a=1&b=2',
    );
  });
});

describe('settingsRouter 滚动位置记忆', () => {
  it('remember 后能取回；clear 清空', () => {
    rememberSettingsScroll('voices', 321);
    expect(getRememberedSettingsScroll('voices')).toBe(321);
    clearSettingsScrollMemory();
    expect(getRememberedSettingsScroll('voices')).toBeUndefined();
  });

  it('restore 在无 requestAnimationFrame 时同步设置 scrollTop', () => {
    rememberSettingsScroll('faces', 99);
    const container = { scrollTop: 0 };
    restoreSettingsScroll('faces', container);
    expect(container.scrollTop).toBe(99);
  });

  it('restore 到未记录的路由时回到顶部', () => {
    const container = { scrollTop: 500 };
    restoreSettingsScroll('unknown', container);
    expect(container.scrollTop).toBe(0);
  });
});

describe('settingsRouter 未保存草稿保护', () => {
  it('dirty 时返回需要确认；取消则不弹栈', () => {
    pushSettingsRoute({ id: 'llm' });
    setSettingsDirty(true);
    expect(isSettingsDirty()).toBe(true);

    let called = 0;
    const handled = tryGoBackFromSettings(() => {
      called += 1;
      return false;
    });
    expect(called).toBe(1);
    expect(handled).toBe(true); // 已消费返回事件
    expect(getCurrentSettingsRoute()?.id).toBe('llm'); // 未返回

    const handled2 = tryGoBackFromSettings(() => true);
    expect(handled2).toBe(true);
    expect(getCurrentSettingsRoute()).toBeNull();
    expect(isSettingsDirty()).toBe(false);
  });

  it('路由栈为空时返回 false（交给 App 处理 Tab 回书架）', () => {
    expect(tryGoBackFromSettings(() => true)).toBe(false);
  });
});
