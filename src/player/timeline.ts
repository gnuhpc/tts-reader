/**
 * Estimates spoken duration (in seconds at 1.0x speed) for a segment before its
 * audio is synthesized, so total timeline duration is immediately available.
 */
export function estimateSegmentDurationSec(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;

  const cjkChars = (trimmed.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const nonCjk = trimmed.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, " ");
  const latinWords = (nonCjk.match(/[A-Za-z0-9]+/g) || []).length;
  const pauseMarks = (trimmed.match(/[，,、；;：:。！？.!?]/g) || []).length;

  const sec = cjkChars / 4.2 + latinWords / 2.6 + pauseMarks * 0.14 + 0.25;
  return Math.max(0.6, sec);
}

/**
 * Formats seconds as `0:00` (or `H:MM:SS` when >= 1 hour).
 */
export function formatPlaybackTime(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const secStr = String(secs).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${secStr}`;
  }
  return `${mins}:${secStr}`;
}

/**
 * Resolves a global timeline position (seconds) into `(segmentIndex, offsetSecInSegment)`.
 */
export function resolveGlobalTimePosition(
  durations: number[],
  targetSec: number
): { segmentIndex: number; offsetSec: number } {
  if (durations.length === 0) return { segmentIndex: 0, offsetSec: 0 };
  const clamped = Math.max(0, targetSec);
  let acc = 0;
  for (let i = 0; i < durations.length; i++) {
    const dur = Math.max(0.1, durations[i] || 0.6);
    if (clamped < acc + dur || i === durations.length - 1) {
      return {
        segmentIndex: i,
        offsetSec: Math.max(0, Math.min(clamped - acc, Math.max(0, dur - 0.05))),
      };
    }
    acc += dur;
  }
  return { segmentIndex: durations.length - 1, offsetSec: 0 };
}

/**
 * Computes global elapsed time in seconds given segment durations, current index,
 * and local offset inside the current segment.
 */
export function computeGlobalElapsedSec(
  durations: number[],
  currentIndex: number,
  localOffsetSec: number
): number {
  let sum = 0;
  const bound = Math.min(currentIndex, durations.length);
  for (let i = 0; i < bound; i++) {
    sum += Math.max(0, durations[i] || 0);
  }
  const curDur = durations[currentIndex] ?? 0;
  const clampedLocal = Math.max(0, curDur > 0 ? Math.min(localOffsetSec, curDur) : localOffsetSec);
  return sum + clampedLocal;
}
