# 项目工程开发与协作约束（QingGu TTS / 轻咕听书）

本文件定义了本仓库（`e:\AI_Pro\one\tts`）在设计、开发、测试、构建与交付全过程中的强制工程约束。所有开发与 AI 协作均须严格遵守本约束与设计规格书 [2026-12-11-qinggu-tts-design.md](docs/superpowers/specs/2026-12-11-qinggu-tts-design.md)。

---

## 1. 工作目录与文件归档规范

1. **严格限定工作目录**：过程中产生的所有文件均须整理并保存于本工作目录（`e:\AI_Pro\one\tts`）下，并按照以下职能目录做好划分与归档：
   - `src/`：前端业务源码（按 `types/`、`storage/`、`core/`、`state/`、`components/`、`pages/`、`styles/` 职责分包）。
   - `tests/`：自动化单元测试与集成测试脚本及确定性 Fixture。
   - `public/`：PWA 清单（`manifest.webmanifest`）、应用图标等静态公开资源。
   - `android/`：Capacitor 生成的原生 Android 工程目录。
   - `docs/`：设计规格书（`docs/superpowers/specs/`）、实施方案与说明文档。
   - `.github/workflows/`：CI/CD 自动化构建（含 Android `.apk` 云端构建）配置。
   - `tmp/`：临时脚本、工具缓存、中间数据、调试生成物（列入 `.gitignore`，禁止提交）。
   - `logs/`：运行日志、实验记录、构建/测试输出与渲染预览截图（列入 `.gitignore`，禁止提交）。
2. **禁止外溢**：临时脚本、缓存、中间数据、运行日志、实验记录和渲染预览也须放在项目内的相应子目录（按需使用 `tmp/`、`logs/`），**不得散落至桌面、外部资料目录或其他工作区**。
3. **路径重定向与例外说明**：可配置的临时目录、缓存目录和输出路径（如 Vite/Vitest 缓存、临时导出物等）应指向项目内；对于工具自动写入且无法重定向的系统文件（如全局 npm/Gradle 缓存或系统级配置）须如实说明情况，不得将项目成果留在工作目录外。

---

## 2. 运行环境与工具链核验约束

1. **先核验再使用**：使用 Python、Conda、Node.js、JDK、Android SDK、Gradle、求解器、文档编译器或其他软件前，须先核验实际可执行文件路径、版本及所需依赖。
2. **不臆断缺失与不擅自更改环境**：
   - 命令不在 `PATH` 中不代表未安装；本地环境缺失、不符合要求，或存在多个版本而无法确定适用环境时，必须先向用户说明检测结果并询问安装位置、环境名称或应使用的版本，再开展依赖该环境的工作。
   - 例如用户提供的 `E:/yingyong/an/_conda.exe` 仅作为可核查的 Conda 入口示例，不是已经验证可用的 Python 解释器。
   - **未经用户确认，不得自行安装、升级、卸载软件、修改全局环境变量，或静默切换到其他 Python 版本、Conda 环境或应用内置运行时来绕过问题。**
3. **记录并沿用已确认环境**：确认后记录实际路径、版本和环境名称，后续沿用已确认配置；不依赖待确认环境的工作可先行推进。

### 本项目当前已核验的环境基线（2026-12-11）
- **Node.js / npm**：`v22.22.2` / `10.9.7`（用于 Vite + Preact + Vitest + Capacitor 前端研发与同步）。
- **Java**：`25.0.2`（`JAVA_HOME=E:\jdevelop\java`，注意 Android Gradle 8.x 通常要求 JDK 17/21）。
- **Android SDK**：当前本机未检测到 `ANDROID_HOME`。**已确认方案（A）**：本机不安装 Android SDK、不改动本地 JDK，通过 Capacitor 维护 `android/` 工程并由 GitHub Actions（Ubuntu + JDK 21 + 预装 Android SDK）自动编译产出 `.apk`。
  - 云端路径已验证可用：`build-android-apk` 在 `feat/aooguu-clone` 上成功出包（4.2 MB），产物下载到 `tmp/apk/app-debug.apk`（gitignored）。
  - `setup-android` 必须用 **v4**：v3 会执行 `sdkmanager tools`，该包已被 Google 下架，会直接导致作业失败。
  - 本地仍不能 `gradlew assembleDebug`；任何「本地打包通过」的说法都不成立。
- **Capacitor**：`8.7.1`（core / cli / android / filesystem / share）。**Capacitor 9 要求 Node ≥ 24，与本机 Node 22 基线不兼容，故锁定 8.x**；升级 Capacitor 前必须同步升级并核验 Node 运行时。
- **Android 工程**：`android/` 由 Capacitor 生成并纳入版本库；`app/src/main/assets/public`、`capacitor.config.json`、`build/`、`*.apk` 由 `android/.gitignore` 排除，禁止提交。

