# M1-3/M1-4 Voice Assignment and Line Correction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 M1-2 的同名角色与伪角色回生缺陷，并交付本书独立默认音色、角色页就地创建克隆音色、播放页逐句语气编辑与单句强制重合成。

**Architecture:** 保留现有 IndexedDB、VoiceCloneSheet、角色绑定、段级缓存和播放器调度。解析回填改为一对多候选解析：人工已确认的说话人优先，歧义时保守保留已有归属或旁白，不按 Map 写入顺序选角色。语气人工状态独立于 manualSpeaker；逐句编辑把该句变为不可合并的单句段，强制重合成先请求并校验新 Blob，再覆盖同一缓存键，失败时不触碰旧副本。

**Tech Stack:** TypeScript, Preact, Vitest, IndexedDB/fake-indexeddb, Vite, Capacitor 8.

---

## File map

- Modify `src/types/models.ts`: add independent manual directing state to `ScriptLine`.
- Modify `src/core/aiService.ts`: filter placeholder characters and resolve ambiguous speaker names without last-write-wins; preserve manual directing.
- Modify `src/state/store.ts`: book default voice setters, safe character creation during annotation, and line directing persistence.
- Modify `src/storage/db.ts` only if a book-level default voice update helper is needed.
- Modify `src/core/characterBinding.ts`: keep book default voice precedence and safe fallback semantics.
- Modify `src/components/CharacterSheet.tsx`: reuse `VoiceCloneSheet` in nested create flow and return the new voice id to the character draft.
- Modify `src/pages/BookDetailPage.tsx`: expose book default voice selector, preview, create voice, and reset-to-global controls.
- Modify `src/pages/PlayerPage.tsx`: add line badges, cache status, and line correction modal.
- Modify `src/state/player.ts`: expose forced single-segment synthesis/replacement and invalidate only the edited line’s segment.
- Modify `src/styles/global.css`: improve dark-theme helper text contrast, collapsible preview styles, line correction styles, and touch targets.
- Modify `tests/aiService.test.ts`: regression tests for ambiguous names, manual directing protection, placeholder filtering.
- Modify `tests/characterDisambiguation.test.ts`: exact same-name rerun and crowd placeholder revival regression.
- Add or modify `tests/characterBinding.test.ts`: book default voice isolation and deletion fallback.
- Add or modify `tests/playerAudioRecovery.test.ts`: forced synthesis bypasses cache and failed replacement keeps old cache.
- Add `tests/m1LineCorrection.test.ts` if the player API needs a focused pure/service test.

## Task 1: Character parsing regressions

- [ ] Write failing tests for two distinct IDs with the same name. The result must preserve each existing line’s speaker when the model returns the same ambiguous name twice; a line with no existing candidate must resolve to narrator and must not create a new profile solely from the ambiguous label.
- [ ] Write failing test for `characters:[{name:'未知角色'}]` and `lines:[{speaker:'人群'}]` after crowd was manually assigned to narrator. The placeholder character and speaker must not be re-created, and manual narrator line must remain unchanged.
- [ ] Run focused Vitest tests and confirm the failures are caused by last-write-wins and unconditional `ensureCharacter`.
- [ ] Implement a `NameToIds` candidate map and a pure candidate resolver. Match exact name and aliases to all profile ids; if one candidate exists use it; if multiple candidates exist prefer the current line speaker when it is in the candidates, otherwise retain the current speaker only when it is a known character, and otherwise return narrator without creating a character.
- [ ] Filter `UNKNOWN_SPEAKER_LABELS` in both normalized `characters` and `lines`. Treat model-only names that have no unambiguous line evidence as non-creatable placeholders. Keep user-created zero-sentence profiles because they are not model-created in the current annotation transaction.
- [ ] Preserve `manualDirecting`, `styleTag`, `inlineTag`, and `directingHint` when a line is manually protected; update tags only when `manualDirecting` is false.
- [ ] Run focused tests, then the full AI and disambiguation suites.
- [ ] Commit as `fix: preserve ambiguous character assignments during reparse`.

## Task 2: Book-scoped default voice and safe fallback

- [ ] Add failing tests that create two books with different `defaultClonedVoiceId` values, resolve single-voice lines, switch global default, and verify each book still resolves to its own voice. Add deletion fallback test for missing book default.
- [ ] Add store/db helper that updates only the active book’s `defaultClonedVoiceId` and reads the latest book row before writing, preserving progress and pending reparse fields.
- [ ] Add `setBookDefaultClonedVoice` and `clearBookDefaultVoice` store actions; clear invalid/deleted voice ids automatically when resolving and persist the cleanup only for that book.
- [ ] Add book page controls: clone voice select with book-local value, preview button using existing MiMo/system preview path, `+ 新建音色`, and `恢复跟随全局`. Display the active fallback source when the local voice is missing.
- [ ] Keep `resolveVoiceForLine` precedence: single mode local book clone, global clone, narrator binding; multi mode explicit character, narrator/default fallback. Never write a global setting when changing the book control.
- [ ] Run binding/store/page type checks and focused tests.
- [ ] Commit as `feat: add book-scoped default voice controls`.

