import { ReadifyPluginSettings } from "./types";

export const SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];

export const DEFAULT_SETTINGS: ReadifyPluginSettings = {
  providerId: "edge",
  playbackRate: 1.0,
  autoScroll: true,
  highlightSentence: true,
  highlightWord: true,
  sentenceHighlightColor: "rgba(107, 121, 251, 0.22)",
  wordHighlightColor: "rgba(255, 106, 0, 0.36)",
  prefetchCount: 4,
  rememberPosition: true,
  uiLanguage: "auto",
  showFloatingPlayerOnStart: true,
  floatingPlayerCollapsed: false,
  floatingPlayerX: -1,
  floatingPlayerY: -1,

  exportFolder: "Readify Audio",
  embedExportedAudioInNote: false,
  audioCacheEnabled: true,
  audioCacheMaxMb: 200,

  cleanOptions: {
    skipFrontmatter: true,
    skipCodeBlocks: true,
    skipInlineCode: false,
    skipMath: false,
    skipUrls: true,
    skipTables: false,
    skipFootnotes: true,
  },
  maxSegmentChars: 240,
  mergeTargetWords: 80,

  // Edge Neural TTS defaults
  edgeVoiceId: "zh-CN-XiaoxiaoNeural",
  edgeProxyUrl: "",

  // Readify AI defaults (official speech gateway; default catalog voice 华祺)
  readifyBaseUrl: "https://app.readifyai.com",
  readifyUserId: "",
  readifyUserName: "",
  readifyAccessToken: "",
  readifyRefreshToken: "",
  readifyDeviceId: "",
  readifyRegion: "domestic",
  readifySpeechTokenUrl: "https://speech.readifyai.com/sys-audio-gateway/token/get",
  readifySpeechWsUrl: "wss://speech.readifyai.com/wapi/v1/tts/zeroshot/user/tts",
  readifySpeechAppId: "",
  readifySpeechAppKey: "",
  readifyVoiceId: "prompt_62d4b5acf84845a7a5bada69b6b55b35",
  readifyLang: "zh",

  // OpenAI-compatible TTS
  openaiTtsBaseUrl: "https://api.openai.com/v1",
  openaiTtsApiKey: "",
  openaiTtsModel: "gpt-4o-mini-tts",
  openaiTtsVoice: "alloy",

  // Alibaba DashScope TTS
  dashscopeApiKey: "",
  dashscopeTtsBaseUrl: "https://dashscope.aliyuncs.com/api/v1",
  dashscopeTtsModel: "qwen3-tts-flash",
  dashscopeTtsVoice: "Cherry",

  // WebSpeech offline fallback
  webSpeechVoiceURI: "",

  favoriteVoices: [],
  recentVoices: [],
  positions: {},
};
