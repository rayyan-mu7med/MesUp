import {
  CHAT_MESSAGES,
  ChatError,
  type MediaCapabilities,
  type PreparedMedia,
} from "./chat-gateway";

/**
 * Client-side media preparation. The database and Storage policies are the
 * enforcing boundary; this layer exists so a person gets a clear Arabic
 * refusal before bytes move, photos leave the device re-encoded (canvas
 * re-encode strips EXIF/location metadata), and quotas are respected by
 * construction. There is no antivirus here and no claim of one: documents
 * are type/size/magic-byte checked and always downloaded, never inlined.
 */

export const IMAGE_INPUT_MAX_BYTES = 10 * 1024 * 1024;
export const IMAGE_MAX_SIDE = 1600;
export const THUMBNAIL_MAX_SIDE = 320;
export const VOICE_MIN_MS = 500;
export const VOICE_MIME = "audio/webm";
export const VOICE_RECORDER_MIME = "audio/webm;codecs=opus";

export const DOCUMENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  txt: "text/plain",
  csv: "text/csv",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
};

const ZIP_DOCUMENTS = new Set(["docx", "xlsx", "pptx", "odt", "ods", "odp"]);
const IMAGE_INPUT_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export const MEDIA_MESSAGES = {
  imageType: "الصورة لازم تبقى JPEG أو PNG أو WebP. الفيديو والصور المتحركة مش متاحين دلوقتي.",
  imageSize: "الصورة أكبر من 10 ميجابايت قبل المعالجة. اختار صورة أصغر.",
  imageDecode: "ما قدرناش نقرأ الصورة دي. جرّب صورة تانية.",
  imageDimensions: "أبعاد الصورة كبيرة أو غريبة زيادة. اختار صورة تانية.",
  imageTooBig: "ما قدرناش نصغّر الصورة للحد المسموح. جرّب صورة أصغر.",
  documentType:
    "نوع المستند ده مش مسموح. المسموح: PDF ونص وCSV وWord وExcel وPowerPoint وOpenDocument.",
  documentSize: "المستند أكبر من 10 ميجابايت. اختار ملفًا أصغر.",
  documentMismatch: "محتوى الملف مش مطابق لنوعه المعلن، فمش هنبعته.",
  empty: "الملف فاضي.",
  voiceUnsupported:
    "المتصفح ده مش بيدعم تسجيل الصوت بصيغة WebM/Opus اللي MesUp بيستخدمها دلوقتي. جرّب متصفحًا حديثًا زي Chrome أو Edge أو Firefox.",
  voicePermission: "محتاجين إذن الميكروفون عشان نسجّل. فعّله من إعدادات المتصفح وحاول تاني.",
  voiceNoMic: "ما لقيناش ميكروفون متاح على الجهاز ده.",
  voiceShort: "التسجيل قصير زيادة. سجّل نص ثانية على الأقل.",
  voiceBig: "التسجيل عدى حد 4 ميجابايت. امسحه وسجّل رسالة أقصر.",
} as const;

function invalid(message: string): ChatError {
  return new ChatError("invalid", message);
}

