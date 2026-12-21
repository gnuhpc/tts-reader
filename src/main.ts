import { FileView, MarkdownView, Notice, Plugin, WorkspaceLeaf, normalizePath } from "obsidian";
import path from "path";
import { ReadifyPluginSettings } from "./types";
import { DEFAULT_SETTINGS } from "./settings";
import { ProviderRegistry } from "./tts/ProviderRegistry";
import { PlaybackController } from "./player/PlaybackController";
import { exportSegmentsToAudio, sanitizeAudioFileName, SegmentAudioCache } from "./player/AudioExporter";
import { AudioDiskCache, formatCacheBytes, makeAudioCacheKey } from "./player/AudioDiskCache";
import { DocumentAdapter } from "./adapters/DocumentAdapter";
import { EditorAdapter, readifyHighlightField } from "./adapters/EditorAdapter";
import { ReadingViewAdapter } from "./adapters/ReadingViewAdapter";
import { PdfViewAdapter } from "./adapters/PdfViewAdapter";
import { FloatingPlayer } from "./ui/FloatingPlayer";
import { ReadifySettingTab } from "./ui/SettingsTab";
import { ReadifyLoginModal } from "./ui/ReadifyLoginModal";
import { READIFY_DEFAULT_VOICE_ID, READIFY_REGION_ENDPOINTS, normalizeReadifyVoiceId } from "./tts/ReadifyProvider";

export default class ReadifyTtsPlugin extends Plugin {
  pluginSettings: ReadifyPluginSettings = { ...DEFAULT_SETTINGS };
  registry!: ProviderRegistry;
  controller!: PlaybackController;
  private audioDiskCache!: AudioDiskCache;
  private floatingPlayer!: FloatingPlayer;
  private lastReadableLeaf: WorkspaceLeaf | null = null;
  private activeExportAbort: AbortController | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    // Register CodeMirror 6 highlight StateField for Markdown Live Preview & Source modes
    this.registerEditorExtension(readifyHighlightField);

    this.registry = new ProviderRegistry(
      () => this.pluginSettings,
      async (accessToken, refreshToken) => {
        this.pluginSettings.readifyAccessToken = accessToken;
        if (refreshToken !== undefined) {
          this.pluginSettings.readifyRefreshToken = refreshToken;
        }
        await this.saveSettings();
      }
    );

    const vaultBasePath =
      (this.app.vault.adapter as unknown as { getBasePath?: () => string }).getBasePath?.() ??
      "";
    this.audioDiskCache = new AudioDiskCache({
      cacheDir: path.join(
        vaultBasePath,
        this.manifest.dir ?? path.join(".obsidian", "plugins", this.manifest.id),
        "cache"
      ),
      maxBytes: Math.max(1, this.pluginSettings.audioCacheMaxMb) * 1024 * 1024,
      enabled: this.pluginSettings.audioCacheEnabled && vaultBasePath !== "",
    });

    this.controller = new PlaybackController(
      this.registry,
      () => this.pluginSettings,
      () => this.saveSettings(),
      this.audioDiskCache
    );
    this.controller.onPositionResumed = ({ segmentIndex, totalSegments }) => {
      new Notice(`已从上次位置继续：第 ${segmentIndex + 1} / ${totalSegments} 句`, 3500);
    };

    this.floatingPlayer = new FloatingPlayer(
      this.controller,
      this.registry,
      () => this.pluginSettings,
      () => this.saveSettings(),
      {
        onExportAudio: () => void this.exportActiveDocumentAudio({ selectionOnly: false }),
        onCancelExport: () => this.cancelActiveExport(),
        onStartActiveDocument: () => void this.startReadingActiveDocument({ resumeSaved: true }),
        onOpenReadifyLogin: () => this.openReadifyLoginModal(),
      }
    );

