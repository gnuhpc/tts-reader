import crypto from "crypto";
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

/**
 * Storage backend abstraction so the cache can run on Obsidian's
 * DataAdapter (vault-scoped, sandbox-friendly) in production and on plain
 * Node fs in tests.
 */
export interface CacheStorage {
  mkdir(path: string): Promise<void>;
  list(path: string): Promise<string[]>;
  stat(path: string): Promise<{ size: number; type: "file" | "folder" } | null>;
  read(path: string): Promise<string>;
  readBinary(path: string): Promise<ArrayBuffer>;
  write(path: string, data: string): Promise<void>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  rmdir(path: string, recursive: boolean): Promise<void>;
  exists(path: string): Promise<boolean>;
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
  storage: CacheStorage;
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
const AUDIO_FILE = "audio.bin";
const META_FILE = "meta.json";
const INDEX_FILE = "index.json";

/**
 * Persistent LRU cache for synthesized TTS audio. Each entry lives in its own
 * `<sha256>/` subfolder (audio.bin + meta.json) so eviction is a plain
 * recursive folder removal through the storage backend; the index.json
 * carries access times for LRU ordering and self-heals from the per-entry
 * metas when missing. Reads never throw (failures degrade to cache misses)
 * and writes are fire-and-forget so playback latency is unaffected.
 */
export class AudioDiskCache {
  private storage: CacheStorage;
  private cacheDir: string;
  private entries = new Map<string, DiskCacheEntry>();
  private totalBytes = 0;
  private enabled: boolean;
  private maxBytes: number;
  private initPromise: Promise<void> | null = null;
  private writing = new Set<string>();
  private persistTimer: number | null = null;
  private disposed = false;

  constructor(opts: AudioDiskCacheOptions) {
    this.storage = opts.storage;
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

  private entryDir(hash: string): string {
    return `${this.cacheDir}/${hash}`;
  }

  private audioPath(hash: string): string {
    return `${this.entryDir(hash)}/${AUDIO_FILE}`;
  }

  private metaPath(hash: string): string {
    return `${this.entryDir(hash)}/${META_FILE}`;
  }

  private indexFile(): string {
    return `${this.cacheDir}/${INDEX_FILE}`;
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
    await this.storage.mkdir(this.cacheDir);
    let loadedFromIndex = false;
    try {
      const raw = await this.storage.read(this.indexFile());
      const parsed = JSON.parse(raw) as DiskIndexFile;
      if (parsed && parsed.version === CACHE_FORMAT_VERSION && parsed.entries) {
        for (const [hash, meta] of Object.entries(parsed.entries)) {
          const stat = await this.storage.stat(this.audioPath(hash));
          const bytes = stat && stat.type === "file" ? stat.size : 0;
          if (bytes > 0) {
            this.entries.set(hash, { ...meta, bytes });
            this.totalBytes += bytes;
          }
        }
        loadedFromIndex = this.entries.size > 0 || Object.keys(parsed.entries).length === 0;
      }
    } catch {
      // no index yet (or unreadable) → rebuild below
    }
    if (loadedFromIndex) return;
    await this.rebuildFromEntryFolders();
  }

  private async rebuildFromEntryFolders(): Promise<void> {
    let children: string[] = [];
    try {
      children = await this.storage.list(this.cacheDir);
    } catch {
      return;
    }
    for (const child of children) {
      const name = child.split("/").pop() ?? "";
      if (!/^[0-9a-f]{64}$/.test(name)) continue;
      try {
        const stat = await this.storage.stat(`${child}/${AUDIO_FILE}`);
        if (!stat || stat.type !== "file" || stat.size === 0) continue;
        const rawMeta = await this.storage.read(`${child}/${META_FILE}`);
        const meta = JSON.parse(rawMeta) as DiskCacheEntry;
        this.entries.set(name, { ...meta, bytes: stat.size });
        this.totalBytes += stat.size;
      } catch {
        // malformed entry folder → skip it
      }
    }
    this.schedulePersist();
  }

  async get(key: string): Promise<SynthesizedChunk | null> {
    if (!this.enabled || this.disposed) return null;
    try {
      await this.ensureInit();
      const hash = this.hash(key);
      const meta = this.entries.get(hash);
      if (!meta) return null;
      const buf = await this.storage.readBinary(this.audioPath(hash));
      if (buf.byteLength === 0) {
        this.dropEntry(hash);
        return null;
      }
      meta.lastAccess = Date.now();
      this.schedulePersist();
      return {
        audioData: buf,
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
      await this.storage.mkdir(this.entryDir(hash));
      await this.storage.writeBinary(this.audioPath(hash), chunk.audioData);
      const meta: DiskCacheEntry = {
        key,
        mimeType: chunk.mimeType || "audio/mpeg",
        durationMs: chunk.durationMs,
        timings: chunk.timings ?? [],
        bytes: chunk.audioData.byteLength,
        createdAt: Date.now(),
        lastAccess: Date.now(),
      };
      await this.storage.write(this.metaPath(hash), JSON.stringify(meta));
      this.entries.set(hash, meta);
      this.totalBytes += meta.bytes;
      await this.evictIfNeeded();
      this.schedulePersist();
    } catch {
      try {
        await this.storage.rmdir(this.entryDir(hash), true);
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
    void this.storage.rmdir(this.entryDir(hash), true).catch(() => {});
    this.schedulePersist();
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
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      void this.persist();
    }, PERSIST_DEBOUNCE_MS);
  }

  private async persist(): Promise<void> {
    try {
      const payload: DiskIndexFile = {
        version: CACHE_FORMAT_VERSION,
        entries: Object.fromEntries(this.entries),
      };
      await this.storage.write(this.indexFile(), JSON.stringify(payload));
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
      await this.storage.rmdir(this.cacheDir, true);
      await this.storage.mkdir(this.cacheDir);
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
      window.clearTimeout(this.persistTimer);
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
