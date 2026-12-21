import { describe, it, expect, vi } from "vitest";
import {
  PlaybackController,
  PositionResumedInfo,
  prunePositionRecords,
  resolveResumeIndex,
} from "../src/player/PlaybackController";
import { DocumentAdapter } from "../src/adapters/DocumentAdapter";
import {
  DEFAULT_SETTINGS,
} from "../src/settings";
import { ReadifyPluginSettings, SpeechSegment, TtsProvider } from "../src/types";

function seg(id: number, start: number, text: string): SpeechSegment {
  return {
    id,
    text,
    cleanStart: start,
    cleanEnd: start + text.length,
    sourceStart: start,
    sourceEnd: start + text.length,
  };
}

function savedRecord(over: Partial<ReadifyPluginSettings["positions"][string]>) {
  return {
    filePath: "note.md",
    segmentIndex: 0,
    offsetSec: 0,
    sourceOffset: 0,
    updatedAt: Date.now(),
    ...over,
  };
}

describe("resolveResumeIndex", () => {
  const segments = [seg(0, 0, "第一句话。"), seg(1, 6, "第二句话。"), seg(2, 12, "第三句话。")];

  it("returns the saved segment as exact when it still starts at the source offset", () => {
    const r = resolveResumeIndex(savedRecord({ segmentIndex: 2, sourceOffset: 12 }), segments, 0);
    expect(r).toEqual({ index: 2, exact: true });
  });

  it("remaps to the segment containing the source offset after edits", () => {
    // Text inserted before shifted segment 2 away from its saved source offset;
    // offset 12 now falls at the start of the second segment in the edited doc.
    const edited = [seg(0, 0, "插入的很长的一个新句子。"), seg(1, 12, "第二句话。"), seg(2, 18, "第三句话。")];
    const r = resolveResumeIndex(savedRecord({ segmentIndex: 2, sourceOffset: 12 }), edited, 0);
    expect(r).toEqual({ index: 1, exact: false });
  });

  it("falls back to the start when the saved offset is past the end", () => {
    const r = resolveResumeIndex(
      savedRecord({ segmentIndex: 9, sourceOffset: 9999 }),
      segments,
      0
    );
    expect(r).toEqual({ index: 0, exact: false });
  });
});

describe("prunePositionRecords", () => {
  it("keeps only the most recently updated records", () => {
    const positions: Record<string, ReadifyPluginSettings["positions"][string]> = {};
    for (let i = 0; i < 120; i++) {
      positions[`note-${i}.md`] = savedRecord({
        filePath: `note-${i}.md`,
        updatedAt: 1000 + i,
      });
    }
    prunePositionRecords(positions, 100);
    expect(Object.keys(positions)).toHaveLength(100);
    expect(positions["note-0.md"]).toBeUndefined();
    expect(positions["note-119.md"]).toBeDefined();
  });
});

describe("PlaybackController position memory", () => {
  function makeController(settings: Partial<ReadifyPluginSettings> = {}) {
    const s: ReadifyPluginSettings = {
      ...DEFAULT_SETTINGS,
      ...settings,
      positions: { ...(settings.positions ?? {}) },
    };
    const provider: TtsProvider = {
      id: "edge",
      name: "Mock",
      listVoices: async () => [],
      // Synthesis always fails so no real audio playback happens in tests;
      // resume resolution + persistPosition run before this point.
      synthesize: async () => {
        throw new Error("no audio in test");
      },
      testConnection: async () => ({ ok: false, message: "mock" }),
    };
    const registry = {
      get: () => provider,
      getActiveVoiceId: () => "test-voice",
    } as unknown as ConstructorParameters<typeof PlaybackController>[0];
    const saveSettings = vi.fn(async () => {});
    const controller = new PlaybackController(
      registry,
      () => s,
      saveSettings
    );
    return { controller, settings: s, saveSettings };
  }

  function makeAdapter(segments: SpeechSegment[], filePath = "note.md"): DocumentAdapter {
    return {
      kind: "markdown-reading",
      filePath,
      title: "note",
      extractSegments: () => ({ segments, startIndex: 0 }),
      highlight: () => {},
      clearHighlight: () => {},
      dispose: () => {},
    } as unknown as DocumentAdapter;
  }

  it("resumes at the saved segment with its intra-segment offset", async () => {
    const segments = [seg(0, 0, "一。"), seg(1, 2, "二。"), seg(2, 4, "三。"), seg(3, 6, "四。")];
    const { controller, settings } = makeController({
      positions: {
        "note.md": savedRecord({ segmentIndex: 2, offsetSec: 3.5, sourceOffset: 4 }),
      },
    });
    const resumed: PositionResumedInfo[] = [];
    controller.onPositionResumed = (info) => resumed.push(info);

    await controller.startDocument(makeAdapter(segments), { resumeSaved: true });

    // persistPosition ran on the resumed segment with the resumed offset.
    const saved = settings.positions["note.md"];
    expect(saved.segmentIndex).toBe(2);
    expect(saved.offsetSec).toBe(3.5);
    expect(resumed).toEqual([{ segmentIndex: 2, totalSegments: 4, offsetSec: 3.5 }]);
  });

  it("remaps after document edits and drops the stale offset", async () => {
    const original = [seg(0, 0, "一。"), seg(1, 2, "二。"), seg(2, 4, "三。")];
    const edited = [seg(0, 0, "插入句。"), seg(1, 4, "二。"), seg(2, 6, "三。"), seg(3, 8, "四。")];
    const { controller, settings } = makeController({
      positions: {
        "note.md": savedRecord({ segmentIndex: 2, offsetSec: 2.2, sourceOffset: 4 }),
      },
    });
    const resumed: PositionResumedInfo[] = [];
    controller.onPositionResumed = (info) => resumed.push(info);

    await controller.startDocument(makeAdapter(edited), { resumeSaved: true });

    // sourceOffset 4 now falls inside edited segment 1 ("二。", starts at 4).
    expect(settings.positions["note.md"].segmentIndex).toBe(1);
    expect(settings.positions["note.md"].offsetSec).toBe(0);
    expect(resumed[0]).toMatchObject({ segmentIndex: 1, offsetSec: 0 });
  });

  it("startDocument without a saved position starts at the extracted index", async () => {
    const segments = [seg(0, 0, "一。"), seg(1, 2, "二。")];
    const { controller, settings } = makeController();
    await controller.startDocument(makeAdapter(segments), { resumeSaved: true });
    expect(settings.positions["note.md"].segmentIndex).toBe(0);
  });

  it("clearFinishedPosition removes the record on natural completion", async () => {
    const segments = [seg(0, 0, "一。")];
    const { controller, settings } = makeController({
      positions: { "note.md": savedRecord({ segmentIndex: 0, sourceOffset: 0 }) },
    });
    controller.startDocument(makeAdapter(segments), { resumeSaved: true });
    (controller as unknown as { clearFinishedPosition: () => void }).clearFinishedPosition();
    expect(settings.positions["note.md"]).toBeUndefined();
  });
});
