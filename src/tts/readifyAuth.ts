import crypto from "crypto";
import { READIFY_REGION_ENDPOINTS } from "./ReadifyProvider";

export interface ReadifyAuthResult {
  userId: string;
  userName: string;
  accessToken: string;
  refreshToken: string;
  isGuest: boolean;
}

export interface RawReadifyWebAppEvent {
  type?: string;
  data?: {
    status?: string;
    userInfo?: {
      userId?: string;
      id?: string;
      name?: string;
      nickname?: string;
      email?: string;
      accessToken?: string;
      userToken?: string;
      refreshToken?: string;
      isGuest?: boolean;
    };
    userId?: string;
    token?: string;
    refreshToken?: string;
    name?: string;
  };
}

/**
 * Normalizes the `readin-web-app-message` CustomEvent payload dispatched by
 * `https://app.readifyai.com/chrome-extension-login`, covering both the modern
 * `syncUserInfo` payload shape and the legacy flat `{ userId, token }` form.
 */
export function normalizeReadifyAuthMessage(
  raw: RawReadifyWebAppEvent | null | undefined
): { type: "syncUserInfo" | "userLogout"; auth: ReadifyAuthResult | null } | null {
  if (!raw || typeof raw !== "object") return null;
  if (raw.type === "userLogout") {
    return { type: "userLogout", auth: null };
  }
  if (raw.type !== "syncUserInfo") return null;

  const d = raw.data;
  if (!d) return { type: "syncUserInfo", auth: null };

  if (d.status !== undefined) {
    if (d.status !== "success" || !d.userInfo) {
      return { type: "syncUserInfo", auth: null };
    }
    const u = d.userInfo;
    const accessToken = (u.accessToken || u.userToken || "").trim();
    if (!accessToken) return { type: "syncUserInfo", auth: null };
    return {
      type: "syncUserInfo",
      auth: {
        userId: String(u.userId || u.id || ""),
        userName: String(u.name || u.nickname || u.email || "Readify 用户"),
        accessToken,
        refreshToken: String(u.refreshToken || ""),
        isGuest: Boolean(u.isGuest),
      },
    };
  }

  if (d.userId && d.token) {
    return {
      type: "syncUserInfo",
      auth: {
        userId: String(d.userId),
        userName: String(d.name || "Readify 用户"),
        accessToken: String(d.token),
        refreshToken: String(d.refreshToken || ""),
        isGuest: false,
      },
    };
  }

  return { type: "syncUserInfo", auth: null };
}

export function buildReadifyLoginUrl(baseUrl: string, allowGuest = false): string {
  const cleanBase =
    baseUrl.trim().replace(/\/+$/, "") || READIFY_REGION_ENDPOINTS.overseas.baseUrl;
  const params = new URLSearchParams({
    requestId: `${Date.now()}_${crypto.randomUUID()}`,
  });
  if (allowGuest) params.set("allowGuest", "1");
  return `${cleanBase}/chrome-extension-login?${params.toString()}`;
}
