import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import { ReadifyPluginSettings, TtsProviderId } from "../types";
import { CURATED_EDGE_VOICES } from "../tts/EdgeTtsProvider";
import { OPENAI_TTS_VOICES } from "../tts/OpenAiTtsProvider";
import { DASHSCOPE_TTS_VOICES } from "../tts/DashScopeTtsProvider";
import { READIFY_REGION_ENDPOINTS } from "../tts/ReadifyProvider";
import { formatCacheBytes } from "../player/AudioDiskCache";
import { ReadifyLoginModal } from "./ReadifyLoginModal";
import type ReadifyTtsPlugin from "../main";

export class ReadifySettingTab extends PluginSettingTab {
  private plugin: ReadifyTtsPlugin;

  constructor(app: App, plugin: ReadifyTtsPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s: ReadifyPluginSettings = this.plugin.pluginSettings;

    new Setting(containerEl).setName("TTS Reader 设置").setHeading();

    // === 1. Active Engine & Playback ===
    new Setting(containerEl).setName("1. 朗读引擎与播放控制").setHeading();

    new Setting(containerEl)
      .setName("默认 TTS 引擎")
      .setDesc("推荐默认使用免费的 Edge Neural TTS（支持精准词级高亮）；Readify AI 官方语音网关免登录即用 300+ 官方音色；也支持 OpenAI/百炼 BYOK。")
      .addDropdown((dd) => {
        dd.addOption("edge", "Edge Neural TTS（免费·词级时间戳）");
        dd.addOption("readify", "Readify AI（官方语音网关·免登录）");
        dd.addOption("openai", "OpenAI 兼容 TTS（BYOK）");
        dd.addOption("dashscope", "Qwen / 阿里云百炼 TTS");
        dd.addOption("webspeech", "系统离线语音（Web Speech）");
        dd.setValue(s.providerId);
        dd.onChange(async (val) => {
          s.providerId = val as TtsProviderId;
          await this.plugin.saveSettings();
          this.display();
        });
      })
      .addButton((btn) =>
        btn.setButtonText("测试当前引擎").onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("测试中...");
          try {
            const res = await this.plugin.registry.get(s.providerId).testConnection();
            new Notice(res.message, 6000);
          } finally {
            btn.setDisabled(false);
            btn.setButtonText("测试当前引擎");
          }
        })
      );

    new Setting(containerEl)
      .setName("默认播放倍速")
      .setDesc("范围 0.5x – 3.0x，播放过程中可实时无损变调调节")
      .addSlider((slider) =>
        slider
          .setLimits(0.5, 3.0, 0.25)
          .setValue(s.playbackRate)
          .onChange(async (val) => {
            await this.plugin.controller.setRate(val);
          })
      );

    new Setting(containerEl)
      .setName("实时跟随高亮与自动滚动")
      .setDesc("开启句级 + 词级双层高亮，并自动平滑滚动到当前朗读句")
      .addToggle((t) =>
        t
          .setTooltip("句级高亮")
          .setValue(s.highlightSentence)
          .onChange(async (v) => {
            s.highlightSentence = v;
            await this.plugin.saveSettings();
          })
      )
      .addToggle((t) =>
        t
          .setTooltip("词级高亮")
          .setValue(s.highlightWord)
          .onChange(async (v) => {
            s.highlightWord = v;
            await this.plugin.saveSettings();
          })
      )
      .addToggle((t) =>
        t
          .setTooltip("自动滚动")
          .setValue(s.autoScroll)
          .onChange(async (v) => {
            s.autoScroll = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("预加载句数（双缓冲）")
      .setDesc("提前合成后续 N 句音频，消除句间卡顿（推荐 2）")
      .addSlider((slider) =>
        slider
          .setLimits(0, 5, 1)
          .setValue(s.prefetchCount)
          .onChange(async (v) => {
            s.prefetchCount = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("断点续听")
      .setDesc("记住每篇笔记与 PDF 的上次朗读位置")
      .addToggle((t) =>
        t.setValue(s.rememberPosition).onChange(async (v) => {
          s.rememberPosition = v;
          await this.plugin.saveSettings();
        })
      );

    // === 2. Edge Neural TTS ===
    new Setting(containerEl).setName("2. Edge Neural TTS（默认免费）").setHeading();
    new Setting(containerEl)
      .setName("Edge 默认音色")
      .setDesc("内置精选自然中英文音色；播放器内也可随时浏览全部在线音色")
      .addDropdown((dd) => {
        for (const v of CURATED_EDGE_VOICES) {
          dd.addOption(v.id, `${v.name} [${v.lang}]`);
        }
        dd.setValue(s.edgeVoiceId);
        dd.onChange(async (val) => {
          s.edgeVoiceId = val;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Edge HTTP 代理（可选）")
      .setDesc("Obsidian GUI 默认不继承终端代理变量；若遇到证书/307 报错，填入本地 HTTP 代理（如 http://127.0.0.1:10808）；留空时自动检测环境变量与系统代理")
      .addText((t) =>
        t
          .setPlaceholder("http://127.0.0.1:10808")
          .setValue(s.edgeProxyUrl)
          .onChange(async (val) => {
            s.edgeProxyUrl = val.trim();
            await this.plugin.saveSettings();
          })
      );

    // === 3. Readify AI (official speech gateway) ===
    new Setting(containerEl).setName("3. Readify AI（官方语音网关）").setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "直连 Readify 官方流式语音网关：HMAC-SHA1 签名换取短期 speech-auth-v2 令牌 + 国内/海外双线路 WebSocket 流式合成，无需登录即可朗读全部 300+ 官方音色（含词级高亮）。登录账号仅用于同步你的个人克隆音色。",
    });

    const isLoggedIn = Boolean(s.readifyAccessToken.trim());
    const openLogin = (mode: "default" | "wechat") => {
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
          this.display();
        },
        mode
      ).open();
    };

    const loginSetting = new Setting(containerEl)
      .setName("Readify 账号状态")
      .setDesc(
        isLoggedIn
          ? `已登录：${s.readifyUserName || "Readify 用户"}${s.readifyUserId ? ` (ID: ${s.readifyUserId})` : ""}`
          : "未登录 — 国内账号推荐直接点击「微信扫码登录」，单窗口完成授权自动回传，不会弹出外部 Chrome"
      );

    if (s.readifyRegion === "domestic") {
      loginSetting.addButton((btn) =>
        btn
          .setCta()
          .setButtonText(isLoggedIn ? "微信重新登录" : "微信扫码登录")
          .onClick(() => openLogin("wechat"))
      );
    }

    loginSetting.addButton((btn) => {
      if (s.readifyRegion !== "domestic") btn.setCta();
      btn
        .setButtonText(isLoggedIn ? "网页重新登录" : "网页登录 Readify")
        .onClick(() => openLogin("default"));
    });

    if (isLoggedIn) {
      loginSetting.addButton((btn) =>
        btn.setButtonText("退出登录").onClick(async () => {
          s.readifyUserId = "";
          s.readifyUserName = "";
          s.readifyAccessToken = "";
          s.readifyRefreshToken = "";
          await this.plugin.saveSettings();
          new Notice("已退出 Readify 账号");
          this.display();
        })
      );
    }

    new Setting(containerEl)
      .setName("Readify 服务区域")
      .addDropdown((dd) => {
        dd.addOption("overseas", "海外 (app.readifyai.com)");
        dd.addOption("domestic", "国内 (readifyapp.voiceclub.cn)");
        dd.setValue(s.readifyRegion);
        dd.onChange(async (val) => {
          const region = val as "overseas" | "domestic";
          s.readifyRegion = region;
          s.readifyBaseUrl = READIFY_REGION_ENDPOINTS[region].baseUrl;
          s.readifySpeechTokenUrl = READIFY_REGION_ENDPOINTS[region].tokenUrl;
          s.readifySpeechWsUrl = READIFY_REGION_ENDPOINTS[region].wsUrl;
          await this.plugin.saveSettings();
          this.display();
        });
      });

    const advDetails = containerEl.createEl("details", { cls: "readify-tts-adv-details" });
    advDetails.createEl("summary", { text: "高级：手动 Token / 语音网关凭证（通常无需手动填写）" });

    new Setting(advDetails)
      .setName("Readify Access Token (x-token)")
      .setDesc("一键登录后会自动回填；也可手动覆盖")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("一键登录后自动填充")
          .setValue(s.readifyAccessToken)
          .onChange(async (v) => {
            s.readifyAccessToken = v.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(advDetails)
      .setName("Readify Refresh Token (x-refresh-token)")
      .setDesc("Token 过期（code 200000）时自动调用 /api/users/tokens 刷新")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("一键登录后自动填充")
          .setValue(s.readifyRefreshToken)
          .onChange(async (v) => {
            s.readifyRefreshToken = v.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(advDetails)
      .setName("Speech 网关凭证（AppId / AppKey，可选）")
      .setDesc("留空使用内置公共客户端凭证（开箱即用）；仅当你持有 Readify 官方授权的专属网关凭证时才需要填写")
      .addText((t) =>
        t
          .setPlaceholder("Speech AppId")
          .setValue(s.readifySpeechAppId)
          .onChange(async (v) => {
            s.readifySpeechAppId = v.trim();
            await this.plugin.saveSettings();
          })
      )
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("Speech AppKey")
          .setValue(s.readifySpeechAppKey)
          .onChange(async (v) => {
            s.readifySpeechAppKey = v.trim();
            await this.plugin.saveSettings();
          });
      });

    // === 4. OpenAI-Compatible TTS ===
    new Setting(containerEl).setName("4. OpenAI 兼容 TTS").setHeading();

    new Setting(containerEl)
      .setName("OpenAI Base URL")
      .setDesc("默认 https://api.openai.com/v1，支持填写任意 OpenAI /audio/speech 兼容代理地址")
      .addText((t) =>
        t
          .setPlaceholder("https://api.openai.com/v1")
          .setValue(s.openaiTtsBaseUrl)
          .onChange(async (v) => {
            s.openaiTtsBaseUrl = v.trim() || "https://api.openai.com/v1";
            await this.plugin.saveSettings();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("恢复默认").onClick(async () => {
          s.openaiTtsBaseUrl = "https://api.openai.com/v1";
          await this.plugin.saveSettings();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName("OpenAI API Key")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("sk-...")
          .setValue(s.openaiTtsApiKey)
          .onChange(async (v) => {
            s.openaiTtsApiKey = v.trim();
            await this.plugin.saveSettings();
          });
      })
      .addButton((btn) =>
        btn.setButtonText("测试 OpenAI TTS").onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("测试中...");
          try {
            const res = await this.plugin.registry.get("openai").testConnection();
            new Notice(res.message, 6000);
          } finally {
            btn.setDisabled(false);
            btn.setButtonText("测试 OpenAI TTS");
          }
        })
      );

    new Setting(containerEl)
      .setName("OpenAI 模型与音色")
      .setDesc("常用模型：gpt-4o-mini-tts、tts-1、tts-1-hd")
      .addText((t) =>
        t
          .setPlaceholder("gpt-4o-mini-tts")
          .setValue(s.openaiTtsModel)
          .onChange(async (v) => {
            s.openaiTtsModel = v.trim() || "gpt-4o-mini-tts";
            await this.plugin.saveSettings();
          })
      )
      .addDropdown((dd) => {
        for (const v of OPENAI_TTS_VOICES) dd.addOption(v.id, v.name);
        dd.setValue(s.openaiTtsVoice);
        dd.onChange(async (v) => {
          s.openaiTtsVoice = v;
          await this.plugin.saveSettings();
        });
      });

    // === 5. Qwen / DashScope TTS ===
    new Setting(containerEl).setName("5. Qwen / 阿里云百炼 TTS").setHeading();

    new Setting(containerEl)
      .setName("Qwen Base URL")
      .setDesc("默认 https://dashscope.aliyuncs.com/api/v1（国际站可改为 https://dashscope-intl.aliyuncs.com/api/v1 或自建网关）")
      .addText((t) =>
        t
          .setPlaceholder("https://dashscope.aliyuncs.com/api/v1")
          .setValue(s.dashscopeTtsBaseUrl)
          .onChange(async (v) => {
            s.dashscopeTtsBaseUrl = v.trim() || "https://dashscope.aliyuncs.com/api/v1";
            await this.plugin.saveSettings();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("恢复默认").onClick(async () => {
          s.dashscopeTtsBaseUrl = "https://dashscope.aliyuncs.com/api/v1";
          await this.plugin.saveSettings();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName("Qwen (DashScope) API Key")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("sk-...")
          .setValue(s.dashscopeApiKey)
          .onChange(async (v) => {
            s.dashscopeApiKey = v.trim();
            await this.plugin.saveSettings();
          });
      })
      .addButton((btn) =>
        btn.setButtonText("测试 Qwen TTS").onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("测试中...");
          try {
            const res = await this.plugin.registry.get("dashscope").testConnection();
            new Notice(res.message, 6000);
          } finally {
            btn.setDisabled(false);
            btn.setButtonText("测试 Qwen TTS");
          }
        })
      );

    new Setting(containerEl)
      .setName("Qwen 模型与音色")
      .setDesc("常用模型：qwen3-tts-flash、qwen-tts")
      .addText((t) =>
        t
          .setPlaceholder("qwen3-tts-flash")
          .setValue(s.dashscopeTtsModel)
          .onChange(async (v) => {
            s.dashscopeTtsModel = v.trim() || "qwen3-tts-flash";
            await this.plugin.saveSettings();
          })
      )
      .addDropdown((dd) => {
        for (const v of DASHSCOPE_TTS_VOICES) dd.addOption(v.id, v.name);
        dd.setValue(s.dashscopeTtsVoice);
        dd.onChange(async (v) => {
          s.dashscopeTtsVoice = v;
          await this.plugin.saveSettings();
        });
      });

    // === 6. Markdown Cleaning ===
    new Setting(containerEl).setName("6. Markdown 朗读清洗规则").setHeading();

    const cleanFlags: Array<[keyof ReadifyPluginSettings["cleanOptions"], string, string]> = [
      ["skipFrontmatter", "跳过 YAML Frontmatter", "自动忽略笔记顶部的 --- 属性区"],
      ["skipCodeBlocks", "跳过围栏代码块", "朗读时自动跳过 ``` 代码块"],
      ["skipInlineCode", "跳过行内代码", "跳过反引号包裹的短代码片段"],
      ["skipMath", "跳过 LaTeX 数学公式", "跳过 $...$ 和 $$...$$ 公式块"],
      ["skipUrls", "跳过裸 URL 链接", "不朗读冗长的 http(s):// 网址"],
      ["skipTables", "跳过 Markdown 表格", "开启后整表跳过；关闭时自然按格朗读"],
      ["skipFootnotes", "跳过脚注标记", "跳过 [^1] 引用编号"],
    ];

    for (const [key, name, desc] of cleanFlags) {
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addToggle((t) =>
          t.setValue(s.cleanOptions[key]).onChange(async (v) => {
            s.cleanOptions[key] = v;
            await this.plugin.saveSettings();
          })
        );
    }

    // === 7. Audio Export ===
    new Setting(containerEl).setName("7. 朗读音频导出").setHeading();

    new Setting(containerEl)
      .setName("音频导出目录")
      .setDesc("导出到 Vault 内的相对文件夹路径（目录不存在时自动创建）")
      .addText((t) =>
        t
          .setPlaceholder("Readify Audio")
          .setValue(s.exportFolder)
          .onChange(async (v) => {
            s.exportFolder = v.trim() || "Readify Audio";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("导出后在笔记顶部嵌入音频")
      .setDesc("开启后，导出完整 Markdown 笔记时自动在正文开头插入 ![[音频文件]] 链接")
      .addToggle((t) =>
        t.setValue(s.embedExportedAudioInNote).onChange(async (v) => {
          s.embedExportedAudioInNote = v;
          await this.plugin.saveSettings();
        })
      );

    // === 8. Audio disk cache ===
    new Setting(containerEl).setName("8. 音频磁盘缓存").setHeading();

    const cacheStatsEl = containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "正在读取缓存占用...",
    });
    void this.plugin
      .getAudioCacheStats()
      .then((stats) => {
        cacheStatsEl.textContent = `已缓存 ${stats.entries} 个片段，共 ${formatCacheBytes(
          stats.totalBytes
        )} / ${formatCacheBytes(stats.maxBytes)}（按最近使用自动淘汰）`;
      })
      .catch(() => {
        cacheStatsEl.textContent = "缓存尚未启用";
      });

    new Setting(containerEl)
      .setName("启用音频缓存")
      .setDesc("朗读时自动缓存已合成音频；导出时直接复用已生成片段，不再重复合成")
      .addToggle((t) =>
        t.setValue(s.audioCacheEnabled).onChange(async (v) => {
          s.audioCacheEnabled = v;
          this.plugin.setAudioCacheEnabled(v);
          await this.plugin.saveSettings();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName("缓存空间上限（MB）")
      .setDesc("默认 200 MB；超出后按「最近最少使用」自动清理旧片段")
      .addText((t) => {
        t.inputEl.type = "number";
        t.setPlaceholder("200")
          .setValue(String(s.audioCacheMaxMb))
          .onChange(async (v) => {
            const mb = Math.max(1, Math.min(20480, parseInt(v, 10) || 200));
            s.audioCacheMaxMb = mb;
            this.plugin.setAudioCacheMaxMb(mb);
            await this.plugin.saveSettings();
          });
      })
      .addButton((btn) =>
        btn.setButtonText("清空缓存").onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("清理中...");
          try {
            const before = await this.plugin.getAudioCacheStats();
            await this.plugin.clearAudioCache();
            new Notice(
              `已清空音频缓存（释放 ${formatCacheBytes(before.totalBytes)}，${before.entries} 个片段）`,
              5000
            );
          } finally {
            btn.setDisabled(false);
            btn.setButtonText("清空缓存");
            this.display();
          }
        })
      );
  }
}
