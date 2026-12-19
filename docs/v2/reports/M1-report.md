# 轻咕听书 V2.0 · M1 阶段交付报告

- 里程碑：M1（设置页面二级菜单、主题管理与工程就绪）
- 分支：`codex/v2-development`
- 日期：2026-12-19
- 状态口径：`PASS | FAIL | PARTIAL | NOT RUN | BLOCKED`

## 1. 本阶段完成内容

- 设置页由 1,956 行单页重构为「设置一级首页 + 7 组二级独立页面」`src/pages/settings/*`：
  `voices`（音色与配音）、`models`（模型与服务）、`playback`（阅读与播放）、`parsing`（小说解析）、
  `appearance`（外观与主题）、`storage`（存储与数据）、`about`（关于与诊断）。
- 新增轻量路由栈 `src/state/settingsRouter.ts`（`settingsStackStore`、`pushSettingsRoute` / `popSettingsRoute` /
  `resetSettingsRoutes`、`rememberSettingsScroll` / `restoreSettingsScroll`、`settingsDirty` 未保存草稿标记）。
  进入子页前记录 `.main-area` 的 `scrollTop`，返回后 `requestAnimationFrame` 恢复；切换设置子页不卸载 App 级播放器、
  AI 解析与闲时缓存状态。
- 首页 7 组入口行：图标 + 标题 + 实时摘要 + 箭头（`data-settings-group`），行高 ≥ 60px，按钮触控高度 44–48px。
- 新增 `src/pages/settings/SettingsSubPage.tsx` 通用二级页脚手架（返回入口、滚动记忆恢复、未保存确认）。
- 外观与主题二级页：主题模式「跟随系统 / 浅色 / 深色」（`prefers-color-scheme` 监听）+ 即时小卡片预览；
  字体（无衬线/宋体）+ 4 档字号；阅读行间距 3 档（紧凑 `1.55` / 标准 `1.75` / 宽松 `2.0`）；
  「恢复默认外观」；`<html data-line-height>` 驱动 `tokens.css` 的 `--lh-body`。
- 新增 `src/state/androidBack.ts`：`window.__qgHandleAndroidBack()` 返回键桥、返回优先级
  「模态弹窗 → 设置路由栈（未保存草稿先确认）→ 非书架 Tab 回书架 → 返回 false 交给系统 moveTaskToBack」。
- `MainActivity.java` 接入 `OnBackPressedCallback` → `evaluateJavascript(window.__qgHandleAndroidBack())`，
  false 时 `moveTaskToBack(true)`（不杀播放/解析/闲时缓存）。
- `android/app/build.gradle` 新增 `v2Preview` 变体（`applicationIdSuffix ".v2preview"` → `cn.qinggu.tts.v2preview`，
  `versionNameSuffix "-v2preview"`，`initWith debug` 复用 `qingguTest` 固定签名，无测试 CA、无 MockTestFaultPlugin）。
- `.github/workflows/build-android-apk.yml`：`push.branches` 补充 `'codex/**'`（`MAKE_RELEASE` 仍只在 master 为 true）；
  构建 `assembleV2Preview`；`verify_apk` 增补 v2Preview 包名/签名/权限白名单/无测试 CA/DEX 隔离断言；
  新增 v2Preview artifact 上传。`tests/android/verify_build_apks.py` 同步支持 v2preview 断言。

## 2. 实际修改文件

- 新增：`src/state/settingsRouter.ts`、`src/state/androidBack.ts`、`src/pages/settings/SettingsSubPage.tsx`、
  `src/pages/settings/SettingsHomePage.tsx`、`src/pages/settings/settingsGroups.ts`、
  `src/pages/settings/AppearanceSettingsPage.tsx`、`src/pages/settings/PlaybackSettingsPage.tsx`、
  `src/pages/settings/ParsingSettingsPage.tsx`
- 修改：`src/pages/SettingsPage.tsx`（按路由渲染 7 组二级页面，原 9 张卡片按路由条件挂载）、
  `src/app.tsx`（Android 返回 handler 注册 + 离开设置 Tab 重置路由）、`src/state/store.ts`（appearance 应用 + 系统主题监听）、
  `src/storage/settings.ts`（AppearanceSettings / themeMode / lineHeightScale 与旧字段同步迁移）、
  `src/styles/tokens.css`、`src/styles/global.css`、`src/types/models.ts`、
  `android/app/src/main/java/cn/qinggu/tts/MainActivity.java`、`android/app/build.gradle`、
  `.github/workflows/build-android-apk.yml`、`tests/android/verify_build_apks.py`
- 新增测试：`tests/v2SettingsRouter.test.ts`（9）、`tests/v2Appearance.test.ts`（6）、`tests/v2AndroidBack.test.ts`（3）

## 3. 设计决策

