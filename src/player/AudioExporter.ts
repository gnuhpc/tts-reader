import { SpeechSegment, SynthesizedChunk, SynthesizeOptions, TtsProvider } from "../types";
import { stripWavHeaderIfPresent, wrapPcmAsWav } from "../tts/timingEstimator";
import { t } from "../i18n";

export interface ExportProgress {
  completed: number;
  total: number;
}

export interface ExportAudioResult {
  audioData: ArrayBuffer;
  extension: "mp3" | "wav";
  mimeType: string;
  segmentCount: number;
}

/**
 * Per-segment audio cache consulted before synthesizing during export, so
 * segments already generated while reading are reused directly.
 */
export interface SegmentAudioCache {
  get(text: string): Promise<SynthesizedChunk | null>;
  put(text: string, chunk: SynthesizedChunk): void;
}

/**
 * Strips leading ID3v2 header and trailing ID3v1 tag from an MP3 buffer so
 * consecutive TTS segments concatenate cleanly into one gapless MP3 stream.
 */
export function stripMp3Tags(bytes: Uint8Array): Uint8Array {
  let start = 0;
  let end = bytes.length;

  // Strip ID3v2 header ("ID3" + 2 ver + 1 flags + 4 synchsafe size)
  if (
    end - start >= 10 &&
    bytes[0] === 0x49 && // I
    bytes[1] === 0x44 && // D
    bytes[2] === 0x33 // 3
  ) {
    const flags = bytes[5];
    const size =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    const hasFooter = (flags & 0x10) !== 0;
    start = Math.min(end, 10 + size + (hasFooter ? 10 : 0));
  }

  // Strip trailing ID3v1 tag ("TAG" at last 128 bytes)
  if (
    end - start >= 128 &&
    bytes[end - 128] === 0x54 && // T
    bytes[end - 127] === 0x41 && // A
    bytes[end - 126] === 0x47 // G
  ) {
    end -= 128;
  }

  return bytes.subarray(start, end);
}

export function parseWavFormat(bytes: Uint8Array): {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
} {
  const defaults = { sampleRate: 16000, channels: 1, bitsPerSample: 16 };
  if (
    bytes.length < 44 ||
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46
  ) {
    return defaults;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3]
    );
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt " && offset + 24 <= bytes.length) {
      return {
        channels: view.getUint16(offset + 10, true) || 1,
        sampleRate: view.getUint32(offset + 12, true) || 16000,
        bitsPerSample: view.getUint16(offset + 22, true) || 16,
      };
    }
    offset = offset + 8 + size + (size % 2);
  }
  return defaults;
}

/**
 * Merges synthesized audio chunks losslessly into a single playable MP3 or WAV ArrayBuffer.
 */
export function mergeAudioChunks(
  chunks: Array<{ audioData: ArrayBuffer; mimeType: string }>
): { audioData: ArrayBuffer; extension: "mp3" | "wav"; mimeType: string } {
  const nonEmpty = chunks.filter((c) => c.audioData.byteLength > 0);
  if (nonEmpty.length === 0) {
    throw new Error(t("exporter.noAudio"));
  }

  const firstBytes = new Uint8Array(nonEmpty[0].audioData);
  const isWav =
    nonEmpty[0].mimeType.includes("wav") ||
    (firstBytes.length >= 12 &&
      firstBytes[0] === 0x52 &&
      firstBytes[1] === 0x49 &&
      firstBytes[2] === 0x46 &&
      firstBytes[3] === 0x46);

  if (isWav) {
    const fmt = parseWavFormat(firstBytes);
    const pcmParts = nonEmpty.map((c) =>
      stripWavHeaderIfPresent(new Uint8Array(c.audioData))
    );
    const totalLen = pcmParts.reduce((s, p) => s + p.byteLength, 0);
    const mergedPcm = new Uint8Array(totalLen);
    let offset = 0;
    for (const p of pcmParts) {
      mergedPcm.set(p, offset);
      offset += p.byteLength;
    }
    return {
      audioData: wrapPcmAsWav(mergedPcm, fmt.sampleRate, fmt.channels, fmt.bitsPerSample),
      extension: "wav",
      mimeType: "audio/wav",
    };
  }

  // MP3 frame stream concatenation
  const mp3Parts = nonEmpty.map((c) => stripMp3Tags(new Uint8Array(c.audioData)));
  const totalLen = mp3Parts.reduce((s, p) => s + p.byteLength, 0);
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const p of mp3Parts) {
    merged.set(p, offset);
    offset += p.byteLength;
  }
  return {
    audioData: merged.buffer,
    extension: "mp3",
    mimeType: "audio/mpeg",
  };
}

export function sanitizeAudioFileName(rawTitle: string): string {
  return (
    rawTitle
      .replace(/[\\/:*?"<>|]/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80) || "readify-audio"
  );
}

/**
 * Synthesizes (or reuses cached) audio for all segments with bounded
 * concurrency and merges them into one downloadable/Vault-saveable MP3 or
 * WAV audio file.
 */
export async function exportSegmentsToAudio(
  provider: TtsProvider,
  segments: SpeechSegment[],
  options: SynthesizeOptions,
  onProgress?: (p: ExportProgress) => void,
  signal?: AbortSignal,
  concurrency = 2,
  cache?: SegmentAudioCache
): Promise<ExportAudioResult> {
  if (provider.id === "webspeech") {
    throw new Error(
      t("exporter.webspeechUnsupported")
    );
  }
  if (segments.length === 0) {
    throw new Error(t("exporter.noText"));
  }

  const results = new Array<{ audioData: ArrayBuffer; mimeType: string }>(
    segments.length
  );
  let nextIdx = 0;
  let completed = 0;
  const workerCount = Math.max(1, Math.min(concurrency, segments.length));

  const worker = async () => {
    while (nextIdx < segments.length) {
      if (signal?.aborted) {
        throw new DOMException(t("exporter.cancelled"), "AbortError");
      }
      const idx = nextIdx++;
      const seg = segments[idx];
      let chunk: SynthesizedChunk | null = null;
      if (cache) {
        chunk = await cache.get(seg.text).catch(() => null);
      }
      if (!chunk) {
        chunk = await provider.synthesize(seg.text, options, signal);
        cache?.put(seg.text, chunk);
      }
      results[idx] = { audioData: chunk.audioData, mimeType: chunk.mimeType };
      completed++;
      onProgress?.({ completed, total: segments.length });
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const merged = mergeAudioChunks(results);
  return {
    ...merged,
    segmentCount: segments.length,
  };
}
