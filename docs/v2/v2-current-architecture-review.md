# 轻咕听书 V1.0 现有架构深度审计报告

- **审计基线**：`v1.0.0`（Commit `b43ef71`，Build 35 验证代码 / Build 36 签名产物）
- **审计范围**：`src/`（62 个源码文件）、`android/`（Java 原生插件、Gradle、Manifest）、`tests/`（46 文件 / 592+ 单测与 Android 自动化套件）、`.github/workflows/build-android-apk.yml`

---

## 1. 现状模块规模与复杂度热点

| 模块文件 | 代码行数 | 当前职责 | V2.0 扩展瓶颈 |
|---|---:|---|---|
| `src/pages/SettingsPage.tsx` | **1,956** | 单组件堆叠 9 张卡片（克隆音色库、MiMo 预置、MiMo 配置、Custom TTS、LLM、外观与播放、存储、备份恢复、诊断日志） | 严重过载；缺乏二级路由、返回栈与滚动恢复；输入框默认可编辑易误触 |
| `src/core/aiService.ts` | **1,726** | LLM 调用、Prompt 构造、脏 JSON 提取、逐章合并、角色智能匹配、BM25 RAG 问答 | 内部解析逻辑与外部导入复用边界尚未拆出（需抽出纯校验/合并层供 M4 外部导入复用） |
| `src/state/player.ts` | **1,596** | 播放调度、合成路由、双缓存读取/回退、分段合并、429 阶梯冷却、逐句强制重合成 | 直接耦合 `mimoTtsClient`、`synthesizeCustomTts`、`ttsManager`，未通过统一 `TtsProvider` 调度 |
| `src/state/idleCache.ts` | **1,392** | 前台/Android 原生后台闲时缓存队列编排、与导出/播放交接 | 与原生 `IdleCacheWorker.java` 强绑定 MiMo 协议，无法扩展本地模型批量预合成 |
| `src/state/store.ts` | **1,308** | 全局应用状态、书库/章节/角色/音色 CRUD、恢复前钩子、进度串行写链 | 集中度较高；V2.0 需拆分独立子 store（供应商、音色库、本地模型、设置路由），避免继续膨胀 |
| `src/storage/db.ts` | **1,087** | IndexedDB (`qinggu_tts_db` v1) 6 张表 + 恢复写锁 + 增量读取 + 快速完整性检查 | `DB_VERSION = 1`；尚无结构化版本迁移管道（`v1 -> v2`）与新增表支持 |
| `src/core/mimoTts.ts` | **1,016** | MiMo 三模型协议、多 Key 轮换、串行限流与 429 冷却、文本清洗 | 职责清晰，可作为 V2.0 `MiMoTtsProvider` 的底层引擎继续复用 |
| `src/app.tsx` | **152** | 4-Tab 平铺切换（`shelf \| book \| player \| settings`）+ 通知深链 + 快捷键 | **无二级页面路由栈，无 Android 系统返回键/手势返回拦截机制** |

---

## 2. 核心子系统逐项审计

