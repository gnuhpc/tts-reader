import { FileView, MarkdownView, Notice, Plugin, WorkspaceLeaf, getLanguage, normalizePath } from "obsidian";
import path from "path";
import { ReadifyPluginSettings } from "./types";
import { DEFAULT_SETTINGS } from "./settings";
import { ProviderRegistry } from "./tts/ProviderRegistry";
import { PlaybackController } from "./player/PlaybackController";
import { exportSegmentsToAudio, sanitizeAudioFileName, SegmentAudioCache } from "./player/AudioExporter";
import { AudioDiskCache, makeAudioCacheKey } from "./player/AudioDiskCache";
import { DocumentAdapter } from "./adapters/DocumentAdapter";
import { EditorAdapter, readifyHighlightField } from "./adapters/EditorAdapter";
import { ReadingViewAdapter } from "./adapters/ReadingViewAdapter";
import { PdfViewAdapter } from "./adapters/PdfViewAdapter";
import { FloatingPlayer } from "./ui/FloatingPlayer";
import { ReadifySettingTab } from "./ui/SettingsTab";
import { ReadifyLoginModal } from "./ui/ReadifyLoginModal";
import { READIFY_REGION_ENDPOINTS, normalizeReadifyVoiceId } from "./tts/ReadifyProvider";
import { resolveUiLang, setUiLang, t } from "./i18n";

