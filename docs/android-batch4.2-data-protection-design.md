# Batch 4.2 本地数据保护与异常恢复 · 设计与实施规范（修订版）

> 状态：**已按审核意见完成整改，进入分阶段实现**。
> 基线：Build 19（`c5686ba`）保留为当前 IndexedDB 损坏故障基线；正式发布前必须完成本地数据保护与可靠恢复闭环。
> 背景：IndexedDB 整库损坏已在 Build 17 / Build 18 / Build 19 累计复现 5 次（含仅原生音频缓存的 D06），底层根因保持 `UNVERIFIED`。本方案在独立于 WebView 的 Android 私有目录建立默认加密、不可变版本化、增量分片的自动备份与可验证恢复体系，不依赖根因定论，也不引入重型依赖或新增 Android 权限。

---

## 1. 目标架构与分层职责

```text
轻咕听书（本地优先）
├─ localStorage                         应用设置（主题 / 播放偏好 / LLM & MiMo 端点与 API Key，仅存本机）
├─ IndexedDB (WebView: qinggu_tts_db)   在线业务存储：books / chapters / characters / clonedVoices / aiHistory / audioCache
├─ Android 原生私有文件 (files/)        独立于 Chromium WebView/LevelDB 故障点，受 allowBackup=false 保护
│   ├─ audio_cache/                     已有：原生音频缓存（可重生，不进备份）
│   ├─ idle_cache/                      已有：闲时后台缓存状态与队列
│   └─ backup/                          新增：默认加密的不可变分片自动备份
│       ├─ manifests/
│       │   ├─ gen-000001.enc           不可变世代清单（AES-GCM 密文）
│       │   ├─ gen-000002.enc           至少保留最近 2 个有效历史世代
│       │   └─ index.enc                有效世代索引（损坏时可扫描 gen-*.enc 重建）
│       ├─ books/
│       │   └─ <bookId>/
│       │       ├─ meta-<digest>.enc    书籍元数据（含 pendingReparse / castMode / 进度）
│       │       ├─ ch-<id>-<digest>.enc 单章加密分片（仅变更章节重写）
│       │       ├─ chars-<digest>.enc   角色表与配音绑定
│       │       └─ hist-<digest>.enc    AI 阅读历史
│       ├─ voices/
│       │   ├─ meta-<digest>.enc        克隆音色元数据列表
│       │   └─ audio-<digest>.enc       参考音频按内容摘要去重的加密分片
│       ├─ progress/
│       │   └─ prog-<digest>.enc        低频合并的轻量阅读进度快照
│       ├─ operations/
│       │   └─ op-log.enc               可恢复操作意图日志（pending → committed）
│       └─ recovery/
│           └─ pre-restore.enc          独立恢复前快照槽位（绝不挤占 2 个正式历史版本）
└─ 用户主动导出备份（backup.ts）         换机 / 卸载重装通道；不含 Key 时支持明文或口令加密导出，含 Key 时强制口令 AES-GCM 加密
```

### 1.1 受保护数据范围与排除项
- **纳入自动备份**：
  - `books`（完整元数据、阅读进度 `lastChapterIndex`/`lastLineIndex`、`castMode`、`aiParsedChapters`、`pendingReparse` 解析断点）
  - `chapters`（完整章节正文与每句 `speakerId` / `styleTag` / `inlineTag` / `directingHint` / `manualSpeaker` / AI 标注状态）
  - `characters`（角色属性、别名、性别、年龄段、配音引擎、克隆/预置/捏声绑定、`manualVoice`/`manualProfile`）
  - `clonedVoices`（完整克隆音色元数据与参考音频 `base64Data`，按 `audioDigest` 内容去重加密存储）
  - `aiHistory`（按书 AI 阅读问答历史）
- **明确排除**：
  - 所有 API Key（MiMo / LLM / Custom TTS 仅存于 `localStorage`，不进入自动备份，自动备份恢复也不修改设置或 API Key）
  - 可重新合成的 `audioCache`（IndexedDB 与原生 `audio_cache/`）

---

## 2. 默认加密与密钥安全（落实 P1-1）

