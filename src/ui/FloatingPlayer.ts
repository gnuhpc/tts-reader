import { setIcon } from "obsidian";
import {
  PlaybackSnapshot,
  ReadifyPluginSettings,
  TtsProviderId,
  VoiceOption,
} from "../types";
import { SPEED_PRESETS } from "../settings";
import { PlaybackController } from "../player/PlaybackController";
import { ProviderRegistry } from "../tts/ProviderRegistry";
import { formatPlaybackTime } from "../player/timeline";
import { deriveVoiceButtonLabel } from "./voiceLabel";
import { t } from "../i18n";

export interface FloatingPlayerActions {
  getMountDocument: () => Document;
  onExportAudio: () => void;
  onCancelExport: () => void;
  onStartActiveDocument: () => void;
  onOpenReadifyLogin: () => void;
}

/**
 * Draggable, collapsible floating capsule player modeled directly on Readify/ReadIn's
 * Chrome extension UX (expanded control bar + compact pill, speed selector, voice plaza popover).
 */
export class FloatingPlayer {
  private controller: PlaybackController;
  private registry: ProviderRegistry;
  private getSettings: () => ReadifyPluginSettings;
  private saveSettings: () => Promise<void>;
  private actions: FloatingPlayerActions;

  private rootEl: HTMLDivElement | null = null;
  private expandedEl!: HTMLDivElement;
  private collapsedEl!: HTMLDivElement;
  private playBtn!: HTMLButtonElement;
  private collapsedPlayBtn!: HTMLButtonElement;
  private titleEl!: HTMLSpanElement;
  private progressTextEl!: HTMLSpanElement;
  private progressFillEl!: HTMLDivElement;
  private currentTimeEl!: HTMLSpanElement;
  private totalTimeEl!: HTMLSpanElement;
  private speedBtn!: HTMLButtonElement;
  private voiceBtn!: HTMLButtonElement;
  private exportBtn!: HTMLButtonElement;
  private statusEl!: HTMLDivElement;
  private popoverEl!: HTMLDivElement;

  private activePopover: "none" | "speed" | "voice" = "none";
  private exporting = false;
  private exportProgressText = "";
  private visible = false;
  private collapsed = false;
  private unsubscribe: (() => void) | null = null;
  private lastSnapshot: PlaybackSnapshot;
  private voiceNames = new Map<string, string>();
  private voiceNamesLoaded = new Set<TtsProviderId>();

  constructor(
    controller: PlaybackController,
    registry: ProviderRegistry,
    getSettings: () => ReadifyPluginSettings,
    saveSettings: () => Promise<void>,
    actions: FloatingPlayerActions
  ) {
    this.controller = controller;
    this.registry = registry;
    this.getSettings = getSettings;
    this.saveSettings = saveSettings;
    this.actions = actions;
    this.collapsed = getSettings().floatingPlayerCollapsed;
    this.lastSnapshot = controller.getSnapshot();
    this.unsubscribe = controller.subscribe((snap) => this.renderSnapshot(snap));
  }

  show(): void {
    this.ensureMounted();
    this.visible = true;
    if (this.rootEl) {
      this.rootEl.classList.remove("readify-tts-hidden");
    }
    this.renderSnapshot(this.lastSnapshot);
  }

  hide(): void {
    this.visible = false;
    this.closePopover();
    if (this.rootEl) {
      this.rootEl.classList.add("readify-tts-hidden");
    }
  }

  toggle(): void {
    if (this.visible) this.hide();
    else this.show();
  }

