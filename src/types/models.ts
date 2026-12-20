/**
 * 领域模型定义 —— 严格对齐设计规格书 §4.1
 */

export type GenderTag = 'male' | 'female' | 'child' | 'neutral';
export type AgeTag = 'child' | 'teen' | 'youth' | 'middle' | 'elder';
export type TtsEngine = 'mimo_clone' | 'mimo_design' | 'mimo_preset' | 'custom_tts' | 'system_tts';
export type AudioMimeType = 'audio/wav' | 'audio/mpeg';
/** 全局字号档位 */
export type FontScale = 'compact' | 'standard' | 'comfortable' | 'large';
/** 主题模式（V2.0）：跟随系统 / 浅色 / 深色 */
export type ThemeMode = 'system' | 'light' | 'dark';
/** 阅读行间距档位：紧凑 1.55 / 标准 1.75 / 宽松 2.0 */
export type LineHeightScale = 'compact' | 'standard' | 'relaxed';

/** V2.0 外观设置（themeMode / 字体 / 字号 / 行间距） */
export interface AppearanceSettings {
  themeMode: ThemeMode;
  readingFont: 'sans' | 'serif';
  fontScale: FontScale;
  lineHeightScale: LineHeightScale;
}

/**
 * 克隆音色的默认演出场景。
 * pure = 不向 MiMo 发送 user 指令，完全依赖参考音频，用于测音色相似度基准。
 */
export type CloneSceneMode = 'pure' | 'narration' | 'dialogue' | 'tension' | 'custom';

/** 固定内置说话人 ID */
export const NARRATOR_ID = 'narrator';
export const UNKNOWN_SPEAKER_ID = 'unknown';

export interface ClonedVoice {
  id: string;
  name: string;
  gender: GenderTag;
  ageGroup: AgeTag;
  /** 如 ['温柔', '旁白', '磁性'] */
  tags: string[];
  /** 默认演出场景（新建默认 pure 纯原声）；custom 时配合 defaultStyle */
  styleMode?: CloneSceneMode;
  /** 自定义场景文案；也用于追加导演提示 */
  defaultStyle: string;
  mimeType: AudioMimeType;
  /** 不含 `data:...` 前缀的纯 Base64 */
  base64Data: string;
  durationSec: number;
  sizeBytes: number;
  /**
   * 参考音频内容摘要（16 位十六进制）。
   * 旧数据可能没有：缺省时回退到 id+字节数+base64 头部的弱指纹，
   * 一旦重新上传参考音频就会写入，从而让缓存键真正失效。
   */
  audioDigest?: string;
  createdAt: number;
}

/** 单本书「全书解析 / 重跑全书」断点（与章节标注在同一 IndexedDB 事务内原子更新，按 bookId 独立隔离） */
export interface BookPendingReparse {
  /** 本轮类型：'parse' 增量解析未完成章；'reparse' 全量重跑全书（旧数据缺省按 'reparse' 处理） */
  kind?: 'parse' | 'reparse';
  remainingChapterIds: string[];
  totalChapters: number;
  completedChapters: number;
  detailedDirecting: boolean;
  updatedAt: number;
}

export interface Book {
  id: string;
  title: string;
  importedAt: number;
  chapterCount: number;
  totalChars: number;
  /** 全书句数（阶段 2A 起写入；旧数据可能缺失） */
  totalLines?: number;
  lastChapterIndex: number;
  lastLineIndex: number;
  /** 多人配音 / 单音色通读 */
  castMode: 'multi' | 'single';
  /** 书籍级默认克隆音色（覆盖全局默认） */
  defaultClonedVoiceId?: string;
  defaultVoiceId?: string;
  /** 已完成 AI 解析的章节数 */
  aiParsedChapters: number;
  /** 未完成的「全书解析 / 重跑全书」断点（进行中/暂停/中断时写入，完成或放弃后清除） */
  pendingReparse?: BookPendingReparse;
}

