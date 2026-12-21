import { FileView } from "obsidian";
import { HighlightTarget, SpeechSegment } from "../types";
import { buildSegmentsFromPlainText } from "../text/segmenter";
import { DocumentAdapter } from "./DocumentAdapter";

interface PdfSpanEntry {
  span: HTMLElement;
  start: number;
  end: number;
}

interface PdfPageIndex {
  pageNumber: number;
  pageEl: HTMLElement;
  text: string;
  spans: PdfSpanEntry[];
}

interface ObsidianPdfViewerHandle {
  currentPageNumber?: number;
  pagesCount?: number;
  scrollPageIntoView?: (opts: { pageNumber: number }) => void;
}

/**
 * Non-destructive PDF viewer adapter for Obsidian's built-in PDF.js view.
 * Reads rendered `.page[data-page-number] .textLayer` spans in reading order and
 * renders highlights inside an isolated `.readify-tts-pdf-overlay` layer so
 * native PDF.js text selection and `pdf-plus` annotations remain completely untouched.
 */
export class PdfViewAdapter implements DocumentAdapter {
  readonly kind = "pdf" as const;
  readonly filePath: string;
  readonly title: string;

  private view: FileView;
  private maxSegmentChars: number;
  private pageIndexMap = new Map<number, PdfPageIndex>();
  private overlays = new Map<number, HTMLDivElement>();
  private lastScrolledSegmentId = -1;

  constructor(view: FileView, maxSegmentChars: number) {
    this.view = view;
    this.maxSegmentChars = maxSegmentChars;
    this.filePath = view.file?.path ?? "document.pdf";
    this.title = view.file?.basename ?? "PDF Document";
  }

  private getPdfViewer(): ObsidianPdfViewerHandle | null {
    const v = this.view as unknown as {
      viewer?: { child?: { pdfViewer?: ObsidianPdfViewerHandle } };
    };
    return v.viewer?.child?.pdfViewer ?? null;
  }

  private getCurrentPageNumber(): number {
    const handle = this.getPdfViewer();
    if (handle?.currentPageNumber && handle.currentPageNumber >= 1) {
      return handle.currentPageNumber;
    }
    const pageEl = this.view.containerEl.querySelector<HTMLElement>(
      ".page[data-page-number]"
    );
    return Number(pageEl?.dataset.pageNumber || 1);
  }

  private indexPageElement(pageEl: HTMLElement): PdfPageIndex | null {
    const pageNumber = Number(pageEl.dataset.pageNumber || 0);
    if (!pageNumber) return null;
    const textLayer = pageEl.querySelector<HTMLElement>(".textLayer");
    if (!textLayer) return null;

    const rawSpans = Array.from(
      textLayer.querySelectorAll<HTMLElement>("span:not(.markedContent)")
    ).filter((sp) => {
      // Only leaf spans containing text
      if (sp.children.length > 0) return false;
      return Boolean((sp.textContent ?? "").trim());
    });

    const parts: string[] = [];
    const spans: PdfSpanEntry[] = [];
    let offset = 0;

    for (let i = 0; i < rawSpans.length; i++) {
      const sp = rawSpans[i];
      const txt = sp.textContent ?? "";
      if (i > 0) {
        const prev = rawSpans[i - 1];
        const prevRect = prev.getBoundingClientRect();
        const curRect = sp.getBoundingClientRect();
        // Add space or newline between PDF text runs
        const dy = Math.abs(curRect.top - prevRect.top);
        const sep = dy > Math.max(prevRect.height, 10) * 1.4 ? "\n" : " ";
        const prevText = parts[parts.length - 1] ?? "";
        const isCjkJoin =
          sep === " " &&
          /[\u4e00-\u9fff]$/.test(prevText) &&
          /^[\u4e00-\u9fff]/.test(txt);
        if (!isCjkJoin) {
          parts.push(sep);
          offset += sep.length;
        }
      }
      spans.push({ span: sp, start: offset, end: offset + txt.length });
      parts.push(txt);
      offset += txt.length;
    }

    const index: PdfPageIndex = {
      pageNumber,
      pageEl,
      text: parts.join(""),
      spans,
    };
    this.pageIndexMap.set(pageNumber, index);
    return index;
  }

  private indexVisiblePages(): PdfPageIndex[] {
    this.pageIndexMap.clear();
    const pageEls = Array.from(
      this.view.containerEl.querySelectorAll<HTMLElement>(".page[data-page-number]")
    );
    const indexed: PdfPageIndex[] = [];
    for (const el of pageEls) {
      const idx = this.indexPageElement(el);
      if (idx && idx.text.trim()) indexed.push(idx);
    }
    indexed.sort((a, b) => a.pageNumber - b.pageNumber);
    return indexed;
  }