  private ensureMounted(): void {
    if (this.rootEl && this.rootEl.isConnected) return;

    const root = createDiv();
    root.className = "readify-tts-floating-root";
    const s = this.getSettings();
    if (s.floatingPlayerX >= 0 && s.floatingPlayerY >= 0) {
      root.style.left = `${Math.min(s.floatingPlayerX, Math.max(12, window.innerWidth - 80))}px`;
      root.style.top = `${Math.min(s.floatingPlayerY, Math.max(12, window.innerHeight - 60))}px`;
      root.classList.add("readify-tts-positioned");
    }

    // Popover container (speed / voice selector)
    this.popoverEl = createDiv();
    this.popoverEl.className = "readify-tts-popover readify-tts-hidden";
    root.appendChild(this.popoverEl);

    // Expanded Capsule Bar
    this.expandedEl = createDiv();
    this.expandedEl.className = "readify-tts-capsule";

    const topRow = createDiv();
    topRow.className = "readify-tts-capsule-header";

    const dragHandle = createSpan();
    dragHandle.className = "readify-tts-drag-handle";
    dragHandle.title = t("player.drag");
    setIcon(dragHandle, "grip-vertical");

    this.titleEl = createSpan();
    this.titleEl.className = "readify-tts-title";
    this.titleEl.textContent = "TTS Reader";

    this.progressTextEl = createSpan();
    this.progressTextEl.className = "readify-tts-counter";
    this.progressTextEl.textContent = "0 / 0";

    const collapseBtn = this.makeIconBtn("minimize-2", t("player.collapse"), () => {
      this.setCollapsed(true);
    });
    const closeBtn = this.makeIconBtn("x", t("player.close"), () => {
      this.controller.stop(true);
      this.hide();
    });

    topRow.append(dragHandle, this.titleEl, this.progressTextEl, collapseBtn, closeBtn);

    // Progress bar + time labels (0:00 ... total)
    const timelineWrap = createDiv();
    timelineWrap.className = "readify-tts-timeline";

    const progressBar = createDiv();
    progressBar.className = "readify-tts-progress-track";
    progressBar.title = t("player.seek");
    this.progressFillEl = createDiv();
    this.progressFillEl.className = "readify-tts-progress-fill";
    progressBar.appendChild(this.progressFillEl);
    progressBar.addEventListener("click", (ev) => {
      const totalDur = this.lastSnapshot.totalDurationSec;
      if (totalDur <= 0) return;
      const rect = progressBar.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      void this.controller.seekToTime(ratio * totalDur);
    });

    const timeRow = createDiv();
    timeRow.className = "readify-tts-time-row";
    this.currentTimeEl = createSpan();
    this.currentTimeEl.className = "readify-tts-time-current";
    this.currentTimeEl.textContent = "0:00";

    this.totalTimeEl = createSpan();
    this.totalTimeEl.className = "readify-tts-time-total";
    this.totalTimeEl.textContent = "0:00";
    timeRow.append(this.currentTimeEl, this.totalTimeEl);

    timelineWrap.append(progressBar, timeRow);

    // Transport Controls Row: Prev | -10s | Play/Pause | +10s | Next
    const transportRow = createDiv();
    transportRow.className = "readify-tts-controls";

    const prevBtn = this.makeIconBtn("skip-back", t("player.prev"), () => {
      void this.controller.prev();
    });

    const back10Btn = createEl("button");
    back10Btn.type = "button";
    back10Btn.className = "readify-tts-skip-btn";
    back10Btn.title = t("player.back10");
    back10Btn.textContent = "-10s";
    back10Btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.controller.seekBy(-10);
    });

    this.playBtn = this.makeIconBtn("play", t("player.playPause"), () => {
      if (this.lastSnapshot.totalSegments === 0) {
        this.actions.onStartActiveDocument();
      } else {
        void this.controller.togglePlayPause();
      }
    });
    this.playBtn.classList.add("readify-tts-btn-primary");

    const fwd10Btn = createEl("button");
    fwd10Btn.type = "button";
    fwd10Btn.className = "readify-tts-skip-btn";
    fwd10Btn.title = t("player.fwd10");
    fwd10Btn.textContent = "+10s";
    fwd10Btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.controller.seekBy(10);
    });

    const nextBtn = this.makeIconBtn("skip-forward", t("player.next"), () => {
      void this.controller.next();
    });

    transportRow.append(prevBtn, back10Btn, this.playBtn, fwd10Btn, nextBtn);

    // Utility Row: Speed | Voice | Export Audio
    const utilRow = createDiv();
    utilRow.className = "readify-tts-util-row";

    this.speedBtn = createEl("button");
    this.speedBtn.className = "readify-tts-pill-btn";
    this.speedBtn.title = t("player.speed");
    this.speedBtn.textContent = `${this.getSettings().playbackRate.toFixed(1)}x`;
    this.speedBtn.addEventListener("click", () => this.toggleSpeedPopover());

    this.voiceBtn = createEl("button");
    this.voiceBtn.className = "readify-tts-pill-btn readify-tts-voice-trigger";
    this.voiceBtn.title = t("player.voice");
    this.voiceBtn.textContent = t("player.voiceShort");
    this.voiceBtn.addEventListener("click", () => void this.toggleVoicePopover());

    this.exportBtn = createEl("button");
    this.exportBtn.type = "button";
    this.exportBtn.className = "readify-tts-icon-btn readify-tts-btn-accent";
    this.exportBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.exporting) {
        this.actions.onCancelExport();
      } else {
        this.actions.onExportAudio();
      }
    });
    this.renderExportButton();

    utilRow.append(this.speedBtn, this.voiceBtn, this.exportBtn);

    this.statusEl = createDiv();
    this.statusEl.className = "readify-tts-status readify-tts-hidden";

    this.expandedEl.append(topRow, timelineWrap, transportRow, utilRow, this.statusEl);
    root.appendChild(this.expandedEl);

    // Collapsed Mini Pill
    this.collapsedEl = createDiv();
    this.collapsedEl.className = "readify-tts-mini-pill";

    this.collapsedPlayBtn = this.makeIconBtn("play", t("player.playPause"), () => {
      if (this.lastSnapshot.totalSegments === 0) {
        this.actions.onStartActiveDocument();
      } else {
        void this.controller.togglePlayPause();
      }
    });
    this.collapsedPlayBtn.classList.add("readify-tts-btn-primary");

    const expandBtn = this.makeIconBtn("maximize-2", t("player.expand"), () => {
      this.setCollapsed(false);
    });

    this.collapsedEl.append(this.collapsedPlayBtn, expandBtn);
    root.appendChild(this.collapsedEl);

    this.bindDrag(root, topRow);
    this.bindDrag(root, this.collapsedEl);

    this.actions.getMountDocument().body.appendChild(root);
    this.rootEl = root;
    this.applyCollapsedState();
  }

  private makeIconBtn(icon: string, title: string, onClick: () => void): HTMLButtonElement {
    const btn = createEl("button");
    btn.type = "button";
    btn.className = "readify-tts-icon-btn";
    btn.title = title;
    setIcon(btn, icon);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  private setCollapsed(collapsed: boolean): void {
    this.collapsed = collapsed;
    this.closePopover();
    this.applyCollapsedState();
    const s = this.getSettings();
    s.floatingPlayerCollapsed = collapsed;
    void this.saveSettings();
  }

  private applyCollapsedState(): void {
    if (!this.expandedEl || !this.collapsedEl) return;
    if (this.collapsed) {
      this.expandedEl.classList.add("readify-tts-hidden");
      this.collapsedEl.classList.remove("readify-tts-hidden");
    } else {
      this.expandedEl.classList.remove("readify-tts-hidden");
      this.collapsedEl.classList.add("readify-tts-hidden");
    }
  }

  private bindDrag(root: HTMLDivElement, handle: HTMLElement): void {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    handle.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement).closest("button")) return;
      dragging = true;
      const rect = root.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      root.classList.add("readify-tts-positioned");
      root.style.left = `${origLeft}px`;
      root.style.top = `${origTop}px`;
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const nextLeft = Math.max(8, Math.min(window.innerWidth - root.offsetWidth - 8, origLeft + (e.clientX - startX)));
      const nextTop = Math.max(8, Math.min(window.innerHeight - root.offsetHeight - 8, origTop + (e.clientY - startY)));
      root.style.left = `${nextLeft}px`;
      root.style.top = `${nextTop}px`;
    });

    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      const rect = root.getBoundingClientRect();
      const s = this.getSettings();
      s.floatingPlayerX = Math.round(rect.left);
      s.floatingPlayerY = Math.round(rect.top);
      void this.saveSettings();
    });
  }

  private closePopover(): void {
    this.activePopover = "none";
    if (this.popoverEl) {
      this.popoverEl.classList.add("readify-tts-hidden");
      this.popoverEl.innerHTML = "";
    }
  }

  private toggleSpeedPopover(): void {
    if (this.activePopover === "speed") {
      this.closePopover();
      return;
    }
    this.activePopover = "speed";
    this.popoverEl.innerHTML = "";
    this.popoverEl.classList.remove("readify-tts-hidden");

    const title = createDiv();
    title.className = "readify-tts-popover-title";
    title.textContent = t("player.speedTitle");
    this.popoverEl.appendChild(title);

    const grid = createDiv();
    grid.className = "readify-tts-speed-grid";
    const current = this.getSettings().playbackRate;

    for (const rate of SPEED_PRESETS) {
      const btn = createEl("button");
      btn.type = "button";
      btn.className = "readify-tts-speed-chip";
      if (Math.abs(rate - current) < 0.01) btn.classList.add("is-active");
      btn.textContent = `${rate}x`;
      btn.addEventListener("click", () => {
        void this.controller.setRate(rate);
        this.closePopover();
      });
      grid.appendChild(btn);
    }
    this.popoverEl.appendChild(grid);
  }

  private async toggleVoicePopover(): Promise<void> {
    if (this.activePopover === "voice") {
      this.closePopover();
      return;
    }
    this.activePopover = "voice";
    this.popoverEl.innerHTML = "";
    this.popoverEl.classList.remove("readify-tts-hidden");

    const s = this.getSettings();
    let selectedProvider: TtsProviderId = s.providerId;

    const header = createDiv();
    header.className = "readify-tts-popover-title";
    header.textContent = t("player.voiceTitle");
    this.popoverEl.appendChild(header);

    const tabs = createDiv();
    tabs.className = "readify-tts-provider-tabs";

    const listEl = createDiv();
    listEl.className = "readify-tts-voice-list";

    const renderVoices = async (pid: TtsProviderId) => {
      selectedProvider = pid;
      Array.from(tabs.children).forEach((el) => {
        el.classList.toggle("is-active", (el as HTMLElement).dataset.pid === pid);
      });
      listEl.empty();
      listEl.createDiv({ cls: "readify-tts-voice-loading", text: t("player.loadingVoices") });
      const provider = this.registry.get(pid);
      let voices: VoiceOption[] = [];
      try {
        voices = await provider.listVoices();
        for (const v of voices) {
          this.voiceNames.set(`${pid}:${v.id}`, v.name);
        }
      } catch {
        voices = [];
      }
      listEl.innerHTML = "";
      if (pid === "readify" && !this.getSettings().readifyAccessToken.trim()) {
        const loginRow = createDiv();
        loginRow.className = "readify-tts-voice-loading";
        const loginBtn = createEl("button");
        loginBtn.type = "button";
        loginBtn.className = "readify-tts-action-primary";
        loginBtn.textContent = t("player.loginSync");
        loginBtn.addEventListener("click", () => {
          this.closePopover();
          this.actions.onOpenReadifyLogin();
        });
        loginRow.appendChild(loginBtn);
        listEl.appendChild(loginRow);
      }
      if (voices.length === 0) {
        listEl.empty();
        listEl.createDiv({ cls: "readify-tts-voice-loading", text: t("player.noVoices") });
        return;
      }

      const activeId = this.registry.getActiveVoiceId(this.getSettings());
      const activeProvider = this.getSettings().providerId;

      for (const voice of voices.slice(0, 60)) {
        const item = createEl("button");
        item.type = "button";
        item.className = "readify-tts-voice-item";
        if (pid === activeProvider && voice.id === activeId) {
          item.classList.add("is-active");
        }
        const nameSpan = createSpan();
        nameSpan.className = "readify-tts-voice-name";
        nameSpan.textContent = voice.name;

        const langSpan = createSpan();
        langSpan.className = "readify-tts-voice-lang";
        langSpan.textContent = voice.lang;

        item.append(nameSpan, langSpan);
        item.addEventListener("click", () => {
          void this.controller.setProviderAndVoice(pid, voice.id);
          this.closePopover();
        });
        listEl.appendChild(item);
      }
    };

    const providerLabels: Array<[TtsProviderId, string]> = [
      ["edge", t("player.tabEdge")],
      ["readify", "Readify"],
      ["openai", "OpenAI"],
      ["dashscope", "Qwen"],
      ["webspeech", t("player.tabWebspeech")],
    ];

    for (const [pid, label] of providerLabels) {
      const tab = createEl("button");
      tab.type = "button";
      tab.className = "readify-tts-provider-tab";
      tab.dataset.pid = pid;
      tab.textContent = label;
      tab.addEventListener("click", () => void renderVoices(pid));
      tabs.appendChild(tab);
    }

    this.popoverEl.append(tabs, listEl);
    await renderVoices(selectedProvider);
  }

  setExportState(exporting: boolean, completed = 0, total = 0): void {
    this.exporting = exporting;
    this.exportProgressText = exporting && total > 0 ? `${completed}/${total}` : "";
    this.renderExportButton();
  }

  private renderExportButton(): void {
    if (!this.exportBtn) return;
    this.exportBtn.empty();
    if (this.exporting) {
      this.exportBtn.className = "readify-tts-export-stop-btn";
      this.exportBtn.title = this.exportProgressText
        ? `点击停止导出（${this.exportProgressText}）`
        : t("player.stopExport");
      const iconWrap = createSpan();
      iconWrap.className = "readify-tts-inline-icon";
      setIcon(iconWrap, "square");
      const label = createSpan();
      label.textContent = this.exportProgressText
        ? `停止 ${this.exportProgressText}`
        : t("player.stopExportShort");
      this.exportBtn.append(iconWrap, label);
    } else {
      this.exportBtn.className = "readify-tts-icon-btn readify-tts-btn-accent";
      this.exportBtn.title = t("player.exportTitle");
      setIcon(this.exportBtn, "download");
    }
  }

  private renderSnapshot(snap: PlaybackSnapshot): void {
    this.lastSnapshot = snap;
    if (!this.rootEl) return;

    this.titleEl.textContent = snap.documentTitle;
    this.progressTextEl.textContent =
      snap.totalSegments > 0
        ? `${snap.currentIndex + 1} / ${snap.totalSegments}`
        : t("player.ready");

    const pct =
      snap.totalDurationSec > 0
        ? Math.max(0, Math.min(100, (snap.currentTimeSec / snap.totalDurationSec) * 100))
        : 0;
    this.progressFillEl.style.width = `${pct.toFixed(2)}%`;
    this.currentTimeEl.textContent = formatPlaybackTime(snap.currentTimeSec);
    this.totalTimeEl.textContent = formatPlaybackTime(snap.totalDurationSec);

    const isPlaying = snap.status === "playing";
    const isLoading = snap.status === "loading";
    const iconName = isLoading ? "loader-2" : isPlaying ? "pause" : "play";
    setIcon(this.playBtn, iconName);
    setIcon(this.collapsedPlayBtn, iconName);
    this.playBtn.classList.toggle("is-spinning", isLoading);
    this.collapsedPlayBtn.classList.toggle("is-spinning", isLoading);

    this.speedBtn.textContent = `${snap.rate.toFixed(1)}x`;
    const voiceLabel = this.resolveVoiceButtonLabel(snap.providerId, snap.voiceId);
    this.voiceBtn.textContent = voiceLabel.slice(0, 10);
    this.voiceBtn.title = voiceLabel;
    this.ensureVoiceNamesLoaded(snap.providerId);

    if (snap.status === "error" && snap.errorMessage) {
      this.statusEl.textContent = snap.errorMessage;
      this.statusEl.classList.remove("readify-tts-hidden");
      this.statusEl.classList.add("is-error");
    } else if (snap.currentText && (isPlaying || isLoading)) {
      this.statusEl.textContent = snap.currentText;
      this.statusEl.classList.remove("readify-tts-hidden", "is-error");
    } else {
      this.statusEl.classList.add("readify-tts-hidden");
    }
  }

  private resolveVoiceButtonLabel(providerId: TtsProviderId, voiceId: string): string {
    const cached = this.voiceNames.get(`${providerId}:${voiceId}`);
    if (cached) return cached;
    return deriveVoiceButtonLabel(voiceId, providerId);
  }

  private ensureVoiceNamesLoaded(providerId: TtsProviderId): void {
    if (this.voiceNamesLoaded.has(providerId)) return;
    this.voiceNamesLoaded.add(providerId);
    void this.registry
      .get(providerId)
      .listVoices()
      .then((voices) => {
        for (const v of voices) {
          this.voiceNames.set(`${providerId}:${v.id}`, v.name);
        }
        if (this.lastSnapshot && this.voiceBtn) {
          const label = this.resolveVoiceButtonLabel(
            this.lastSnapshot.providerId,
            this.lastSnapshot.voiceId
          );
          this.voiceBtn.textContent = label.slice(0, 10);
          this.voiceBtn.title = label;
        }
      })
      .catch(() => {});
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.rootEl?.isConnected) {
      this.rootEl.remove();
    }
    this.rootEl = null;
  }
}
