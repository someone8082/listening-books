# 轻咕听书（QingGu TTS）V2.0 总体架构与详细设计方案

- **设计基线**：`v1.0.0`（`b43ef71`），分支 `codex/v2-development`
- **视觉与工程准则**：严格遵循 `AGENTS.md`（零重型 UI 框架、Claude Desktop 温润编辑风 CSS Token、纯 TS 核心层解耦、Android 权限最小化、`allowBackup=false`）

---

## 1. 总体分层架构

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ UI 层 (Preact · 零重型组件库 · Claude Desktop CSS Token)                  │
│  4 主 Tab: [书架] [本书] [播放] [设置(一级入口 + 二级独立页面栈)]          │
│  新增独立页面/弹窗: 音色管理库 | 供应商与模型 | 外部解析工具 | 本地模型管理 │
├─────────────────────────────────────────────────────────────────────────┤
│ 状态与任务编排层 (src/state/)                                             │
│  store | settingsRouter | providerStore | voiceStore | localModelStore   │
│  player | idleCache | aiAnnotation | externalImport | TaskCoordinator    │
├─────────────────────────────────────────────────────────────────────────┤
│ 纯 TypeScript 领域核心层 (src/core/)                                      │
│  TtsProviderRegistry (统一合成接口)                                       │
│   ├─ MimoTtsProvider (云端预置/克隆/捏声)                                 │
│   ├─ OpenAiCompatibleTtsProvider (自定义/局域网服务)                       │
│   ├─ SystemTtsProvider (Web/Android 系统语音)                             │
│   └─ LocalNativeTtsProvider (V2.1/V2.2 端侧离线 TTS/克隆/设计)             │
│  LlmProviderRegistry | VoiceLibraryService | ExternalAnnotationProtocol  │
│  AudioCache (双键兼容查表 + 原生文件 URI 播放) | SpeakerGuard | Mp3Exporter│
├─────────────────────────────────────────────────────────────────────────┤
│ 本地持久化与安全层 (src/storage/ + android/原生插件)                       │
│  IndexedDB (qinggu_tts_db v2)                                            │
│  LocalStorage (非敏感配置 v2) + Android Keystore SecureCredentialStore   │
│  NativeBackup (AES-256-GCM 世代备份 v2) | IdleCacheNative | LocalTtsNative│
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. M1：设置页面二级菜单、返回栈与主题管理

### 2.1 信息架构与页面跳转图

底部保留书架、本书、播放、设置。首页按[导航规范](settings-navigation.md)划分听书偏好、模型服务、数据与应用，共八项。V2.1 仅在模型服务中新增「本地语音模型」。模型安装、音色创建、角色绑定和缓存配额分属不同页面，外部解析只从本书进入。

### 2.2 路由栈、滚动记忆与 Android 系统返回键
- **轻量状态路由器 (`src/state/settingsRouter.ts`)**：不引入 `react-router`，用纯信号栈 `SettingsRoute[]` 管理，进入子页前将当前容器 `scrollTop` 写入 `Map<routeKey, number>`，返回时在 `requestAnimationFrame` 恢复滚动位置。
- **不中断后台/播放**：离开或切换设置子页时，绝不卸载 `App` 级播放器、后台 AI 解析与闲时缓存状态；进入设置页时 `FloatingPlayer` 正常存活。
- **Android 返回键/手势返回**：
  - 在 `MainActivity.java`（或新增轻量原生事件 / `@capacitor/app` 兼容监听，优先评估零新增外部 npm 依赖而在 `MainActivity.java` 使用 AndroidX `OnBackPressedCallback` 向 WebView 派发 `window.dispatchEvent(new CustomEvent('qg:android-back'))`），按优先级处理：
    1. 存在打开的模态弹窗（含未保存编辑提示框）→ 关闭弹窗或触发未保存确认；
    2. 当前处于设置二级/三级页面 → 若有未保存草稿先弹确认，否则弹出设置路由栈返回上一级；
    3. 当前在非 `shelf` 主 Tab → 返回 `shelf`；
    4. 已在 `shelf` 根页 → 交由系统执行默认退回桌面（`moveTaskToBack(true)`，不强杀后台播放/缓存）。
