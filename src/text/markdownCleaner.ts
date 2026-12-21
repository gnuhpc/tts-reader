import { CleanOptions, CleanedTextResult, OffsetRange } from "../types";

export const DEFAULT_CLEAN_OPTIONS: CleanOptions = {
  skipFrontmatter: true,
  skipCodeBlocks: true,
  skipInlineCode: false,
  skipMath: false,
  skipUrls: true,
  skipTables: false,
  skipFootnotes: true,
};

/**
 * Cleans Markdown / Obsidian syntax into natural spoken text while preserving an
 * exact character-level offset map back to the original Markdown document so
 * CodeMirror 6 highlighting never drifts and NO Markdown syntax is spoken aloud.
 */
export function cleanMarkdownWithOffsets(
  rawText: string,
  partialOptions?: Partial<CleanOptions>
): CleanedTextResult {
  const opts: CleanOptions = { ...DEFAULT_CLEAN_OPTIONS, ...partialOptions };
  const len = rawText.length;

  const keep = new Uint8Array(len);
  keep.fill(1);
  const insertAt = new Map<number, string>();

  const maskRange = (start: number, end: number) => {
    const s = Math.max(0, start);
    const e = Math.min(len, end);
    for (let i = s; i < e; i++) keep[i] = 0;
  };

  // 1. YAML Frontmatter at document start
  if (opts.skipFrontmatter) {
    const fmMatch = rawText.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
    if (fmMatch && fmMatch.index === 0) {
      maskRange(0, fmMatch[0].length);
    }
  }

  // 2. HTML comments <!-- ... --> and Obsidian comments %% ... %%
  for (const m of rawText.matchAll(/<!--[\s\S]*?-->/g)) {
    if (m.index !== undefined) maskRange(m.index, m.index + m[0].length);
  }
  for (const m of rawText.matchAll(/%%[\s\S]*?%%/g)) {
    if (m.index !== undefined) maskRange(m.index, m.index + m[0].length);
  }

  // 3. Fenced code blocks (``` or ~~~)
  const codeBlockRanges: OffsetRange[] = [];
  for (const m of rawText.matchAll(
    /(^|\r?\n)([ \t]*)(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?\r?\n[ \t]*\3[ \t]*(?=\r?\n|$)/g
  )) {
    if (m.index === undefined) continue;
    const leadLen = m[1].length;
    const start = m.index + leadLen;
    const end = m.index + m[0].length;
    codeBlockRanges.push({ start, end });
    if (opts.skipCodeBlocks) {
      maskRange(start, end);
    } else {
      // Even when reading code blocks, strip fence opening/closing lines
      const firstNl = rawText.indexOf("\n", start);
      if (firstNl !== -1 && firstNl < end) maskRange(start, firstNl + 1);
      const lastNl = rawText.lastIndexOf("\n", end - 1);
      if (lastNl > start) maskRange(lastNl, end);
    }
  }

  const isInsideMaskedBlock = (idx: number) =>
    codeBlockRanges.some((r) => idx >= r.start && idx < r.end);

  // 4. Block math $$ ... $$ and inline math $ ... $
  if (opts.skipMath) {
    for (const m of rawText.matchAll(/\$\$[\s\S]*?\$\$/g)) {
      if (m.index !== undefined && !isInsideMaskedBlock(m.index)) {
        maskRange(m.index, m.index + m[0].length);
      }
    }
    for (const m of rawText.matchAll(/(?<!\\)\$(?!\$)([^$\r\n]+?)(?<!\\)\$/g)) {
      if (m.index !== undefined && !isInsideMaskedBlock(m.index)) {
        maskRange(m.index, m.index + m[0].length);
      }
    }
  } else {
    for (const m of rawText.matchAll(/\$\$|\$/g)) {
      if (m.index !== undefined && !isInsideMaskedBlock(m.index)) {
        maskRange(m.index, m.index + m[0].length);
      }
    }
  }

  // 5. Line-level Markdown syntax
  let lineStart = 0;
  while (lineStart < len) {
    let lineEnd = rawText.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = len;
    const line = rawText.slice(lineStart, lineEnd);

    if (keep[lineStart] === 1 && !isInsideMaskedBlock(lineStart)) {
      // Horizontal rules / setext underlines / decorative dividers
      if (/^[ \t]*([-*_=`—–·•])(?:[ \t]*\1){2,}[ \t]*\r?$/.test(line)) {
        maskRange(lineStart, lineEnd);
      }
      // Markdown link reference definition: [ref]: https://... "title"
      else if (/^[ \t]*\[[^\]\^]+\]:[ \t]*\S+.*$/.test(line)) {
        maskRange(lineStart, lineEnd);
      }
      // Markdown table separator row: | --- | :---: |
      else if (
        /^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)+\|?[ \t]*\r?$/.test(
          line
        )
      ) {
        maskRange(lineStart, lineEnd);
      }
      // Whole table row if skipTables enabled
      else if (opts.skipTables && /^[ \t]*\|.*\|[ \t]*\r?$/.test(line)) {
        maskRange(lineStart, lineEnd);
      }
      // Footnote definition [^1]: ...
      else if (opts.skipFootnotes && /^[ \t]*\[\^[^\]]+\]:/.test(line)) {
        const prefix = line.match(/^[ \t]*\[\^[^\]]+\]:[ \t]*/)!;
        maskRange(lineStart, lineStart + prefix[0].length);
      } else {
        let cursor = 0;

        // Strip nested blockquote markers & Obsidian Callout headers (> [!note]+ Title)
        const calloutMatch = line.match(
          /^(?:[ \t]*>[ \t]*)+(\[![^\]]+\][+-]?[ \t]*)/
        );
        if (calloutMatch) {
          maskRange(lineStart, lineStart + calloutMatch[0].length);
          cursor = calloutMatch[0].length;
        } else {
          const bqMatch = line.match(/^(?:[ \t]*>[ \t]*)+/);
          if (bqMatch) {
            maskRange(lineStart, lineStart + bqMatch[0].length);
            cursor = bqMatch[0].length;
          }
        }

        const rest = line.slice(cursor);

        // ATX Headings: ### Title ###
        const hMatch = rest.match(/^[ \t]*#{1,6}[ \t]+/);
        if (hMatch) {
          maskRange(lineStart + cursor, lineStart + cursor + hMatch[0].length);
          const trailingHash = rest.match(/[ \t]+#+[ \t]*\r?$/);
          if (trailingHash) {
            maskRange(lineEnd - trailingHash[0].length, lineEnd);
          }
        } else {
          // Bullet / ordered / task list markers (including nested)
          const listMatch = rest.match(
            /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX/\-?!]\][ \t]+)?/
          );
          if (listMatch) {
            maskRange(
              lineStart + cursor,
              lineStart + cursor + listMatch[0].length
            );
          }
        }

        // Obsidian block ID at end of line: " ^block-id-123"
        const blockIdMatch = line.match(/[ \t]+\^[A-Za-z0-9-]+[ \t]*\r?$/);
        if (blockIdMatch) {
          maskRange(lineEnd - blockIdMatch[0].length, lineEnd);
        }

        // Table pipes -> natural pause space
        if (!opts.skipTables && /^[ \t]*\|.*\|[ \t]*\r?$/.test(line)) {
          for (let i = lineStart; i < lineEnd; i++) {
            if (rawText[i] === "|") {
              keep[i] = 0;
              insertAt.set(i, " ");
            }
          }
        }
      }
    }

    lineStart = lineEnd + 1;
  }

  // 6. Embedded images & Obsidian embeds: ![alt](url) and ![[file]]
  for (const m of rawText.matchAll(/!\[\[[^\]]+\]\]/g)) {
    if (m.index !== undefined && keep[m.index] === 1) {
      maskRange(m.index, m.index + m[0].length);
    }
  }
  for (const m of rawText.matchAll(/!\[[^\]]*\]\((?:[^()]+|\([^()]*\))*\)/g)) {
    if (m.index !== undefined && keep[m.index] === 1) {
      maskRange(m.index, m.index + m[0].length);
    }
  }
  // Reference-style images: ![alt][ref]
  for (const m of rawText.matchAll(/!\[[^\]]*\]\[[^\]]*\]/g)) {
    if (m.index !== undefined && keep[m.index] === 1) {
      maskRange(m.index, m.index + m[0].length);
    }
  }

  // 7. Obsidian Wikilinks: [[Target|Alias]] -> Alias, [[Target#Sub]] -> Target Sub
  for (const m of rawText.matchAll(/\[\[([^\]]+)\]\]/g)) {
    if (m.index === undefined || keep[m.index] === 0) continue;
    const inner = m[1];
    const start = m.index;
    const end = start + m[0].length;
    const pipeIdx = inner.indexOf("|");
    if (pipeIdx !== -1) {
      maskRange(start, start + 2 + pipeIdx + 1);
      maskRange(end - 2, end);
    } else {
      maskRange(start, start + 2);
      maskRange(end - 2, end);
      for (let k = 0; k < inner.length; k++) {
        if (inner[k] === "#" || inner[k] === "^") {
          const absIdx = start + 2 + k;
          keep[absIdx] = 0;
          insertAt.set(absIdx, " ");
        }
      }
    }
  }

  // 8. Standard Markdown links [text](url) and reference links [text][ref]
  for (const m of rawText.matchAll(/\[([^\]]+)\]\((?:[^()]+|\([^()]*\))*\)/g)) {
    if (m.index === undefined || keep[m.index] === 0) continue;
    const start = m.index;
    const textLen = m[1].length;
    const end = start + m[0].length;
    maskRange(start, start + 1); // "["
    maskRange(start + 1 + textLen, end); // "](url)"
  }
  for (const m of rawText.matchAll(/\[([^\]\^]+)\]\[[^\]]*\]/g)) {
    if (m.index === undefined || keep[m.index] === 0) continue;
    const start = m.index;
    const textLen = m[1].length;
    const end = start + m[0].length;
    maskRange(start, start + 1);
    maskRange(start + 1 + textLen, end);
  }

  // 9. Footnote inline references [^1]
  if (opts.skipFootnotes) {
    for (const m of rawText.matchAll(/\[\^[^\]]+\]/g)) {
      if (m.index !== undefined && keep[m.index] === 1) {
        maskRange(m.index, m.index + m[0].length);
      }
    }
  }

  // 10. Inline code `...` (supports double/single backticks)
  for (const m of rawText.matchAll(/(`+)([^`\r\n]+?)\1/g)) {
    if (m.index === undefined || keep[m.index] === 0) continue;
    if (opts.skipInlineCode) {
      maskRange(m.index, m.index + m[0].length);
    } else {
      const tickLen = m[1].length;
      maskRange(m.index, m.index + tickLen);
      maskRange(m.index + m[0].length - tickLen, m.index + m[0].length);
    }
  }

  // 11. Angle-bracket autolinks <https://...> and bare URLs
  if (opts.skipUrls) {
    for (const m of rawText.matchAll(/<https?:\/\/[^>\s]+>/g)) {
      if (m.index !== undefined && keep[m.index] === 1) {
        maskRange(m.index, m.index + m[0].length);
      }
    }
    for (const m of rawText.matchAll(/https?:\/\/[^\s<>)\]]+/g)) {
      if (m.index !== undefined && keep[m.index] === 1) {
        maskRange(m.index, m.index + m[0].length);
      }
    }
  }

  // 12. HTML tags <tag ...> and common HTML entities (&nbsp; &ZeroWidthSpace;)
  for (const m of rawText.matchAll(/<\/?[a-zA-Z][^>\r\n]*>/g)) {
    if (m.index !== undefined && keep[m.index] === 1) {
      maskRange(m.index, m.index + m[0].length);
    }
  }
  for (const m of rawText.matchAll(/&(?:nbsp|ensp|emsp|thinsp|zwnj|zwj|ZeroWidthSpace);/gi)) {
    if (m.index !== undefined && keep[m.index] === 1) {
      maskRange(m.index, m.index + m[0].length);
      insertAt.set(m.index, " ");
    }
  }

  // 13. Escaped Markdown punctuation (\*, \#, \[, \], \_, \`, \~) -> keep only the char
  for (const m of rawText.matchAll(/\\([\\`*_{}[\]()#+\-.!~|>])/g)) {
    if (m.index !== undefined && keep[m.index] === 1) {
      keep[m.index] = 0; // hide the backslash
    }
  }

  // 14. Obsidian inline hashtags: #tag or #parent/child -> strip the leading '#' so "#" isn't read
  for (const m of rawText.matchAll(/(^|[\s(（【])#([\p{L}\p{N}_/-]+)/gu)) {
    if (m.index === undefined) continue;
    const hashPos = m.index + m[1].length;
    if (keep[hashPos] === 1) {
      keep[hashPos] = 0;
    }
  }

  // 15. Inline emphasis & highlight markers (***, ___, **, __, ~~, ==, *, _)
  for (const m of rawText.matchAll(/(\*\*\*|___|~~|==|\*\*|__)/g)) {
    if (m.index !== undefined && keep[m.index] === 1) {
      maskRange(m.index, m.index + m[0].length);
    }
  }
  // Remaining single * emphasis markers (never speak raw Markdown asterisks)
  for (const m of rawText.matchAll(/\*/g)) {
    if (m.index !== undefined && keep[m.index] === 1 && !isInsideMaskedBlock(m.index)) {
      keep[m.index] = 0;
    }
  }
  // Remaining single _ emphasis markers (preserve snake_case between ASCII alphanumerics)
  for (const m of rawText.matchAll(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g)) {
    if (m.index !== undefined && keep[m.index] === 1 && !isInsideMaskedBlock(m.index)) {
      keep[m.index] = 0;
    }
  }
  // Stray backticks outside code blocks
  for (const m of rawText.matchAll(/`/g)) {
    if (m.index !== undefined && keep[m.index] === 1 && !isInsideMaskedBlock(m.index)) {
      keep[m.index] = 0;
    }
  }

  // 16. Build normalized cleanText and exact 1:1 offset mapping arrays
  const chars: string[] = [];
  const origStarts: number[] = [];
  const origEnds: number[] = [];

  let prevWasSpace = true;
  let newlineRun = 0;

  const pushChar = (ch: string, origStart: number, origEnd: number) => {
    chars.push(ch);
    origStarts.push(origStart);
    origEnds.push(origEnd);
  };

  for (let i = 0; i < len; i++) {
    const ins = insertAt.get(i);
    if (ins) {
      if (!prevWasSpace) {
        pushChar(" ", i, i + 1);
        prevWasSpace = true;
      }
      continue;
    }

    if (keep[i] === 0) continue;

    const ch = rawText[i];
    if (ch === "\r") continue;

    if (ch === "\n") {
      newlineRun++;
      if (chars.length === 0) continue;
      if (newlineRun <= 2) {
        if (chars.length > 0 && chars[chars.length - 1] === " ") {
          chars.pop();
          origStarts.pop();
          origEnds.pop();
        }
        pushChar("\n", i, i + 1);
      }
      prevWasSpace = true;
      continue;
    }

    newlineRun = 0;
    if (ch === " " || ch === "\t") {
      if (!prevWasSpace) {
        pushChar(" ", i, i + 1);
        prevWasSpace = true;
      }
      continue;
    }

    pushChar(ch, i, i + 1);
    prevWasSpace = false;
  }

  while (
    chars.length > 0 &&
    (chars[chars.length - 1] === " " || chars[chars.length - 1] === "\n")
  ) {
    chars.pop();
    origStarts.pop();
    origEnds.pop();
  }

  const cleanText = chars.join("");

  const mapCleanRange = (cleanStart: number, cleanEnd: number): OffsetRange => {
    if (cleanText.length === 0) return { start: 0, end: 0 };
    const s = Math.max(0, Math.min(cleanStart, cleanText.length - 1));
    const e = Math.max(s + 1, Math.min(cleanEnd, cleanText.length));
    return {
      start: origStarts[s],
      end: origEnds[e - 1],
    };
  };

  const mapSourceOffsetToClean = (sourceOffset: number): number => {
    if (origStarts.length === 0) return 0;
    let lo = 0;
    let hi = origStarts.length - 1;
    let ans = origStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (origEnds[mid] > sourceOffset) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans;
  };

  return {
    cleanText,
    rawText,
    origStarts,
    origEnds,
    mapCleanRange,
    mapSourceOffsetToClean,
  };
}
