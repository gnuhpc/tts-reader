import crypto from "crypto";
import fsp from "fs/promises";
import path from "path";
import { SynthesizedChunk, WordTiming } from "../types";

/** Bump to invalidate every on-disk entry after a format/protocol change. */
const CACHE_FORMAT_VERSION = 1;

export const DEFAULT_AUDIO_CACHE_MAX_BYTES = 200 * 1024 * 1024;

/**
 * Canonical synthesis cache key shared by playback and export flows, so a
 * segment synthesized while reading is reused verbatim when exporting.
 */
export function makeAudioCacheKey(providerId: string, voiceId: string, text: string): string {
  return `${providerId}::${voiceId}::${text}`;
}

interface DiskCacheEntry {
  key: string;
  mimeType: string;
  durationMs?: number;
  timings: WordTiming[];
  bytes: number;
  createdAt: number;
  lastAccess: number;
}

interface DiskIndexFile {
  version: number;
  entries: Record<string, DiskCacheEntry>;
}

export interface AudioDiskCacheOptions {
  cacheDir: string;
  maxBytes?: number;
  enabled?: boolean;
}

export interface AudioDiskCacheStats {
  entries: number;
  totalBytes: number;
  maxBytes: number;
}

const PERSIST_DEBOUNCE_MS = 3000;

/**
 * Persistent LRU disk cache for synthesized TTS audio. Audio bytes live in
 * `<sha256>.bin` files; timings and metadata live in a single `index.json`.
 * Reads never throw (cache failures degrade to cache misses), and writes are
 * fire-and-forget so playback latency is unaffected.
 */
export class AudioDiskCache {
  private cacheDir: string;
  private entries = new Map<string, DiskCacheEntry>();
  private totalBytes = 0;
  private enabled: boolean;
  private maxBytes: number;
  private initPromise: Promise<void> | null = null;
  private writing = new Set<string>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(opts: AudioDiskCacheOptions) {
    this.cacheDir = opts.cacheDir;
    this.enabled = opts.enabled !== false;
    this.maxBytes =
      opts.maxBytes && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_AUDIO_CACHE_MAX_BYTES;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.schedulePersist();
  }

  setMaxBytes(maxBytes: number): void {
    const clamped = Math.max(50 * 1024 * 1024, Math.min(20 * 1024 * 1024 * 1024, maxBytes));
    this.maxBytes = clamped;
    void this.evictIfNeeded();
  }

  private hash(key: string): string {
    return crypto
      .createHash("sha256")
      .update(`v${CACHE_FORMAT_VERSION}|${key}`)
      .digest("hex");
  }

  private indexFile(): string {
    return path.join(this.cacheDir, "index.json");
  }

  private binFile(hash: string): string {
    return path.join(this.cacheDir, `${hash}.bin`);
  }

