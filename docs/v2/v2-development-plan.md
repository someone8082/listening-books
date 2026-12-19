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

```text
V2.0（主线优先收口版 · 零大权重、零原生推理风险）
├── M1: 设置页二级菜单重构 + 跟随系统主题 + 行间距 + Android 返回手势
├── M2: 统一模型供应商管理 + API Key/URL 防误触 + Android Keystore 凭据库 + 局域网服务支持 + 用量统计 UI
├── M3: 独立音色管理库 + 音色/角色解耦 + 引用审计与安全删除/批量替换 + 试听缓存
├── M4: 外部网页版大模型解析任务生成（长篇分批）+ 严格校验导入 + 差异预览 + 一键撤销 + 原创样本包
└── M6-前置: 统一 TtsProvider 接口抽象 + V1.0 无损迁移 + V2 缓存键兼容 + cn.qinggu.tts.v2preview 共存包

V2.1（端侧离线听书版 · 依赖 M5 小米 14 PoC-1 通过）
├── M5: 小米 14 硬件核验与端侧模型 PoC 基准报告
├── M6: sherpa-onnx 原生插件 (arm64-v8a) + Kokoro INT8 / MeloTTS 按需下载与导入管理
└── 本地与云端混合配音 / 混合导出 / 断网播放 / 温控与内存释放

V2.2（端侧个性化声纹版 · 依赖 M5 小米 14 PoC-2/3/4 结论）
├── M7: 本地声音克隆 (ZipVoice / Qwen3-TTS 0.6B) + 声音设计 (端侧离线预合成或局域网服务)
└── M8/M9: 长时压测、热管理与全量候选验收
```

---

## 2. M0–M9 详细里程碑分解

| 阶段 | 核心交付物 | 主要修改范围（拟定） | 准出检查门禁 | 依赖与风险 |
|---|---|---|---|---|
| **M0（本阶段·已完成调研与方案）** | 创建 `codex/v2-development`；输出 `docs/v2/` 全套 7 份设计文档 | 仅 `docs/v2/*.md`（**不改动业务代码**） | 文档完整、事实与基线核验准确、待确认决策清单清晰 | 无 |
| **M1：设置页二级菜单 & 主题** | 设置一级首页 + 7 组二级独立页；`settingsRouter` 滚动记忆；Android 系统返回键/手势；跟随系统主题 + 行间距 + 恢复默认 | `src/app.tsx`、`src/pages/SettingsPage.tsx`（拆分为 `src/pages/settings/*`）、`src/styles/tokens.css`、`MainActivity.java`、`android/app/build.gradle`（新增 `v2Preview`）、`.github/workflows/build-android-apk.yml`（补充 `codex/**`） | `tsc` + Vitest + Chrome 390px 深/浅/跟随系统 + 返回键不中断播放 | 需先确认 CI 触发器与 `v2Preview` 变体方案 |
| **M2：模型供应商 & 防误触** | 统一 `ModelProviderConfig`；多供应商/多模型 CRUD；只读+显式编辑状态机；换源防 Key 泄漏（含修补 MiMo 缺口）；Android `SecureCredentialStore`；独立连接测试/合成测试；用量统计页；`lan_service` 局域网服务配置 | `src/types/models.ts`、`src/storage/settings.ts`、`src/storage/db.ts`（`v1→v2` DDL）、`src/core/providerRegistry.ts`、`src/core/secureCredentials.ts`、`android/.../SecureCredentialPlugin.java`、`src/pages/settings/ModelsPage.tsx` | 迁移单测 + 防误触/跨源清 Key 单测 + Robolectric Keystore 测试 + 脱敏日志核验 | 必须验证 V1.0 已有 MiMo/Custom/LLM 配置 100% 无损迁移 |
| **M3：全局音色管理库** | 独立音色库页（分类筛选/搜索/收藏/备注/标签/试听/设为默认）；`VoiceAsset` 解耦与 `TtsProvider` 统一抽象；引用计数与安全删除/批量替换；V1.0 缓存键 100% 兼容校验 | `src/core/voiceLibrary.ts`、`src/core/ttsProvider.ts`、`src/core/characterBinding.ts`、`src/state/player.ts`、`src/pages/settings/VoiceLibraryPage.tsx`、`src/components/CharacterSheet.tsx` | 音色重命名缓存零失效单测 + 删除引用保护单测 + V1.0 缓存键等价性断言 + X01–X12 回归 | 严格保证已有角色不重随机配音、`backupValidation` 零孤儿报错 |
| **M4：外部网页版大模型解析** | 生成单章/多章/按字数/按 Token 分批任务；普通/精标提示词模板；复制/下载/粘贴/导入 JSON；12 道校验门禁；差异预览；人工锁保护；一键撤销；原创样本包 `docs/v2/external-annotation/` | `src/core/externalAnnotation.ts`、`src/components/ExternalAnnotationModal.tsx`、`src/pages/BookDetailPage.tsx`、`src/pages/settings/ParsingPage.tsx`、`docs/v2/external-annotation/*` | 错书/错章/缺行/重复行/恶意字段拒绝单测 + 幂等/撤销单测 + 百万字分批任务单测 + 浏览器全流程实测 | 严禁触发应用内云端 LLM 请求、严禁修改原文 |
| **M5：小米 14 本地模型技术验证（可与 M1–M4 并行）** | 小米 14 真机硬件信息采集；PoC-1 (`sherpa-onnx` + Kokoro INT8)、PoC-2 (`ZipVoice`)、PoC-3 (`Qwen3-TTS 0.6B`)、PoC-4 (`Qwen3-TTS 1.7B VoiceDesign`) 实测数据与决策报告 | 独立实验验证脚本/测试包（**绝不污染 V1.0 或主线业务**） | 输出真机实测 RTF、TTFA、RAM、温升、gfxinfo 帧率与断网抓包报告 | 需连接小米 14 真机；若未连机先推进 M1–M4，不阻塞 V2.0 |
| **M6：本地 TTS 正式接入（V2.1）** | `LocalTtsNative` Capacitor 插件（`sherpa-onnx` `arm64-v8a`）；本地模型管理页（下载/导入/SHA-256 校验/加载/卸载/测速/删除）；原生文件 URI 零 Base64 播放；本地+云端混排与混合导出 | `android/.../localtts/*`、`src/core/localTtsProvider.ts`、`src/pages/settings/LocalModelsPage.tsx`、`src/core/audioCache.ts`、`src/core/mp3Exporter.ts` | 断网零请求验证 + 混合播放/导出 WAV 一致性 + 内存释放与热降级测试 | 仅在 M5 PoC-1 达标后启动；模型权重严禁打入 APK |
| **M7：本地声音克隆与声音设计（V2.2）** | 本地参考音频质检与特征提取；本地克隆音色冷启动恢复；声音设计多候选对比与固定参数/种子复用（或诚实降级至局域网/云端） | `src/components/VoiceCloneSheet.tsx`、`src/components/VoiceDesignSheet.tsx`、`android/.../localtts/*` | 克隆本地零上传审计 + 冷启动恢复 + 跨章一致性 | 依赖 M5 PoC-2/3/4 实机结论 |
| **M8：性能、缓存与稳定性整改** | 统一 `TaskCoordinator`；V1.0 历史十大故障点全面专项回归（5s 卡顿、跨书混乱、缓存失效、导出与闲时缓存冲突、重启恢复） | `src/core/taskCoordinator.ts`、`src/state/idleCache.ts`、`src/core/backupValidation.ts` | C01–C10 + PERF01–17 + 长时稳定性压测 | 避免引入过度抽象 |
| **M9：全量测试与发布候选** | 全量 Vitest + Robolectric + Chrome + 隔离模拟器 + V1.0 复杂书库原地升级 + 小米 14 `v2preview` 真机验收 + 阶段交付报告 | `tests/`、`docs/v2/acceptance-reports/` | V201–V230 + X01–X12 + C01–C10 + 19+ 项 APK 身份权限校验全过 | 未经用户批准不合并 `master`、不发正式 Release |

