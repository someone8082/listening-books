# M1 审核前整改与门禁报告

日期：2026-12-17（本地工作区）
分支：`feat/aooguu-clone`

## 范围与安全边界

本报告记录整改前基线。相比 `43aa022`，`c8ea614` 和 `f7b93f1` 只改动文档。下列测试与截图描述既有功能，不能证明新增审核项已修复。未推送、未构建候选 APK、未启动真实 API、未操作正式包或手机旧版数据。

`tmp/secrets/api_config.txt` 已确认存在、被 `.gitignore` 的 `tmp/` 规则忽略且未被 Git 跟踪；本轮未读取文件内容，因此没有任何真实凭据进入终端、日志、截图、报告、源码、APK 或 Mock 服务。

## 既有功能与原始自测记录（整改前）

| 审核要求 | 当前代码/证据 | 状态 |
|---|---|---|
| 同名角色重跑不得按 Map 顺序错派 | `src/state/store.ts` 一对多名称/别名索引；`tests/characterDisambiguation.test.ts` 同名重跑回归 | 已验证 |
| 未知占位与归旁白碎片不得复活 | `src/core/aiService.ts`、`src/state/store.ts`；占位角色/人工锁定台词回归 | 已验证 |
| 人工说话人与人工语气分离保护 | `ScriptLine.manualSpeaker` / `manualDirecting`；AI 重跑和主动清空回归 | 已验证 |
| 跨章合并写入一致性 | `commitCharacterMerge` 单 IndexedDB 事务；`tests/db.test.ts` | 已验证 |
| 本书默认音色及 A/B 隔离 | Book 级默认音色更新、有效性回退、角色/旁白优先级测试 | 已验证 |
| 角色页就地创建克隆音色 | 复用 `VoiceCloneSheet`，局部创建隐藏全局默认副作用，回填角色草稿 | 确定性/浏览器已验证；真实音频待验 |
| 逐句情绪/动作/导演提示与缓存状态 | `PlayerPage`、`LineCorrectionSheet`，真实 IDB/native 来源查询 | 浏览器已验证；实体设备待验 |
| 强制重合成不命中旧缓存 | `forceSynthesizeLineAudio`、写入 epoch、native in-flight 绕过 | 已验证 |
| 新音频失败保留旧音频 | 魔数校验、detached media `canplay` 预检、失败/取消回归 | 已验证 |
| 合并段只拆受影响句 | `manualDirecting` 参与 segment planner；段隔离回归 | 已验证 |

## 本轮门禁结果

已实际执行：

- `npx cap sync android`：通过，Capacitor 8.7.1 插件同步完成，未留下工作区差异。
- `npm run typecheck`：通过。
- `npm test`：34 个测试文件、497 项通过。
- `npm run build`：Vite 80 modules transformed，生产构建通过。
- `git diff --check`：通过。
- `git status --short`：干净。

## 浏览器证据

已在本地生产/开发页面用 Chrome 390×844 视口完成：

- 深色主题示例书播放页：无横向溢出。
- 浅色主题示例书播放页：无横向溢出。
- 逐句校正弹层：说话人、情绪、动作、导演提示、试听、清空语气、保存并重新合成入口可见。
- 校正快捷按钮与底部操作按钮实测约 41px 高度。
- 截图：`logs/m1/player-390-dark.png`、`logs/m1/player-correction-390-light.png`。

## 编号覆盖边界

仓库现有 `docs/android-batch4.1.3-report.md` 的 R01～R08 属于 Batch 4.1.3 播放器回归，不是本次 M1-R01～R10。该旧报告明确记录 R05/R06 为单测覆盖、R08 未执行，不能代替 M1 编号清单。

[原始整改清单与 M1-R01～R10](m1-final-acceptance.md)已补录。下表为复核后的起始状态，后续按用例逐项补齐复现命令、生产代码、测试、结果与证据路径。

| 问题 | 用例 | 当前状态 |
|---|---|---|
| P1-1 | M1-R01、M1-R02、M1-R03、M1-R09 | 已复现合并段与单句键不一致、同文单句共键。完整回放及失败路径待回归。 |
| P1-2 | M1-R04 | 已复现省略旁白删除人工动作。 |
| P1-3 | M1-R05 | 已复现仅用别名时正式角色资料丢失。 |
| P2-1 | M1-R06 | 本书固定与跟随全局的选择状态待整改。 |
| P2-2 | M1-R10 | 长章徽章查询与刷新待整改。 |
| P2-3 | M1-R08 | 正常播放与试听取消隔离待整改。 |
| P2-4 | M1-R07 | 无 Key 仅保存待整改。 |
| 界面 | M1-R10 | 待补深浅主题及软键盘触达证据。 |

