import { t } from "../i18n";
import {
  ReadifyPluginSettings,
  SynthesizedChunk,
  SynthesizeOptions,
  TtsProvider,
  VoiceOption,
} from "../types";
import { httpRequest } from "./httpClient";

/** Model-specific voice lists, verified against the live APIs. */
const MODEL_VOICES: Record<string, VoiceOption[]> = {
  "qwen3-tts-flash": [
    { id: "Cherry", name: "Cherry (阳光亲切)", lang: "zh-CN", gender: "female", provider: "dashscope" },
    { id: "Ethan", name: "Ethan (标准阳光)", lang: "zh-CN", gender: "male", provider: "dashscope" },
    { id: "Serena", name: "Serena (温婉知性)", lang: "zh-CN", gender: "female", provider: "dashscope" },
    { id: "Chelsie", name: "Chelsie (温柔优雅)", lang: "zh-CN", gender: "female", provider: "dashscope" },
  ],
  "qwen-audio-3.1-tts-flash": [
    { id: "longanhuan_v3.1", name: "longanhuan_v3.1", lang: "zh-CN", gender: "male", provider: "dashscope" },
    { id: "longcheng_v3.1", name: "longcheng_v3.1", lang: "zh-CN", gender: "male", provider: "dashscope" },
    { id: "longhua_v3.1", name: "longhua_v3.1", lang: "zh-CN", gender: "male", provider: "dashscope" },
  ],
  "qwen-audio-3.1-tts-plus": [
    { id: "longanhuan_v3.1", name: "longanhuan_v3.1", lang: "zh-CN", gender: "male", provider: "dashscope" },
    { id: "longcheng_v3.1", name: "longcheng_v3.1", lang: "zh-CN", gender: "male", provider: "dashscope" },
    { id: "longhua_v3.1", name: "longhua_v3.1", lang: "zh-CN", gender: "male", provider: "dashscope" },
  ],
  "cosyvoice-v3-flash": [
    { id: "longanyang", name: "longanyang", lang: "zh-CN", gender: "male", provider: "dashscope" },
  ],
  "cosyvoice-v3-plus": [
    { id: "longanyang", name: "longanyang", lang: "zh-CN", gender: "male", provider: "dashscope" },
  ],
};

/** Only models verified to work with this account. */
const WORKING_MODELS: Array<[string, string]> = [
  ["qwen3-tts-flash", "qwen3-tts-flash (推荐)"],
  ["qwen-audio-3.1-tts-flash", "qwen-audio-3.1-tts-flash"],
  ["qwen-audio-3.1-tts-plus", "qwen-audio-3.1-tts-plus"],
  ["cosyvoice-v3-flash", "cosyvoice-v3-flash (需 MaaS)"],
  ["cosyvoice-v3-plus", "cosyvoice-v3-plus (需 MaaS)"],
];

export class DashScopeTtsProvider implements TtsProvider {
  readonly id = "dashscope" as const;
  readonly name = t("provider.dashscopeName");

  private getSettings: () => ReadifyPluginSettings;

  constructor(getSettings: () => ReadifyPluginSettings) {
    this.getSettings = getSettings;
  }

  static readonly WORKING_MODELS = WORKING_MODELS;
  static readonly MODEL_VOICES = MODEL_VOICES;

  async listVoices(): Promise<VoiceOption[]> {
    const model = this.getSettings().dashscopeTtsModel.trim();
    return MODEL_VOICES[model] || MODEL_VOICES["qwen3-tts-flash"];
  }

  async synthesize(
    text: string,
    options: SynthesizeOptions,
    signal?: AbortSignal
  ): Promise<SynthesizedChunk> {
    const s = this.getSettings();
    const apiKey = s.dashscopeApiKey.trim();
    if (!apiKey) throw new Error(t("provider.dashscopeNoKey"));

    const model = s.dashscopeTtsModel.trim() || "qwen3-tts-flash";
    const voice = options.voiceId || s.dashscopeTtsVoice.trim() || "Cherry";

    let url: string;
    let body: Record<string, unknown>;

    if (model.startsWith("qwen-audio") || model.startsWith("cosyvoice")) {
      // Qwen-Audio-TTS and CosyVoice use the SpeechSynthesizer endpoint.
      // CosyVoice only works on the MaaS workspace endpoint, Qwen-Audio works
      // on both public DashScope and MaaS.
      const maasBase = s.dashscopeTtsBaseUrl
        .trim()
        .replace(/\/compatible-mode\/v1\/?$/, "")
        .replace(/\/api\/v1\/?$/, "");
      const base = model.startsWith("cosyvoice") && maasBase
        ? maasBase
        : "https://dashscope.aliyuncs.com";
      url = `${base}/api/v1/services/audio/tts/SpeechSynthesizer`;
      body = {
        model,
        input: { text, voice, format: "wav", sample_rate: 24000 },
      };
    } else {
      // qwen3-tts-flash uses the multimodal-generation endpoint.
      url = "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation";
      body = {
        model,
        input: { text, voice, language_type: "Auto" },
      };
    }

    const resp = await httpRequest({
      url,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!resp.ok) {
      throw new Error(`DashScope TTS (${model}) HTTP ${resp.status}: ${resp.text.slice(0, 200)}`);
    }

    const json = resp.json<{
      output?: { audio?: { url?: string; data?: string } };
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
      return {
        audioData: audioResp.arrayBuffer,
        mimeType: audioResp.headers["content-type"] || "audio/wav",
        timings: [],
      };
    }

    throw new Error(`DashScope TTS (${model}) 未返回音频数据`);
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      const voices = await this.listVoices();
      const res = await this.synthesize(t("provider.dashscopeTestText"), {
        voiceId: voices[0]?.id,
      });
      return {
        ok: res.audioData.byteLength > 0,
        message: `DashScope TTS 正常（${voices.length} 个音色，返回 ${res.audioData.byteLength} 字节音频）`,
      };
    } catch (err) {
      return {
        ok: false,
        message: `DashScope TTS 测试失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