- **触控与视觉细节**：一级列表行高 ≥ 56px，主要操作按钮高度 44–48px（满足 `AGENTS.md` ≥ 40px 与 V2.0 建议 44–48px）；遵循 `tokens.css` 与 `safe-area-inset`。

### 2.3 主题与阅读排版扩展
- `AppSettings.appearance`：
  - `themeMode: 'system' | 'light' | 'dark'`（`system` 监听 `window.matchMedia('(prefers-color-scheme: dark)')` 变化实时更新 `<html data-theme>` 与 `<meta name="theme-color">`）。
  - `readingFont: 'sans' | 'serif'`
  - `fontScale: 'compact' | 'standard' | 'comfortable' | 'large'`
  - `lineHeightScale: 'compact' | 'standard' | 'relaxed'` → 写入 `<html data-line-height="...">`，驱动 `tokens.css` 中的 `--lh-body`（`1.55` / `1.75` / `2.0`）。
- 顶部栏快捷切换按钮在 `system` 模式下点击时显式切至对立明暗态并提示；外观页提供「恢复默认外观」一键重置。

---

## 3. M2：统一模型供应商与 API 防误触管理

### 3.1 数据模型设计（供应商与模型解耦）

```ts
export type ProviderKind =
  | 'mimo'
  | 'agnes'
  | 'deepseek'
  | 'gemini'
  | 'openai_compatible'
  | 'custom_tts'
  | 'lan_service'
  | 'local_device';

export type ModelCapability =
  | 'ai_parse'          // AI 文本解析
  | 'ai_reader'         // AI 阅读问答
  | 'tts_preset'        // 预置音色语音合成
  | 'tts_clone'         // 语音克隆
  | 'tts_design'        // 声音设计
  | 'tts_local';        // 本机离线语音合成

export interface ModelEndpointSpec {
  id: string;                      // 供应商内唯一模型 ID
  modelName: string;               // 实际请求发送的 model 字符串
  displayName: string;
  capabilities: ModelCapability[];
  deployment: 'cloud' | 'lan' | 'local';
  pricingTier?: 'verified_free' | 'paid_byok' | 'local_free' | 'unknown';
  supportsTemperature?: boolean;
  outputFormats?: Array<'mp3' | 'wav'>;
  enabled: boolean;
}

export interface ModelProviderConfig {
  id: string;                      // 稳定 UUID / 迁移固定 ID
  displayName: string;             // 用户自定义名称（不入缓存键）
  kind: ProviderKind;
  baseUrl: string;                 // 本机离线模型为空串
  authHeader: 'bearer' | 'api-key' | 'none';
  /** 仅保存凭据引用句柄，绝不直接存明文 Key（Android 映射到 Keystore vault） */
  credentialRef?: string;
  /** 脱敏展示掩码，如 "sk-ab****9f"（便于只读态展示而不需解密） */
  maskedKeyHint?: string;
  models: ModelEndpointSpec[];
  defaultModelByCapability: Partial<Record<ModelCapability, string>>;
  enabled: boolean;
  timeoutMs: number;
  maxRetries: number;
  minIntervalMs?: number;
  cloneMinIntervalMs?: number;
  rateLimitCooldownSec?: number;
  lastTestResult?: {
    kind: 'connectivity' | 'synthesis';
    ok: boolean;
    modelName: string;
    testedAt: number;
    latencyMs?: number;
    message: string;
  };
  updatedAt: number;
}

export interface ActiveModelBindings {
  aiParse?: { providerId: string; modelId: string };
  aiReader?: { providerId: string; modelId: string };
  ttsPreset?: { providerId: string; modelId: string };
  ttsClone?: { providerId: string; modelId: string };
  ttsDesign?: { providerId: string; modelId: string };
  ttsLocal?: { providerId: string; modelId: string };
}
```

### 3.2 API Key 与 URL 防误触状态机（强制要求）

