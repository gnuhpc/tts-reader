export interface HttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text: string;
  arrayBuffer: ArrayBuffer;
  json<T = unknown>(): T;
}

export interface HttpRequestOptions {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

interface ObsidianRequestUrlFn {
  (param: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    throw?: boolean;
  }): Promise<{
    status: number;
    headers: Record<string, string>;
    text: string;
    arrayBuffer: ArrayBuffer;
    json: unknown;
  }>;
}

function getObsidianRequestUrl(): ObsidianRequestUrlFn | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- obsidian only resolves inside the Obsidian runtime; keep the lazy require with a Node fetch fallback
    const obs = require("obsidian") as { requestUrl?: ObsidianRequestUrlFn };
    if (typeof obs?.requestUrl === "function") {
      return obs.requestUrl;
    }
  } catch {
    // Outside Obsidian runtime (e.g., Vitest / Node CLI)
  }
  return null;
}

/**
 * Performs cross-origin HTTP requests using Obsidian's official `requestUrl` API
 * when running inside Obsidian Desktop (eliminating `app://obsidian.md` CORS
 * "Failed to fetch" errors), with standard `fetch` fallback in Node/Vitest.
 */
export async function httpRequest(options: HttpRequestOptions): Promise<HttpResponse> {
  if (options.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const reqUrl = getObsidianRequestUrl();
  if (reqUrl) {
    const res = await reqUrl({
      url: options.url,
      method: options.method || "GET",
      headers: options.headers,
      body: options.body,
      throw: false,
    });
    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const headersLower: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers || {})) {
      headersLower[k.toLowerCase()] = v;
    }
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      headers: headersLower,
      text: res.text ?? "",
      arrayBuffer: res.arrayBuffer,
      json<T = unknown>(): T {
        if (res.json !== undefined) return res.json as T;
        return JSON.parse(res.text || "{}") as T;
      },
    };
  }

  const resp = await fetch(options.url, {
    method: options.method || "GET",
    headers: options.headers,
    body: options.body,
    signal: options.signal,
  });
  const arrayBuffer = await resp.arrayBuffer();
  const text = new TextDecoder("utf-8").decode(new Uint8Array(arrayBuffer));
  const headersLower: Record<string, string> = {};
  resp.headers.forEach((v, k) => {
    headersLower[k.toLowerCase()] = v;
  });
  return {
    status: resp.status,
    ok: resp.ok,
    headers: headersLower,
    text,
    arrayBuffer,
    json<T = unknown>(): T {
      return JSON.parse(text || "{}") as T;
    },
  };
}