### 2.1 设置与凭据存储（`src/storage/settings.ts`）
- **现状**：全部设置（含 `mimo.apiKey`、`customTts.apiKey`、`llm.apiKey`）序列化存于 `localStorage['qinggu_tts_settings_v1']`，读取时以 `DEFAULT_SETTINGS` 为白名单执行 `mergeDeep`。
- **审计发现的缺陷与扩展障碍**：
  1. **单槽位限制**：`llm` 仅存 1 组活跃配置（切换厂商预设会覆盖 `baseUrl`/`model` 并清空 `apiKey`）；`customTts` 仅支持 1 个端点与 1 个固定 `voice` 字符串；无法同时维护多个供应商或同一供应商多套配置（如 MiMo 官方 + Token Plan + Agnes + 本地局域网）。
  2. **换源清 Key 存在缺口**：`clearKeyWhenEndpointChanged()`（`settings.ts:217-235`）目前仅检查 `llm.baseUrl` 与 `customTts.baseUrl`，**未检查 `mimo.baseUrl` 变更**！用户若把 MiMo 地址改成第三方中转，旧 MiMo Key 不会被清空。
  3. **无只读防误触层**：`SettingsPage.tsx` 所有 URL/Key 输入框直接绑定受控状态并实时或失焦落盘，滑动/误点极易修改。
  4. **WebView 明文风险**：Android 端 API Key 存于 WebView `localStorage` 明文 SQLite/LevelDB 中，尚未利用已验证高速可用的 `AndroidKeyStore`（`BackupCrypto.java` 缓存句柄后实测 `0.005 ms/次`）。
  5. **主题缺少「跟随系统」与「行间距」**：`AppSettings.theme` 当前仅支持 `'dark' | 'light'`，`tokens.css` 仅对 `--fs-*` 做了 `data-font-scale` 映射，行高 `--lh-body: 1.75` 为固定值。

### 2.2 音色与角色关联（`src/core/characterBinding.ts` & `src/types/models.ts`）
- **现状**：
  - IndexedDB `clonedVoices` 表仅保存 `mimo_clone` 的参考音频资产（`ClonedVoice`）。
  - `mimo_preset` 写死在 `MIMO_PRESET_VOICES` 常量中；`custom_tts` 共用全局 `settings.customTts.voice`。
  - **代码冗余/不一致点**：`CharacterProfile` 同时存在 `designPrompt?: string`（`models.ts:133`）与 `voiceDescription: string`（`models.ts:137`），但 `characterBinding.ts:362` 在 `mimo_design` 分支实际读取的是 `character.voiceDescription.trim() || character.name`，而非 `designPrompt`！V2.0 必须兼容此历史事实，不可贸然改变读取源导致缓存失效。
  - **删除引用缺口**：删除 `ClonedVoice` 时，`deleteClonedVoice` 直接删除记录，未统计或阻断跨书引用；虽然播放时 `resolveVoiceForLine` 会回退到 `mimo_preset`，但 `backupValidation.ts:224` 会将「`engine === 'mimo_clone'` 且 `clonedVoiceId` 不存在」判定为快照校验失败！这是 V1.0 的潜在一致性隐患，必须在 V2.0 音色库删除保护中根治。

### 2.3 TTS 调度与三引擎调用现状
- **现状割裂**：
  - `src/core/ttsManager.ts`（157 行）名义上是调度层，但实际只封装了 `system_tts`（`isAvailable` 对 MiMo 恒返回 `false`，`speak()` 对非 `system_tts` 直接抛错）。
  - 真实合成逻辑分散在 `src/state/player.ts`（L373/L381/L420/L428 直接调用 `synthesizeCustomTts` 和 `mimoTtsClient`）、`src/core/mp3Exporter.ts`、`src/state/idleCache.ts` 以及 `SettingsPage.tsx` 试听回调中。
  - **结论**：若不先在 V2.0 引入统一的 `TtsProvider` 注册与调度层（替换或升级 `ttsManager.ts`），后续接入 `local_tts` / `local_clone` / `local_design` / `lan_tts` 将导致 4 处以上的 `if/else` 散落重复，极易重现 V1.0 的竞态与缓存错配。

### 2.4 音频缓存键与双端缓存一致性（`src/core/audioCache.ts` & `nativeIdleCache.ts`）
- **缓存键公式**（V1.0 精确实现）：
  - `buildCacheKey`：`64-bit FNV-1a`（16 位十六进制），输入为 `[engine, voiceKey, style.trim(), text.trim()].join('|')`。
  - MiMo `styleKey`（`characterBinding.ts:124-154`）包含：`sceneMode | voice.defaultStyle | character.voiceDescription | character.id | line.styleTag | line.directingHint | settings.mimo.globalStyle | settings.mimo.outputFormat` + 可选 `inlineTag` + 可选 `modelVariantKey`（非默认模型或非默认端点时）+ 可选 `line-version:${line.id}:${line.audioVersion}`。
  - Custom TTS `styleKey`（`characterBinding.ts:311-322`）包含：`custom_tts | endpoint | model | voice | styleTag | inlineTag | directingHint | v=audioVersion`（`filter(Boolean)`）。