```text
[只读查看态 READ_ONLY]
  · Base URL 为只读展示文本（不可点击聚焦键盘）
  · API Key 仅显示 maskedKeyHint（如 "sk-a1••••8c" 或 "未配置"）
  · 仅提供「编辑配置」「测试连接」「试听合成」三个显式按钮
      │ 点击「编辑配置」
      ▼
[草稿编辑态 EDITING (dirty = false -> true)]
  · 在独立草稿对象上修改 displayName / baseUrl / authHeader / apiKeyDraft / models
  · 实时对比 draft.baseUrl 与 saved.baseUrl 的 Origin (protocol + host + port)：
      - 若 Origin 发生变化且原配置已有 Key：
        强制清空 apiKeyDraft，并弹出醒目警告横幅：「检测到服务器地址变更，已自动清空原密钥，防止将原密钥发送至新地址，请为新地址重新填写密钥。」
  · 点击「保存」：校验 URL 合法性 → 写入 SecureCredentialStore → 更新 ProviderConfig → 回到 READ_ONLY
  · 点击「取消」：丢弃草稿 → 回到 READ_ONLY
  · 触发「返回按钮 / Android 返回手势」且 dirty === true：弹出「有未保存的配置修改，是否放弃？」确认框
```

- **额外安全守卫**：
  - 严禁 AI 解析/外部导入 JSON 接触或修改 `providers` 与 `SecureCredentialStore`（完全隔离的写权限模块）。
  - 区分 **「连接测试（Connectivity）」**（仅发轻探针或最小 token 验证，测试前弹窗/提示目标 URL、模型名与费用风险）与 **「实际合成测试（Synthesis）」**（真实合成一句短试听音频，明确标示可能计费）。
  - 诊断日志统一走 `redactSecrets()` 掩码过滤器，对 `apiKey`、`Authorization`、`api-key`、`credentialRef` 原文零输出。

---

## 4. M3：全局独立音色管理库

### 4.1 音色与角色彻底解耦的数据模型

```text
Book (书籍)
 └── CharacterProfile (角色)
      └── voiceBinding: { voiceId, manualLocked, sceneModeOverride?, rateOverride? }
           └── VoiceAsset (全局独立音色资源库，跨书共享)
                ├── source: 'cloud_preset' | 'cloud_clone' | 'cloud_design'
                │          | 'custom_tts' | 'lan_tts' | 'system_tts'
                │          | 'local_preset' | 'local_clone' | 'local_design'
                ├── providerId & modelId (绑定所属供应商与模型)
                └── 实际合成参数 (仅此子集参与缓存键，展示字段绝不参与)
```

```ts
export type VoiceCategory =
  | 'cloud_preset'
  | 'cloud_clone'
  | 'cloud_design'
  | 'local_preset'
  | 'local_clone'
  | 'local_design'
  | 'system_tts'
  | 'custom_tts'
  | 'lan_tts';

export interface VoiceAsset {
  id: string;
  /** 纯展示元数据（修改以下字段绝不使音频缓存失效） */
  name: string;
  notes: string;
  tags: string[];
  favorite: boolean;
  gender: GenderTag;
  ageGroup: AgeTag;

  /** 归属与合成定义（修改以下参数仅使受影响缓存失效） */
  category: VoiceCategory;
  providerId: string;
  modelId?: string;
  /** 预置音色 ID / 自定义语音名 / 本地说话人 SID */
  externalVoiceId?: string;
  /** 指向 clonedVoices 表的参考音频 ID（云端或本地克隆共享参考资产管理） */
  refClonedVoiceId?: string;
  /** 声音设计提示词与生成元数据 */
  designSpec?: {
    prompt: string;
    seed?: number;
    params?: {
      pitch?: number;
      brightness?: number;
      warmth?: number;
      speed?: number;
      emotion?: string;
      accent?: string;
    };
  };
  /** 克隆默认场景与默认风格提示 */
  defaultSceneMode?: CloneSceneMode;
  defaultStyle?: string;
  /** 历史参数快照（支持保留与回退上一声音版本） */
  version: number;
  history?: Array<{
    version: number;
    savedAt: number;
    externalVoiceId?: string;
    refClonedVoiceId?: string;
    designSpec?: VoiceAsset['designSpec'];
    defaultStyle?: string;
  }>;
  /** V1.0 兼容标记：维持 V1 缓存键公式不失效 */
  legacyV1?: {
    engine: TtsEngine;
    clonedVoiceId?: string;
    presetVoice?: string;
    designPromptSource?: 'voiceDescription';
  };
  createdAt: number;
  updatedAt: number;
}
```

