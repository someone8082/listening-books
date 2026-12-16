# Batch 4.1.1 推送前整改报告（2026-12-16）

针对 Batch 4.1 审核（`ca92f07`）指出的 P1-1 / P1-2 / P1-3 与 P2 配套整改的本地修复记录。**未 push、未触发 Build 18。**

## 1. P1-1 Java 测试非法缓存键（已修）

- `IdleCacheStoreRobolectricTest.java`：
  - 全部测试传的 `k1`/`k2` 改为合法 16 位十六进制键 `0123456789abcdef` / `fedcba9876543210`（含 `runningState()` / `legacyState()` 的 segment.cacheKey）。
  - 新增 `tinyWav()`（44B 头 + 16B PCM 的合法 WAV fixture）替换 `{1,2,3}`。
  - 新增读取断言：`audioStore.read(cacheKey)` -> `assertNotNull`、`bytes.length == wav.length`、`mimeType == audio/wav`；`isValidKey` 断言。
  - 未放宽 `NativeAudioCacheStore.SAFE_KEY_PATTERN` 生产校验。
- `NativeAudioCacheStore.put()` 新增 `detectSupportedAudioMime(bytes)` 校验（无效格式抛 `IllegalArgumentException("不支持的音频格式")`），并用实际识别 mime 归一化，符合“原生导入拒绝无效音频”。

## 2. P1-2 双缓存导入结果严格校验（已修）

`src/state/idleCache.ts` `importIndexedDbAudioToNative`：
- `importCachedAudio()` 返回必须 `stored === true`，否则记入 failures。
- 对实际 importedKeys 用 `hasNativeCachedAudioBatch(importedKeys)` 逐项复核，缺失抛「音频缓存同步复核失败」。
- 有失败时 throw；`resumeIdleCacheAsync` 不再吞掉同步错误，**不会继续 bridge.resume**。
- 错误提到「原生音频缓存存储空间不足，音频缓存同步失败；请清理空间后重试」时明确存储不足文案。
- 新增 3 条 TS 回归：stored=false、复核失败、存储不足（均断言 resume 未调用）。

## 3. P1-3 非空损坏音频回退（已修）

- `src/core/audioCache.ts` 新增 `isValidAudioBytes()` / `isValidAudioBlob()`：检查字节长度、WAV/MP3 魔数、声明 MIME 与魔数一致、WAV RIFF 长度、fmt/data chunk 完整（截断 WAV 拒绝）；`getCachedAudio` 改用 `getCachedAudioWithSource()`，IDB 无效（空、垃圾、截断）→ 自动回退原生有效条目；并新增 `getAlternateCachedAudioSource()`、`deleteIndexedDbCachedAudioOnly()`（单侧清理，不误删另一侧）。
- `src/state/player.ts` 播放调用 `audioBackend.play` 失败（非 abort）→ 记 `player.audio.decode_failed` → 换另一来源重试一次 → 成功后只清坏的单侧记录；有 `player.cache.lookup/hit/read_failed`、`player.audio.started/ended` 脱敏诊断（只含短 cacheKey/bytes/mimeType/errorKind/lineIndex/source，不含正文/base64/APIKey）。
- 新增 TS 回归：valid WAV/MP3 接受，垃圾/截断拒绝；非空垃圾 IDB→原生回退；单侧清理保留原生；模拟 `audioBackend.play` 解码失败→切原生→第二次播放成功且 IDB 坏记录被单侧清除。
- 测试 fixture：新增 `tests/audioFixtures.ts`（validWav/validMp3），并把 audioCache/inlineTag/nativeIdleCache 旧测试的任意字节改成 validWav。

## 4. P2 配套

- `logs/android-tests/batch4/B10-X/b10x-summary.json` 从原始 `*-results.json` 重算：`NOT REPRODUCED (0 corruption in 65 trials)`，增 `x04ActiveLLMTrials: [0,1,0,0,1]`、`coverageNotes`（X02 500ms、X04 2/5、健康判定仅书架）。
- `docs/b10x-data-safety-report.md` 写覆盖边界更正；`docs/android-batch4.1-report.md` 顶部状态总览更新（A13/A13-4/B12/C05-C06/克隆/ X01-X04 等）。
- `.github/workflows/build-android-apk.yml`：`mocktest_keystore` step 输出 `available`；verify 用 `HAS_MOCKTEST` 要求普通 push 必有 mockTest APK，缺失即 `exit 1`；PR 无 secrets 才 skip；debug/preview 不含 test CA 的检查独立于 mockTest 文件存在；Upload mockTest APK `if: available=='true'` 且 `if-no-files-found: error`。

## 5. 本地门禁（实际执行）

- `npx tsc --noEmit` → 0 错
- `npm test` → 29 files / 411 tests passed（原 404 + 7 新增）
- `npm run build` → ✓
- `npx cap sync android` → ✓
- `git diff --check` → clean
- 未执行：云端 `testDebugUnitTest`/Robolectric（需 push+CI）；Build 18 模拟器验收
