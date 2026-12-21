import { ReadifyPluginSettings, TtsProvider, TtsProviderId } from "../types";
import { EdgeTtsProvider } from "./EdgeTtsProvider";
import { ReadifyProvider } from "./ReadifyProvider";
import { OpenAiTtsProvider } from "./OpenAiTtsProvider";
import { DashScopeTtsProvider } from "./DashScopeTtsProvider";
import { WebSpeechProvider } from "./WebSpeechProvider";

export class ProviderRegistry {
  private providers: Map<TtsProviderId, TtsProvider>;

  constructor(
    getSettings: () => ReadifyPluginSettings,
    onReadifyTokensUpdated: (accessToken: string, refreshToken?: string) => Promise<void>
  ) {
    this.providers = new Map<TtsProviderId, TtsProvider>([
      ["edge", new EdgeTtsProvider(getSettings)],
      ["readify", new ReadifyProvider(getSettings, onReadifyTokensUpdated)],
      ["openai", new OpenAiTtsProvider(getSettings)],
      ["dashscope", new DashScopeTtsProvider(getSettings)],
      ["webspeech", new WebSpeechProvider()],
    ]);
  }

  get(id: TtsProviderId): TtsProvider {
    const p = this.providers.get(id);
    if (!p) throw new Error(`Unknown TTS provider: ${id}`);
    return p;
  }

  all(): TtsProvider[] {
    return Array.from(this.providers.values());
  }

  getActiveVoiceId(settings: ReadifyPluginSettings): string {
    switch (settings.providerId) {
      case "edge":
        return settings.edgeVoiceId;
      case "readify":
        return settings.readifyVoiceId;
      case "openai":
        return settings.openaiTtsVoice;
      case "dashscope":
        return settings.dashscopeTtsVoice;
      case "webspeech":
        return settings.webSpeechVoiceURI;
    }
  }

  setActiveVoiceId(settings: ReadifyPluginSettings, voiceId: string): void {
    switch (settings.providerId) {
      case "edge":
        settings.edgeVoiceId = voiceId;
        break;
      case "readify":
        settings.readifyVoiceId = voiceId;
        break;
      case "openai":
        settings.openaiTtsVoice = voiceId;
        break;
      case "dashscope":
        settings.dashscopeTtsVoice = voiceId;
        break;
      case "webspeech":
        settings.webSpeechVoiceURI = voiceId;
        break;
    }
  }
}
