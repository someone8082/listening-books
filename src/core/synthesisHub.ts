/**
 * 在途合成去重（纯逻辑，可单测）
 *
 * 为什么不用「谁取消就 abort」：
 * 预取与正式播放常常在等同一句。若调用方取消就把底层请求 abort 掉，
 * 另一个仍在等结果的调用方会收到 AbortError，被上层误判成「合成失败」直接停播。
 *
 * 这里用等待者计数：底层请求只归 hub 自己管，
 * 所有等待者都放弃时才中止，避免继续占用 30 RPM 额度。
 */

export interface InFlightTask<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

function abortError(): Error {
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

export class SynthesisHub<T> {
  private readonly tasks = new Map<string, InFlightTask<T>>();

  /** 当前在途任务数（测试与诊断用） */
  get inFlightCount(): number {
    return this.tasks.size;
  }

  has(key: string): boolean {
    return this.tasks.has(key);
  }

  /**
   * 申请结果：同 key 已在途则挂载为等待者，否则用 start() 发起新请求。
   * 每个调用方的 signal 只影响自己这一份等待。
   */
  request(key: string, start: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    // 调用方 signal 已取消：直接拒绝，既不创建任务也不启动底层请求（省一次额度）
    if (signal?.aborted) {
      return Promise.reject(abortError());
    }

    let task = this.tasks.get(key);
    if (!task) {
      const controller = new AbortController();
      const promise = start(controller.signal).finally(() => {
        // 只有仍是最初那个任务时才删除，避免误删后续新建的同 key 任务
        if (this.tasks.get(key)?.controller === controller) this.tasks.delete(key);
      });
      task = { promise, controller, waiters: 0 };
      this.tasks.set(key, task);
    }

    const current = task;
    current.waiters += 1;

    return new Promise<T>((resolve, reject) => {
      let settled = false;

      const release = (): void => {
        if (signal) signal.removeEventListener('abort', onAbort);
        current.waiters -= 1;
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        release();
        if (current.waiters <= 0 && this.tasks.get(key) === current) {
          this.tasks.delete(key);
          current.controller.abort();
        }
        reject(abortError());
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      current.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          release();
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          release();
          reject(error instanceof Error ? error : new Error('请求失败'));
        },
      );
    });
  }

  /** 中止全部在途任务（暂停 / 切章 / 释放资源） */
  cancelAll(): void {
    for (const task of this.tasks.values()) task.controller.abort();
    this.tasks.clear();
  }
}
