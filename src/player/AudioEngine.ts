import { SynthesizedChunk, SynthesizeOptions, TtsProvider, WordTiming } from "../types";
import { estimateWordTimings } from "../tts/timingEstimator";
import { AudioDiskCache, makeAudioCacheKey } from "./AudioDiskCache";
import { t } from "../i18n";

interface CachedAudio {
  key: string;
  chunk: SynthesizedChunk;
  objectUrl: string | null;
}

export interface AudioPlayCallbacks {
  onPlay?: () => void;
  onPause?: () => void;
  onDurationLoaded?: (durationSec: number) => void;
  onTimeUpdate?: (currentTimeSec: number, durationSec: number) => void;
  onWordBoundary?: (timing: WordTiming) => void;
  onEnded?: () => void;
  onError?: (err: Error) => void;
}

/**
 * Manages lookahead TTS synthesis prefetching, LRU audio blob caching,
 * gapless HTMLAudioElement playback (0.5x-3.0x with pitch preservation),
 * and 60fps requestAnimationFrame word-boundary synchronization. Synthesized
 * audio is additionally persisted through the optional AudioDiskCache so
 * later reads and audio exports reuse it without re-synthesis.
 */
export class AudioEngine {
  private cache = new Map<string, CachedAudio>();
  private inflight = new Map<string, Promise<CachedAudio>>();
  private maxCacheEntries = 24;
  private diskCache: AudioDiskCache | null;
  private audioEl: HTMLAudioElement | null = null;
  private rafId: number | null = null;
  private activeTimings: WordTiming[] = [];
  private lastTimingIndex = -1;
  private activeCallbacks: AudioPlayCallbacks | null = null;
  private playbackRate = 1.0;
  private abortController = new AbortController();

  constructor(diskCache?: AudioDiskCache | null) {
    this.diskCache = diskCache ?? null;
  }

  makeCacheKey(providerId: string, voiceId: string, text: string): string {
    return makeAudioCacheKey(providerId, voiceId, text);
  }

  setPlaybackRate(rate: number): void {
    const clamped = Math.max(0.5, Math.min(3.0, Number(rate) || 1.0));
    this.playbackRate = clamped;
    if (this.audioEl) {
      this.audioEl.playbackRate = clamped;
      this.setPreservesPitch(this.audioEl, true);
    }
  }

  getPlaybackRate(): number {
    return this.playbackRate;
  }

  private setPreservesPitch(el: HTMLAudioElement, value: boolean): void {
    const anyEl = el as unknown as {
      preservesPitch?: boolean;
      webkitPreservesPitch?: boolean;
      mozPreservesPitch?: boolean;
    };
    if ("preservesPitch" in anyEl) anyEl.preservesPitch = value;
    if ("webkitPreservesPitch" in anyEl) anyEl.webkitPreservesPitch = value;
    if ("mozPreservesPitch" in anyEl) anyEl.mozPreservesPitch = value;
  }

  async fetchChunk(
    provider: TtsProvider,
    text: string,
    options: SynthesizeOptions
  ): Promise<CachedAudio> {
    const key = this.makeCacheKey(provider.id, options.voiceId, text);
    const hit = this.cache.get(key);
    if (hit) {
      // Refresh LRU order
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }

    const existing = this.inflight.get(key);
    if (existing) return existing;

    const signal = this.abortController.signal;
    const promise = (async () => {
      if (this.diskCache) {
        const diskChunk = await this.diskCache.get(key);
        if (diskChunk) {
          const entry = this.buildEntry(key, diskChunk);
          this.putCache(entry);
          return entry;
        }
      }
      const chunk = await provider.synthesize(text, options, signal);
      const entry = this.buildEntry(key, chunk);
      this.putCache(entry);
      this.diskCache?.put(key, chunk);
      return entry;
    })().finally(() => {
      this.inflight.delete(key);
    });

    this.inflight.set(key, promise);
    return promise;
  }

  private buildEntry(key: string, chunk: SynthesizedChunk): CachedAudio {
    let objectUrl: string | null = null;
    if (
      !chunk.isDirectSpeech &&
      chunk.audioData.byteLength > 0 &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    ) {
      const blob = new Blob([chunk.audioData], { type: chunk.mimeType || "audio/mpeg" });
      objectUrl = URL.createObjectURL(blob);
    }
    return { key, chunk, objectUrl };
  }

  prefetch(
    provider: TtsProvider,
    texts: string[],
    options: SynthesizeOptions
  ): void {
    for (const text of texts) {
      if (!text.trim()) continue;
      const key = this.makeCacheKey(provider.id, options.voiceId, text);
      if (this.cache.has(key) || this.inflight.has(key)) continue;
      void this.fetchChunk(provider, text, options).catch(() => {
        // Ignore background prefetch errors; active playback will surface real errors
      });
    }
  }

  private putCache(entry: CachedAudio): void {
    if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) {
        const old = this.cache.get(oldestKey);
        if (old?.objectUrl && typeof URL !== "undefined") {
          URL.revokeObjectURL(old.objectUrl);
        }
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(entry.key, entry);
  }