### 4.2 关键业务规则与防错机制
1. **能力按需开放**：仅当对应引擎（如本地 TTS / 本地克隆 / 本地设计）已实际接入并就绪时，才在「＋ 创建音色」开放对应入口；未实现功能不展示操作入口。
2. **跨书引用统计与删除保护**：
   - `getVoiceUsageSummary(voiceId)` 实时聚合：`{ bookCount, characterCount, isGlobalDefault, defaultForBooks, usages: Array<{ bookId, bookTitle, characterId, characterName }> }`。
   - 删除前强制展示影响清单，提供三选一安全路径：
     - **方案 A（推荐）**：选择一个「替代音色」执行原子批量替换（单一 IDB 事务更新所有受影响 `characters` 与 `books.defaultVoiceId`，随后删除原音色）— 彻底根治 V1.0 删除音色产生孤儿引用触发 `backupValidation` 报错的隐患！
     - **方案 B**：用户明确选择后解除绑定并回退至已确认离线的系统音色，再删除。
     - **方案 C**：取消删除。
3. **跨章与人工锁不变性**：
   - 后续章节 AI 解析（无论应用内 LLM 还是外部导入）**绝不覆盖** `manualVoice === true` 的角色绑定、**绝不改写**已有角色的声音描述（空值亦保留）。
   - 更换全局默认音色仅影响后续新书或未锁定的默认旁白，**绝不改写**已有角色显式绑定。
   - 用户主动清空角色声音描述或单句语气时写入 `manualDirecting: true` / 保留空值，不被 AI 回填。
4. **统一试听机制**：
   - 内置统一短篇试听句（如「窗外的雨渐渐停了，远处的灯火映在青石板上。」）+ 允许用户输入自定义试听句并多音色对比试听。
   - 试听使用独立试听缓存键（含 `voiceId`、参数版本、试听文本），相同参数复用本地试听缓存，零重复请求。
   - 云端试听前/旁明确标注「云端合成，可能消耗额度」；本地试听保证 0 外部 HTTP 请求。

---

## 5. M4：外部网页版大模型解析与结构化结果导入

### 5.1 协议设计（`schemaVersion: "1.0"`）

#### 5.1.1 导出任务载荷（App 生成）
```json
{
  "schemaVersion": "1.0",
  "taskId": "ext-<bookIdShort>-<batchNo>-<rand6>",
  "bookId": "book-xxx",
  "bookTitle": "雾港夜话",
  "mode": "normal | detailed",
  "batchIndex": 1,
  "batchTotal": 4,
  "chapters": [
    {
      "chapterId": "book-xxx:0",
      "chapterIndex": 0,
      "chapterTitle": "第一章 雨夜归船",
      "chapterDigest": "<sha256-of-normalized-lines>",
      "lines": [
        { "id": "line-0", "text": "窗外的雨渐渐停了。" },
        { "id": "line-1", "text": "林夏低声说道：" },
        { "id": "line-2", "text": "“我们明天再出发吧。”" }
      ]
    }
  ],
  "knownCharacters": [
    {
      "id": "book-xxx:char:01",
      "name": "林夏",
      "gender": "female",
      "ageGroup": "youth",
      "aliases": ["小夏"],
      "lockedDescription": true
    }
  ]
}
```
> 兼容单章简版（顶层直接带 `chapterId`、`chapterDigest`、`lines`）与多章批处理版（顶层 `chapters[]`），导入解析器同时识别两种结构。

#### 5.1.2 外部模型返回载荷（用户粘贴或导入 `.json`）
```json
{
  "schemaVersion": "1.0",
  "taskId": "ext-...",
  "bookId": "book-xxx",
  "chapters": [
    {
      "chapterId": "book-xxx:0",
      "chapterDigest": "<必须原样回传>",
      "characters": [
        { "id": "book-xxx:char:01", "name": "林夏", "gender": "female", "ageGroup": "youth", "aliases": ["小夏"] },
        { "id": "new:chenmo", "name": "陈默", "gender": "male", "ageGroup": "middle", "aliases": ["老陈"], "voiceDescription": "中年男性，声音略微沙哑沉稳" }
      ],
      "annotations": [
        { "lineId": "line-0", "speakerId": "narrator", "emotion": "平静", "action": "", "directingHint": "" },
        { "lineId": "line-1", "speakerId": "narrator", "emotion": "平静", "action": "" },
        { "lineId": "line-2", "speakerId": "book-xxx:char:01", "emotion": "温和", "action": "低声" }
      ]
    }
  ]
}
```

