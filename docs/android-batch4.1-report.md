# 轻咕听书 Android Batch 4.1 专项报告（2026-12-16）

> 任务来源：2026-12-16 Batch 4.1 审核（P0 数据安全 → P1 双缓存交接/离线 → 模拟器退出 → P2 缺口）。
> 本轮改动仅本地提交，**未 push、未触发云端 Build 18**（等审核）。Build 17 仍是问题复现基线。
> 2026-12-16 深夜 Batch 4.1.1 推送前整改见 `docs/android-batch4.1.1-pre-push-fix-report.md`（P1-1 Java 非法键 / P1-2 导入严格校验 / P1-3 非空损坏回退 / P2）。
> 证据根目录 `logs/android-tests/batch4/`。

## 0. 结论总览（按 PASS / FAIL / INVALID / BLOCKED / UNVERIFIED 分级）

| 工作项 | 状态 | 依据 |
|---|---|---|
| B10-X 复现矩阵 65 trials | **UNVERIFIED / 未复现（0/65，summary 已订正）** | `B10-X/b10x-summary.json`。不能说已修复，原事件仍为最高危 |
| B10-X 故障定性 | **UNVERIFIED（根因未定）** | `docs/b10x-data-safety-report.md`（含 X02 500ms、X04 2/5 覆盖更正） |
| 本地自动恢复备份设计 | 设计已交，**未实现** | 同文档 §5 |
| 双缓存交接代码修复 | **已提交（a41200c），4.1.1 整改中，待 Build 18 复测** | 4.1.1 后 npm test 411/411（见 4.1.1 报告） |
| B07-X 四组离线对照 | X01/X02 **PASS**；X03 **FAIL（缺陷确认）**；X04 沿用 B07-R **FAIL** | §6 后续 |
| 模拟器退出专项 | 部分：矩阵期间无退出（0/65）；长 log 采集未做 | 详见 §3 |
| A13 真客户端超时 | **PASS（重做：121.6s 状态切换）** | §6 |
| A13 401/403 | **PASS** | §6 |
| db_snapshot 集合校验 | ✅ 已提交（3f5c8cb） | pending 唯一/存在/互补 + roundCompleted |
| B12 多书隔离删除 / C05-C06 系统态 / 克隆音色性能 | ✅ PASS（§6 后续） | §6 |

## 1. P0 B10-X 数据安全专项（本轮主项）

- 原事件证据保留未动：`logs/android-tests/batch4/B10-manual-stop-restart/logcat-indexeddb-corruption.txt`。
- 复现矩阵（`B10-X/`，共 65 trials）：
  - X01 空闲 force-stop 10 → 10/10 healthy
  - X02 停止后立即 force-stop 20 → 20/20
  - X03 停止后等待100/500/1000/3000ms 各5 → 20/20
  - X04 AI解析提交中 force-stop 5 → 5/5（其中部分 trial brief 为 total0，未证明 activeLLM）
  - X05 播放器写进度时 force-stop 5 → 5/5
  - X06 播放预取+原生缓存共存时 force-stop 5 → 5/5
  - **0 次再出现 IndexedDB corruption**。
- 环境：WebView 133.0.6943.137；/data 4.4G 可用；C 盘 74.8G 可用；内存 24.95G（3.78G free）。未新建干净 AVD（UNVERIFIED）。
- 定性：未复现的一次性数据损坏，根因未定；**不能以重试通过撤销上报**；禁止把“等待3秒”当生产修复。
- 已交 `docs/b10x-data-safety-report.md`：B10-X 矩阵/环境检查/根因判定 + 本地自动恢复备份设计（Android 私有目录、2 版本、含书/角色/音色/进度、不含 audiocache/API Key、低频、空库不覆盖、区分正常删除）。

## 2. P1 双缓存交接代码修复（a41200c）

根因缺口（审核确认 + 源码）：
- `resumeIdleCacheAsync()` 续跑只传 mimo/voices，**不再检查 IndexedDB 命中** → 播放器接管前台合成写进 IndexedDB 的第 7-10 句，原生 Worker `audioStore.has(key)` 看不到 → 再次合成（B06-R 4 条 duplicate）。
- `schedulePrefetch` 预取路径未调 `waitForNativeInFlightSegment`（即时播放路径有）。
- `getCachedAudio` IndexedDB 命中即返回，空/异常 Blob 会遮蔽原生有效文件。

本轮修改（本地提交）：
1. `src/core/nativeIdleCache.ts` + `IdleCacheNativePlugin.java` 新增 `importCachedAudio` 插件方法。
2. `src/state/idleCache.ts`：`resumeIdleCacheAsync` 在 bridge.resume 前，按当前 pending 章节把 IndexedDB 命中、原生无的音频通过 `importCachedAudio` 导入原生并 `hasCachedAudioBatch` 复核（新增日志事件 idle_cache.indexeddb_to_native）。
3. `src/core/audioCache.ts`：`getCachedAudio` 捕获 IDB 读取异常并判空 Blob → 回退原生。
4. `src/state/player.ts`：预取也参与 `waitForNativeInFlightSegment` 协调。
5. `tests/nativeIdleCache.test.ts` 新增 2 条回归（resume 前同步导入；空 Blob 不遮蔽原生）；`IdleCacheStoreRobolectricTest.java` 新增 native claim 跳过已存在段。
6. `src/components/IdleCacheDialog.tsx` 调用 resume 传 `chapters`。
- 门禁：`npx tsc --noEmit` 0错；`npm test` 29 files/404 tests 全过（原402+2新增）；`npm run build` ok；`npx cap sync android` ok。
- **未做重装复测**：需要 Build 18（等审核）。B06-R/B07-X 复测未做。

