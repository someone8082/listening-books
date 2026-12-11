/**
 * 右侧悬浮播放球：跨 Tab 显示当前播放状态，单击进播放页，小按钮快速暂停/恢复。
 */

import { PauseIcon, PlayIcon, SoundWaveIcon } from './icons';
import { pause, play, usePlayerSnapshot } from '../state/player';
import { useAppStore } from '../state/store';

interface FloatingPlayerProps {
  /** 已在播放页时隐藏，避免遮挡甲板 */
  hidden: boolean;
  onOpen: () => void;
}

export function FloatingPlayer({ hidden, onOpen }: FloatingPlayerProps) {
  const snapshot = usePlayerSnapshot();
  const enabled = useAppStore((state) => state.settings.playback.floatingPill);

  if (!enabled || hidden) return null;
  if (snapshot.lines.length === 0) return null;
  if (snapshot.status !== 'playing' && snapshot.status !== 'paused') return null;

  const playing = snapshot.status === 'playing';
  const progress = Math.round(((snapshot.lineIndex + 1) / snapshot.lines.length) * 100);

  return (
    <div class={`floating-player${playing ? ' is-playing' : ''}`}>
      <button
        type="button"
        class="floating-player__main"
        onClick={onOpen}
        aria-label="打开播放页"
        title={`${snapshot.chapterTitle} · ${snapshot.lineIndex + 1}/${snapshot.lines.length} 句`}
      >
        <span class="floating-player__ring" style={{ '--fp-progress': `${progress}%` }} />
        <SoundWaveIcon size={19} />
      </button>
      <button
        type="button"
        class="floating-player__mini"
        onClick={(event) => {
          event.stopPropagation();
          if (playing) pause();
          else play();
        }}
        aria-label={playing ? '快速暂停' : '快速继续'}
      >
        {playing ? <PauseIcon size={11} /> : <PlayIcon size={11} />}
      </button>
    </div>
  );
}