1. **默认强制加密**：Android 本地自动备份默认使用 **Android Keystore** 保护的 `AES-256-GCM` 密钥（别名 `qinggu_auto_backup_aes256_v1`，`KeyProperties.PURPOSE_ENCRYPT | PURPOSE_DECRYPT`）。
2. **零明文残留**：
   - 不允许将完整明文 JSON 或明文参考音频作为最终有效备份。
   - 写入临时文件 `.tmp` 前即在内存中完成 AES-GCM 加密，临时文件同样不含明文书稿或录音；写入失败立即清理 `.tmp`。
3. **独立随机 Nonce**：每次文件/分片加密均由 `Cipher` / `SecureRandom` 生成独立 12 字节随机 IV（写入密文二进制头 `[QGBK(4B) | ver(1B) | ivLen(1B) | iv(12B) | ciphertext+tag]`）。
4. **密钥隔离**：加密密钥保留在 Android Keystore 中，永不写入备份文件、诊断日志或前端配置。
5. **密钥异常保护**：当 Keystore 不可用、密钥损坏或被系统重置导致无法加解密时：
   - 绝不降级明文写入，绝不覆盖既有历史备份文件；
   - 原样保留磁盘文件，向上返回明确的 `keystore_unavailable` 错误并在设置页与恢复提示中告知用户。
6. **无需新增权限与重型依赖**：全部基于 Android 系统 `java.security.KeyStore`、`javax.crypto.Cipher`、`java.security.MessageDigest` 与 `java.io.File`。

---

## 3. 不可变版本轮转、完整性校验与索引重建（落实 P1-2）

禁止「先把 current 降级为 previous，再原地覆写 current」的危险顺序。所有版本采用**不可变世代文件 + 先验后发 + 滞后清理**协议：

```text
1. 写入/复用内容寻址加密分片（books/ voices/ progress/）
   └─ 每片：内存加密 → 写 .tmp → FileOutputStream.getFD().sync() → 回读解密并校验明文 SHA-256 → 原子 rename 为最终 .enc
2. 生成新世代清单（generation = lastGen + 1），校验剩余磁盘空间 ≥ 安全阈值（5 MB + 预计写入量）
3. 清单写入 manifests/gen-<N>.tmp → fsync → 回读解密 + JSON 结构校验 + 校验所引用全部分片存在且可解密
4. 原子 rename：manifests/gen-<N>.tmp → manifests/gen-<N>.enc
5. 原子更新 manifests/index.enc（写入 .tmp → fsync → rename）
6. 仅在新世代发布成功后，清理超出保留窗口（保留最近 ≥ 2 个有效世代）的旧世代清单及无任何有效世代/pre-restore 引用的孤儿分片
```

- **失败不变性**：步骤 1–5 任一步骤失败（包括崩溃、I/O 错误、磁盘不足），已发布的有效世代与分片保持完全完整，并记录 `backup.write_failed`。
- **索引损坏自愈**：`manifests/index.enc` 缺失或损坏时，`listGenerations()` 自动扫描 `manifests/gen-*.enc`，逐个解密并校验结构，重新发现全部有效历史世代并重建有效视图。
- **恢复前快照隔离**：恢复操作前捕获的当前库快照写入独立槽位 `recovery/pre-restore.enc`，垃圾回收将其引用分片纳入可达集合，**绝不挤掉最近 2 个正式历史备份版本**。

---

## 4. 合并导入与精确灾难恢复分离（落实 P1-3）

`src/storage/db.ts` 明确区分两种写入语义：

| 方法 | 用途 | 语义 |
|---|---|---|
| `mergeBackupSnapshot()`（保留 `importBackupDbSnapshot` 别名兼容既有调用） | 用户手动从外部文件导入补充数据（`backup.ts`） | 按主键 `put()` 合并，不删本机其他书籍 |
| `restoreExactSnapshot()` | 本地自动备份灾难恢复 / 历史版本回滚 | 在**单一 IndexedDB `readwrite` 事务**内，对受保护的 5 个对象存储（`books`、`chapters`、`characters`、`clonedVoices`、`aiHistory`）执行原子 `clear()` + 全量写入，精确还原到目标世代状态；`audioCache` 不在替换范围内 |

