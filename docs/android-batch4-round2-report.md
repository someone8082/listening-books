# 轻咕听书 Android Batch 4 第二组验收报告（2026-12-16）

> 审核后整改与复测。构建仍为 Build 17 / cn.qinggu.tts.mocktest 1.0.17-mocktest。
> 本轮代码提交：`896ee4a`（db_snapshot phase 判定 + mock admin 整理）。
> 证据根目录：`logs/android-tests/batch4/`。

## 0. 上轮结论订正（按 2026-12-16 审核）

- B02 上轮「缓存中途追加 PASS」**限定为旁白缓存通过**：当时 idle-state 每章 `cacheableLines 6 / offlineLines 6`，全是 mimo_preset/mimo_default，未覆盖角色对白/克隆音色。
- B06 上轮 **部分通过**：r161/r162 均为 B005L11，identicalRequestCount 1；且恰逢模拟器退出，不能当无事故交接。
- B07 上轮 **部分通过**：只有飞行模式 2/12→4/12，且一半台词仍是系统离线音色。
- 已修 `db_snapshot.py`：`no_pending_reparse` 改为按阶段判断（before/after 无断点；running/paused/resumed 要求断点存在且 remaining+completed=total），并加 `roundCompletedChapters` 输出；见 896ee4a。
- 已提交此前工作区 `mock_llm_server.py`（invalid JSON → 400）与 `mock_admin.py`（管理客户端）→ 896ee4a；工作区干净。

## 1. 核心缓存补测（V01–V03）

三套配音配置（B 书第1章 12 句；清空缓存后各测一次；三配置的 cacheKey 对比见
`logs/android-tests/batch4/V01-V03-cache-key-crosscompare.json`）：

| 组 | 旁白 | 顾川 | 沈月 | 结果 |
|---|---|---|---|---:|
| V01 全预置 | 冰糖 | 苏打 | 茉莉 | PASS：12/12 cacheable，offline 0，12 段全模式 mimo_preset，12 条 TTS 200 |
| V02 预置+克隆 | 冰糖 | 测试克隆A(cl-test-a) | 测试克隆B(cl-test-b) | PASS：12/12 cacheable，offline 0，mimo_clone voiceRef d:c9…/d:d6… |
| V03 全克隆 | 测试克隆C(cl-test-c) | 测试克隆A | 测试克隆B | PASS：12/12 cacheable，offline 0 |

- 缓存键隔离：V01/V02 同旁白文字 key 相同 6 条，V01 vs V03 全 12 条不同，V02 vs V03 同克隆的 6 条相同；三组各自 12 条 key 互异。
- 测试克隆音色使用自生成 16k/2s 正弦 WAV（`tmp/clone_voices.json`，无真实录音、无真实 Key）。

## 2. 其余缓存用例

| 用例 | 结果 | 说明 |
|---|---|---|
| B03 重复选择已缓存章 | PASS | 同配置重选第1章：12/12 全部 hit=true，mock total=0 无新 TTS |
| B09 网络中断与继续 | PASS | 2/12 时开飞行模式→「等待重试（已保留队列）」；恢复网络约4s 自动续跑 12/12 |
| B10 手动停止→重启保持停止 | **PASS（重试）** | 停止→等3s→force-stop→am start：data 保持、manualStopped=true/status=stopped、total1 无新请求 |
| B11 通知权限拒绝 | PASS | pm revoke → 系统弹窗 Don't allow → 「未开启通知权限，后台缓存仍可运行」→ 12/12 完成 |
| B12 清缓存与删除书籍 | PASS | clearAllAudioCache: native 24→0、IDB 0；删书后 shelf 0、allBooks=[]、chars=[]、clones 3 保留 |
| B06-R 交接复测 | **未通过/无效** | 见 §3 |
| B07-R 完全离线复测 | **未通过** | 见 §3 |

## 3. 本轮新发现（需审核处理）

### B06-R：重复请求仍然存在，且再次发生模拟器退出
- 全预置 C 书第1-2章缓存（24句），第1章6/24、正在合成时点第1章播放 → 「正在播放，已自动暂停后台缓存并保留剩余队列」→ 状态 已暂停 · 待办 2 章。
- 随后切「播放」页时**模拟器再次意外退出**（第二次，同 A06/B06 模式）；重启后 native 状态仍在 paused，点「继续缓存」→ 24/24 完成。
- 最终 `mock-stats.json`: total28 tts28 success28，**duplicateCompletedBatchCount=4 / identicalRequestCount=4** → 没有达到「无异常重复请求」。
- 不能确认重复来自交接、模拟器退出还是暂停边界重试。