  extractSegments(options?: { fromCursor?: boolean; selectionOnly?: boolean }): {
    segments: SpeechSegment[];
    startIndex: number;
  } {
    const pages = this.indexVisiblePages();

    if (options?.selectionOnly) {
      const selText = window.getSelection()?.toString().trim() ?? "";
      if (!selText) return { segments: [], startIndex: 0 };
      const currentPage = this.getCurrentPageNumber();
      const pageIdx = this.pageIndexMap.get(currentPage);
      const base = pageIdx ? Math.max(0, pageIdx.text.indexOf(selText)) : 0;
      const segments = buildSegmentsFromPlainText(selText, {
        maxSegmentChars: this.maxSegmentChars,
        pageNumber: currentPage,
      }).map((s) => ({
        ...s,
        sourceStart: s.sourceStart + base,
        sourceEnd: s.sourceEnd + base,
      }));
      return { segments, startIndex: 0 };
    }

    const allSegments: SpeechSegment[] = [];
    let runningId = 0;
    const currentPage = this.getCurrentPageNumber();
    let startIndex = 0;
    let foundStartPage = false;

    for (const p of pages) {
      const pageSegs = buildSegmentsFromPlainText(p.text, {
        maxSegmentChars: this.maxSegmentChars,
        pageNumber: p.pageNumber,
      });
      if (!foundStartPage && p.pageNumber >= currentPage && pageSegs.length > 0) {
        startIndex = allSegments.length;
        foundStartPage = true;
      }
      for (const s of pageSegs) {
        allSegments.push({ ...s, id: runningId++ });
      }
    }

    return { segments: allSegments, startIndex: options?.fromCursor ? startIndex : 0 };
  }

  private getOrCreatePageOverlay(pageNumber: number, pageEl: HTMLElement): HTMLDivElement {
    let overlay = this.overlays.get(pageNumber);
    if (!overlay || !overlay.isConnected) {
      overlay = document.createElement("div");
      overlay.className = "readify-tts-pdf-overlay";
      pageEl.appendChild(overlay);
      this.overlays.set(pageNumber, overlay);
    }
    return overlay;
  }

  private drawSpansRange(
    overlay: HTMLDivElement,
    pageEl: HTMLElement,
    spans: PdfSpanEntry[],
    start: number,
    end: number,
    cls: string
  ): HTMLElement | null {
    const pageRect = pageEl.getBoundingClientRect();
    let firstBox: HTMLElement | null = null;

    for (const entry of spans) {
      if (entry.end <= start || entry.start >= end) continue;
      const localStart = Math.max(0, start - entry.start);
      const localEnd = Math.min(entry.end - entry.start, end - entry.start);
      const textNode = entry.span.firstChild;

      let rects: DOMRectList | DOMRect[] = [];
      if (textNode && textNode.nodeType === Node.TEXT_NODE) {
        try {
          const r = document.createRange();
          const maxLen = textNode.textContent?.length ?? 0;
          r.setStart(textNode, Math.min(localStart, maxLen));
          r.setEnd(textNode, Math.min(localEnd, maxLen));
          rects = r.getClientRects();
        } catch {
          rects = [entry.span.getBoundingClientRect()];
        }
      } else {
        rects = [entry.span.getBoundingClientRect()];
      }

      for (let i = 0; i < rects.length; i++) {
        const rect = rects[i];
        if (rect.width <= 0 || rect.height <= 0) continue;
        const box = document.createElement("div");
        box.className = cls;
        box.style.left = `${rect.left - pageRect.left}px`;
        box.style.top = `${rect.top - pageRect.top}px`;
        box.style.width = `${rect.width}px`;
        box.style.height = `${rect.height}px`;
        overlay.appendChild(box);
        if (!firstBox) firstBox = box;
      }
    }

    return firstBox;
  }

  highlight(target: HighlightTarget, autoScroll: boolean): void {
    this.clearOverlayBoxes();

    const pageNumber = target.segment.pageNumber ?? this.getCurrentPageNumber();
    let pageIdx = this.pageIndexMap.get(pageNumber);

    // Re-index if PDF.js virtualized/re-rendered the page
    if (!pageIdx || !pageIdx.pageEl.isConnected) {
      const pageEl = this.view.containerEl.querySelector<HTMLElement>(
        `.page[data-page-number="${pageNumber}"]`
      );
      if (pageEl) {
        pageIdx = this.indexPageElement(pageEl) ?? undefined;
      }
    }
    if (!pageIdx) {
      if (autoScroll) {
        this.getPdfViewer()?.scrollPageIntoView?.({ pageNumber });
      }
      return;
    }

    const overlay = this.getOrCreatePageOverlay(pageNumber, pageIdx.pageEl);
    const firstBox = this.drawSpansRange(
      overlay,
      pageIdx.pageEl,
      pageIdx.spans,
      target.segment.sourceStart,
      target.segment.sourceEnd,
      "readify-tts-overlay-sentence"
    );

    if (
      target.wordCleanStart !== undefined &&
      target.wordCleanEnd !== undefined
    ) {
      this.drawSpansRange(
        overlay,
        pageIdx.pageEl,
        pageIdx.spans,
        target.segment.sourceStart + target.wordCleanStart,
        target.segment.sourceStart + target.wordCleanEnd,
        "readify-tts-overlay-word"
      );
    }

    if (autoScroll && firstBox && this.lastScrolledSegmentId !== target.segment.id) {
      this.lastScrolledSegmentId = target.segment.id;
      firstBox.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  private clearOverlayBoxes(): void {
    for (const overlay of this.overlays.values()) {
      overlay.innerHTML = "";
    }
  }

  clearHighlight(): void {
    this.lastScrolledSegmentId = -1;
    this.clearOverlayBoxes();
  }

  dispose(): void {
    this.clearHighlight();
    for (const overlay of this.overlays.values()) {
      if (overlay.isConnected) overlay.remove();
    }
    this.overlays.clear();
  }
}