export interface ScriptLine {
  id: string;
  index: number;
  text: string;
  isDialogue: boolean;
  /** 'narrator' | 'unknown' | character.id */
  speakerId: string;
  /** 如 '(低沉)' 或 '[轻笑]' */
  styleTag?: string;
  /** 句内音频标签（如 '[轻叹]'、'[叹气]'），按 MiMo 规范并入 assistant 朗读正文 */
  inlineTag?: string;
  /** 可选单句配音指导语（拼入 MiMo user role） */
  directingHint?: string;
  /** 跳过标记：音效 / 纯标点 / 配音指导为「跳过」的行不送 TTS，仅淡色展示 */
  skip?: boolean;
  /** 用户手动改派过说话人：重跑 AI 解析时保留人工指定，不覆写 */
  manualSpeaker?: boolean;
  /** 用户手动确认过该句语气（包括主动清空标签）：重跑 AI 解析时保留人工选择 */
  manualDirecting?: boolean;
  /** 强制重合成后持久化的独立音频版本；进入缓存键且将该句从同声合并段拆出。 */
  audioVersion?: number;
}

export interface Chapter {
  /** `${bookId}:${index}` */
  id: string;
  bookId: string;
  index: number;
  title: string;
  charCount: number;
  lines: ScriptLine[];
  /** 仅当整章解析完整（无剩余漏标对白）时为 true */
  aiAnnotated?: boolean;
  /** 区分完整解析与部分解析（模型漏标对白时记 partial，避免虚标完成） */
  aiAnnotationStatus?: 'complete' | 'partial';
  /** 部分解析时剩余漏标的对白句数 */
  aiOmittedDialogues?: number;
  /** 精标模式下剩余漏标的总句数（含旁白行） */
  aiOmittedDetailed?: number;
}

export interface CharacterProfile {
  id: string;
  bookId: string;
  name: string;
  aliases: string[];
  isNarrator: boolean;
  /** 映射多角色莫兰迪色板 0..5 */
  colorIndex: number;
  gender?: GenderTag;
  ageGroup?: AgeTag;
  engine: TtsEngine;
  voiceId?: string;
  clonedVoiceId?: string;
  presetVoice?: string;
  /** mimo_design 专用：1-4 句白描声音本身 */
  designPrompt?: string;
  /** 角色级场景覆盖：同一克隆音色可在不同角色处演不同风格 */
  sceneMode?: CloneSceneMode;
  /** 声音设定（年龄/音色/语气/方言） */
  voiceDescription: string;
  sentenceCount: number;
  isAmbiguous?: boolean;
  /** 用户手动指定过音色或引擎：一键智能匹配默认保留 */
  manualVoice?: boolean;
  /** 用户手动编辑过性别或年龄段：后续 AI 解析不覆写 */
  manualProfile?: boolean;
  /** 用户已在消歧界面明确确认「保持独立」，重启及重跑后不再重复报低频碎片 */
  disambiguationConfirmed?: boolean;
  /** 用户明确确认与之保持独立的角色 ID 或规范名称（如同姓不同人），防止重跑自动合并或重复误报 */
  independentFrom?: string[];
}

export interface AudioCacheEntry {
  /** hash(engine|voice|style|text) */
  key: string;
  bookId: string;
  mimeType: string;
  blob: Blob;
  sizeBytes: number;
  createdAt: number;
}

export interface PlaybackSettings {
  /** 0.50 - 3.00, 默认 1.0 */
  rate: number;
  /** 1 - 60, 默认 5 */
  seekStepSec: number;
  /** 0 - 3, 默认 2 */
  prefetchCount: number;
  keepAwake: boolean;
  floatingPill: boolean;
  /** 默认 false（优先多人有声书） */
  forceSingleVoice: boolean;
  /** 可选：每章开播前由旁白朗读章节标题（不改动原书行号与 AI 断点） */
  readChapterTitle?: boolean;
}

export interface MimoSettings {
  apiKey: string;
  baseUrl: string;
  authHeader: 'api-key' | 'bearer';
  cloneModel: string;
  designModel: string;
  presetModel: string;
  defaultPresetVoice: string;
  globalStyle: string;
  outputFormat: 'mp3' | 'wav';
  minIntervalMs: number;
  /** 克隆模型专用最小请求间隔（ms），比全局更宽以避开 clone 限流 */
  cloneMinIntervalMs: number;
  rateLimitCooldownSec: number;
}

export interface CustomTtsSettings {
  enabled: boolean;
  apiKey: string;
  baseUrl: string;
  model: string;
  voice: string;
}

/** LLM 供应商标识：决定设置页预设与默认端点（实际请求只看 baseUrl/model） */
export type LlmProvider =
  | 'deepseek'
  | 'openai'
  | 'gemini'
  | 'qwen'
  | 'volcengine'
  | 'glm'
  | 'kimi'
  | 'mimo'
  | 'custom';