### 5.2 十二道安全与一致性校验门禁（导入引擎 `src/core/externalAnnotation.ts`）

导入前全部在纯内存中完成预检，**任一硬错误绝不写入 IndexedDB**：
1. **体积与结构防 DoS 限制**：单文件 ≤ 10 MB，JSON 嵌套深度 ≤ 12，单批最大行数 ≤ 20,000；拒绝 `__proto__` / `constructor` / `prototype` 污染键。
2. **协议与安全字段禁令**：检测并拒绝任何含 `apiKey` / `baseUrl` / `provider` / `settings` / `<script>` 等越界字段的载荷，确保外部 JSON **绝不可能修改软件配置或执行代码**。
3. **容错提取**：允许模型偶尔包裹 ` ```json ... ``` ` 代码块，先剥离围栏再严格 `JSON.parse`；语法错误给出精确行/列与错误片段，支持「导出错误行」。
4. **跨书校验**：`bookId` 必须与当前目标书籍一致，否则直接拒绝并明确报错「该结果属于另一本书」。
5. **跨章与原文篡改校验**：逐章核对 `chapterId` 存在于本书且 `chapterDigest` 与当前章节原文 SHA-256 严格一致；**始终以本地原文为准**，忽略/拒绝载荷中任何篡改原文的 `text` 字段。
6. **行号完整性校验**：检查是否缺行、重复 `lineId`、未知 `lineId`；若存在缺失行，明确列出缺失明细，允许用户选择「中止并导出缺失部分重新生成」或「仅局部应用已覆盖行（章节标记 `partial`）」。
7. **角色引用合法性校验**：每条 `annotation.speakerId` 必须为 `'narrator'`、`'unknown'`、本书既有角色 ID 或本载荷 `characters[]` 中声明的新角色 ID；孤儿 ID 直接拦截。
8. **复用 V1.0 `speakerGuard` 确定性护栏**：对外部模型结果同样跑一次本地高置信度旁白保护与三层伪角色过滤（拦截「远处喊声」「众人」等伪角色，保护已知角色与有效代号），并在预览中透明列出纠偏条数。
9. **人工锁最高优先级保护**：
   - `line.manualSpeaker === true`：默认跳过说话人覆盖；
   - `line.manualDirecting === true`：默认跳过情绪/动作/指导语覆盖（含人工主动清空）；
   - 已有角色（含旁白）的 `voiceDescription`、`manualVoice`、`manualProfile` 100% 保留，仅允许补充新别名，不修改旧声音描述。
10. **变更差异预览（Diff Preview）**：确认写入前清晰展示：受影响章节数、拟更新句数、新增角色数、待合并别名数、受人工锁跳过句数、`speakerGuard` 纠偏句数、预计失效的音频缓存句数（仅真实变更句）。
11. **单事务原子写入 + 一键撤销**：写入前将原章节与角色切片存入 `externalTasks` 撤销槽，再在单一 IndexedDB 事务内原子提交；重复导入同一结果严格幂等（不产生重复角色、不重复 bump `audioVersion`）。
12. **长篇小说分批规划器**：支持按单章、多章（如 3–5 章/批）、按字数上限（如 6,000 / 12,000 字）或按预计 Token 数（如 4K / 8K / 16K tokens）自动拆批；每批独立 `taskId`，自动把已导入批次产出的新角色表滚入下一批 `knownCharacters`；支持批量多文件导入、乱序导入、中断续传与「仅导出缺失章节」。

**M4.5 前置修复**。外部角色 ID 仅在本书任务内做映射，新角色使用应用生成的唯一内部 ID。任务身份须绑定书籍和批次，拒绝跨书覆盖。预览后编辑文本、切换文件或书籍时立即作废旧预览。事务内重新核对目标与版本，单独存储被修改记录的前值和新增 ID。撤销只访问该任务写集，出现后续人工编辑、其他批次引用或版本冲突时停止并提示。禁止扫描全库删除快照外角色。成功后刷新章节、角色与播放状态。详见 V231。

