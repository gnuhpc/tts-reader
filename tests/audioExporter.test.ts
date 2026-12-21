import { describe, it, expect, vi } from "vitest";
import {
  exportSegmentsToAudio,
  mergeAudioChunks,
  parseWavFormat,
  sanitizeAudioFileName,
  stripMp3Tags,
} from "../src/player/AudioExporter";
import {
  computeGlobalElapsedSec,
  estimateSegmentDurationSec,
  formatPlaybackTime,
  resolveGlobalTimePosition,
} from "../src/player/timeline";
import { wrapPcmAsWav } from "../src/tts/timingEstimator";
import { SpeechSegment, SynthesizedChunk, TtsProvider } from "../src/types";

describe("AudioExporter", () => {
  it("strips ID3v2 and ID3v1 tags when concatenating MP3 frames", () => {
    // Construct fake ID3v2 (10B header + 4B body) + MPEG payload [0xff, 0xfb, 1, 2]
    const id3v2 = new Uint8Array([
      0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04,
      0x01, 0x02, 0x03, 0x04,
      0xff, 0xfb, 0x11, 0x22,
    ]);
    const stripped = stripMp3Tags(id3v2);
    expect(Array.from(stripped)).toEqual([0xff, 0xfb, 0x11, 0x22]);

    const merged = mergeAudioChunks([
      { audioData: id3v2.buffer, mimeType: "audio/mpeg" },
      { audioData: new Uint8Array([0xff, 0xfb, 0x33, 0x44]).buffer, mimeType: "audio/mpeg" },
    ]);
    expect(merged.extension).toBe("mp3");
    expect(Array.from(new Uint8Array(merged.audioData))).toEqual([
      0xff, 0xfb, 0x11, 0x22, 0xff, 0xfb, 0x33, 0x44,
    ]);
  });

  it("merges multiple WAV chunks preserving sampleRate and channels", () => {
    const wav1 = wrapPcmAsWav(new Uint8Array([1, 2, 3, 4]), 24000, 1, 16);
    const wav2 = wrapPcmAsWav(new Uint8Array([5, 6, 7, 8]), 24000, 1, 16);
    const merged = mergeAudioChunks([
      { audioData: wav1, mimeType: "audio/wav" },
      { audioData: wav2, mimeType: "audio/wav" },
    ]);
    expect(merged.extension).toBe("wav");
    expect(merged.audioData.byteLength).toBe(44 + 8);
    expect(parseWavFormat(new Uint8Array(merged.audioData))).toEqual({
      sampleRate: 24000,
      channels: 1,
      bitsPerSample: 16,
    });
  });

  it("exports segments in exact order with progress callbacks and rejects webspeech", async () => {
    const segments: SpeechSegment[] = [
      { id: 0, text: "第一句", cleanStart: 0, cleanEnd: 3, sourceStart: 0, sourceEnd: 3 },
      { id: 1, text: "第二句", cleanStart: 4, cleanEnd: 7, sourceStart: 4, sourceEnd: 7 },
      { id: 2, text: "第三句", cleanStart: 8, cleanEnd: 11, sourceStart: 8, sourceEnd: 11 },
    ];
    const provider: TtsProvider = {
      id: "edge",
      name: "Mock Edge",
      listVoices: async () => [],
      synthesize: vi.fn(async (text: string): Promise<SynthesizedChunk> => {
        const byte = text === "第一句" ? 0xaa : text === "第二句" ? 0xbb : 0xcc;
        return {
          audioData: new Uint8Array([0xff, 0xfb, byte]).buffer,
          mimeType: "audio/mpeg",
          timings: [],
        };
      }),
      testConnection: async () => ({ ok: true, message: "ok" }),
    };

    const progressSteps: number[] = [];
    const res = await exportSegmentsToAudio(
      provider,
      segments,
      { voiceId: "zh-CN-XiaoxiaoNeural" },
      (p) => progressSteps.push(p.completed),
      undefined,
      2
    );

    expect(res.segmentCount).toBe(3);
    expect(res.extension).toBe("mp3");
    expect(progressSteps).toEqual([1, 2, 3]);
    expect(Array.from(new Uint8Array(res.audioData))).toEqual([
      0xff, 0xfb, 0xaa, 0xff, 0xfb, 0xbb, 0xff, 0xfb, 0xcc,
    ]);

    const wsProvider: TtsProvider = { ...provider, id: "webspeech" };
    await expect(
      exportSegmentsToAudio(wsProvider, segments, { voiceId: "" })
    ).rejects.toThrow(/Web Speech/);
  });

  it("sanitizes filenames safely", () => {
    expect(sanitizeAudioFileName("A16Z: Palantir/解读*2026?")).toBe("A16Z_ Palantir_解读_2026_");
  });
});

describe("timeline helpers", () => {
  it("formats seconds cleanly into M:SS and H:MM:SS", () => {
    expect(formatPlaybackTime(0)).toBe("0:00");
    expect(formatPlaybackTime(5.9)).toBe("0:05");
    expect(formatPlaybackTime(65)).toBe("1:05");
    expect(formatPlaybackTime(3661)).toBe("1:01:01");
  });

  it("estimates realistic durations and resolves +/-10s cross-segment seeks accurately", () => {
    expect(estimateSegmentDurationSec("这是一个中文测试句子，包含停顿。")).toBeGreaterThan(2);
    const durations = [4, 6, 8, 5]; // cumulative: 0..4, 4..10, 10..18, 18..23

    // Starting at segment 1, offset 2s => global = 6s
    const cur = computeGlobalElapsedSec(durations, 1, 2);
    expect(cur).toBe(6);

    // +10s => global 16s => segment 2, offset 6s
    expect(resolveGlobalTimePosition(durations, cur + 10)).toEqual({
      segmentIndex: 2,
      offsetSec: 6,
    });

    // -10s from 6s => clamped to 0s => segment 0, offset 0s
    expect(resolveGlobalTimePosition(durations, cur - 10)).toEqual({
      segmentIndex: 0,
      offsetSec: 0,
    });
  });
});
