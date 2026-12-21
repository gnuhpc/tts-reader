import fs from "fs";
import os from "os";
import path from "path";
import { App, Notice } from "obsidian";
import {
  RawReadifyWebAppEvent,
  ReadifyAuthResult,
  buildReadifyLoginUrl,
  normalizeReadifyAuthMessage,
} from "../tts/readifyAuth";

export type { ReadifyAuthResult };
export { buildReadifyLoginUrl, normalizeReadifyAuthMessage };

const BRIDGE_PREFIX = "__READIFY_OBSIDIAN_AUTH__:";
const STORAGE_PREFIX = "__READIFY_OBSIDIAN_STORAGE__:";
const AUTH_PARTITION = "persist:readify-auth";
const READIFY_WECHAT_APPID = "wxfe9a3ff19ea23291";

export type ReadifyLoginMode = "default" | "wechat";

interface ElectronWebContentsLike {
  executeJavaScript(code: string): Promise<unknown>;
  on(event: string, listener: (...args: unknown[]) => void): void;
  removeAllListeners?: (event?: string) => void;
  getURL?: () => string;
  session: {
    webRequest: {
      onSendHeaders(
        filter: { urls: string[] },
        listener: ((details: { requestHeaders?: Record<string, string> }) => void) | null
      ): void;
    };
  };
}

interface ElectronBrowserWindowLike {
  loadURL(url: string): Promise<void> | void;
  setTitle(title: string): void;
  show(): void;
  close(): void;
  isDestroyed(): boolean;
  once(event: string, listener: (...args: unknown[]) => void): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  webContents: ElectronWebContentsLike;
}

interface ElectronRemoteLike {
  BrowserWindow?: new (opts: Record<string, unknown>) => ElectronBrowserWindowLike;
  getCurrentWindow?: () => unknown;
}

function getElectronRemote(): ElectronRemoteLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- electron is external and only present in the Obsidian desktop runtime
    const electron = require("electron") as { remote?: ElectronRemoteLike };
    if (electron?.remote?.BrowserWindow) return electron.remote;
  } catch {
    // ignore
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- @electron/remote is external and only present in the Obsidian desktop runtime
    const remote = require("@electron/remote") as ElectronRemoteLike;
    if (remote?.BrowserWindow) return remote;
  } catch {
    // ignore
  }
  return null;
}

/**
 * Builds the direct WeChat QR OAuth URL for Readify domestic site (verified from
 * Readify Web App chunk 2730-627afaa646529a37.js).
 */
export function buildReadifyWechatQrUrl(baseUrl: string): string {
  const origin = baseUrl.trim().replace(/\/+$/, "") || "https://readifyapp.voiceclub.cn";
  const redirectUri = encodeURIComponent(`${origin}/auth/wechat/callback`);
  const state = Math.trunc(Math.random() * 100000);
  return `https://open.weixin.qq.com/connect/qrconnect?appid=${READIFY_WECHAT_APPID}&redirect_uri=${redirectUri}&response_type=code&scope=snsapi_login&state=${state}#wechat_redirect`;
}

/**
 * Extracts auth info from Readify Web App localStorage snapshot if present.
 */
export function extractAuthFromStorageSnapshot(
  entries: Record<string, string>
): ReadifyAuthResult | null {
  const plainAccess = (
    entries.userToken ||
    entries.accessToken ||
    entries.token ||
    ""
  ).trim();
  const plainRefresh = (entries.refreshToken || "").trim();
  if (plainAccess && !plainAccess.startsWith("{")) {
    let userId = "";
    let userName = "Readify 用户";
    if (entries.user) {
      try {
        const u = JSON.parse(entries.user) as Record<string, unknown>;
        userId = String(u.userId || u.id || "");
        userName = String(u.nickname || u.name || u.email || userName);
      } catch {
        // ignore
      }
    }
    return {
      userId,
      userName,
      accessToken: plainAccess,
      refreshToken: plainRefresh,
      isGuest: false,
    };
  }

  for (const rawVal of Object.values(entries)) {
    if (!rawVal || rawVal.length < 16) continue;
    try {
      const parsed = JSON.parse(rawVal) as Record<string, unknown>;
      const candidate =
        (parsed.userInfo as Record<string, unknown> | undefined) ??
        (parsed.user as Record<string, unknown> | undefined) ??
        (parsed.state as Record<string, unknown> | undefined) ??
        parsed;
      const accessToken = String(
        candidate.accessToken || candidate.userToken || ""
      ).trim();
      const isGuest = Boolean(candidate.isGuest);
      if (accessToken && !isGuest) {
        return {
          userId: String(candidate.userId || candidate.id || ""),
          userName: String(
            candidate.name || candidate.nickname || candidate.email || "Readify 用户"
          ),
          accessToken,
          refreshToken: String(candidate.refreshToken || ""),
          isGuest: false,
        };
      }
    } catch {
      // not JSON
    }
  }
  return null;
}

