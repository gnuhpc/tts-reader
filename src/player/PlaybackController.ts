import {
  PlaybackPositionRecord,
  PlaybackSnapshot,
  PlaybackStatus,
  ReadifyPluginSettings,
  SpeechSegment,
  TtsProviderId,
} from "../types";
import { DocumentAdapter } from "../adapters/DocumentAdapter";
import { ProviderRegistry } from "../tts/ProviderRegistry";
import { AudioEngine } from "./AudioEngine";
import { AudioDiskCache } from "./AudioDiskCache";
import { t } from "../i18n";
import { buildSegmentsFromPlainText } from "../text/segmenter";
import {
  computeGlobalElapsedSec,
  estimateSegmentDurationSec,
  resolveGlobalTimePosition,
} from "./timeline";

export type SnapshotListener = (snapshot: PlaybackSnapshot) => void;

export interface PositionResumedInfo {
  segmentIndex: number;
  totalSegments: number;
  offsetSec: number;
}

const MAX_POSITION_RECORDS = 100;

/**
 * Picks the segment to resume from. Returns `exact: true` when the saved
 * segment still starts at the saved source offset (same document state), so
 * the caller may also restore the intra-segment audio offset; otherwise the
 * segment containing the saved source offset is used (document edited) and
 * the offset restarts at 0.
 */
export function resolveResumeIndex(
  saved: PlaybackPositionRecord,
  segments: SpeechSegment[],
  fallback: number
): { index: number; exact: boolean } {
  if (saved.segmentIndex >= 0 && saved.segmentIndex < segments.length) {
    if (segments[saved.segmentIndex].sourceStart === saved.sourceOffset) {
      return { index: saved.segmentIndex, exact: true };
    }
  }
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].sourceEnd > saved.sourceOffset) {
      return { index: i, exact: false };
    }
  }
  return { index: fallback, exact: false };
}

/** Keeps only the most recently updated position records (by updatedAt). */
export function prunePositionRecords(
  positions: Record<string, PlaybackPositionRecord>,
  maxEntries = MAX_POSITION_RECORDS
): void {
  const keys = Object.keys(positions);
  if (keys.length <= maxEntries) return;
  keys
    .sort((a, b) => (positions[a].updatedAt ?? 0) - (positions[b].updatedAt ?? 0))
    .slice(0, keys.length - maxEntries)
    .forEach((k) => delete positions[k]);
}

export class PlaybackController {
  private registry: ProviderRegistry;
  private audioEngine: AudioEngine;
  private getSettings: () => ReadifyPluginSettings;
  private saveSettings: () => Promise<void>;

  private adapter: DocumentAdapter | null = null;
  private segments: SpeechSegment[] = [];
  private segmentDurations: number[] = [];
  private realDurationFlags: boolean[] = [];
  private currentIndex = 0;
  private localElapsedSec = 0;
  private lastEmitTimeMs = 0;
  private status: PlaybackStatus = "idle";
  private errorMessage: string | undefined;
  private adHocTitle = "";
  private listeners = new Set<SnapshotListener>();
  private runGeneration = 0;

  /** Fired after a document resumes from a saved reading position. */
  onPositionResumed?: (info: PositionResumedInfo) => void;
  private activeUtterance: SpeechSynthesisUtterance | null = null;

  constructor(
    registry: ProviderRegistry,
    getSettings: () => ReadifyPluginSettings,
    saveSettings: () => Promise<void>,
    diskCache?: AudioDiskCache | null
  ) {
    this.registry = registry;
    this.getSettings = getSettings;
    this.saveSettings = saveSettings;
    this.audioEngine = new AudioEngine(diskCache);
    this.audioEngine.setPlaybackRate(getSettings().playbackRate);
  }

  subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => this.listeners.delete(listener);
  }

  getSnapshot(): PlaybackSnapshot {
    const s = this.getSettings();
    const cur = this.segments[this.currentIndex];
    const totalDurationSec = this.segmentDurations.reduce((a, b) => a + b, 0);
    const currentTimeSec = computeGlobalElapsedSec(
      this.segmentDurations,
      this.currentIndex,
      this.localElapsedSec
    );
    return {
      status: this.status,
      documentTitle: this.adapter?.title || this.adHocTitle || "未选择文档",
      filePath: this.adapter?.filePath || "",
      documentKind: this.adapter?.kind ?? null,
      currentIndex: this.currentIndex,
      totalSegments: this.segments.length,
      currentText: cur?.text ?? "",
      currentTimeSec,
      totalDurationSec,
      rate: s.playbackRate,
      providerId: s.providerId,
      voiceId: this.registry.getActiveVoiceId(s),
      errorMessage: this.errorMessage,
    };
  }

  /**
   * Immediately kicks off synthesis for segments [currentIndex, currentIndex + prefetchCount]
   * in parallel. Called on startDocument and on resume to keep the pipeline warm.
   */
  private warmupPipeline(settings?: ReadifyPluginSettings): void {
    const s = settings ?? this.getSettings();
    if (s.providerId === "webspeech") return;
    const provider = this.registry.get(s.providerId);
    if (provider.id === "webspeech") return;
    const voiceId = this.registry.getActiveVoiceId(s);
    const depth = Math.max(1, s.prefetchCount);
    const texts = this.segments
      .slice(this.currentIndex, this.currentIndex + depth + 1)
      .map((seg) => seg.text)
      .filter((t) => t.trim());
    if (texts.length > 0) {
      this.audioEngine.prefetch(provider, texts, { voiceId, rate: 1.0 });
    }
  }

  private initDurations(segments: SpeechSegment[]): void {
    this.segmentDurations = segments.map((seg) => estimateSegmentDurationSec(seg.text));
    this.realDurationFlags = new Array<boolean>(segments.length).fill(false);
    this.localElapsedSec = 0;
  }

  private updateRealSegmentDuration(index: number, realSec: number): void {
    if (index < 0 || index >= this.segmentDurations.length || realSec <= 0) return;
    const prevEst = this.segmentDurations[index];
    this.segmentDurations[index] = realSec;
    this.realDurationFlags[index] = true;

    // Gently calibrate remaining un-measured segments using observed speaking rate ratio
    if (prevEst > 0.2) {
      const ratio = Math.max(0.6, Math.min(1.6, realSec / prevEst));
      const blend = 1 + (ratio - 1) * 0.25;
      for (let i = 0; i < this.segmentDurations.length; i++) {
        if (!this.realDurationFlags[i]) {
          this.segmentDurations[i] = Math.max(0.5, this.segmentDurations[i] * blend);
        }
      }
    }
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const l of this.listeners) {
      try {
        l(snap);
      } catch {
        // ignore listener error
      }
    }
  }

  async startDocument(
    adapter: DocumentAdapter,
    options?: { fromCursor?: boolean; selectionOnly?: boolean; resumeSaved?: boolean }
  ): Promise<boolean> {
    this.stop(false);
    this.adapter = adapter;
    this.adHocTitle = "";

    const extracted = adapter.extractSegments({
      fromCursor: options?.fromCursor,
      selectionOnly: options?.selectionOnly,
    });
    if (extracted.segments.length === 0) {
      this.status = "idle";
      this.errorMessage = t("notice.noReadableText");
      this.emit();
      return false;
    }

    this.segments = extracted.segments;
    this.initDurations(this.segments);
    let startIdx = extracted.startIndex;
    let resumeOffsetSec = 0;
    let resumedFromSaved = false;

    const settings = this.getSettings();
    if (
      options?.resumeSaved &&
      !options.fromCursor &&
      !options.selectionOnly &&
      settings.rememberPosition
    ) {
      const saved = settings.positions[adapter.filePath];
      if (saved) {
        const resolved = resolveResumeIndex(saved, this.segments, startIdx);
        startIdx = resolved.index;
        resumeOffsetSec = resolved.exact ? Math.max(0, saved.offsetSec ?? 0) : 0;
        resumedFromSaved = true;
      }
    }

    this.currentIndex = startIdx;
    this.errorMessage = undefined;
    this.audioEngine.setPlaybackRate(settings.playbackRate);

    // Kick off synthesis for the current + next N segments immediately,
    // in parallel, so the pipeline is warm before playback begins.
    this.warmupPipeline(settings);

    await this.playSegmentAt(this.currentIndex, resumeOffsetSec);
    if (resumedFromSaved) {
      this.onPositionResumed?.({
        segmentIndex: startIdx,
        totalSegments: this.segments.length,
        offsetSec: resumeOffsetSec,
      });
    }
    return true;
  }

  async speakAdHocText(title: string, text: string): Promise<boolean> {
    const segs = buildSegmentsFromPlainText(text, {
      maxSegmentChars: this.getSettings().maxSegmentChars,
    });
    if (segs.length === 0) return false;
    this.stop(false);
    this.adapter = null;
    this.adHocTitle = title;
    this.segments = segs;
    this.initDurations(this.segments);
    this.currentIndex = 0;
    this.errorMessage = undefined;
    this.audioEngine.setPlaybackRate(this.getSettings().playbackRate);
    await this.playSegmentAt(0);
    return true;
  }

  async togglePlayPause(): Promise<void> {
    if (this.status === "playing") {
      this.pause();
    } else if (this.status === "paused") {
      await this.resume();
    } else if (this.segments.length > 0) {
      this.warmupPipeline();
      await this.playSegmentAt(this.currentIndex);
    }
  }

  pause(): void {
    if (this.status !== "playing" && this.status !== "loading") return;
    const providerId = this.getSettings().providerId;
    if (providerId === "webspeech" && typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.pause();
    } else {
      this.audioEngine.pause();
    }
    this.status = "paused";
    this.persistCurrentOffset();
    this.emit();
  }

  async resume(): Promise<void> {
    if (this.status !== "paused") return;
    this.warmupPipeline();
    const providerId = this.getSettings().providerId;
    if (providerId === "webspeech" && typeof window !== "undefined" && "speechSynthesis" in window) {
      if (this.activeUtterance) {
        window.speechSynthesis.resume();
        this.status = "playing";
        this.emit();
      } else {
        await this.playSegmentAt(this.currentIndex);
      }
    } else {
      try {
        await this.audioEngine.resume();
        this.status = "playing";
        this.emit();
      } catch {
        await this.playSegmentAt(this.currentIndex);
      }
    }
  }

  async next(): Promise<void> {
    if (this.segments.length === 0) return;
    if (this.currentIndex + 1 >= this.segments.length) {
      this.stop(true);
      return;
    }
    this.currentIndex++;
    await this.playSegmentAt(this.currentIndex);
  }

  async prev(): Promise<void> {
    if (this.segments.length === 0) return;
    this.currentIndex = Math.max(0, this.currentIndex - 1);
    await this.playSegmentAt(this.currentIndex);
  }

  async seekToIndex(index: number, offsetSec = 0): Promise<void> {
    if (this.segments.length === 0) return;
    const clamped = Math.max(0, Math.min(index, this.segments.length - 1));
    this.currentIndex = clamped;
    this.localElapsedSec = Math.max(0, offsetSec);
    await this.playSegmentAt(clamped, offsetSec);
  }

  async seekToTime(targetGlobalSec: number): Promise<void> {
    if (this.segments.length === 0) return;
    const total = this.segmentDurations.reduce((a, b) => a + b, 0);
    const clampedGlobal = Math.max(0, Math.min(targetGlobalSec, total));
    const resolved = resolveGlobalTimePosition(this.segmentDurations, clampedGlobal);

    // Fast path: seeking inside the currently active audio segment
    if (
      resolved.segmentIndex === this.currentIndex &&
      this.getSettings().providerId !== "webspeech" &&
      (this.status === "playing" || this.status === "paused") &&
      this.audioEngine.seekLocal(resolved.offsetSec)
    ) {
      this.localElapsedSec = resolved.offsetSec;
      this.emit();
      return;
    }

    await this.seekToIndex(resolved.segmentIndex, resolved.offsetSec);
  }

  async seekBy(deltaSec: number): Promise<void> {
    if (this.segments.length === 0) return;
    const currentLocal =
      this.getSettings().providerId === "webspeech"
        ? this.localElapsedSec
        : this.audioEngine.getCurrentTimeSec() || this.localElapsedSec;
    const currentGlobal = computeGlobalElapsedSec(
      this.segmentDurations,
      this.currentIndex,
      currentLocal
    );
    await this.seekToTime(currentGlobal + deltaSec);
  }

  async setRate(rate: number): Promise<void> {
    const settings = this.getSettings();
    const clamped = Math.max(0.5, Math.min(3.0, Math.round(rate * 100) / 100));
    settings.playbackRate = clamped;
    this.audioEngine.setPlaybackRate(clamped);
    await this.saveSettings();
    this.emit();
  }

  async setProviderAndVoice(providerId: TtsProviderId, voiceId: string): Promise<void> {
    const settings = this.getSettings();
    settings.providerId = providerId;
    this.registry.setActiveVoiceId(settings, voiceId);

    // Record in recentVoices (max 10)
    const composite = `${providerId}:${voiceId}`;
    settings.recentVoices = [
      composite,
      ...settings.recentVoices.filter((v) => v !== composite),
    ].slice(0, 10);

    await this.saveSettings();
    this.audioEngine.abortPending();

    if (this.status === "playing" || this.status === "loading") {
      await this.playSegmentAt(this.currentIndex);
    } else {
      this.emit();
    }
  }

  stop(clearAdapter = true): void {
    this.runGeneration++;
    this.persistCurrentOffset();
    this.audioEngine.stopAndReset();
    this.cancelWebSpeech();
    this.adapter?.clearHighlight();
    if (clearAdapter) {
      this.adapter?.dispose();
      this.adapter = null;
      this.segments = [];
      this.segmentDurations = [];
      this.realDurationFlags = [];
      this.currentIndex = 0;
      this.localElapsedSec = 0;
    }
    this.status = "idle";
    this.errorMessage = undefined;
    this.emit();
  }

  private cancelWebSpeech(): void {
    this.activeUtterance = null;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
  }

  private persistPosition(segment: SpeechSegment, offsetSec = 0): void {
    const settings = this.getSettings();
    if (!settings.rememberPosition || !this.adapter?.filePath) return;
    settings.positions[this.adapter.filePath] = {
      filePath: this.adapter.filePath,
      segmentIndex: this.currentIndex,
      offsetSec: Math.max(0, offsetSec),
      sourceOffset: segment.sourceStart,
      pageNumber: segment.pageNumber,
      updatedAt: Date.now(),
    };
    prunePositionRecords(settings.positions);
    void this.saveSettings();
  }

  private persistCurrentOffset(): void {
    if (this.status !== "playing" && this.status !== "paused") return;
    const segment = this.segments[this.currentIndex];
    if (!segment) return;
    const offsetSec = this.audioEngine.getCurrentTimeSec() || this.localElapsedSec;
    this.persistPosition(segment, offsetSec);
  }

  private clearFinishedPosition(): void {
    const settings = this.getSettings();
    if (this.adapter?.filePath && settings.positions[this.adapter.filePath]) {
      delete settings.positions[this.adapter.filePath];
      void this.saveSettings();
    }
  }

  private async playSegmentAt(index: number, startOffsetSec = 0): Promise<void> {
    const gen = ++this.runGeneration;
    const segment = this.segments[index];
    if (!segment) {
      this.clearFinishedPosition();
      this.stop(true);
      return;
    }

    const settings = this.getSettings();
    const provider = this.registry.get(settings.providerId);
    const voiceId = this.registry.getActiveVoiceId(settings);

    this.audioEngine.stopAudioOnly();
    this.cancelWebSpeech();
    this.localElapsedSec = Math.max(0, startOffsetSec);
    this.status = "loading";
    this.errorMessage = undefined;
    this.persistPosition(segment, Math.max(0, startOffsetSec));

    if (settings.highlightSentence) {
      this.adapter?.highlight({ segment }, settings.autoScroll);
    }
    this.emit();

    // Direct WebSpeech offline path
    if (provider.id === "webspeech") {
      this.playWithWebSpeech(segment, voiceId, settings.playbackRate, gen);
      return;
    }

    // Trigger lookahead prefetch for next N segments
    const prefetchTexts = this.segments
      .slice(index + 1, index + 1 + Math.max(0, settings.prefetchCount))
      .map((s) => s.text);
    this.audioEngine.prefetch(provider, prefetchTexts, {
      voiceId,
      rate: 1.0,
    });

    try {
      const cached = await this.audioEngine.fetchChunk(provider, segment.text, {
        voiceId,
        rate: 1.0,
      });
      if (gen !== this.runGeneration) return;

      if (cached.chunk.durationMs && cached.chunk.durationMs > 0) {
        this.updateRealSegmentDuration(index, cached.chunk.durationMs / 1000);
      }

      await this.audioEngine.playCached(
        cached,
        segment.text,
        {
          onPlay: () => {
            if (gen !== this.runGeneration) return;
            this.status = "playing";
            this.emit();
          },
          onPause: () => {
            if (gen !== this.runGeneration) return;
            this.status = "paused";
            this.emit();
          },
          onDurationLoaded: (durSec) => {
            if (gen !== this.runGeneration) return;
            this.updateRealSegmentDuration(index, durSec);
            this.emit();
          },
          onTimeUpdate: (curSec) => {
            if (gen !== this.runGeneration) return;
            this.localElapsedSec = curSec;
            const now = Date.now();
            if (now - this.lastEmitTimeMs >= 160) {
              this.lastEmitTimeMs = now;
              this.emit();
            }
          },
          onWordBoundary: (timing) => {
            if (gen !== this.runGeneration) return;
            const curSettings = this.getSettings();
            if (curSettings.highlightWord || curSettings.highlightSentence) {
              this.adapter?.highlight(
                {
                  segment,
                  wordCleanStart: curSettings.highlightWord ? timing.charOffset : undefined,
                  wordCleanEnd: curSettings.highlightWord
                    ? timing.charOffset + timing.charLength
                    : undefined,
                },
                false
              );
            }
          },
          onEnded: () => {
            if (gen !== this.runGeneration) return;
            if (this.currentIndex + 1 < this.segments.length) {
              this.currentIndex++;
              this.localElapsedSec = 0;
              void this.playSegmentAt(this.currentIndex);
            } else {
              this.localElapsedSec = this.segmentDurations[this.currentIndex] ?? 0;
              this.adapter?.clearHighlight();
              this.status = "idle";
              this.emit();
            }
          },
          onError: (err) => {
            if (gen !== this.runGeneration) return;
            this.status = "error";
            this.errorMessage = err.message;
            this.emit();
          },
        },
        startOffsetSec
      );
    } catch (err) {
      if (gen !== this.runGeneration) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      this.status = "error";
      this.errorMessage = err instanceof Error ? err.message : String(err);
      this.emit();
    }
  }

  private playWithWebSpeech(
    segment: SpeechSegment,
    voiceURI: string,
    rate: number,
    gen: number
  ): void {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      this.status = "error";
      this.errorMessage = t("playback.noWebSpeech");
      this.emit();
      return;
    }

    const utt = new SpeechSynthesisUtterance(segment.text);
    const voices = window.speechSynthesis.getVoices();
    const matched = voices.find((v) => v.voiceURI === voiceURI);
    if (matched) utt.voice = matched;
    utt.rate = Math.max(0.5, Math.min(3.0, rate));
    this.activeUtterance = utt;

    utt.onstart = () => {
      if (gen !== this.runGeneration) return;
      this.status = "playing";
      this.emit();
    };
    utt.onboundary = (ev) => {
      if (gen !== this.runGeneration) return;
      if (typeof ev.elapsedTime === "number" && ev.elapsedTime >= 0) {
        this.localElapsedSec = ev.elapsedTime / 1000;
        const now = Date.now();
        if (now - this.lastEmitTimeMs >= 200) {
          this.lastEmitTimeMs = now;
          this.emit();
        }
      }
      const curSettings = this.getSettings();
      if (!curSettings.highlightWord) return;
      const start = ev.charIndex;
      const length = ev.charLength || 1;
      this.adapter?.highlight(
        {
          segment,
          wordCleanStart: start,
          wordCleanEnd: start + length,
        },
        false
      );
    };
    utt.onend = () => {
      if (gen !== this.runGeneration) return;
      this.activeUtterance = null;
      if (this.currentIndex + 1 < this.segments.length) {
        this.currentIndex++;
        void this.playSegmentAt(this.currentIndex);
      } else {
        this.adapter?.clearHighlight();
        this.status = "idle";
        this.emit();
      }
    };
    utt.onerror = (ev) => {
      if (gen !== this.runGeneration) return;
      if (ev.error === "canceled" || ev.error === "interrupted") return;
      this.status = "error";
      this.errorMessage = `Web Speech 错误: ${ev.error}`;
      this.emit();
    };

    window.speechSynthesis.speak(utt);
  }

  dispose(): void {
    this.stop(true);
    this.audioEngine.dispose();
    this.listeners.clear();
  }
}
