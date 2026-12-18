/**
 * 模糊人物消歧弹窗（M1-2，对应原始规格书 §3.4）
 *
 * 集中展示全书疑似重复角色、别名冲突与低频碎片：
 * - 展示检测依据、原句预览与关联角色对比
 * - 支持「保持独立」「合并到指定角色」「归入旁白」
 * - 合并与归旁白前强制展示跨章受影响台词句数并二次确认，绝不自动合并仅同名/同姓角色
 */

import { useMemo, useState } from 'preact/hooks';
import type { CharacterProfile } from '../types/models';
import {
  detectDisambiguationCandidates,
  previewDisambiguationImpact,
  type DisambiguationCandidate,
  type DisambiguationKind,
} from '../core/characterDisambiguation';
import { speakerColorVar } from '../core/characterBinding';
import {
  confirmCharacterIndependent,
  mergeCharacters,
  reassignCharacterToNarrator,
  showToast,
  useAppStore,
} from '../state/store';
import { ConfirmDialog } from './Overlay';
import { CheckIcon, ChevronRightIcon, SparklesIcon } from './icons';

interface CharacterDisambiguationModalProps {
  open: boolean;
  onClose: () => void;
  /** 复用父页面已计算的消歧候选，避免打开弹窗时重复全书扫描 */
  candidates?: readonly DisambiguationCandidate[];
}

const INITIAL_CANDIDATE_BATCH = 30;
const INITIAL_PICKER_BATCH = 40;

type PendingAction =
  | {
      type: 'merge';
      source: CharacterProfile;
      target: CharacterProfile;
      affectedLineCount: number;
      affectedChapterCount: number;
      chapterTitles: string[];
    }
  | {
      type: 'narrator';
      source: CharacterProfile;
      affectedLineCount: number;
      affectedChapterCount: number;
      chapterTitles: string[];
    };

const GENDER_LABEL: Record<NonNullable<CharacterProfile['gender']>, string> = {
  male: '男',
  female: '女',
  child: '童声',
  neutral: '中性',
};

const AGE_LABEL: Record<NonNullable<CharacterProfile['ageGroup']>, string> = {
  child: '童年',
  teen: '少年',
  youth: '青年',
  middle: '中年',
  elder: '老年',
};