### 5.3 原创样本包交付物（M4 随代码同步入库）
落地于 `docs/v2/external-annotation/`（100% 原创无版权风险）：
- `示例小说.txt`（4 章，约 4,200 字，含男/女/老人/儿童角色、角色别名、长旁白、引号外引导句、无明确说话人、群体喊声、同句动作+对白、跨章角色延续、情绪变化但声线一致场景）
- `示例小说-待解析.json`
- `普通解析提示词.md` & `精标解析提示词.md`
- `普通解析标准结果.json` & `精标解析标准结果.json`
- `错误结果示例.json`（覆盖错书、错摘要、缺行、重复行、伪角色、非法字段）
- `annotation-schema.json`（JSON Schema Draft 2020-12）
- `使用说明.md`

---

## 6. M6–M7：统一语音合成接口与本地模型运行架构

下列接口为目标契约。当前占位实现与 WebView 字节路径的改造属于 M4.5 和 M6.2，不能据此认定已支持原生 URI。

### 6.1 统一 `TtsProvider` 接口（V2.0 建立接口，V2.1/V2.2 接入本地实现）

```ts
export interface TtsCapabilities {
  preset: boolean;
  clone: boolean;
  design: boolean;
  localOffline: boolean;
  streaming: boolean;
  supportsSpeedParam: boolean;
  supportsStylePrompt: boolean;
  supportsNativeBackgroundCache: boolean;
  requiresNetwork: boolean;
}

export interface SynthesisRequest {
  taskId: string;
  chapterId: string;
  segmentIndex: number;
  restoreEpoch: number;
  generation: number;
  bookId: string;
  cacheKey: string;
  legacyCacheKey?: string;
  text: string;
  cleanedText: string;
  voice: VoiceAsset;
  provider: ModelProviderConfig;
  model: ModelEndpointSpec;
  styleTag?: string;
  inlineTag?: string;
  directingHint?: string;
  sceneMode?: CloneSceneMode;
  roleStyle?: string;
  outputFormat: 'mp3' | 'wav';
  rate?: number;
  forceRefresh?: boolean;
}

export type SynthesisResult = {
  mimeType: AudioMimeType;
  sizeBytes: number;
  durationSec?: number;
  rtf?: number;
  fromCache?: boolean;
} & (
  | { bytes: Uint8Array; nativeFileUri?: never }
  | { nativeFileUri: string; bytes?: never }
);

export interface TtsProvider {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly name: string;

  getCapabilities(): Promise<TtsCapabilities>;
  listVoices(provider: ModelProviderConfig): Promise<VoiceAsset[]>;
  synthesize(request: SynthesisRequest, signal: AbortSignal): Promise<SynthesisResult>;
  cancel(taskId?: string): Promise<void>;
  dispose(): Promise<void>;
}
```

### 6.2 Android 本地模型原生运行架构（V2.1 / V2.2）

```text
WebView (JS 主线程 — 严禁做神经网络推理)
   │ Capacitor Plugin: LocalTtsNative (异步 Promise，绝不阻塞主线程)
   ▼
Android 原生层 (cn.qinggu.tts.localtts)
 ├── ModelRegistryStore     管理 files/local_models/<modelId>/<version>/ (manifest.json + 权重文件)
 │   ├── 按需下载 / 本地 SAF 导入（严禁打入 APK）
 │   ├── SHA-256 逐文件完整性校验 + 运行时版本/ABI 兼容检查
 │   ├── 删除前引用检查 + 原子清理（不留残片）
 │   └── 严禁导入任意 .so / .dex / 可执行脚本
 ├── SingleInstanceModelHost (默认单实例，受内存与温控监管)
 │   ├── 独立有界单线程 Handler/Executor (禁止无上限并发)
 │   ├── 按需 mmap 加载 + 可配置空闲超时自动释放 (默认 120s 无合成自动卸载)
 │   ├── 监听 ComponentCallbacks2.onTrimMemory()：内存告急立即卸载空闲模型
 │   ├── 监听 PowerManager.getCurrentThermalStatus() (API 29+)：MODERATE 降线程，SEVERE 暂停预合成并提示
 │   └── NativeAudioCacheStore 直写本地 WAV/MP3 文件，仅向 WebView 返回轻量 file URI & 统计元数据！
 └── 引擎适配器
     ├── SherpaOnnxEngineAdapter (V2.1 首选 Kokoro INT8；V2.2 候选 ZipVoice)
     └── M7 适配器（克隆三选一，VoiceDesign 仅用于创建样本）
```

