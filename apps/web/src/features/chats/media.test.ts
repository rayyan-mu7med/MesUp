import { describe, expect, it } from "vitest";
import type { MediaCapabilities } from "./chat-gateway";
import {
  documentBytesMatch,
  MEDIA_MESSAGES,
  prepareDocument,
  preparedVoice,
  sanitizeFilename,
  scaledDimensions,
  waveformFromLevels,
} from "./media";

const CAPS: MediaCapabilities = {
  bucketId: "mesup-direct-media",
  imageMaxBytes: 2097152,
  thumbnailMaxBytes: 131072,
  voiceMaxBytes: 4194304,
  voiceMaxDurationMs: 300000,
  documentMaxBytes: 10485760,
  captionMaxLength: 1000,
};

describe("media preparation", () => {
  it("sanitizes filenames and scales without upscaling", () => {
    expect(sanitizeFilename("../تقرير\u202e.pdf")).toBe("تقرير.pdf");
    expect(scaledDimensions(3200, 1600, 1600)).toEqual({ width: 1600, height: 800 });
    expect(scaledDimensions(300, 200, 1600)).toEqual({ width: 300, height: 200 });
  });

  it("checks magic bytes for PDF, Office ZIP, and UTF-8 text", () => {
    expect(documentBytesMatch("pdf", new TextEncoder().encode("%PDF-1.7"))).toBe(true);
    expect(documentBytesMatch("pdf", new TextEncoder().encode("<html>"))).toBe(false);
    expect(documentBytesMatch("docx", new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1]))).toBe(true);
    expect(documentBytesMatch("txt", new TextEncoder().encode("أهلًا"))).toBe(true);
    expect(documentBytesMatch("txt", new Uint8Array([65, 0, 66]))).toBe(false);
  });

  it("refuses disguised, unsupported, and oversized documents in Arabic", async () => {
    await expect(
      prepareDocument(new File(["<script>"], "x.pdf", { type: "application/pdf" }), CAPS),
    ).rejects.toThrow(MEDIA_MESSAGES.documentMismatch);
    await expect(
      prepareDocument(new File(["x"], "x.zip", { type: "application/zip" }), CAPS),
    ).rejects.toThrow(MEDIA_MESSAGES.documentType);
    await expect(
      prepareDocument(new File(["x"], "x.svg", { type: "image/svg+xml" }), CAPS),
    ).rejects.toThrow(MEDIA_MESSAGES.documentType);
    const ok = await prepareDocument(
      new File(["%PDF-1.7 fabricated"], "تقرير.pdf", { type: "application/pdf" }),
      CAPS,
    );
    expect(ok).toMatchObject({
      kind: "document",
      mimeType: "application/pdf",
      originalName: "تقرير.pdf",
    });
  });

  it("builds a bounded waveform and enforces voice limits", () => {
    const wave = waveformFromLevels([0, 0.5, 1, 0.2]);
    expect(wave).toHaveLength(40);
    expect(wave.every((bar) => Number.isInteger(bar) && bar >= 0 && bar <= 100)).toBe(true);
    expect(preparedVoice(new Blob(["x"]), 1200, [0.4], CAPS)).toMatchObject({
      kind: "voice",
      mimeType: "audio/webm",
      durationMs: 1200,
    });
    expect(() => preparedVoice(new Blob(["x"]), 200, [], CAPS)).toThrow(MEDIA_MESSAGES.voiceShort);
    expect(() => preparedVoice(new Blob(["x"]), 300001, [], CAPS)).toThrow(MEDIA_MESSAGES.voiceBig);
  });
});
