# 轻咕听书 V2.0 数据迁移、升级兼容与安全保护方案

- **基线版本**：V1.0（`qinggu_tts_db` v1、`qinggu_tts_settings_v1`、Native Backup Manifest v1）
- **目标版本**：V2.0（`qinggu_tts_db` v2、`qinggu_tts_settings_v2` + Android Keystore `SecureCredentialStore`、Native Backup Manifest v2）
- **核心红线**：零数据丢失、零旧缓存大面积失效、零角色随机重配音、迁移可回滚、绝不清空真实手机数据。

---

## 1. V1.0 存量资产清点与保护矩阵

| V1.0 资产 | V1.0 存储位置 | V2.0 去向 | 兼容性约束 |
|---|---|---|---|
| `books`（含 `pendingReparse`、进度、`castMode`、`defaultClonedVoiceId`） | IDB `books` | IDB `books`（兼容新增可选字段 `defaultVoiceId`） | 保留旧 `defaultClonedVoiceId` 映射至新 `defaultVoiceId` |
| `chapters`（含每句 `speakerId`、`styleTag`、`inlineTag`、`directingHint`、`manualSpeaker`、`manualDirecting`、`audioVersion`、`skip`） | IDB `chapters` | IDB `chapters`（零破坏，仅按需新增可选 `externalImportMeta`） | 原文与所有行 ID、人工锁 100% 原样保留 |
| `characters`（含 `aliases`、`engine`、`clonedVoiceId`、`presetVoice`、`voiceDescription`、`manualVoice`、`manualProfile`、`independentFrom`） | IDB `characters` | IDB `characters`（新增可选 `voiceId`、`voiceOverride`） | 保留全部旧字段作为只读回退；首次迁移为已有角色生成确定性 `voiceId`，**绝不重新随机配音** |
| `clonedVoices`（参考音频 `base64Data`、`audioDigest`） | IDB `clonedVoices` | IDB `clonedVoices`（保留二进制兼容层）+ IDB `voices`（统一音色元数据） | **不删除 `clonedVoices` 旧表**；统一音色库以 `refClonedVoiceId` 引用，防止降级/备份回放失败 |
| `audioCache` & 原生 `audio_cache/` | IDB `audioCache` + `files/audio_cache/` | 原样保留 | **V1.0 缓存键算法保持 100% 兼容（见 §4）** |
| `aiHistory` | IDB `aiHistory` | 原样保留 | 零改动 |
| 后台闲时缓存队列及断点 | `files/idle_cache/` + `localStorage` | 原样保留并扩展协议标识 | 已有 MiMo 队列断点直接续跑，不清空 |
| 原生加密自动备份 | `files/backup/manifests/gen-*.enc` | 兼容 v1 & v2 世代清单 | 迁移前自动触发一次 v1 基线快照；v2 可恢复 v1 历史世代 |
| `AppSettings` & API Keys | `localStorage['qinggu_tts_settings_v1']` | `localStorage['qinggu_tts_settings_v2']`（非敏感结构化配置）+ Android Keystore `SecureCredentialStore`（加密 API Keys） | 首次启动无损拆分迁移；旧 Key 迁移成功后才脱敏清理 `v1` 明文 Key，且保留只读迁移收据 |

---

## 2. 数据库版本管理（IndexedDB `v1 → v2`）

### 2.1 新增 Object Stores（增量式，零删除旧表）
在 `src/storage/db.ts` 将 `DB_VERSION` 从 `1` 升级为 `2`，`onupgradeneeded(event)` 严格按 `event.oldVersion < 2` 执行幂等建表：

1. **`voices`**（keyPath: `id`；索引：`by_category`、`by_providerId`、`by_favorite`）：
   - 统一音色库元数据（含云端预置、云端克隆、云端捏声、自定义服务、系统音色、以及未来本地预置/克隆/设计）。
   - 克隆音色的参考音频大二进制继续复用 `clonedVoices`（或新增 `voiceAssets` 存储大文件引用），避免列表页全量反序列化数 MB Base64 造成卡顿！
2. **`providers`**（keyPath: `id`；索引：`by_kind`、`by_enabled`）：
   - 模型供应商与模型配置表（**严禁在此表存明文 API Key**，仅存 `credentialRef: string`）。
3. **`localModels`** 保存可重建的安装索引，详见本文件末尾的安装记录约定。
4. **`externalTasks`**（keyPath: `id`；索引：`by_bookId`）：
   - 外部大模型解析任务批次状态、已完成章节映射与最近导入的**一键撤销快照**（单书保留最近 3 次导入前章节快照，体积受控）。
5. **`migrationMeta`**（keyPath: `key`）：
   - 记录数据库及业务迁移状态（`schemaVersion`、`lastMigrationAt`、`v1BackupGeneration`、`status: 'idle' | 'migrating' | 'done' | 'failed'`）。

