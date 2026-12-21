import crypto from "crypto";
import WebSocket from "ws";
import { httpRequest } from "./httpClient";
import { rawDataToString } from "../util/wsData";
import { t } from "../i18n";
import {
  ReadifyPluginSettings,
  SynthesizedChunk,
  SynthesizeOptions,
  TtsProvider,
  VoiceOption,
  WordTiming,
} from "../types";
import {
  CHROMIUM_MAJOR_VERSION,
  SEC_MS_GEC_VERSION,
  TRUSTED_CLIENT_TOKEN,
  generateSecMsGecV2,
} from "./edgeDrm";
import { createProxiedWebSocket } from "./wsProxy";

const EDGE_WS_BASE =
  "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1";
const EDGE_VOICES_URL =
  `https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}`;

export const CURATED_EDGE_VOICES: VoiceOption[] = [
  { id: "zh-CN-XiaoxiaoNeural", name: "晓晓 (温暖女声)", lang: "zh-CN", gender: "female", provider: "edge", tags: ["中文", "通用"] },
  { id: "zh-CN-YunxiNeural", name: "云希 (阳光男声)", lang: "zh-CN", gender: "male", provider: "edge", tags: ["中文", "播客"] },
  { id: "zh-CN-YunjianNeural", name: "云健 (沉稳旁白)", lang: "zh-CN", gender: "male", provider: "edge", tags: ["中文", "有声书"] },
  { id: "zh-CN-XiaoyiNeural", name: "晓伊 (灵动女声)", lang: "zh-CN", gender: "female", provider: "edge", tags: ["中文", "故事"] },
  { id: "zh-CN-YunyangNeural", name: "云扬 (新闻专业)", lang: "zh-CN", gender: "male", provider: "edge", tags: ["中文", "资讯"] },
  { id: "zh-CN-liaoning-XiaobeiNeural", name: "晓北 (东北话)", lang: "zh-CN", gender: "female", provider: "edge", tags: ["中文", "方言"] },
  { id: "zh-TW-HsiaoChenNeural", name: "曉臻 (繁體女聲)", lang: "zh-TW", gender: "female", provider: "edge", tags: ["繁體"] },
  { id: "zh-HK-HiuGaaiNeural", name: "曉佳 (粵語女聲)", lang: "zh-HK", gender: "female", provider: "edge", tags: ["粵語"] },
  { id: "en-US-AriaNeural", name: "Aria (US Natural Female)", lang: "en-US", gender: "female", provider: "edge", tags: ["English"] },
  { id: "en-US-AndrewMultilingualNeural", name: "Andrew (Multilingual Male)", lang: "en-US", gender: "male", provider: "edge", tags: ["English", "Multilingual"] },
  { id: "en-US-AvaMultilingualNeural", name: "Ava (Multilingual Female)", lang: "en-US", gender: "female", provider: "edge", tags: ["English", "Multilingual"] },
  { id: "en-US-GuyNeural", name: "Guy (US Male)", lang: "en-US", gender: "male", provider: "edge", tags: ["English"] },
  { id: "en-GB-SoniaNeural", name: "Sonia (UK Female)", lang: "en-GB", gender: "female", provider: "edge", tags: ["English"] },
  { id: "ja-JP-NanamiNeural", name: "Nanami (日本語)", lang: "ja-JP", gender: "female", provider: "edge", tags: ["日本語"] },
];

/**
 * Generates the Edge Neural TTS v2 Sec-MS-GEC token (`<16-hex>-<64-hex>`).
 */
