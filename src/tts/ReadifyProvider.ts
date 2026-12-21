import crypto from "crypto";
import {
  ReadifyPluginSettings,
  SynthesizedChunk,
  SynthesizeOptions,
  TtsProvider,
  VoiceOption,
  WordTiming,
} from "../types";
import { stripWavHeaderIfPresent, wrapPcmAsWav } from "./timingEstimator";
import { createProxiedWebSocket, proxiedHttpsRequest } from "./wsProxy";
import { httpRequest } from "./httpClient";
import { strField } from "../util/strField";
import { t } from "../i18n";
import { rawDataToString } from "../util/wsData";
import type { RawData } from "ws";

export type ReadifyRegion = "domestic" | "overseas";

export interface ReadifyTextTimeItem {
  bg?: number;
  ed?: number;
  txt?: string;
  word?: string;
}

export interface ReadifyWsResponse {
  code?: number;
  msg?: string;
  data?: {
    audio?: string;
    text?: string;
    textTime?: ReadifyTextTimeItem[];
    textLastPkg?: number;
    lastPkg?: number;
  };
}

export const READIFY_REGION_ENDPOINTS: Record<
  ReadifyRegion,
  { baseUrl: string; path: string; tokenUrl: string; wsUrl: string }
> = {
  overseas: {
    baseUrl: "https://app.readifyai.com",
    path: "/wapi/v1/tts/zeroshot/user/tts",
    tokenUrl: "https://speech.readifyai.com/sys-audio-gateway/token/get",
    wsUrl: "wss://speech.readifyai.com/wapi/v1/tts/zeroshot/user/tts",
  },
  domestic: {
    baseUrl: "https://readifyapp.voiceclub.cn",
    path: "/wapi/v1/tts/oneshot/user/tts",
    tokenUrl: "https://speech.aicubes.cn/readify/token/get",
    wsUrl: "wss://speech.aicubes.cn/wapi/v1/tts/oneshot/user/tts",
  },
};

/**
 * Public speech-gateway client credentials used by Readify's official client
 * apps. These are client-side identifiers (identical in nature to Edge TTS's
 * public trusted-client token): the speech gateway is app-scoped, returns
 * `Access-Control-Allow-Origin: *`, and never validates a user identity.
 * Users can still override them in settings with officially licensed keys.
 */
export const READIFY_DEFAULT_SPEECH_APP_ID = "A747361BDB6445CD9120250207174301";
export const READIFY_DEFAULT_SPEECH_APP_KEY = "1454584EA8B6D33DF68D1B53EC7569C2";

/** Default zh-CN voice (华祺) from the official anonymous voice catalog. */
export const READIFY_DEFAULT_VOICE_ID = "prompt_62d4b5acf84845a7a5bada69b6b55b35";
export const READIFY_DEFAULT_VOICE_NAME = "华祺";

/** Voice ids known to be retired/legacy (older gateway default engine). */
const READIFY_LEGACY_VOICE_IDS = new Set(["yuexiaohua", ""]);

const READIFY_FALLBACK_VOICES: VoiceOption[] = [
  {
    id: READIFY_DEFAULT_VOICE_ID,
    name: `${READIFY_DEFAULT_VOICE_NAME} (${t("provider.readifyFallbackVoice")})`,
    lang: "zh-CN",
    gender: "female",
    provider: "readify",
  },
  {
    id: "prompt_655b693976184ca0af014957bf09735c",
    name: `George (${t("provider.readifyFallbackVoice")})`,
    lang: "en-US",
    gender: "male",
    provider: "readify",
  },
];

/** Observed token lifetime is ~1h; refresh conservatively every 10 minutes. */
const SPEECH_TOKEN_TTL_MS = 10 * 60 * 1000;
const SPEECH_WS_TIMEOUT_MS = 30_000;
const CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

interface SpeechRegionConfig {
  region: ReadifyRegion;
  path: string;
  tokenUrl: string;
  wsUrl: string;
}

interface SpeechSession {
  config: SpeechRegionConfig;
  token: string;
  fetchedAt: number;
}

/**
 * Resolves Readify voice library and voice ID (clones prefixed with
 * `xclone_readin_` use `voiceLib: "readin"`).
 */