### 2.2 `onupgradeneeded` 严格原则
- `onupgradeneeded` 内部**仅执行 DDL（创建新 store 与索引）**，绝不执行异步网络/加密/耗时数据重写，防止事务自动提交超时或中途崩溃损坏旧库。
- 业务数据映射（如把旧 `clonedVoices`、`MIMO_PRESET_VOICES`、`character.voiceDescription` 投影进 `voices`）在数据库打开后的独立可重入迁移器 `runV2DataMigration()` 中执行。

---

## 3. 迁移前可恢复性检查与异常恢复机制

严格遵循「**先核验、先快照、再迁移、可重入、可回滚**」五步协议：

```text
启动 V2.0
  │
  ├─ Step 1: 完整性与可恢复性预检
  │    · 执行 inspectDatabaseIntegrityFast()（异常则升全量检查）
  │    · Android 端检查 NativeBackup.getStatus()：确认 Keystore 健康 & 磁盘剩余空间 >= 10 MB
  │    · 若检测到异常空库 / 读取损坏，**中止迁移**，立即弹出 V1.0 RecoveryPromptModal 先恢复旧库！
  │
  ├─ Step 2: 迁移前冻结与基线快照（Pre-Migration Checkpoint）
  │    · Android 端调用 NativeBackup 强制写入一次带标记 reason='pre_v2_migration' 的不可变世代快照
  │    · Web 端在 localStorage 写入 `qinggu_tts_settings_v1_backup` 只读副本（不含明文日志输出）
  │
  ├─ Step 3: 幂等业务迁移（runV2DataMigration）
  │    · 3a. Settings & 供应商迁移（V1 mimo / customTts / llm -> V2 providers + bindings）
  │    · 3b. 凭据安全迁移（Android: 写入 Keystore 加密文件 -> 校验回读解密一致 -> 清除 v2 配置中的明文 Key）
  │    · 3c. 统一音色库投影（clonedVoices + 内置预设 + 现有角色正在使用的 designPrompt/custom voice -> voices 表，ID 确定性生成）
  │    · 3d. 角色绑定回填（为已有角色补充 voiceId 指针，**保持旧 engine/clonedVoiceId/presetVoice/voiceDescription 完整不动**）
  │
  ├─ Step 4: 迁移后对账校验（Post-Migration Verification）
  │    · 校验 books/chapters/characters/clonedVoices 条数与迁移前 100% 相等
  │    · 抽样/全量对每本书的每个角色运行 resolveVoiceForLine(v2) 与 resolveVoiceForLine(v1Legacy)，
  │      断言计算出的 cacheKey 100% 逐字节相等！
  │
  └─ Step 5: 提交标记与失败回滚
       · 全部通过：写入 migrationMeta.status = 'done'，触发一次 V2 世代加密备份
       · 任意步骤异常：写入 migrationMeta.status = 'failed' + 错误诊断（脱敏），
         保留 V1.0 原始表与 settings_v1 完好，自动回退安全只读提示并提供「重试迁移 / 从迁移前备份恢复」按钮。
```

### 3.1 V1.0 设置 → V2.0 供应商映射规则（零丢失）

| V1.0 配置项 | 迁移后的 V2.0 Provider ID | 说明 |
|---|---|---|
| `settings.mimo` | `provider-mimo-default`（类型 `mimo`） | 保留 `baseUrl`、`authHeader`、`cloneModel`、`designModel`、`presetModel`、`outputFormat`、限流参数；若 `apiKey` 非空，迁移至 `credentialRef = 'cred:provider-mimo-default'` |
| `settings.customTts`（仅 `baseUrl` 或 `apiKey` 非空时启用） | `provider-custom-tts-default`（类型 `openai_tts`） | 保留 `enabled`、`baseUrl`、`model`、`voice`，`apiKey` 迁入 `credentialRef = 'cred:provider-custom-tts-default'` |
| `settings.llm` | `provider-llm-<v1.provider>`（类型映射至对应供应商） | 保留 `baseUrl`、`model`、`apiKey`；同时自动将 `defaultBindings.aiParse` 与 `defaultBindings.aiReader` 指向此配置 |
| `settings.theme` | `settings.appearance.themeMode` | `'dark' -> 'dark'`、`'light' -> 'light'`（保留用户选择，不强改 `'system'`）；新增 `lineHeightScale: 'standard'` |