## 3. P1 模拟器退出 / 过程风险

- 本轮 B10-X 65 次 force-stop/重启期间无 emulator 退出。
- 仍未能录取 emulator stdout/exit code/Win事件/内存时间线；「5次无事故交接」未做（BLOCKED：需 Build 18 + 长采集）。
- 归因分类：无新增实例，仍为未定性。

## 4. P2 缺口（本轮实际做到/未做）

- **已做**：`db_snapshot.py` 增加 pendingRemainingUnique / pendingRemainingAllExist / pendingRemainingComplement 三条 build_checks（提交 3f5c8cb）。
- **A13-4 真客户端超时（UNVERIFIED）**：set mock timeoutSec=130、启动 AI 解析本章；5+120s 时 stats 仍 activeLLM=1，约130s 收到 504 (dur 130001ms)，无 SocketTimeoutException 日志；随后 WorkManager retry 进入第二条请求（同 scenario）。无法确认客户端 120s readTimeout 生效。已停回 normal。
- **A13 401/403**：尝试 401 时 reset 得 409（前一次 504 请求仍占用服务端），未拿到干净结果 → UNVERIFIED。
- **未做**：B12 多书隔离删除、C05/C06 系统态证明、克隆音色性能对照。

## 5. 提交（本地，未 push）

- `a41200c` fix(cache): sync IndexedDB hits to native before resume; prefetch in-flight coordination; native importCachedAudio
- `3f5c8cb` test(android): db_snapshot pendingReparse set validity
- `86a4fd8` docs(android): B10-X data-loss reproduction matrix + diagnosis + backup design
- 本报告随后单独提交。

## 6. Goal round 1 同轮后续补充（2026-12-16 晚，同一 Build 17）

- **B07-X01 纯原生缓存 PASS**：清缓存→idle cache 第1-2章 24/24 完成（24 TTS、offline0）→冷重启+飞行模式（ping 不可达）→第1章播放自动第2章 12/12（约10s），到第3章1/12 后手动暂停。播放期间 mock 统计保持24，0新增请求。
- **B07-X02 纯 IndexedDB 路径 PASS**：清缓存→仅前台播放第1-2章 24 TTS，IDB audioCache 27（含预取3），native audio_cache 0→冷重启+飞行模式→重新播放自动第2章 12/12（15s），mock 统计保持27，0新增请求。
- **A13-7 401/403 PASS**：单独 AI 解析本章 401→1条 fail，3s 后 total 仍1（不重试）；403 同样；UI 均提示「解析请求失败（HTTP 401/403），请检查配置后继续」。
- **B12 多书隔离删除 PASS**：导入 testbook_A_3ch 后 2 本；删除 A 后仅 testbook_C_200ch 留存且 200/200 已解析不受影响。
- B07-X03/X04、C05/C06 状态证据、克隆音色性能、5 次无事故交接仍未做（BUILD18 或时间原因）；未因本轮追加变更为已通过。

- **C05/C06 系统态证据补充 PASS**：C05 重测 10min 16 个样本 mState=IDLE、mWakefulness=Asleep；C06 whitelist（user,cn.qinggu.tts.mocktest,10217）全程 mState=ACTIVE、mWakefulness=Asleep；两组计数 247/600s、24.8 句/min。证据 C05-doze-evidence/、C06-background-allowed-evidence/。

- **C07/C08 全克隆音色性能对照 PASS**：C07 前台 135/600s=13.6句/min，p50 4447/p95 4454ms；C08 锁屏 136/600s=13.6句/min，p50 4428/p95 4451ms；均受 cloneMinIntervalMs=4000 主导（约预置 24.8 的55%），前后台无差异。证据 C07-clone-foreground/、C08-clone-lock-screen/。

- **A13-4 真客户端超时 PASS（重做）**：timeoutSec=200（服务端挂起200s）下，启动 AI 解析本章后 121.6s 状态切「等待网络或系统调度，满足条件后自动继续」且此刻 stats activeLLM=1 success0（服务端仍未返回）→ HttpsURLConnection readTimeout=120000 客户端读超时确实触发。证据 A13-4-true-timeout/。

- **B07-X03 双缓存存在时读取优先级 → FAIL（缺陷确认）**：12/12 原生缓存完好时，向 IDB audioCache 第1句 key d50ef81b940f6a96 插入 size=0 坏记录 → 飞行模式播放第1章 1/12 句即停，未回退原生 → getCachedAudio 优先用 IDB 坏记录。修复 a41200c。
- **B07-X04 交接后离线 → 沿用 B07-R 结果 FAIL**（24/24 后 7/12 停）；未重跑新独立样本。