/**
 * Writes a tiny temporary preload script that runs BEFORE any page JS executes,
 * forcing `window.open(...)` and `<a target="_blank">` to navigate in the SAME
 * window so Obsidian's external-browser handler NEVER kicks WeChat QR out to Chrome.
 */
function ensureSameWindowPreloadFile(): string | undefined {
  try {
    const preloadPath = path.join(os.tmpdir(), "obsidian-readify-auth-preload.cjs");
    const code = `
const { webFrame } = require("electron");
const mainWorldPatch = \`
(function() {
  if (window.__readifySameWindowPatched) return;
  window.__readifySameWindowPatched = true;
  window.open = function(url) {
    if (url) {
      try {
        var abs = new URL(String(url), window.location.href).href;
        if (/^https?:/i.test(abs)) {
          window.location.href = abs;
        }
      } catch (e) {}
    }
    return window;
  };
  document.addEventListener("click", function(ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest("a[target='_blank']") : null;
    if (a && a.href && /^https?:/i.test(a.href)) {
      ev.preventDefault();
      ev.stopPropagation();
      window.location.href = a.href;
    }
  }, true);
  window.addEventListener("readin-web-app-message", function(e) {
    try {
      console.log(${JSON.stringify(BRIDGE_PREFIX)} + JSON.stringify(e.detail || {}));
    } catch (err) {}
  });
})();
\`;
try {
  webFrame.executeJavaScript(mainWorldPatch);
} catch (e) {}
`;
    fs.writeFileSync(preloadPath, code, "utf8");
    return preloadPath;
  } catch {
    return undefined;
  }
}

/**
 * Single-window Readify login modal (no popups, never escapes to external Chrome).
 * Supports both direct WeChat QR login (`mode: "wechat"`) and standard email/phone/WeChat
 * login (`mode: "default"`). Once WeChat callback finishes and redirects to `/library`,
 * automatically navigates to `/chrome-extension-login?loginSuccess=1` so Readify Web App
 * dispatches `readin-web-app-message` with complete `{ accessToken, refreshToken, userId }`.
 */
export class ReadifyLoginModal {
  private baseUrl: string;
  private onAuthSuccess: (auth: ReadifyAuthResult) => Promise<void>;
  private mode: ReadifyLoginMode;
  private settled = false;
  private redirectedToSync = false;

  constructor(
    _app: App,
    baseUrl: string,
    onAuthSuccess: (auth: ReadifyAuthResult) => Promise<void>,
    mode: ReadifyLoginMode = "default"
  ) {
    this.baseUrl = baseUrl;
    this.onAuthSuccess = onAuthSuccess;
    this.mode = mode;
  }

  open(): void {
    const remote = getElectronRemote();
    const startUrl =
      this.mode === "wechat"
        ? buildReadifyWechatQrUrl(this.baseUrl)
        : buildReadifyLoginUrl(this.baseUrl, false);

    if (!remote?.BrowserWindow) {
      new Notice(
        "当前 Obsidian 环境无法打开内置登录窗口，请先在浏览器登录 Readify 后于高级选项中填写 Token。",
        6000
      );
      window.open(startUrl, "_blank");
      return;
    }

    const BrowserWindowCtor = remote.BrowserWindow;
    const preloadPath = ensureSameWindowPreloadFile();

    // Do NOT attach `parent: remote.getCurrentWindow()` — on macOS, closing a
    // parent-bound child window triggers focus cycling that dismisses Obsidian's Settings modal.
    const win = new BrowserWindowCtor({
      width: this.mode === "wechat" ? 640 : 960,
      height: 700,
      show: false,
      title: this.mode === "wechat" ? "微信扫码登录 Readify" : "登录 Readify 账号",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: AUTH_PARTITION,
        ...(preloadPath ? { preload: preloadPath } : {}),
      },
    });

    // CRITICAL: Obsidian's main process attaches a global `will-navigate` listener to every
    // new BrowserWindow that calls `e.preventDefault(); shell.openExternal(url)`, which
    // hijacks WeChat's JS redirect (`/auth/wechat/callback?code=...`) into external Chrome.
    // Clearing it ONLY on this dedicated auth window lets OAuth callbacks complete in-window.
    try {
      win.webContents.removeAllListeners?.("will-navigate");
      win.webContents.removeAllListeners?.("will-frame-navigate");
      win.webContents.removeAllListeners?.("new-window");
    } catch {
      // ignore if unsupported
    }

    const apiUrls = [
      "https://app.readifyai.com/api/*",
      "https://readifyapp.voiceclub.cn/api/*",
    ];

    const cleanupSessionHook = () => {
      try {
        win.webContents.session.webRequest.onSendHeaders({ urls: apiUrls }, null);
      } catch {
        // ignore if already destroyed
      }
    };

