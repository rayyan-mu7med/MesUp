import { ChevronLeft, ChevronRight } from "lucide-react";
import { type PointerEvent, useRef, useState } from "react";

/**
 * Rasha's welcome (design of 2026-12-13), rebuilt in MesUp React code:
 * three separate slides on the blue MesUp gradient, one big illustration
 * and one point per slide, quiet skip, back, progress dots, swipe and
 * arrow keys, "اللي بعده" then "ابدأ دلوقتي" into the real existing
 * login, and a quiet "عندي حساب" for people coming back.
 *
 * Copy honesty, adjusted minimally from the design and listed for Rasha:
 * the phone slide says the number is not shown to other users (it is an
 * auth identifier, never in a profile or chat) rather than to absolutely
 * anyone; the Telegram slide keeps the first-time linking step and drops
 * the instant-delivery promise; the chats slide drops "fast", "big
 * group" and "without searching". No encryption, calls, notifications,
 * speed or security claim anywhere, the decorative code boxes hold dots
 * instead of digits, and the design's language chip is left out because
 * the app has no language choice to open.
 */

function SlideBackdrop() {
  return (
    <>
      <circle cx="120" cy="102" r="88" fill="rgba(255,255,255,.10)" />
      <circle
        cx="120"
        cy="102"
        r="88"
        fill="none"
        stroke="rgba(255,255,255,.22)"
        strokeWidth="1.5"
        strokeDasharray="3 7"
      />
      <circle cx="36" cy="56" r="4" fill="#7dd3fc" />
      <circle cx="207" cy="64" r="3" fill="rgba(255,255,255,.7)" />
      <circle cx="198" cy="158" r="5" fill="rgba(255,255,255,.35)" />
    </>
  );
}

