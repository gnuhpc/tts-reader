import { App, Notice, PluginSettingTab, Setting, getLanguage } from "obsidian";
import type { SettingDefinition, SettingDefinitionItem, SettingGroup } from "obsidian";
import { ReadifyPluginSettings, TtsProviderId } from "../types";
import { CURATED_EDGE_VOICES } from "../tts/EdgeTtsProvider";
import { READIFY_REGION_ENDPOINTS } from "../tts/ReadifyProvider";
import { DashScopeTtsProvider } from "../tts/DashScopeTtsProvider";
import { OPENAI_TTS_VOICES } from "../tts/OpenAiTtsProvider";

const OPENAI_VOICE_OPTIONS: Record<string, string> = Object.fromEntries(
  OPENAI_TTS_VOICES.map((v) => [v.id, v.name])
);
import { ReadifyLoginModal } from "./ReadifyLoginModal";
import { formatCacheBytes } from "../player/AudioDiskCache";
import { setUiLang, resolveUiLang, t } from "../i18n";
import type ReadifyTtsPlugin from "../main";

function resolveSettingPath(settings: ReadifyPluginSettings, key: string): unknown {
  let current: unknown = settings;
  for (const part of key.split(".")) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function assignSettingPath(settings: ReadifyPluginSettings, key: string, value: unknown): void {
  const parts = key.split(".");
  let current: unknown = settings;
  for (let i = 0; i < parts.length - 1; i++) {
    if (current === null || current === undefined || typeof current !== "object") return;
    current = (current as Record<string, unknown>)[parts[i]];
  }
  if (current !== null && current !== undefined && typeof current === "object") {
    (current as Record<string, unknown>)[parts[parts.length - 1]] = value;
  }
}

function providerOptions(): Record<string, string> {
  return {
    edge: t("settings.provider.option.edge"),
    readify: t("settings.provider.option.readify"),
    openai: t("settings.provider.option.openai"),
    dashscope: t("settings.provider.option.dashscope"),
    webspeech: t("settings.provider.option.webspeech"),
  };
}

function regionOptions(): Record<string, string> {
  return {
    overseas: t("settings.readifyRegion.overseas"),
    domestic: t("settings.readifyRegion.domestic"),
  };
}

function uiLanguageOptions(): Record<string, string> {
  return { auto: "Auto", zh: "中文", en: "English" };
}

const EDGE_VOICE_OPTIONS: Record<string, string> = Object.fromEntries(
  CURATED_EDGE_VOICES.map((v) => [v.id, `${v.name} [${v.lang}]`])
);

const CLEAN_FLAG_KEYS = [
  "skipFrontmatter",
  "skipCodeBlocks",
  "skipInlineCode",
  "skipMath",
  "skipUrls",
  "skipTables",
  "skipFootnotes",
] as const;

export class ReadifySettingTab extends PluginSettingTab {
  private plugin: ReadifyTtsPlugin;

  constructor(app: App, plugin: ReadifyTtsPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  getControlValue(key: string): unknown {
    return resolveSettingPath(this.plugin.pluginSettings, key);
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    assignSettingPath(this.plugin.pluginSettings, key, value);
    if (key === "playbackRate" && typeof value === "number") {
      await this.plugin.controller.setRate(value);
    }
    if (key === "uiLanguage") {
      setUiLang(resolveUiLang(value as "auto" | "zh" | "en", getLanguage()));
      this.update();
    }
    if (key === "audioCacheEnabled" && typeof value === "boolean") {
      this.plugin.setAudioCacheEnabled(value);
      this.update();
    }
    if (key === "audioCacheMaxMb" && typeof value === "number") {
      this.plugin.setAudioCacheMaxMb(Math.max(1, Math.min(20480, value)));
    }
    if (key === "readifyRegion" && (value === "overseas" || value === "domestic")) {
      const s = this.plugin.pluginSettings;
      s.readifyBaseUrl = READIFY_REGION_ENDPOINTS[value].baseUrl;
      s.readifySpeechTokenUrl = READIFY_REGION_ENDPOINTS[value].tokenUrl;
      s.readifySpeechWsUrl = READIFY_REGION_ENDPOINTS[value].wsUrl;
      this.update();
    }
    await this.plugin.saveSettings();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        type: "group",
        heading: t("settings.group1"),
        items: [
          {
            name: t("settings.uiLanguage.name"),
            desc: t("settings.uiLanguage.desc"),
            control: { type: "dropdown", key: "uiLanguage", options: uiLanguageOptions() },
          },
          {
            name: t("settings.provider.name"),
            desc: t("settings.provider.desc"),
            control: { type: "dropdown", key: "providerId", options: providerOptions() },
          },
          this.actionButton(
            t("settings.testEngine.name"),
            t("settings.testEngine.desc"),
            t("settings.testEngine.name"),
            () => void this.runEngineTest(this.plugin.pluginSettings.providerId)
          ),
          {
            name: t("settings.rate.name"),
            desc: t("settings.rate.desc"),
            control: {
              type: "slider",
              key: "playbackRate",
              min: 0.5,
              max: 3.0,
              step: 0.25,
              displayFormat: (v) => `${v.toFixed(2)}x`,
            },
          },
          {
            name: t("settings.highlightSentence.name"),
            desc: t("settings.highlightSentence.desc"),
            control: { type: "toggle", key: "highlightSentence" },
          },
          {
            name: t("settings.highlightWord.name"),
            desc: t("settings.highlightWord.desc"),
            control: { type: "toggle", key: "highlightWord" },
          },
          {
            name: t("settings.autoScroll.name"),
            desc: t("settings.autoScroll.desc"),
            control: { type: "toggle", key: "autoScroll" },
          },
          {
            name: t("settings.prefetch.name"),
            desc: t("settings.prefetch.desc"),
            control: { type: "slider", key: "prefetchCount", min: 0, max: 5, step: 1 },
          },
          {
            name: t("settings.remember.name"),
            desc: t("settings.remember.desc"),
            control: { type: "toggle", key: "rememberPosition" },
          },
        ],
      },
      {
        type: "group",
        heading: t("settings.group2"),
        items: [
          {
            name: t("settings.edgeVoice.name"),
            desc: t("settings.edgeVoice.desc"),
            control: { type: "dropdown", key: "edgeVoiceId", options: EDGE_VOICE_OPTIONS },
          },
          {
            name: t("settings.edgeProxy.name"),
            desc: t("settings.edgeProxy.desc"),
            control: { type: "text", key: "edgeProxyUrl", placeholder: "http://127.0.0.1:10808" },
          },
        ],
      },
      {
        type: "group",
        heading: t("settings.group3"),
        items: [
          {
            name: t("settings.readifyIntro.name"),
            desc: t("settings.readifyIntro.desc"),
          },
          {
            name: t("settings.readifyStatus.name"),
            desc: this.readifyLoginStatusDesc(),
            aliases: ["login", "登录"],
          },
          {
            name: t("settings.readifyWebLogin.name"),
            desc: t("settings.readifyWebLogin.desc"),
            visible: () => this.plugin.pluginSettings.readifyRegion !== "domestic",
            render: (setting: Setting) => {
              setting.addButton((btn) => {
                if (this.plugin.pluginSettings.readifyRegion !== "domestic") btn.setCta();
                btn.setButtonText(t("settings.readifyWebLogin.name"))
                  .onClick(() => this.openReadifyLogin("default"));
              });
            },
          },
          {
            name: t("settings.readifyWechatLogin.name"),
            desc: t("settings.readifyWechatLogin.desc"),
            visible: () => this.plugin.pluginSettings.readifyRegion === "domestic",
            render: (setting: Setting) => {
              setting.addButton((btn) => {
                if (this.plugin.pluginSettings.readifyRegion === "domestic") btn.setCta();
                btn.setButtonText(t("settings.readifyWechatLogin.name"))
                  .onClick(() => this.openReadifyLogin("wechat"));
              });
            },
          },
          {
            name: t("settings.readifyLogout.name"),
            desc: t("settings.readifyLogout.desc"),
            visible: () => this.plugin.pluginSettings.readifyAccessToken.trim().length > 0,
            render: (setting: Setting) => {
              setting.addButton((btn) =>
                btn.setButtonText(t("settings.readifyLogout.name"))
                  .onClick(() => void this.readifyLogout())
              );
            },
          },
          {
            name: t("settings.readifyRegion.name"),
            desc: t("settings.readifyRegion.desc"),
            control: { type: "dropdown", key: "readifyRegion", options: regionOptions() },
          },
          {
            type: "page",
            name: t("settings.advancedPage.name"),
            desc: t("settings.advancedPage.desc"),
            items: [
              this.passwordSetting(
                t("settings.readifyAccessToken.name"),
                t("settings.readifyAccessToken.desc"),
                t("settings.tokenPlaceholder"),
                "readifyAccessToken"
              ),
              this.passwordSetting(
                t("settings.readifyRefreshToken.name"),
                t("settings.readifyRefreshToken.desc"),
                t("settings.tokenPlaceholder"),
                "readifyRefreshToken"
              ),
              this.passwordSetting(
                t("settings.speechAppId.name"),
                t("settings.speechAppId.desc"),
                "Speech AppId",
                "readifySpeechAppId"
              ),
              this.passwordSetting(
                t("settings.speechAppKey.name"),
                t("settings.speechAppKey.desc"),
                "Speech AppKey",
                "readifySpeechAppKey"
              ),
            ],
          },
        ],
      },
      {
        type: "group",
        heading: t("settings.groupOpenai"),
        items: [
          {
            name: t("settings.openaiBaseUrl.name"),
            desc: t("settings.openaiBaseUrl.desc"),
            control: {
              type: "text",
              key: "openaiTtsBaseUrl",
              placeholder: "https://api.openai.com/v1",
              defaultValue: "https://api.openai.com/v1",
            },
          },
          this.passwordSetting(
            t("settings.openaiKey.name"),
            t("settings.openaiKey.desc"),
            "sk-...",
            "openaiTtsApiKey"
          ),
          {
            name: t("settings.openaiModel.name"),
            desc: t("settings.openaiModel.desc"),
            control: {
              type: "dropdown",
              key: "openaiTtsModel",
              options: {
                "gpt-4o-mini-tts": "gpt-4o-mini-tts (推荐)",
                "tts-1": "tts-1 (低延迟)",
                "tts-1-hd": "tts-1-hd (高质量)",
              },
            },
          },
          {
            name: t("settings.openaiVoice.name"),
            control: {
              type: "dropdown",
              key: "openaiTtsVoice",
              options: OPENAI_VOICE_OPTIONS,
            },
          },
        ],
      },
      {
        type: "group",
        heading: t("settings.group4"),
        items: [
          {
            name: t("settings.dashscopeBaseUrl.name"),
            desc: t("settings.dashscopeBaseUrl.desc"),
            control: {
              type: "text",
              key: "dashscopeTtsBaseUrl",
              placeholder: "https://dashscope.aliyuncs.com/api/v1",
              defaultValue: "https://dashscope.aliyuncs.com/api/v1",
            },
          },
          this.passwordSetting(
            t("settings.dashscopeKey.name"),
            t("settings.dashscopeKey.desc"),
            "sk-...",
            "dashscopeApiKey"
          ),
          {
            name: t("settings.dashscopeModel.name"),
            desc: t("settings.dashscopeModel.desc"),
            render: (setting: Setting) => {
              setting.addDropdown((dd) => {
                const models = DashScopeTtsProvider.WORKING_MODELS;
                for (const [id, name] of models) dd.addOption(id, name);
                const current = this.plugin.pluginSettings.dashscopeTtsModel || "qwen3-tts-flash";
                dd.setValue(models.some(([id]) => id === current) ? current : "qwen3-tts-flash");
                dd.onChange(async (v) => {
                  await this.plugin.pluginSettingsAssign("dashscopeTtsModel", v);
                });
              });
            },
          },
          {
            name: t("settings.dashscopeVoice.name"),
            desc: "音色 ID，如 Cherry、Ethan、longanhuan_v3.1",
            render: (setting: Setting) => {
              setting.addText((txt) => {
                txt.setPlaceholder("Cherry")
                  .setValue(this.plugin.pluginSettings.dashscopeTtsVoice || "Cherry")
                  .onChange(async (v) => {
                    await this.plugin.pluginSettingsAssign("dashscopeTtsVoice", v.trim());
                  });
              });
              setting.addButton((btn) =>
                btn.setButtonText("音色列表").onClick(() => {
                  window.open(
                    "https://help.aliyun.com/zh/model-studio/tts-voice-list/",
                    "_blank"
                  );
                })
              );
            },
          },
        ],
      },
      {
        type: "group",
        heading: t("settings.group5"),
        items: CLEAN_FLAG_KEYS.map((key) => ({
          name: t(`settings.clean.${key}` as const),
          desc: t(`settings.clean.${key}.desc` as const),
          control: { type: "toggle", key: `cleanOptions.${key}` },
        })),
      },
      {
        type: "group",
        heading: t("settings.group6"),
        items: [
          {
            name: t("settings.exportFolder.name"),
            desc: t("settings.exportFolder.desc"),
            control: {
              type: "text",
              key: "exportFolder",
              placeholder: "Readify Audio",
              defaultValue: "Readify Audio",
            },
          },
          {
            name: t("settings.embedAudio.name"),
            desc: t("settings.embedAudio.desc"),
            control: { type: "toggle", key: "embedExportedAudioInNote" },
          },
        ],
      },
      {
        type: "group",
        heading: t("settings.group7"),
        items: [
          {
            name: t("settings.cacheStats.name"),
            desc: t("settings.cacheStats.loading"),
            render: (setting: Setting) => this.renderCacheStats(setting),
          },
          {
            name: t("settings.cacheEnabled.name"),
            desc: t("settings.cacheEnabled.desc"),
            control: { type: "toggle", key: "audioCacheEnabled" },
          },
          {
            name: t("settings.cacheMaxMb.name"),
            desc: t("settings.cacheMaxMb.desc"),
            control: { type: "number", key: "audioCacheMaxMb", min: 1, max: 20480 },
          },
          this.actionButton(
            t("settings.cacheClear.name"),
            t("settings.cacheClear.desc"),
            t("settings.cacheClear.name"),
            () => void this.clearAudioCache()
          ),
        ],
      },
    ];
  }


  private actionButton(
    name: string,
    desc: string,
    buttonText: string,
    onClick: () => void,
    cta = false
  ): SettingDefinition {
    return {
      name,
      desc,
      render: (setting: Setting) => {
        setting.addButton((btn) => {
          if (cta) btn.setCta();
          btn.setButtonText(buttonText).onClick(() => onClick());
        });
      },
    };
  }

  private readifyLoginStatusDesc(): string {
    const s = this.plugin.pluginSettings;
    if (s.readifyAccessToken.trim()) {
      return t("settings.readifyStatus.loggedIn", {
        name: s.readifyUserName || t("provider.defaultUser"),
        id: s.readifyUserId ? ` (ID: ${s.readifyUserId})` : "",
      });
    }
    return t("settings.readifyStatus.loggedOut");
  }

  private openReadifyLogin(mode: "default" | "wechat"): void {
    const s = this.plugin.pluginSettings;
    const baseUrl =
      s.readifyBaseUrl.trim() || READIFY_REGION_ENDPOINTS[s.readifyRegion].baseUrl;
    new ReadifyLoginModal(
      this.app,
      baseUrl,
      async (auth) => {
        s.readifyUserId = auth.userId;
        s.readifyUserName = auth.userName;
        s.readifyAccessToken = auth.accessToken;
        if (auth.refreshToken) s.readifyRefreshToken = auth.refreshToken;
        await this.plugin.saveSettings();
        this.update();
      },
      mode
    )
      .open()
      .catch(() => {
        // login window failures are surfaced by the modal itself
      });
  }

  private async readifyLogout(): Promise<void> {
    const s = this.plugin.pluginSettings;
    s.readifyUserId = "";
    s.readifyUserName = "";
    s.readifyAccessToken = "";
    s.readifyRefreshToken = "";
    await this.plugin.saveSettings();
    new Notice(t("notice.readifyLogout"));
    this.update();
  }

  private async runEngineTest(providerId: TtsProviderId): Promise<void> {
    const s = this.plugin.pluginSettings;
    if (providerId === s.providerId) {
      // Testing the active engine: speak a test sentence through the floating player
      // so the user actually hears the output.
      await this.plugin.controller.speakAdHocText(
        t("settings.testEngine.name"),
        t("provider.edgeTestText")
      );
      return;
    }
    try {
      const res = await this.plugin.registry.get(providerId).testConnection();
      new Notice(res.message, 6000);
    } catch (err) {
      new Notice(
        t("notice.testFail", { message: err instanceof Error ? err.message : String(err) }),
        6000
      );
    }
  }

  private passwordSetting(
    name: string,
    desc: string,
    placeholder: string,
    key: string
  ): SettingDefinition {
    const current = resolveSettingPath(this.plugin.pluginSettings, key) as string | undefined;
    return {
      name,
      desc,
      render: (setting: Setting, _group: SettingGroup) => {
        setting.addText((text) => {
          text.inputEl.type = "password";
          text.setPlaceholder(placeholder)
            .setValue(current ?? "")
            .onChange((v) => void this.plugin.pluginSettingsAssign(key, v.trim()));
        });
      },
    };
  }

  private renderCacheStats(setting: Setting): void {
    setting.setDesc(t("settings.cacheStats.loading"));
    void this.plugin
      .getAudioCacheStats()
      .then((stats) => {
        setting.setDesc(
          t("settings.cacheStats.desc", {
            entries: stats.entries,
            used: formatCacheBytes(stats.totalBytes),
            max: formatCacheBytes(stats.maxBytes),
          })
        );
      })
      .catch(() => {
        setting.setDesc(t("settings.cacheStats.disabled"));
      });
  }

  private async clearAudioCache(): Promise<void> {
    try {
      const before = await this.plugin.getAudioCacheStats();
      await this.plugin.clearAudioCache();
      new Notice(
        t("notice.cacheCleared", {
          size: formatCacheBytes(before.totalBytes),
          entries: before.entries,
        }),
        5000
      );
    } finally {
      this.update();
    }
  }
}