### 4.1 严格恢复顺序（严禁先清空再校验）
1. **预检与解密验证**：读取目标世代清单与全部分片，完成解密、SHA-256 摘要核对、结构与关系完整性校验（无缺失所属书的孤儿章节、字段类型合法、不含 API Key）。任一项不通过立即中止，**绝不触碰 IndexedDB**。
2. **获取恢复写入保护锁**：暂停并等待所有并发写入源停止（详见 §6）。
3. **保存独立恢复前快照**：若当前 IndexedDB 可读且非空，写入 `recovery/pre-restore.enc`（不影响正式双版本）。
4. **登记恢复操作意图**：向 `operations/op-log.enc` 写入 `restore_generation`（`pending`）。
5. **单事务原子替换**：调用 `restoreExactSnapshot(snapshot)`。
6. **恢复后核验**：重新读取 IndexedDB 摘要与 `contentDigest`，确认与目标世代完全一致。
7. **失败自动回滚**：若步骤 5 或 6 失败，自动使用 `recovery/pre-restore.enc` 回滚并再次核验，向上报告失败原因。
8. **提交与重载**：将 `restore_generation` 标记 `committed`，重新加载前端书架、音色库与当前打开书籍/角色状态，释放写保护锁。恢复完成后**不自动触发任何收费或联网请求**，并完整保留 `Book.pendingReparse` 断点。
9. **幂等性**：对同一世代连续执行两次恢复，最终数据库记录与内容摘要完全一致。

---

## 5. 可恢复操作记录与正常删除区分（落实 P1-4）

IndexedDB 与 Android 原生文件属于两个独立存储系统，不能假定单事务跨存储提交。采用原生加密操作意图日志（`operations/op-log.enc`）实现两阶段可恢复协议：

- **支持的操作类型**：`delete_book`、`clear_library`、`delete_voice`、`restore_generation`。
- **删除流程**（以正常删书为例）：
  1. 删除前先向原生 `op-log.enc` 写入 `{ opId, type: 'delete_book', targetId: bookId, status: 'pending', createdAt }`（原子 fsync）。
  2. 执行 IndexedDB 级联删除（`deleteBook(bookId)`）。
  3. 确认删除成功后，将 `opId` 更新为 `committed`；若书架因此变空，同时写入 `emptyLibraryIntent = true`，随后触发增量备份生成不含该书的新有效世代。
- **崩溃对账与启动异常分类**：启动自检 `inspectDatabaseIntegrity()` + 对账未完成 `pending` 操作，将数据库状态明确分为四类：
  1. **正常健康库（`healthy`）**：存在有效书籍且章节关系完整。
  2. **合法空书库（`legitimate_empty`）**：书库为空，且存在已提交或可对账的 `delete_book`（删最后一本书）/ `clear_library` 意图，或从未有过历史备份。正常展示空书架，**不弹灾难恢复**。
  3. **异常空库（`abnormal_empty`）**：书库为空，无合法清空/删末书意图，且原生备份存在有效历史世代（`bookCount > 0` 或 `clonedVoiceCount > 0`）。**立即冻结自动备份轮转（禁止把空库写成新版本）**，弹出用户恢复提示。
  4. **读取异常 / 部分缺失（`read_error` / `partial_missing`）**：打开或读取 IndexedDB 报错，或书籍记录声明 `chapterCount > 0` 但章节缺失、对象存储不完整。同样**冻结自动备份轮转**，提示用户基于最近有效世代恢复。

---

## 6. 恢复期间并发写入保护（落实 P2-2）

系统存在多个并发写库来源：主 WebView 用户编辑、播放器节流进度回写、闲时缓存状态、以及独立运行的后台 AI 解析 WebView（`AnnotationWorker`）。统一通过**恢复写保护（Write Guard）+ 跨 WebView 共享原生状态**协调：