function HiddenNumberArt() {
  return (
    <svg viewBox="0 0 240 210" focusable="false">
      <title>موبايل عليه يوزر ورقم مخفي، ودرع جنبه</title>
      <SlideBackdrop />
      <rect x="92" y="26" width="66" height="128" rx="16" fill="#fff" />
      <rect x="100" y="38" width="50" height="104" rx="10" fill="#dbeafe" />
      <circle cx="125" cy="62" r="13" fill="#2b7bff" />
      <text x="125" y="68" textAnchor="middle" fontSize="14" fontWeight="800" fill="#fff">
        ر
      </text>
      <rect x="108" y="84" width="34" height="7" rx="3.5" fill="#93c5fd" />
      <rect x="113" y="96" width="24" height="7" rx="3.5" fill="#bfdbfe" />
      <rect x="104" y="114" width="42" height="18" rx="9" fill="#0b4fc4" />
      <circle cx="116" cy="123" r="2.6" fill="#fff" />
      <circle cx="125" cy="123" r="2.6" fill="#fff" />
      <circle cx="134" cy="123" r="2.6" fill="#fff" />
      <rect x="146" y="40" width="58" height="30" rx="15" fill="#19b8d6" />
      <text x="166" y="62" textAnchor="middle" fontSize="19" fontWeight="800" fill="#fff">
        @
      </text>
      <rect x="178" y="51" width="18" height="8" rx="4" fill="rgba(255,255,255,.85)" />
      <path
        d="M74 104 L102 114 V138 C102 158 90 172 74 180 C58 172 46 158 46 138 V114 Z"
        fill="#083a94"
        stroke="#fff"
        strokeWidth="3.5"
        strokeLinejoin="round"
      />
      <rect x="62" y="136" width="24" height="19" rx="5" fill="#fff" />
      <path d="M67 136 V129 a7 7 0 0 1 14 0 v7" fill="none" stroke="#fff" strokeWidth="4" />
      <circle cx="74" cy="145" r="3.2" fill="#083a94" />
      <circle cx="166" cy="152" r="17" fill="#22c55e" stroke="#fff" strokeWidth="3.5" />
      <path
        d="m158 152 6 6 11-12"
        fill="none"
        stroke="#fff"
        strokeWidth="4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function TelegramCodeArt() {
  return (
    <svg viewBox="0 0 240 210" focusable="false">
      <title>فقاعة كلام فيها طيارة ورقية، وخانات كود دخول تحتها</title>
      <SlideBackdrop />
      <rect x="38" y="26" width="164" height="88" rx="26" fill="#fff" />
      <polygon points="70,112 70,148 104,112" fill="#fff" />
      <circle cx="120" cy="70" r="34" fill="#e3edff" />
      <g
        transform="translate(94 44) scale(2.15)"
        fill="#bfdbfe"
        stroke="#0b4fc4"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="m22 2-7 20-4-9-9-4z" />
        <path d="M22 2 11 13" fill="none" />
      </g>
      <circle cx="186" cy="38" r="13" fill="#22c55e" stroke="#fff" strokeWidth="3" />
      <path
        d="m180 38 4.5 4.5L192 34"
        fill="none"
        stroke="#fff"
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {[0, 1, 2, 3, 4, 5].map((slot) => {
        const x = 23 + slot * 33.4;
        const filled = slot < 3;
        return (
          <g key={slot}>
            <rect
              x={x}
              y="160"
              width="27"
              height="36"
              rx="10"
              fill={filled ? "#fff" : "rgba(255,255,255,.16)"}
              stroke={filled ? "none" : "rgba(255,255,255,.45)"}
              strokeWidth="1.5"
            />
            <circle
              cx={x + 13.5}
              cy="178"
              r="3.4"
              fill={filled ? "#0b4fc4" : "rgba(255,255,255,.75)"}
            />
          </g>
        );
      })}
    </svg>
  );
}

function ChatsArt() {
  return (
    <svg viewBox="0 0 240 210" focusable="false">
      <title>فقاعات محادثة متداخلة وصور أصحاب الجروب</title>
      <SlideBackdrop />
      <rect x="26" y="52" width="132" height="86" rx="24" fill="rgba(255,255,255,.32)" />
      <circle cx="50" cy="76" r="5.5" fill="rgba(255,255,255,.9)" />
      <circle cx="68" cy="76" r="5.5" fill="rgba(255,255,255,.65)" />
      <circle cx="86" cy="76" r="5.5" fill="rgba(255,255,255,.4)" />
      <g fontSize="14" fontWeight="800" textAnchor="middle" fill="#fff">
        <circle cx="70" cy="38" r="17" fill="#f472b6" stroke="#fff" strokeWidth="3" />
        <circle cx="104" cy="38" r="17" fill="#f59e0b" stroke="#fff" strokeWidth="3" />
        <circle cx="138" cy="38" r="17" fill="#14b8a6" stroke="#fff" strokeWidth="3" />
        <text x="70" y="44">
          ر
        </text>
        <text x="104" y="44">
          م
        </text>
        <text x="138" y="44">
          س
        </text>
      </g>
      <rect x="84" y="86" width="132" height="86" rx="24" fill="#fff" />
      <polygon points="182,170 182,198 148,170" fill="#fff" />
      <rect x="102" y="106" width="70" height="8" rx="4" fill="#bfdbfe" />
      <rect x="102" y="122" width="52" height="8" rx="4" fill="#dbeafe" />
      <rect x="102" y="144" width="40" height="8" rx="4" fill="#e3edff" />
      <path
        d="M196 154 c-10-8-14-13-14-19 a7.5 7.5 0 0 1 14-4 a7.5 7.5 0 0 1 14 4 c0 6-4 11-14 19z"
        fill="#f472b6"
      />
      <circle cx="52" cy="152" r="15" fill="#e8a812" stroke="#fff" strokeWidth="3" />
      <path
        transform="translate(42.5 142.5) scale(0.8)"
        d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z"
        fill="#fff"
      />
    </svg>
  );
}

const SLIDES = [
  {
    art: <HiddenNumberArt />,
    title: "رقمك مش بيظهر للمستخدمين",
    body: "الناس توصلك باليوزر بس، ورقمك للدخول بس ومش بيبان في ملفك أو محادثاتك.",
    dotLabel: "الشريحة الأولى",
  },
  {
    art: <TelegramCodeArt />,
    title: "كود دخول من Telegram",
    body: "من غير كلمات مرور تحفظها وتنساها: بعد ربط Telegram، كود الدخول بيوصلك هناك.",
    dotLabel: "الشريحة الثانية",
  },
  {
    art: <ChatsArt />,
    title: "محادثاتك وجروباتك في مكان واحد",
    body: "محادثة فردية أو جروب، كلهم في قائمة محادثات واحدة.",
    dotLabel: "الشريحة الثالثة",
  },
] as const;

const LAST = SLIDES.length - 1;
/** A swipe shorter than this settles back, as in Rasha's design. */
const SWIPE_PX = 52;

export function WelcomeSlides({ onDone, onSkip }: { onDone: () => void; onSkip: () => void }) {
  const [index, setIndex] = useState(0);
  const [dragPx, setDragPx] = useState<number | null>(null);
  const dragStart = useRef<number | null>(null);

  const go = (next: number) => setIndex(Math.max(0, Math.min(LAST, next)));
  const current = SLIDES[index] ?? SLIDES[0];

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    dragStart.current = event.clientX;
    setDragPx(0);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    if (dragStart.current === null) return;
    setDragPx(event.clientX - dragStart.current);
  };
  const endDrag = () => {
    if (dragStart.current === null) return;
    const moved = dragPx ?? 0;
    dragStart.current = null;
    setDragPx(null);
    // RTL: the next slide sits to the left, so dragging right reveals it.
    if (moved > SWIPE_PX) go(index + 1);
    else if (moved < -SWIPE_PX) go(index - 1);
  };

  // Rubber-band at both ends instead of dragging into empty blue.
  const shownDrag =
    dragPx === null
      ? 0
      : (index === 0 && dragPx < 0) || (index === LAST && dragPx > 0)
        ? dragPx * 0.35
        : dragPx;

  return (
    <main className="mesup-onboarding">
      <div className="mesup-onboarding__column">
        <div className="mesup-onboarding__top">
          <button
            className={`mesup-onboarding__skip${index === LAST ? " mesup-onboarding__skip--off" : ""}`}
            type="button"
            disabled={index === LAST}
            onClick={() => {
              // Once per device: skipping counts, even if this tab closes
              // on the last slide before finishing.
              onSkip();
              go(LAST);
            }}
          >
            تخطي
          </button>
          <span className="mesup-onboarding__brand" lang="en" dir="ltr">
            MesUp
          </span>
          <span aria-hidden="true" />
        </div>

        <section
          className="mesup-onboarding__viewport"
          aria-roledescription="شرائح تعريفية"
          aria-label="شرائح الترحيب — اسحب أو استخدم الأسهم للتنقل"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the carousel itself takes arrow keys, as in the design
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              go(index + 1);
            } else if (event.key === "ArrowRight") {
              event.preventDefault();
              go(index - 1);
            }
          }}
        >
          <div
            className={`mesup-onboarding__track${dragPx === null ? "" : " mesup-onboarding__track--dragging"}`}
            style={{ transform: `translateX(calc(${index * 100}% + ${shownDrag}px))` }}
          >
            {SLIDES.map((slide, slideIndex) => (
              <section
                key={slide.title}
                className={`mesup-onboarding__slide${slideIndex === index ? " mesup-onboarding__slide--active" : ""}`}
                aria-label={`شريحة ${slideIndex + 1} من ${SLIDES.length}`}
                aria-hidden={slideIndex !== index}
              >
                <div className="mesup-onboarding__art">{slide.art}</div>
                <h2>{slide.title}</h2>
                <p>{slide.body}</p>
              </section>
            ))}
          </div>
        </section>

        <p className="mesup-sr-only" aria-live="polite">
          {`شريحة ${index + 1} من ${SLIDES.length}: ${current.title}`}
        </p>

        <div className="mesup-onboarding__dots">
          {SLIDES.map((slide, slideIndex) => (
            <button
              key={slide.dotLabel}
              type="button"
              className={slideIndex === index ? "mesup-onboarding__dot--on" : undefined}
              aria-label={slide.dotLabel}
              aria-current={slideIndex === index ? "true" : undefined}
              onClick={() => go(slideIndex)}
            >
              <i />
            </button>
          ))}
        </div>

        <div className="mesup-onboarding__controls">
          <button
            className={`mesup-onboarding__back${index === 0 ? " mesup-onboarding__back--off" : ""}`}
            type="button"
            aria-label="الشريحة اللي قبلها"
            disabled={index === 0}
            onClick={() => go(index - 1)}
          >
            <ChevronRight size={22} aria-hidden="true" />
          </button>
          <button
            className="mesup-onboarding__next"
            type="button"
            onClick={() => (index < LAST ? go(index + 1) : onDone())}
          >
            {index < LAST ? (
              <>
                اللي بعده
                <ChevronLeft size={19} aria-hidden="true" />
              </>
            ) : (
              "ابدأ دلوقتي"
            )}
          </button>
        </div>

        <button className="mesup-onboarding__have" type="button" onClick={onDone}>
          عندي حساب
        </button>
      </div>
    </main>
  );
}
