# Batch 4.2 本地数据保护与异常恢复 · 设计与实施计划（2026-12-17）

> 状态：**设计稿，待审核；本轮不实现**。来源：2026-12-17 审核建议「启动 Batch 4.2 数据保护设计」。
> 背景：IndexedDB 整库损坏已在 Build 17 / Build 18 / Build 19 多次复现（Build 19 再次见 `logs/android-tests/batch4/build19/B10-X-repro-20261217-1230/`），
> 根因未定。备份恢复不依赖根因定论，是当前最高优先级的可落地上游补偿手段。
> 与播放器修复拆分提交：本设计独立 commit，不动生产代码。

## 1. 目标架构

```
轻咕听书
├─ localStorage                    应用设置（theme / playback / llm 配置；apiKey 仅本机）
├─ IndexedDB (WebView)             书架 / 小说正文 / AI 解析 / 角色与绑定 / 克隆音色 / 阅读进度
├─ Android 原生私有文件
│   ├─ audio_cache                 已有：原生音频缓存（可重生）
│   ├─ idle_cache                  已有：后台缓存状态
│   └─ backup/                     新增：自动恢复备份【独立于 WebView 数据目录】
│       ├─ db-backup-vN.json      当前有效版本 + 上一有效版本（≥2）
│       └─ db-backup-vN.sha256     SHA-256 + 结构校验（可保存在同目录旁文件）
└─ 用户主动导出的加密备份          已有 backup.ts AES-GCM：换机/重装；与自动备份不同层
```

- 备份文件位于 `context.getFilesDir()/backup/`，**与 IndexedDB/LevelDB 不同故障点**；WebView 删库不会删这里。
- 自动备份文件内容：books（id/title/导入元数据）、chapters（含全部正文 line）、characters（角色）、clonedVoices（克隆音色元数据+参考音频数据，按需）、character voice bindings、reading progress（lastChapterIndex/lastLineIndex）。
- **排除**：audioCache（可重新合成，体积大）、API Key（不写进自动备份）、aiHistory（可丢）。
- 建议 JSON 顶层带 schemaVersion、createdAt、generation、contentDigest 以便迁移与校验。

## 2. 双版本、校验、原子写入

| 项目 | 要求 |
|---|---|
| 版本数 | 至少保留最近 **2 个有效版本**（current / previous） |
| 完整性 | 每版本存 SHA-256；写后重新读取并校验；结构校验（必需字段/数组/类型/长度上限） |
| 写入 | 写临时文件（`.tmp`）→ fsync → 读取校验 → 原子 rename/替换；旧 current 降为 previous 后再写新 |
| 失败处理 | 任一环节失败保留旧版本不动，记录 diagnostic 事件 `backup.write_failed`；不把无效内容当有效版本 |
| 空库保护 | 若检测到 IndexedDB 为空/被删/异常小（无 books 或无 chapters）**禁止**把空状态写为有效备份（只清除"待确认"标记，不动 last-good） |
| 加密 | 自动备份默认放 app 私有目录（其他 App 不可读）；对克隆音色参考音频可选用 Android Keystore 派生密钥加密；不存明文 API Key |
| 校验信息 | 保存书/章/角色/绑定/进度摘要（如 count + contentDigest）以便恢复前后比对 |

## 3. 恢复范围与用户路径

- 恢复内容：books、chapters（正文）、characters、clonedVoices、voice bindings、reading progress。**不恢复 audioCache**（可重生成）。
- 触发：启动时先读数据库自检；出现「IndexedDB 空或被 Chromium 重建」或 Chromium 恢复信号 → 检查 backup 是否有有效版本 → 弹用户提示「检测到本地书库数据异常，发现可用的历史备份。是否恢复？」（用户确认才动作，不静默覆盖）。
- 设置页新增「数据保护与恢复」：最近备份时间 / 已保护书籍数 / 已保护克隆音色数 / 本地备份占用 / 备份完整性状态 / 立即备份 / 恢复历史版本 / 导出加密备份。
- 恢复动作可逆：恢复前先保存当前库快照（若可用），失败可回滚到恢复前（见 6）。
- 异常空库检测不得用「书架显示 200/200」这种单 UI 依据；看 counts/digest 与数据库对象 store 数。

