import { t } from "../i18n";
import {
  ReadifyPluginSettings,
  SynthesizedChunk,
  SynthesizeOptions,
  TtsProvider,
  VoiceOption,
} from "../types";
import { httpRequest } from "./httpClient";

/**
 * Alibaba Cloud DashScope / MaaS TTS Provider.
 * Model list is discovered dynamically from the compatible-mode /models
 * endpoint; synthesis uses the native DashScope multimodal-generation API
 * which returns an audio URL to download.
 */
export class DashScopeTtsProvider implements TtsProvider {
  readonly id = "dashscope" as const;
  readonly name = t("provider.dashscopeName");

  private getSettings: () => ReadifyPluginSettings;
  private cachedModels: VoiceOption[] | null = null;

  constructor(getSettings: () => ReadifyPluginSettings) {
    this.getSettings = getSettings;
  }

  async listVoices(): Promise<VoiceOption[]> {
    const s = this.getSettings();
    const apiKey = s.dashscopeApiKey.trim();
    if (!apiKey) return this.fallbackVoices();
    if (this.cachedModels) return this.cachedModels;

    const modelsUrl = (
      s.dashscopeTtsBaseUrl.trim() ||
      "https://dashscope.aliyuncs.com/compatible-mode/v1"
    ).replace(/\/+$/, "");

    try {
      const resp = await httpRequest({
        url: `${modelsUrl}/models`,
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!resp.ok) return this.fallbackVoices();
      const json = resp.json<{ data?: Array<{ id: string }> }>();
      const ttsModels = (json.data || [])
        .map((m) => m.id)
        .filter((id) => /tts|speech|voice/i.test(id) && !/realtime|asr/i.test(id));
      const voices = ttsModels.map((model) => ({
        id: model,
        name: model,
        lang: "zh-CN",
        provider: "dashscope" as const,
      }));
      this.cachedModels = voices.length > 0 ? voices : this.fallbackVoices();
      return this.cachedModels;
    } catch {
      return this.fallbackVoices();
    }
  }

  private fallbackVoices(): VoiceOption[] {
    return [
      { id: "qwen3-tts-flash", name: "qwen3-tts-flash", lang: "zh-CN", provider: "dashscope" },
    ];
  }

  /** Known system voices verified against the qwen3-tts-flash model. */
  static readonly KNOWN_VOICES: VoiceOption[] = [
    { id: "Cherry", name: "Cherry (阳光亲切女声)", lang: "zh-CN", gender: "female", provider: "dashscope" },
    { id: "Ethan", name: "Ethan (标准阳光男声)", lang: "zh-CN", gender: "male", provider: "dashscope" },
    { id: "Serena", name: "Serena (温婉知性女声)", lang: "zh-CN", gender: "female", provider: "dashscope" },
    { id: "Chelsie", name: "Chelsie (温柔优雅女声)", lang: "zh-CN", gender: "female", provider: "dashscope" },
  ];

  async synthesize(
    text: string,
    options: SynthesizeOptions,
    signal?: AbortSignal
  ): Promise<SynthesizedChunk> {
    const s = this.getSettings();
    const apiKey = s.dashscopeApiKey.trim();
    if (!apiKey) {
      throw new Error(t("provider.dashscopeNoKey"));
    }

    const model = options.voiceId || s.dashscopeTtsModel.trim() || "qwen3-tts-flash";
    const voice = s.dashscopeTtsVoice.trim() || "Cherry";

    // Synthesis always goes through the native DashScope API — the
    // compatible-mode chat/completions endpoint does not support TTS.
    const resp = await httpRequest({
      url: "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        input: { text, voice, language_type: "Auto" },
      }),
      signal,
    });

    if (!resp.ok) {
      throw new Error(
        `DashScope TTS (${model}) HTTP ${resp.status}: ${resp.text.slice(0, 200)}`
      );
    }

    const json = resp.json<{
      output?: { audio?: { url?: string; data?: string } };
      message?: string;
    }>();

    const audioObj = json.output?.audio;
    if (audioObj?.data) {
      const buf = Buffer.from(audioObj.data, "base64");
      return {
        audioData: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        mimeType: "audio/wav",
        timings: [],
      };
    }

    if (audioObj?.url) {
      const audioResp = await httpRequest({ url: audioObj.url, method: "GET", signal });
      if (!audioResp.ok) {
        throw new Error(`DashScope 音频下载失败 (HTTP ${audioResp.status})`);
      }
      const mimeType = audioResp.headers["content-type"] || "audio/wav";
      return { audioData: audioResp.arrayBuffer, mimeType, timings: [] };
    }

    throw new Error(`DashScope TTS (${model}) 未返回音频数据`);
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      const voices = await this.listVoices();
      const model = this.getSettings().dashscopeTtsModel.trim() || "qwen3-tts-flash";
      const res = await this.synthesize(t("provider.dashscopeTestText"), { voiceId: model });
      return {
        ok: res.audioData.byteLength > 0,
        message: `DashScope TTS 正常（${voices.length} 个模型，返回 ${res.audioData.byteLength} 字节音频）`,
      };
    } catch (err) {
      return {
        ok: false,
        message: `DashScope TTS 测试失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
