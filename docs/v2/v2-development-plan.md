# 轻咕听书 V2.0 分阶段开发计划与里程碑路线

- **开发分支**：`codex/v2-development`（切自 `v1.0.0` / `b43ef71`）
- **版本节奏**：先收口 **V2.0**（成熟高价值功能先交付）→ 再按小米 14 实测结果交付 **V2.1（本地离线 TTS）** → 最后交付 **V2.2（本地声音克隆与声音设计）**，绝不因单一实验性模型长期阻塞主线收口。

---

## 1. 投入重心与版本切分

结合实际痛点（长篇解析慢/耗额度、多书音色难统一管理、API 易误触、设置页过长），投入比例规划为：
- **设置页面与主题交互优化**：15%
- **模型供应商与全局音色管理库**：25%
- **外部网页版大模型解析与导入工具**：20%（**优先交付高回报功能**）
- **本地语音模型调研、接口、TTS 与克隆/设计**：25%（M5 尽早并行开展，降低不确定性）
- **性能、数据迁移、安全与全量回归验收**：15%

### 三阶段产品版本切分

| 版本 | 主线 | 放行条件 |
|---|---|---|
| V2.0 | M1–M4 → M4.5 → M8/M9 对应回归 | 完成数据保护、迁移及统一接口，保留 V1 功能。无本地推理运行库，M5 不阻塞此版本 |
| V2.1 | M6.1–M6.4 → M8/M9 对应回归 | M4.5 通过且 M5.1、M5.2、基础组 M5.4 在小米 14 通过。优先 Kokoro INT8，未达标则继续基础组选型 |
| V2.2 | M7.1–M7.3 → M8/M9 对应回归 | 依赖 V2.1、M5.3 及对应 M5.4 结论。先交付一种合格克隆路径，设计、加速和外部服务独立决策 |

M5 实验可与 M4.5 并行，必须使用独立测试包与测试库。真机不足时继续准备确定性夹具、接口契约和模拟测试，设备结论保留 `NOT RUN` 或 `BLOCKED`。具体组合、实测方法及准入公式见[调研规程](v2-local-model-research.md)。

## 2. M0–M9 详细里程碑分解