## 尚未执行

- Agnes 真实角色识别 R11：未执行，原因是审核前冻结真实 API 阶段，且本轮不读取凭据。
- MiMo 真实音色/克隆 R12：未执行；获准参考音频、真实请求和听音评估待审核后在独立 preview 环境执行。
- 真实逐句校正 R13、真实闲时缓存 R14、完整真实用户流程 R15：未执行；需候选 APK、独立 preview 环境及额度硬上限。
- 候选 APK、签名、权限和模拟器最新包回归：未执行，按补充修订要求等待审核后推送/构建。
- 实体手机：未验证。

## 结论

原始清单已补齐，可以直接开始 P1-1。先完成三个 P1、四个 P2 和本地确定性回归，再提交复核。候选构建、真实服务和实体设备仍待验。

---

## 整改复核结果（本轮完成）

审核方补录的 [M1 最终整改与候选包验收补充修订](m1-final-acceptance.md) 原样保留。以下为整改后的复核记录，替代上表的整改前起始状态。

### 问题 → 生产代码 → 回归

| 编号 | 结果 | 生产代码 | 回归测试 |
|---|---|---|---|
| P1-1 单句重合成版本隔离 | 已修 | `ScriptLine.audioVersion`；`characterBinding.buildStyleKey` 的 `line-version` 段；`segmentPlanner.coalesceLines` 排除版本句；`store.saveLineCorrection` 写 `audioVersion`；`PlayerPage.saveCorrection` 合成成功后才写版本；`playFromOffset` 恢复试听前句内进度 | `tests/m1FinalAcceptance.test.ts` 的 R01/R02/R03/R09；`tests/characterBinding.test.ts`「强制重合成版本进入单句缓存键」；`tests/segmentPlanner.test.ts`「有持久化音频版本的行独占一段」；`tests/characterDisambiguation.test.ts:472` |
| P1-2 人工语气保护 | 已修 | `aiService.applyAnnotationToLines` 在 `omitPlainNarrator` 分支优先返回 `manualDirecting` 原行，保留 styleTag/inlineTag/directingHint 及主动清空 | `tests/aiService.test.ts`「省略普通旁白时保护未锁说话人的人工语气字段」；`tests/m1FinalAcceptance.test.ts:229` |
| P1-3 首次仅别名发言 | 已修 | `store.applyAnnotation` 以未人工锁定台词引用的唯一 `aliases` 匹配正式角色，歧义不建伪角色 | `tests/characterDisambiguation.test.ts:404`「首次仅由别名发言时…」；原同名 378、归旁白 355 仍通过 |
| P2-1 本书选择与生效值分开 | 已修 | `BookDetailPage.getBookDefaultVoiceState`：选择值只是本书 override；空值显示「跟随全局默认（全局音色名）」；显式固定同全局可行；删除后显示真实回退 | `tests/bookVoiceControls.test.ts` 6 项 |
| P2-2 缓存徽章 | 已修 | `audioCache.getCachedAudioPresenceBatch` 只用 IDB keys + 原生 batch 元数据；`PlayerPage` 用一次整章 `planChapterSegments` 的 `lineCacheKeys` 映射，不再逐行重算/读取 Blob；`subscribeAudioCacheChanged` + 空闲缓存进度触发刷新 | `tests/audioCache.test.ts`「整章缓存徽章元数据批量查询」；浏览器 R10 |
| P2-3 取消与播放隔离 | 已修 | `PlayerPage.closeCorrection` 不再无条件 `audioBackend.stop()`；预览改为独立 `playAudioBlob`（不占主播放器），记录/恢复原句原秒；取消 `AbortController`；`isLineCorrectionContextCurrent` 守卫迟到响应 | `tests/m1FinalAcceptance.test.ts:285`；浏览器 `logs/m1/m1-r10-browser-evidence.json`（打开/关闭前后均仍为暂停态=播放中） |
| P2-4 仅保存修改 | 已修 | `LineCorrectionSheet` 分开「保存并重新合成」与「仅保存修改」；`PlayerPage.saveCorrectionOnly` 不调用合成 API，无 Key/系统音色可保存 | `tests/m1FinalAcceptance.test.ts:269`；浏览器 `logs/m1/m1-r07-browser-evidence.json` |
| 界面 | 已做 | 弹层 opacity/背景、Toast 在弹层打开时移到顶部且不再拉高遮挡、底部操作 sticky 可滚、软键盘矮视口可达、触控 42px、deeplink 无横向溢出 | `logs/m1/final-correction-390-dark.png`、`logs/m1/final-correction-390-light.png`、`logs/m1/m1-r10-browser-evidence.json` |

