import { useEffect, useState } from 'preact/hooks';
import { NARRATOR_ID, UNKNOWN_SPEAKER_ID, type CharacterProfile, type ScriptLine } from '../types/models';

export interface LineCorrectionDraft {
  speakerId: string;
  styleTag: string;
  inlineTag: string;
  directingHint: string;
  directingTouched: boolean;
}

/**
 * 说话人 select 找不到同 id 的 CharacterProfile 时（新书未改派前旁白='narrator'、
 * 待解析对白='unknown'）的显示文案，避免下拉框空白还覆盖用户原有 speakerId。
 */
export function lineCorrectionSpeakerFallbackLabel(speakerId: string): string | undefined {
  if (speakerId === NARRATOR_ID) return '旁白';
  if (speakerId === UNKNOWN_SPEAKER_ID) return '未知说话人';
  return undefined;
}

interface LineCorrectionSheetProps {
  open: boolean;
  line: ScriptLine | null;
  characters: readonly CharacterProfile[];
  busy: 'preview' | 'save' | null;
  onPreview: (draft: LineCorrectionDraft) => void;
  onSave: (draft: LineCorrectionDraft) => void;
  onSaveOnly: (draft: LineCorrectionDraft) => void;
  onClose: () => void;
}

const STYLE_OPTIONS = ['(低沉)', '(愤怒)', '(温柔)', '(哽咽)'] as const;
const ACTION_OPTIONS = ['[轻叹]', '[轻笑]', '[停顿]'] as const;

function draftFromLine(line: ScriptLine): LineCorrectionDraft {
  return {
    speakerId: line.speakerId,
    styleTag: line.styleTag ?? '',
    inlineTag: line.inlineTag ?? '',
    directingHint: line.directingHint ?? '',
    directingTouched: false,
  };
}

export function LineCorrectionSheet({
  open,
  line,
  characters,
  busy,
  onPreview,
  onSave,
  onSaveOnly,
  onClose,
}: LineCorrectionSheetProps) {
  const [draft, setDraft] = useState<LineCorrectionDraft>(() =>
    line
      ? draftFromLine(line)
      : { speakerId: '', styleTag: '', inlineTag: '', directingHint: '', directingTouched: false },
  );

  useEffect(() => {
    if (!open || !line) return;
    setDraft(draftFromLine(line));
  }, [open, line?.id]);

  if (!open || !line) return null;

  const update = (patch: Partial<LineCorrectionDraft>): void => {
    setDraft((current) => ({ ...current, ...patch }));
  };

  const updateDirecting = (patch: Partial<LineCorrectionDraft>): void => {
    setDraft((current) => ({ ...current, ...patch, directingTouched: true }));
  };

  const toggleStyle = (value: string): void => {
    updateDirecting({ styleTag: draft.styleTag === value ? '' : value });
  };

  const toggleAction = (value: string): void => {
    updateDirecting({ inlineTag: draft.inlineTag === value ? '' : value });
  };

  const hasSpeakerOption = characters.some((character) => character.id === draft.speakerId);
  const speakerFallback = hasSpeakerOption
    ? undefined
    : lineCorrectionSpeakerFallbackLabel(draft.speakerId) ?? draft.speakerId;

  return (
    <div class="scrim" role="presentation" onClick={busy ? undefined : onClose}>
      <div
        class="modal line-correction-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={`编辑第 ${line.index + 1} 句`}
        onClick={(event) => event.stopPropagation()}
      >
        <h2 class="modal__title">编辑第 {line.index + 1} 句</h2>
        <p class="line-correction-sheet__quote">“{line.text}”</p>

        <label class="field">
          <span class="field__label">说话人</span>
          <select
            class="select-input"
            value={draft.speakerId}
            disabled={busy !== null}
            onChange={(event) => update({ speakerId: event.currentTarget.value })}
          >
            {speakerFallback ? (
              <option value={draft.speakerId}>{speakerFallback}</option>
            ) : null}
            {characters.map((character) => (
              <option key={character.id} value={character.id}>
                {character.isNarrator ? '旁白' : character.name}
              </option>
            ))}
          </select>
        </label>

        <div class="field">
          <span class="field__label">情绪风格</span>
          <div class="line-correction-sheet__chips" aria-label="情绪快捷选项">
            {STYLE_OPTIONS.map((value) => (
              <button
                key={value}
                type="button"
                class={`pill${draft.styleTag === value ? ' is-active' : ''}`}
                disabled={busy !== null}
                onClick={() => toggleStyle(value)}
              >
                {value.slice(1, -1)}
              </button>
            ))}
          </div>
          <input
            type="text"
            class="text-input"
            value={draft.styleTag}
            disabled={busy !== null}
            placeholder="例如：(克制)、(疲惫)"
            onInput={(event) => updateDirecting({ styleTag: event.currentTarget.value })}
          />
        </div>

        <div class="field">
          <span class="field__label">音频动作</span>
          <div class="line-correction-sheet__chips" aria-label="音频动作快捷选项">
            {ACTION_OPTIONS.map((value) => (
              <button
                key={value}
                type="button"
                class={`pill${draft.inlineTag === value ? ' is-active' : ''}`}
                disabled={busy !== null}
                onClick={() => toggleAction(value)}
              >
                {value.slice(1, -1)}
              </button>
            ))}
          </div>
          <input
            type="text"
            class="text-input"
            value={draft.inlineTag}
            disabled={busy !== null}
            placeholder="例如：[吸气]、[低声]"
            onInput={(event) => updateDirecting({ inlineTag: event.currentTarget.value })}
          />
        </div>

        <label class="field">
          <span class="field__label">导演提示</span>
          <textarea
            class="text-input line-correction-sheet__textarea"
            value={draft.directingHint}
            disabled={busy !== null}
            rows={3}
            placeholder="例如：压低声音，放慢语速。"
            onInput={(event) => updateDirecting({ directingHint: event.currentTarget.value })}
          />
        </label>

        <div class="line-correction-sheet__notice">
          保存并重新合成会实际消耗 TTS API 额度；试听也会发送一次新的请求，但不会写入缓存。
        </div>

        <div class="modal__actions line-correction-sheet__actions">
          <button type="button" class="btn btn--ghost btn--sm" onClick={onClose}>
            {busy !== null ? '取消等待' : '取消'}
          </button>
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            disabled={busy !== null}
            onClick={() => updateDirecting({ styleTag: '', inlineTag: '', directingHint: '' })}
          >
            清空语气
          </button>
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            disabled={busy !== null}
            onClick={() => onPreview(draft)}
          >
            {busy === 'preview' ? '试听中…' : '试听'}
          </button>
          <button
            type="button"
            class="btn btn--primary btn--sm"
            disabled={busy !== null || !draft.speakerId}
            onClick={() => onSave(draft)}
          >
            {busy === 'save' ? '合成中…' : '保存并重新合成'}
          </button>
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            disabled={busy !== null || !draft.speakerId}
            onClick={() => onSaveOnly(draft)}
          >
            仅保存修改
          </button>
        </div>
      </div>
    </div>
  );
}