## Task 3: In-place clone creation from character editor

- [ ] Add a failing component/state test for opening VoiceCloneSheet from CharacterSheet, cancelling without losing draft, then saving and receiving the new voice id selected in the character draft.
- [ ] Extend `VoiceCloneSheet` with an optional `onSaved(voice: ClonedVoice)` callback; invoke it after `saveClonedVoice` and before closing.
- [ ] In `CharacterSheet`, keep draft state while mounting the nested sheet. On save, set engine to `mimo_clone`, set the new clonedVoiceId, close nested sheet, and keep all other draft fields untouched. On cancel, only close nested sheet.
- [ ] Add the requested `+ 就地创建克隆音色` action under the clone selector; reuse the existing VoiceCloneSheet recording/upload flow.
- [ ] Run component/type tests and verify the existing Settings voice flow remains unchanged.
- [ ] Commit as `feat: create clone voices from character editor`.

## Task 4: Line correction data and cache service

- [ ] Add failing tests for `manualDirecting`: editing a line sets the flag even when tags are cleared; a later AI annotation does not change tags/hint/inlineTag; speaker-only edits do not set the directing flag.
- [ ] Add a store action `saveLineDirecting(chapterId, lineId, patch)` that persists speaker/styleTag/inlineTag/directingHint, sets `manualDirecting` only for directing edits, and sets `manualSpeaker` only for speaker edits. Empty strings are stored as explicit clears where needed and removed only at the serialization boundary if appropriate.
- [ ] Add a pure helper in `src/state/player.ts` or a focused core module to force a segment to one line, compute its normal cache key, synthesize with `priority:'realtime'`, validate the returned audio Blob/bytes, then write the cache entry. Do not delete the old entry before successful validation. Use a unique in-flight key for the forced request but write the normal key after success, so the request bypasses cache while subsequent playback uses the normal key.
- [ ] Add a test where an existing valid old cache remains after synthesis rejection or invalid bytes; add a success test where a new valid entry replaces it and only the edited line is marked non-mergeable.
- [ ] Ensure native cache is not blindly deleted during replacement; IndexedDB becomes the authoritative new entry and native stale data is handled by the existing source lookup/fallback rules. Do not clear the chapter cache.
- [ ] Run the focused cache/player tests and full player tests.

## Task 5: Player correction UI

- [ ] Add failing render/state tests or focused helper tests for line badges and correction patch values.
- [ ] In `PlayerPage`, show styleTag, inlineTag, and a real cache status per line. Cache lookup is asynchronous and must be keyed with the resolved segment/line key; pending status must not claim cached.
- [ ] Add a per-line more button opening a correction modal with speaker select, emotion input/chips, action input/chips, director hint, preview, clear directing, and `保存并重新合成`. Speaker changes and directing changes call separate store paths.
- [ ] Preview uses a forced single-line request and does not overwrite the cache. Save warns that online synthesis consumes API quota, preserves the old audio until the new one validates, updates the chapter, reloads the current chapter without resetting the line, and resumes playback if it was active.
- [ ] Keep merged segments intact for untouched lines; any saved directing tag forces the edited line to a single segment through existing coalescing rules. A cleared directing edit remains manually protected, so a later AI pass cannot repopulate it.
- [ ] Run UI/type tests and manually exercise dark/light and 390x844 layouts.
- [ ] Commit as `feat: add per-line directing correction and resynthesis`.

## Task 6: M1 visual polish and verification

- [ ] Raise helper text from low-contrast muted tokens to the existing secondary token where it carries role/voice/chapter meaning; retain token-based colors.
- [ ] Make disambiguation examples collapsed by default with one example per side and a `查看更多原句` toggle; preserve full examples when expanded.
- [ ] Verify all primary controls are at least 40px high and there is no horizontal overflow at 390x844.
- [ ] Run `npx tsc --noEmit`, `npm test`, `npm run build`, `git diff --check`.
- [ ] If frontend-only build output is required for browser evidence, use the existing local dev/build path; do not claim Android build or device validation.
- [ ] Review `git diff`, confirm no push, no real API key, no phone data, and report pass/fail/unverified separately.
