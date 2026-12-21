import { DocumentKind, HighlightTarget, SpeechSegment } from "../types";

export interface DocumentAdapter {
  readonly kind: DocumentKind;
  readonly filePath: string;
  readonly title: string;

  /** Extract speakable segments for full document (or from cursor / current PDF page) */
  extractSegments(options?: { fromCursor?: boolean; selectionOnly?: boolean }): {
    segments: SpeechSegment[];
    startIndex: number;
  };

  /** Apply sentence and optional word-level highlight */
  highlight(target: HighlightTarget, autoScroll: boolean): void;

  /** Clear all active highlights from this document */
  clearHighlight(): void;

  /** Release any DOM overlays or listeners */
  dispose(): void;
}
