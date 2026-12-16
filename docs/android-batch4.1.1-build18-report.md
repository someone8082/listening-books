# Batch 4.1.1 Build 18 云端构建与模拟器验收记录（2026-12-16）

## 1. 推送与云端构建

- 分支 `feat/aooguu-clone` push: `ee2b92f..83652ae`（含 4.1.1 4 个提交）。
- 运行：GitHub Actions build run 49815244318 → **success**（lint-workflows run 49815243409 success）。
- 版本：versionCode **18** / versionName `1.0.18`（debug）/ `1.0.18-preview` / `1.0.18-mocktest`。
- 全部 job steps success：Type check、Unit tests、Android Robolectric（`robolectric tests=10 failures=0 errors=0 skipped=0 files=2`）、Build 三个 APK、Verify manifests/signing、Upload 三个 artifact。
- 下载并记录 SHA-256（`tmp/build18/`）：
  - app-debug.apk `B8BEB3EE9515B2E5ED0A72891FA8AA7572B21CF5966A34BF11D9E46D8973EEBE`
  - app-mockTest.apk `FD2354A2191180D53CDFDFBE852C1DD15F78145F8A9D9749346BFA4C14613D67`
  - app-preview.apk `D18303E91E82AFBA541B84A7C356FAD45622D38F815B9E853F32E542854AB943`
- 已把 app-mockTest.apk 安装到 emulator-5554：`versionCode=18 versionName=1.0.18-mocktest`。

## 2. Build 18 模拟器验收（已执行，部分）

| 用例 | 结果 | 证据 |
|---|---|---|
| B06-X01 预取关闭时播放交接 | **PASS** | `logs/android-tests/batch4/build18/B06-X01-prefetch-off/`：4/24时点第1章播放→自动暂停→播至第2章完结（total24）→继续缓存 24/24 复用20→ **duplicate0 identical0**。首次因12/12显示时过早暂停丢最后1条put(判无效)已重跑 |
| B06-X02 预取开启时播放交接 | **PASS** | `build18/B06-X02-prefetch-on/`：同流程，total25（含第3章预取1）→ **duplicate0 identical0** |
| B07-X01 纯原生离线播放 | **PASS** | `build18/B07-X01-native-only/`：24/24→冷重启+飞行模式→第1章→自动第2章12/12→total24无新增 |
| B06-X03 全克隆 / B06-X04 / B06-X05 | 未执行（时间） | — |
| B07-X02 / X03 / X03b / X04 | 未执行（时间） | — |
| B10-X07 / X08 | 未执行（时间） | — |

**结论（本轮截至）：Build 18 已验证 B06-X01、B06-X02 无重复合成，B07-X01 纯原生离线 24/24 PASS；其余验收项未执行，不得以 Build17 结果代替。**
