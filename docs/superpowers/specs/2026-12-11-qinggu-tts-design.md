# 轻咕听书（QingGu TTS）产品与技术设计规格书（Spec）

- **版本**：v1.0 Design Spec
- **分支**：`feat/aooguu-clone`
- **日期**：2026-12-11
- **参考原型**：[凹咕听书](https://www.aooguu.cn/)（裁剪角色聊天，强化多人克隆配音与播放器体验）
- **视觉参考**：Claude Desktop（温润编辑风深/浅双主题）

---

## 1. 产品定位与范围（Scope & Non-Goals）

### 1.1 核心定位
**轻咕听书**是一款**极度轻量化、零账号、本地优先（Local-First）的多人有声书制作与播放工具**，同时提供 **Web / PWA** 与 **Android `.apk`**。用户导入本地 `.txt` 小说后，可基于**小米 MiMo 免费音色克隆模型（`mimo-v2.5-tts-voiceclone`）**克隆多个自定义音色，为旁白和不同书内角色分别配音，制作并收听带情绪演绎的多人广播剧级有声书，或将整章导出为 `.mp3`。

### 1.2 本期纳入范围（In Scope）
1. **模块一：书架与本地小说解析**
   - `.txt` 本地导入（自动识别 UTF-8 / GBK 编码）、内置 2 章示例小说。
   - 自动分章、旁白/对白拆分、阅读进度记忆、IndexedDB 分类存储统计与清理。
2. **模块二：多人有声书克隆音色库与角色配音**
   - 独立「我的克隆音色库」：支持批量创建、管理多个克隆音色（本地上传音频或麦克风现场录制 5–30s，前端自动轻量压缩为 16kHz 单声道 WAV）。
   - 支持**一键设为全书默认克隆音色**，同时支持在「本书 → 角色与音色」中为旁白与各个书内角色绑定不同克隆音色、MiMo 预设音色或自定义 TTS，并提供基于角色特征的智能匹配与试听。
3. **模块三：多引擎 TTS 播放器与整章 MP3 导出**
   - **引擎体系**：小米 MiMo 音色克隆（主力） / 小米 MiMo 预设音色 / 自定义 OpenAI 兼容 TTS / 浏览器与安卓系统离线 TTS（零 Key 默认兜底）。
   - **增强播放控制**：
     - **0.5x–3.0x 倍速播放**（保持原调不变声，含快捷档位 + 精细滑块）。
     - **自定义秒数快进 / 快退**（默认 `5s`，支持用户自定义 `1–60s`，支持跨句无缝跳转）。
     - 上一句 / 播放暂停 / 下一句、定时关闭（播完本章 / 15–90 分钟）、屏幕常亮、悬浮播放球。
   - **整章 MP3 导出**：串行复用缓存并补齐缺失句子，纯前端剥离 ID3 帧拼接导出 `.mp3`（Android 端支持本地保存与原生分享）。
4. **模块四：AI 角色解析与「AI 阅读」问答（BYOK）**
   - 支持 DeepSeek / Gemini / 小米 MiMo LLM / 任意 OpenAI 兼容接口。
   - 长文本分批识别角色与别名、角色合并、当前章节未知角色归属与语气/动作标签补全（适配 MiMo 标签）。
   - 「AI 阅读」：全书关键词检索 + 当前章节优先上下文问答，含「模糊人物消歧」弹窗。
5. **模块五：视觉主题、设置与 Android `.apk` 交付**
   - Claude Desktop 风格温润极简 UI（深色/浅色双主题）。
   - 生成完整的 Capacitor `android/` 工程 + GitHub Actions 自动构建 `.apk` 工作流（无需在当前 Windows 本机安装 Android SDK / 修改 JDK）。

### 1.3 明确不做（Out of Scope）
- 不包含原站「信息」Tab（角色私聊、群聊、表情包、拍一拍）。
- 不包含账号注册登录、云端书架同步、付费订阅或自建托管 TTS 后端服务器。
- 不在本期支持 EPUB/PDF/MOBI（架构预留解析器接口，首版专注把 TXT 做稳做轻）。

---

## 2. 视觉设计系统（Claude Desktop Editorial Theme）

整体风格借鉴 **Claude Desktop** 的克制、温润、高可读性编辑感（Warm Editorial Minimalism），去除刺眼纯黑与荧光色，长时间看书与管理角色不疲劳。

### 2.1 色彩规范（Design Tokens）

| Token | 深色模式（默认 · Warm Charcoal） | 浅色模式（Warm Paper） | 用途 |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#1C1B19` | `#FAF9F5` | 全局底色 |
| `--bg-surface` | `#262522` | `#FFFFFF` | 卡片、列表项、弹窗主体 |
| `--bg-subtle` | `#2F2E2A` | `#F3F1EA` | 输入框、分段控制器底槽、次级按钮 |
| `--bg-elevated` | `#36342F` | `#EDEAE0` | 悬浮球、激活态气泡、进度条轨道 |
| `--border-hairline` | `#3A3832` | `#E5E2D8` | 1px 柔和分割线与卡片描边 |
| `--text-primary` | `#F4F1EA` | `#1F1E1C` | 主标题、正文台词 |
| `--text-secondary` | `#B5AFA4` | `#5F5B53` | 副标题、章节信息、说明文案 |
| `--text-muted` | `#7D786E` | `#8F8A80` | 句号序号、时间戳、占位提示 |
| `--accent` | `#D97757` | `#C15F3C` | 主强调色（Claude 陶土暖橙）：主按钮、激活 Tab、播放主钮 |
| `--accent-hover` | `#E38869` | `#A94E2F` | 主强调色悬停/按压态 |
| `--accent-soft` | `rgba(217, 119, 87, 0.14)` | `rgba(193, 95, 60, 0.11)` | 当前播放句高亮底色、选中标签背景 |
| `--success` | `#7FA68A` | `#4E7A5B` | 旁白标签、已缓存标识、连接成功 |
| `--warning` | `#D4A359` | `#B37D2A` | 未知角色标签、429 重试提示 |
| `--danger` | `#D46A6A` | `#C04A4A` | 删除操作、错误提示 |

### 2.2 多角色配音色板（Multi-Cast Speaker Palette）
为区分多人有声书中的不同角色，系统内置 6 组低饱和莫兰迪暖色调，按角色索引自动分配（可手动调整），确保多人对话列表一眼可辨又不杂乱：
1. **旁白（固定）**：鼠尾草绿 `#7FA68A`
2. **角色色 1**：陶土橙 `#D97757`
3. **角色色 2**：暖赭黄 `#D4A359`
4. **角色色 3**：石板蓝 `#7B9BB8`
5. **角色色 4**：烟熏梅 `#A882A4`
6. **角色色 5**：暖铜棕 `#C68566`
7. **角色色 6**：青瓷灰 `#6EA39E`

### 2.3 排版、圆角与空间规范
- **字体栈**：
  - 界面文字：`-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Inter", sans-serif`
  - 正文阅读（支持设置里一键切换「温润宋体 / 简洁无衬线」）：`"Noto Serif SC", "Songti SC", "Source Han Serif SC", Georgia, serif`
- **字号与行高**：正文句子 `15.5px / line-height 1.75`，卡片标题 `15px / weight 600`，辅助元信息 `12px`。
- **容器与安全区**：移动端单栏全宽，桌面端居中 `max-width: 480px`（两侧留 `--bg-canvas` 留白并加细描边，类似移动 App 精致外壳）；顶部与底部导航严格适配 `env(safe-area-inset-top)` / `env(safe-area-inset-bottom)`。
- **圆角与层次**：卡片 `14px`，按钮/输入框 `10px`，标签胶囊 `999px`，底部弹窗顶部 `20px`；采用 1px `--border-hairline` 与极淡暖色阴影代替浮夸霓虹发光。

### 2.4 页面结构与核心布局（4-Tab 极简架构）

```text
┌─────────────────────────────────────┐
│  Top Bar (52px · 毛玻璃底 · 标题+操作)  │
├─────────────────────────────────────┤
│                                     │
│          主内容滚动区                 │
│   · 书架：默认音色条 + 导入 + 书单卡片  │
│   · 本书：[章节 | 角色与音色] 切换      │
│   · 播放：章节操作栏 + 剧本台词卡片流    │  [●] 右侧悬浮播放球
│   · 设置：音色克隆库 + 引擎 + AI + 存储 │      (可开关)
│                                     │
├─────────────────────────────────────┤
│  (仅播放页) 增强播放控制甲板           │
│  [进度条 / 本句时长]                  │
│  [1.25x] [-5s] [◄◄] [▶] [►►] [+5s] [⏰]│
├─────────────────────────────────────┤
│   [书架]    [本书]    [播放]    [设置] │  Bottom Tab Bar (56px)
└─────────────────────────────────────┘
```

---

## 3. 核心功能详细规格

### 3.1 模块一：书架与本地小说解析
1. **文件导入与解码**：
   - 支持 `<input type="file" accept=".txt,text/plain">` 导入本地小说。
   - 编码检测算法：先用 `new TextDecoder('utf-8', { fatal: true })` 解码；若抛出 `TypeError` 则自动回退 `new TextDecoder('gbk')`；同步剥离 UTF-8 BOM 并统一换行符为 `\n`。
   - 提供「体验示例小说」按钮，内置 2 章包含旁白与 3 位人物对话的短篇文本，零门槛体验多人克隆朗读。
2. **分章与拆句规则**：
   - 章节标题正则匹配：`^\s*(第[零一二三四五六七八九十百千万两0-9]+[章节回卷部篇集].*|Chapter\s+\d+.*|序[章言]?|楔子|引子|尾声|番外.*)$`（按行匹配）。
   - 若全文未检测到章节标题，按每 3,000 字就近在段落边界切分为「第 1 部分」「第 2 部分」……。
   - **旁白/对白拆分**：
     - 识别成对中文引号 `“...”`、`「...」`、`『...』` 与英文双引号 `"..."`。
     - 将每段拆分为连续的 `ScriptLine`：引号外文本标记为 `isDialogue: false, speakerId: narratorId`；引号内文本标记为 `isDialogue: true, speakerId: 'unknown'`（除非用户开启「全书统一音色」或在 AI 解析后自动填充角色 ID）。
     - 过长单句（> 180 字）自动按句号/问号/叹号/分号拆分为子句，避免单次 TTS 超时并提升首句起播速度。
3. **书架管理**：
   - 顶部展示「当前默认克隆音色」状态条（显示名称、音色标签、快速切换/新增克隆入口）。
   - 书单卡片展示书名、章节数、已识别角色数、当前阅读进度（章节 + 百分比）、继续播放入口与删除操作。

---

### 3.2 模块二：多人有声书克隆音色库与角色配音
1. **我的克隆音色库（Voice Clone Library）**：
   - 支持创建**无限数量（受本机存储空间限制）**的克隆音色，专门面向多人有声书制作场景。
   - **两种音频采集方式**：
     - **本地上传**：支持 `.mp3` / `.wav` / `.m4a` / `.ogg` / `.webm`。
     - **麦克风直录**：内置录音面板（实时波形/计时器，建议 5–30 秒，支持重录与本地回放确认）。
   - **前端轻量音频标准化（零 Wasm 重依赖）**：
     - 默认通过 Web Audio API（`AudioContext.decodeAudioData` + `OfflineAudioContext`）将任意输入重采样为 **16kHz、单声道、16-bit PCM WAV**，自动裁剪首尾静音并限制最长 30 秒，体积控制在 **~250KB–960KB**（远小于 MiMo 10MB 上限，移动端上传更快）。
     - 若用户上传的是 $\le 2\text{ MB}$ 的干净 `.mp3`/`.wav`，允许选择「保留原音频」以获得最高保真度。
   - **音色元信息与筛选**：
     - 每个克隆音色包含：`名称`（如“沧桑大叔音”“清冷女主”）、`性别`（男/女/童声/中性）、`年龄段`（童年/少年/青年/中年/老年）、`声线标签`（如 温柔/低沉/干练/病娇/旁白）、`默认风格提示词`（透传给 MiMo `user` 角色）。
     - 音色库支持按标签/关键词快速筛选、原声回放、**「MiMo 克隆试听」**（用自定义试听句调真实接口验证克隆效果）、**「设为全局默认音色」**与删除。
2. **书内角色配音与多人有声书工作流（「本书 → 角色与音色」）**：
   - 顶部提供**「配音模式切换」**：
     - **多人配音模式（默认）**：旁白与各角色分别绑定各自音色（可混搭多个克隆音色 + MiMo 预设音色）。
     - **单音色通读模式**：全书所有句子统一使用用户指定的某一个克隆音色（或默认音色）朗读，免去逐一分配。
   - **角色卡与快速配音**：
     - 默认内置 `旁白`（自动绑定全局默认克隆音色，若无则用默认预设/离线音色）。
     - 角色列表展示每个角色的色标头像、台词句数、当前绑定的克隆音色/引擎、快捷试听按钮。
     - 支持在角色详情面板中：直接从克隆音色库下拉选择、**就地新建克隆音色**、填写「声音设定」（语气/年龄/方言/情绪，自动拼入 MiMo 风格指令）、或选择 MiMo 预设音色 / 自定义 TTS / 系统离线 TTS。
     - **「一键智能匹配音色」**：根据角色名称/AI 解析出的性别与年龄段标签，自动从「我的克隆音色库」中为未绑定的角色匹配最贴合的克隆音色。
   - 支持手动 `＋ 角色` 与 `合并角色`（勾选多个别名角色合并到一个主角色名下，同步更新全书句子的 `speakerId`）。

---

### 3.3 模块三：多引擎 TTS 播放器与整章 MP3 导出

#### 3.3.1 播放器核心交互（含新增倍速与自定义快进）
1. **剧本式句子列表**：
   - 每句以独立卡片展示：句号序号、角色彩色胶囊（`旁白` / 角色名 / `未知角色`）、可选情绪标签徽章（如 `[轻叹]`）、正文文本、已缓存圆点标识。
   - 点击任意句子立即跳播；点击角色胶囊弹出快捷选择器即时改配音角色；长按（或点击更多图标）可编辑单句语气指令或强制重新合成该句。
   - 播放中自动平滑滚动将当前朗读句保持在可视区中上部，并展示 subtle 呼吸脉冲指示器。
2. **倍速控制（`0.5x – 3.0x`）**：
   - 播放甲板左侧固定倍速按钮（如 `1.0x`），点击弹出倍速浮层：
     - 快捷档位胶囊：`0.5x`、`0.75x`、`1.0x`、`1.25x`、`1.5x`、`2.0x`、`2.5x`、`3.0x`。
     - 连续精细滑块：`0.50x` – `3.00x`，步进 `0.05x`。
   - **音高保持**：对 `HTMLAudioElement` 显式设置 `preservesPitch = true`（及 `mozPreservesPitch` / `webkitPreservesPitch`），确保 2.0x–3.0x 清晰自然不尖锐。
   - 切换倍速立即实时作用于当前正在播放的音频，并持久化到设置中。
   - 系统离线 TTS（`SpeechSynthesisUtterance`）同步应用倍速（若部分浏览器内核限制 `rate` 上限为 2.0 或 3.0，做安全区间夹紧并正常续播）。
3. **自定义秒数快进 / 快退（默认 `5s`，支持 `1–60s`）**：
   - 播放甲板配备对称的快退 `↺ -5s` 与快进 `↻ +5s` 按钮（按钮角标实时显示当前设定秒数，如 `-10s` / `+10s`）。
   - 长按快进/快退按钮，或在倍速/设置面板中可修改步长：提供常用快捷项（`3s` / `5s` / `10s` / `15s` / `30s`）及自定义数字输入框（范围 `1–60` 秒，默认 `5` 秒）。
   - **跨句无缝跳转逻辑（关键细节）**：
     - **句内跳转**：若目标时间 `target = currentTime + delta` 落在 `[0, duration)` 内，直接设置 `audio.currentTime = target`。
     - **正向跨句快进**：若 `currentTime + step >= duration`，计算溢出时长 `overflow = (currentTime + step) - duration`，立即切换到下一句；若下一句音频已缓存且已知时长，继续在下一句中按 `overflow` 定位（若仍溢出则继续向后递进，上限 5 句防止跳飞），若下一句尚未合成则直接从下一句 `0s` 起播。
     - **反向跨句快退**：若 `currentTime - step < 0`，计算回溯时长 `underflow = step - currentTime`；若上一句已缓存，跳回上一句并定位到 `max(0, prevDuration - underflow)`；若未缓存或已在第 1 句，则回到上一句开头或当前句 `0s`。
     - **系统离线 TTS 降级**：由于浏览器 `speechSynthesis` 不支持句内毫秒级 `seek`，在离线 TTS 模式下点击快退/快进将分别平滑映射为「重播本句 / 上一句」与「跳到下一句」，并给予轻量 Toast 提示。
4. **进度条、定时关闭、屏幕常亮与悬浮球**：
   - 播放甲板顶部提供当前句音频进度条（支持拖拽跳转）及全章进度计数（如 `12 / 64 句`）。
   - **定时关闭**：弹窗可选 `关闭`、`播完本章`、`15 / 20 / 30 / 45 / 60 / 90 分钟`，倒计时在甲板实时显示。
   - **屏幕常亮**：Web 端调用 `navigator.wakeLock.request('screen')`，Android 端调用 `@capacitor-community/keep-awake`，仅在播放激活且用户开启选项时生效，暂停自动释放省电。
   - **悬浮播放球**：跨 Tab 吸附于屏幕右侧边缘，显示播放动画与点击快速暂停/恢复，再次点击主区域直达「播放」Tab。

#### 3.3.2 TTS 调度队列与缓存机制
- **缓存键设计**：`cacheKey = sha256Lite(engine + '|' + voiceKey + '|' + stylePrompt + '|' + text)`，音频二进制直接存入 IndexedDB `audioCache`。
- **串行合成与预读**：因小米 MiMo 免费额度常见 1 路并发限制，队列默认并发度 `concurrency = 1`；当前句开播后，后台静默串行预合成后续 `prefetchCount`（默认 2 句，可在设置调节 `0–3` 句）。
- **429 / 瞬时错误退避**：遇到 `HTTP 429` 或 `5xx`，自动按 `1s → 2s → 4s` 指数退避重试最多 3 次，UI 顶部给出克制的暖色状态提示。

#### 3.3.3 整章 MP3 导出
- 点击播放页「导出本章 MP3」：
  1. 展示模态进度条（如 `正在合成 18 / 52 句 · 命中缓存 12 句`），支持随时取消。
  2. 逐句复用 `audioCache` 或调用当前绑定引擎合成（若本章全部为系统离线 TTS，则提示离线 TTS 无法导出音频文件，引导配置 MiMo Key）。
  3. **纯前端帧拼接**：
     - MP3 格式：解析并剥离每段开头的 `ID3v2` 标签与末尾 `ID3v1` 标签，拼接干净的 MPEG 音频帧并生成单一 `.mp3` Blob。
     - WAV 兼容：若部分或全部接口返回 WAV（RIFF 头检测），统一解码/合并 PCM 数据并导出 `.wav`（或对混合格式统一重封装为 WAV 保证导出不损坏）。
  4. **跨端保存**：Web 端触发 `<a download="书名-章节名.mp3">` 下载；Android 端写入 `Directory.Cache` 并调用 `@capacitor/share` 唤起系统分享/保存到本地文件管理器。

---

### 3.4 模块四：AI 角色解析与「AI 阅读」（BYOK）
1. **LLM 接入层**：
   - 统一采用 OpenAI 兼容 `/chat/completions`，设置页提供一键预设：**DeepSeek**（`https://api.deepseek.com/v1`, `deepseek-chat`）、**Gemini OpenAI 兼容端点**、**小米 MiMo LLM**、**自定义兼容接口**，带「连接测试」按钮。
2. **全书分批 AI 角色解析**：
   - 将全书按约 15,000–25,000 字切分为批次（展示解析进度与断点续传状态，支持随时停止）。
   - Prompt 要求严格输出 JSON：`characters: [{ name, aliases, gender, ageGroup, voiceDescription }]` 与 `attributions: [{ lineId, speakerName, styleTag }]`。
   - 内置 JSON 容错提取器（剥离 Markdown 代码块、修复尾逗号），解析结果增量合并至 `characters` 表与对应章节的 `lines`。
   - 解析完成后提示用户可点击「一键智能匹配克隆音色」，把识别出的角色批量映射到音色库。
3. **当前章「AI 补全（语气 + 未知角色）」**：
   - 仅发送当前章节文本 + 已有角色清单，快速补全本章 `未知角色` 对白归属，并为关键情绪句补充适配 MiMo 的风格/动作标签（如 `(哽咽)`、`[轻笑]`、`[停顿]`）。
4. **「AI 阅读」问答弹窗 + 模糊人物消歧**：
   - **轻量本地 RAG**：客户端将全书按段落建立词元索引，提问时优先注入当前章节正文（权重最高）+ 按 BM25/关键词命中度检索全书 Top-8 相关段落，附带对话历史发给 LLM。
   - **模糊人物消歧**：扫描仅出现极少次、疑似分词碎片或与其他角色重名的候选人物，列出在「模糊人物」弹窗中，支持一键「合并至某角色」或「归入旁白」。

---

## 4. 数据模型与存储 Schema

### 4.1 TypeScript 核心模型（`src/types/models.ts`）

```ts
export type GenderTag = 'male' | 'female' | 'child' | 'neutral';
export type AgeTag = 'child' | 'teen' | 'youth' | 'middle' | 'elder';
export type TtsEngine = 'mimo_clone' | 'mimo_preset' | 'custom_tts' | 'system_tts';

export interface ClonedVoice {
  id: string;
  name: string;
  gender: GenderTag;
  ageGroup: AgeTag;
  tags: string[];              // 如 ['温柔', '旁白', '磁性']
  defaultStyle: string;        // 透传给 MiMo user role 的默认风格提示
  mimeType: 'audio/wav' | 'audio/mpeg';
  base64Data: string;          // 不含 data:... 前缀的纯 Base64
  durationSec: number;
  sizeBytes: number;
  createdAt: number;
}

export interface Book {
  id: string;
  title: string;
  importedAt: number;
  chapterCount: number;
  totalChars: number;
  lastChapterIndex: number;
  lastLineIndex: number;
  castMode: 'multi' | 'single';       // 多人配音 / 单音色通读
  defaultClonedVoiceId?: string;      // 书籍级默认克隆音色（覆盖全局默认）
  aiParsedChapters: number;           // 已完成 AI 解析的章节数
}

export interface ScriptLine {
  id: string;
  index: number;
  text: string;
  isDialogue: boolean;
  speakerId: string;                  // 'narrator' | 'unknown' | character.id
  styleTag?: string;                  // 如 '(低沉)' 或 '[轻笑]'
}

export interface Chapter {
  id: string;                         // `${bookId}:${index}`
  bookId: string;
  index: number;
  title: string;
  charCount: number;
  lines: ScriptLine[];
  aiAnnotated?: boolean;
}

export interface CharacterProfile {
  id: string;
  bookId: string;
  name: string;
  aliases: string[];
  isNarrator: boolean;
  colorIndex: number;                 // 映射多角色莫兰迪色板 0..5
  gender?: GenderTag;
  ageGroup?: AgeTag;
  engine: TtsEngine;
  clonedVoiceId?: string;
  presetVoice?: string;
  voiceDescription: string;           // 声音设定（年龄/音色/语气/方言）
  sentenceCount: number;
  isAmbiguous?: boolean;
}

export interface AudioCacheEntry {
  key: string;                        // hash(engine|voice|style|text)
  bookId: string;
  mimeType: string;                   // 'audio/mpeg' | 'audio/wav'
  blob: Blob;
  sizeBytes: number;
  createdAt: number;
}

export interface AppSettings {
  theme: 'dark' | 'light';
  readingFont: 'sans' | 'serif';
  globalDefaultClonedVoiceId?: string;
  playback: {
    rate: number;                     // 0.50 - 3.00, 默认 1.0
    seekStepSec: number;              // 1 - 60, 默认 5
    prefetchCount: number;            // 0 - 3, 默认 2
    keepAwake: boolean;               // 默认 true
    floatingPill: boolean;            // 默认 true
    forceSingleVoice: boolean;        // 默认 false（优先多人有声书）
  };
  mimo: {
    apiKey: string;
    baseUrl: string;                  // 默认 https://api.xiaomimimo.com/v1
    authHeader: 'bearer' | 'api-key'; // 兼容标准与 Token Plan
    cloneModel: string;               // 默认 mimo-v2.5-tts-voiceclone
    presetModel: string;              // 默认 mimo-v2.5-tts
    defaultPresetVoice: string;       // 默认 mimo_default
    outputFormat: 'mp3' | 'wav';      // 默认 mp3
  };
  customTts: {
    enabled: boolean;
    apiKey: string;
    baseUrl: string;
    model: string;
    voice: string;
  };
  llm: {
    provider: 'deepseek' | 'gemini' | 'mimo' | 'custom';
    apiKey: string;
    baseUrl: string;
    model: string;
  };
}
```

### 4.2 IndexedDB 存储结构（`qinggu_tts_db` v1）
- `books`（keyPath: `id`）
- `chapters`（keyPath: `id`，索引 `by_bookId`）
- `characters`（keyPath: `id`，索引 `by_bookId`）
- `clonedVoices`（keyPath: `id`）
- `audioCache`（keyPath: `key`，索引 `by_bookId`）
- `aiHistory`（keyPath: `bookId`）

设置页「存储管理」实时聚合每张表的估算字节数，提供「清空全部音频缓存」「按书清理音频」「深度重建数据库」。

---

## 5. 外部协议与 Android `.apk` 跨平台架构

### 5.1 小米 MiMo TTS / 音色克隆请求规范
- **接口地址**：`${mimo.baseUrl}/chat/completions`
- **认证头**：
  - `authHeader === 'bearer'` → `Authorization: Bearer <apiKey>`
  - `authHeader === 'api-key'` → `api-key: <apiKey>`
- **克隆模式请求体（`mimo-v2.5-tts-voiceclone`）**：
  ```json
  {
    "model": "mimo-v2.5-tts-voiceclone",
    "messages": [
      { "role": "user", "content": "青年男性，声音沉稳温和，自然讲故事语气" },
      { "role": "assistant", "content": "[轻叹] 夜色渐深，远处的灯火忽明忽暗。" }
    ],
    "audio": {
      "format": "mp3",
      "voice": "data:audio/wav;base64,<BASE64_SAMPLE>"
    }
  }
  ```
- **预设模式请求体（`mimo-v2.5-tts`）**：同结构，仅将 `audio.voice` 设为预设名（`mimo_default`, `default_zh`, `default_en`, `冰糖`, `茉莉`, `苏打`, `白桦`, `Mia`, `Chloe`, `Milo`, `Dean`）。
- **响应解码**：读取 `choices[0].message.audio.data`（Base64），按魔数（`RIFF` vs `ID3`/`0xFF 0xFB`）识别实际音频格式并转为 `Blob`。

### 5.2 跨端网络与 Android `.apk` 方案（Decision A）
- **请求适配层（`src/core/httpClient.ts`）**：
  - 在 **Android APK（Capacitor 原生运行环境）** 中自动走 `CapacitorHttp.request()`，通过安卓原生网络栈直连 `api.xiaomimimo.com` / `api.deepseek.com`，**彻底绕过浏览器 CORS，零后端服务器**。
  - 在 **Web 本地开发（`vite dev`）** 中自动通过内置轻量 Vite 代理中间件转发，确保桌面浏览器调试无 CORS 报错；在纯静态托管 Web 端优先直连并在遇到 CORS 失败时给出清晰提示（推荐使用 Android APK 或配置反代地址）。
- **Capacitor Android 工程**：
  - 包名：`cn.qinggu.tts`，应用名：`轻咕听书`，`minSdkVersion 24`（Android 7.0+），权限仅声明最小集：`INTERNET`、`RECORD_AUDIO`（用于应用内麦克风录音克隆音色）。
  - 体积控制：Preact + 零重型 UI 库 + 纯前端 MP3 拼接，前端静态产物预计 < 150 KB（gzip < 50 KB），最终 Android Debug/Release `.apk` 约 3–6 MB。
- **GitHub Actions 自动出包（`.github/workflows/build-android-apk.yml`）**：
  - 触发方式：`push` 到目标分支或手动 `workflow_dispatch`。
  - 环境：`ubuntu-latest` + Node 22 + JDK 21（Runner 自带 Android SDK）。
  - 步骤：`npm ci` → `npm test` → `npm run build` → `npx cap sync android` → `./gradlew assembleDebug` → 上传 `qinggu-tts-debug.apk` Artifact 供直接下载安装。

---

## 6. 技术栈与模块目录边界

```text
e:\AI_Pro\one\tts\
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
├── capacitor.config.ts
├── .github/workflows/build-android-apk.yml
├── public/
│   ├── manifest.webmanifest
│   └── icons/
├── src/
│   ├── main.tsx
│   ├── app.tsx
│   ├── styles/
│   │   ├── tokens.css          # Claude Desktop 深/浅色 Token 与角色色板
│   │   └── global.css          # 移动端居中布局、卡片、玻璃导航、弹窗
│   ├── types/models.ts         # 全部领域类型定义
│   ├── storage/
│   │   ├── db.ts               # IndexedDB 封装与统计/清理
│   │   └── settings.ts         # LocalStorage 设置持久化与迁移
│   ├── core/
│   │   ├── txtParser.ts        # UTF-8/GBK 解码、分章、旁白对白拆分、示例书
│   │   ├── voiceRecorder.ts    # 本地音频解码 / 麦克风录音 / 16kHz 单声道 WAV 压缩
│   │   ├── httpClient.ts       # CapacitorHttp / Fetch / Vite Proxy 统一适配
│   │   ├── mimoTts.ts          # MiMo 克隆与预设 TTS 协议 + Base64 解码
│   │   ├── ttsManager.ts       # 多引擎路由、缓存键、串行队列、429 退避、系统离线兜底
│   │   ├── playerEngine.ts     # 播放控制状态机（0.5-3.0x 变速、跨句自定义快进/快退、定时关闭、WakeLock）
│   │   ├── mp3Exporter.ts      # 章节逐句合成 + ID3剥离 MP3 帧拼接 + Android/Web 导出
│   │   ├── aiService.ts        # 分批角色提取、语气补全、全书 RAG 问答、模糊人物消歧
│   │   └── logger.ts           # 环形运行日志与文本导出
│   ├── state/store.ts          # 轻量响应式状态（信号/订阅）
│   ├── components/
│   │   ├── TabBar.tsx          # 4-Tab 底部导航
│   │   ├── FloatingPlayer.tsx  # 右侧悬浮播放球
│   │   ├── Modal.tsx           # 底部抽屉 & 居中弹窗
│   │   ├── SpeedSeekSheet.tsx  # 倍速(0.5-3.0x)与自定义快进秒数设置面板
│   │   ├── SleepTimerModal.tsx # 定时关闭弹窗
│   │   ├── VoiceCloneSheet.tsx # 上传/录音创建克隆音色 + 标签 + MiMo 试听
│   │   ├── CharacterSheet.tsx  # 角色配音绑定、声音设定、试听
│   │   └── AiReaderModal.tsx   # AI 阅读问答 + 模糊人物消歧
│   └── pages/
│       ├── BookshelfPage.tsx   # 书架、默认克隆音色条、导入TXT、示例小说
│       ├── BookDetailPage.tsx  # 章节列表 | 角色与音色（多人/单音色切换、智能匹配、合并、AI解析）
│       ├── PlayerPage.tsx      # 剧本台词列表、增强播放甲板、AI补全、导出MP3
│       └── SettingsPage.tsx    # 我的克隆音色库、MiMo/TTS、LLM、外观与播放偏好、存储、日志
├── tests/
│   ├── txtParser.test.ts
│   ├── voiceRecorder.test.ts
│   ├── mimoTts.test.ts
│   ├── playerEngine.test.ts    # 重点测试 0.5-3x 变速与自定义秒数跨句快进/快退边界
│   ├── mp3Exporter.test.ts
│   ├── aiService.test.ts
│   └── db.test.ts
└── android/                    # Capacitor 生成的 Android 工程
```

---

## 7. 关键边界条件与错误处理

1. **参考音频超限或格式不兼容**：上传音频若非 MP3/WAV 或大于 10MB，自动走 Web Audio API 重采样压缩为 16kHz 单声道 WAV（≤ 30s）；若浏览器解码失败，明确提示用户提供标准 WAV/MP3。
2. **未配置 MiMo Key 时的开箱体验**：默认自动使用「系统离线 TTS」可立即朗读小说，并在播放器顶部与克隆试听处温和引导前往「设置」填入免费小米 MiMo API Key 以启用克隆音色。
3. **克隆音色被删除后的引用安全**：若某角色或书籍绑定的克隆音色被用户删除，播放时自动平滑回退到「全书默认克隆音色 → MiMo 预设音色 → 系统离线 TTS」，不崩溃不卡死。
4. **快进 / 快退边界处理**：
   - 首句 `0s` 触发快退停留在 `0s`；末句末尾触发快进自动触发章节结束或切至下一章首句。
   - 用户输入非法自定义秒数（如 `< 1` 或 `> 60` 或非数字）时自动夹紧至 `[1, 60]` 并保留默认值 `5`。
5. **长文本与大音频缓存压力**：百万字小说导入采用流式分块切章并在写入 IndexedDB 时分批事务提交；音频缓存超阈值时在存储管理页高亮提示一键清理。

---

## 8. 验证与测试计划

### 8.1 自动化测试（Vitest + TypeScript）
- `tests/txtParser.test.ts`：UTF-8 / GBK 解码、中英文章节识别、无章节兜底、旁白/对白切句、超长句拆分。
- `tests/voiceRecorder.test.ts`：16-bit PCM WAV 编码器头部合法性、静音裁剪与 30s 截断、Base64 转换。
- `tests/mimoTts.test.ts`：`mimo-v2.5-tts-voiceclone` 与 `mimo-v2.5-tts` 请求体与认证头校验、Base64 魔数解码、429 指数退避重试。
- `tests/playerEngine.test.ts`：`0.5x–3.0x` 倍速区间夹紧与实时生效、自定义快进/快退秒数（默认 5s / 自定义 12s / 30s）句内与跨句无缝跳转状态机校验、定时关闭倒计时。
- `tests/mp3Exporter.test.ts`：ID3v2/ID3v1 标签剥离、多段 MP3 帧拼接正确性、WAV 回退拼接。
- `tests/aiService.test.ts`：脏 JSON 容错提取、批量角色合并、章节语气补全、全书检索相关性排序。
- `tests/db.test.ts`：基于 `fake-indexeddb` 测试书架/章节/克隆音色/音频缓存 CRUD 与级联删除。

### 8.2 构建与打包验证
- `npx tsc --noEmit`：零类型错误。
- `npm test`：全部单元测试通过。
- `npm run build`：验证轻量产物体积与资源路径。
- `npx cap sync android`：验证 Android 工程与插件同步无误。
- 浏览器端视觉与交互回归检查：深/浅两套 Claude Desktop 主题对比、移动端 390px 视口布局、示例小说导入、克隆音色创建、倍速滑块、自定义秒数快进/快退、MP3 导出与 AI 阅读弹窗。
