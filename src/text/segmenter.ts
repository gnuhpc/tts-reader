import { CleanedTextResult, SpeechSegment } from "../types";

export interface SegmentOptions {
  /** Maximum characters per TTS chunk */
  maxSegmentChars?: number;
  /** Target word count when merging short adjacent sentences (inspired by ReadIn's 100±20 strategy) */
  mergeTargetWords?: number;
  /** Locale hint for Intl.Segmenter */
  lang?: string;
  /** Optional PDF page number tag */
  pageNumber?: number;
}

const ABBREVIATIONS = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "vs", "etc", "e.g", "i.e",
  "fig", "eq", "no", "vol", "pp", "st", "inc", "ltd", "co", "jan", "feb",
  "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
]);

const wordSegmenterCache = new Map<string, Intl.Segmenter | null>();

function getWordSegmenter(lang: string): Intl.Segmenter | null {
  const key = (lang || "en").split("-")[0] || "en";
  if (wordSegmenterCache.has(key)) return wordSegmenterCache.get(key) ?? null;
  let seg: Intl.Segmenter | null = null;
  try {
    if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      seg = new Intl.Segmenter(key, { granularity: "word" });
    }
  } catch {
    seg = null;
  }
  wordSegmenterCache.set(key, seg);
  return seg;
}

export function countWords(text: string, lang = "zh"): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const seg = getWordSegmenter(lang);
  if (!seg) return trimmed.split(/\s+/).length;
  let count = 0;
  for (const part of seg.segment(trimmed)) {
    if (part.isWordLike) count++;
  }
  return count;
}

interface RawSentence {
  cleanStart: number;
  cleanEnd: number;
  text: string;
}

/**
 * Splits cleaned text into natural sentences, respecting CJK and Latin punctuation,
 * paragraph breaks, decimal numbers (3.14), and common abbreviations (Dr., e.g.).
 */
export function splitIntoSentences(text: string): RawSentence[] {
  const sentences: RawSentence[] = [];
  const len = text.length;
  if (len === 0) return sentences;

  let start = 0;

  const flush = (end: number) => {
    let s = start;
    let e = end;
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    if (e > s) {
      sentences.push({
        cleanStart: s,
        cleanEnd: e,
        text: text.slice(s, e),
      });
    }
    start = end;
  };

  for (let i = 0; i < len; i++) {
    const ch = text[i];

    // Paragraph or line break ends a sentence/heading
    if (ch === "\n") {
      flush(i);
      start = i + 1;
      continue;
    }

    // CJK sentence-ending punctuation
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；") {
      let end = i + 1;
      // Consume trailing closing quotes/brackets
      while (end < len && /[”’"'」』》）】\]]/.test(text[end])) end++;
      flush(end);
      i = end - 1;
      continue;
    }

    // Latin sentence-ending punctuation (. ! ? ;)
    if (ch === "." || ch === "!" || ch === "?" || ch === ";") {
      const next = i + 1 < len ? text[i + 1] : "";
      const prev = i > 0 ? text[i - 1] : "";

      if (ch === ".") {
        // Decimal number (e.g., 3.14) or version (v1.1.9)
        if (/\d/.test(prev) && /\d/.test(next)) continue;
        // Ellipsis (...)
        if (next === ".") continue;
        // Common abbreviations (Dr., e.g., Fig.)
        const wordBefore = text.slice(Math.max(start, i - 10), i).match(/([A-Za-z]+(?:\.[A-Za-z]+)?)$/);
        if (wordBefore && ABBREVIATIONS.has(wordBefore[1].toLowerCase())) continue;
        // Require whitespace, quote, or end of text after period
        if (next && !/[\s"'”’)\]】》]/.test(next)) continue;
      }

      let end = i + 1;
      while (end < len && /["'”’)\]】》]/.test(text[end])) end++;
      flush(end);
      i = end - 1;
    }
  }

  flush(len);
  return sentences;
}

/**
 * Splits an overly long sentence on secondary delimiters (commas, colons, spaces)
 * so every chunk stays within maxSegmentChars for low-latency TTS synthesis.
 */
function splitLongSentence(sent: RawSentence, maxChars: number): RawSentence[] {
  if (sent.text.length <= maxChars) return [sent];

  const out: RawSentence[] = [];
  let cursor = 0;
  const txt = sent.text;

  while (cursor < txt.length) {
    if (txt.length - cursor <= maxChars) {
      const slice = txt.slice(cursor);
      const lead = slice.length - slice.trimStart().length;
      const trail = slice.length - slice.trimEnd().length;
      if (slice.trim().length > 0) {
        out.push({
          cleanStart: sent.cleanStart + cursor + lead,
          cleanEnd: sent.cleanStart + txt.length - trail,
          text: slice.trim(),
        });
      }
      break;
    }

    const windowEnd = cursor + maxChars;
    let splitAt = -1;

    // Prefer secondary punctuation near the end of window
    for (let j = windowEnd; j > cursor + Math.floor(maxChars * 0.45); j--) {
      if (/[，,、：:;；—–\-\s]/.test(txt[j])) {
        splitAt = j + 1;
        break;
      }
    }
    if (splitAt === -1) splitAt = windowEnd;

    const rawSlice = txt.slice(cursor, splitAt);
    const lead = rawSlice.length - rawSlice.trimStart().length;
    const trail = rawSlice.length - rawSlice.trimEnd().length;
    if (rawSlice.trim().length > 0) {
      out.push({
        cleanStart: sent.cleanStart + cursor + lead,
        cleanEnd: sent.cleanStart + splitAt - trail,
        text: rawSlice.trim(),
      });
    }
    cursor = splitAt;
  }

  return out;
}

/**
 * Produces Speakable SpeechSegments from CleanedTextResult, applying ReadIn's
 * smart chunk sizing while preserving exact source offsets.
 */
export function buildSpeechSegments(
  cleaned: CleanedTextResult,
  options?: SegmentOptions
): SpeechSegment[] {
  const maxChars = Math.max(60, options?.maxSegmentChars ?? 240);
  const rawSentences = splitIntoSentences(cleaned.cleanText);

  const bounded: RawSentence[] = [];
  for (const s of rawSentences) {
    bounded.push(...splitLongSentence(s, maxChars));
  }

  const segments: SpeechSegment[] = [];
  let id = 0;
  for (const s of bounded) {
    // Skip punctuation-only noise
    if (!/[\p{L}\p{N}]/u.test(s.text)) continue;
    const mapped = cleaned.mapCleanRange(s.cleanStart, s.cleanEnd);
    segments.push({
      id: id++,
      text: s.text,
      cleanStart: s.cleanStart,
      cleanEnd: s.cleanEnd,
      sourceStart: mapped.start,
      sourceEnd: mapped.end,
      pageNumber: options?.pageNumber,
    });
  }

  return segments;
}

/**
 * Helper for plain text sources (Reading View, PDF pages, or selection)
 * that already have 1:1 source offsets.
 */
export function buildSegmentsFromPlainText(
  plainText: string,
  options?: SegmentOptions
): SpeechSegment[] {
  const len = plainText.length;
  const origStarts = new Array<number>(len);
  const origEnds = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    origStarts[i] = i;
    origEnds[i] = i + 1;
  }
  const identityCleaned: CleanedTextResult = {
    cleanText: plainText,
    rawText: plainText,
    origStarts,
    origEnds,
    mapCleanRange(s, e) {
      return { start: s, end: e };
    },
    mapSourceOffsetToClean(offset) {
      return Math.max(0, Math.min(offset, len));
    },
  };
  return buildSpeechSegments(identityCleaned, options);
}
