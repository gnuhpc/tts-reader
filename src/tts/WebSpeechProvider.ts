import { t } from "../i18n";
import {
  SynthesizedChunk,
  SynthesizeOptions,
  TtsProvider,
  VoiceOption,
} from "../types";

/**
 * Novelty/robotic macOS voices filtered out of the offline voice list.
 */
export const NOVELTY_VOICE_BLACKLIST = [
  "Albert", "Bad News", "Bahh", "Bells", "Boing", "Bubbles", "Cellos", "Eddy",
  "Flo", "Fred", "Good News", "Grandma", "Grandpa", "Jester", "Junior", "Kathy",
  "Organ", "Ralph", "Reed", "Rocko", "Sandy", "Shelley", "Superstar",
  "Trinoids", "Whisper", "Wobble", "Zarvox",
];

export class WebSpeechProvider implements TtsProvider {
  readonly id = "webspeech" as const;
  readonly name = t("provider.webspeechName");

  async listVoices(): Promise<VoiceOption[]> {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      return [];
    }
    const raw = await new Promise<SpeechSynthesisVoice[]>((resolve) => {
      const immediate = window.speechSynthesis.getVoices();
      if (immediate.length > 0) return resolve(immediate);
      let tries = 0;
      const timer = window.setInterval(() => {
        tries++;
        const list = window.speechSynthesis.getVoices();
        if (list.length > 0 || tries >= 40) {
          window.clearInterval(timer);
          resolve(list);
        }
      }, 50);
    });

    return raw
      .filter((v) => !NOVELTY_VOICE_BLACKLIST.some((bad) => v.name.includes(bad)))
      .filter((v) => !(v.voiceURI || "").includes("com.apple") || (v.voiceURI || "").includes("compact") || (v.voiceURI || "").includes("enhanced"))
      .map((v) => ({
        id: v.voiceURI,
        name: `${v.name} (${v.lang})`,
        lang: v.lang,
        provider: "webspeech" as const,
      }));
  }

  async synthesize(
    _text: string,
    _options: SynthesizeOptions
  ): Promise<SynthesizedChunk> {
    // WebSpeech is played directly via SpeechSynthesisUtterance in PlaybackController
    return {
      audioData: new ArrayBuffer(0),
      mimeType: "audio/webspeech",
      timings: [],
      isDirectSpeech: true,
    };
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    const voices = await this.listVoices();
    if (voices.length === 0) {
      return { ok: false, message: t("provider.noWebSpeech") };
    }
    return {
      ok: true,
      message: `系统离线语音可用（共检测到 ${voices.length} 个音色）`,
    };
  }
}
