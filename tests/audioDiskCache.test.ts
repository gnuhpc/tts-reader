import { describe, it, expect } from "vitest";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import {
  AudioDiskCache,
  formatCacheBytes,
  makeAudioCacheKey,
} from "../src/player/AudioDiskCache";
import { AudioEngine } from "../src/player/AudioEngine";
import { exportSegmentsToAudio } from "../src/player/AudioExporter";
import { SynthesizedChunk, SpeechSegment, TtsProvider } from "../src/types";

function makeSegment(id: number, text: string): SpeechSegment {
  const start = id * 10;
  const end = start + text.length;
  return { id, text, cleanStart: start, cleanEnd: end, sourceStart: start, sourceEnd: end };
}

async function makeTempCacheDir(): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), "tts-reader-cache-"));
}

function makeWavChunk(bytes: number, timings = 1): SynthesizedChunk {
  const pcm = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) pcm[i] = i % 251;
  const header = new Uint8Array(44);
  const sig = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) header[offset + i] = s.charCodeAt(i);
  };
  sig(0, "RIFF");
  sig(8, "WAVE");
  sig(12, "fmt ");
  new DataView(header.buffer).setUint32(16, 16, true);
  new DataView(header.buffer).setUint16(20, 1, true);
  new DataView(header.buffer).setUint16(22, 1, true);
  new DataView(header.buffer).setUint32(24, 16000, true);
  new DataView(header.buffer).setUint32(28, 32000, true);
  new DataView(header.buffer).setUint16(32, 2, true);
  new DataView(header.buffer).setUint16(34, 16, true);
  sig(36, "data");
  new DataView(header.buffer).setUint32(40, bytes, true);
  const out = new Uint8Array(44 + bytes);
  out.set(header, 0);
  out.set(pcm, 44);
  return {
    audioData: out.buffer,
    mimeType: "audio/wav",
    timings: Array.from({ length: timings }, (_, i) => ({
      text: `词${i}`,
      charOffset: i,
      charLength: 2,
      startMs: i * 100,
      durationMs: 80,
    })),
    durationMs: bytes / 32,
  };
}

describe("AudioDiskCache", () => {
  it("roundtrips a chunk (audio bytes, mime, timings, duration) via put/get", async () => {
    const dir = await makeTempCacheDir();
    const cache = new AudioDiskCache({ cacheDir: dir });
    const chunk = makeWavChunk(32000, 3);
    const key = makeAudioCacheKey("edge", "zh-CN-XiaoxiaoNeural", "你好世界");

    cache.put(key, chunk);
    await new Promise((r) => setTimeout(r, 50));

    const hit = await cache.get(key);
    expect(hit).not.toBeNull();
    expect(hit!.audioData.byteLength).toBe(chunk.audioData.byteLength);
    expect(hit!.mimeType).toBe("audio/wav");
    expect(hit!.timings).toHaveLength(3);
    expect(hit!.timings[0]).toMatchObject({ text: "词0", startMs: 0 });
    expect(hit!.durationMs).toBe(chunk.durationMs);

    const stats = await cache.getStats();
    expect(stats.entries).toBe(1);
    expect(stats.totalBytes).toBe(chunk.audioData.byteLength);
    cache.dispose();
  });

  it("survives a fresh instance (index reload) and returns null for misses", async () => {
    const dir = await makeTempCacheDir();
    const key = makeAudioCacheKey("readify", "prompt_abc", "第二段");
    const cache1 = new AudioDiskCache({ cacheDir: dir });
    cache1.put(key, makeWavChunk(16000, 2));
    await new Promise((r) => setTimeout(r, 50));
    cache1.dispose();
    await new Promise((r) => setTimeout(r, 50)); // let dispose persist the index

    const cache2 = new AudioDiskCache({ cacheDir: dir });
    const hit = await cache2.get(key);
    expect(hit).not.toBeNull();
    expect(hit!.audioData.byteLength).toBe(44 + 16000);
    const miss = await cache2.get(makeAudioCacheKey("readify", "prompt_abc", "未缓存的文本"));
    expect(miss).toBeNull();
    cache2.dispose();
  });

  it("evicts least-recently-used entries when the size cap is exceeded", async () => {
    const dir = await makeTempCacheDir();
    const cache = new AudioDiskCache({ cacheDir: dir, maxBytes: 50 * 1024 });
    const chunk = makeWavChunk(20 * 1024, 0);

    cache.put("k1", chunk);
    await new Promise((r) => setTimeout(r, 30));
    cache.put("k2", chunk);
    await new Promise((r) => setTimeout(r, 30));
    // Touch k1 so k2 becomes the LRU victim.
    await cache.get("k1");
    cache.put("k3", chunk);
    await new Promise((r) => setTimeout(r, 50));

    expect(await cache.get("k1")).not.toBeNull();
    expect(await cache.get("k3")).not.toBeNull();
    expect(await cache.get("k2")).toBeNull();
    const stats = await cache.getStats();
    expect(stats.totalBytes).toBeLessThanOrEqual(50 * 1024);
    cache.dispose();
  });

  it("clear() removes all entries and freed bytes are reported via stats", async () => {
    const dir = await makeTempCacheDir();
    const cache = new AudioDiskCache({ cacheDir: dir });
    cache.put("a", makeWavChunk(32000, 0));
    cache.put("b", makeWavChunk(32000, 0));
    await new Promise((r) => setTimeout(r, 50));
    expect((await cache.getStats()).entries).toBe(2);

    await cache.clear();
    const stats = await cache.getStats();
    expect(stats.entries).toBe(0);
    expect(stats.totalBytes).toBe(0);
    expect(await cache.get("a")).toBeNull();
    cache.dispose();
  });

  it("disabled cache is a no-op for put and get", async () => {
    const dir = await makeTempCacheDir();
    const cache = new AudioDiskCache({ cacheDir: dir, enabled: false });
    cache.put("x", makeWavChunk(32000, 0));
    await new Promise((r) => setTimeout(r, 30));
    expect(await cache.get("x")).toBeNull();
    expect((await cache.getStats()).entries).toBe(0);
    cache.dispose();
  });

  it("formats byte sizes for humans", () => {
    expect(formatCacheBytes(200 * 1024 * 1024)).toBe("200.0 MB");
    expect(formatCacheBytes(2 * 1024 * 1024 * 1024)).toBe("2.00 GB");
    expect(formatCacheBytes(512 * 1024)).toBe("512 KB");
  });
});