- **关键审计结论**：
  1. `voice.name`、`voice.tags`、收藏、主题、`apiKey` 均**不参与**缓存键计算，V2.0 必须继续坚持。
  2. `character.id` 当前被拼入 MiMo `styleKey`（`L137`），这是 V1.0 已沉淀历史缓存的既成事实；因此 V2.0 **严禁直接改动 V1.0 MiMo 引擎的旧键公式**，必须采取「新引擎使用规范化 V2 缓存键 + 旧引擎保留 V1 兼容键或双键回退读取」策略，确保 V1.0 升级后 100% 命中旧音频缓存。
  3. **WebView ↔ Android 原生缓存现状**：`audioCache.ts` 读顺序为 `IndexedDB → NativeAudioCacheStore`，支持单侧坏缓存自动切另一源且不跨源误删；但原生读回 WebView 时仍采用 `readCachedAudio` 返回 `base64` 经 Capacitor Bridge 传递（`nativeIdleCache.ts:349-352`）。对于小句 MP3（30–80 KB）尚可接受，但 V2.1 本地模型输出未压缩 WAV（24 kHz 16-bit 约 48 KB/s，10 秒即 480 KB，Base64 膨胀至 640 KB+）时，**必须改用原生文件 URI（`Capacitor.convertFileSrc` / 本地流式读取）避免 Bridge Base64 复制卡顿**。

### 2.5 AI 角色解析与人工校正保护（`src/core/aiService.ts` & `speakerGuard.ts`）
- **成熟资产（务必复用）**：
  - `speakerGuard.ts`：高置信度旁白保护与三层原则化伪角色过滤（Build 26–35 实测 100% 旁白准确率，0 伪角色）。
  - `ScriptLine` 人工锁标记：`manualSpeaker`、`manualDirecting`（含主动清空语气）、`audioVersion`、`skip`。
  - `CharacterProfile` 人工锁标记：`manualVoice`、`manualProfile`、`disambiguationConfirmed`、`independentFrom`；Build 35 已修复「已有角色（含旁白）声音描述不再被后续 AI 解析覆盖，空值也保留」。
  - `commitChapterAnnotationIfBookExists()`：在单一 IndexedDB 事务内校验书存在并原子写入章节、角色、`aiParsedChapters` 与 `pendingReparse`。
- **面向 M4 外部导入的适配点**：
  - 现有 `Chapter.lines[].id` 在 `txtParser.ts` 导入时即稳定生成，可直接作为外部解析协议的 `lineId`。
  - 需补充章节内容确定性摘要 `chapterDigest`（基于 `chapter.lines` 文本序列的 SHA-256），确保外部 JSON 导入前严格校验原书未被修改。

### 2.6 IndexedDB 与原生加密自动备份（`src/storage/db.ts` & `android/.../backup/`）
- **现状优势**（RC2–RC4 久经考验）：
  - `BackupCrypto.java`：Android Keystore `AES-256-GCM` + 缓存 `SecretKey` 句柄（`0.005 ms/次`）。
  - `BackupStore.java`：内容寻址不可变分片 + 密文 SHA-256 指纹缓存（抓 1-bit 篡改）+ 异步 `backupExecutor` + 双世代保留 + 独立 `pre-restore.enc` + `op-log.enc` 崩溃对账。
  - `backupValidation.ts`：严格校验 5 张受保护表关系完整性，明确禁止自动备份含 `apiKey`/`settings`。
