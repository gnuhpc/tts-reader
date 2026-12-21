import { MarkdownView } from "obsidian";
import { CleanOptions, HighlightTarget, SpeechSegment } from "../types";
import { buildSegmentsFromPlainText } from "../text/segmenter";
import { DocumentAdapter } from "./DocumentAdapter";

interface TextNodeOffset {
  node: Text;
  start: number;
  end: number;
}

const SKIP_SELECTOR =
  ".frontmatter, .metadata-container, .frontmatter-container, .copy-code-button, .collapse-indicator, .heading-collapse-indicator, .edit-block-button, .callout-icon, .footnote-ref, .cm-formatting, style, script, noscript, button, svg";

/**
 * Zero-DOM-mutation Reading View adapter inspired by ReadIn's TreeWalker + Range architecture.
 * Uses the native CSS Custom Highlight API (CSS.highlights) when available, with a clean
 * absolute overlay fallback using Range.getClientRects() so Obsidian's rendered Markdown DOM
 * is never mutated.
 */
export class ReadingViewAdapter implements DocumentAdapter {
  readonly kind = "markdown-reading" as const;
  readonly filePath: string;
  readonly title: string;

  private view: MarkdownView;
  private cleanOptions: CleanOptions;
  private maxSegmentChars: number;
  private textNodes: TextNodeOffset[] = [];
  private fullReadableText = "";
  private overlayEl: HTMLDivElement | null = null;
  private lastScrolledSegmentId = -1;

  constructor(
    view: MarkdownView,
    cleanOptions: CleanOptions,
    maxSegmentChars: number
  ) {
    this.view = view;
    this.cleanOptions = cleanOptions;
    this.maxSegmentChars = maxSegmentChars;
    this.filePath = view.file?.path ?? "untitled.md";
    this.title = view.file?.basename ?? "Untitled";
  }

  private getContainer(): HTMLElement | null {
    return (
      this.view.containerEl.querySelector<HTMLElement>(
        ".markdown-preview-view .markdown-preview-sizer"
      ) ??
      this.view.containerEl.querySelector<HTMLElement>(".markdown-preview-view")
    );
  }

  private indexReadableDom(): void {
    this.textNodes = [];
    const container = this.getContainer();
    if (!container) {
      this.fullReadableText = "";
      return;
    }

    const parts: string[] = [];
    let offset = 0;
    const walker = container.ownerDocument.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
        if (this.cleanOptions.skipCodeBlocks && parent.closest("pre")) {
          return NodeFilter.FILTER_REJECT;
        }
        if (this.cleanOptions.skipMath && parent.closest(".math, mjx-container")) {
          return NodeFilter.FILTER_REJECT;
        }
        if (this.cleanOptions.skipTables && parent.closest("table")) {
          return NodeFilter.FILTER_REJECT;
        }
        const content = node.textContent ?? "";
        if (!content.trim()) return NodeFilter.FILTER_SKIP;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let lastBlock: Element | null = null;
    while (walker.nextNode()) {
      const textNode = walker.currentNode as Text;
      const block = textNode.parentElement?.closest(
        "p, h1, h2, h3, h4, h5, h6, li, blockquote, td, th, div.callout-title-inner"
      ) ?? null;

      if (lastBlock && block && block !== lastBlock && parts.length > 0) {
        parts.push("\n");
        offset += 1;
      }
      lastBlock = block;

      const txt = textNode.textContent ?? "";
      this.textNodes.push({
        node: textNode,
        start: offset,
        end: offset + txt.length,
      });
      parts.push(txt);
      offset += txt.length;
    }

    this.fullReadableText = parts.join("");
  }

  extractSegments(options?: { selectionOnly?: boolean }): {
    segments: SpeechSegment[];
    startIndex: number;
  } {
    this.indexReadableDom();

    if (options?.selectionOnly) {
      const sel = window.getSelection();
      const selText = sel?.toString().trim() ?? "";
      if (!selText) return { segments: [], startIndex: 0 };

      // Try to anchor selection back to indexed DOM offset for live highlight
      const idx = this.fullReadableText.indexOf(selText);
      const baseOffset = idx >= 0 ? idx : 0;
      const segments = buildSegmentsFromPlainText(selText, {
        maxSegmentChars: this.maxSegmentChars,
      }).map((seg) => ({
        ...seg,
        sourceStart: seg.sourceStart + baseOffset,
        sourceEnd: seg.sourceEnd + baseOffset,
      }));
      return { segments, startIndex: 0 };
    }

    const segments = buildSegmentsFromPlainText(this.fullReadableText, {
      maxSegmentChars: this.maxSegmentChars,
    });
    return { segments, startIndex: 0 };
  }