## 4. 正常删除 vs 异常丢库

- 正常删书：在同一个事务后写 `deleteIntent`（书籍 id + 时间）到 backup metadata；下次备份按意图剔除，不视为需要恢复。
- 清空书库/重置类操作：先更新备份（或标 invalid），防误恢复。
- 异常空库：无 deleteIntent 且 counts 突降 → 不自动备份覆盖旧版本，只弹恢复。
- 检测「本次空」是否是用户主动：由调用点显式打标；不能靠数量差猜。

## 5. 备份触发时机与性能/空间（大书库）

- 触发：导入成功、克隆音色新增/修改/删除、AI 批量解析阶段性完成、角色绑定变更、阅读进度每隔一定间隔。
- 合并防抖（例如 3–10 秒窗口）+ 增量（只写 dirty book 分片）；**不得**每播一句就整库序列化。
- 200 章甚至大书：按书分片 `backup/books/<bookId>.json`（每片含自己 digest），索引 `backup/index.json` 指向有效版本；只重建变动的片。
- 空间：保留2版后旧版本删除；空间不足时保留上一份有效备份并提示（status）；备份大小上限与书正文上限逐项校验。
- 性能目标：单次增量 ≤ 100ms（异步后台线程，不阻塞 UI）；全量初版 < 1s 中位。

## 6. 恢复失败回滚

- 恢复写库时先创建「恢复前快照」（使用同一双版本区域保留）→ 写新数据 → 校验 counts/digest → 成功才清快照；失败自动回滚旧快照并提示。
- 所有步骤有日志/diagnostic；不静默吞错。
- 重复恢复幂等：同版本重复恢复同一结果。

## 7. 自动备份 vs 用户导出加密备份

| 维度 | 本地自动备份（Batch 4.2） | 用户导出加密备份（已有 backup.ts） |
|---|---|---|
| 目的 | 防意外丢库/异常恢复 | 换机、重装、手动保存 |
| 位置 | Android 私有文件（宿主机本地） | 用户选择文件/分享（可能离开设备） |
| 加密 | 私密目录 + 可选 Keystore | AES-GCM + 口令，必选 |
| 包含 API Key | 默认不含 | 可选（口令加密） |
| 触发 | 自动/防抖 | 用户主动 |
| 生命周期 | 双版本滚动 | 用户管理 |

## 8. 测试计划（专项自动化）

- Unit（纯 TS/Node fake）：打包/解包、digest、schema 校验、双版本轮转、空库保护、deleteIntent 逻辑、回滚。
- Android Robolectric：filesDir 原子写、rename、损坏备份不提升为有效、空间不足。
- 模拟器场景：写完备份后模拟 IndexedDB 损坏 → 启动提示 -> 恢复 -> 全字段对比（书籍/正文/章节/角色/绑定/音色/进度）。
- 反例：无效/空备份不得覆盖有效备份；恢复中途 kill 后仍可重试；正常删书不得被恢复回来。
- 以上均使用合成数据；所有测试带 seed 与断言文件。

## 9. 依赖 / 权限 / APK 体积影响（初评）

- 不新增第三方依赖：使用 Android `java.io.File`/`FileOutputStream`/`MessageDigest`；JS 侧复用既有 IndexedDB 访问。
- 不新增权限：私有目录读写无需权限；如需 Keystore 使用 Android 系统 API（无需权限）。
- 体积：新增代码预计 < 20 KB；不含克隆音频则备份数据随书库大小；无 WebView/服务端改动。
- 对 CI：新增 Robolectric 测试文件与阈值计数（需同步调整构建脚本 "Assert Android unit test counts" 的期望值；或把新测试放在已有测试中）。

## 10. 实施计划（建议）

1. 设计审核 → 2. 数据层：`backupStore`（TS）+ `NativeBackupPlugin`（Java）读写/校验/原子替换；3. 触发接线与 UI；4. 异常空库检测与恢复流程；5. 单测+Robolectric+模拟器；6. 真机（未授权前只模拟）。
   - 数据保护与播放器修复分开提交；每步可回滚。
   - 第一批先做「只读备份 + 手动恢复」最小闭环，随后增量/防抖/删除意图。
