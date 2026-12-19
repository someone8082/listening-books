# 轻咕听书 · QingGu TTS

轻咕听书是一款本地优先的 Android 听书工具。导入 TXT 后，可以按章节播放、解析角色、绑定音色、校正台词、缓存音频和导出章节。也可在支持的浏览器中使用网页版本。

## 安装 V1.0

从 [GitHub Releases](https://github.com/someone8082/listening-books/releases) 下载与你当前安装匹配的 APK。两个包的功能相同，都关闭了调试。

| 文件名中的标识 | Android 应用 ID | 适用情况 |
| --- | --- | --- |
| standard | `cn.qinggu.tts` | 新用户，或升级同签名的原版 |
| preview-upgrade | `cn.qinggu.tts.preview` | 已在预览版建立书库，想保留原数据并升级到正式版 |

**预览版用户请直接覆盖安装 preview-upgrade，保留原应用和数据。** 两个应用 ID 各有独立的书库、角色、设置、音色和音频缓存。安装 standard 不会迁移预览版数据。如果系统提示签名冲突或需要卸载，请取消安装，先核对包名和签名。不要清除存储。旧缓存是否可复用取决于当前文本、声音等配置。

## 使用与隐私

在书架导入 TXT，进入“本书”选择章节与配音。可使用系统语音，或在设置中配置模型服务。云端解析与合成会将相应内容提交到所选服务，可能产生费用。请只使用有权处理的文本和声音。应用禁用 Android 系统云备份，卸载前请妥善保存重要数据。

## 开发与验收

使用 Node.js 22 和锁定依赖。依次运行 `npm ci`、`npm run typecheck`、`npm test`、`npm run build` 和 `npx cap sync android`。Android APK 由 GitHub Actions 构建。V1.0 基于 [Build 35 验收记录](docs/build35-acceptance.md) 中的业务版本，正式打包使用独立递增的 Android 版本号。
