import {
  Download,
  FileText,
  ImageOff,
  LoaderCircle,
  Pause,
  Play,
  RotateCw,
  SendHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { LinkedText } from "../../components/LinkedText";
import {
  ChatError,
  type ChatGateway,
  type ChatMessage,
  type MediaCapabilities,
  type PreparedMedia,
} from "./chat-gateway";
import {
  formatBytes,
  formatDuration,
  MEDIA_MESSAGES,
  preparedVoice,
  VOICE_RECORDER_MIME,
  waveformFromLevels,
} from "./media";

/**
 * Media bubbles and the voice recorder. Every URL here is a short-lived
 * signed URL from the gateway's in-memory cache: thumbnails are batched by
 * the parent page, the main image and voice are fetched on demand (300s),
 * and documents only ever download (60s, attachment disposition) — never
 * inline, never a public URL, never persisted.
 */

function errorText(caught: unknown): string {
  return caught instanceof ChatError ? caught.message : "حصلت مشكلة. حاول تاني.";
}

/* One voice at a time, across every bubble in the tab. */
let activeAudio: HTMLAudioElement | null = null;

export function stopOtherAudio(mine: HTMLAudioElement): void {
  if (activeAudio && activeAudio !== mine) activeAudio.pause();
  activeAudio = mine;
}

function ImageContent({
  message,
  gateway,
  thumbnailUrl,
  onThumbnailRetry,
  showToast,
}: {
  message: ChatMessage;
  gateway: ChatGateway;
  thumbnailUrl: string | null;
  onThumbnailRetry: () => void;
  showToast: (text: string) => void;
}) {
  const attachment = message.attachment;
  const [open, setOpen] = useState(false);
  const [mainUrl, setMainUrl] = useState<string | null>(null);
  const [mainError, setMainError] = useState(false);
  const [errorUrl, setErrorUrl] = useState<string | null>(null);
  const thumbError = Boolean(thumbnailUrl) && errorUrl === thumbnailUrl;
  if (!attachment) return null;
  const ratio =
    attachment.width && attachment.height ? `${attachment.width} / ${attachment.height}` : "4 / 3";

  const openMain = (refresh = false) => {
    setOpen(true);
    setMainError(false);
    if (mainUrl && !refresh) return;
    gateway
      .signedMediaUrl(attachment.objectPath, { expiresIn: 300, refresh })
      .then(setMainUrl)
      .catch(() => setMainError(true));
  };

  return (
    <>
      <div className="chat-media-image" style={{ aspectRatio: ratio }}>
        {thumbnailUrl && !thumbError ? (
          <button type="button" aria-label="افتح الصورة" onClick={() => openMain()}>
            <img
              src={thumbnailUrl}
              alt={message.body || "صورة"}
              onError={() => setErrorUrl(thumbnailUrl)}
            />
          </button>
        ) : thumbError ? (
          <span className="chat-media-state">
            <ImageOff size={22} aria-hidden="true" />
            <span>الصورة ما اتحمّلتش</span>
            <button
              type="button"
              onClick={() => {
                setErrorUrl(null);
                onThumbnailRetry();
              }}
            >
              <RotateCw size={14} aria-hidden="true" /> حاول تاني
            </button>
          </span>
        ) : (
          <span className="chat-media-state" role="status" aria-label="بنجيب الصورة">
            <LoaderCircle className="chat-spin" size={22} aria-hidden="true" />
          </span>
        )}
      </div>
      {open ? (
        <div className="chat-lightbox" role="dialog" aria-modal="true" aria-label="الصورة كاملة">
          <div className="chat-lightbox__bar">
            <button
              type="button"
              className="chat-lightbox__button"
              aria-label="اقفل الصورة"
              onClick={() => setOpen(false)}
            >
              <X size={21} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="chat-lightbox__button"
              aria-label="نزّل الصورة"
              onClick={() => {
                gateway
                  .signedMediaUrl(attachment.objectPath, {
                    expiresIn: 60,
                    download: `mesup-${attachment.id}.${attachment.mimeType === "image/webp" ? "webp" : "jpg"}`,
                    refresh: true,
                  })
                  .then((url) => {
                    const link = document.createElement("a");
                    link.href = url;
                    link.rel = "noopener";
                    link.click();
                  })
                  .catch((caught: unknown) => showToast(errorText(caught)));
              }}
            >
              <Download size={20} aria-hidden="true" />
            </button>
          </div>
          {mainError ? (
            <div className="chat-media-state chat-media-state--light">
              <ImageOff size={26} aria-hidden="true" />
              <span>ما قدرناش نجيب الصورة كاملة</span>
              <button type="button" onClick={() => openMain(true)}>
                حاول تاني
              </button>
            </div>
          ) : mainUrl ? (
            <img className="chat-lightbox__image" src={mainUrl} alt={message.body || "صورة"} />
          ) : (
            <LoaderCircle className="chat-spin chat-lightbox__spin" size={30} aria-hidden="true" />
          )}
          {message.body ? (
            <p className="chat-lightbox__caption u-break">
              <LinkedText text={message.body} />
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function VoiceContent({
  message,
  gateway,
  showToast,
}: {
  message: ChatMessage;
  gateway: ChatGateway;
  showToast: (text: string) => void;
}) {
  const attachment = message.attachment;
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [positionMs, setPositionMs] = useState(0);
  const [speed, setSpeed] = useState(1);
  useEffect(
    () => () => {
      audio.current?.pause();
      if (activeAudio === audio.current) activeAudio = null;
    },
    [],
  );
  if (!attachment) return null;
  const durationMs = attachment.durationMs ?? 0;
  const bars = attachment.waveform ?? waveformFromLevels([]);
  const played = durationMs ? Math.min(1, positionMs / durationMs) : 0;

  const toggle = async () => {
    const element = audio.current;
    if (!element || loading) return;
    if (!element.paused) {
      element.pause();
      return;
    }
    try {
      if (!element.src) {
        setLoading(true);
        element.src = await gateway.signedMediaUrl(attachment.objectPath, { expiresIn: 300 });
      }
      stopOtherAudio(element);
      element.playbackRate = speed;
      await element.play();
    } catch (caught) {
      // An expired signed URL fails play; drop it so the next tap refetches.
      element.removeAttribute("src");
      element.load();
      showToast(errorText(caught));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="chat-voice">
      {/* biome-ignore lint/a11y/useMediaCaption: a voice note has no caption track */}
      <audio
        ref={audio}
        preload="none"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setPositionMs(0);
        }}
        onTimeUpdate={(event) => setPositionMs(event.currentTarget.currentTime * 1000)}
      />
      <button
        type="button"
        className="chat-voice__play"
        aria-label={playing ? "وقّف الرسالة الصوتية" : "شغّل الرسالة الصوتية"}
        onClick={() => void toggle()}
      >
        {loading ? (
          <LoaderCircle className="chat-spin" size={19} aria-hidden="true" />
        ) : playing ? (
          <Pause size={19} aria-hidden="true" />
        ) : (
          <Play size={19} aria-hidden="true" />
        )}
      </button>
      <span className="chat-voice__main">
        <span className="chat-voice__wave" aria-hidden="true" dir="ltr">
          {bars.map((bar, index) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: bars are positional by nature
              key={index}
              className={index / bars.length <= played ? "chat-voice__bar--played" : undefined}
              style={{ height: `${Math.max(14, bar)}%` }}
            />
          ))}
        </span>
        <span className="chat-voice__time" dir="ltr">
          {positionMs > 0 || playing ? formatDuration(positionMs) : formatDuration(durationMs)}
          {positionMs > 0 ? ` / ${formatDuration(durationMs)}` : ""}
        </span>
      </span>
      <button
        type="button"
        className="chat-voice__speed"
        aria-label={`سرعة التشغيل ${speed}`}
        onClick={() => {
          const next = speed === 1 ? 1.5 : speed === 1.5 ? 2 : 1;
          setSpeed(next);
          if (audio.current) audio.current.playbackRate = next;
        }}
      >
        {speed === 1 ? "1×" : speed === 1.5 ? "1.5×" : "2×"}
      </button>
    </div>
  );
}

function DocumentContent({
  message,
  gateway,
  showToast,
}: {
  message: ChatMessage;
  gateway: ChatGateway;
  showToast: (text: string) => void;
}) {
  const attachment = message.attachment;
  const [busy, setBusy] = useState(false);
  if (!attachment) return null;
  const name = attachment.originalName ?? "مستند";
  return (
    <div className="chat-document">
      <span className="chat-document__icon">
        <FileText size={22} aria-hidden="true" />
      </span>
      <span className="chat-document__text">
        <strong title={name}>{name}</strong>
        <span>{formatBytes(attachment.sizeBytes)} · بيتنزّل على جهازك، مش بيتفتح جوه MesUp</span>
      </span>
      <button
        type="button"
        className="chat-document__download"
        aria-label={`نزّل ${name}`}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          gateway
            .signedMediaUrl(attachment.objectPath, {
              expiresIn: 60,
              download: name,
              refresh: true,
            })
            .then((url) => {
              const link = document.createElement("a");
              link.href = url;
              link.rel = "noopener";
              link.click();
            })
            .catch((caught: unknown) => showToast(errorText(caught)))
            .finally(() => setBusy(false));
        }}
      >
        {busy ? (
          <LoaderCircle className="chat-spin" size={18} aria-hidden="true" />
        ) : (
          <Download size={18} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

export function MediaContent(props: {
  message: ChatMessage;
  gateway: ChatGateway;
  thumbnailUrl: string | null;
  onThumbnailRetry: () => void;
  showToast: (text: string) => void;
}) {
  if (props.message.kind === "image") return <ImageContent {...props} />;
  if (props.message.kind === "voice") return <VoiceContent {...props} />;
  if (props.message.kind === "document") return <DocumentContent {...props} />;
  return null;
}

/* ---------------------------------------------------------- recorder */

type RecorderState =
  | { kind: "starting" }
  | { kind: "recording" }
  | { kind: "ready"; media: PreparedMedia }
  | { kind: "error"; message: string };

/**
 * Tap-to-record voice bar (hold-to-record is unreliable across browsers and
 * accessibility tools). Max 5 minutes / 4 MiB is stated on screen; hitting
 * the time cap stops into a ready-to-send state instead of losing the
 * recording, and discarding a longer take takes a second explicit tap.
 * Tracks, the AudioContext, and timers are always cleaned up.
 */
export function VoiceRecorderBar({
  capabilities,
  onCancel,
  onSend,
}: {
  capabilities: MediaCapabilities;
  onCancel: () => void;
  onSend: (media: PreparedMedia) => void;
}) {
  const [state, setState] = useState<RecorderState>({ kind: "starting" });
  const [elapsedMs, setElapsedMs] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const session = useRef<{
    recorder: MediaRecorder | null;
    stream: MediaStream | null;
    context: AudioContext | null;
    timer: ReturnType<typeof setInterval> | null;
    chunks: Blob[];
    levels: number[];
    startedAt: number;
    stopped: boolean;
  }>({
    recorder: null,
    stream: null,
    context: null,
    timer: null,
    chunks: [],
    levels: [],
    startedAt: 0,
    stopped: false,
  });

  const cleanup = useCallback(() => {
    const current = session.current;
    if (current.timer) clearInterval(current.timer);
    current.timer = null;
    for (const track of current.stream?.getTracks() ?? []) track.stop();
    current.stream = null;
    void current.context?.close().catch(() => {});
    current.context = null;
  }, []);

  const stop = useCallback(
    (send: boolean) => {
      const current = session.current;
      if (current.stopped || !current.recorder) return;
      current.stopped = true;
      const durationMs = Date.now() - current.startedAt;
      current.recorder.onstop = () => {
        cleanup();
        try {
          const media = preparedVoice(
            new Blob(current.chunks, { type: VOICE_RECORDER_MIME }),
            Math.min(durationMs, capabilities.voiceMaxDurationMs),
            current.levels,
            capabilities,
          );
          if (send) onSend(media);
          else setState({ kind: "ready", media });
        } catch (caught) {
          setState({ kind: "error", message: errorText(caught) });
        }
      };
      current.recorder.stop();
    },
    [capabilities, cleanup, onSend],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: one recording session per mount, by design
  useEffect(() => {
    let cancelled = false;
    const current = session.current;
    navigator.mediaDevices
      .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
      .then((stream) => {
        if (cancelled) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        current.stream = stream;
        const recorder = new MediaRecorder(stream, {
          mimeType: VOICE_RECORDER_MIME,
          audioBitsPerSecond: 64_000,
        });
        current.recorder = recorder;
        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) current.chunks.push(event.data);
        };
        // Live level for the waveform; absence just means a flat-ish wave.
        let analyser: AnalyserNode | null = null;
        try {
          current.context = new AudioContext();
          analyser = current.context.createAnalyser();
          analyser.fftSize = 512;
          current.context.createMediaStreamSource(stream).connect(analyser);
        } catch {
          analyser = null;
        }
        current.startedAt = Date.now();
        recorder.start(250);
        setState({ kind: "recording" });
        const samples = new Uint8Array(analyser?.fftSize ?? 0);
        current.timer = setInterval(() => {
          const elapsed = Date.now() - current.startedAt;
          setElapsedMs(elapsed);
          if (analyser) {
            analyser.getByteTimeDomainData(samples);
            let peak = 0;
            for (const sample of samples) peak = Math.max(peak, Math.abs(sample - 128) / 128);
            current.levels.push(peak);
            setLevels([...current.levels.slice(-40)]);
          }
          if (elapsed >= capabilities.voiceMaxDurationMs) stop(false);
        }, 100);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        const name = caught instanceof Error ? caught.name : "";
        setState({
          kind: "error",
          message:
            name === "NotAllowedError" || name === "SecurityError"
              ? MEDIA_MESSAGES.voicePermission
              : name === "NotFoundError" || name === "OverconstrainedError"
                ? MEDIA_MESSAGES.voiceNoMic
                : MEDIA_MESSAGES.voicePermission,
        });
      });
    return () => {
      cancelled = true;
      if (!current.stopped && current.recorder && current.recorder.state !== "inactive") {
        current.recorder.onstop = null;
        current.recorder.stop();
      }
      cleanup();
    };
  }, []);

  if (state.kind === "error") {
    return (
      <div className="chat-recorder chat-recorder--error" role="alert">
        <p>{state.message}</p>
        <button type="button" className="button button--secondary" onClick={onCancel}>
          رجوع للكتابة
        </button>
      </div>
    );
  }

  const bars = waveformFromLevels(levels, 28);
  return (
    <div className="chat-recorder" role="status" aria-label="تسجيل رسالة صوتية">
      <button
        type="button"
        className="chat-recorder__discard"
        aria-label={confirmDiscard ? "متأكد، امسح التسجيل" : "امسح التسجيل"}
        onClick={() => {
          if (elapsedMs > 3000 && !confirmDiscard) {
            setConfirmDiscard(true);
            return;
          }
          onCancel();
        }}
      >
        <Trash2 size={19} aria-hidden="true" />
        {confirmDiscard ? <span>امسح؟</span> : null}
      </button>
      <span className="chat-recorder__main">
        <span className="chat-recorder__row">
          <span
            className={`chat-recorder__dot${state.kind === "recording" ? " chat-recorder__dot--live" : ""}`}
            aria-hidden="true"
          />
          <strong dir="ltr">{formatDuration(elapsedMs)}</strong>
          <span className="chat-recorder__wave" aria-hidden="true" dir="ltr">
            {bars.map((bar, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: bars are positional
              <span key={index} style={{ height: `${Math.max(14, bar)}%` }} />
            ))}
          </span>
        </span>
        <span className="chat-recorder__hint">
          {state.kind === "starting"
            ? "بنفتح الميكروفون…"
            : state.kind === "ready"
              ? "التسجيل جاهز. ابعته أو امسحه."
              : "بنسجّل… الحد الأقصى 5 دقائق و4 ميجابايت"}
        </span>
      </span>
      <button
        type="button"
        className="chat-send chat-send--ready chat-recorder__send"
        aria-label="ابعت الرسالة الصوتية"
        disabled={state.kind === "starting"}
        onClick={() => (state.kind === "ready" ? onSend(state.media) : stop(true))}
      >
        <SendHorizontal size={21} aria-hidden="true" />
      </button>
    </div>
  );
}