  private buildRange(start: number, end: number): Range | null {
    if (end <= start || this.textNodes.length === 0) return null;
    const startEntry =
      this.textNodes.find((t) => t.start <= start && start < t.end) ??
      this.textNodes.find((t) => t.start >= start);
    const endEntry =
      this.textNodes.find((t) => t.start < end && end <= t.end) ??
      [...this.textNodes].reverse().find((t) => t.end <= end);
    if (!startEntry || !endEntry || endEntry.end <= startEntry.start) return null;

    try {
      const range = startEntry.node.ownerDocument.createRange();
      const sOff = Math.max(
        0,
        Math.min(start - startEntry.start, startEntry.node.textContent?.length ?? 0)
      );
      const eOff = Math.max(
        0,
        Math.min(end - endEntry.start, endEntry.node.textContent?.length ?? 0)
      );
      range.setStart(startEntry.node, sOff);
      range.setEnd(endEntry.node, eOff);
      return range;
    } catch {
      return null;
    }
  }

  private renderOverlayRects(sentenceRange: Range | null, wordRange: Range | null): void {
    const scrollHost = this.view.containerEl.querySelector<HTMLElement>(
      ".markdown-preview-view"
    );
    if (!scrollHost) return;

    if (!this.overlayEl || !this.overlayEl.isConnected) {
      this.overlayEl = createDiv();
      this.overlayEl.className = "readify-tts-dom-overlay";
      scrollHost.style.position = scrollHost.style.position || "relative";
      scrollHost.appendChild(this.overlayEl);
    }

    this.overlayEl.innerHTML = "";
    const hostRect = scrollHost.getBoundingClientRect();
    const scrollTop = scrollHost.scrollTop;
    const scrollLeft = scrollHost.scrollLeft;

    const drawRange = (range: Range | null, cls: string) => {
      if (!range) return;
      const rects = range.getClientRects();
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (r.width <= 0 || r.height <= 0) continue;
        const box = createDiv();
        box.className = cls;
        box.style.left = `${r.left - hostRect.left + scrollLeft}px`;
        box.style.top = `${r.top - hostRect.top + scrollTop}px`;
        box.style.width = `${r.width}px`;
        box.style.height = `${r.height}px`;
        this.overlayEl!.appendChild(box);
      }
    };

    drawRange(sentenceRange, "readify-tts-overlay-sentence");
    drawRange(wordRange, "readify-tts-overlay-word");
  }

  highlight(target: HighlightTarget, autoScroll: boolean): void {
    const sentRange = this.buildRange(
      target.segment.sourceStart,
      target.segment.sourceEnd
    );
    let wordRange: Range | null = null;
    if (
      target.wordCleanStart !== undefined &&
      target.wordCleanEnd !== undefined
    ) {
      const wStart = target.segment.sourceStart + target.wordCleanStart;
      const wEnd = target.segment.sourceStart + target.wordCleanEnd;
      wordRange = this.buildRange(wStart, wEnd);
    }

    // Prefer CSS Custom Highlight API (native Chromium 105+, zero layout thrashing)
    const cssAny = CSS as unknown as {
      highlights?: Map<string, unknown>;
    };
    const HighlightCtor = (
      window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }
    ).Highlight;

    if (cssAny?.highlights && HighlightCtor) {
      if (sentRange) {
        cssAny.highlights.set("readify-sentence", new HighlightCtor(sentRange));
      } else {
        cssAny.highlights.delete("readify-sentence");
      }
      if (wordRange) {
        cssAny.highlights.set("readify-word", new HighlightCtor(wordRange));
      } else {
        cssAny.highlights.delete("readify-word");
      }
    } else {
      this.renderOverlayRects(sentRange, wordRange);
    }

    if (autoScroll && sentRange && this.lastScrolledSegmentId !== target.segment.id) {
      this.lastScrolledSegmentId = target.segment.id;
      const el =
        sentRange.startContainer.nodeType === Node.ELEMENT_NODE
          ? (sentRange.startContainer as Element)
          : sentRange.startContainer.parentElement;
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  clearHighlight(): void {
    this.lastScrolledSegmentId = -1;
    const cssAny = CSS as unknown as { highlights?: Map<string, unknown> };
    cssAny?.highlights?.delete("readify-sentence");
    cssAny?.highlights?.delete("readify-word");
    if (this.overlayEl) {
      this.overlayEl.innerHTML = "";
    }
  }

  dispose(): void {
    this.clearHighlight();
    if (this.overlayEl?.isConnected) {
      this.overlayEl.remove();
    }
    this.overlayEl = null;
  }
}