describe("AudioEngine disk cache integration", () => {
  it("persists synthesized audio to disk and reuses it in a fresh engine instance", async () => {
    const dir = await makeTempCacheDir();
    const cache = new AudioDiskCache({ cacheDir: dir });
    let synthCalls = 0;
    const provider: TtsProvider = {
      id: "edge",
      name: "Mock",
      listVoices: async () => [],
      synthesize: async () => {
        synthCalls++;
        return makeWavChunk(32000, 2);
      },
      testConnection: async () => ({ ok: true, message: "ok" }),
    };

    const engine1 = new AudioEngine(cache);
    await engine1.fetchChunk(provider, "缓存复用测试", { voiceId: "v1" });
    await new Promise((r) => setTimeout(r, 50));
    expect(synthCalls).toBe(1);

    // Fresh engine (empty memory cache) must be served from disk.
    const engine2 = new AudioEngine(cache);
    const entry = await engine2.fetchChunk(provider, "缓存复用测试", { voiceId: "v1" });
    expect(synthCalls).toBe(1);
    expect(entry.chunk.audioData.byteLength).toBe(44 + 32000);
    expect(entry.chunk.timings).toHaveLength(2);
    engine1.dispose();
    engine2.dispose();
    cache.dispose();
  });
});

describe("exportSegmentsToAudio cache reuse", () => {
  it("only synthesizes cache misses and feeds new segments back into the cache", async () => {
    const dir = await makeTempCacheDir();
    const cache = new AudioDiskCache({ cacheDir: dir });
    const voiceId = "zh-CN-XiaoxiaoNeural";
    const provider: TtsProvider = {
      id: "edge",
      name: "Mock",
      listVoices: async () => [],
      synthesize: async (text: string) => {
        if (text === "已朗读的句子") throw new Error("cached segment must not be re-synthesized");
        return makeWavChunk(32000, 1);
      },
      testConnection: async () => ({ ok: true, message: "ok" }),
    };

    // Simulate "already generated while reading".
    cache.put(makeAudioCacheKey(provider.id, voiceId, "已朗读的句子"), makeWavChunk(32000, 1));
    await new Promise((r) => setTimeout(r, 50));

    const exportCache = {
      get: (text: string) => cache.get(makeAudioCacheKey(provider.id, voiceId, text)),
      put: (text: string, chunk: SynthesizedChunk) =>
        cache.put(makeAudioCacheKey(provider.id, voiceId, text), chunk),
    };

    const result = await exportSegmentsToAudio(
      provider,
      [makeSegment(0, "已朗读的句子"), makeSegment(1, "全新句子"), makeSegment(2, "全新句子")],
      { voiceId },
      undefined,
      undefined,
      2,
      exportCache
    );

    expect(result.segmentCount).toBe(3);
    expect(result.extension).toBe("wav");
    expect(result.audioData.byteLength).toBe(44 + 32000 * 3);
    // The fresh segment is now cached for future exports.
    await new Promise((r) => setTimeout(r, 50));
    expect(
      await cache.get(makeAudioCacheKey(provider.id, voiceId, "全新句子"))
    ).not.toBeNull();
    cache.dispose();
  });
});
