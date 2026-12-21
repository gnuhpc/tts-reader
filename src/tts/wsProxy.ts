import { execFile } from "child_process";
import http from "http";
import https from "https";
import tls from "tls";
import WebSocket from "ws";

let cachedScutilProxy: { value: string; expiresAt: number } | null = null;

export function parseScutilProxyOutput(output: string): string {
  const getVal = (key: string): string => {
    const m = output.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m"));
    return m ? m[1].trim() : "";
  };

  if (getVal("HTTPSEnable") === "1") {
    const host = getVal("HTTPSProxy");
    const port = getVal("HTTPSPort");
    if (host && port) return `http://${host}:${port}`;
  }
  if (getVal("HTTPEnable") === "1") {
    const host = getVal("HTTPProxy");
    const port = getVal("HTTPPort");
    if (host && port) return `http://${host}:${port}`;
  }
  return "";
}

async function detectMacOsSystemProxy(): Promise<string> {
  if (process.platform !== "darwin") return "";
  if (cachedScutilProxy && Date.now() < cachedScutilProxy.expiresAt) {
    return cachedScutilProxy.value;
  }
  const value = await new Promise<string>((resolve) => {
    execFile("scutil", ["--proxy"], { timeout: 1500 }, (err, stdout) => {
      if (err || !stdout) return resolve("");
      resolve(parseScutilProxyOutput(stdout));
    });
  });
  cachedScutilProxy = { value, expiresAt: Date.now() + 60_000 };
  return value;
}

export function parseProxyFromArgv(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] || "";
    if (arg.startsWith("--proxy-server=")) {
      const val = arg.slice("--proxy-server=".length).trim();
      if (val) return /^https?:\/\//i.test(val) ? val : `http://${val}`;
    } else if (arg === "--proxy-server" && argv[i + 1]) {
      const val = argv[i + 1].trim();
      if (val) return /^https?:\/\//i.test(val) ? val : `http://${val}`;
    }
  }
  return "";
}

function detectElectronArgvProxy(): string {
  const fromLocal = parseProxyFromArgv(process.argv || []);
  if (fromLocal) return fromLocal;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- electron is external and only present in the Obsidian desktop runtime
    const electron = require("electron") as { remote?: { process?: { argv?: string[] } } };
    const mainArgv = electron?.remote?.process?.argv;
    if (Array.isArray(mainArgv)) {
      return parseProxyFromArgv(mainArgv);
    }
  } catch {
    // ignore outside Electron
  }
  return "";
}

export async function resolveProxyUrl(explicitProxyUrl?: string): Promise<string> {
  const explicit = (explicitProxyUrl || "").trim();
  if (explicit) return explicit;

  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    "";
  if (envProxy.trim()) return envProxy.trim();

  const argvProxy = detectElectronArgvProxy();
  if (argvProxy) return argvProxy;

  return detectMacOsSystemProxy();
}

function createHttpConnectTlsSocket(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  timeoutMs = 10000
): Promise<tls.TLSSocket> {
  const parsed = new URL(
    /^https?:\/\//i.test(proxyUrl) ? proxyUrl : `http://${proxyUrl}`
  );
  const proxyHost = parsed.hostname;
  const proxyPort = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);

  const headers: Record<string, string> = {
    Host: `${targetHost}:${targetPort}`,
  };
  if (parsed.username || parsed.password) {
    const cred = Buffer.from(
      `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`
    ).toString("base64");
    headers["Proxy-Authorization"] = `Basic ${cred}`;
  }

  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    });

    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`HTTP 代理 CONNECT 隧道失败 (HTTP ${res.statusCode})`));
        return;
      }
      const tlsSock = tls.connect({
        socket,
        servername: targetHost,
      });
      tlsSock.once("secureConnect", () => resolve(tlsSock));
      tlsSock.once("error", (err: Error) => {
        socket.destroy();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });

    req.once("timeout", () => {
      req.destroy(new Error(`代理连接超时 (${proxyHost}:${proxyPort})`));
    });
    req.once("error", (err) => reject(err));
    req.end();
  });
}

/**
 * Opens a `ws` WebSocket that respects explicit proxy settings, environment
 * `HTTPS_PROXY`/`HTTP_PROXY`, or macOS System Proxy (`scutil --proxy`) via
 * standard HTTP CONNECT + full TLS verification.
 */
export async function createProxiedWebSocket(
  wsUrl: string,
  headers: Record<string, string>,
  explicitProxyUrl?: string
): Promise<WebSocket> {
  const proxyUrl = await resolveProxyUrl(explicitProxyUrl);
  if (!proxyUrl) {
    return new WebSocket(wsUrl, { headers });
  }

  const target = new URL(wsUrl);
  const targetPort = Number(target.port) || (target.protocol === "wss:" ? 443 : 80);

  if (target.protocol === "wss:") {
    const tlsSocket = await createHttpConnectTlsSocket(
      proxyUrl,
      target.hostname,
      targetPort
    );
    return new WebSocket(wsUrl, {
      headers,
      createConnection: () => tlsSocket,
    });
  }

  return new WebSocket(wsUrl, { headers });
}

export interface ProxiedHttpsRequestInit {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface ProxiedHttpsResponse {
  status: number;
  ok: boolean;
  body: string;
}

function httpsRequest(
  url: string,
  init: ProxiedHttpsRequestInit,
  tlsSocket?: tls.TLSSocket
): Promise<ProxiedHttpsResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = https.request(
      {
        protocol: "https:",
        hostname: target.hostname,
        port: Number(target.port) || 443,
        path: `${target.pathname}${target.search}`,
        method: init.method || "GET",
        headers: init.headers,
        ...(tlsSocket ? { createConnection: () => tlsSocket } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const status = res.statusCode || 0;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
      }
    );
    req.setTimeout(init.timeoutMs ?? 20_000, () => {
      req.destroy(new Error(`HTTPS 请求超时 (${target.hostname})`));
    });
    req.on("error", reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

/**
 * Performs an HTTPS request through the same proxy resolution chain as
 * `createProxiedWebSocket` (explicit setting → env → Electron argv → macOS
 * system proxy). Falls back to a direct Node HTTPS request when no proxy is
 * configured. Used as a transport fallback for cross-origin calls when the
 * primary `requestUrl`/fetch route is blocked (e.g. corporate TLS
 * interception of direct routes).
 */
export async function proxiedHttpsRequest(
  url: string,
  init: ProxiedHttpsRequestInit,
  explicitProxyUrl?: string
): Promise<ProxiedHttpsResponse> {
  if (!/^https:\/\//i.test(url)) {
    throw new Error("proxiedHttpsRequest 仅支持 https:// URL");
  }
  const proxyUrl = await resolveProxyUrl(explicitProxyUrl);
  if (!proxyUrl) {
    return httpsRequest(url, init);
  }
  const target = new URL(url);
  const port = Number(target.port) || 443;
  const tlsSocket = await createHttpConnectTlsSocket(
    proxyUrl,
    target.hostname,
    port,
    init.timeoutMs ?? 15_000
  );
  return httpsRequest(url, init, tlsSocket);
}
