import { useId } from "react";

/** MesUp identity mark: a white M whose base turns into a chat tail. */
export function MesUpMark({ size = 38 }: { size?: number }) {
  const gradientId = useId().replaceAll(":", "");
  return (
    <svg viewBox="0 0 512 512" width={size} height={size} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="0.25">
          <stop offset="0" stopColor="#0a2e9e" />
          <stop offset="0.52" stopColor="#075ecf" />
          <stop offset="1" stopColor="#00a9ce" />
        </linearGradient>
      </defs>
      <rect width="512" height="512" rx="112" fill={`url(#${gradientId})`} />
      <path
        d="M368 442 288 374H128V156l128 132 128-132v210"
        fill="none"
        stroke="#ffffff"
        strokeWidth="62"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