### 3.2 统一音色 ID 的确定性映射（零随机重配音）
为保证多次重入幂等且不破坏已有角色：
- **MiMo 预置音色**：固定 ID `voice:mimo:preset:<voiceId>`（如 `voice:mimo:preset:冰糖`、`voice:mimo:preset:mimo_default`）。
- **已有克隆音色**：固定 ID `voice:mimo:clone:<clonedVoice.id>`（`refClonedVoiceId = clonedVoice.id`）。
- **已有角色的 `mimo_design`**：按规范化文案计算确定性哈希 `voice:mimo:design:<fnv1a(designText)>`，自动归集去重进统一音色库，并记录 `legacyPromptSource: 'voiceDescription'`。
- **已有 `custom_tts` 音色**：固定 ID `voice:custom:<providerId>:<voiceName>`。
- **系统离线音色**：固定 ID `voice:system:default`。

---

## 4. 历史音频缓存 100% 兼容策略

这是 V2.0 最关键的技术防线之一：

1. **V1.0 引擎沿用旧缓存键算法（零变更）**：
   - 对于迁移自 V1.0 的 `mimo_clone`、`mimo_design`、`mimo_preset`、`custom_tts` 音色，当仍绑定在原 V1.0 默认供应商（`provider-mimo-default` / `provider-custom-tts-default`）且未启用 V2 新增的原生参数时，`buildCacheKey` **继续产生与 V1.0 逐比特完全一致的 16 位十六进制 FNV-1a 键**。
   - 这意味着升级后打开 V1.0 已缓存的 130+ / 205+ 条本地音频与原生 `audio_cache/` 文件，**命中率保持 100%，零重复合成请求**。
2. **双键兼容查表（Dual-Key Fallback）**：
   - 对于未来可能切换到规范化 V2 键（去除 `character.id` 耦合以支持跨角色/跨书同文同声复用）的云端音色，可采取：
     - 写入使用规范化 V2 键（或对旧书维持 V1 键）；
     - 读取时 `lookup(v2Key) ?? lookup(v1LegacyKey)`；命中 `v1LegacyKey` 直接播放/导出，零重复合成。
3. **新增引擎（本地 TTS / 克隆 / 设计 / 局域网）使用严格隔离的 V2 缓存键**：
   - 键前缀明确区分引擎与模型：`v2|<engineId>|<modelId>|<modelVersion>|<voiceIdOrAssetDigest>|<synthParamsHash>|<styleAndEmotion>|<cleanedText>`（现有原生文件名只接受 16 位小写十六进制，V2 统一采用 64-bit FNV-1a 文件名并核对完整内容摘要），与旧引擎隔离。
4. **纯展示字段严格隔离在缓存键之外**：
   - 修改 `voice.name`（展示名）、`voice.notes`（备注）、`voice.tags`（标签）、`voice.favorite`（收藏）、`provider.displayName`（供应商昵称）、`appearance`（主题/字体/行距）、`updatedAt`、`apiKey` 本身，**均不得改变任何音频缓存键**。

---

## 5. Android 凭据保护与加密备份协同设计

### 5.1 Android Keystore `SecureCredentialStore`（新增轻量原生插件）
- **复用成熟加密底座**：复用 `BackupCrypto.java` 的 Android Keystore AES-256-GCM 机制，使用独立密钥别名 `qinggu_credentials_aes256_v1`（与自动备份密钥 `qinggu_auto_backup_aes256_v1` 物理隔离）。
- **落盘位置**：应用私有目录 `files/credentials/vault.enc`（受 `allowBackup=false` 与 `dataExtractionRules` 保护，不入自动备份分片，不落 `localStorage`）。
- **容错边界**：
  - 首次从 V1.0 升级时，读取 `localStorage` 中旧明文 Key → 加密写入 `vault.enc` → 回读解密比对一致 → 将 `localStorage` 中明文替换为 `credentialRef`。
  - 若设备 Keystore 不可用或异常：绝不静默清空用户已有 Key，记录脱敏告警，保持可用回退并提示用户检查设备安全存储。
  - 跨 WebView 访问：后台 `AnnotationWorker` 与原生 `IdleCacheWorker` 均通过统一原生接口按 `credentialRef` 在原生层解析凭据，避免明文 Key 在 JS/日志/Intent 中反复传递。
- **Web 浏览器端**：无硬件 Keystore，仍存本地浏览器存储并受默认只读、脱敏展示、换源清 Key 和日志全自动掩码保护。

### 5.2 自动备份与手动导出备份升级
- **原生自动备份（`NativeBackup`）**：
  - 升级支持 `manifestVersion: 2`，新增加密分片：`voices/library-<digest>.enc`、`providers/meta-<digest>.enc`（**严格校验不含任何 `apiKey` / 明文凭据，延续 `validateBackupDbSnapshot` 硬门禁**）。
  - 恢复 v1 历史世代时自动走兼容导入，随后再按需补全 v2 索引；恢复 v2 世代时在单事务中原子还原全部受保护表。
