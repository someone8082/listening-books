# M1 审核前整改与门禁报告

日期：2026-12-17（本地工作区）
分支：`feat/aooguu-clone`

## 范围与安全边界

本轮只做审核前的本地文档、生产代码、确定性测试、浏览器回归和本地门禁。未推送、未构建候选 APK、未启动真实 API、未操作正式包或手机旧版数据。

`tmp/secrets/api_config.txt` 已确认存在、被 `.gitignore` 的 `tmp/` 规则忽略且未被 Git 跟踪；本轮未读取文件内容，因此没有任何真实凭据进入终端、日志、截图、报告、源码、APK 或 Mock 服务。

## 已落地整改映射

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

当前仓库没有找到本次审核所称的原始「三个 P1、四个 P2、M1-R01～R10」清单，因此本报告不把既有测试总数或 Batch 4 编号冒充 M1-R01～R10。收到原始清单后，需要逐项补充：问题编号、复现命令、测试文件、通过/失败/未覆盖状态和证据路径。

## 尚未执行

- Agnes 真实角色识别 R11：未执行，原因是审核前冻结真实 API 阶段，且本轮不读取凭据。
- MiMo 真实音色/克隆 R12：未执行；获准参考音频、真实请求和听音评估待审核后在独立 preview 环境执行。
- 真实逐句校正 R13、真实闲时缓存 R14、完整真实用户流程 R15：未执行；需候选 APK、独立 preview 环境及额度硬上限。
- 候选 APK、签名、权限和模拟器最新包回归：未执行，按补充修订要求等待审核后推送/构建。
- 实体手机：未验证。

## 结论

本轮本地整改和门禁可复现且工作区干净。确定性程序链路已覆盖同名错派、伪角色复活、人工修改保护、书籍音色隔离、逐句缓存替换和跨章事务；真实模型质量、真实音色听评、候选 APK 与实体设备仍明确标记为未验证。下一步不是追加 Prompt 或扩大测试平台，而是取得原始 M1 P1/P2/R01-R10 清单后完成逐项映射，再由审核决定是否进入候选包和 R11-R15。