---

## 3. 开工前需向用户确认的决策清单（集中汇报）

在正式启动 M1 编码前，以下 4 项建议由您拍板确认：

1. **GitHub Actions 触发分支（CI 配置）**：
   - `.github/workflows/build-android-apk.yml` 当前仅对 `main`、`master`、`feat/**` 触发 `push` 构建。是否允许在 `codex/v2-development` 分支上给工作流补充 `'codex/**'`（保持 `MAKE_RELEASE` 仍严格限定在 `master`），以便每次提交自动云端出 `v2Preview` 与 `mockTest` 包？
2. **V2.0 独立并存测试包策略（`cn.qinggu.tts.v2preview`）**：
   - 建议在 `android/app/build.gradle` 新增 `v2Preview` 变体（包名 `cn.qinggu.tts.v2preview`，无测试 CA / 无故障插件），沿用现有 `qingguTest` 固定签名（免新建 GitHub Secret；因包名不同，与手机上的 `cn.qinggu.tts` 和 `cn.qinggu.tts.preview` 彻底并存不覆盖）。是否同意此方案？
3. **V2.0 首批交付范围与推进顺序**：
   - 建议按 **M1（设置二级菜单/主题）→ M2（供应商/防误触/Keystore）→ M3（独立音色库）→ M4（外部网页版大模型解析导入）→ M8/M9（V2.0 回归验收）** 率先收口 **V2.0**；
   - 同时在您方便通过 USB 连接小米 14 时随时并行切入 **M5（本地模型真机 PoC）**，再据此推进 **V2.1（本地离线 TTS）** 与 **V2.2（本地克隆/声音设计）**。是否认可此顺序？
4. **M1–M4 推进节奏**：
   - 确认以上方案后，M1–M4 属于需求明确、无不可逆数据风险、无付费风险的功能开发，是否授权我按里程碑连续推进并在每个里程碑结束后提交阶段汇报？