- **音频跨桥零 Base64 复制**：原生推理完成后直接原子落盘至 `files/audio_cache/<cacheKey>.wav`（或 `.mp3`），返回 `{ nativeFileUri, sizeBytes, durationSec, rtf }`，WebView 播放器直接用 `Capacitor.convertFileSrc(nativeFileUri)` 给 `HTMLAudioElement` 播放，彻底避免 500 KB–2 MB WAV 的 Base64 编解码与内存尖峰。
### 6.3 调用链与调度（M4.5、M6.2）

1. **统一入口**。角色绑定先解析实际声源、引擎和能力，再做模式校验、缓存查询、资源调度。播放、试听、预取、后台与导出调用同一路由。M4.5 先以现有引擎和测试适配器验证，M6 补全本地引擎类型、注册、角色选择、原生队列和备份校验。保留 V1 绑定和缓存，不能只注册占位符。局域网复用兼容协议，传输范围单独标注。
2. **可取消任务**。提交时分配 taskId，记录 bookId、chapterId、段序、restoreEpoch、播放代次、模型版本和配置快照。重试、重启和原生回调均核对身份。切书、取消、恢复时清空失效任务，迟到结果不可修改新书或新进度。相同缓存键合并在途任务，取消单个消费者不误停其他消费者。
3. **调度**。沿用 §7 优先级，M6.2 即实现。云端保留串行与退避，本地单线程有界队列，大模型至多驻留一个。轻量模型默认也单实例，只有实测符合总预算才可常驻。按播放倍速将未来 60–120 秒实际听书时间换算成原文片段，作为可调起点。当前句和缓冲即将耗尽的段优先，剩余任务按模型批处理，在段边界让出。结果按段序交付，禁止逐句反复换模或按生成完成顺序播出。
4. **输出契约**。原生文件与字节两条路径互斥。系统直接朗读若不能输出文件，必须声明不支持缓存/导出，导出前列出受影响片段。原生 URI 播放验证拖动、范围读取、重启、过期及清理时的文件租约。长段不支持流式首声时以整段可播放时刻计时。

### 6.4 离线与传输边界

| 来源 | 数据流向 | 严格离线 |
|---|---|---|
| 应用内模型 | 原生进程、应用私有文件 | 允许 |
| 系统语音 | 系统或第三方语音引擎 | 仅允许确认离线且通过断网验证的音色，状态未知即阻止 |
| 本机回环 | 手机其他进程，可能再转发 | 禁止 |
| 局域网 | 手机以外的指定设备 | 禁止 |
| 云端 | 外部 API | 禁止 |

模式切换须先阻止新请求、终止或排空在途网络任务并取消后台重试，再显示严格离线已生效。原生 Worker 冷启动也须读取持久策略。此模式阻止所有网络下载、云端预取、LLM 和网络试听，允许从本机 SAF 离线导入。缺权重、损坏、超温、取消时只报错、暂停或提示重装。用户主动退出后方可选择混排，展示目标服务、正文、参考音频及计费边界。不得自动切换到回环、局域网或云端。验证 Android 目标 SDK 的传输限制，禁止为局域网全局放开明文流量。

### 6.5 声音资产（M7）

- **克隆**。仅接受本人或明确授权素材。保留原始文件，派生规范化音频，按引擎检查时长、采样率、声道、静音和削波。固定文本录制后确认实际朗读内容，导入时手填或可选离线识别后人工确认。ZipVoice 必须有匹配转写，Qwen3 Base 的带文本与仅向量路径分开验证，禁止静默改用无文本模式。第一版无需强制安装 ASR。
- **设计**。描述、结构化参数及可选 seed 用于生成 2–3 个候选。选定后固化样本、逐字文本、授权来源、摘要、模型版本与参数，再卸载设计模型。日常朗读交给通过 M7.1 的克隆引擎。若无法复现目标声线，保留样本供试听，不能宣称跨章一致。不得用变调冒充设计。
- **生命周期**。特征按参考音频和文本摘要、预处理版本、模型与提取器版本隔离。跨模型只迁移兼容的参考音频和文本，重新建立特征。删除前核对书籍、默认值、角色、历史版本及共享引用。最后引用解除后清除特征与临时样本，源素材按用户选择处理。详情见[迁移规则](v2-data-migration.md)。