function applyHighlightVarsTo(doc: Document, settings: ReadifyPluginSettings): void {
  doc.documentElement.style.setProperty("--readify-tts-sentence-bg", settings.sentenceHighlightColor);
  doc.documentElement.style.setProperty("--readify-tts-word-bg", settings.wordHighlightColor);
}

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
    setUiLang(resolveUiLang(this.pluginSettings.uiLanguage, getLanguage()));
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
        this.manifest.dir ?? path.join(this.app.vault.configDir, "plugins", this.manifest.id),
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
      new Notice(t("notice.resumedPosition", { index: segmentIndex + 1, total: totalSegments }), 3500);
    };

    this.registerEvent(
      this.app.workspace.on("window-open", (_win, wnd) => {
        applyHighlightVarsTo(wnd.document, this.pluginSettings);
      })
    );

    this.floatingPlayer = new FloatingPlayer(
      this.controller,
      this.registry,
      () => this.pluginSettings,
      () => this.saveSettings(),
      {
        getMountDocument: () =>
          this.app.workspace.getMostRecentLeaf()?.view.containerEl.ownerDocument ??
          window.document,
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
    this.addRibbonIcon("headphones", t("ribbon.tooltip"), () => {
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
      name: t("cmd.readDoc"),
      callback: () => void this.startReadingActiveDocument({ resumeSaved: true }),
    });

    this.addCommand({
      id: "read-from-cursor",
      name: t("cmd.readFromCursor"),
      callback: () => void this.startReadingActiveDocument({ fromCursor: true }),
    });

    this.addCommand({
      id: "read-selection",
      name: t("cmd.readSelection"),
      callback: () => void this.startReadingActiveDocument({ selectionOnly: true }),
    });

    this.addCommand({
      id: "export-document-audio",
      name: t("cmd.exportDoc"),
      callback: () => void this.exportActiveDocumentAudio({ selectionOnly: false }),
    });

    this.addCommand({
      id: "export-selection-audio",
      name: t("cmd.exportSelection"),
      callback: () => void this.exportActiveDocumentAudio({ selectionOnly: true }),
    });

    this.addCommand({
      id: "cancel-audio-export",
      name: t("cmd.cancelExport"),
      callback: () => this.cancelActiveExport(),
    });

    this.addCommand({
      id: "toggle-play-pause",
      name: t("cmd.togglePlay"),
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
      name: t("cmd.stop"),
      callback: () => this.controller.stop(true),
    });

    this.addCommand({
      id: "next-sentence",
      name: t("cmd.next"),
      callback: () => void this.controller.next(),
    });

    this.addCommand({
      id: "prev-sentence",
      name: t("cmd.prev"),
      callback: () => void this.controller.prev(),
    });

    this.addCommand({
      id: "seek-backward-10s",
      name: t("cmd.seekBack"),
      callback: () => void this.controller.seekBy(-10),
    });

    this.addCommand({
      id: "seek-forward-10s",
      name: t("cmd.seekFwd"),
      callback: () => void this.controller.seekBy(10),
    });

    this.addCommand({
      id: "speed-up",
      name: t("cmd.speedUp"),
      callback: () => {
        const next = Math.min(3.0, this.pluginSettings.playbackRate + 0.25);
        void this.controller.setRate(next);
        new Notice(t("notice.rate", { rate: next.toFixed(2) }));
      },
    });

    this.addCommand({
      id: "speed-down",
      name: t("cmd.speedDown"),
      callback: () => {
        const next = Math.max(0.5, this.pluginSettings.playbackRate - 0.25);
        void this.controller.setRate(next);
        new Notice(t("notice.rate", { rate: next.toFixed(2) }));
      },
    });

    this.addCommand({
      id: "toggle-floating-player",
      name: t("cmd.togglePlayer"),
      callback: () => this.floatingPlayer.toggle(),
    });

    this.addCommand({
      id: "readify-login",
      name: t("cmd.readifyLogin"),
      callback: () => this.openReadifyLoginModal(),
    });

    // Editor Context Menu
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor) => {
        const hasSel = Boolean(editor.getSelection().trim());
        if (hasSel) {
          menu.addItem((item) =>
            item
              .setTitle(t("menu.readSelection"))
              .setIcon("headphones")
              .onClick(() => void this.startReadingActiveDocument({ selectionOnly: true }))
          );
          menu.addItem((item) =>
            item
              .setTitle(t("menu.exportSelection"))
              .setIcon("download")
              .onClick(() => void this.exportActiveDocumentAudio({ selectionOnly: true }))
          );
        }
        menu.addItem((item) =>
          item
            .setTitle(t("menu.readFromCursor"))
            .setIcon("play")
            .onClick(() => void this.startReadingActiveDocument({ fromCursor: true }))
        );
        menu.addItem((item) =>
          item
            .setTitle(t("menu.exportDoc"))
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

  async pluginSettingsAssign(key: string, value: unknown): Promise<void> {
    const holder = this.pluginSettings as unknown as Record<string, unknown>;
    const parts = key.split(".");
    let current: Record<string, unknown> = holder;
    for (let i = 0; i < parts.length - 1; i++) {
      const next = current[parts[i]];
      if (next === null || next === undefined || typeof next !== "object") return;
      current = next as Record<string, unknown>;
    }
    current[parts[parts.length - 1]] = value;
    await this.saveSettings();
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
    const active = this.app.workspace.getMostRecentLeaf();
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
      new Notice(t("notice.openDocFirst"));
      return;
    }
    const adapter = this.createAdapterForLeaf(leaf);
    if (!adapter) {
      new Notice(t("notice.viewUnsupported"));
      return;
    }
    if (this.pluginSettings.showFloatingPlayerOnStart) {
      this.floatingPlayer.show();
    }
    const ok = await this.controller.startDocument(adapter, options);
    if (!ok) {
      new Notice(t("notice.noReadableText"));
    }
  }

  async exportActiveDocumentAudio(options?: { selectionOnly?: boolean }): Promise<void> {
    if (this.activeExportAbort) {
      new Notice(t("notice.exportInProgress"));
      return;
    }

    const leaf = this.getTargetLeaf();
    if (!leaf) {
      new Notice(t("notice.openDocFirst"));
      return;
    }
    const adapter = this.createAdapterForLeaf(leaf);
    if (!adapter) {
      new Notice(t("notice.viewUnsupportedExport"));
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
          ? t("notice.selectFirst")
          : t("notice.noExportText")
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
          progressNotice.setMessage(t("notice.exportProgress", { completed, total }));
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
        new Notice(t("notice.exportCancelled"));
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
      new Notice(t("notice.stoppingExport"));
    } else {
      new Notice(t("notice.noExportTask"));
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
    ).open().catch(() => {
      // login window failures are surfaced by the modal itself
    });
  }

  applyHighlightCssVars(): void {
    const docs = new Set<Document>();
    this.app.workspace.iterateAllLeaves((leaf) => {
      docs.add(leaf.view.containerEl.ownerDocument);
    });
    docs.add(window.document);
    for (const doc of docs) {
      applyHighlightVarsTo(doc, this.pluginSettings);
    }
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