- **V2.0 升级注意点**：
  - `BackupDbSnapshot` 当前仅覆盖 5 张表（`books`/`chapters`/`characters`/`clonedVoices`/`aiHistory`）。V2.0 引入新表（如统一音色库 `voices`、供应商非敏感元数据）时，必须升级备份清单版本字段（`schemaVersion: 2`），同时保持对 `schemaVersion: 1`（缺省）历史世代的向下兼容读取！

### 2.7 后台任务协调（RC4 已定型基础）
- 已有协调机制：
  - `exportQueue.ts` 串行化导出释放与新导出；`NativeIdleCache` 提供 `beginExport()` / `endExport()` 租约与 `pause({ forPlayback: true, drain: true })` 排空在途请求，确保服务端峰值并发严格为 `1`。
  - `AnnotationPlugin` + `AnnotationWorker` 运行于独立 WorkManager + 无头 WebView，与 `BackupStore` 共享 `restoreInProgress` / `restoreEpoch` 恢复屏障。
- **V2.0 扩展点**：需要一个轻量级前端/跨端任务协调器（`TaskCoordinator`），将实时播放、用户试听、强制重合成、整章导出、后台闲时缓存、本地模型加载/预合成、外部解析导入、AI 解析统一纳入优先级与资源租约表，特别是管理**本地推理单实例锁**与**热降级暂停/恢复**。

### 2.8 Android 打包、签名与 CI 触发（`android/app/build.gradle` & `build-android-apk.yml`）
- **当前 5 个变体**：
  - `debug` → `cn.qinggu.tts`（`qingguTest` 固定签名，`debuggable=true`）
  - `preview` → `cn.qinggu.tts.preview`（`qingguTest` 固定签名，`debuggable=true`）
  - `mockTest` → `cn.qinggu.tts.mocktest`（独立 `qingguMockTest` 签名，唯一含测试 CA & `MockTestFaultPlugin`）
  - `release` → `cn.qinggu.tts`（`qingguTest` 固定签名，`debuggable=false`）
  - `continuity` → `cn.qinggu.tts.preview`（`qingguTest` 固定签名，`debuggable=false`）
- **签名连续性风险评估（按要求专项评估）**：
  - **现状**：正式版（`release`/`continuity`）与开发测试版（`debug`/`preview`）共用同一份 `qinggu-test.keystore`（SHA-256 `fb2ae5c5…1400d7`）。
  - **必须保持的现实**：已经安装 V1.0 `cn.qinggu.tts` 和 `cn.qinggu.tts.preview` 的设备受 Android 签名锁定约束，**原地升级时严禁更换该证书**。
  - **长期风险**：若测试/调试包与正式包共享同一密钥，一旦 CI 测试配置误签带 `debuggable=true` 的包流出，具备同等签名权限；且无法为正式商店（Google Play App Signing / 国内应用商店加固）独立轮转上传密钥。
  - **V2.0 建议策略**：
    1. 保留 `qingguTest` 签名用于 `release` / `continuity` / `preview` / `debug`，保证 V1.0 → V2.0 原地升级零中断。
    2. 新增 **`v2Preview`** 变体（包名 `cn.qinggu.tts.v2preview`，`versionNameSuffix "-v2preview"`，无测试 CA / 无故障插件），与手机上现有 V1.0 `cn.qinggu.tts` 和 `cn.qinggu.tts.preview` 彻底并存；在 CI 中校验其包名、权限白名单和隔离边界。
    3. 长期若需上架应用商店，仅针对新建渠道/Play Upload Key 单独规划密钥分离，不动存量直装包证书。
- **CI 触发器缺口**：`.github/workflows/build-android-apk.yml` 第 8 行 `branches: [main, master, 'feat/**']` 尚未包含 `'codex/**'`，M1 启动前需补充 `'codex/**'`（且保持 `MAKE_RELEASE` 严格仅在 `refs/heads/master` 为 `true`）。
