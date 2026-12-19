import { expect, it, vi } from 'vitest';
import { exportQueue, formatTaskRate } from '../src/core/exportQueue';

it('holds later exports until cache handback, even when the first task fails', async () => {
  const order: string[] = [];
  const run = exportQueue();
  const first = run(async () => {
    order.push('begin');
    return async () => { await Promise.resolve(); order.push('resume'); };
  }, async () => { throw new Error('offline'); });
  const second = run(async () => { order.push('next'); return async () => {}; }, async () => 42);
  await expect(first).rejects.toThrow('offline');
  expect(await second).toBe(42);
  expect(order).toEqual(['begin', 'resume', 'next']);
});
it('releases before sharing and only once', async () => {
  const end = vi.fn(async () => {});
  await exportQueue()(async () => end, async release => {
    await release();
    expect(end).toHaveBeenCalledOnce();
  });
  expect(end).toHaveBeenCalledOnce();
});
it('estimates only after progress', () => {
  expect(formatTaskRate(0, 12, 5000)).toBe('');
  expect(formatTaskRate(3, 12, 6000)).toContain('18 秒');
});