---

## 3. 路径管理与配置集中化约束

1. **项目相对路径优先**：代码、测试与构建脚本一律使用项目相对路径或统一配置项，禁止硬编码本机绝对路径（如 `E:\...`、`C:\Users\...`）。
2. **外部源路径与端点集中管理**：外部 API 地址（如小米 MiMo、DeepSeek、Gemini、自定义 TTS/LLM 端点）与可配路径必须集中在配置模块（`src/storage/settings.ts`、`vite.config.ts`、`capacitor.config.ts`）管理，不在各页面或脚本中重复散落。

---

## 4. 可复现性、最小闭环与结果真实性约束

1. **完整可复现信息**：清晰记录并锁定依赖版本（提交 `package-lock.json`）、给出准确的运行/测试/构建命令、标明输入来源，并在涉及随机性的测试或演示中显式指定固定随机种子（seed）或确定性 Fixture。
2. **先最小闭环，再叠加复杂度**：按阶段推进实现——先跑通「TXT 解析 → 本地存储 → 播放控制」最小闭环，再逐步叠加多人克隆音色、MP3 导出、AI 角色解析/阅读与 Android 打包配置。
3. **结果真实性**：主要结果、测试报告与性能/体积指标均由脚本和实际构建生成，**严禁手工篡改 Excel/CSV/JSON 数值或伪造测试输出以制造理想效果**。须如实记录运行配置、耗时、求解/执行状态，以及适用的误差、限流或兼容性边界。

---

## 5. 交付前检查与如实汇报约束

1. **交付前必跑检查**：每次阶段交付前必须实际执行必要检查，包括但不限于：
   - 类型检查：`npx tsc --noEmit`
   - 自动化测试：`npm test`
   - 生产构建：`npm run build`
   - 跨端同步（涉及 Android 改动时）：`npx cap sync android`
   - 关键页面与交互的浏览器实测（深/浅双主题、移动端视口、核心播放与配置流程）
2. **零虚报原则**：未执行的实验、失败的命令、受限于外部 Key/真机环境而未能实测的环节、以及尚未验证的结论，必须如实注明，严禁未经运行即宣称通过。

---

## 6. 软件工程与轻量化开发专项约束

### 6.1 轻量化与依赖纪律
- **控制体积**：本产品定位轻量化工具，禁止引入重型 UI 组件库（如 MUI、Ant Design 等）、重型浏览器 Wasm 编解码器（如 ffmpeg.wasm）或冗余状态管理框架。新增任何生产运行时依赖前须评估必要性与打包体积。
- **权限最小化**：Android 工程严格按需声明权限，不申请定位、通讯录、悬浮窗或恶意保活等无关权限，最终合并后的 `AndroidManifest.xml` 由 CI 白名单校验：
  - 应用显式声明（6 项）：
    - `INTERNET`：访问 MiMo / LLM 等外部 API。
    - `RECORD_AUDIO`：应用内麦克风录制克隆参考音频（运行时权限，仅录音时申请）。
    - `MODIFY_AUDIO_SETTINGS`：Capacitor 的 `WebChromeClient` 处理 `getUserMedia` 时**同时请求**该权限，任一被拒就整次拒绝网页录音；属安装期普通权限、不弹窗。
    - `FOREGROUND_SERVICE` / `FOREGROUND_SERVICE_DATA_SYNC`：第二批用户主动启动的闲时音频缓存 `dataSync` 前台服务。
    - `POST_NOTIFICATIONS`：Android 13+ 首次开启后台闲时缓存时按需申请；用户拒绝后服务仍可启动，应用内始终保留停止入口。
  - 依赖自动合并（4 项，业务代码不自行持有 `WakeLock`）：
    - `WAKE_LOCK` / `ACCESS_NETWORK_STATE` / `RECEIVE_BOOT_COMPLETED`：由 `androidx.work:work-runtime` 合并，用于托管唤醒、网络约束与非手动停止待办的断点恢复（用户手动停止会 `cancelUniqueWork` 并持久化 `manualStopped=true`，重启后仍保持停止）。
    - `${applicationId}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`：由 `androidx.core` 合并的内部签名级保护权限。
- **禁止云端备份**：`allowBackup=false` + `fullBackupContent=false`，并由 `dataExtractionRules` 显式排除 `root` 与 `external` 两个域，避免 API Key / 书稿 / 克隆音频进入系统云备份或设备迁移。

### 6.2 架构分层与代码质量
- **核心与视图解耦**：`src/core/`（文本解析、音频预处理、MiMo 协议、串行队列、播放状态机、MP3 帧拼接、AI 检索）与 `src/storage/` 保持纯 TypeScript 实现，不直接依赖 Preact 组件；所有外部 I/O（HTTP、Audio、WakeLock、Filesystem）通过清晰接口注入或适配，确保核心逻辑均可由 Vitest 独立单测。
- **严格类型安全**：开启 TypeScript `strict: true`；禁止使用无理由的 `any`、`@ts-ignore` 或空 `catch {}` 静默吞错。
- **单文件边界清晰**：单个模块只承担一项清晰职责，避免出现难以维护的千行巨型文件。

