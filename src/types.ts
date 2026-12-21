export type TtsProviderId = "edge" | "readify" | "openai" | "dashscope" | "webspeech";

export type PlaybackStatus = "idle" | "loading" | "playing" | "paused" | "error";

export type DocumentKind = "markdown-editor" | "markdown-reading" | "pdf" | "selection";

export interface VoiceOption {
  id: string;
  name: string;
  lang: string;
  gender?: "male" | "female" | "neutral";
  provider: TtsProviderId;
  description?: string;
  isCloned?: boolean;
  tags?: string[];
}

export interface WordTiming {
  text: string;
  /** Character offset within the segment text (cleanText slice) */
  charOffset: number;
  /** Character length within the segment text */
  charLength: number;
  /** Start time in milliseconds relative to the start of the chunk audio */
  startMs: number;
  /** Duration in milliseconds */
  durationMs: number;
}

export interface SynthesizeOptions {
  voiceId: string;
  lang?: string;
  rate?: number;
  pitch?: number;
}

export interface SynthesizedChunk {
  audioData: ArrayBuffer;
  mimeType: string;
  timings: WordTiming[];
  durationMs?: number;
  isDirectSpeech?: boolean;
}

export interface TtsProvider {
  readonly id: TtsProviderId;
  readonly name: string;
  listVoices(): Promise<VoiceOption[]>;
  synthesize(
    text: string,
    options: SynthesizeOptions,
    signal?: AbortSignal
  ): Promise<SynthesizedChunk>;
  testConnection(): Promise<{ ok: boolean; message: string }>;
}

export interface CleanOptions {
  skipFrontmatter: boolean;
  skipCodeBlocks: boolean;
  skipInlineCode: boolean;
  skipMath: boolean;
  skipUrls: boolean;
  skipTables: boolean;
  skipFootnotes: boolean;
}

export interface OffsetRange {
  start: number;
  end: number;
}

export interface CleanedTextResult {
  cleanText: string;
  rawText: string;
  origStarts: number[];
  origEnds: number[];
  mapCleanRange(cleanStart: number, cleanEnd: number): OffsetRange;
  mapSourceOffsetToClean(sourceOffset: number): number;
}

export interface SpeechSegment {
  id: number;
  text: string;
  cleanStart: number;
  cleanEnd: number;
  sourceStart: number;
  sourceEnd: number;
  pageNumber?: number;
  blockIndex?: number;
}

export interface HighlightTarget {
  segment: SpeechSegment;
  wordCleanStart?: number;
  wordCleanEnd?: number;
  wordSourceStart?: number;
  wordSourceEnd?: number;
}

export interface PlaybackPositionRecord {
  filePath: string;
  segmentIndex: number;
  /** Playback offset within the segment audio, in seconds. */
  offsetSec: number;
  /** Character offset of the segment start in the source document. */
  sourceOffset: number;
  pageNumber?: number;
  updatedAt: number;
}

export interface PlaybackSnapshot {
  status: PlaybackStatus;
  documentTitle: string;
  filePath: string;
  documentKind: DocumentKind | null;
  currentIndex: number;
  totalSegments: number;
  currentText: string;
  currentTimeSec: number;
  totalDurationSec: number;
  rate: number;
  providerId: TtsProviderId;
  voiceId: string;
  errorMessage?: string;
}

export interface ReadifyPluginSettings {
  // Active TTS selection
  providerId: TtsProviderId;
  playbackRate: number;
  autoScroll: boolean;
  highlightSentence: boolean;
  highlightWord: boolean;
  sentenceHighlightColor: string;
  wordHighlightColor: string;
  prefetchCount: number;
  rememberPosition: boolean;
  uiLanguage: "auto" | "zh" | "en";
  showFloatingPlayerOnStart: boolean;
  floatingPlayerCollapsed: boolean;
  floatingPlayerX: number;
  floatingPlayerY: number;

  // Audio Export
  exportFolder: string;
  embedExportedAudioInNote: boolean;
  audioCacheEnabled: boolean;
  audioCacheMaxMb: number;

  // Cleaning & segmentation
  cleanOptions: CleanOptions;
  maxSegmentChars: number;
  mergeTargetWords: number;

  // Edge TTS
  edgeVoiceId: string;
  edgeProxyUrl: string;

  // Readify AI (User-authenticated legitimate account)
  readifyBaseUrl: string;
  readifyUserId: string;
  readifyUserName: string;
  readifyAccessToken: string;
  readifyRefreshToken: string;
  readifyDeviceId: string;
  readifyRegion: "overseas" | "domestic";
  readifySpeechTokenUrl: string;
  readifySpeechWsUrl: string;
  readifySpeechAppId: string;
  readifySpeechAppKey: string;
  readifyVoiceId: string;
  readifyLang: string;

  // OpenAI-compatible TTS
  openaiTtsBaseUrl: string;
  openaiTtsApiKey: string;
  openaiTtsModel: string;
  openaiTtsVoice: string;

  // DashScope TTS (CosyVoice / Qwen-TTS)
  dashscopeApiKey: string;
  dashscopeTtsBaseUrl: string;
  dashscopeTtsModel: string;
  dashscopeTtsVoice: string;

  // WebSpeech offline fallback
  webSpeechVoiceURI: string;

  // Favorites & recent voices
  favoriteVoices: string[];
  recentVoices: string[];

  // Per-file playback progress
  positions: Record<string, PlaybackPositionRecord>;
}