export function generateSecMsGec(nowMs = Date.now(), clockSkewSeconds = 0): string {
  return generateSecMsGecV2(nowMs, clockSkewSeconds);
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildEdgeSsml(text: string, voiceId: string, ratePercent = 0): string {
  const langMatch = voiceId.match(/^([a-z]{2,3}-[A-Z]{2})/);
  const xmlLang = langMatch ? langMatch[1] : "zh-CN";
  const rateStr = `${ratePercent >= 0 ? "+" : ""}${Math.round(ratePercent)}%`;
  return (
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${xmlLang}'>` +
    `<voice name='${escapeXml(voiceId)}'>` +
    `<prosody pitch='+0Hz' rate='${rateStr}' volume='+0%'>${escapeXml(text)}</prosody>` +
    `</voice></speak>`
  );
}

export function parseEdgeBinaryFrame(data: Buffer): { path: string; audio: Uint8Array } | null {
  if (data.length < 2) return null;
  const headerLen = data.readUInt16BE(0);
  const bodyStart = 2 + headerLen;
  if (bodyStart > data.length) return null;
  const headerText = data.subarray(2, bodyStart).toString("utf8");
  const pathMatch = headerText.match(/Path:([^\r\n]+)/i);
  const path = pathMatch ? pathMatch[1].trim() : "";
  return {
    path,
    audio: new Uint8Array(data.buffer, data.byteOffset + bodyStart, data.length - bodyStart),
  };
}

export function parseEdgeMetadataMessage(
  rawText: string,
  originalText: string,
  cursorState: { searchFrom: number }
): WordTiming[] {
  const sep = rawText.indexOf("\r\n\r\n");
  if (sep === -1) return [];
  const header = rawText.slice(0, sep);
  if (!/Path:\s*audio\.metadata/i.test(header)) return [];
  const body = rawText.slice(sep + 4).trim();
  if (!body) return [];

  try {
    const parsed = JSON.parse(body) as {
      Metadata?: Array<{
        Type?: string;
        Data?: {
          Offset?: number;
          Duration?: number;
          text?: { Text?: string; Length?: number };
        };
      }>;
    };
    const items = parsed.Metadata ?? [];
    const results: WordTiming[] = [];

    for (const item of items) {
      if (item.Type !== "WordBoundary" || !item.Data?.text?.Text) continue;
      const word = item.Data.text.Text;
      // Edge Offset/Duration are in 100-nanosecond ticks (10,000 ticks = 1 ms)
      const startMs = (item.Data.Offset ?? 0) / 10000;
      const durationMs = Math.max(40, (item.Data.Duration ?? 0) / 10000);

      let idx = originalText.indexOf(word, cursorState.searchFrom);
      if (idx === -1) {
        idx = originalText.toLowerCase().indexOf(word.toLowerCase(), cursorState.searchFrom);
      }
      if (idx === -1) {
        idx = cursorState.searchFrom;
      } else {
        cursorState.searchFrom = idx + word.length;
      }

      results.push({
        text: word,
        charOffset: idx,
        charLength: word.length,
        startMs,
        durationMs,
      });
    }

    return results;
  } catch {
    return [];
  }
}

export class EdgeTtsProvider implements TtsProvider {
  readonly id = "edge" as const;
  readonly name = t("provider.edgeName");

  private cachedVoices: VoiceOption[] | null = null;
  private getSettings?: () => ReadifyPluginSettings;

  constructor(getSettings?: () => ReadifyPluginSettings) {
    this.getSettings = getSettings;
  }

  async listVoices(): Promise<VoiceOption[]> {
    if (this.cachedVoices) return this.cachedVoices;
    try {
      const resp = await httpRequest({
        url: `${EDGE_VOICES_URL}&Sec-MS-GEC=${generateSecMsGec()}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`,
        method: "GET",
        headers: {
          "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
      if (!resp.ok) return CURATED_EDGE_VOICES;
      const raw = resp.json<Array<{
        ShortName: string;
        FriendlyName?: string;
        Locale: string;
        Gender?: string;
      }>>();
      const curatedIds = new Set(CURATED_EDGE_VOICES.map((v) => v.id));
      const extras: VoiceOption[] = raw
        .filter((r) => !curatedIds.has(r.ShortName))
        .map((r) => ({
          id: r.ShortName,
          name: r.FriendlyName?.replace(/^Microsoft\s+/, "") ?? r.ShortName,
          lang: r.Locale,
          gender: r.Gender?.toLowerCase() === "male" ? "male" : "female",
          provider: "edge" as const,
        }));
      this.cachedVoices = [...CURATED_EDGE_VOICES, ...extras];
      return this.cachedVoices;
    } catch {
      return CURATED_EDGE_VOICES;
    }
  }

  async synthesize(
    text: string,
    options: SynthesizeOptions,
    signal?: AbortSignal
  ): Promise<SynthesizedChunk> {
    if (!text.trim()) {
      return { audioData: new ArrayBuffer(0), mimeType: "audio/mpeg", timings: [] };
    }
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const requestId = crypto.randomBytes(16).toString("hex");
    const muid = crypto.randomBytes(16).toString("hex").toUpperCase();
    const secMsGec = generateSecMsGec();
    const wsUrl =
      `${EDGE_WS_BASE}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
      `&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}` +
      `&ConnectionId=${requestId}`;

    const voiceId = options.voiceId || "zh-CN-XiaoxiaoNeural";
    const ssml = buildEdgeSsml(text, voiceId, 0);
    const proxyUrl = this.getSettings?.().edgeProxyUrl || "";
    const wsHeaders: Record<string, string> = {
      Pragma: "no-cache",
      "Cache-Control": "no-cache",
      Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
      "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
      "Accept-Encoding": "gzip, deflate, br, zstd",
      "Accept-Language": "en-US,en;q=0.9",
      Cookie: `muid=${muid};`,
    };

    let ws: WebSocket;
    try {
      ws = await createProxiedWebSocket(wsUrl, wsHeaders, proxyUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/self signed certificate|UNABLE_TO_VERIFY|CERT/i.test(msg)) {
        throw new Error(
          `${msg}（提示：当前网络存在 TLS 拦截且未走代理，请在插件设置「Edge HTTP 代理」填入本地代理如 http://127.0.0.1:10808，或切换百炼/系统离线语音）`
        );
      }
      throw err;
    }

    return new Promise<SynthesizedChunk>((resolve, reject) => {
      const audioParts: Uint8Array[] = [];
      const timings: WordTiming[] = [];
      const cursorState = { searchFrom: 0 };
      let settled = false;

      const timeout = window.setTimeout(() => {
        finishError(new Error("Edge TTS synthesis timed out (15s)"));
      }, 15000);

      const cleanup = () => {
        window.clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          // ignore
        }
      };

      const finishError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const finishOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const totalLen = audioParts.reduce((s, p) => s + p.byteLength, 0);
        const merged = new Uint8Array(totalLen);
        let offset = 0;
        for (const p of audioParts) {
          merged.set(p, offset);
          offset += p.byteLength;
        }
        if (totalLen === 0) {
          reject(new Error("Edge TTS returned empty audio payload"));
          return;
        }
        resolve({
          audioData: merged.buffer,
          mimeType: "audio/mpeg",
          timings,
        });
      };

      const onAbort = () => finishError(new DOMException("Aborted", "AbortError"));
      signal?.addEventListener("abort", onAbort, { once: true });

      ws.on("open", () => {
        const timestamp = new Date().toUTCString();
        const configMsg =
          `X-Timestamp:${timestamp}\r\n` +
          `Content-Type:application/json; charset=utf-8\r\n` +
          `Path:speech.config\r\n\r\n` +
          JSON.stringify({
            context: {
              synthesis: {
                audio: {
                  metadataoptions: {
                    sentenceBoundaryEnabled: "false",
                    wordBoundaryEnabled: "true",
                  },
                  outputFormat: "audio-24khz-48kbitrate-mono-mp3",
                },
              },
            },
          });
        ws.send(configMsg);

        const ssmlMsg =
          `X-RequestId:${requestId}\r\n` +
          `Content-Type:application/ssml+xml\r\n` +
          `X-Timestamp:${timestamp}\r\n` +
          `Path:ssml\r\n\r\n` +
          ssml;
        ws.send(ssmlMsg);
      });

      ws.on("message", (raw: WebSocket.RawData, isBinary: boolean) => {
        if (isBinary) {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          const frame = parseEdgeBinaryFrame(buf);
          if (frame && frame.path.toLowerCase() === "audio" && frame.audio.byteLength > 0) {
            audioParts.push(frame.audio);
          }
        } else {
          const txt = rawDataToString(raw);
          if (/Path:\s*turn\.end/i.test(txt)) {
            finishOk();
          } else if (/Path:\s*audio\.metadata/i.test(txt)) {
            const parsed = parseEdgeMetadataMessage(txt, text, cursorState);
            if (parsed.length > 0) timings.push(...parsed);
          }
        }
      });

      ws.on("unexpected-response", (_req, res) => {
        const loc = res.headers.location ? ` -> ${res.headers.location.slice(0, 80)}` : "";
        const hint =
          res.statusCode === 307 || res.statusCode === 302
            ? t("provider.edgeBlockedHint")
            : "";
        finishError(
          new Error(`Edge TTS 握手返回 HTTP ${res.statusCode}${loc}${hint}`)
        );
      });

      ws.on("error", (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (/self signed certificate|UNABLE_TO_VERIFY|CERT/i.test(msg)) {
          finishError(
            new Error(
              `${msg}（当前环境未走代理触发企业 TLS 证书校验失败，请在插件设置「Edge HTTP 代理」填入如 http://127.0.0.1:10808，或切至百炼/系统离线语音）`
            )
          );
          return;
        }
        finishError(err instanceof Error ? err : new Error(msg));
      });

      ws.on("close", (code) => {
        if (!settled) {
          if (audioParts.length > 0) {
            finishOk();
          } else {
            finishError(new Error(`Edge TTS socket closed unexpectedly (code ${code})`));
          }
        }
      });
    });
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      const res = await this.synthesize(t("provider.edgeTestText"), {
        voiceId: "zh-CN-XiaoxiaoNeural",
      });
      return {
        ok: res.audioData.byteLength > 0,
        message: `Edge Neural TTS 正常（返回 ${res.audioData.byteLength} 字节音频，${res.timings.length} 个词级时间戳）`,
      };
    } catch (err) {
      return {
        ok: false,
        message: `Edge TTS 连接失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