    const completeAuth = (auth: ReadifyAuthResult) => {
      if (this.settled) return;
      this.settled = true;
      cleanupSessionHook();
      try {
        if (!win.isDestroyed()) win.close();
      } catch {
        // ignore
      }
      window.setTimeout(() => {
        void this.onAuthSuccess(auth).then(() => {
          new Notice(`已登录 Readify：${auth.userName}`);
        });
      }, 120);
    };

    const triggerSyncExtensionPage = () => {
      if (this.settled || this.redirectedToSync || win.isDestroyed()) return;
      this.redirectedToSync = true;
      const syncUrl = `${buildReadifyLoginUrl(this.baseUrl, false)}&relogged=1&loginSuccess=1`;
      void win.loadURL(syncUrl);
    };

    const inspectPageAndBridge = () => {
      if (this.settled || win.isDestroyed()) return;
      const currentUrl = win.webContents.getURL?.() || "";
      const isReadifyHost =
        currentUrl.includes("readifyai.com") || currentUrl.includes("voiceclub.cn");
      if (!isReadifyHost) return;

      // After WeChat single-window callback completes, Readify redirects to /library.
      // Jump once to /chrome-extension-login?...&loginSuccess=1 to get full official userInfo!
      if (currentUrl.includes("/library") && !this.redirectedToSync) {
        triggerSyncExtensionPage();
        return;
      }

      const script = `
        (function() {
          if (!window.__readifyObsidianBridgeInstalled) {
            window.__readifyObsidianBridgeInstalled = true;
            window.addEventListener("readin-web-app-message", function(e) {
              try {
                console.log(${JSON.stringify(BRIDGE_PREFIX)} + JSON.stringify(e.detail || {}));
              } catch (err) {}
            });
          }
          if (!window.location.pathname.startsWith("/auth")) {
            try {
              var snap = {};
              for (var i = 0; i < localStorage.length; i++) {
                var k = localStorage.key(i);
                if (k && /user|token|auth/i.test(k)) {
                  snap[k] = localStorage.getItem(k) || "";
                }
              }
              if (Object.keys(snap).length > 0) {
                console.log(${JSON.stringify(STORAGE_PREFIX)} + JSON.stringify(snap));
              }
            } catch (err) {}
          }
        })();
      `;
      void win.webContents.executeJavaScript(script).catch(() => {});
    };

    win.once("ready-to-show", () => {
      try {
        if (!win.isDestroyed()) {
          win.setTitle(
            this.mode === "wechat"
              ? "微信扫码登录 Readify（扫码成功后自动同步）"
              : "登录 Readify 账号（登录成功后自动同步）"
          );
          win.show();
        }
      } catch {
        // ignore
      }
    });

    win.on("closed", () => {
      cleanupSessionHook();
    });

    win.webContents.on("did-finish-load", inspectPageAndBridge);
    win.webContents.on("did-navigate", inspectPageAndBridge);
    win.webContents.on("did-navigate-in-page", inspectPageAndBridge);

    win.webContents.on("console-message", (...args: unknown[]) => {
      if (this.settled) return;
      const msg =
        typeof args[2] === "string"
          ? args[2]
          : typeof (args[0] as { message?: string })?.message === "string"
          ? (args[0] as { message: string }).message
          : "";

      if (msg.startsWith(BRIDGE_PREFIX)) {
        try {
          const parsed = JSON.parse(
            msg.slice(BRIDGE_PREFIX.length)
          ) as RawReadifyWebAppEvent;
          const normalized = normalizeReadifyAuthMessage(parsed);
          if (normalized?.type === "syncUserInfo" && normalized.auth) {
            completeAuth(normalized.auth);
          }
        } catch {
          // ignore
        }
        return;
      }

      if (msg.startsWith(STORAGE_PREFIX)) {
        try {
          const snap = JSON.parse(
            msg.slice(STORAGE_PREFIX.length)
          ) as Record<string, string>;
          const extracted = extractAuthFromStorageSnapshot(snap);
          if (extracted) {
            completeAuth(extracted);
          }
        } catch {
          // ignore
        }
      }
    });

    // Session-level header hook: captures authenticated x-token immediately after WeChat login
    try {
      win.webContents.session.webRequest.onSendHeaders(
        { urls: apiUrls },
        (details) => {
          if (this.settled || !details.requestHeaders) return;
          const headers = details.requestHeaders;
          const token = headers["x-token"] || headers["X-Token"] || "";
          if (token.trim()) {
            const refresh =
              headers["x-refresh-token"] || headers["X-Refresh-Token"] || "";
            // If we already got a refresh token or already ran sync page, finish immediately;
            // otherwise trigger /chrome-extension-login once to also collect refreshToken & nickname.
            if (refresh.trim() || this.redirectedToSync) {
              completeAuth({
                userId: "",
                userName: "Readify 已登录账号",
                accessToken: token.trim(),
                refreshToken: refresh.trim(),
                isGuest: false,
              });
            } else {
              triggerSyncExtensionPage();
            }
          }
        }
      );
    } catch {
      // ignore if session hook unavailable
    }

    void win.loadURL(startUrl);
  }
}