### M1-R01～R10 本地确定性验收

| 编号 | 结果 | 证据 |
|---|---|---|
| M1-R01 | PASS | `tests/m1FinalAcceptance.test.ts:118`：三句合并后仅中间句 `audioVersion=1`，旧合并键不再用于该句；重启后重新 `planChapterSegments` 仍得新键，读取新字节 |
| M1-R02 | PASS | `tests/m1FinalAcceptance.test.ts:149`：同文同声两句独立键，仅替换中间句，另一句原字节不变 |
| M1-R03 | PASS | `tests/m1FinalAcceptance.test.ts:197`：请求失败、取消、写入失败逐一保留旧音频；迟到普通请求不覆盖新版本见 `tests/playerAudioRecovery.test.ts`「同一正常键已有前台合成在途时…」 |
| M1-R04 | PASS | `tests/m1FinalAcceptance.test.ts:229` + `tests/aiService.test.ts`：普通/精标返回和 `omitPlainNarrator` 分支保护人工情绪/动作/导演提示及主动清空 |
| M1-R05 | PASS | `tests/characterDisambiguation.test.ts:404` 别名首发言；同名 378、归旁白 355、共享别名/人工锁定/伪角色既有回归全部通过 |
| M1-R06 | PASS | `tests/m1FinalAcceptance.test.ts:246`：A 跟随全局，B 固定同一音色；改变全局只影响 A，删除后安全回退；`tests/bookVoiceControls.test.ts` 6 项 |
| M1-R07 | PASS | `tests/m1FinalAcceptance.test.ts:269`；浏览器 `logs/m1/m1-r07-browser-evidence.json`：无 Key 点「仅保存修改」后 `tagVisible=true`、重开预填 `(低沉)`、API 请求 0 |
| M1-R08 | PASS（本地确定性） | `tests/m1FinalAcceptance.test.ts:285` 取消/切章/换书/序号变化守卫；浏览器 `logs/m1/m1-r10-browser-evidence.json` 正常播放打开/关闭后 `playingBefore=whileOpen=afterClose=1`；等待中取消走同一 abort+seq 路径 |
| M1-R09 | PASS | `tests/m1FinalAcceptance.test.ts:172`：`planChapterSegments`、`planChapterExportSegments` 与播放取同一 `result.key`；试听 `cacheMode:'preview'` 不写回已保存缓存 |
| M1-R10 | PASS（本地浏览器；Android 待 APK） | `logs/m1/m1-r10-browser-evidence.json`：390×844、深浅实际主题 `data-theme` 与 body bg 分别 28,27,25 / 250,249,245；`overflow=0`；弹层 342×720、最大滚动 807/718、底部按钮 42px；矮视口 390×500 scroll 后末按钮 y=421 可见；Toast 高 41.5 移顶部不挡 |

### 本轮门禁（整改后）

- `npm run typecheck`：通过。
- `npm test`：**35 文件、514 项通过**（新增 `tests/m1FinalAcceptance.test.ts` 8 项；`bookVoiceControls` 6 项、`audioCache` 10 项等）。
- `npm run build`：通过（Vite 80 modules transformed）。
- `npx cap sync android`：通过；无工作区差异。
- `git diff --check`：通过。
- `tmp/secrets/api_config.txt`：存在、被 `.gitignore` 的 `tmp/` 忽略、未跟踪；本轮未读取。

未执行（同前）：R11～R15 真实 API、候选 APK 构建、签名、权限与云端 Java Robolectric、模拟器最新包、实体手机。未推送、未构建。

---

## Build 22 后续验收与整改（2026-12-17 晚）

审核方确认 Build 22（run 50046546444，head 42bce7f）成功。下载核验、M1-X01～X08 模拟器验收及本轮 P1-1 / P1-2 / P2-1 / P2-2 整改记录见
[m1-build22-acceptance-report.md](m1-build22-acceptance-report.md)。