### B07-R：完全离线连播未完成
- 上述 C 书第1-2章 24/24 已缓存后，重启应用，开飞行模式（airplane_mode_on=1，ping 10.0.2.2 → Network is unreachable）。
- 点第1章播放：playing=true，2/12 句 → 随后仅到 **7/12 句**就停止（playing=false）；再点播放无反应；未自动切到第2章。
- 期间 mock 统计保持 28 不变（无新请求）。→ 断网缓存播放不完整，需查停在 7/12 的原因。
- 已保存截图 `B07-R-offline-play-retest/b07r-stalled-7of12.png`、mock-stats。

### B10 第一次尝试：IndexedDB 损坏→全部数据丢失（严重，需定性）
- 停止缓存后**立即** force-stop→am start：重启书架 0 本；
  logcat: `backing_store.cc(195) Failed to open LevelDB database ... Corruption: missing start of fragmented record(2)` → `IndexedDB recovering from a corrupted (and deleted) database.`
- 该次 B10 作废；之后重建 B 书并重试（加 3 秒等待）通过。
- 证据：`logs/android-tests/batch4/B10-manual-stop-restart/incident-indexeddb-corruption.md` + `logcat-indexeddb-corruption.txt`。

## 4. 解析异常恢复

| 用例 | 结果 | 关键 |
|---|---|---:|
| A02 精标导演模式完整解析 | PASS | 20/20，240/240，sample line 有 styleTag「(轻声)」/directingHint「语气舒缓」 |
| A11 解析中切模型 | PASS | 改 llm.model→「模型配置已更改，解析已暂停，请确认后继续」，pending 1/19，stats 停在 total1 |
| A12 解析中断网恢复 | PASS | 飞行模式→「等待网络或系统调度，满足条件后自动继续」；恢复后自动续跑 19 章完成 (total21) |
| A13 429/500/timeout/empty/truncated | PASS | 429/500/504 由 WorkManager 重试完成；empty/truncated → bizInvalid、UI「解析失败，请打开原书重试」、pending保留可续跑 |
| A14 进程中止后恢复 | PASS | force-stop→重启：pending18/2、自动续跑完成；1条暂停边界重试 duplicate1 |
| A15 解析×闲时缓存并行 | PASS | 同时推进；暂停解析后闲时缓存 5→7/24 继续；暂停 idle 后解析仍暂停；恢复后 total45 llm21 tts24（含1边界重试） |

## 5. 锁屏缓存性能对照 C01–C06（每组10分钟）

统一：C 书 200 章、全预置音色（旁白冰糖/陆沉苏打/白芷茉莉）、Mock TTS delayMs=400、minIntervalMs=2000、
cloneMinIntervalMs=4000、maxTTS=1；每档独立清缓存后用不同章节范围。
汇总：`logs/android-tests/batch4/C01-C06-lock-screen-cache-speed-comparison.json`（各目录 analysis.json）。

| 组 | 条件 | 请求数 | 句/分钟 | P50间隔ms | P95间隔ms | 请求P50ms | 最大空档ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| C01 | 前台亮屏 | 248 | 24.8 | 2427 | 2438 | 401 | 2039 |
| C02 | 返回桌面 | 248 | 24.8 | 2429 | 2438 | 401 | 2039 |
| C03 | 锁屏 | 248 | 24.8 | 2431 | 2438 | 401 | 2041 |
| C04 | 划掉最近任务 | 247 | 24.8 | 2432 | 2439 | 401 | 2042 |
| C05 | Doze | 248 | 24.8 | 2431 | 2438 | 401 | 2041 |
| C06 | 后台运行白名单对照 | 247 | 24.8 | 2432 | 2438 | 401 | 2047 |

结论：本模拟器 6 种条件下吞吐/间隔/耗时基本完全相同（约 24.8 句/分钟、间隔约2.43s、请求401ms、最大空档约2.04s），未观察到锁屏/后台速度下降，无需改并发/限流策略。
