/**
 * 内联 SVG 图标（零图标库依赖，全部跟随 currentColor）
 */

import type { ComponentChildren } from 'preact';

interface SvgProps {
  size?: number;
  children: ComponentChildren;
  viewBox?: string;
}

function Svg({ size = 22, children, viewBox = '0 0 24 24' }: SvgProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox={viewBox}
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export function BooksIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="3.5" y="4" width="6" height="16" rx="1.6" />
      <rect x="10.6" y="6.2" width="6" height="13.8" rx="1.6" />
      <path d="M17.8 7.6 20.8 8.5a1.6 1.6 0 0 1 1 2l-3 10.4-3.4-1" />
    </Svg>
  );
}

export function BookOpenIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M12 6.6C10.2 5.1 7.5 4.7 4.4 5.1v13.1c3.1-.4 5.8 0 7.6 1.5 1.8-1.5 4.5-1.9 7.6-1.5V5.1c-3.1-.4-5.8 0-7.6 1.5Z" />
      <path d="M12 6.6v13.1" />
    </Svg>
  );
}

export function PlayIcon({ size, filled = true }: { size?: number; filled?: boolean }) {
  return (
    <Svg size={size}>
      <path d="M8.2 5.4v13.2L19 12 8.2 5.4Z" fill={filled ? 'currentColor' : 'none'} />
    </Svg>
  );
}

export function SettingsIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="12" cy="12" r="3.3" />
      <path d="M12 2.8v2.4M12 18.8v2.4M4.5 12H2.1M21.9 12h-2.4M6.7 6.7 5 5M19 19l-1.7-1.7M17.3 6.7 19 5M5 19l1.7-1.7" />
    </Svg>
  );
}

export function PlusIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M12 5.5v13M5.5 12h13" />
    </Svg>
  );
}

export function UploadIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M12 15.5V4.2m0 0L7.4 8.8M12 4.2l4.6 4.6" />
      <path d="M4 14.6v3.6A2.2 2.2 0 0 0 6.2 20.4h11.6A2.2 2.2 0 0 0 20 18.2v-3.6" />
    </Svg>
  );
}

export function SoundWaveIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M4 10.5v3M8 7.5v9M12 5.5v13M16 8.5v7M20 10.8v2.4" />
    </Svg>
  );
}

export function SunIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.6v2M12 19.4v2M2.6 12h2M19.4 12h2M5.4 5.4l1.4 1.4M17.2 17.2l1.4 1.4M18.6 5.4l-1.4 1.4M6.8 17.2l-1.4 1.4" />
    </Svg>
  );
}

export function MoonIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M20.4 14.3A8.6 8.6 0 0 1 9.7 3.6a8.6 8.6 0 1 0 10.7 10.7Z" />
    </Svg>
  );
}

export function EditIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M4.5 19.5h3.2l9.4-9.4a2.1 2.1 0 0 0 0-3l-.2-.2a2.1 2.1 0 0 0-3 0l-9.4 9.4v3.2Z" />
      <path d="m15.2 6.3 3.5 3.5" />
    </Svg>
  );
}

export function TrashIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M4.6 6.8h14.8M9.4 6.8V4.9A1.4 1.4 0 0 1 10.8 3.5h2.4a1.4 1.4 0 0 1 1.4 1.4v1.9" />
      <path d="M6.6 6.8l.8 12.1a1.6 1.6 0 0 0 1.6 1.5h6a1.6 1.6 0 0 0 1.6-1.5l.8-12.1" />
      <path d="M10.4 10.6v6.2M13.6 10.6v6.2" />
    </Svg>
  );
}

export function ChevronRightIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="m9.5 5.5 6.5 6.5-6.5 6.5" />
    </Svg>
  );
}

export function CheckIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="m4.8 12.6 4.6 4.6L19.2 7.4" />
    </Svg>
  );
}

export function PauseIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M9 5.5v13M15 5.5v13" stroke-width="2.2" />
    </Svg>
  );
}

export function SkipBackIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M18.5 6.2v11.6L8.6 12 18.5 6.2Z" />
      <path d="M5.6 5.5v13" />
    </Svg>
  );
}

export function SkipForwardIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M5.5 6.2v11.6L15.4 12 5.5 6.2Z" />
      <path d="M18.4 5.5v13" />
    </Svg>
  );
}

export function RewindIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M4 10.4A8 8 0 1 1 5.6 16" />
      <path d="M4 4.6v5.8h5.8" />
    </Svg>
  );
}

export function ForwardIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M20 10.4A8 8 0 1 0 18.4 16" />
      <path d="M20 4.6v5.8h-5.8" />
    </Svg>
  );
}

export function AlarmIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="12" cy="13.4" r="7.1" />
      <path d="M12 9.8v3.9l2.6 1.6" />
      <path d="M5 4.2 2.8 6.4M19 4.2l2.2 2.2" />
      <path d="M6.4 21.2 5 19.8M17.6 21.2 19 19.8" />
    </Svg>
  );
}

export function ChevronLeftIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="m14.5 5.5-6.5 6.5 6.5 6.5" />
    </Svg>
  );
}

export function MicIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="9" y="3.5" width="6" height="10.5" rx="3" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M8.5 21h7" />
    </Svg>
  );
}

export function StopIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" />
    </Svg>
  );
}

export function EyeIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M2.5 12s3.5-6.2 9.5-6.2S21.5 12 21.5 12s-3.5 6.2-9.5 6.2S2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.8" />
    </Svg>
  );
}

export function EyeOffIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M3 3l18 18" />
      <path d="M10.6 6.2A9.7 9.7 0 0 1 12 6c6 0 9.5 6 9.5 6a16.8 16.8 0 0 1-3.3 4" />
      <path d="M6.4 6.7C3.8 8.6 2.5 12 2.5 12s3.5 6 9.5 6c1.5 0 2.9-.3 4.1-.9" />
    </Svg>
  );
}

export function SparklesIcon({ size }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M12 3.5 13.8 9l5.7 1.8-5.7 1.8L12 18.3l-1.8-5.7-5.7-1.8L10.2 9 12 3.5Z" />
      <path d="M18.5 3.5v3M17 5h3M5.5 17v3M4 18.5h3" />
    </Svg>
  );
}

export function StarIcon({ size, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <Svg size={size}>
      <path
        d="m12 3.6 2.5 5.1 5.6.8-4.1 4 1 5.6L12 16.5l-5 2.6 1-5.6-4.1-4 5.6-.8L12 3.6Z"
        fill={filled ? 'currentColor' : 'none'}
      />
    </Svg>
  );
}

/** 空书架插画：一盏简笔灯笼 */
export function LanternArt({ width = 120, height = 132 }: { width?: number; height?: number }) {
  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 120 132"
      fill="none"
      stroke="currentColor"
      stroke-width="1.3"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M60 6v10" opacity="0.5" />
      <path d="M46 18h28" />
      <rect x="30" y="22" width="60" height="66" rx="14" />
      <path d="M42 22c0 22 5 44 18 66M78 22c0 22-5 44-18 66" opacity="0.35" />
      <path d="M60 22v66" opacity="0.25" />
      <path d="M46 92h28" />
      <path d="M60 92v12" opacity="0.5" />
      <path d="M52 104v12M68 104v12" opacity="0.35" />
      <circle cx="60" cy="55" r="9" opacity="0.6" />
    </svg>
  );
}
