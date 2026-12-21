import { describe, it, expect, vi } from "vitest";
import {
  buildEdgeSsml,
  generateSecMsGec,
  parseEdgeBinaryFrame,
  parseEdgeMetadataMessage,
} from "../src/tts/EdgeTtsProvider";
import {
  buildReadifySpeechTokenRequest,
  buildReadifyWsPayload,
  normalizeReadifyTextTime,
  normalizeReadifyVoiceId,
  ReadifyRequestAssembler,
  resolveReadifyVoiceSpec,
} from "../src/tts/ReadifyProvider";
import {
  estimateWordTimings,
  stripWavHeaderIfPresent,
  wrapPcmAsWav,
} from "../src/tts/timingEstimator";
import { AudioEngine } from "../src/player/AudioEngine";
import { parseProxyFromArgv, parseScutilProxyOutput } from "../src/tts/wsProxy";
import { deriveVoiceButtonLabel } from "../src/ui/voiceLabel";
import { setUiLang } from "../src/i18n";
import {
  buildReadifyLoginUrl,
  normalizeReadifyAuthMessage,
} from "../src/tts/readifyAuth";
import { SynthesizedChunk, TtsProvider } from "../src/types";

describe("EdgeTtsProvider helpers", () => {
  it("generates exact Sec-MS-GEC v2 token quantized to 5 minutes", () => {
    const t1 = generateSecMsGec(1700000000_000);
    const t2 = generateSecMsGec(1700000010_000);
    expect(t1).toBe("2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2");
    expect(t1).toBe(t2);
  });

  it("escapes XML special characters in SSML", () => {
    const ssml = buildEdgeSsml(`A & B < C > "D"`, "en-US-AriaNeural", 0);
    expect(ssml).toContain("A &amp; B &lt; C &gt; &quot;D&quot;");
    expect(ssml).toContain("xml:lang='en-US'");
  });

  it("parses Edge binary audio frames", () => {
    const header = Buffer.from("X-RequestId:abc\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n", "utf8");
    const payload = Buffer.from([1, 2, 3, 4]);
    const frame = Buffer.alloc(2 + header.length + payload.length);
    frame.writeUInt16BE(header.length, 0);
    header.copy(frame, 2);
    payload.copy(frame, 2 + header.length);

    const parsed = parseEdgeBinaryFrame(frame);
    expect(parsed?.path).toBe("audio");
    expect(Array.from(parsed?.audio ?? [])).toEqual([1, 2, 3, 4]);
  });

  it("parses Edge WordBoundary metadata frames into WordTiming[]", () => {
    const msg =
      "Path:audio.metadata\r\nContent-Type:application/json\r\n\r\n" +
      JSON.stringify({
        Metadata: [
          {
            Type: "WordBoundary",
            Data: { Offset: 1500000, Duration: 2500000, text: { Text: "Hello", Length: 5 } },
          },
          {
            Type: "WordBoundary",
            Data: { Offset: 4200000, Duration: 3000000, text: { Text: "world", Length: 5 } },
          },
        ],
      });
    const cursor = { searchFrom: 0 };
    const timings = parseEdgeMetadataMessage(msg, "Hello world!", cursor);
    expect(timings).toHaveLength(2);
    expect(timings[0]).toMatchObject({ text: "Hello", charOffset: 0, charLength: 5, startMs: 150, durationMs: 250 });
    expect(timings[1]).toMatchObject({ text: "world", charOffset: 6, charLength: 5, startMs: 420, durationMs: 300 });
  });
});

