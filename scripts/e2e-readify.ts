/**
 * E2E verification of the Readify speech gateway pipeline.
 *
 * Reproduces a restricted-network setup (domestic region pinned to
 * speech.aicubes.cn, legacy "yuexiaohua" voice, HTTP proxy 127.0.0.1:10808,
 * stale user token) and exercises the real network path:
 *   anonymous voice catalog → dual-region token fallback → proxied WS TTS.
 *
 * Usage: node scripts/e2e-readify.mjs   (bundled from src via esbuild)
 */
import { ReadifyProvider } from "../src/tts/ReadifyProvider";

// Node shim: providers use window.* timers for Obsidian popout compatibility.
if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = globalThis;
}

const userLikeSettings = {
  readifyBaseUrl: "https://readifyapp.voiceclub.cn",
  readifyRegion: "domestic",
  readifySpeechTokenUrl: "https://speech.aicubes.cn/readify/token/get",
  readifySpeechWsUrl: "wss://speech.aicubes.cn/wapi/v1/tts/oneshot/user/tts",
  readifySpeechAppId: "",
  readifySpeechAppKey: "",
  readifyVoiceId: "yuexiaohua",
  readifyLang: "zh",
  readifyDeviceId: "",
  readifyAccessToken: "stale-demo-token",
  readifyRefreshToken: "",
  edgeProxyUrl: process.env.READIFY_E2E_PROXY ?? "http://127.0.0.1:10808",
};

const provider = new ReadifyProvider(
  () => userLikeSettings as never,
  async () => {}
);

const fail = (msg) => {
  console.error("E2E FAIL:", msg);
  process.exit(1);
};

(async () => {
  console.log("[1] listVoices (anonymous catalog fallback with stale token)…");
  const voices = await provider.listVoices();
  if (voices.length < 100) fail(`expected full catalog, got ${voices.length}`);
  console.log(`    OK — ${voices.length} voices, top: ${voices
    .slice(0, 3)
    .map((v) => `${v.name}(${v.lang})`)
    .join(", ")}`);

  console.log("[2] synthesize (legacy voice id → default 华祺, dual-region fallback)…");
  const t0 = Date.now();
  const chunk = await provider.synthesize(
    "你好，这是黑曜石语音插件的端到端验证。今天天气不错，我们继续修复剩余的问题。",
    { voiceId: "yuexiaohua" }
  );
  const elapsed = Date.now() - t0;
  if (chunk.audioData.byteLength < 10000) fail(`audio too small: ${chunk.audioData.byteLength}`);
  if (chunk.timings.length < 10) fail(`too few timings: ${chunk.timings.length}`);
  const wav = new Uint8Array(chunk.audioData);
  const isRiff =
    wav[0] === 0x52 && wav[1] === 0x49 && wav[2] === 0x46 && wav[3] === 0x46;
  if (!isRiff) fail("output is not a RIFF/WAV buffer");
  const last = chunk.timings[chunk.timings.length - 1];
  const lastEnd = last.startMs + last.durationMs;
  const drift = Math.abs(lastEnd - (chunk.durationMs ?? 0));
  console.log(
    `    OK — ${(chunk.audioData.byteLength / 1024).toFixed(1)}KB WAV, ${chunk.timings.length} word timings, ` +
      `duration ${Math.round(chunk.durationMs ?? 0)}ms in ${elapsed}ms`
  );
  console.log(
    `    timing sanity: last word ends ${lastEnd}ms vs audio ${Math.round(
      chunk.durationMs ?? 0
    )}ms (drift ${drift}ms)`
  );
  console.log(
    "    sample:",
    JSON.stringify(chunk.timings.slice(0, 3).map((t) => `${t.text}@${t.startMs}+${t.durationMs}`))
  );
  if (drift > 1500) fail(`timing drift too large: ${drift}ms`);

  console.log("[3] testConnection…");
  const res = await provider.testConnection();
  console.log(`    ${res.ok ? "OK" : "FAIL"} — ${res.message}`);
  if (!res.ok) fail(res.message);

  console.log("\nE2E PASS: speech gateway pipeline fully functional.");
  process.exit(0);
})().catch((e) => fail(e instanceof Error ? e.message : String(e)));
