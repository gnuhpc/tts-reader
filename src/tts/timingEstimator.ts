import { WordTiming } from "../types";

/**
 * Estimates proportional word-level timings when a TTS engine returns audio
 * without native WordBoundary metadata (e.g., OpenAI / DashScope HTTP TTS).
 */
export function estimateWordTimings(
  text: string,
  totalDurationMs: number
): WordTiming[] {
  if (!text.trim() || totalDurationMs <= 0) return [];

  const tokens: Array<{ text: string; offset: number; length: number; weight: number }> = [];

  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const seg = new Intl.Segmenter("zh", { granularity: "word" });
    for (const part of seg.segment(text)) {
      if (!part.segment.trim()) continue;
      const isPunc = !part.isWordLike;
      const weight = isPunc
        ? /[。！？.!?;；]/.test(part.segment)
          ? 2.2
          : /[，,、：:]/.test(part.segment)
          ? 1.3
          : 0.4
        : Math.max(1, part.segment.length * (/[\u4e00-\u9fff]/.test(part.segment) ? 1.5 : 0.75));
      tokens.push({
        text: part.segment,
        offset: part.index,
        length: part.segment.length,
        weight,
      });
    }
  } else {
    const regex = /[\u4e00-\u9fff]|[A-Za-z0-9]+|[^\s]/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      tokens.push({
        text: m[0],
        offset: m.index,
        length: m[0].length,
        weight: /[\u4e00-\u9fff]/.test(m[0]) ? 1.5 : Math.max(1, m[0].length * 0.75),
      });
    }
  }

  if (tokens.length === 0) return [];
  const totalWeight = tokens.reduce((sum, t) => sum + t.weight, 0);
  const timings: WordTiming[] = [];
  let cursorMs = 0;

  for (const tok of tokens) {
    const dur = (tok.weight / totalWeight) * totalDurationMs;
    timings.push({
      text: tok.text,
      charOffset: tok.offset,
      charLength: tok.length,
      startMs: cursorMs,
      durationMs: dur,
    });
    cursorMs += dur;
  }

  return timings;
}

/**
 * Strips an optional 44-byte (or chunked) RIFF/WAVE header from PCM chunk bytes,
 * matching ReadIn's `Tm.addChunk` PCM accumulator behavior.
 */
export function stripWavHeaderIfPresent(bytes: Uint8Array): Uint8Array {
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45 // E
  ) {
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
      const dataStart = offset + 8;
      if (id === "data") {
        const dataEnd = size > 0 && dataStart + size <= bytes.length ? dataStart + size : bytes.length;
        return bytes.subarray(dataStart, dataEnd);
      }
      offset = dataStart + size + (size % 2);
    }
    return bytes.length > 44 ? bytes.subarray(44) : new Uint8Array(0);
  }
  return bytes;
}

/**
 * Wraps raw signed 16-bit mono PCM bytes into a playable RIFF/WAVE ArrayBuffer.
 */
export function wrapPcmAsWav(
  pcmBytes: Uint8Array,
  sampleRate = 16000,
  channels = 1,
  bitsPerSample = 16
): ArrayBuffer {
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcmBytes.byteLength;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  new Uint8Array(buffer, 44).set(pcmBytes);
  return buffer;
}