export function resolveReadifyVoiceSpec(voiceId: string): {
  voiceLib: "PUBLIC" | "readin";
  voiceId: string;
} {
  const raw = voiceId || "";
  if (raw.startsWith("xclone_")) {
    return {
      voiceLib: "readin",
      voiceId: raw.startsWith("xclone_readin_")
        ? raw.replace("xclone_readin_", "")
        : raw,
    };
  }
  return { voiceLib: "PUBLIC", voiceId: raw };
}

/** Normalizes a configured voice id, replacing retired legacy engine ids. */
export function normalizeReadifyVoiceId(voiceId: string | undefined): string {
  const raw = (voiceId || "").trim();
  if (READIFY_LEGACY_VOICE_IDS.has(raw)) return READIFY_DEFAULT_VOICE_ID;
  return raw;
}

/**
 * Builds the Readify WebSocket TTS init payload:
 * `{ lan, voiceLib, voiceId, text, stream, bizId, enableEmotion, ap }`
 * with `bizId = "readin_ext_<uuid>"`.
 */
export function buildReadifyWsPayload(
  text: string,
  voiceId: string,
  lang = "zh"
): Record<string, unknown> {
  const spec = resolveReadifyVoiceSpec(normalizeReadifyVoiceId(voiceId));
  return {
    lan: (lang || "zh").split("-")[0] || "zh",
    voiceLib: spec.voiceLib,
    voiceId: spec.voiceId,
    text,
    stream: 2,
    bizId: `readin_ext_${crypto.randomUUID()}`,
    enableEmotion: 0,
    ap: {
      sampleRate: 16000,
      speed: 100,
    },
  };
}

/**
 * Pure token-request builder: signature = Base64(HMAC-SHA1(
 *   `appId=<appId>&nonce=<nonce>&ts=<ts>`, appKey)) — byte-for-byte identical
 * required by the speech gateway's token endpoint.
 */
export function buildReadifySpeechTokenRequest(
  appId: string,
  appKey: string,
  nonce: string,
  ts: number,
  path: string
): { body: string; signature: string } {
  const signStr = `appId=${appId}&nonce=${nonce}&ts=${ts}`;
  const signature = crypto.createHmac("sha1", appKey).update(signStr).digest("base64");
  return {
    body: JSON.stringify({ appId, nonce, signature, ts, path }),
    signature,
  };
}

/**
 * Normalizes Readify's `textTime` array into WordTiming[].
 *
 * `bg`/`ed` are in SECONDS (verified against the live gateway: "你" spans
 * bg=0 → ed=0.32 over a 16kHz/16-bit PCM stream). The baseline parameter
 * handles both observed timeline modes (relative vs cumulative
 * sentence timeline), and `audioOffsetMs` shifts timings when a synthesis
 * request contains multiple sentences merged into one WAV.
 *
 * Returns the timings plus the advanced `searchFrom` cursor so callers can
 * map words across sentence boundaries into the full chunk text.
 */
export function normalizeReadifyTextTime(
  items: ReadifyTextTimeItem[],
  sourceText: string,
  baselineSec = 0,
  audioOffsetMs = 0,
  searchFrom = 0
): { timings: WordTiming[]; nextSearchFrom: number } {
  const out: WordTiming[] = [];
  if (!Array.isArray(items) || items.length === 0) {
    return { timings: out, nextSearchFrom: searchFrom };
  }
  let cursor = searchFrom;

  for (const item of items) {
    const word = item.txt ?? item.word ?? "";
    if (!word) continue;
    const startSec = (item.bg ?? 0) - baselineSec;
    const endSec = Math.max(startSec, (item.ed ?? startSec) - baselineSec);
    const startMs = Math.round(audioOffsetMs + Math.max(0, startSec) * 1000);
    const durationMs = Math.max(30, Math.round((endSec - startSec) * 1000));

    let idx = sourceText.indexOf(word, cursor);
    if (idx === -1) idx = cursor;
    else cursor = idx + word.length;

    out.push({
      text: word,
      charOffset: idx,
      charLength: word.length,
      startMs,
      durationMs,
    });
  }
  return { timings: out, nextSearchFrom: cursor };
}