- **原生共享屏障**：`BackupStore` 维护进程级 `restoreInProgress` 标志与单调递增 `restoreEpoch`，同时对主 WebView（`NativeBackupPlugin`）与后台解析 WebView（`AnnotationWorker` 的 `AnnotationHost`）可见。
- **恢复前排空**：
  1. 置位 `restoreInProgress = true`、`restoreEpoch += 1`；
  2. 暂停播放器并取消未落盘的延迟阅读进度计时器；
  3. 停止闲时缓存任务；
  4. 取消并等待前台及后台 AI 解析任务退出（`stopAiAnnotationAndWait`）；
  5. 等待已开启的 IndexedDB 写事务与 `progressWriteChain` 排空；
  6. 恢复期间阻断新的业务编辑写入（抛出可控的 `RestoreInProgressError`）。
- **迟到结果作废**：AI 解析章节提交前与进度落盘前核对 `restoreEpoch` 与 `restoreInProgress`，若已发生变化则直接丢弃旧任务结果，杜绝旧版本数据污染刚恢复的新库。

---

## 7. 增量分片备份与触发策略（落实 P2-1）

放弃高频整库 `getAll()` + 单大 JSON 序列化，改为按书籍/章节/音频摘要分片与增量脏标：

| 操作 | 备份策略 | 说明 |
|---|---|---|
| 导入小说 | 成功后短防抖（500ms）增量写入 | 仅读取并加密新导入书籍的元数据、章节与角色分片 |
| 新增 / 修改克隆音色 | 成功后短防抖（500ms）增量写入 | 参考音频按 `audioDigest` 内容寻址去重，未变更音频不重复加密写盘 |
| 角色编辑 / 配音绑定 / 改派说话人 | 合并变更防抖（2s）增量写入 | 仅重写受影响书籍的 `chars` / 变更章节分片 |
| AI 章节解析完成（含后台 AI WebView） | 批量合并增量写入（3s 防抖或每批章完成 flush） | 后台 `AnnotationWorker` 通过 `AnnotationHost` 直连 `BackupStore`，主页面未打开也能及时落盘保护 |
| 阅读进度变化 | 低频合并保存（15s 防抖） | 仅写入轻量 `progress/` 分片与世代清单，复用全部未变书稿与音色分片 |
| 正常删书 / 正常清空书库 | 先记 `pending` 意图 → 删库 → 标 `committed` → 更新有效世代 | 保证删最后一本书后不误恢复 |
| 检测到异常空库 / 损坏 | **冻结自动轮转** | 严禁以空库或残库覆盖历史有效世代，直到用户显式恢复或主动新建书库解除 |

- **性能与体积目标（待实测核验）**：200+ 章大书库下，单次单章增量变更或进度变更目标 ≤ 100ms、首次全量目标 < 1s、APK 代码增量目标 < 20 KB；以上均作为设计目标，最终以自动化基准与模拟器实测数据为准。

---

## 8. 自动备份 vs 用户手动导出备份（订正）

| 维度 | 本地自动备份（Batch 4.2） | 用户手动导出备份（已有 `src/core/backup.ts`） |
|---|---|---|
| 用途 | 防止 WebView/IndexedDB 损坏后的本机异常恢复 | 换机、卸载重装、跨设备手动保存 |
| 存储位置 | Android 应用私有目录 `files/backup/`（独立于 WebView） | 用户通过系统分享面板或文件下载自行保存 |
| 加密方式 | **默认强制加密**（Android Keystore + AES-256-GCM，独立随机 IV） | 不含 API Key 时支持明文导出或可选口令加密（`backup.ts` L187–238）；勾选包含 API Key 时**强制**口令 PBKDF2 + AES-GCM 加密 |
| API Key | 永不包含；自动恢复不改动本机设置与 Key | 默认不包含；用户显式勾选后加密包含 |
| 恢复语义 | 精确还原受保护 5 表（`restoreExactSnapshot`） | 合并导入（`mergeBackupSnapshot`）+ 设置恢复 |
| 生命周期 | 不可变世代滚动，至少保留 2 个有效历史版本 + 独立恢复前快照 | 用户自行保管 |

---