  private ensureInit(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.init().catch(() => {
        this.entries.clear();
        this.totalBytes = 0;
      });
    }
    return this.initPromise;
  }

  private async init(): Promise<void> {
    await fsp.mkdir(this.cacheDir, { recursive: true });
    try {
      const raw = await fsp.readFile(this.indexFile(), "utf-8");
      const parsed = JSON.parse(raw) as DiskIndexFile;
      if (parsed && parsed.version === CACHE_FORMAT_VERSION && parsed.entries) {
        for (const [hash, meta] of Object.entries(parsed.entries)) {
          try {
            const stat = await fsp.stat(this.binFile(hash));
            const bytes = stat.isFile() ? stat.size : 0;
            if (bytes > 0) {
              this.entries.set(hash, { ...meta, bytes });
              this.totalBytes += bytes;
            }
          } catch {
            // bin missing → drop the stale index entry
          }
        }
        return;
      }
    } catch {
      // no index yet (or unreadable) → rebuild below
    }
    await this.rebuildFromOrphans();
  }

  private async rebuildFromOrphans(): Promise<void> {
    let names: string[] = [];
    try {
      names = await fsp.readdir(this.cacheDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.endsWith(".bin") || name === "index.json") {
        try {
          await fsp.unlink(path.join(this.cacheDir, name));
        } catch {
          // ignore
        }
      }
    }
  }

  async get(key: string): Promise<SynthesizedChunk | null> {
    if (!this.enabled || this.disposed) return null;
    try {
      await this.ensureInit();
      const hash = this.hash(key);
      const meta = this.entries.get(hash);
      if (!meta) return null;
      const buf = await fsp.readFile(this.binFile(hash));
      if (buf.byteLength === 0) {
        this.dropEntry(hash);
        return null;
      }
      meta.lastAccess = Date.now();
      this.schedulePersist();
      const audioData = buf.buffer.slice(
        buf.byteOffset,
        buf.byteOffset + buf.byteLength
      ) as ArrayBuffer;
      return {
        audioData,
        mimeType: meta.mimeType,
        timings: meta.timings ?? [],
        durationMs: meta.durationMs,
      };
    } catch {
      return null;
    }
  }

  put(key: string, chunk: SynthesizedChunk): void {
    if (!this.enabled || this.disposed) return;
    if (!chunk || !chunk.audioData || chunk.audioData.byteLength === 0 || chunk.isDirectSpeech) {
      return;
    }
    void this.putAsync(key, chunk).catch(() => {});
  }

  private async putAsync(key: string, chunk: SynthesizedChunk): Promise<void> {
    await this.ensureInit();
    const hash = this.hash(key);
    if (this.entries.has(hash) || this.writing.has(hash)) return;
    this.writing.add(hash);
    try {
      const bytes = new Uint8Array(chunk.audioData);
      await fsp.writeFile(this.binFile(hash), bytes);
      this.entries.set(hash, {
        key,
        mimeType: chunk.mimeType || "audio/mpeg",
        durationMs: chunk.durationMs,
        timings: chunk.timings ?? [],
        bytes: bytes.byteLength,
        createdAt: Date.now(),
        lastAccess: Date.now(),
      });
      this.totalBytes += bytes.byteLength;
      await this.evictIfNeeded();
      this.schedulePersist();
    } catch {
      try {
        await fsp.unlink(this.binFile(hash));
      } catch {
        // ignore
      }
    } finally {
      this.writing.delete(hash);
    }
  }

  private dropEntry(hash: string): void {
    const meta = this.entries.get(hash);
    if (!meta) return;
    this.entries.delete(hash);
    this.totalBytes -= meta.bytes;
    void fsp.unlink(this.binFile(hash)).catch(() => {});
  }

  private async evictIfNeeded(): Promise<void> {
    if (this.totalBytes <= this.maxBytes) return;
    const byAge = [...this.entries.entries()].sort((a, b) => a[1].lastAccess - b[1].lastAccess);
    for (const [hash] of byAge) {
      if (this.totalBytes <= this.maxBytes) break;
      this.dropEntry(hash);
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer || this.disposed) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persist();
    }, PERSIST_DEBOUNCE_MS);
    if (typeof this.persistTimer.unref === "function") this.persistTimer.unref();
  }

  private async persist(): Promise<void> {
    try {
      const payload: DiskIndexFile = {
        version: CACHE_FORMAT_VERSION,
        entries: Object.fromEntries(this.entries),
      };
      const tmp = `${this.indexFile()}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(payload));
      await fsp.rename(tmp, this.indexFile());
    } catch {
      // persisting the index is best-effort; a lost index self-heals via rebuild
    }
  }

  async clear(): Promise<void> {
    try {
      await this.ensureInit();
    } catch {
      // ignore
    }
    for (const hash of [...this.entries.keys()]) {
      this.dropEntry(hash);
    }
    this.entries.clear();
    this.totalBytes = 0;
    try {
      await fsp.unlink(this.indexFile());
    } catch {
      // ignore
    }
    this.schedulePersist();
  }

  async getStats(): Promise<AudioDiskCacheStats> {
    await this.ensureInit();
    return {
      entries: this.entries.size,
      totalBytes: this.totalBytes,
      maxBytes: this.maxBytes,
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    void this.persist();
  }
}

export function formatCacheBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(0, Math.round(bytes / 1024))} KB`;
}