### 6.3 视觉与主题一致性
- 严格遵循 `src/styles/tokens.css` 定义的 **Claude Desktop 温润编辑风**深/浅色设计 Token 与多角色莫兰迪色板。
- 组件样式一律引用 CSS 变量，禁止在组件内硬编码孤立色值导致深/浅色模式对比度失效；移动端交互区域须适配安全区（`safe-area-inset`）与触控热区（主要按钮高度 $\ge 40\text{px}$）。

### 6.4 接口健壮性、并发限流与隐私安全
- **统一请求层**：所有外部 API 请求统一经由 `src/core/httpClient.ts` 发出（Android 端走 `CapacitorHttp` 避免 CORS，Web 开发端走内置本地代理），禁止在业务层散落裸 `fetch`。
- **免费额度保护**：小米 MiMo TTS 默认严格串行（并发度 `1`）+ IndexedDB 句级音频缓存 + `429/5xx` 指数退避重试，支持 `AbortController` 随时中断切换章节或取消导出。
- **密钥与用户数据安全**：
  - 严禁将任何真实 API Key（MiMo / DeepSeek / Gemini）、个人音频样本、私有 `.txt` 书稿、签名证书（`*.keystore` / `*.jks`）或 `.env` 文件提交到 Git。
  - `.gitignore` 必须覆盖 `node_modules/`、`dist/`、`tmp/`、`logs/`、`.env*`、`*.apk`、`*.keystore`、`*.jks`。
  - 所有 API Key 与小说内容仅存于本地设备，导出诊断日志时自动对 `Authorization` / `api-key` 字段做脱敏掩码处理。

### 6.5 Git 分支与提交规范
- 所有开发工作在独立功能分支（V2 使用 `codex/v2-development`）上进行，不直接污染 `master`。
- 提交信息遵循 Conventional Commits（`feat:`、`fix:`、`docs:`、`test:`、`refactor:`、`chore:`），单次提交保持范围清晰、可回滚。

## 7. V2 本地语音模型专项约束（2026-12-19 修订）

适用于后续方案、开发、测试及发布。沿用 V1 规格的兼容性与隐私要求。V2 增量以[分阶段计划](docs/v2/v2-development-plan.md)、[设计 §6–7](docs/v2/v2-design.md)、[实测规程](docs/v2/v2-local-model-research.md)及[验收矩阵](docs/v2/v2-acceptance-matrix.md)为准。阶段报告只记录当时的状态。

1. **先验证再集成**。M5 可在隔离包中与 M4.5 并行。M4.5 跨书保护与统一调用路径、M5 基础模型真机门槛均通过后，才可将本地推理接入 M6 主线。M7 首次只接入一种通过对比的克隆引擎，声音设计单独验收。实验不得覆盖真实书库或正式安装包。
2. **按倍速验收**。原速合成、播放器变速时，实时档须满足端到端持续 RTF ≤ 0.8 / 播放倍速及长测零合成断流。分别报告冷启动、预热、短句、长段、多人切换和热稳态。缓冲与整章预合成单独标注。第三方同机数据、理论估算、模拟器均不得代替本项目真机证据。
3. **严格离线**。区分应用内、系统语音、本机回环、局域网及云端。严格离线只允许应用内推理和已验证离线的系统音色，阻断网络任务及自动回退。使用外部服务必须由用户主动退出严格离线并确认目标与发送内容。书稿、样本、转写、特征和凭据不得进入日志、仓库或系统备份。
4. **模型与数据分离**。权重不进 APK 或 Git。逐项复核代码、权重、语音包和词典许可。固定版本与可信清单，逐文件校验，分阶段安装、原子切换、支持回滚。不得通过模型包加载可执行代码。原生注册表为安装事实来源，防止共享依赖被误删。授权克隆按引擎要求保存参考音频与确认文本，设计音色须固化选中样本，禁止仅凭随机种子宣称声线稳定。
5. **统一调度与缓存**。播放、试听、预取、后台和导出共用引擎解析、离线策略和缓存规则。M6 落地有界调度、大模型单实例、按模型预合成、按原文播放。Android 本地音频走原生文件 URI 与分段流式导出。缓存设配额，保护正在使用和用户固定的内容。保留 V1 缓存兼容与手动停止语义。
6. **入口唯一**。遵守[设置导航规范](docs/v2/settings-navigation.md)。V2.1 验收后只在模型服务增加「本地语音模型」。音色创建归音色库，角色绑定归本书，缓存配额归存储与备份。未接通的能力不得以可操作的演示入口交付。