describe("ReadifyProvider helpers", () => {
  it("resolves public vs cloned voice library specs", () => {
    expect(resolveReadifyVoiceSpec("prompt_62d4b5acf84845a7a5bada69b6b55b35")).toEqual({
      voiceLib: "PUBLIC",
      voiceId: "prompt_62d4b5acf84845a7a5bada69b6b55b35",
    });
    expect(resolveReadifyVoiceSpec("xclone_readin_myvoice01")).toEqual({
      voiceLib: "readin",
      voiceId: "myvoice01",
    });
  });

  it("migrates retired legacy voice ids to the catalog default", () => {
    expect(normalizeReadifyVoiceId("yuexiaohua")).toBe(
      "prompt_62d4b5acf84845a7a5bada69b6b55b35"
    );
    expect(normalizeReadifyVoiceId("")).toBe("prompt_62d4b5acf84845a7a5bada69b6b55b35");
    expect(normalizeReadifyVoiceId("prompt_abc")).toBe("prompt_abc");
  });

  it("signs the speech gateway token request (HMAC-SHA1 Base64)", () => {
    const { body, signature } = buildReadifySpeechTokenRequest(
      "A747361BDB6445CD9120250207174301",
      "1454584EA8B6D33DF68D1B53EC7569C2",
      "fixed-nonce-for-test",
      1700000000,
      "/wapi/v1/tts/oneshot/user/tts"
    );
    expect(signature).toBe("LLZUDUaQcYGNQjikYIZfhZUFkoc=");
    expect(JSON.parse(body)).toEqual({
      appId: "A747361BDB6445CD9120250207174301",
      nonce: "fixed-nonce-for-test",
      signature: "LLZUDUaQcYGNQjikYIZfhZUFkoc=",
      ts: 1700000000,
      path: "/wapi/v1/tts/oneshot/user/tts",
    });
  });

  it("builds Readify WebSocket synthesis payload with gateway-format bizId", () => {
    const payload = buildReadifyWsPayload("你好世界", "xclone_readin_v1", "zh-CN");
    expect(payload).toMatchObject({
      lan: "zh",
      voiceLib: "readin",
      voiceId: "v1",
      text: "你好世界",
      stream: 2,
      enableEmotion: 0,
      ap: { sampleRate: 16000, speed: 100 },
    });
    expect(String(payload.bizId)).toMatch(/^readin_ext_[0-9a-f-]{36}$/);
  });

  it("normalizes seconds-based textTime into millisecond WordTimings", () => {
    const { timings, nextSearchFrom } = normalizeReadifyTextTime(
      [
        { bg: 1.0, ed: 1.4, txt: "你好" },
        { bg: 1.4, ed: 1.9, txt: "世界" },
      ],
      "你好世界",
      1.0,
      0,
      0
    );
    expect(timings).toEqual([
      { text: "你好", charOffset: 0, charLength: 2, startMs: 0, durationMs: 400 },
      { text: "世界", charOffset: 2, charLength: 2, startMs: 400, durationMs: 500 },
    ]);
    expect(nextSearchFrom).toBe(4);
  });

  it("assembles multi-sentence requests with relative and cumulative baselines", () => {
    const assembler = new ReadifyRequestAssembler();
    // Sentence 1: 32000 PCM bytes = 1000ms
    assembler.addPcmChunk(new Uint8Array(32000));
    assembler.addTextTime([
      { bg: 0, ed: 0.5, txt: "你好" },
      { bg: 0.5, ed: 1.0, txt: "世界" },
    ]);
    assembler.commitSentence("你好世界今天天气");

    // Sentence 2 starts at 1000ms; server reports a CUMULATIVE timeline
    // (min bg 1.2 >= lastSentenceEnd 1.0 / 2 → absolute baseline).
    assembler.addPcmChunk(new Uint8Array(32000));
    assembler.addTextTime([
      { bg: 1.2, ed: 1.6, txt: "今天" },
      { bg: 1.6, ed: 2.0, txt: "天气" },
    ]);
    assembler.commitSentence("你好世界今天天气");

    expect(assembler.timings).toHaveLength(4);
    expect(assembler.timings[0]).toMatchObject({ startMs: 0, durationMs: 500 });
    expect(assembler.timings[1]).toMatchObject({ startMs: 500, durationMs: 500 });
    // Sentence 2: (bg - baseline 1.0) * 1000 + 1000ms audio offset
    expect(assembler.timings[2]).toMatchObject({ startMs: 1200, durationMs: 400 });
    expect(assembler.timings[3]).toMatchObject({
      charOffset: 6,
      startMs: 1600,
      durationMs: 400,
    });
    expect(assembler.pcmBytes).toBe(64000);
    expect(assembler.toWav().byteLength).toBe(44 + 64000);
  });
});

describe("timingEstimator & WAV assembler", () => {
  it("estimates proportional word timings summing to totalDurationMs", () => {
    const timings = estimateWordTimings("Hello world，你好世界。", 4000);
    expect(timings.length).toBeGreaterThan(2);
    const sum = timings.reduce((acc, t) => acc + t.durationMs, 0);
    expect(sum).toBeCloseTo(4000, 3);
  });

  it("wraps PCM into RIFF/WAVE and strips WAV header losslessly", () => {
    const pcm = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const wav = wrapPcmAsWav(pcm, 16000, 1, 16);
    expect(wav.byteLength).toBe(44 + pcm.byteLength);
    const stripped = stripWavHeaderIfPresent(new Uint8Array(wav));
    expect(Array.from(stripped)).toEqual(Array.from(pcm));
  });
});