/** Display-safe filename: no path, controls, or bidi spoofing characters. */
export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping controls is the point
  const cleaned = base.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  const dot = cleaned.lastIndexOf(".");
  const stem = (dot > 0 ? cleaned.slice(0, dot) : cleaned).replace(/^[.\s]+|[.\s]+$/g, "");
  const extension = dot > 0 ? cleaned.slice(dot + 1).toLowerCase() : "";
  const safeStem = (stem || "ملف").slice(0, 100);
  return extension ? `${safeStem}.${extension.slice(0, 10)}` : safeStem;
}

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function scaledDimensions(
  width: number,
  height: number,
  maxSide: number,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxSide) return { width, height };
  const scale = maxSide / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} بايت`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} كيلوبايت`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} ميجابايت`;
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** 16..64 integer peaks (0..100) from raw 0..1 analyser levels. */
export function waveformFromLevels(levels: number[], bars = 40): number[] {
  const count = Math.max(16, Math.min(64, Math.round(bars)));
  if (levels.length === 0) return Array.from({ length: count }, () => 8);
  const peaks: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const from = Math.floor((index * levels.length) / count);
    const to = Math.max(from + 1, Math.floor(((index + 1) * levels.length) / count));
    const peak = Math.max(...levels.slice(from, to), 0);
    peaks.push(Math.max(4, Math.min(100, Math.round(peak * 100))));
  }
  return peaks;
}

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  return signature.every((byte, index) => bytes[index] === byte);
}

/** Magic bytes where feasible. This is a type check, not antivirus. */
export function documentBytesMatch(extension: string, bytes: Uint8Array): boolean {
  if (extension === "pdf") return startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]);
  if (ZIP_DOCUMENTS.has(extension)) return startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]);
  if (extension === "txt" || extension === "csv") {
    if (bytes.includes(0)) return false;
    // A sampled head may end inside one multi-byte character; drop only
    // that final partial character before the strict UTF-8 check.
    let sample = bytes;
    while (sample.length && ((sample[sample.length - 1] ?? 0) & 0xc0) === 0x80) {
      sample = sample.slice(0, -1);
    }
    if (sample.length && (sample[sample.length - 1] ?? 0) >= 0xc0) sample = sample.slice(0, -1);
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(sample);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function prepareDocument(
  file: File,
  capabilities: MediaCapabilities,
): Promise<PreparedMedia> {
  if (file.size === 0) throw invalid(MEDIA_MESSAGES.empty);
  if (file.size > capabilities.documentMaxBytes) throw invalid(MEDIA_MESSAGES.documentSize);
  const extension = fileExtension(file.name);
  const expected = DOCUMENT_TYPES[extension];
  if (!expected) throw invalid(MEDIA_MESSAGES.documentType);
  // Some systems report no MIME for csv/odf; a reported one must match.
  if (file.type && file.type !== expected) throw invalid(MEDIA_MESSAGES.documentMismatch);
  const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
  if (!documentBytesMatch(extension, head)) throw invalid(MEDIA_MESSAGES.documentMismatch);
  return {
    kind: "document",
    blob: file,
    mimeType: expected,
    thumbnailBlob: null,
    thumbnailMimeType: null,
    originalName: sanitizeFilename(file.name),
    width: null,
    height: null,
    durationMs: null,
    waveform: null,
  };
}

async function decodeImage(file: File): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    try {
      return await createImageBitmap(file);
    } catch {
      throw invalid(MEDIA_MESSAGES.imageDecode);
    }
  }
}

function canvasBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function encodeWithin(
  bitmap: ImageBitmap,
  maxSide: number,
  maxBytes: number,
): Promise<{ blob: Blob; width: number; height: number }> {
  let { width, height } = scaledDimensions(bitmap.width, bitmap.height, maxSide);
  for (let shrink = 0; shrink < 5; shrink += 1) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw invalid(MEDIA_MESSAGES.imageDecode);
    // JPEG has no alpha; a white ground keeps transparent PNGs honest.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
    for (const quality of [0.86, 0.76, 0.66, 0.55, 0.44]) {
      const webp = await canvasBlob(canvas, "image/webp", quality);
      const blob =
        webp && webp.type === "image/webp" ? webp : await canvasBlob(canvas, "image/jpeg", quality);
      if (blob && blob.size <= maxBytes && blob.size > 0) return { blob, width, height };
    }
    width = Math.max(1, Math.round(width * 0.78));
    height = Math.max(1, Math.round(height * 0.78));
  }
  throw invalid(MEDIA_MESSAGES.imageTooBig);
}

export async function prepareImage(
  file: File,
  capabilities: MediaCapabilities,
): Promise<PreparedMedia> {
  if (file.size === 0) throw invalid(MEDIA_MESSAGES.empty);
  if (!IMAGE_INPUT_TYPES.has(file.type)) throw invalid(MEDIA_MESSAGES.imageType);
  if (file.size > IMAGE_INPUT_MAX_BYTES) throw invalid(MEDIA_MESSAGES.imageSize);
  const bitmap = await decodeImage(file);
  try {
    if (
      bitmap.width < 1 ||
      bitmap.height < 1 ||
      bitmap.width > 12000 ||
      bitmap.height > 12000 ||
      bitmap.width * bitmap.height > 40_000_000
    ) {
      throw invalid(MEDIA_MESSAGES.imageDimensions);
    }
    const main = await encodeWithin(bitmap, IMAGE_MAX_SIDE, capabilities.imageMaxBytes);
    const thumbnail = await encodeWithin(
      bitmap,
      THUMBNAIL_MAX_SIDE,
      capabilities.thumbnailMaxBytes,
    );
    return {
      kind: "image",
      blob: main.blob,
      mimeType: main.blob.type,
      thumbnailBlob: thumbnail.blob,
      thumbnailMimeType: thumbnail.blob.type,
      originalName: null,
      width: main.width,
      height: main.height,
      durationMs: null,
      waveform: null,
    };
  } finally {
    bitmap.close();
  }
}

export function isImageFile(file: File): boolean {
  return IMAGE_INPUT_TYPES.has(file.type);
}

export async function prepareAttachment(
  file: File,
  capabilities: MediaCapabilities,
): Promise<PreparedMedia> {
  return isImageFile(file) ? prepareImage(file, capabilities) : prepareDocument(file, capabilities);
}

export function voiceRecordingSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== "undefined" &&
    typeof MediaRecorder.isTypeSupported === "function" &&
    MediaRecorder.isTypeSupported(VOICE_RECORDER_MIME)
  );
}

export function preparedVoice(
  blob: Blob,
  durationMs: number,
  levels: number[],
  capabilities: MediaCapabilities,
): PreparedMedia {
  const duration = Math.round(durationMs);
  if (duration < VOICE_MIN_MS) throw invalid(MEDIA_MESSAGES.voiceShort);
  if (duration > capabilities.voiceMaxDurationMs || blob.size > capabilities.voiceMaxBytes) {
    throw invalid(MEDIA_MESSAGES.voiceBig);
  }
  if (blob.size === 0) throw new ChatError("unavailable", CHAT_MESSAGES.mediaUnavailable);
  return {
    kind: "voice",
    blob: new Blob([blob], { type: VOICE_MIME }),
    mimeType: VOICE_MIME,
    thumbnailBlob: null,
    thumbnailMimeType: null,
    originalName: null,
    width: null,
    height: null,
    durationMs: duration,
    waveform: waveformFromLevels(levels),
  };
}
