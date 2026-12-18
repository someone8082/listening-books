# 轻咕听书（QingGu TTS）当前版本最终交付报告（Build 26）

- **交付日期**：2026-12-18
- **工作分支**：`feat/aooguu-clone`
- **最新构建 Commit SHA**：`f3d98a399be884124a3c291fa4ffd1728f621ac0`（`f3d98a3`）
- **候选构建**：GitHub Actions Run [`50215774641`](https://github.com/someone8082/listening-books/actions/runs/50215774641)（Build 26，`versionCode=26`）
- **统一状态口径**：`PASS` | `FAIL` | `PARTIAL` | `BLOCKED` | `NOT RUN`
- **红线核查**：未合并 `master`、未发正式 Release、未操作旧版真机 `cn.qinggu.tts`、未调用任何付费模型、工作区与日志零密钥泄漏。

---

## 一、明确交付意见

**结论：当前版本（Build 26）已具备面向用户的 Android 旁装候选版（`cn.qinggu.tts.preview`）及 Web 端交付试用条件；正式商店/全量发布仍需在小米 14 等真实手机完成真机音频与长时续航验收。**

核心依据：
1. **Build 25 遗留阻断项已彻底收口**：精标模式旁白错派从 Build 23 的 `8/26`、Build 25 的 `19/26` 提升至 **离线回放全部 10 组 `26/26 (100%)`、真实 `agnes-3.0-flash` 8 轮金标 `208/208 (100%)`、Build 26 `preview` 模拟器实测 `47/47 (100%)`**，且伪角色 `0`、人工锁 `100%` 保留。
2. **主线交付计划 M0–M5 当前版本功能全部完成实现与自动化门禁**：TypeScript 零错误、Vitest **40 文件 / 552 项**全部 `PASS`、Android Robolectric **27 项（含 17 项原生加密备份测试）** 全部 `PASS`、Build 26 三个 APK 的 19/19 身份/签名/权限/隔离核验全部 `PASS`。
3. **真服务业务闭环已通过**：在无 Mock CA 的 Build 26 `preview` 包上，使用真实免费 `agnes-3.0-flash` 与 MiMo 三模型（预置 + 文字捏声 + 获授权参考样本克隆）跑通导入 → 解析 → 多引擎配音 → 播放 → 逐句校正重新合成 → 原生后台闲时缓存（12/12 句，0 离线）→ 真实飞行模式冷启动 → 跨章连播（0 联网请求，0 离线回退）→ 凭据清理核验。
4. **明确边界（不掩盖）**：无真实连接手机（真机测试 `BLOCKED`/`NOT RUN`）；模拟器 `mockTest` 脚本点击 X04 导出弹窗未捕获文本（已标注 `FAIL`，另由 R13 真实 PCM 逐字节导出 + Build 26 `preview` 离线 6/6 缓存命中导出 + M2 导出单测覆盖）；宿主机模拟器的长时运行仍观测到一次 27 分钟后退出（与真机稳定性不等同）。

---

## 二、当前版本完整功能矩阵（对照设计规格书与 M0–M5 计划）

| 里程碑 | 功能模块 | 实现与验收状态 | 验证证据 |
|---|---|---|---|
| **M0** | Android Keystore + AES-GCM 原生加密自动备份、双版本轮转、恢复前快照、中断对账 | `PASS` | Robolectric 17 项 `BackupStoreRobolectricTest` + `tests/backup*.test.ts` + Build 26 `preview` / `mockTest` 实机 `AES-GCM-Keystore` 诊断正常 |
| **M1** | TXT 导入、章节识别、书架管理、阅读进度记录 | `PASS` | `tests/txtParser.test.ts`、`tests/bookImporter.test.ts`、Web 390px + Build 26 模拟器实测 |
| **M1** | 普通/精标 AI 角色解析、本地高置信度旁白保护（`speakerGuard.ts`）、原则化伪角色过滤 | `PASS` | `tests/speakerGuard.test.ts`（21 项）、`tests/m1OfflineReplay.test.ts`（10 组回放）、真实 Agnes 8 轮 + Build 26 `preview` 47/47 |
| **M1** | 角色映射、别名合并、模糊人物消歧页面 | `PASS` | `tests/disambiguation.test.ts`、`tests/m1CharacterBaseline.test.ts`、Build 26 实测 |
| **M1** | 多人配音（预置 / 文字捏声 / 授权克隆）、本书独立默认音色、逐句语气/动作校正与强制重合成 | `PASS` | R12 真实 7 段可试听音频、R13 真实 PCM 逐字节核对、Build 26 `preview` 三模型混排 + `mockTest` X01/X02/X05/X07 |
| **M2** | 多段正向/反向秒级精确跳转（`resolveSegmentSkip`）与进度条拖拽/键盘定位 | `PASS` | `tests/segmentPlanner.test.ts`、`tests/m2PlaybackAndExport.test.ts`、Web 390px 实测 |
| **M2** | 整章音频导出（全 MP3 去 ID3 无损拼接、同规格 WAV 合并、混合/异构统一解码重采样 WAV、离线音色前置拦截） | `PASS` | `tests/mp3Exporter.test.ts`、`tests/m2PlaybackAndExport.test.ts`、R13 真实 WAV PCM 逐字节校验、Web 390px 导出前拦截弹窗实测 |
| **M2** | 朗读章节标题开关（`readChapterTitle`，不改写正文行索引与 AI 断点） | `PASS` | `src/state/player.ts`、`src/pages/SettingsPage.tsx`、`tests/m2PlaybackAndExport.test.ts`、Web/Android UI 实测 |
| **M3** | 自定义 OpenAI 兼容 TTS（`/audio/speech`、独立 Key、换源清 Key、独立缓存键、角色选择与设置试听、原生后台缺口提示） | `PASS`（协议/单测/UI） / `NOT RUN`（真实第三方付费 OpenAI 网关） | `src/core/customTts.ts`、`tests/customTts.test.ts`（5 项）、Web 390px & Build 26 Android UI 实测 |
| **M4** | 百万字分块流式 TXT 导入（256 KB 分片、UTF-8/GBK 跨块不断裂、分批落盘、失败零孤儿残留） | `PASS` | `src/core/bookImporter.ts`、`src/storage/db.ts`、`tests/m4M5Features.test.ts`（>1,020,000 字全量一致性 + GBK 奇数边界 + 中断零残留） |
| **M4** | 音频缓存总占用（MB）统计与 100 MB 超阈值清理提醒 | `PASS` | `getAudioCacheTotalBytes()`、`src/pages/SettingsPage.tsx`、`tests/m4M5Features.test.ts`、Web/Android UI 实测 |
| **M4** | AI 阅读问答：当前章节优先上下文保障 + 跨书历史竞态隔离 | `PASS` | `src/core/aiReaderContext.ts`、`src/components/AiReaderModal.tsx`、`tests/m4M5Features.test.ts` |
| **M5** | Web PWA 离线应用壳（`manifest.webmanifest` + 仅静态壳 `sw.js`，严禁缓存 API/密钥/书稿/音频，原生端不注册） | `PASS` | `public/manifest.webmanifest`、`public/sw.js`、`src/main.tsx`、`tests/m4M5Features.test.ts` |
| **M5** | 角色 6 色莫兰迪标识色自定义选择器 + 麦克风直录实时音量波形条 | `PASS` | `src/components/CharacterSheet.tsx`、`src/core/voiceRecorder.ts`、`src/components/VoiceCloneSheet.tsx`、Web 390px 实测 |
| **安全/隐私** | 权限白名单（6 显式 + 4 依赖合并）、`allowBackup=false`、脱敏日志、测试 CA & 故障插件 DEX 隔离 | `PASS` | Build 26 CI 校验 + `logs/v1-delivery/apk-identity-build26.json`（19/19 通过） |
| **真机验收** | 小米 14 真机实测与旧版 `cn.qinggu.tts` 数据迁移演练 | `BLOCKED` / `NOT RUN` | 无真机接入；按指令不操作手机旧版 `cn.qinggu.tts` |
| **V2.0–V2.2** | 设置二级菜单重构、统一音色库、网页大模型导入、Android 本地离线 TTS/克隆/捏声 | **明确延期至 V2.0（仅登记需求，未实施编码）** | `docs/v2-roadmap.md` |

---

## 三、历次主要缺陷及根因分析

1. **精标模式旁白错派（Build 23: `8/26` → Build 25: `19/26` → Build 26: `26/26`）**
   - **根因**：精标模式要求模型逐句输出 `styleTag`/`inlineTag`/`directingHint`，模型在带有人物动作描写、说话引导句（如「顾沉拎起手电筒检查车门，低声问：」）的非对白句上容易将动作主体误填为 `speaker`。仅靠 Prompt 约束无法保证确定性。
   - **修复**：新增纯 TS 本地归属校验模块 [speakerGuard.ts](file:///e:/AI_Pro/one/tts/src/core/speakerGuard.ts)，在保留人工锁、引号对白、无引号冒号/破折号对白、第一人称心理描写等合法场景的前提下，对高置信度说话引导句、动作/神态/环境叙述实施确定性旁白保护，并与情绪/动作标签解耦。
2. **伪角色正则黑名单过宽误伤正常角色**
   - **根因**：旧版 `UNKNOWN_SPEAKER_PATTERN` 不断追加黑名单，导致「雾中人」「回声」「神秘人」等真实人物代号被错误过滤。
   - **修复**：重构为三层原则化分类器：已存在或人工确认角色最高优先级保护；仅对明确无身份声源/群体泛称过滤（移出「回声」）；对上下文匿名代号按登场频次与上下文区分真实持续角色与单次未知声源。
3. **Build 25 额度台账算术错与 R11 证据链同源代填**
   - **根因**：手工汇总误将 `6+21+3+1=31` 写为 `30` 且遗漏 Build 24 R14 的 2 次 Agnes 调用；旧脚本在缺失原始阶段数据时用最终落库值代填 `pred, pred, ''`。
   - **修复**：新增 [r11Evaluator.ts](file:///e:/AI_Pro/one/tts/tests/helpers/r11Evaluator.ts) 强制生成严格 20 列 CSV，缺失阶段明确标「未采集」，自动校验表头、列数、重复行、缺行与分母；审计并修正台账为 [final-quota-ledger.json](file:///e:/AI_Pro/one/tts/logs/v1-delivery/final-quota-ledger.json)。
4. **IndexedDB 偶发整库损坏（历史累计 5 次，根因保持 `UNVERIFIED`）**
   - **现状与缓解**：Build 20–26 已通过 Android Keystore + AES-GCM 独立于 WebView 的原生加密备份与异常空库检测大幅降低数据丢失风险；本轮在干净模拟器 Build 26 27 分钟长时运行中观测到一次模拟器宿主退出（code 1），仍保持根因 `UNVERIFIED`，不推断真机存在同等概率。
5. **导出前离线角色提示区分度缺陷（本轮 Web 实测捕获并修复）**
   - **根因**：未解析书籍中 `narrator` 与 `unknown` 均显示为「旁白」，导致提示出现「旁白（11 句）、旁白（9 句）」。
   - **修复**：在 [ExportDialog.tsx](file:///e:/AI_Pro/one/tts/src/components/ExportDialog.tsx) 中将 `unknown` 明确展示为「未归属对白」。
6. **自定义 TTS 初次填写 Base URL 误清 Key（本轮单测捕获并修复）**
   - **根因**：`DEFAULT_SETTINGS.customTts.baseUrl` 默认为空串，首次同时填写 `baseUrl` 与 `apiKey` 时被 `clearKeyWhenEndpointChanged` 误判为跨源变更。
   - **修复**：在 [settings.ts](file:///e:/AI_Pro/one/tts/src/storage/settings.ts) 中仅当原 `customTts.baseUrl` 非空且发生源站变更时清空旧 Key。

---

## 四、Build 25 后续整改内容（提交清单一览）

| Commit SHA | 类型与范围 | 核心变动 |
|---|---|---|
| `181f914` | `fix(ai)` | 新增 `speakerGuard.ts`、原则化伪角色过滤、`r11Evaluator.ts` 20 列校验器、`m1OfflineReplay.test.ts` 与 `speakerGuard.test.ts` |
| `7a4ec94` | `feat(playback)` | 多段精确快进/快退、`buildExportAudioUnified` 混合/异构 WAV 统一导出、离线音色导出前拦截、进度条拖拽/键盘、`readChapterTitle` 开关 |
| `db68064` | `feat(tts)` | `customTts.ts` OpenAI `/audio/speech` 客户端、独立凭据/缓存键、换源清 Key、角色面板与设置页配置、原生后台缺口提示 |
| `5a523f0` | `feat(import)` | `streamImportBookFromBlob` 256 KB 分块流式导入、GBK 跨块解码、中断零孤儿清理、音频缓存总字节游标统计、AI 阅读本章优先上下文 |
| `5323e73` | `feat(pwa)` | PWA `manifest.webmanifest` + 仅静态壳 `sw.js`、角色 6 色莫兰迪色板选择器、录音实时波形可视化 |
| `f3d98a3` | `docs(roadmap)` | 完善 `docs/v2-roadmap.md`（V2.0 设置二级菜单/音色库/防误触、V2.1 网页大模型导入、V2.2 小米 14 本地 TTS 调研） |

---

## 五、额度审计及真实费用说明

依据 2026-12-18 核实之官方文档：
- **Agnes**：仅调用免费型号 **`agnes-3.0-flash`**（默认/试用账户 `$0/M`）；**0 次**调用付费 Pro 模型。
- **小米 MiMo**：仅调用限时免费三模型 `mimo-v2.5-tts`、`mimo-v2.5-tts-voiceclone`、`mimo-v2.5-tts-voicedesign`（8K/8K、100 RPM / 10M TPM；客户端保持并发度 1）。

| 阶段 / 服务 | 请求次数 | 成功 | 失败 | 重试 | 已知输入 Token | 已知输出 Token | 服务端缓存 Token | 预计费用 (USD) | 实际账单 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 历史可追溯 Agnes（已审纠正） | 33 | 32 | 1 | unknown | 20,198 | 17,391 | 2,304 | \$0.00 | unknown |
| 本轮实测 Agnes（Node 2×13 + Build 26 模拟器 7） | 33 | 33 | 0 | 0 | 12,788（Run #2 精确） | 10,514（Run #2 精确） | 5,632（Run #2 精确） | \$0.00 | unknown |
| **Agnes 累计可追溯** | **66** | **65** | **1** | **unknown** | **32,986+** | **27,905+** | **7,936+** | **\$0.00** | **unknown** |
| 历史可追溯 MiMo（下限） | 16 | ≥8 | unknown | unknown | unknown | unknown | unknown | \$0.00 | unknown |
| 本轮实测 MiMo（R12=7, R13=5, B26 模拟器=15） | 27 | 27 | 0 | 0 | N/A | N/A | N/A（本地命中 9 次） | \$0.00 | unknown |
| **MiMo 累计可追溯** | **43** | **35+** | **unknown** | **unknown** | **N/A** | **N/A** | **N/A** | **\$0.00** | **unknown** |

详细分条审计台账见：[final-quota-ledger.json](file:///e:/AI_Pro/one/tts/logs/v1-delivery/final-quota-ledger.json) 与 [quota-ledger-audited.json](file:///e:/AI_Pro/one/tts/logs/m1/real3/quota-ledger-audited.json)。历史原始日志文件均保持未修改。

---

## 六、Agnes 普通与精标真实质量对比 & 历史数据离线回放结果

### 6.1 历史模型数据离线回放（10 组，[offline-replay-summary.json](file:///e:/AI_Pro/one/tts/logs/m1/real3/offline-replay/offline-replay-summary.json)）

| 数据集 | 类型 | 模式 | 整改前旁白 | 整改后旁白 | 明确对白 | 歧义回退 | 伪角色 | 总正确率 | Guard 纠偏句数 |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| `roundB-detail` | 真实原始响应回放 | 精标 | — | **26/26** | 18/19 | 2/2 | 0 | 46/47 (97.87%) | 0 |
| `roundB-lite` | 真实原始响应回放 | 普通 | — | **26/26** | 18/19 | 2/2 | 0 | 46/47 (97.87%) | 4 |
| `roundC-lite` | 真实原始响应回放 | 普通 | — | **26/26** | 18/19 | 2/2 | 0 | 46/47 (97.87%) | 4 |
| `roundD-detail` | 真实原始响应回放 | 精标 | — | **26/26** | 18/19 | 2/2 | 0 | 46/47 (97.87%) | 0 |
| `roundD-lite` | 真实原始响应回放 | 普通 | — | **26/26** | 19/19 | 2/2 | 0 | 47/47 (100%) | 0 |
| `roundE-detail` | 真实原始响应回放 | 精标 | — | **26/26** | 18/19 | 2/2 | 0 | 46/47 (97.87%) | 6 |
| `roundF-detail` | 真实原始响应回放 | 精标 | — | **26/26** | 18/19 | 2/2 | 0 | 46/47 (97.87%) | 2 |
| `build23-detailed-sim` | 离线快照纠错模拟 | 精标 | 8/26 | **26/26** | 19/19 | 2/2 | 0 | 47/47 (100%) | 20 |
| `build23-normal-sim` | 离线快照纠错模拟 | 普通 | 26/26 | **26/26** | 18/19 | 2/2 | 0 | 46/47 (97.87%) | 1 |
| `build25-detailed-sim` | 离线快照纠错模拟 | 精标 | 19/26 | **26/26** | 19/19 | 2/2 | 0 | 47/47 (100%) | 7 |

### 6.2 真实 `agnes-3.0-flash` 复测结果（原始 3 章 47 句未改金标，逐轮如实汇报）

| 轮次 | 运行环境 | 模式 | 明确对白 | 旁白 | 歧义回退 | 伪角色 | 人工保护 | Guard 纠偏 | 总体正确率 |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| Run #1 `normal-r1` | Node 真服务 | 普通 | 19/19 | 26/26 | 2/2 | 0 | — | 0 | **47/47 (100%)** |
| Run #1 `detailed-r1` | Node 真服务 | 精标 | 18/19（最差轮：1 句模型对白误判） | 26/26 | 2/2 | 0 | — | 0 | **46/47 (97.87%)** |
| Run #1 `detailed-r2` | Node 真服务 | 精标 | 19/19 | 26/26 | 2/2 | 0 | — | 5 | **47/47 (100%)** |
| Run #1 `detailed-manual-r3` | Node 真服务 | 精标+人工锁 | 19/19 | 26/26 | 2/2 | 0 | 2/2 (100%) | 0 | **47/47 (100%)** |
| Run #2 `normal-r1` | Node 真服务 | 普通 | 19/19 | 26/26 | 2/2 | 0 | — | 0 | **47/47 (100%)** |
| Run #2 `detailed-r1` | Node 真服务 | 精标 | 19/19 | 26/26 | 2/2 | 0 | — | 4 | **47/47 (100%)** |
| Run #2 `detailed-r2` | Node 真服务 | 精标 | 19/19 | 26/26 | 2/2 | 0 | — | 0 | **47/47 (100%)** |
| Run #2 `detailed-manual-r3` | Node 真服务 | 精标+人工锁 | 19/19 | 26/26 | 2/2 | 0 | 2/2 (100%) | 1 | **47/47 (100%)** |
| **Build 26 `preview` 实测** | **Android 模拟器真服务** | **精标** | **19/19** | **26/26** | **2/2** | **0** | — | 0 | **47/47 (100%)** |

- **整体范围**：最佳 **47/47 (100%)**、最差 **46/47 (97.87%)**（仅 1 次随机模型对白说话人偏差），旁白累计 **234/234 (100%)**，伪角色 **0**，程序映射错误 **0**，人工改派与主动清空保留 **100%**。
- **独立边界样本（14 句，含无引号对白/破折号/代号「回声」）**：旁白 **8/8 (100%)**，真实代号角色「回声」正确保留（`echoKept: true`）。
- 完整 20 列 CSV 证据见：[r11-preview-20col.csv](file:///e:/AI_Pro/one/tts/logs/v1-delivery/preview-real/r11-preview-20col.csv) 与 `logs/m1/real3/r11/r11-*-20col.csv`。

---

## 七、MiMo 三模型验收结果与可直接试听音频样本

已按小米 MiMo 官方 v2.5 规范核验：合成正文置于 `assistant`、导演提示/声音描述置于 `user`、`voicedesign` 不传 `audio.voice`、克隆纯原声省略 `user` 消息、三模型独立参与缓存键计算（绝不混用）。

以下 **7 份真实合成音频样本**已保存于 `logs/m1/real3/r12-audio/`（清单见 [r12-samples-manifest.json](file:///e:/AI_Pro/one/tts/logs/m1/real3/r12-audio/r12-samples-manifest.json)），可直接点击试听做人工听感评价（注：自动化仅验证协议合规、非空解码与参数一致性，**不以 HTTP 200 替代人工听评**）：

| 样本文件 | 模型 | 音色 / 来源 | 情绪与动作标签 | 导演提示 / 场景 | 格式与时长 |
|---|---|---|---|---|---|
| [preset-bingtang-wav.wav](file:///e:/AI_Pro/one/tts/logs/m1/real3/r12-audio/preset-bingtang-wav.wav) | `mimo-v2.5-tts` | 冰糖（预置） | `(关切)[轻叹]` | 声音柔和克制，语速稍慢 | 24kHz WAV · 3.84s |
| [preset-moli-wav.wav](file:///e:/AI_Pro/one/tts/logs/m1/real3/r12-audio/preset-moli-wav.wav) | `mimo-v2.5-tts` | 茉莉（预置） | `(温润)` | 成熟温和的女声，从容自然 | 24kHz WAV · 4.16s |
| [preset-suda-wav.wav](file:///e:/AI_Pro/one/tts/logs/m1/real3/r12-audio/preset-suda-wav.wav) | `mimo-v2.5-tts` | 苏打（预置） | `(低声)` | 青年男声，平静询问 | 24kHz WAV · 3.04s |
| [preset-baihua-mp3.mp3](file:///e:/AI_Pro/one/tts/logs/m1/real3/r12-audio/preset-baihua-mp3.mp3) | `mimo-v2.5-tts` | 白桦（预置） | `(沉稳)` | 像深夜电台讲故事一样从容平和 | MP3 · 35.6 KB |
| [design-cool-female.wav](file:///e:/AI_Pro/one/tts/logs/m1/real3/r12-audio/design-cool-female.wav) | `mimo-v2.5-tts-voicedesign` | 文字捏声（无 voice） | `(冷静)` | 二十多岁女性，声音清冷略带慵懒… | 24kHz WAV · 5.60s |
| [clone-gunian-pure.wav](file:///e:/AI_Pro/one/tts/logs/m1/real3/r12-audio/clone-gunian-pure.wav) | `mimo-v2.5-tts-voiceclone` | 顾念（授权参考样本） | 无 | 纯原声（`user: null`） | 24kHz WAV · 4.48s |
| [clone-luoxiu-dialogue.wav](file:///e:/AI_Pro/one/tts/logs/m1/real3/r12-audio/clone-luoxiu-dialogue.wav) | `mimo-v2.5-tts-voiceclone` | 男主_骆修（授权参考样本） | `(低沉)[轻叹]` | 自然对话 + 沉着警觉 | 24kHz WAV · 5.28s |
| [r13-exported-chapter.wav](file:///e:/AI_Pro/one/tts/logs/m1/real3/r13/r13-exported-chapter.wav) | `mimo-v2.5-tts` | R13 逐句校正后整章导出 | 中间句已校正重合成 | 导出 WAV 291,884 B，中间句 PCM SHA-256 逐字节吻合 v2 | 24kHz WAV · 291.9 KB |

---

## 八、R01–R15、X01–X08 及 P2-2 完整验收矩阵

| 编号 | 验收场景 | 验证版本 / 环境 | 状态 | 关键证据与备注 |
|---|---|---|---|---|
| R01–R03 | 三音色缓存交接与离线播放（全预置/混合/全克隆） | Build 19 基线（已收口） | `PASS` | `logs/android-tests/batch4/build19/R-offline-*`（24/24 请求与播放 0 中断） |
| R04-A | 读取阶段识别 64B 损坏缓存并切原生缓存 | Build 19 基线 | `PASS` | `player.cache.read_failed=1`，后续 12 句正常播放 |
| R04-B | 解码失败后切换备用源并清理损坏副本 | 单元测试（Build 26） | `PARTIAL` | 单元测试全覆盖；模拟器解码故障注入留待专项 |
| R05–R08 | 备用播放中断、原生清理失败诊断、跨书隔离 | 单元测试 + Robolectric | `PASS` | `tests/playerAudioRecovery.test.ts` + `deleteNativeCachedAudioStrict` |
| **R11** | 真实 Agnes 普通/精标/人工保护/独立边界 + Preview 复验 | Node 真服务 + **Build 26 `preview`** | `PASS` | 8 轮真服务 46–47/47；Build 26 `preview` **47/47 (100%)**，0 伪角色 |
| **R12** | 真实 MiMo 三模型（4 预置 + 文字捏声 + 授权克隆）+ UI 混排 | Node 真服务 + **Build 26 `preview`** | `PASS`（技术闭环） | 7 段真实音频可试听；Build 26 `preview` 完成克隆上传与三引擎同书混排；主观音质待人工听评 |
| **R13** | 真实逐句校正闭环（原参数强制重合成 → 改语气重合成 → PCM 导出核对） | Node 真服务 + **Build 26 `preview`** | `PASS` | `logs/m1/real3/r13/r13-evidence.json`（`pcmSliceMatchMidV2: true`）；`preview` UI 完成逐句重合成 |
| **R14** | 真实闲时缓存（2 章 12 句三模型）→ 飞行模式冷启 → 跨章连播 | **Build 26 `preview`**（无 Mock CA） | `PASS` | `r14-idle-state.json` 12/12 句就绪（7 原生 MP3 + 2 IDB）；断网冷启 Ch1→Ch2 完播，0 联网请求，0 系统音色回退 |
| **R15** | 完整真实读者端到端流程（导入→解析→配音→播放→校正→闲时缓存→断网跨章→导出→清理） | **Build 26 `preview`** | `PASS`（导出触发系统分享面板记 `PARTIAL`） | `preview-real-summary.json`；导出达 `6/6 命中缓存` 并拉起原生分享；事后 `pm clear` 清理核验 `cleaned: true` |
| **X01** | 同参数强制重新合成 | **Build 26 `mockTest`** | `PASS` | `ttsDelta: 1`, `line0AudioVersion: 1`, `cacheCount: 2` |
| **X02** | 改语气重新合成 + 重启保持 | **Build 26 `mockTest`** | `PASS` | `line1StyleTag: '(温柔)'`, `line1AudioVersion: 1` |
| **X03** | 闲时缓存读取最新校正版本 | **Build 26 `mockTest`** | `PASS` | `idleStatus: 'done'`, `styledSegFound: true`, `styledSegHit: true` |
| **X04** | 导出读取最新校正音频 | **Build 26 `mockTest`** | `FAIL`（脚本弹窗捕获为空） | `mockTest` 自动化脚本未捕获到 `.modal` 文本（待查）；同类导出能力已由 R13 真实 PCM 逐字节校验、Build 26 `preview` 离线 6/6 缓存命中导出及 `m2PlaybackAndExport.test.ts` 验证 |
| **X05** | 强制重合成失败（HTTP 401）保留旧有效缓存 | **Build 26 `mockTest`** | `PASS` | `preservedAllHashes: true`（全部音频 SHA-256 零变动） |
| **X06 + P2-2** | 试听取消/重播与快速连续切句稳定性 | **Build 26 `mockTest`** | `PASS` | `startedEvents: 5`, `interruptedEvents: 7`, `decodeErrors: 0`, `playbackErrors: 0` |
| **X07** | 重新解析保护人工语气与导演指令 | **Build 26 `mockTest`** | `PASS` | 冷启与全书重解析后均保持 `(温柔)` 与 `manualDirecting: true` |
| **X08** | M2–M5 设置与数据保护界面完整性（自定义 TTS / 章节标题 / 缓存占用 / Keystore 保护） | **Build 26 `mockTest`** + Web 390px | `PASS` | 4 项核心 UI 全部就绪，`自动加密保护中` 正常；Web 390px 深/浅双主题 0 console errors |

---

## 九、最新自动化测试、工程门禁与 Build 26 APK 校验

### 9.1 工程门禁（本地 & 云端一致）

- `npx tsc --noEmit` / `npm run typecheck`：**PASS**（0 错误）
- `npm test`（Vitest）：**40 文件 / 552 项全部 PASS**（0 失败、0 跳过）
- `npm run build`（Vite 生产构建）：**PASS**（1.46s）
- `npx cap sync android`：**PASS**（0.20s，3 个 Capacitor 插件）
- `git diff --check`：**PASS**
- Android JVM 单元测试（GitHub Actions Robolectric）：**27 项全部 PASS**（其中 `BackupStoreRobolectricTest` **17 项**，0 失败、0 错误、0 跳过）
- Web 浏览器实测（390×844 移动视口，深/浅双主题）：**PASS**（0 console errors，证据截图 `logs/v1-delivery/screenshots/web-ui-verified.png`）

### 9.2 Build 26 候选包信息与离线核验（19/19 全部 `PASS`）

构建来源：GitHub Actions Run [`50215774641`](https://github.com/someone8082/listening-books/actions/runs/50215774641)（Commit `f3d98a399be884124a3c291fa4ffd1728f621ac0`，`versionCode=26`），详细核验报告见 [apk-identity-build26.json](file:///e:/AI_Pro/one/tts/logs/v1-delivery/apk-identity-build26.json)：

| 变体 | 本地下载路径 | 包名 | 版本名 | 文件大小 | SHA-256 | 测试 CA / 故障插件 |
|---|---|---|---|---:|---|---|
| **preview（推荐旁装试用）** | `tmp/build26/qinggu-tts-preview-apk/app-preview.apk` | `cn.qinggu.tts.preview` | `1.0.26-preview` | 4,966,378 B (4.74 MB) | `806620a7bdaf45fbd94d0879978de2c0bd2f26f2de3e461a1b3b26cb5862100a` | 无测试 CA / 无故障插件 |
| **debug（正式包名）** | `tmp/build26/qinggu-tts-debug-apk/app-debug.apk` | `cn.qinggu.tts` | `1.0.26` | 4,966,346 B (4.74 MB) | `b46fd915bc4cf5688cc94ad607f67cf18676e006239a3cd8e4b01f128668a94c` | 无测试 CA / 无故障插件 |
| **mockTest（仅模拟器测试）** | `tmp/build26/qinggu-tts-mocktest-apk/app-mockTest.apk` | `cn.qinggu.tts.mocktest` | `1.0.26-mocktest` | 4,972,430 B (4.74 MB) | `f498019b267cafa1d6c674bc8aeba5842020ad5d5b4498080beadaeb201cc3f1` | 仅此包内置测试 CA 与 `MockTestFaultPlugin` |

- 签名证书指纹：`preview` & `debug` 均为固定签名 `FB:2A:E5:C5…14:00:D7`；`mockTest` 为独立测试签名 `77:4D:BB:F5…74:17:6E`。
- 权限白名单：全部严格匹配 6 项显式权限 + 4 项依赖合并权限，无多余权限，无缺失必需权限，`allowBackup=false`、`fullBackupContent=false`。

---

## 十、用户安装与使用说明

1. **推荐安装方式（不覆盖手机旧版）**：安装 `tmp/build26/qinggu-tts-preview-apk/app-preview.apk`（包名 `cn.qinggu.tts.preview`），可与手机上现有的旧版 `cn.qinggu.tts` 安全并存，互不干扰。**切勿安装 `app-mockTest.apk` 到日常手机。**
2. **首次配置**：
   - 在「设置 → 小米 MiMo 语音合成」填入个人 MiMo API Key（仅存本机，不上传）；支持预置音色、文字捏声与上传/录制 10–25 秒清晰人声创建克隆音色。
   - 在「设置 → AI 解析与阅读模型」配置个人 LLM（如免费的 `agnes-3.0-flash` 或其他 OpenAI 兼容端点）。
   - 如需接入第三方 OpenAI 兼容语音服务，可在「设置 → 自定义 OpenAI 兼容 TTS」开启并填写端点与 Key（独立存储、换源自动清空旧 Key）。
3. **日常听书推荐流程**：书架导入 `.txt` 小说（支持 UTF-8 / GBK 百万字流式导入）→ 本书页点击「AI 解析全书」（可勾选精标）→ 如发现疑似重复角色可在「人物消歧」中一键合并 → 为旁白与各角色绑定音色 → 播放页支持点击切句、进度条拖拽/快进快退、`···` 逐句语气校正并重新合成、整章导出与「闲时缓存」断网畅听。
4. **数据保护与换机**：Android 端已自动开启 Keystore + AES-GCM 独立加密本地备份（保留 ≥2 个历史版本）；换机或重装前可在「设置 → 数据保护与恢复」导出用户口令加密备份文件。

---

## 十一、遗留问题、兼容性限制与 V2.0 规划建议

### 遗留问题与已知限制
1. **真机验收未执行（`NOT RUN` / `BLOCKED`）**：小米 14 真机上的扬声器/蓝牙外放、锁屏/切后台保活、系统省电策略（HyperOS 建议将应用省电策略设为「无限制」）、以及真实大书库（200 章+）长时间运行的耗电与稳定性尚需用户在真机实测。
2. **模拟宿主异常退出与历史 IndexedDB 损坏根因仍为 `UNVERIFIED`**：本轮干净模拟器运行 27 分钟后出现一次宿主退出（exit code 1）；虽然加密自动备份已就位，但底层 WebView/虚拟磁盘损坏根因未定论，不可宣称彻底根除。
3. **Android 原生后台闲时缓存协议范围**：原生 WorkManager 后台服务目前仅托管 MiMo 三模型协议；绑定了「自定义 OpenAI 兼容 TTS」的章节在 Android 端会自动提示并回退到前台队列或按需合成缓存。
4. **R12 主观音质评价待人工听评**：7 份真实音频样本已归档于 `logs/m1/real3/r12-audio/`，克隆相似度与自然度需由用户亲自听评确认。
5. **`mockTest` X04 脚本弹窗捕获失败**：需在后续有需求时检查 Build 26 `mockTest` 上导出按钮定位与共享面板交互时机（真实 PCM 导出逻辑本身已通过 R13 与单测验证）。

### V2.0 系列需求记录与建议路线（仅登记，未编码）
已完整归档于 [docs/v2-roadmap.md](file:///e:/AI_Pro/one/tts/docs/v2-roadmap.md)：
- **V2.0**：设置中心二级菜单重构、统一音色管理库、模型供应商默认只读与防误触草稿机制、面向用户的用量与费用统计 UI。
- **V2.1**：外部网页版大模型辅助解析与导入（原创模板、防注入提示词、多章跨章角色继承、剪贴板/文件导入、差异预览、人工锁保护与撤销）。
- **V2.2 及以后**：以小米 14（骁龙 8 Gen 3）为首个目标机型调研 Android 本地离线 TTS、本地克隆与文字捏声（参考 VoiceBag、Qwen3-TTS、sherpa-onnx、qiaohu），模型按需独立下载、严禁打入主 APK、严禁本地模式静默上传数据。