- 不引入 react-router：以 `createStore<SettingsRoute[]>` 纯 signal 栈 + `useSettingsStack()` hook 实现（零新增依赖）。
- `AppSettings.appearance` 为 V2.0 正式字段；保留旧 `theme/readingFont/fontScale` 顶层字段并双向兼容
  （旧 localStorage 无 appearance 时由旧字段生成 themeMode，保证 V1.0 升级无感）。
- `themeMode: 'system'` 通过 `window.matchMedia('(prefers-color-scheme: dark)')` 的 change 监听实时更新 `data-theme`；
  顶部快捷切换在 system 下显式切换到对立明暗态（把 themeMode 落为具体值）。
- 旧设置卡片块以路由门控保留（`legacyRouteId` 字符串宽化避免 TS 窄化报错），保证 V1.0 全部设置能力不丢；
  appearance/playback/parsing 使用新的二级页面组件。

## 4. 新增数据结构及迁移影响

- 新增 `AppearanceSettings { themeMode: 'system'|'light'|'dark'; readingFont; fontScale; lineHeightScale }`
  并作为 `AppSettings.appearance` 加入 `DEFAULT_SETTINGS`；新增 `ThemeMode` `LineHeightScale` 类型。
- 迁移：`loadSettings` 检测旧存储无 `appearance` → 用旧 `theme/readingFont/fontScale` 生成
  （不改变用户已选明暗），新增 `lineHeightScale: 'standard'`。无 IndexedDB 变更。

## 5. 新增依赖及体积变化

- 新增运行时依赖：**无**（0 个 npm 依赖）。
- `npm run build` 产物：`dist/assets/index-*.js` 162.62 kB（gzip 56.58 kB）、CSS 55.00 kB（gzip 9.90 kB）。

## 6. 自动化测试结果

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | PASS（0 error） |
| `npm run typecheck` | PASS |
| `npm test` | PASS：49 files / 610 tests（基线 46/592 + 新增 3 files / 18 tests） |
| `npm run build` | PASS |
| `npx cap sync android` | PASS（无有效 diff） |
| `git diff --check` | PASS（无输出） |

## 7. 浏览器测试结果

- Chromium headless 390×844：`PASS` — 设置一级首页 7 组入口（`voices/models/playback/parsing/appearance/storage/about`），
  进入「外观与主题」标题正确、主题 3 选项切换后 `document.documentElement.dataset.theme` 分别 `light`/`dark`/`light`（system 无暗色偏好时解析 light）、
  行间距 3 档写入 `data-lineHeight=relaxed`、返回按钮回一级首页、「阅读与播放」页可达；**console errors = 0**。
  证据：`logs/v2-m1-browser-result.json`、截图 `logs/v2-m1-settings-home.png`、`logs/v2-m1-appearance.png`。
- 未做真实 Android WebView/模拟器实测（见 8、9）。

## 8. 模拟器测试结果

- `NOT RUN`：未启动隔离模拟器（本机无 Android SDK 约束，且本轮未推 CI）。

## 9. 真机测试结果

- `NOT RUN`：无连接小米 14 真机，未以模拟器冒充。

## 10. 真实 API 调用数量及费用情况

- 0 次真实 API 调用，费用 0 元（仅本地静态/单测/浏览器静态渲染）。

## 11. 尚未完成项目

- V204（设置二级菜单返回 + Android 返回键不中断播放）模拟器实测：`NOT RUN`。
- 含 v2Preview 的云端构建与 APK 校验：`NOT RUN`（未推送）。
- M2–M4 全部待后续里程碑。

## 12. 存在的问题及风险

- `MainActivity.java` 新增 OnBackPressedCallback 仅静态审查，**未在云端 Gradle 编译**（本地无 Android SDK），
  需下一次 CI 构建确认可编译；不确认前不宣称 Android 返回键真机通过。
- Chromium system 主题仅验证了“无系统暗色偏好→light”分支；有暗色偏好需 emulated media 覆盖（未强制）。
- 旧设置的大文件 `SettingsPage.tsx` 仍保留全部旧状态与卡片 JSX（按路由门控），后续里程碑 M2 会进一步收口。

## 13. Git 提交编号

- 代码提交：`662f87a7c1f29a78dcde4f08ebffddfcbca5e789`
  `feat(v2-m1): split settings into secondary pages, add theme modes and Android back handling`
- 本报告提交紧随其后（见 `git log`）。

## 14. 云端构建编号

- `NOT RUN`：本阶段未 push 到远端，未触发 GitHub Actions。

## 15. 下一阶段计划

- M2：统一模型供应商（ModelProviderConfig / ModelEndpointSpec）、API Key/URL 防误触状态机、
  Android Keystore `SecureCredentialPlugin`、IndexedDB v1→v2 迁移与 Keystore 凭据升迁、用量与费用统计页。