  async playCached(
    entry: CachedAudio,
    text: string,
    callbacks: AudioPlayCallbacks,
    startOffsetSec = 0
  ): Promise<void> {
    this.stopAudioOnly();
    this.activeCallbacks = callbacks;
    this.lastTimingIndex = -1;

    if (!entry.objectUrl) {
      throw new Error("Audio blob URL unavailable for playback");
    }

    const audio = new Audio(entry.objectUrl);
    audio.preload = "auto";
    audio.playbackRate = this.playbackRate;
    this.setPreservesPitch(audio, true);
    this.audioEl = audio;

    this.activeTimings = entry.chunk.timings.slice();

    audio.addEventListener("loadedmetadata", () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        callbacks.onDurationLoaded?.(audio.duration);
        if (this.activeTimings.length === 0) {
          this.activeTimings = estimateWordTimings(text, audio.duration * 1000);
        }
        if (startOffsetSec > 0) {
          audio.currentTime = Math.min(startOffsetSec, Math.max(0, audio.duration - 0.05));
        }
      }
    });

    audio.addEventListener("timeupdate", () => {
      const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
      callbacks.onTimeUpdate?.(audio.currentTime || 0, dur);
    });

    audio.addEventListener("play", () => {
      callbacks.onPlay?.();
      this.startSyncLoop();
    });

    audio.addEventListener("pause", () => {
      this.stopSyncLoop();
      if (!audio.ended) {
        callbacks.onPause?.();
      }
    });

    audio.addEventListener("ended", () => {
      this.stopSyncLoop();
      callbacks.onEnded?.();
    });

    audio.addEventListener("error", () => {
      this.stopSyncLoop();
      callbacks.onError?.(new Error(t("playback.decodeError")));
    });

    await audio.play();
  }

  pause(): void {
    this.stopSyncLoop();
    if (this.audioEl && !this.audioEl.paused) {
      this.audioEl.pause();
    }
  }

  async resume(): Promise<void> {
    if (this.audioEl && this.audioEl.paused) {
      this.audioEl.playbackRate = this.playbackRate;
      await this.audioEl.play();
    }
  }

  getCurrentTimeSec(): number {
    return this.audioEl ? this.audioEl.currentTime || 0 : 0;
  }

  getDurationSec(): number {
    return this.audioEl && Number.isFinite(this.audioEl.duration) ? this.audioEl.duration : 0;
  }

  seekLocal(targetSec: number): boolean {
    if (!this.audioEl || !Number.isFinite(this.audioEl.duration) || this.audioEl.duration <= 0) {
      return false;
    }
    const clamped = Math.max(0, Math.min(targetSec, Math.max(0, this.audioEl.duration - 0.05)));
    this.audioEl.currentTime = clamped;
    this.lastTimingIndex = -1;
    const idx = this.findTimingAt(clamped * 1000);
    if (idx !== -1) {
      this.lastTimingIndex = idx;
      this.activeCallbacks?.onWordBoundary?.(this.activeTimings[idx]);
    }
    this.activeCallbacks?.onTimeUpdate?.(clamped, this.audioEl.duration);
    return true;
  }

  private startSyncLoop(): void {
    this.stopSyncLoop();
    const tick = () => {
      if (!this.audioEl || this.audioEl.paused || this.audioEl.ended) {
        this.rafId = null;
        return;
      }
      const nowMs = this.audioEl.currentTime * 1000;
      if (this.activeTimings.length > 0) {
        const idx = this.findTimingAt(nowMs);
        if (idx !== -1 && idx !== this.lastTimingIndex) {
          this.lastTimingIndex = idx;
          this.activeCallbacks?.onWordBoundary?.(this.activeTimings[idx]);
        }
      }
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  private findTimingAt(timeMs: number): number {
    const list = this.activeTimings;
    let lo = 0;
    let hi = list.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].startMs <= timeMs) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  private stopSyncLoop(): void {
    if (this.rafId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  stopAudioOnly(): void {
    this.stopSyncLoop();
    if (this.audioEl) {
      try {
        this.audioEl.pause();
        this.audioEl.src = "";
        this.audioEl.load();
      } catch {
        // ignore
      }
      this.audioEl = null;
    }
    this.activeTimings = [];
    this.lastTimingIndex = -1;
    this.activeCallbacks = null;
  }

  abortPending(): void {
    this.abortController.abort();
    this.abortController = new AbortController();
    this.inflight.clear();
  }

  stopAndReset(): void {
    this.stopAudioOnly();
    this.abortPending();
  }

  clearCache(): void {
    this.abortPending();
    for (const entry of this.cache.values()) {
      if (entry.objectUrl && typeof URL !== "undefined") {
        URL.revokeObjectURL(entry.objectUrl);
      }
    }
    this.cache.clear();
  }

  dispose(): void {
    this.stopAudioOnly();
    this.clearCache();
  }
}