### 6.6 磁盘缓存与混合导出（M6.4）

24 kHz、单声道、16 位 PCM 每秒 48000 字节，每小时约 172.8 MB，100 小时约 17.28 GB。设置提供 1、3、5 GB 或自定义缓存上限。按最近使用时间优先回收已听、未固定片段。保护当前播放、在途任务、导出所占文件和用户固定章节。模型、授权素材及声纹特征独立计量。固定内容已超额或磁盘不足时暂停新增缓存，展示清理建议。中断后回收无租约临时文件。

保留兼容 MP3 的帧拼接。Android 本地及混合长音频走原生分段读取、解码、单声道重采样和顺序写入，复用有界缓冲，收尾回填 WAV 头并原子发布。取消、空间不足或进程中断不得留下可见半成品。预检文件大小和 RIFF 上限，超限分卷或明确提示。禁止整章 Base64 或累积整章 Float32。以 30 分钟 24 kHz 为例，旧混合路径两份 Float32 加 PCM16 数组理论共 432 MB，不含模型、输入及 WebView，属于估算，不能作为实测峰值。

---

## 7. M6.2 实施、M8 回归：统一后台任务协调器与性能预算

### 7.1 `TaskCoordinator` 优先级与抢占矩阵

| 优先级 | 任务类型 | 资源锁 | 抢占与恢复规则 |
|---:|---|---|---|
| **P0 (最高)** | 恢复备份 / 数据迁移 | 全局写锁 (`dbWritesBlocked`) | 立即暂停全部其他任务，排空在途写入 |
| **P1** | 实时播放当前句 / 用户试听 / 手动强制重合成 | 云端串行槽 OR 本地单实例推理锁 | 抢占闲时缓存与预加载；等在途原生 HTTP 或单句推理收尾后接管；播放/试听结束后不擅自解除「用户手动暂停」 |
| **P2** | 整章音频导出 | 云端串行槽 / 本地推理锁 + `beginExport` 租约 | 延续 RC4 机制：临时接管原书闲时队列，生成文件后、打开系统分享前即交还并自动恢复原队列 |
| **P3** | 后台闲时缓存 / 本地模型离线预合成 | 云端串行槽 / 本地推理锁 | 可被 P1/P2 临时让出并在释放后自动续跑；**用户主动停止（`manualStopped=true`）绝不自动恢复** |
| **P4** | AI 角色解析 / 外部解析导入 | 独立 LLM 网络槽 / 短 IDB 事务 | 与 TTS 合成相互独立，但共享书级隔离与 `restoreEpoch` 防护；严禁跨书污染 |

### 7.2 性能与体积预算

| 维度 | V2.0 预算目标 | V2.1/V2.2（含本地模型）预算目标 |
|---|---|---|
| 主 APK 体积（无模型权重） | ≤ 6.0 MB（V1.0 Build 36 约 4.9–5.0 MB） | `arm64-v8a` 加入 `sherpa-onnx` 后控制在 **≤ 20 MB**（权重全外置按需下载） |
| 主线程事件循环最大延迟 | 日常交互 & 后台解析并发期 P99 < 100 ms，**0 次 > 1,000 ms 冻结** | 本地推理运行在原生后台线程，主界面滑动 `dumpsys gfxinfo` 掉帧率无明显劣化 |
| 内存占用 | 3 书 / 200 章日常使用无持续泄漏 | 基础推理 PSS 增量 < 350 MB，卸载后回落至基线 +30 MB 内。克隆、设计、导出及组合场景单列总 PSS 和增量，M5 实测后锁定各档上限再准入，禁止 OOM 或系统杀进程 |
| 本地离线 TTS 实时率 | — | 按[实测规程 §6](v2-local-model-research.md)逐倍速判定，实时档持续 RTF ≤ 0.8 / b，暖态首声 P95 < 2 秒，30 分钟无合成断流 |
| Android 权限 | **0 新增权限**（维持现有 6 显式 + 4 依赖合并白名单） | **0 新增权限**（模型存 `context.filesDir` 私有目录，导入走系统 SAF `ACTION_OPEN_DOCUMENT`，无需存储权限） |
