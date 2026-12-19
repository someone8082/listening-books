import { describe, expect, it } from 'vitest';
import { dispatchAndroidBack, registerAndroidBackHandler } from '../src/state/androidBack';

describe('Android 返回键前端桥', () => {
  it('无 handler 时返回 false（交给系统 moveTaskToBack）', () => {
    expect(dispatchAndroidBack()).toBe(false);
  });

  it('后注册的 handler 优先消费返回事件', () => {
    const order: string[] = [];
    const off1 = registerAndroidBackHandler(() => {
      order.push('first');
      return false;
    });
    const off2 = registerAndroidBackHandler(() => {
      order.push('second');
      return true;
    });
    expect(dispatchAndroidBack()).toBe(true);
    expect(order).toEqual(['second']);
    off1();
    off2();
    expect(dispatchAndroidBack()).toBe(false);
  });

  it('handler 抛错不阻断其余 handler', () => {
    const off1 = registerAndroidBackHandler(() => {
      throw new Error('boom');
    });
    const off2 = registerAndroidBackHandler(() => true);
    expect(dispatchAndroidBack()).toBe(true);
    off1();
    off2();
  });
});