export function CharacterDisambiguationModal({
  open,
  onClose,
  candidates: externalCandidates,
}: CharacterDisambiguationModalProps) {
  const book = useAppStore((state) => state.activeBook);
  const chapters = useAppStore((state) => state.activeChapters);
  const characters = useAppStore((state) => state.characters);
  const clonedVoices = useAppStore((state) => state.clonedVoices);

  const [filter, setFilter] = useState<'all' | DisambiguationKind>('all');
  const [targetSelections, setTargetSelections] = useState<Record<string, string>>({});
  const [expandedExamples, setExpandedExamples] = useState<Record<string, boolean>>({});
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_CANDIDATE_BATCH);
  const [pickingCandidateId, setPickingCandidateId] = useState<string | null>(null);
  const [pickerQuery, setPickerQuery] = useState('');
  const [pickerLimit, setPickerLimit] = useState(INITIAL_PICKER_BATCH);

  // 弹窗关闭时绝不执行重复消歧计算；父页面传入候选时直接复用
  const candidates = useMemo(() => {
    if (!open) return [];
    if (externalCandidates) return externalCandidates;
    return detectDisambiguationCandidates(characters, chapters);
  }, [open, externalCandidates, characters, chapters]);

  const charById = useMemo(
    () => (open ? new Map(characters.map((c) => [c.id, c])) : new Map<string, CharacterProfile>()),
    [open, characters],
  );
  const nonNarrators = useMemo(
    () => (open ? characters.filter((c) => !c.isNarrator) : []),
    [open, characters],
  );
  const clonedVoiceNameById = useMemo(
    () => (open ? new Map(clonedVoices.map((v) => [v.id, v.name])) : new Map<string, string>()),
    [open, clonedVoices],
  );

  const counts = useMemo(() => {
    const map: Record<DisambiguationKind, number> = {
      alias_conflict: 0,
      suspected_duplicate: 0,
      low_frequency: 0,
    };
    for (const c of candidates) map[c.kind] += 1;
    return map;
  }, [candidates]);

  const visibleCandidates = useMemo(
    () => (filter === 'all' ? candidates : candidates.filter((c) => c.kind === filter)),
    [candidates, filter],
  );

  const pickingCandidate = useMemo(
    () => (pickingCandidateId ? candidates.find((c) => c.id === pickingCandidateId) ?? null : null),
    [pickingCandidateId, candidates],
  );

  const pickerFilteredTargets = useMemo(() => {
    if (!pickingCandidate) return [];
    const primaryId = pickingCandidate.primaryCharacterId;
    const q = pickerQuery.trim().toLowerCase();
    const list: CharacterProfile[] = [];
    for (const c of nonNarrators) {
      if (c.id === primaryId) continue;
      if (q) {
        const hitName = c.name.toLowerCase().includes(q);
        const hitAlias = c.aliases.some((a) => a.toLowerCase().includes(q));
        if (!hitName && !hitAlias) continue;
      }
      list.push(c);
    }
    return list;
  }, [pickingCandidate, nonNarrators, pickerQuery]);

  if (!open || !book) return null;

  const voiceBrief = (character: CharacterProfile): string => {
    if (character.engine === 'mimo_clone') {
      const name = character.clonedVoiceId ? clonedVoiceNameById.get(character.clonedVoiceId) : undefined;
      return name ? `克隆·${name}` : '克隆·未绑';
    }
    if (character.engine === 'mimo_preset') return `预置·${character.presetVoice ?? '默认'}`;
    if (character.engine === 'mimo_design') return '捏声';
    if (character.engine === 'custom_tts') return '自定义';
    return '离线';
  };

  const profileMeta = (character: CharacterProfile): string => {
    const parts: string[] = [];
    if (character.gender) parts.push(GENDER_LABEL[character.gender]);
    if (character.ageGroup) parts.push(AGE_LABEL[character.ageGroup]);
    parts.push(voiceBrief(character));
    return parts.join(' · ');
  };

  const resolveMergeTargetId = (candidate: DisambiguationCandidate): string => {
    const selected = targetSelections[candidate.id];
    if (selected && selected !== candidate.primaryCharacterId && charById.has(selected)) {
      return selected;
    }
    if (
      candidate.suggestedTargetId &&
      candidate.suggestedTargetId !== candidate.primaryCharacterId &&
      charById.has(candidate.suggestedTargetId)
    ) {
      return candidate.suggestedTargetId;
    }
    const fallback = nonNarrators.find((c) => c.id !== candidate.primaryCharacterId);
    return fallback?.id ?? '';
  };

  const handleKeepIndependent = async (candidate: DisambiguationCandidate): Promise<void> => {
    if (busy) return;
    const primary = charById.get(candidate.primaryCharacterId);
    if (!primary) return;
    const related = candidate.relatedCharacterId ? charById.get(candidate.relatedCharacterId) : undefined;
    setBusy(true);
    try {
      await confirmCharacterIndependent(primary.id, related?.id);
      showToast(
        related
          ? `已确认「${primary.name}」与「${related.name}」保持独立`
          : `已确认「${primary.name}」保持独立`,
        'success',
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存独立状态失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const requestMerge = (candidate: DisambiguationCandidate): void => {
    const source = charById.get(candidate.primaryCharacterId);
    const targetId = resolveMergeTargetId(candidate);
    const target = targetId ? charById.get(targetId) : undefined;
    if (!source || !target || source.id === target.id) {
      showToast('请选择要合并到的目标角色', 'error');
      return;
    }
    const impact = previewDisambiguationImpact(chapters, source.id);
    setPendingAction({
      type: 'merge',
      source,
      target,
      ...impact,
    });
  };

  const requestNarrator = (candidate: DisambiguationCandidate): void => {
    const source = charById.get(candidate.primaryCharacterId);
    if (!source) return;
    const impact = previewDisambiguationImpact(chapters, source.id);
    setPendingAction({
      type: 'narrator',
      source,
      ...impact,
    });
  };

  const executePendingAction = async (): Promise<void> => {
    if (!pendingAction || busy) return;
    const action = pendingAction;
    setPendingAction(null);
    setBusy(true);
    try {
      if (action.type === 'merge') {
        const moved = await mergeCharacters(action.target.id, [action.source.id]);
        showToast(
          `已将「${action.source.name}」合并至「${action.target.name}」，跨章改派 ${moved} 句台词`,
          'success',
        );
      } else {
        const moved = await reassignCharacterToNarrator(action.source.id);
        showToast(`已将「${action.source.name}」归入旁白，改派 ${moved} 句台词`, 'success');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '消歧处理失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const kindChipClass = (kind: DisambiguationKind): string => {
    if (kind === 'alias_conflict') return 'chip chip--warn';
    if (kind === 'suspected_duplicate') return 'chip chip--accent';
    return 'chip';
  };

  return (
    <>
      <div class="scrim scrim--bottom" role="presentation" onClick={onClose}>
        <div
          class="sheet sheet--tall disambig-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="模糊人物消歧"
          onClick={(event) => event.stopPropagation()}
        >
          <span class="sheet__handle" />
          <div class="disambig-head">
            <div>
              <h2 class="sheet__title">模糊人物消歧</h2>
              <p class="sheet__hint" style={{ marginTop: '4px' }}>
                {candidates.length > 0
                  ? `《${book.title}》发现 ${candidates.length} 项待核对角色；所有操作均需手动确认，系统绝不自动合并同名人物。`
                  : `《${book.title}》当前没有待处理的模糊人物，所有角色均已清晰区分。`}
              </p>
            </div>
          </div>

          {candidates.length > 0 ? (
            <div class="pill-row disambig-filters" role="tablist" aria-label="消歧类别筛选">
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'all'}
                class={`pill${filter === 'all' ? ' is-active' : ''}`}
                onClick={() => {
                  setFilter('all');
                  setVisibleLimit(INITIAL_CANDIDATE_BATCH);
                }}
              >
                全部 ({candidates.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'alias_conflict'}
                class={`pill${filter === 'alias_conflict' ? ' is-active' : ''}`}
                onClick={() => {
                  setFilter('alias_conflict');
                  setVisibleLimit(INITIAL_CANDIDATE_BATCH);
                }}
              >
                别名冲突 ({counts.alias_conflict})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'suspected_duplicate'}
                class={`pill${filter === 'suspected_duplicate' ? ' is-active' : ''}`}
                onClick={() => {
                  setFilter('suspected_duplicate');
                  setVisibleLimit(INITIAL_CANDIDATE_BATCH);
                }}
              >
                疑似重复 ({counts.suspected_duplicate})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'low_frequency'}
                class={`pill${filter === 'low_frequency' ? ' is-active' : ''}`}
                onClick={() => {
                  setFilter('low_frequency');
                  setVisibleLimit(INITIAL_CANDIDATE_BATCH);
                }}
              >
                低频碎片 ({counts.low_frequency})
              </button>
            </div>
          ) : null}

          <div class="sheet__scroll">
            {visibleCandidates.length === 0 ? (
              <div class="disambig-empty">
                <span class="disambig-empty__icon" aria-hidden="true">
                  <CheckIcon size={24} />
                </span>
                <p class="disambig-empty__title">
                  {candidates.length === 0 ? '全部模糊人物已处理完成' : '该分类下暂无待处理项'}
                </p>
                <p class="sheet__hint">
                  已确认「保持独立」的角色以及合并/归旁白后的台词归属，在重启与后续 AI 重新解析时均会自动保留。
                </p>
              </div>
            ) : (
              <div class="disambig-list">
                {visibleCandidates.slice(0, visibleLimit).map((candidate) => {
                  const primary = charById.get(candidate.primaryCharacterId);
                  if (!primary) return null;
                  const related = candidate.relatedCharacterId
                    ? charById.get(candidate.relatedCharacterId)
                    : undefined;
                  const hasMergeTarget = nonNarrators.length > 1;
                  const selectedTargetId = resolveMergeTargetId(candidate);
                  const selectedTarget = selectedTargetId ? charById.get(selectedTargetId) : undefined;
                  const showAllExamples = Boolean(expandedExamples[candidate.id]);
                  const primaryExamples = showAllExamples
                    ? candidate.examples
                    : candidate.examples.slice(0, 1);
                  const relatedExamples = candidate.relatedExamples
                    ? showAllExamples
                      ? candidate.relatedExamples
                      : candidate.relatedExamples.slice(0, 1)
                    : [];
                  const hasMoreExamples =
                    candidate.examples.length > 1 || (candidate.relatedExamples?.length ?? 0) > 1;

                  return (
                    <article
                      key={candidate.id}
                      class="disambig-card"
                      data-candidate-kind={candidate.kind}
                      data-character-name={primary.name}
                    >
                      <div class="disambig-card__top">
                        <div
                          class="disambig-card__identity"
                          style={{ '--char-color': speakerColorVar(primary.colorIndex) }}
                        >
                          <span class="character-avatar">{primary.name.charAt(0)}</span>
                          <div class="disambig-card__title-wrap">
                            <div class="disambig-card__name-row">
                              <strong class="character-name">{primary.name}</strong>
                              <span class={kindChipClass(candidate.kind)}>{candidate.kindLabel}</span>
                            </div>
                            <span class="character-meta">
                              {profileMeta(primary)} · 共 {candidate.affectedLineCount} 句
                              {candidate.affectedChapterCount > 0
                                ? `（跨 ${candidate.affectedChapterCount} 章）`
                                : ''}
                            </span>
                            {primary.aliases.length > 0 ? (
                              <span class="character-meta">
                                别名：{primary.aliases.join(' / ')}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </div>

                      {related ? (
                        <div
                          class="disambig-related"
                          style={{ '--char-color': speakerColorVar(related.colorIndex) }}
                        >
                          <span class="disambig-related__label">对照角色</span>
                          <span class="disambig-related__name">{related.name}</span>
                          <span class="character-meta">
                            {profileMeta(related)} · {related.sentenceCount} 句
                          </span>
                        </div>
                      ) : null}

                      <p class="disambig-reason">
                        <SparklesIcon size={13} />
                        <span>{candidate.reason}</span>
                      </p>

                      {candidate.examples.length > 0 ? (
                        <div class="disambig-examples">
                          <span class="disambig-examples__label">「{primary.name}」原句预览</span>
                          <ul class="disambig-examples__list">
                            {primaryExamples.map((ex) => (
                              <li key={`${ex.chapterIndex}:${ex.lineIndex}`}>
                                <span class="disambig-examples__loc">
                                  第 {ex.chapterIndex + 1} 章 #{ex.lineIndex + 1}
                                </span>
                                <span class="disambig-examples__text">{ex.text}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : (
                        <p class="sheet__hint">当前章节中未找到归属该角色的台词原句。</p>
                      )}

                      {related && candidate.relatedExamples && candidate.relatedExamples.length > 0 ? (
                        <div class="disambig-examples disambig-examples--peer">
                          <span class="disambig-examples__label">「{related.name}」对照原句</span>
                          <ul class="disambig-examples__list">
                            {relatedExamples.map((ex) => (
                              <li key={`rel:${ex.chapterIndex}:${ex.lineIndex}`}>
                                <span class="disambig-examples__loc">
                                  第 {ex.chapterIndex + 1} 章 #{ex.lineIndex + 1}
                                </span>
                                <span class="disambig-examples__text">{ex.text}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}

                      {hasMoreExamples ? (
                        <button
                           type="button"
                           class="btn btn--ghost disambig-examples__toggle"
                           aria-expanded={showAllExamples}
                           onClick={() =>
                             setExpandedExamples((prev) => ({
                               ...prev,
                               [candidate.id]: !showAllExamples,
                             }))
                           }
                         >
                           {showAllExamples ? '收起原句' : '查看更多原句'}
                           {!showAllExamples ? (
                             <span class="disambig-examples__toggle-count">
                               （共 {candidate.examples.length + (candidate.relatedExamples?.length ?? 0)} 条）
                             </span>
                           ) : null}
                         </button>
                       ) : null}

                      <div class="disambig-controls">
                        {hasMergeTarget ? (
                          <div class="disambig-merge-row">
                            <button
                              type="button"
                              class="disambig-target-btn"
                              data-testid="disambig-target-picker"
                              aria-label={`选择合并「${primary.name}」的目标角色`}
                              disabled={busy}
                              onClick={() => {
                                setPickerQuery('');
                                setPickerLimit(INITIAL_PICKER_BATCH);
                                setPickingCandidateId(candidate.id);
                              }}
                            >
                              <span class="disambig-target-btn__text">
                                {selectedTarget
                                  ? `合并到：${selectedTarget.name}（${selectedTarget.sentenceCount} 句 · ${voiceBrief(selectedTarget)}）`
                                  : '选择合并目标角色…'}
                              </span>
                              <ChevronRightIcon size={14} />
                            </button>
                            <button
                              type="button"
                              class="btn btn--primary disambig-btn"
                              disabled={busy || !selectedTargetId}
                              onClick={() => requestMerge(candidate)}
                            >
                              合并角色
                            </button>
                          </div>
                        ) : null}

                        <div class="disambig-action-row">
                          <button
                            type="button"
                            class="btn btn--ghost disambig-btn"
                            disabled={busy}
                            onClick={() => void handleKeepIndependent(candidate)}
                          >
                            保持独立
                          </button>
                          <button
                            type="button"
                            class="btn btn--ghost disambig-btn disambig-btn--narrator"
                            disabled={busy}
                            onClick={() => requestNarrator(candidate)}
                          >
                            归入旁白（{candidate.affectedLineCount} 句）
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
                {visibleCandidates.length > visibleLimit ? (
                  <button
                    type="button"
                    class="btn btn--ghost btn--block"
                    onClick={() => setVisibleLimit((prev) => prev + INITIAL_CANDIDATE_BATCH)}
                  >
                    加载更多候选（已显示 {visibleLimit} / {visibleCandidates.length}）
                  </button>
                ) : null}
              </div>
            )}
          </div>

          <div class="sheet__footer">
            <button type="button" class="btn btn--primary" onClick={onClose}>
              完成
            </button>
          </div>
        </div>
      </div>

      {pickingCandidate ? (
        <div
          class="scrim scrim--bottom"
          role="presentation"
          onClick={() => setPickingCandidateId(null)}
        >
          <div
            class="sheet disambig-picker-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="选择合并目标角色"
            onClick={(event) => event.stopPropagation()}
          >
            <span class="sheet__handle" />
            <h3 class="sheet__title">
              将「{charById.get(pickingCandidate.primaryCharacterId)?.name ?? ''}」合并到
            </h3>
            <div class="disambig-picker-search">
              <input
                type="search"
                class="text-input"
                aria-label="搜索目标角色"
                placeholder="搜索角色名或别名…"
                value={pickerQuery}
                onInput={(event) => {
                  setPickerQuery(event.currentTarget.value);
                  setPickerLimit(INITIAL_PICKER_BATCH);
                }}
              />
            </div>
            <div class="sheet__scroll disambig-picker-list">
              {pickerFilteredTargets.length === 0 ? (
                <p class="sheet__hint">未找到匹配的目标角色。</p>
              ) : (
                <>
                  {pickerFilteredTargets.slice(0, pickerLimit).map((target) => {
                    const isSelected = resolveMergeTargetId(pickingCandidate) === target.id;
                    return (
                      <button
                        key={target.id}
                        type="button"
                        class={`disambig-picker-item${isSelected ? ' is-selected' : ''}`}
                        onClick={() => {
                          setTargetSelections((prev) => ({
                            ...prev,
                            [pickingCandidate.id]: target.id,
                          }));
                          setPickingCandidateId(null);
                        }}
                      >
                        <span class="disambig-picker-item__main">
                          <strong>{target.name}</strong>
                          <span class="character-meta">
                            {target.sentenceCount} 句 · {voiceBrief(target)}
                            {target.aliases.length > 0 ? ` · 别名：${target.aliases.slice(0, 3).join('/')}` : ''}
                          </span>
                        </span>
                        {isSelected ? <CheckIcon size={15} /> : null}
                      </button>
                    );
                  })}
                  {pickerFilteredTargets.length > pickerLimit ? (
                    <button
                      type="button"
                      class="btn btn--ghost btn--block"
                      onClick={() => setPickerLimit((prev) => prev + INITIAL_PICKER_BATCH)}
                    >
                      显示更多角色（已显示 {pickerLimit} / {pickerFilteredTargets.length}）
                    </button>
                  ) : null}
                </>
              )}
            </div>
            <div class="sheet__footer">
              <button
                type="button"
                class="btn btn--ghost"
                onClick={() => setPickingCandidateId(null)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {pendingAction ? (
        <ConfirmDialog
          title={
            pendingAction.type === 'merge'
              ? `合并「${pendingAction.source.name}」到「${pendingAction.target.name}」？`
              : `将「${pendingAction.source.name}」归入旁白？`
          }
          danger={pendingAction.type === 'narrator'}
          confirmText={pendingAction.type === 'merge' ? '确认合并' : '确认归入旁白'}
          onConfirm={() => void executePendingAction()}
          onCancel={() => setPendingAction(null)}
        >
          {pendingAction.type === 'merge' ? (
            <div class="disambig-confirm-body">
              <p>
                将把「{pendingAction.source.name}」的{' '}
                <strong>{pendingAction.affectedLineCount} 句</strong>台词（跨{' '}
                <strong>{pendingAction.affectedChapterCount} 章</strong>）统一改派给「
                {pendingAction.target.name}」，并自动把「{pendingAction.source.name}」收入其别名。
              </p>
              {pendingAction.chapterTitles.length > 0 ? (
                <p class="disambig-confirm-chapters">
                  涉及章节：{pendingAction.chapterTitles.slice(0, 4).join('、')}
                  {pendingAction.chapterTitles.length > 4
                    ? ` 等 ${pendingAction.chapterTitles.length} 章`
                    : ''}
                </p>
              ) : null}
              <p>
                「{pendingAction.target.name}」原有的音色与场景绑定不受影响，改派结果将在重启与后续重新解析时保留。
              </p>
            </div>
          ) : (
            <div class="disambig-confirm-body">
              <p>
                将删除角色「{pendingAction.source.name}」，并将其{' '}
                <strong>{pendingAction.affectedLineCount} 句</strong>台词（跨{' '}
                <strong>{pendingAction.affectedChapterCount} 章</strong>）归入「旁白」。
              </p>
              {pendingAction.chapterTitles.length > 0 ? (
                <p class="disambig-confirm-chapters">
                  涉及章节：{pendingAction.chapterTitles.slice(0, 4).join('、')}
                  {pendingAction.chapterTitles.length > 4
                    ? ` 等 ${pendingAction.chapterTitles.length} 章`
                    : ''}
                </p>
              ) : null}
              <p>归入旁白的台词将标记为人工确认，后续重新解析不会再把这些句子改回原碎片角色。</p>
            </div>
          )}
        </ConfirmDialog>
      ) : null}
    </>
  );
}