| 阶段 | 核心交付物 | 主要修改范围（拟定） | 准出检查门禁 | 依赖与风险 |
|---|---|---|---|---|
| **M0（本阶段·已完成调研与方案）** | 创建 `codex/v2-development`；输出 `docs/v2/` 全套 7 份设计文档 | 仅 `docs/v2/*.md`（**不改动业务代码**） | 文档完整、事实与基线核验准确、待确认决策清单清晰 | 无 |
| **M1：设置页二级菜单 & 主题** | 设置首页三组八项，遵守[导航规范](settings-navigation.md)；`settingsRouter` 滚动记忆；Android 系统返回键/手势；跟随系统主题 + 行间距 + 恢复默认 | `src/app.tsx`、`src/pages/SettingsPage.tsx`（拆分为 `src/pages/settings/*`）、`src/styles/tokens.css`、`MainActivity.java`、`android/app/build.gradle`（新增 `v2Preview`）、`.github/workflows/build-android-apk.yml`（补充 `codex/**`） | `tsc` + Vitest + Chrome 390px 深/浅/跟随系统 + 返回键不中断播放 | CI 验证变体隔离 |
| **M2：模型供应商 & 防误触** | 统一 `ModelProviderConfig`；多供应商/多模型 CRUD；只读+显式编辑状态机；换源防 Key 泄漏（含修补 MiMo 缺口）；Android `SecureCredentialStore`；独立连接测试/合成测试；用量统计页；预留外部服务类型 | `src/types/models.ts`、`src/storage/settings.ts`、`src/storage/db.ts`（`v1→v2` DDL）、`src/core/providerRegistry.ts`、`src/core/secureCredentials.ts`、`android/.../SecureCredentialPlugin.java`、`src/pages/settings/ServiceSettings.tsx` | 迁移单测 + 防误触/跨源清 Key 单测 + Robolectric Keystore 测试 + 脱敏日志核验 | 必须验证 V1.0 已有 MiMo/Custom/LLM 配置 100% 无损迁移 |
| **M3：全局音色管理库** | 独立音色库页（分类筛选/搜索/收藏/备注/标签/试听/设为默认）；`VoiceAsset` 解耦与 `TtsProvider` 统一抽象；引用计数与安全删除/批量替换；V1.0 缓存键 100% 兼容校验 | `src/core/voiceLibrary.ts`、`src/core/ttsProvider.ts`、`src/core/characterBinding.ts`、`src/state/player.ts`、`src/pages/settings/VoiceLibraryPage.tsx`、`src/components/CharacterSheet.tsx` | 音色重命名缓存零失效单测 + 删除引用保护单测 + V1.0 缓存键等价性断言 + X01–X12 回归 | 严格保证已有角色不重随机配音、`backupValidation` 零孤儿报错 |
| **M4：外部网页版大模型解析** | 生成单章/多章/按字数/按 Token 分批任务；普通/精标提示词模板；复制/下载/粘贴/导入 JSON；12 道校验门禁；差异预览；人工锁保护；一键撤销；原创样本包 `docs/v2/external-annotation/` | `src/core/externalAnnotation.ts`、`src/pages/BookDetailPage.tsx`、`src/pages/settings/ExternalAnnotationPage.tsx`、`docs/v2/external-annotation/*` | 错书/错章/缺行/重复行/恶意字段拒绝单测 + 幂等/撤销单测 + 百万字分批任务单测 + 浏览器全流程实测 | 严禁触发应用内云端 LLM 请求、严禁修改原文 |
| **M4.5 安全与统一合成** | 修复跨书导入覆盖、撤销误删与缺行确认，恢复后刷新状态。完成真实凭据、业务迁移、音色绑定和引擎路由 | 外部导入、store、provider、角色绑定、缓存及原生桥 | V201–V217、V228、V231–V232 对应项，双书零误写，播放/试听/预取/后台/导出同源解析 | 进入 M6 的前置条件 |
| **M5.1 设备与基准** | 小米 14 设备档案、固定语料与可复测脚本 | 隔离测试包、tests、logs | V233，证据可复测 | 不使用真实书库 |
| **M5.2 基础对照** | sherpa-onnx + Kokoro v1.1 INT8 对照 MeloTTS | ARM64 CPU 2/4 线程 | 语音样本、完整体积、运行库及许可清单 | 多人中文朗读优先 |
| **M5.3 克隆与设计对照** | ZipVoice Distill INT8、GPT-SoVITS V2 Pro Plus、Qwen3-TTS 0.6B Base 同样本测试。1.7B VoiceDesign 单独测创建样本 | 隔离实验，逐引擎留档 | V233、V240，记录未测原因、推荐档位和淘汰依据 | 本组不阻塞 M6 |
| **M5.4 持续运行** | 基础与克隆分别测倍速、换角、温升、耗电和音质 | 小米 14 | V229、V234，各组独立形成结论 | 不以第三方数据放行 |
| **M6.1 模型管理** | 可信清单、下载与 SAF 导入、校验、更新与回滚、共享资源和容量 | 原生注册表、管理页、IDB 镜像 | V218、V226、V235 | 权重不进 APK |
| **M6.2 推理和调度** | LocalTtsNative、TaskCoordinator、URI 播放、按模型合成及原序交付 | Android 插件、统一合成与任务层 | V224–V225、V227–V228、V232、V236 | 先落实离线策略、取消、原生锁与缓存兼容 |
| **M6.3 离线听书** | 默认候选 Kokoro，角色选择、全离线与显式混排 | 音色库、角色、播放、预取 | V219–V220、V234、V237 | 实际目标包至少支持 1× 实时多人朗读 |
| **M6.4 缓存和导出** | 配额、固定章节、原生分段解码及流式写盘 | 缓存和导出层 | V221、V238–V239 | 保留 V1 MP3 快速路径 |
| **M7.1 授权克隆** | 仅接入一个通过实测的引擎，固定文本录制或用户确认转写 | 音色库、特征存储、原生适配器 | V222、V240 | 无合格候选则延期 |
| **M7.2 声音设计** | 生成候选，保存样本和文本，交给克隆引擎复用 | 音色库 | V223、V240 | 独立验证，未通过不提供本机设计入口 |
| **M7.3 可选扩展** | 分别评估 GPU/NPU 与回环、局域网服务 | 加速适配器、自定义语音服务 | V230、V237、V241 | 各自核算收益、许可及运行成本 |
| **M8 稳定性回归** | V2.0 旧业务回归，V2.1 起复测 M6 已落地的调度、缓存与热管理 | 任务层、缓存、恢复 | C01–C10、PERF01–17、V227–V229 对应项 | 每个版本独立执行 |
| **M9 发布候选** | Vitest、Robolectric、浏览器、隔离模拟器、覆盖升级、真机报告 | tests、docs/v2/reports | [矩阵](v2-acceptance-matrix.md)对应版本必测项、X01–X12、C01–C10 及 APK 身份权限校验 | 未经用户批准不合并 master、不发布 |

## 3. 决策记录与剩余问题

- 2026-12-19 复核后采用上述分期。M1–M4 的历史报告保留原始结果。M4.5 必须重新验证，入口可见、占位 Provider 和单测通过均不能替代业务验收。
- 云端构建继续使用现有 `codex/**` 工作流和 `v2Preview` 隔离变体。x86_64 模拟器用于契约和故障回归，arm64-v8a 原生推理、体积及温控由对应构建与真机验收。
- 待 M5 决定实际模型版本、线程与后端、克隆引擎、可用倍速和独立内存上限。未通过的能力记录原因，允许仅发布符合门槛的部分，不把局域网结果计作端侧通过。
