import { MarkdownView } from "obsidian";
import { StateEffect, StateField, RangeSetBuilder } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { CleanOptions, CleanedTextResult, HighlightTarget, SpeechSegment } from "../types";
import { cleanMarkdownWithOffsets } from "../text/markdownCleaner";
import { buildSpeechSegments } from "../text/segmenter";
import { DocumentAdapter } from "./DocumentAdapter";

export interface EditorHighlightPayload {
  sentenceFrom: number;
  sentenceTo: number;
  wordFrom?: number;
  wordTo?: number;
}

export const setReadifyHighlightEffect = StateEffect.define<EditorHighlightPayload | null>();

const sentenceDecoration = Decoration.mark({ class: "readify-tts-sentence-hl" });
const wordDecoration = Decoration.mark({ class: "readify-tts-word-hl" });

export const readifyHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    let next = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setReadifyHighlightEffect)) {
        const payload = effect.value;
        if (!payload) return Decoration.none;

        const docLen = tr.state.doc.length;
        const sFrom = Math.max(0, Math.min(payload.sentenceFrom, docLen));
        const sTo = Math.max(sFrom, Math.min(payload.sentenceTo, docLen));
        const ranges: Array<{ from: number; to: number; deco: Decoration }> = [];

        if (sTo > sFrom) {
          ranges.push({ from: sFrom, to: sTo, deco: sentenceDecoration });
        }
        if (
          payload.wordFrom !== undefined &&
          payload.wordTo !== undefined
        ) {
          const wFrom = Math.max(0, Math.min(payload.wordFrom, docLen));
          const wTo = Math.max(wFrom, Math.min(payload.wordTo, docLen));
          if (wTo > wFrom) {
            ranges.push({ from: wFrom, to: wTo, deco: wordDecoration });
          }
        }

        // CM6 RangeSetBuilder requires ranges sorted by `from` ascending, then startSide
        ranges.sort((a, b) => a.from - b.from || a.to - b.to);
        const builder = new RangeSetBuilder<Decoration>();
        for (const r of ranges) {
          builder.add(r.from, r.to, r.deco);
        }
        next = builder.finish();
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export class EditorAdapter implements DocumentAdapter {
  readonly kind = "markdown-editor" as const;
  readonly filePath: string;
  readonly title: string;

  private view: MarkdownView;
  private cleanOptions: CleanOptions;
  private maxSegmentChars: number;
  private lastCleaned: CleanedTextResult | null = null;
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

  private getCmView(): EditorView | null {
    const editor = this.view.editor as unknown as { cm?: EditorView };
    return editor?.cm ?? null;
  }

  extractSegments(options?: { fromCursor?: boolean; selectionOnly?: boolean }): {
    segments: SpeechSegment[];
    startIndex: number;
  } {
    const editor = this.view.editor;
    const rawDoc = editor.getValue();

    if (options?.selectionOnly) {
      const sel = editor.getSelection();
      if (!sel.trim()) return { segments: [], startIndex: 0 };
      const fromPos = editor.getCursor("from");
      const baseOffset = editor.posToOffset(fromPos);
      const cleaned = cleanMarkdownWithOffsets(sel, {
        ...this.cleanOptions,
        skipFrontmatter: false,
      });
      this.lastCleaned = cleaned;
      const segments = buildSpeechSegments(cleaned, {
        maxSegmentChars: this.maxSegmentChars,
      }).map((seg) => ({
        ...seg,
        sourceStart: seg.sourceStart + baseOffset,
        sourceEnd: seg.sourceEnd + baseOffset,
      }));
      return { segments, startIndex: 0 };
    }

    const cleaned = cleanMarkdownWithOffsets(rawDoc, this.cleanOptions);
    this.lastCleaned = cleaned;
    const segments = buildSpeechSegments(cleaned, {
      maxSegmentChars: this.maxSegmentChars,
    });

    let startIndex = 0;
    if (options?.fromCursor && segments.length > 0) {
      const cursorOffset = editor.posToOffset(editor.getCursor("from"));
      const idx = segments.findIndex((s) => s.sourceEnd >= cursorOffset);
      startIndex = idx >= 0 ? idx : 0;
    }

    return { segments, startIndex };
  }

  highlight(target: HighlightTarget, autoScroll: boolean): void {
    const cm = this.getCmView();
    if (!cm) return;

    let wordFrom = target.wordSourceStart;
    let wordTo = target.wordSourceEnd;

    if (
      wordFrom === undefined &&
      target.wordCleanStart !== undefined &&
      target.wordCleanEnd !== undefined &&
      this.lastCleaned
    ) {
      const absCleanStart = target.segment.cleanStart + target.wordCleanStart;
      const absCleanEnd = target.segment.cleanStart + target.wordCleanEnd;
      const mapped = this.lastCleaned.mapCleanRange(absCleanStart, absCleanEnd);
      // Adjust if selectionOnly shifted sourceStart relative to cleanStart
      const delta =
        target.segment.sourceStart -
        this.lastCleaned.mapCleanRange(
          target.segment.cleanStart,
          target.segment.cleanEnd
        ).start;
      wordFrom = mapped.start + delta;
      wordTo = mapped.end + delta;
    }

    const payload: EditorHighlightPayload = {
      sentenceFrom: target.segment.sourceStart,
      sentenceTo: target.segment.sourceEnd,
      wordFrom,
      wordTo,
    };

    const effects = [setReadifyHighlightEffect.of(payload)];
    if (autoScroll && this.lastScrolledSegmentId !== target.segment.id) {
      this.lastScrolledSegmentId = target.segment.id;
      const pos = Math.max(0, Math.min(payload.sentenceFrom, cm.state.doc.length));
      cm.dispatch({
        effects,
        scrollIntoView: false,
      });
      cm.dispatch({
        effects: EditorView.scrollIntoView(pos, { y: "center" }),
      });
    } else {
      cm.dispatch({ effects });
    }
  }

  clearHighlight(): void {
    const cm = this.getCmView();
    this.lastScrolledSegmentId = -1;
    if (!cm) return;
    cm.dispatch({ effects: setReadifyHighlightEffect.of(null) });
  }

  dispose(): void {
    this.clearHighlight();
  }
}