/** 16kHz / 1ch / 16-bit PCM → bytes per millisecond. */
const PCM_BYTES_PER_MS = (16000 * 1 * 16) / 8 / 1000; // 32

/**
 * Accumulates a single synthesis request (possibly spanning several sentences)
 * sentence by sentence: PCM chunks, per-sentence
 * `textTime` baselines, and sentence-relative audio offsets.
 */
export class ReadifyRequestAssembler {
  private pcmChunks: Uint8Array[] = [];
  private pcmByteLen = 0;
  private sentenceStartByteLen = 0;
  private pendingTextTime: ReadifyTextTimeItem[] = [];
  private lastSentenceEndSec = 0;
  private timelineMode: "unknown" | "absolute" | "relative" = "unknown";
  private searchFrom = 0;
  readonly timings: WordTiming[] = [];

  get pcmBytes(): number {
    return this.pcmByteLen;
  }

  addPcmChunk(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.pcmChunks.push(chunk);
    this.pcmByteLen += chunk.byteLength;
  }

  addTextTime(items: ReadifyTextTimeItem[] | undefined): void {
    if (Array.isArray(items) && items.length > 0) {
      this.pendingTextTime = this.pendingTextTime.concat(items);
    }
  }

  /**
   * Extension's `resolveBaseline()`: the first sentence of a request is always
   * relative to 0; for later sentences the server may switch to a cumulative
   * timeline, detected via `min(bg) >= lastSentenceEnd/2`.
   */
  private resolveBaseline(): number {
    if (this.lastSentenceEndSec <= 0) return 0;
    if (this.timelineMode === "unknown") {
      const minBg = Math.min(
        ...this.pendingTextTime.map((i) => i.bg ?? 0)
      );
      this.timelineMode = minBg >= this.lastSentenceEndSec / 2 ? "absolute" : "relative";
    }
    return this.timelineMode === "absolute" ? this.lastSentenceEndSec : 0;
  }

  /** Commits the current sentence (triggered by `textLastPkg === 1`). */
  commitSentence(sourceText: string): void {
    if (this.pendingTextTime.length === 0) {
      this.sentenceStartByteLen = this.pcmByteLen;
      return;
    }
    const baselineSec = this.resolveBaseline();
    const audioOffsetMs = this.sentenceStartByteLen / PCM_BYTES_PER_MS;
    const { timings, nextSearchFrom } = normalizeReadifyTextTime(
      this.pendingTextTime,
      sourceText,
      baselineSec,
      audioOffsetMs,
      this.searchFrom
    );
    this.timings.push(...timings);
    this.searchFrom = nextSearchFrom;
    this.lastSentenceEndSec = Math.max(
      ...this.pendingTextTime.map((i) => i.ed ?? 0)
    );
    this.pendingTextTime = [];
    this.sentenceStartByteLen = this.pcmByteLen;
  }

