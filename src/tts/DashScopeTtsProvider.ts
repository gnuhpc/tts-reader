import { t } from "../i18n";
import {
  ReadifyPluginSettings,
  SynthesizedChunk,
  SynthesizeOptions,
  TtsProvider,
  VoiceOption,
} from "../types";
import { httpRequest } from "./httpClient";

export const DASHSCOPE_TTS_VOICES: VoiceOption[] = [
  { id: "Cherry", name: "Cherry (阳光亲切女声)", lang: "zh-CN", gender: "female", provider: "dashscope" },
  { id: "Ethan", name: "Ethan (标准阳光男声)", lang: "zh-CN", gender: "male", provider: "dashscope" },
  { id: "Chelsie", name: "Chelsie (温柔优雅女声)", lang: "zh-CN", gender: "female", provider: "dashscope" },
  { id: "Serena", name: "Serena (温婉知性女声)", lang: "zh-CN", gender: "female", provider: "dashscope" },
  { id: "longxiaochun", name: "龙小淳 (CosyVoice)", lang: "zh-CN", gender: "female", provider: "dashscope" },
  { id: "longlaotie", name: "龙老铁 (CosyVoice)", lang: "zh-CN", gender: "male", provider: "dashscope" },
];

/**
 * Alibaba Cloud DashScope (百炼) TTS Provider supporting Qwen-TTS multimodal generation API.
 */
export class DashScopeTtsProvider implements TtsProvider {
  readonly id = "dashscope" as const;
  readonly name = t("provider.dashscopeName");

  private getSettings: () => ReadifyPluginSettings;

  constructor(getSettings: () => ReadifyPluginSettings) {
    this.getSettings = getSettings;
  }

  async listVoices(): Promise<VoiceOption[]> {
    const custom = this.getSettings().dashscopeTtsVoice.trim();
    if (custom && !DASHSCOPE_TTS_VOICES.some((v) => v.id === custom)) {
      return [
        { id: custom, name: `${custom} (自定义)`, lang: "zh-CN", provider: "dashscope" },
        ...DASHSCOPE_TTS_VOICES,
      ];
    }
    return DASHSCOPE_TTS_VOICES;
  }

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

    const baseUrl = (
      s.dashscopeTtsBaseUrl.trim() || "https://dashscope.aliyuncs.com/api/v1"
    ).replace(/\/+$/, "");

    const resp = await httpRequest({
      url: `${baseUrl}/services/aigc/multimodal-generation/generation`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: s.dashscopeTtsModel.trim() || "qwen3-tts-flash",
        input: {
          text,
          voice: options.voiceId || s.dashscopeTtsVoice || "Cherry",
          language_type: "Auto",
        },
      }),
      signal,
    });

    if (!resp.ok) {
      throw new Error(`DashScope TTS 错误 (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`);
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
      return {
        audioData: audioResp.arrayBuffer,
        mimeType,
        timings: [],
      };
    }

    throw new Error(`DashScope 未返回音频数据：${json.message || "unknown"}`);
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      const res = await this.synthesize(t("provider.dashscopeTestText"), {
        voiceId: this.getSettings().dashscopeTtsVoice || "Cherry",
      });
      return {
        ok: res.audioData.byteLength > 0,
        message: `DashScope TTS 正常（返回 ${res.audioData.byteLength} 字节音频）`,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