describe("AudioEngine caching and prefetch", () => {
  it("deduplicates inflight synthesis and serves subsequent reads from cache", async () => {
    const synthMock = vi.fn(async (): Promise<SynthesizedChunk> => ({
      audioData: new Uint8Array([1, 2, 3, 4]).buffer,
      mimeType: "audio/mpeg",
      timings: [],
    }));
    const provider: TtsProvider = {
      id: "edge",
      name: "Mock Edge",
      listVoices: async () => [],
      synthesize: synthMock,
      testConnection: async () => ({ ok: true, message: "ok" }),
    };

    const engine = new AudioEngine();
    const [a, b] = await Promise.all([
      engine.fetchChunk(provider, "同一句文本", { voiceId: "v1" }),
      engine.fetchChunk(provider, "同一句文本", { voiceId: "v1" }),
    ]);
    const c = await engine.fetchChunk(provider, "同一句文本", { voiceId: "v1" });

    expect(synthMock).toHaveBeenCalledTimes(1);
    expect(a.key).toBe(b.key);
    expect(c.key).toBe(a.key);
    engine.dispose();
  });
});

describe("wsProxy helpers", () => {
  it("parses macOS scutil --proxy HTTPS and HTTP entries", () => {
    const sample = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 10808
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 10808
  HTTPSProxy : 127.0.0.1
}
`;
    expect(parseScutilProxyOutput(sample)).toBe("http://127.0.0.1:10808");
    expect(parseScutilProxyOutput("<dictionary> { HTTPEnable : 0 HTTPSEnable : 0 }")).toBe("");
  });

  it("extracts --proxy-server from Electron/Obsidian launch argv", () => {
    expect(
      parseProxyFromArgv([
        "/Applications/Obsidian.app/Contents/MacOS/Obsidian",
        "--proxy-server=http://127.0.0.1:10808",
      ])
    ).toBe("http://127.0.0.1:10808");
    expect(parseProxyFromArgv(["Obsidian", "--proxy-server", "127.0.0.1:7890"])).toBe(
      "http://127.0.0.1:7890"
    );
  });
});

describe("voiceLabel fallback derivation", () => {
  it("maps opaque Readify engine ids to stable labels instead of mid-hash slices", () => {
    setUiLang("zh");
    expect(
      deriveVoiceButtonLabel("xclone_readin_7200a28bd3e34f9084d4fd182ce83685", "readify")
    ).toBe("克隆音色");
    expect(
      deriveVoiceButtonLabel("prompt_62d4b5acf84845a7a5bada69b6b55b35", "readify")
    ).toBe("Readify");
    expect(deriveVoiceButtonLabel("", "readify")).toBe("Readify");
  });

  it("keeps the Edge Neural id convention readable", () => {
    setUiLang("en");
    expect(deriveVoiceButtonLabel("zh-CN-XiaoxiaoNeural", "edge")).toBe("Xiaoxiao");
    expect(deriveVoiceButtonLabel("en-US-GuyNeural", "edge")).toBe("Guy");
  });

  it("passes plain BYOK voice ids through", () => {
    expect(deriveVoiceButtonLabel("alloy", "openai")).toBe("alloy");
    expect(deriveVoiceButtonLabel("Cherry", "dashscope")).toBe("Cherry");
  });
});

describe("ReadifyLoginModal auth bridge helpers", () => {
  it("builds /chrome-extension-login URL with requestId", () => {
    const url = buildReadifyLoginUrl("https://app.readifyai.com/", true);
    expect(url).toMatch(/^https:\/\/app\.readifyai\.com\/chrome-extension-login\?requestId=\d+_.+&allowGuest=1$/);
  });

  it("normalizes modern and legacy readin-web-app-message syncUserInfo payloads", () => {
    const modern = normalizeReadifyAuthMessage({
      type: "syncUserInfo",
      data: {
        status: "success",
        userInfo: {
          userId: "u123",
          name: "Alice",
          accessToken: "acc_tok",
          refreshToken: "ref_tok",
          isGuest: false,
        },
      },
    });
    expect(modern).toEqual({
      type: "syncUserInfo",
      auth: {
        userId: "u123",
        userName: "Alice",
        accessToken: "acc_tok",
        refreshToken: "ref_tok",
        isGuest: false,
      },
    });

    const legacy = normalizeReadifyAuthMessage({
      type: "syncUserInfo",
      data: { userId: "u456", token: "legacy_tok" },
    });
    expect(legacy?.auth?.accessToken).toBe("legacy_tok");
    expect(legacy?.auth?.userId).toBe("u456");

    expect(normalizeReadifyAuthMessage({ type: "userLogout" })).toEqual({
      type: "userLogout",
      auth: null,
    });
  });
});