## 9. UI 交互设计（设置页与异常恢复弹窗）

1. **设置页「数据保护与恢复」区域**：
   - 显示自动备份状态（正常保护中 / 已冻结 / 密钥异常 / 非 Android 提示）、最近保护时间、已保护书籍/章节/克隆音色数量、本地备份占用空间；
   - 展示最近 2 个及以上可恢复历史版本（时间、书籍/章节/音色数、触发原因、短摘要），支持按版本点击「恢复此版本」（带二次确认）；
   - 提供「立即备份」「验证备份」以及既有「导出用户口令加密备份」入口。
2. **启动异常恢复弹窗**：
   - 仅当检测到异常空库 / 读取异常 / 部分缺失且存在可用历史备份时弹出；
   - 文案明确提示：「检测到本地书库数据异常，发现可用的历史备份。」
   - 展示备份时间、书籍数量、章节数量、音色数量与恢复范围（明确说明不影响 API Key 与设置）；
   - 提供「恢复数据」「查看详情」「暂不恢复」三个操作；绝不静默自动恢复，也绝不覆盖既有有效备份。

---

## 10. 测试矩阵、mockTest 专用故障注入与模拟器隔离

### 10.1 故障注入严格边界
- 仅在 `android/app/src/mockTest/java/` 中编译打包 `MockTestFaultPlugin`；`debug`、`preview` 与 `release` 构建产物完全不包含该类（CI 增加字节码/APK 检查）；
- 不新增对外暴露 Android 组件，不新增权限，不提供任意路径删除或任意文件写入能力；
- 仅开放白名单固定故障动作：破坏最新世代清单、破坏世代索引、注入写入中途失败、注入空间不足、注入 Keystore 不可用、注入单次原生音频删除失败（R06）、重置故障、以及无 UI 切页直读内存诊断。

### 10.2 专项验收场景
- **数据保护与恢复（D08-01 ~ D08-14）**：
  - `D08-01` 备份后模拟整库丢失并完整恢复（含 200 章 + 3 克隆音色摘要全字段一致）
  - `D08-02` 最新备份损坏，自动回退使用上一有效版本恢复
  - `D08-03` 备份写入期间终止/失败，历史有效版本完好
  - `D08-04` 恢复过程中失败/终止，自动回滚且可安全重试
  - `D08-05` 存储空间不足，拒绝覆写并保留旧版本与报错
  - `D08-06` 异常空库冻结轮转，绝不覆盖有效备份
  - `D08-07` 用户正常删除最后一本书，重启后保持空库不误恢复
  - `D08-08` 克隆音色参考音频与角色配音绑定完整恢复
  - `D08-09` AI 解析运行期间执行恢复，并发旧结果被作废且不污染新库
  - `D08-10` 恢复同一版本两次幂等一致
  - `D08-11` 设置与 API Key 不受本地自动备份恢复影响
  - `D08-12` 备份索引 `index.enc` 损坏后扫描重建并 rediscover 有效版本
  - `D08-13` Keystore 不可用时保留历史文件并明确报错
  - `D08-14` 200+ 章大书库增量更新性能基准（如实记录实测耗时）
- **播放器与后台解析补测（R04-B / R05 / R06 / R07 / R08）**：
  - `R04-B` 格式合法但解码失败 → 切换备用源 → 播放成功 → 删除损坏副本
  - `R05` 备用播放期间暂停 / 切章 / 切书
  - `R06` 原生实际删除失败 → 记录 `player.cache.cleanup_failed` 并继续播放下一句
  - `R07` 完整诊断事件序列
  - `R08` 确定性 A/B 书后台解析跨书隔离回归
- **模拟器异常退出隔离**：
  - 停止依赖切设置页 `export_diag` 作为唯一诊断获取途径，提供 CDP 直读内存与原生诊断脚本；
  - 启动器记录宿主机 `emulator`/`qemu` PID、退出码、stdout/stderr、应用 PID 与 WebView 渲染进程 PID，支持 GPU 模式对照与主/干净 AVD 隔离；发生损坏先保全现场，严禁先重建后记录。