  toWav(): ArrayBuffer {
    const merged = new Uint8Array(this.pcmByteLen);
    let offset = 0;
    for (const c of this.pcmChunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return wrapPcmAsWav(merged, 16000, 1, 16);
  }
}

/** Cleans the gateway's lenient Base64 audio payload. */
function decodeReadifyAudioB64(b64: string): Uint8Array {
  const clean = b64
    .replace(/[\s"'`]/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  return new Uint8Array(Buffer.from(clean, "base64"));
}

/**
 * Readify AI TTS Provider backed by the official Readify speech gateway:
 *
 * 1. Speech auth token: `POST <tokenUrl>` with body
 *    `{ appId, nonce, signature, ts, path }` where
 *    `signature = Base64(HMAC-SHA1("appId=…&nonce=…&ts=…", appKey))`,
 *    answered by `{ code: 10000, data: "<jwt>" }`. The gateway is
 *    app-credentialed (no user binding, permissive CORS), so the bundled
 *    public client credentials work out of the box; user-supplied licensed
 *    credentials can override them in settings.
 * 2. Dual-region fallback (domestic speech.aicubes.cn ↔ overseas
 *    speech.readifyai.com), with the working region cached for the session.
 * 3. WebSocket streaming: `?authorization=speech-auth-v2 <jwt>` + JSON init
 *    payload, Base64 16kHz/16-bit mono PCM + per-word `textTime` timestamps.
 * 4. Voice catalog: `GET /api/users/v2/voices` works anonymously; login is
 *    optional and only needed to sync personal cloned voices.
 */
export class ReadifyProvider implements TtsProvider {
  readonly id = "readify" as const;
  readonly name = t("provider.readifyName");

  private getSettings: () => ReadifyPluginSettings;
  private onTokensUpdated: (accessToken: string, refreshToken?: string) => Promise<void>;
  private speechSession: SpeechSession | null = null;

  constructor(
    getSettings: () => ReadifyPluginSettings,
    onTokensUpdated: (accessToken: string, refreshToken?: string) => Promise<void>
  ) {
    this.getSettings = getSettings;
    this.onTokensUpdated = onTokensUpdated;
  }

  private getBaseUrl(): string {
    const s = this.getSettings();
    return (
      s.readifyBaseUrl.trim().replace(/\/+$/, "") ||
      READIFY_REGION_ENDPOINTS[s.readifyRegion].baseUrl
    );
  }

  private buildHeaders(accessToken: string): Record<string, string> {
    const s = this.getSettings();
    const headers: Record<string, string> = {
      "Content-Type": "application/json;charset=UTF-8",
      "x-device-id": s.readifyDeviceId || "obsidian-client",
      "x-user-agent": "obsidianPlugin/1.1.0",
      "X-Lang": s.readifyLang || "zh",
      "User-Agent": CHROME_UA,
    };
    if (accessToken) {
      headers["x-token"] = accessToken;
    }
    return headers;
  }

  async refreshUserToken(): Promise<string> {
    const s = this.getSettings();
    if (!s.readifyRefreshToken.trim()) {
      throw new Error(t("provider.readifyNoRefresh"));
    }
    const resp = await httpRequest({
      url: `${this.getBaseUrl()}/api/users/tokens`,
      method: "POST",
      headers: {
        ...this.buildHeaders(""),
        "x-refresh-token": s.readifyRefreshToken.trim(),
      },
    });
    if (!resp.ok) {
      throw new Error(t("provider.readifySpeechToken", { status: resp.status }));
    }
    const json = resp.json<{
      code?: number;
      msg?: string;
      data?: { userToken?: string };
    }>();
    if (json.code !== 0 || !json.data?.userToken) {
      throw new Error(`Readify Token 刷新被拒绝：${json.msg || json.code}`);
    }
    await this.onTokensUpdated(json.data.userToken, s.readifyRefreshToken);
    return json.data.userToken;
  }

  private async requestReadifyApi<T>(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
    opts?: { requireAuth?: boolean; attachToken?: boolean; retried?: boolean }
  ): Promise<T> {
    const requireAuth = opts?.requireAuth !== false;
    const attachToken = opts?.attachToken !== false;
    const retried = opts?.retried ?? false;
    const s = this.getSettings();
    const token = s.readifyAccessToken.trim();
    if (requireAuth && !token) {
      throw new Error(t("provider.readifyLoginFirst"));
    }
    const resp = await httpRequest({
      url: `${this.getBaseUrl()}${path}`,
      method,
      headers: this.buildHeaders(attachToken ? token : ""),
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    if (!resp.ok) {
      throw new Error(`Readify API 请求失败 (${path}, HTTP ${resp.status})`);
    }
    const json = resp.json<{ code?: number; msg?: string; message?: string; data?: T }>();
    // code 200000 triggers token refresh via /api/users/tokens
    if (json.code === 200000 && !retried && s.readifyRefreshToken.trim()) {
      await this.refreshUserToken();
      return this.requestReadifyApi<T>(method, path, body, signal, {
        requireAuth,
        retried: true,
      });
    }
    if (json.code !== 0) {
      throw new Error(
        t("provider.readifyApiError", { code: json.code ?? 0, msg: json.msg || json.message || t("provider.readifyCheckLogin") })
      );
    }
    return json.data as T;
  }

  async listVoices(): Promise<VoiceOption[]> {
    const s = this.getSettings();
    const langPrefix = (s.readifyLang || "zh").toLowerCase();
    const voices: VoiceOption[] = [];

    // The official voice catalog is publicly readable; a stale user token can
    // trigger 200000, so fall back to a fully anonymous catalog request.
    const fetchCatalog = (attachToken: boolean) =>
      this.requestReadifyApi<unknown>("GET", "/api/users/v2/voices", undefined, undefined, {
        requireAuth: false,
        attachToken,
      });
    let catalog: unknown = null;
    const hasToken = Boolean(s.readifyAccessToken.trim());
    try {
      catalog = await fetchCatalog(hasToken);
    } catch {
      if (hasToken) {
        try {
          catalog = await fetchCatalog(false);
        } catch {
          catalog = null;
        }
      }
    }
    if (catalog !== null) {
      const list = Array.isArray(catalog)
        ? catalog
        : Array.isArray((catalog as { list?: unknown[] })?.list)
          ? (catalog as { list: unknown[] }).list
          : [];
      for (const raw of list) {
        const v = raw as Record<string, unknown>;
        const id = strField(v, "voiceEngine", "voiceId");
        if (!id) continue;
        const gender = strField(v, "gender").toLowerCase();
        voices.push({
          id,
          name: strField(v, "name") || id,
          lang: strField(v, "lang", "language") || "zh",
          gender: gender === "male" ? "male" : gender === "female" ? "female" : "neutral",
          provider: "readify",
          description: strField(v, "voiceStyle") || undefined,
          tags: [
            ...(v.isRecommend ? [t("provider.readifyTagRecommend")] : []),
            ...(Array.isArray(v.sceneTags) && v.sceneTags.length
              ? [String((v.sceneTags[0] as { name?: string })?.name ?? "")]
              : []),
          ].filter(Boolean),
        });
      }
    }

    // Optional: personal cloned voices (login required).
    if (s.readifyAccessToken.trim()) {
      try {
        const clones = await this.requestReadifyApi<unknown>(
          "GET",
          "/api/listening/voices/clones/list",
          undefined,
          undefined,
          { requireAuth: false }
        );
        const list = Array.isArray(clones)
          ? clones
          : Array.isArray((clones as { list?: unknown[] })?.list)
            ? (clones as { list: unknown[] }).list
            : [];
        for (const raw of list) {
          const v = raw as Record<string, unknown>;
          const rawId = strField(v, "voiceEngine", "voiceId", "id");
          if (!rawId) continue;
          const id = rawId.startsWith("xclone_") ? rawId : `xclone_readin_${rawId}`;
          voices.unshift({
            id,
            name: t("provider.readifyMyClone", { name: strField(v, "name") || rawId }),
            lang: strField(v, "lang") || "zh",
            provider: "readify",
            isCloned: true,
          });
        }
      } catch {
        // optional clone list
      }
    }

    if (voices.length === 0) return READIFY_FALLBACK_VOICES;

    // User-language voices first, recommended within each language group.
    const score = (v: VoiceOption): number =>
      (v.lang.toLowerCase().startsWith(langPrefix) ? 2 : 0) +
      (v.tags?.includes(t("provider.readifyTagRecommend")) ? 1 : 0);
    return [...voices].sort((a, b) => score(b) - score(a));
  }

  // ---- Speech gateway auth ----

  private regionCandidates(): ReadifyRegion[] {
    const primary = this.getSettings().readifyRegion;
    return primary === "domestic" ? ["domestic", "overseas"] : ["overseas", "domestic"];
  }

  private buildRegionConfig(region: ReadifyRegion): SpeechRegionConfig {
    const s = this.getSettings();
    const def = READIFY_REGION_ENDPOINTS[region];
    if (region === s.readifyRegion) {
      // Settings values were auto-filled from the primary region; honor overrides.
      return {
        region,
        path: def.path,
        tokenUrl: s.readifySpeechTokenUrl.trim() || def.tokenUrl,
        wsUrl: s.readifySpeechWsUrl.trim() || def.wsUrl,
      };
    }
    return { region, path: def.path, tokenUrl: def.tokenUrl, wsUrl: def.wsUrl };
  }

  private invalidateSpeechSession(): void {
    this.speechSession = null;
  }

  /**
   * Picks the other region for a retry after a WebSocket-level failure
   * (e.g. 307 redirect on one route).
   */
  private otherRegion(region: ReadifyRegion): ReadifyRegion {
    return region === "domestic" ? "overseas" : "domestic";
  }

  private async requestSpeechToken(
    cfg: SpeechRegionConfig,
    signal?: AbortSignal
  ): Promise<string> {
    const s = this.getSettings();
    const appId = s.readifySpeechAppId.trim() || READIFY_DEFAULT_SPEECH_APP_ID;
    const appKey = s.readifySpeechAppKey.trim() || READIFY_DEFAULT_SPEECH_APP_KEY;
    const nonce = crypto.randomUUID();
    const ts = Math.round(Date.now());
    const { body } = buildReadifySpeechTokenRequest(appId, appKey, nonce, ts, cfg.path);
    const headers: Record<string, string> = {
      "Content-Type": "application/json;charset=UTF-8",
      "User-Agent": CHROME_UA,
      Accept: "*/*",
    };

    const parseToken = (text: string): string => {
      const json = JSON.parse(text) as { code?: number; msg?: string; data?: string };
      if (json.code !== 10000 || !json.data) {
        throw new Error(t("provider.readifyTokenFailed", { msg: json.msg ?? json.code ?? "unknown" }));
      }
      return `speech-auth-v2 ${json.data}`;
    };

    // Primary transport: Obsidian requestUrl / fetch (CORS-safe, system proxy aware).
    let requestUrlError = "";
    try {
      const resp = await httpRequest({
        url: cfg.tokenUrl,
        method: "POST",
        headers,
        body,
        signal,
      });
      if (resp.ok) return parseToken(resp.text);
      requestUrlError = `HTTP ${resp.status}`;
    } catch (e) {
      requestUrlError = e instanceof Error ? e.message : String(e);
    }

    // Fallback transport: explicit/env/system HTTP proxy CONNECT tunnel
    // (handles corporate TLS interception of direct routes).
    try {
      const resp = await proxiedHttpsRequest(
        cfg.tokenUrl,
        { method: "POST", headers, body, timeoutMs: 15_000 },
        s.edgeProxyUrl
      );
      if (resp.ok) return parseToken(resp.body);
      throw new Error(`HTTP ${resp.status}`);
    } catch (e) {
      const tunnelErr = e instanceof Error ? e.message : String(e);
      throw new Error(
        `Speech Token 请求失败 (${requestUrlError}; 代理隧道 ${tunnelErr})`
      );
    }
  }

  private async getSpeechSession(signal?: AbortSignal): Promise<SpeechSession> {
    if (
      this.speechSession &&
      Date.now() - this.speechSession.fetchedAt < SPEECH_TOKEN_TTL_MS
    ) {
      return this.speechSession;
    }
    this.invalidateSpeechSession();

    const errors: string[] = [];
    for (const region of this.regionCandidates()) {
      const cfg = this.buildRegionConfig(region);
      try {
        const token = await this.requestSpeechToken(cfg, signal);
        this.speechSession = { config: cfg, token, fetchedAt: Date.now() };
        return this.speechSession;
      } catch (e) {
        errors.push(`${cfg.tokenUrl}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    throw new Error(
      t("provider.readifyGatewayUnreachable", { errors: errors.join("\n") })
    );
  }

  async synthesize(
    text: string,
    options: SynthesizeOptions,
    signal?: AbortSignal
  ): Promise<SynthesizedChunk> {
    if (!text.trim()) {
      return { audioData: new ArrayBuffer(0), mimeType: "audio/wav", timings: [] };
    }
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const s = this.getSettings();
    let session = await this.getSpeechSession(signal);
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    // Retry with the other region if the WebSocket gets a network-level
    // failure (307 redirect, connection refused, TLS error) on this route.
    for (let attempt = 0; attempt < 2; attempt++) {
      const wsUrl = new URL(session.config.wsUrl);
      wsUrl.searchParams.set("authorization", session.token);

      const payload = buildReadifyWsPayload(
        text,
        options.voiceId || s.readifyVoiceId,
        options.lang || s.readifyLang || "zh"
      );

      try {
        return await this.synthesizeViaWebSocket(
          wsUrl.toString(),
          payload,
          text,
          s.edgeProxyUrl,
          signal
        );
      } catch (wsErr) {
        const msg = wsErr instanceof Error ? wsErr.message : String(wsErr);
        const isNetworkError = /30[1278]|Unexpected server response|ECONNREFUSED|ECONNRESET|ENOTFOUND|self signed|certificate/i.test(msg);
        if (!isNetworkError || attempt >= 1) throw wsErr;

        this.invalidateSpeechSession();
        const nextRegion = this.otherRegion(session.config.region);
        const cfg = this.buildRegionConfig(nextRegion);
        const token = await this.requestSpeechToken(cfg, signal);
        this.speechSession = { config: cfg, token, fetchedAt: Date.now() };
        session = this.speechSession;
      }
    }

    throw new Error(t("provider.readifyGatewayUnreachable", { errors: "both regions exhausted" }));
  }

  private async synthesizeViaWebSocket(
    wsUrl: string,
    payload: Record<string, unknown>,
    text: string,
    proxyUrl: string,
    signal?: AbortSignal
  ): Promise<SynthesizedChunk> {
    const ws = await createProxiedWebSocket(wsUrl, {
      "User-Agent": CHROME_UA,
    }, proxyUrl);

    return new Promise<SynthesizedChunk>((resolve, reject) => {
      const assembler = new ReadifyRequestAssembler();
      let settled = false;

      const timer = window.setTimeout(() => {
        finishErr(new Error(t("provider.readifyWsTimeout", { seconds: SPEECH_WS_TIMEOUT_MS / 1000 })));
      }, SPEECH_WS_TIMEOUT_MS);

      const cleanup = () => {
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        try {
          if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
            ws.close();
          }
        } catch {
          // ignore
        }
      };

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const finishOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const totalBytes = assembler.pcmBytes;
        if (totalBytes === 0) {
          reject(new Error(t("provider.readifyEmptyAudio")));
          return;
        }
        const durationMs = totalBytes / PCM_BYTES_PER_MS;
        resolve({
          audioData: assembler.toWav(),
          mimeType: "audio/wav",
          timings: [...assembler.timings],
          durationMs,
        });
      };

      const onAbort = () => finishErr(new DOMException("Aborted", "AbortError"));
      signal?.addEventListener("abort", onAbort, { once: true });

      ws.on("open", () => {
        ws.send(JSON.stringify(payload));
      });

      ws.on("message", (raw: RawData) => {
        try {
          const msg = JSON.parse(rawDataToString(raw)) as ReadifyWsResponse;
          if (msg.code !== 10000) {
            // Auth/token failures invalidate the cached session for the next call.
            this.invalidateSpeechSession();
            finishErr(new Error(t("provider.readifyApiErr", { code: msg.code ?? 0, msg: msg.msg || "unknown" })));
            return;
          }
          const d = msg.data ?? {};
          if (d.audio) {
            const pcm = stripWavHeaderIfPresent(decodeReadifyAudioB64(d.audio));
            assembler.addPcmChunk(pcm);
          }
          assembler.addTextTime(d.textTime);
          if (d.textLastPkg === 1) {
            assembler.commitSentence(text);
          }
          if (d.lastPkg === 1) {
            if (assembler.timings.length === 0) {
              // Guard: some gateways may skip textLastPkg; commit at the end.
              assembler.commitSentence(text);
            }
            finishOk();
          }
        } catch (err) {
          finishErr(err instanceof Error ? err : new Error(String(err)));
        }
      });

      ws.on("error", (err) => finishErr(err instanceof Error ? err : new Error(String(err))));
      ws.on("close", () => {
        if (!settled) {
          if (assembler.pcmBytes > 0) {
            assembler.commitSentence(text);
            finishOk();
          } else {
            finishErr(new Error(t("provider.readifyClosedEarly")));
          }
        }
      });
    });
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      const voices = await this.listVoices();
      const res = await this.synthesize(t("provider.readifyTestText"), {
        voiceId: normalizeReadifyVoiceId(this.getSettings().readifyVoiceId),
      });
      return {
        ok: res.audioData.byteLength > 0,
        message: `Readify AI 正常（已同步 ${voices.length} 个音色，返回 ${res.audioData.byteLength} 字节 WAV，${res.timings.length} 个词级时间戳）`,
      };
    } catch (err) {
      return {
        ok: false,
        message: `Readify AI 测试失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