    // Track last readable leaf (Markdown or PDF)
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf && this.isReadableLeaf(leaf)) {
          this.lastReadableLeaf = leaf;
        }
      })
    );

    // Ribbon icon
    this.addRibbonIcon("headphones", "TTS Reader：朗读当前文档 / 悬浮播放器", () => {
      const snap = this.controller.getSnapshot();
      if (snap.status === "playing" || snap.status === "paused") {
        this.floatingPlayer.toggle();
      } else {
        void this.startReadingActiveDocument({ resumeSaved: true });
      }
    });

    // Commands
    this.addCommand({
      id: "read-active-document",
      name: "朗读当前文档（Markdown / PDF）",
      callback: () => void this.startReadingActiveDocument({ resumeSaved: true }),
    });

    this.addCommand({
      id: "read-from-cursor",
      name: "从当前光标 / 当前页开始朗读",
      callback: () => void this.startReadingActiveDocument({ fromCursor: true }),
    });

    this.addCommand({
      id: "read-selection",
      name: "朗读选中内容",
      callback: () => void this.startReadingActiveDocument({ selectionOnly: true }),
    });

    this.addCommand({
      id: "export-document-audio",
      name: "导出当前文档为音频文件（MP3 / WAV）",
      callback: () => void this.exportActiveDocumentAudio({ selectionOnly: false }),
    });

    this.addCommand({
      id: "export-selection-audio",
      name: "导出选中内容为音频文件（MP3 / WAV）",
      callback: () => void this.exportActiveDocumentAudio({ selectionOnly: true }),
    });

    this.addCommand({
      id: "cancel-audio-export",
      name: "取消正在进行的音频导出",
      callback: () => this.cancelActiveExport(),
    });

    this.addCommand({
      id: "toggle-play-pause",
      name: "播放 / 暂停",
      callback: () => {
        const snap = this.controller.getSnapshot();
        if (snap.totalSegments === 0) {
          void this.startReadingActiveDocument({ resumeSaved: true });
        } else {
          void this.controller.togglePlayPause();
        }
      },
    });

    this.addCommand({
      id: "stop-reading",
      name: "停止朗读",
      callback: () => this.controller.stop(true),
    });

    this.addCommand({
      id: "next-sentence",
      name: "下一句",
      callback: () => void this.controller.next(),
    });

    this.addCommand({
      id: "prev-sentence",
      name: "上一句",
      callback: () => void this.controller.prev(),
    });

    this.addCommand({
      id: "seek-backward-10s",
      name: "快退 10 秒 (-10s)",
      callback: () => void this.controller.seekBy(-10),
    });

    this.addCommand({
      id: "seek-forward-10s",
      name: "快进 10 秒 (+10s)",
      callback: () => void this.controller.seekBy(10),
    });

    this.addCommand({
      id: "speed-up",
      name: "加快语速 (+0.25x)",
      callback: () => {
        const next = Math.min(3.0, this.pluginSettings.playbackRate + 0.25);
        void this.controller.setRate(next);
        new Notice(`语速：${next.toFixed(2)}x`);
      },
    });

    this.addCommand({
      id: "speed-down",
      name: "减慢语速 (-0.25x)",
      callback: () => {
        const next = Math.max(0.5, this.pluginSettings.playbackRate - 0.25);
        void this.controller.setRate(next);
        new Notice(`语速：${next.toFixed(2)}x`);
      },
    });

    this.addCommand({
      id: "toggle-floating-player",
      name: "显示 / 隐藏悬浮播放器",
      callback: () => this.floatingPlayer.toggle(),
    });

    this.addCommand({
      id: "readify-login",
      name: "网页一键登录 Readify 账号",
      callback: () => this.openReadifyLoginModal(),
    });

    // Editor Context Menu
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor) => {
        const hasSel = Boolean(editor.getSelection().trim());
        if (hasSel) {
          menu.addItem((item) =>
            item
              .setTitle("朗读选中内容")
              .setIcon("headphones")
              .onClick(() => void this.startReadingActiveDocument({ selectionOnly: true }))
          );
          menu.addItem((item) =>
            item
              .setTitle("导出选中内容为音频")
              .setIcon("download")
              .onClick(() => void this.exportActiveDocumentAudio({ selectionOnly: true }))
          );
        }
        menu.addItem((item) =>
          item
            .setTitle("从光标处开始朗读")
            .setIcon("play")
            .onClick(() => void this.startReadingActiveDocument({ fromCursor: true }))
        );
        menu.addItem((item) =>
          item
            .setTitle("导出当前文档为音频")
            .setIcon("file-audio")
            .onClick(() => void this.exportActiveDocumentAudio({ selectionOnly: false }))
        );
      })
    );

    this.addSettingTab(new ReadifySettingTab(this.app, this));
    this.applyHighlightCssVars();
  }

  onunload(): void {
    this.activeExportAbort?.abort();
    this.controller?.dispose();
    this.floatingPlayer?.dispose();
    this.audioDiskCache?.dispose();
  }

  setAudioCacheEnabled(enabled: boolean): void {
    this.audioDiskCache?.setEnabled(enabled);
  }

  setAudioCacheMaxMb(maxMb: number): void {
    this.audioDiskCache?.setMaxBytes(Math.max(1, maxMb) * 1024 * 1024);
  }

  async getAudioCacheStats(): Promise<{ entries: number; totalBytes: number; maxBytes: number }> {
    if (!this.audioDiskCache) return { entries: 0, totalBytes: 0, maxBytes: 0 };
    return this.audioDiskCache.getStats();
  }

  async clearAudioCache(): Promise<void> {
    await this.audioDiskCache?.clear();
  }

  private isReadableLeaf(leaf: WorkspaceLeaf): boolean {
    const viewType = leaf.view.getViewType();
    return viewType === "markdown" || viewType === "pdf";
  }

  private getTargetLeaf(): WorkspaceLeaf | null {
    const active = this.app.workspace.activeLeaf;
    if (active && this.isReadableLeaf(active)) {
      this.lastReadableLeaf = active;
      return active;
    }
    if (this.lastReadableLeaf && this.isReadableLeaf(this.lastReadableLeaf)) {
      return this.lastReadableLeaf;
    }
    const mdLeaf = this.app.workspace.getLeavesOfType("markdown")[0];
    if (mdLeaf) return mdLeaf;
    const pdfLeaf = this.app.workspace.getLeavesOfType("pdf")[0];
    return pdfLeaf ?? null;
  }

  private createAdapterForLeaf(leaf: WorkspaceLeaf): DocumentAdapter | null {
    const view = leaf.view;
    if (view instanceof MarkdownView) {
      if (view.getMode() === "preview") {
        return new ReadingViewAdapter(
          view,
          this.pluginSettings.cleanOptions,
          this.pluginSettings.maxSegmentChars
        );
      }
      return new EditorAdapter(
        view,
        this.pluginSettings.cleanOptions,
        this.pluginSettings.maxSegmentChars
      );
    }
    if (view.getViewType() === "pdf" && view instanceof FileView) {
      return new PdfViewAdapter(view, this.pluginSettings.maxSegmentChars);
    }
    return null;
  }

  async startReadingActiveDocument(options?: {
    fromCursor?: boolean;
    selectionOnly?: boolean;
    resumeSaved?: boolean;
  }): Promise<void> {
    const leaf = this.getTargetLeaf();
    if (!leaf) {
      new Notice("请先打开一篇 Markdown 笔记或 PDF 文档");
      return;
    }
    const adapter = this.createAdapterForLeaf(leaf);
    if (!adapter) {
      new Notice("当前视图暂不支持朗读");
      return;
    }
    if (this.pluginSettings.showFloatingPlayerOnStart) {
      this.floatingPlayer.show();
    }
    const ok = await this.controller.startDocument(adapter, options);
    if (!ok) {
      new Notice("当前文档或选区未提取到可朗读文本");
    }
  }

  async exportActiveDocumentAudio(options?: { selectionOnly?: boolean }): Promise<void> {
    if (this.activeExportAbort) {
      new Notice("已有音频导出任务正在进行中，可运行「取消正在进行的音频导出」中止。");
      return;
    }

    const leaf = this.getTargetLeaf();
    if (!leaf) {
      new Notice("请先打开一篇 Markdown 笔记或 PDF 文档");
      return;
    }
    const adapter = this.createAdapterForLeaf(leaf);
    if (!adapter) {
      new Notice("当前视图暂不支持导出音频");
      return;
    }

    let extracted;
    try {
      extracted = adapter.extractSegments({ selectionOnly: options?.selectionOnly });
    } finally {
      adapter.dispose();
    }

    if (extracted.segments.length === 0) {
      new Notice(
        options?.selectionOnly
          ? "请先选中要导出音频的文本"
          : "当前文档未提取到可导出的朗读文本"
      );
      return;
    }

    const provider = this.registry.get(this.pluginSettings.providerId);
    const voiceId = this.registry.getActiveVoiceId(this.pluginSettings);
    const abortController = new AbortController();
    this.activeExportAbort = abortController;
    this.floatingPlayer.setExportState(true, 0, extracted.segments.length);

    const exportCache: SegmentAudioCache = {
      get: (text) =>
        this.audioDiskCache.get(makeAudioCacheKey(provider.id, voiceId, text)),
      put: (text, chunk) =>
        this.audioDiskCache.put(makeAudioCacheKey(provider.id, voiceId, text), chunk),
    };

    const progressNotice = new Notice(
      `正在导出音频（0 / ${extracted.segments.length} 句）...`,
      0
    );

    try {
      const result = await exportSegmentsToAudio(
        provider,
        extracted.segments,
        { voiceId, rate: 1.0 },
        ({ completed, total }) => {
          this.floatingPlayer.setExportState(true, completed, total);
          progressNotice.setMessage(`正在导出音频（${completed} / ${total} 句）...`);
        },
        abortController.signal,
        2,
        this.pluginSettings.audioCacheEnabled ? exportCache : undefined
      );

      const folder = normalizePath(this.pluginSettings.exportFolder.trim() || "Readify Audio");
      if (!(await this.app.vault.adapter.exists(folder))) {
        await this.app.vault.createFolder(folder);
      }

      const suffix = options?.selectionOnly ? `_选区_${Date.now().toString().slice(-4)}` : "";
      const baseName = `${sanitizeAudioFileName(adapter.title)}${suffix}.${result.extension}`;
      const outputPath = normalizePath(`${folder}/${baseName}`);

      await this.app.vault.adapter.writeBinary(outputPath, result.audioData);

      // Optional: embed ![[audio]] in Markdown note
      if (
        !options?.selectionOnly &&
        this.pluginSettings.embedExportedAudioInNote &&
        leaf.view instanceof MarkdownView &&
        leaf.view.file
      ) {
        const content = await this.app.vault.read(leaf.view.file);
        const embedLine = `![[${outputPath}]]`;
        if (!content.includes(embedLine)) {
          const fmMatch = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
          const nextContent = fmMatch
            ? `${fmMatch[0]}\n${embedLine}\n\n${content.slice(fmMatch[0].length)}`
            : `${embedLine}\n\n${content}`;
          await this.app.vault.modify(leaf.view.file, nextContent);
        }
      }

      const sizeKb = (result.audioData.byteLength / 1024).toFixed(1);
      progressNotice.hide();
      new Notice(
        `音频导出成功：${outputPath}（${sizeKb} KB，共 ${result.segmentCount} 句）`,
        7000
      );
    } catch (err) {
      progressNotice.hide();
      if (err instanceof DOMException && err.name === "AbortError") {
        new Notice("已取消音频导出");
      } else {
        new Notice(
          `音频导出失败：${err instanceof Error ? err.message : String(err)}`,
          7000
        );
      }
    } finally {
      this.activeExportAbort = null;
      this.floatingPlayer.setExportState(false);
    }
  }

  cancelActiveExport(): void {
    if (this.activeExportAbort) {
      this.activeExportAbort.abort();
      new Notice("正在停止音频导出...");
    } else {
      new Notice("当前没有正在进行的音频导出任务");
    }
  }

  openReadifyLoginModal(): void {
    const s = this.pluginSettings;
    const baseUrl =
      s.readifyBaseUrl.trim() || READIFY_REGION_ENDPOINTS[s.readifyRegion].baseUrl;
    const mode = s.readifyRegion === "domestic" ? "wechat" : "default";
    new ReadifyLoginModal(
      this.app,
      baseUrl,
      async (auth) => {
        s.readifyUserId = auth.userId;
        s.readifyUserName = auth.userName;
        s.readifyAccessToken = auth.accessToken;
        if (auth.refreshToken) s.readifyRefreshToken = auth.refreshToken;
        await this.saveSettings();
      },
      mode
    ).open();
  }

  applyHighlightCssVars(): void {
    document.documentElement.style.setProperty(
      "--readify-tts-sentence-bg",
      this.pluginSettings.sentenceHighlightColor
    );
    document.documentElement.style.setProperty(
      "--readify-tts-word-bg",
      this.pluginSettings.wordHighlightColor
    );
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<ReadifyPluginSettings> | null;
    this.pluginSettings = {
      ...DEFAULT_SETTINGS,
      ...(loaded ?? {}),
      cleanOptions: {
        ...DEFAULT_SETTINGS.cleanOptions,
        ...(loaded?.cleanOptions ?? {}),
      },
      positions: {
        ...(loaded?.positions ?? {}),
      },
    };
    // Migrate retired legacy voice engine ids (e.g. "yuexiaohua") to the
    // current catalog default, otherwise the gateway rejects them (30600).
    this.pluginSettings.readifyVoiceId = normalizeReadifyVoiceId(
      this.pluginSettings.readifyVoiceId
    );
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.pluginSettings);
    this.applyHighlightCssVars();
  }
}