- **用户手动导出备份（`src/core/backup.ts`）**：
  - 升级 `formatVersion: 2`，默认不含 API Key；若用户显式勾选「含密钥导出（换机用）」，继续强制 PBKDF2 + AES-GCM 用户口令加密，导出所有 `providers` 及其对应 `SecureCredentialStore` 解密后的凭据；导入时若检测到 `v1` 手动备份文件，自动经同一迁移管道无损导入。

---

## 6. Android 包名共存与原地覆盖升级路线

| 阶段 | 使用包名 | Gradle 变体 | 签名证书 | 用途与安全边界 |
|---|---|---|---|---|
| **M1–M8 开发与早期真机验证** | `cn.qinggu.tts.v2preview` | `v2Preview`（新增） | `qingguTest`（或独立开发签名，见下方说明） | **与小米 14 现有 `cn.qinggu.tts` 与 `cn.qinggu.tts.preview` 完全共存、数据物理隔离** |
| **M1–M9 自动化 Mock 回归** | `cn.qinggu.tts.mocktest` | `mockTest`（既有） | `qingguMockTest` | 仅用于隔离模拟器，唯一包含测试 CA 与故障注入插件 |
| **M9 原地升级专项验收（模拟器）** | `cn.qinggu.tts` & `cn.qinggu.tts.preview` | `release` / `continuity` / `preview` | 沿用 V1.0 固定签名 `fb2ae5c5…1400d7` | 先装 V1.0 Build 36 导入复杂书库（含多书/多角色/人工锁/缓存/双代备份），再 `adb install -r` 原地覆盖 V2.0 验证 V201–V203 |
| **V2.0 正式发布（待用户批准）** | `cn.qinggu.tts`（standard） + `cn.qinggu.tts.preview`（preview-upgrade） | `release` + `continuity` | 严格保持 V1.0 固定签名连续性 | 同时兼容 V1.0 标准版与预览版用户无损原地升级 |

> **待确认项（签名风险与 `v2Preview` 策略）**：`v2Preview` 建议先复用 `qingguTest` 固定签名（免新增 GitHub Secret），因包名后缀为 `.v2preview`，Android 系统在进程 UID、私有目录、Keystore 命名空间和安装槽位上与 `.preview` / 主包完全隔离，绝不会覆盖手机现有 V1.0 应用。

## 附录 A · `localModels` 与原生安装记录（M6 目标）

现有 V2.0 表只作预留，主键为 `id`。原生注册表保存安装事实，IndexedDB 仅保存可重建的展示索引。扩展字段及索引时须显式升级数据库版本并测试旧库和中断重试。多版本、量化变体及不同运行库不得以相同模型名相互覆盖。

| 记录 | 必需信息 |
|---|---|
| 模型身份 | 稳定模型 ID、版本、量化、来源 revision、引擎和最低运行库版本、ABI、最低 SDK、能力数组、许可及再分发结论 |
| 组件清单 | 相对路径、角色、逐文件 SHA-256、字节、共享依赖 ID 与兼容版本。Tokenizer、词典、声码器按实际内容与兼容性去重 |
| 安装状态 | 未安装、下载中、暂停、暂存解包、校验、就绪、损坏、删除中。记录进度、错误、最近校验、活动及回滚版本 |
| 运行状态 | 未加载、加载中、运行中、释放中。进程重启后一律重新探测，禁止从备份恢复为已加载 |
| 性能记录 | 设备、系统、运行库、模型摘要、后端、线程、音质、冷暖首声、持续 RTF、峰值 PSS、热状态、可用档位与测试日期 |

下载和 SAF 导入共用同一安装流程。校验受信目录中的版本与摘要，拒绝未知可执行文件和越界路径。预检新增下载、解压、保留旧版及临时空间。写入私有暂存目录，逐文件验证并试加载成功后，原子切换活动版本，失败保留旧版。恢复时核对原生文件、清理未提交的暂存并重建索引；不以 IDB 的 ready 字段单独判定可用。

卸载前核对在途租约、书籍和音色绑定。先提示受影响对象，保留缺失绑定及重装入口。仅在最后一个安装版本释放后回收共享依赖。备份保存可迁移模型标识、版本和角色引用，不打包权重、临时文件、绝对路径或设备性能档案。授权音频和确认文本只按用户选择进入受保护的本机备份或口令加密迁移包，特征按兼容版本重建。换机无模型时不得自动联网或改配音。

### 本地缓存兼容

WebView 和 Android 使用同一规范化输入与确定性夹具。V2 键包含模型及组件版本、量化、影响输出的前处理、音色内容版本、参考音频与文本摘要、SID、合成参数和实际文本。仅播放器变速不改变键。存储完整输入的 SHA-256 摘要用于碰撞核对，不在文件名和日志保留原文，不匹配按未命中处理。新引擎不得查找旧云端缓存作为替代。保留 V1 原键读写及已有音频，未经双端版本迁移不得采用 24 位文件名。
