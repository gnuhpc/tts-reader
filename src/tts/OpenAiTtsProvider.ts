import { t } from "../i18n";
import {
  ReadifyPluginSettings,
  SynthesizedChunk,
  SynthesizeOptions,
  TtsProvider,
  VoiceOption,
} from "../types";
import { httpRequest } from "./httpClient";

export const OPENAI_TTS_VOICES: VoiceOption[] = [
  { id: "alloy", name: "Alloy (Balanced)", lang: "multi", gender: "neutral", provider: "openai" },
  { id: "ash", name: "Ash (Warm)", lang: "multi", gender: "male", provider: "openai" },
  { id: "coral", name: "Coral (Clear)", lang: "multi", gender: "female", provider: "openai" },
  { id: "echo", name: "Echo (Deep)", lang: "multi", gender: "male", provider: "openai" },
  { id: "fable", name: "Fable (Expressive)", lang: "multi", gender: "neutral", provider: "openai" },
  { id: "nova", name: "Nova (Bright)", lang: "multi", gender: "female", provider: "openai" },
  { id: "onyx", name: "Onyx (Authoritative)", lang: "multi", gender: "male", provider: "openai" },
  { id: "sage", name: "Sage (Calm)", lang: "multi", gender: "female", provider: "openai" },
  { id: "shimmer", name: "Shimmer (Soft)", lang: "multi", gender: "female", provider: "openai" },
];

export class OpenAiTtsProvider implements TtsProvider {
  readonly id = "openai" as const;
  readonly name = t("provider.openaiName");

  private getSettings: () => ReadifyPluginSettings;

  constructor(getSettings: () => ReadifyPluginSettings) {
    this.getSettings = getSettings;
  }

  async listVoices(): Promise<VoiceOption[]> {
    const custom = this.getSettings().openaiTtsVoice.trim();
    if (custom && !OPENAI_TTS_VOICES.some((v) => v.id === custom)) {
      return [
        { id: custom, name: `${custom} (自定义)`, lang: "multi", provider: "openai" },
        ...OPENAI_TTS_VOICES,
      ];
    }
    return OPENAI_TTS_VOICES;
  }

  async synthesize(
    text: string,
    options: SynthesizeOptions,
    signal?: AbortSignal
  ): Promise<SynthesizedChunk> {
    const s = this.getSettings();
    const apiKey = s.openaiTtsApiKey.trim();
    if (!apiKey) {
      throw new Error(t("provider.openaiNoKey"));
    }
    const baseUrl = (s.openaiTtsBaseUrl.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
    const resp = await httpRequest({
      url: `${baseUrl}/audio/speech`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: s.openaiTtsModel.trim() || "gpt-4o-mini-tts",
        voice: options.voiceId || s.openaiTtsVoice || "alloy",
        input: text,
        response_format: "mp3",
      }),
      signal,
    });

    if (!resp.ok) {
      throw new Error(`OpenAI TTS 错误 (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`);
    }

    return {
      audioData: resp.arrayBuffer,
      mimeType: "audio/mpeg",
      timings: [], // AudioEngine will fill proportional timings after decoding duration
    };
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      const res = await this.synthesize("Connection test succeeded.", {
        voiceId: this.getSettings().openaiTtsVoice || "alloy",
      });
      return {
        ok: res.audioData.byteLength > 0,
        message: `OpenAI TTS 正常（返回 ${res.audioData.byteLength} 字节 MP3）`,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
