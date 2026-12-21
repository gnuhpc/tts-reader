import { describe, it, expect } from "vitest";
import { cleanMarkdownWithOffsets } from "../src/text/markdownCleaner";
import { buildSpeechSegments, splitIntoSentences } from "../src/text/segmenter";

describe("segmenter", () => {
  it("splits Chinese and English sentences accurately without breaking decimals or abbreviations", () => {
    const text = "Dr. Smith measured pi as 3.14 today. Is it accurate? 这是第一句中文。这是第二句！";
    const sentences = splitIntoSentences(text);

    expect(sentences.map((s) => s.text)).toEqual([
      "Dr. Smith measured pi as 3.14 today.",
      "Is it accurate?",
      "这是第一句中文。",
      "这是第二句！",
    ]);
  });

  it("splits overly long sentences cleanly under maxSegmentChars", () => {
    const longText = "第一段很长的内容，包含很多逗号和子句，用来测试切分器在超过字符上限时能否按自然停顿标点优雅切开，而不会把词语生硬截断。";
    const cleaned = cleanMarkdownWithOffsets(longText);
    const segments = buildSpeechSegments(cleaned, { maxSegmentChars: 60 });

    expect(segments.length).toBeGreaterThanOrEqual(1);
    for (const seg of segments) {
      expect(seg.text.length).toBeLessThanOrEqual(60);
      expect(longText.slice(seg.sourceStart, seg.sourceEnd)).toBe(seg.text);
    }
  });
});
