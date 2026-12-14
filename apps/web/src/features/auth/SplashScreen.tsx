import { useId } from "react";

/**
 * Rasha's splash (design of 2026-12-13), rebuilt in MesUp React code:
 * the blue MesUp gradient, the white chat-bubble logo drawing itself in
 * (outline first, then the fill, then the M, then one light shine),
 * "MesUp" arriving letter by letter, and the "From MOX" signature at
 * the bottom. No buttons, no loading bar, no tagline, nothing to tap:
 * AuthFlow shows it for about 3.5 seconds at app start while the session
 * check runs in parallel, then hands over by itself. The design file's
 * tap-to-replay was a gallery affordance, so it is not part of the app.
 */

const BUBBLE_PATH =
  "M72 30 H128 A44 44 0 0 1 172 74 V96 A44 44 0 0 1 128 140 H84 L50 176 L58 138 A44 44 0 0 1 28 96 V74 A44 44 0 0 1 72 30 Z";

const ORBS = [
  { size: 34, top: "13%", insetInlineStart: "9%", delay: "0.2s" },
  { size: 18, top: "22%", insetInlineEnd: "12%", delay: "1.1s" },
  { size: 24, top: "50%", insetInlineStart: "7%", delay: "0.7s" },
  { size: 13, top: "59%", insetInlineEnd: "10%", delay: "1.6s" },
] as const;

export function SplashScreen({ leaving = false }: { leaving?: boolean }) {
  const uid = useId().replaceAll(":", "");
  const fillId = `splash-fill-${uid}`;
  const shineId = `splash-shine-${uid}`;
  const clipId = `splash-clip-${uid}`;

  return (
    <main
      className={`mesup-splash${leaving ? " mesup-splash--leaving" : ""}`}
      aria-label="MesUp بيفتح"
    >
      {ORBS.map((orb) => (
        <span
          key={orb.top}
          className="mesup-splash__orb"
          aria-hidden="true"
          style={{
            width: orb.size,
            height: orb.size,
            top: orb.top,
            insetInlineStart: "insetInlineStart" in orb ? orb.insetInlineStart : undefined,
            insetInlineEnd: "insetInlineEnd" in orb ? orb.insetInlineEnd : undefined,
            animationDelay: orb.delay,
          }}
        />
      ))}

      <div className="mesup-splash__stage">
        <div className="mesup-splash__logo-wrap" aria-hidden="true">
          <span className="mesup-splash__ring" />
          <span className="mesup-splash__ring mesup-splash__ring--late" />
          <svg
            className="mesup-splash__logo"
            viewBox="0 0 200 200"
            focusable="false"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id={fillId} x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" stopColor="#ffffff" />
                <stop offset="1" stopColor="#dbeafe" />
              </linearGradient>
              <linearGradient id={shineId} x1="0" y1="0" x2="1" y2="0">
                <stop offset="0" stopColor="#ffffff" stopOpacity="0" />
                <stop offset="0.5" stopColor="#ffffff" stopOpacity="0.65" />
                <stop offset="1" stopColor="#ffffff" stopOpacity="0" />
              </linearGradient>
              <clipPath id={clipId}>
                <path d={BUBBLE_PATH} />
              </clipPath>
            </defs>
            <path className="mesup-splash__bubble-fill" fill={`url(#${fillId})`} d={BUBBLE_PATH} />
            <path className="mesup-splash__bubble-line" pathLength={100} d={BUBBLE_PATH} />
            <path
              className="mesup-splash__m"
              pathLength={100}
              d="M70 110 V62 L100 92 L130 62 V110"
            />
            <g clipPath={`url(#${clipId})`}>
              <rect
                className="mesup-splash__shine"
                x="72"
                y="-30"
                width="52"
                height="260"
                fill={`url(#${shineId})`}
              />
            </g>
          </svg>
        </div>

        <h1 className="mesup-splash__name" lang="en" dir="ltr" aria-label="MesUp">
          {["M", "e", "s", "U", "p"].map((letter) => (
            <span key={letter} aria-hidden="true">
              {letter}
            </span>
          ))}
        </h1>
        <p className="mesup-sr-only" role="status">
          MesUp بيفتح…
        </p>
      </div>

      <p className="mesup-splash__from" lang="en" dir="ltr">
        <span>From</span>
        <strong>MOX</strong>
      </p>
    </main>
  );
}