export interface LlmSettings {
  provider: LlmProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
}

export interface AppSettings {
  theme: 'dark' | 'light';
  readingFont: 'sans' | 'serif';
  fontScale: FontScale;
  /** V2.0 统一外观设置（与上面的旧字段保持同步，旧字段保留向后兼容） */
  appearance: AppearanceSettings;
  globalDefaultClonedVoiceId?: string;
  /** 全局默认 MiMo 预置音色 Voice ID（与克隆音色互斥，供新书旁白与单音色通读使用） */
  globalDefaultPresetVoice?: string;
  playback: PlaybackSettings;
  mimo: MimoSettings;
  customTts: CustomTtsSettings;
  llm: LlmSettings;
}

// ---------------------------------------------------------------------------
// V2.0 M2：统一模型供应商与模型配置（供应商与模型解耦）
// ---------------------------------------------------------------------------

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
  | 'ai_parse'
  | 'ai_reader'
  | 'tts_preset'
  | 'tts_clone'
  | 'tts_design'
  | 'tts_local';

export type ModelDeployment = 'cloud' | 'lan' | 'local';
export type PricingTier = 'verified_free' | 'paid_byok' | 'local_free' | 'unknown';

export interface ModelEndpointSpec {
  id: string;
  modelName: string;
  displayName: string;
  capabilities: ModelCapability[];
  deployment: ModelDeployment;
  pricingTier?: PricingTier;
  supportsTemperature?: boolean;
  outputFormats?: Array<'mp3' | 'wav'>;
  enabled: boolean;
}

export interface ModelProviderConfig {
  id: string;
  displayName: string;
  kind: ProviderKind;
  baseUrl: string;
  authHeader: 'bearer' | 'api-key' | 'none';
  /** 仅保存凭据引用句柄，绝不直接存明文 Key（Android 映射到 Keystore vault） */
  credentialRef?: string;
  /** 脱敏展示掩码（只读态展示用，无需解密） */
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

export interface ActiveModelBinding {
  providerId: string;
  modelId: string;
}

export interface ActiveModelBindings {
  aiParse?: ActiveModelBinding;
  aiReader?: ActiveModelBinding;
  ttsPreset?: ActiveModelBinding;
  ttsClone?: ActiveModelBinding;
  ttsDesign?: ActiveModelBinding;
  ttsLocal?: ActiveModelBinding;
}

/** V2.0 新表 localModels 的记录（M5–M7 本地模型阶段前仅空表结构） */
export interface LocalModelRecord {
  id: string;
  name: string;
  capability: ModelCapability;
  version?: string;
  sha256?: string;
  filePath?: string;
  sizeBytes?: number;
  status: 'not_downloaded' | 'downloading' | 'ready' | 'broken';
  lastVerifiedAt?: number;
}

/** V2.0 新表 externalTasks 的记录（外部解析任务批次 + 最近导入撤销快照） */
export interface ExternalTaskRecord {
  id: string;
  bookId: string;
  mode: 'normal' | 'detailed';
  batchIndex: number;
  batchTotal: number;
  chapterIds: string[];
  status: 'generated' | 'imported' | 'undone' | 'error';
  createdAt: number;
  updatedAt: number;
  /** 导入前章节/角色切片，支持「一键撤销」 */
  importedDigest?: string;
  undoSnapshot?: {
    chapters: Chapter[];
    /** 本任务修改过的既有角色原值，用于精确恢复 */
    characters: CharacterProfile[];
    /** 本任务新增的角色内部 ID，只允许在同一本书内按引用安全删除 */
    newCharacterIds?: string[];
    /** 导入后章节摘要，用于撤销前的并发/人工编辑冲突检查 */
    chapterAfterDigests?: Record<string, string>;
    takenAt: number;
  };
}

export interface MigrationMetaRecord {
  key: string;
  schemaVersion?: number;
  lastMigrationAt?: number;
  v1BackupGeneration?: number;
  status: 'idle' | 'migrating' | 'done' | 'failed';
  error?: string;
  detail?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// V2.0 M3：全局独立音色管理库（VoiceAsset 与角色彻底解耦）
// ---------------------------------------------------------------------------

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

  /** 归属与合成定义 */
  category: VoiceCategory;
  providerId: string;
  modelId?: string;
  externalVoiceId?: string;
  refClonedVoiceId?: string;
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
  defaultSceneMode?: CloneSceneMode;
  defaultStyle?: string;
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
