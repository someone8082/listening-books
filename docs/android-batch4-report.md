# 轻咕听书 Android Batch 4 真实业务验收报告（2026-12-15）

> 运行环境：`emulator-5554` / `qinggu_api36` / `cn.qinggu.tts.mocktest` 1.0.17-mocktest（build 17）。
> 证据根目录：`logs/android-tests/batch4/`（gitignored，含每例 before/after 快照、mock-stats、mock-requests、截图、result.json）。
> 本地代码提交：`09e503a`（feat/aooguu-clone，未推送；含 db_snapshot.py v2、cdp_setfile.py、cdp_book.py、README）。

## 1. A03 第一次无效尝试归档（不动现场）

- 目录：`logs/android-tests/batch4/A03-invalid-attempt-01/`
- 内容：`before.json`（旧基线）、`after.json`（修正后快照，B 书 20 章 20/20，matchedLines 240/240，wrong=0，unknown=0，dangling=0，pendingReparse=null）、
  `after-all.json`、`mock-stats.json`、`mock-requests.jsonl`、`bookshelf-after-parse.png`、`b-detail-after-parse.png`、`screenshot.png`、`result.json`。
- 结论：**A03 INVALID**（按 index=1 选书误解析了 B 书，无跨书证据）；附带 **B 书普通模式全书解析 PASS**（20 章 / 120 旁白 / 120 对白 / 240 句逐句正确，2 名 AI 角色，无 pendingReparse）。

## 2. 最小必要整改（本地提交 09e503a）

1. `tests/android/db_snapshot.py` v2：兼容 `narrator` / `unknown` / `<bookId>:narrator` / `<bookId>:unknown`（不再把未解析书误统计为 dangling；before A/B 的 wrong=0、unknown=18/120、dangling=0）；
   `--phase before|running|after`；`--fixture A|B|C --book-id ... --strict`；输出 `expectedLoaded/expectedLines/matchedLines/unmatchedLines/comparisonPerformed`；
   标准答案缺失=UNVERIFIABLE 且非零退出；fixture 字母按全书全部 QG 标记推断（不再只看第一句第一行）；complete/partial/unparsed 三分类互斥；加 character gender/ageGroup 比对与 aiParsedChapters 一致性。
2. `tests/android/cdp_setfile.py`：正式化实际成功的页面内 `File + DataTransfer + input.files + change` 导入，`--fixture A|B|C`。
3. `tests/android/cdp_book.py`：按 `article.book-card h3.book-title` 精确书名匹配 → 点该卡 `.book-actions button.btn--primary` → 详情页复核 `h1.book-hero__title` + 章节数，不符 exit 4（禁止 index 选书）。
4. `tests/android/README.md` 补 Batch 4 工具说明。

## 3. 第二轮真实业务验收结果（每例 result.json）

| 用例 | 结果 | 核心证据 |
|---|---|---|
| A03 跨书解析隔离（重试） | **PASS** | 新 B bookId `952a144c-...`；delay=8000 后 reset total0；A 书 3/3、matched 36/36、named 2；在途 B 详情见《testbook_A_3ch》正在后台解析、B 播放页“其他书籍解析中”；B 保持 0 章、0 新角色；请求 A=3 B=0、mixed=0、maxLLM=1、无重复 |
| A05 返回桌面持续解析 | **PASS** | 点解析后 609ms 按 HOME（nexuslauncher）；后台 poll total 5→20 全成功；回前台 20/20，after strict PASS |
| A06 锁屏持续解析 | **PASS** | power key 锁屏 mWakefulness=Asleep；锁屏期间 total4→20 完成；唤醒后 20/20 |
| A07 划掉最近任务 | **PASS** | 最近任务上滑划掉（recents 无 mocktest，进程仍活）；随后 total7→20 完成；am start 回前台 20/20 |
| A08 通知栏暂停 | **PASS** | 通知「轻咕听书 · AI 解析 / 正在解析第 1/20 章 / 暂停解析」点击后 activeLLM=0 total3；pendingReparse remaining 18 completed 2；之后无新请求 |
| A09 重启后保持暂停 | **PASS** | force-stop→am start 冷启：pending 与重启前完全相同（18/2），无自动请求，UI 仍「继续本轮普通重跑（剩 18 章）」 |
| A10 继续解析不重复 | **PASS** | 点继续后仅 18 条新请求 B003–B020，B001/B002 未重发；20/20 完成。duplicateCompletedBatchCount=1 为暂停边界章 B003 的合法重试 |
| M05 应用数据隔离 | **PASS** | preview uid 10216 / mocktest 10217；数据目录 owner u0_a216/u0_a217；IndexedDB 独立；run-as mocktest 读 preview 目录 Permission denied |
| M06 前台 LLM/TTS HTTPS | **PASS** | 播放页「从第1章开始朗读」→ 5 条 TTS 200（keyA）；AI 阅读提问 → 1 条 LLM 200；total6 success6、maxTTS=1 |
| M07 后台 HTTPS | **PASS** | 引用 A05/A06/A07：后台 20/20、锁屏 20/20、划掉后 20/20 的 LLM 请求全为 HTTPS 200（AnnotationWorker） |
| M08 Preview 拒绝测试 CA | **PASS** | preview WebView fetch https://10.0.2.2:8443 → `Trust anchor for certification path not found`，mock 统计未增；mocktest 同 fetch ping403/chat200 对比 |
| B02 缓存中途追加 | **PASS** | 第1-2章开始缓存（可缓存12句）→第1章第5/6段点「+追加章节」加第3-4章 → 队列 4章24句、完成 24/24；TTS 24/24 成功，requestsByChapter 每章6 |
| B06 缓存与播放交接 | **PASS** | 第5-8章缓存中从第5章播放 → 「正在播放，已自动暂停后台缓存并保留剩余队列」；状态 paused 待办4章；停播后继续缓存 24/24 完成（中途模拟器意外退出，重启后状态保留并完成，见 incident） |
| B07 断网缓存播放 | **PASS** | airplane_mode_on=1 下第5章播放 playing、进度 2/12→4/12 前进；mock 统计保持 21 不变（无新请求）；之后关飞行模式 |

## 4. 事故与不确定项

- `logs/android-tests/batch4/incident-emulator-exit-20261215.md`：B06 中途 emulator/qemu 进程意外消失（21:46:57 左右），`adb devices` 空；用 start-emulator.ps1 重启成功，应用数据与 idle 队列状态完整，继续 B06 成功。原因未定，不归因为应用缺陷。
- 为让通知栏 action 出现，A08 前用 `adb shell pm grant cn.qinggu.tts.mocktest android.permission.POST_NOTIFICATIONS`（默认 granted=false）授予通知权限，属测试环境设置。
- 未完成/未执行仍包括：A01–A15、B01–B12 的其余项、P1 十条、C01–C06、真实 MiMo Key/真机等（沿用前报告）。
