import { describe, expect, it, vi } from "vitest";
import { stopOtherAudio } from "./media-ui";

describe("voice playback", () => {
  it("keeps only one audio playing", () => {
    const first = { pause: vi.fn() } as unknown as HTMLAudioElement;
    const second = { pause: vi.fn() } as unknown as HTMLAudioElement;
    stopOtherAudio(first);
    stopOtherAudio(second);
    expect(first.pause).toHaveBeenCalledTimes(1);
    expect(second.pause).not.toHaveBeenCalled();
  });
});
