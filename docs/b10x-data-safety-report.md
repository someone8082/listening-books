# B10-X 数据安全：IndexedDB 损坏故障定性与本地自动恢复备份设计（2026-12-16）

## 1. 原始事件（保留）

- 位置：`logs/android-tests/batch4/B10-manual-stop-restart/logcat-indexeddb-corruption.txt`
- logcat：
  - `backing_store.cc(195) Failed to open LevelDB database from .../app_webview/Default/IndexedDB/https_localhost_0.indexeddb.leveldb, Corruption: missing start of fragmented record(2)`
  - `bucket_context.cc(1072) Got corruption ...`
  - `backing_store.cc(1500) IndexedDB recovering from a corrupted (and deleted) database.`
- 现象：停止闲时缓存后立即 force-stop→am start：书架 0 本（IndexedDB 被 Chromium 删除重建）；localStorage 的 llm/mimo 设置仍保留。之后重建 B 书，加重试（等待3秒后 force-stop）通过。
- 当时数据范围：books/chapters/characters/audioCache/aiHistory 均丢失（IndexedDB 全库被删）。

## 2. B10-X 复现矩阵（本轮，独立于原事故现场）

目录 `logs/android-tests/batch4/B10-X/`，summary `b10x-summary.json`：

| 场景 | 方法 | 次数 | 结果 |
|---|---|---:|---:|
| X01 空闲状态直接 force-stop | force-stop→am start→读 state | 10 | 10/10 健康 |
| X02 停止缓存后立即 force-stop | stop-click(其内有500ms读文本) 返回后无等待 → force-stop | 20 | 20/20 健康 |
| X03 停止后等待 100/500/1000/3000ms | 每档 5 次 | 20 | 20/20 健康 |
| X04 AI 解析正在提交章节时终止 | 重跑/续跑解析中 force-stop（实际仅 2/5 的 activeLLM=1：0,1,0,0,1） | 5 | 5/5 健康 |
| X05 播放器写阅读进度时终止 | 点章节播放 1s 后 force-stop | 5 | 5/5 健康 |
| X06 播放预取与原生缓存同时存在时终止 | 起闲时缓存→点播放→300ms 后 force-stop | 5 | 5/5 健康 |

**合计 65 次 matrix trial 0 次复现（0/65）。** 另有一次 X02 前置单次也健康。
- 每次健康判定：重启后 cdp 读 state 含「200 章」「已解析 200/200 章」/书架 1 本（不是 0 本）。
- 未发生异常退出。

**覆盖边界更正（Batch 4.1.1 审核）：**
- X02「立即」并非 0ms：stop-click 脚本内部先等 500ms 读 modal text 才返回，再 force-stop，故实际延迟 ≥500ms。
- X04 5 次中只有 trial 2、5 的 activeLLM=1（值 0,1,0,0,1）；activeLLM=1 只证请求在途，不证恰落在 IndexedDB 提交事务期间。
- 「健康」判定主要依托书架显示「200 章 / 已解析 200/200 章」；未对正文全量、角色绑定、克隆音色、阅读进度做独立一致性校验。
- 结论：65 次重启未观察到整库再次消失；根因未定，事务期间强制中止与完整数据一致性仍待验证。

## 3. 环境检查

- WebView: `com.google.android.webview 133.0.6943.137`。
- `/data` 可用 4.4G / 5.8G（22% used）；宿主 C 盘可用 74.8GB / 258.6GB。
- 内存：宿主 24.95GB（Free 3.78GB）；模拟器 MemAvailable ~0.95GB。
- `ps -A | grep qinggu` 单应用进程；未发现额外进程同时访问同一 WebView 数据目录。
- 未新建干净 AVD 复测（未做，UNVERIFIED）。
- 模拟器异常退出前是否已有数据库错误：保留的第一次 logcat 只有以上 corruption 记录，之前无 IndexedDB 相关记录可查。UNVERIFIED。

## 4. 定性结论（分级）

- **当前判定：一次未复现的数据损坏事件，根因未定（UNKNOWN）。** 不能归为已确认应用缺陷，也不能以重试通过撤销上报；数据丢失仍按最高危处理。
- 相关性观察：原事件发生在停止缓存后立即强停（与 X02/X03 同类），但 65 次矩阵未复现；同时本轮另发生 2 次模拟器宿主进程意外消失（均与播放交接时间相关），两者互因未知。不能排除 WebView/LevelDB 截断日志正常恢复路径、宿主机异常或此前异常退出的叠加。
- 不采用「固定等待 3 秒」作为生产修复。

## 5. 本地自动恢复备份设计（待单独立项实现）

- 位置：Android app 私有目录独立文件（如 `files/backup/db-backup-vN.json`），不与 IndexedDB 同故障点。
- 至少保留最近 2 个通过校验的有效版本（校验和/结构校验）；无效或空备份不得提升为“有效版本”。
- 内容：books、chapters（含线文本）、characters、clonedVoices、角色配音绑定、播放进度；排除 audioCache（可重生）、API Key（默认不重复存储）。
- 若含书稿/参考音频：本地加密（可复用现有 backup.ts 的 AES-GCM +口令流程）；不存 clear text API Key。
- 写入低频、合并（防抖、只在章节/进度等重要变更后写到节流窗口），不能每句写整本。
- 检测启动时 IndexedDB 异常空/被删（含 Chromium 恢复信号）→ 提示用户“发现数据异常，是否从本地备份恢复”。
- 禁止空数据库自动覆盖已有有效备份。
- 正常删书/清空书库 vs 异常丢失必须能区分（正常操作显式更新备份或标 invalid；异常丢失不立即写空）。
- 恢复是可逆的、需用户确认。
