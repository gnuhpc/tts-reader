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

export interface FloatingPlayerActions {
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

    const root = document.createElement("div");
    root.className = "readify-tts-floating-root";
    const s = this.getSettings();
    if (s.floatingPlayerX >= 0 && s.floatingPlayerY >= 0) {
      root.style.left = `${Math.min(s.floatingPlayerX, Math.max(12, window.innerWidth - 80))}px`;
      root.style.top = `${Math.min(s.floatingPlayerY, Math.max(12, window.innerHeight - 60))}px`;
      root.classList.add("readify-tts-positioned");
    }

    // Popover container (speed / voice selector)
    this.popoverEl = document.createElement("div");
    this.popoverEl.className = "readify-tts-popover readify-tts-hidden";
    root.appendChild(this.popoverEl);

    // Expanded Capsule Bar
    this.expandedEl = document.createElement("div");
    this.expandedEl.className = "readify-tts-capsule";

    const topRow = document.createElement("div");
    topRow.className = "readify-tts-capsule-header";

    const dragHandle = document.createElement("span");
    dragHandle.className = "readify-tts-drag-handle";
    dragHandle.title = "拖动播放器";
    setIcon(dragHandle, "grip-vertical");

    this.titleEl = document.createElement("span");
    this.titleEl.className = "readify-tts-title";
    this.titleEl.textContent = "TTS Reader";

    this.progressTextEl = document.createElement("span");
    this.progressTextEl.className = "readify-tts-counter";
    this.progressTextEl.textContent = "0 / 0";

    const collapseBtn = this.makeIconBtn("minimize-2", "折叠为迷你胶囊", () => {
      this.setCollapsed(true);
    });
    const closeBtn = this.makeIconBtn("x", "关闭播放器", () => {
      this.controller.stop(true);
      this.hide();
    });

    topRow.append(dragHandle, this.titleEl, this.progressTextEl, collapseBtn, closeBtn);

    // Progress bar + time labels (0:00 ... total)
    const timelineWrap = document.createElement("div");
    timelineWrap.className = "readify-tts-timeline";

    const progressBar = document.createElement("div");
    progressBar.className = "readify-tts-progress-track";
    progressBar.title = "点击跳转播放进度";
    this.progressFillEl = document.createElement("div");
    this.progressFillEl.className = "readify-tts-progress-fill";
    progressBar.appendChild(this.progressFillEl);
    progressBar.addEventListener("click", (ev) => {
      const totalDur = this.lastSnapshot.totalDurationSec;
      if (totalDur <= 0) return;
      const rect = progressBar.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      void this.controller.seekToTime(ratio * totalDur);
    });

    const timeRow = document.createElement("div");
    timeRow.className = "readify-tts-time-row";
    this.currentTimeEl = document.createElement("span");
    this.currentTimeEl.className = "readify-tts-time-current";
    this.currentTimeEl.textContent = "0:00";

    this.totalTimeEl = document.createElement("span");
    this.totalTimeEl.className = "readify-tts-time-total";
    this.totalTimeEl.textContent = "0:00";
    timeRow.append(this.currentTimeEl, this.totalTimeEl);

    timelineWrap.append(progressBar, timeRow);

    // Transport Controls Row: Prev | -10s | Play/Pause | +10s | Next
    const transportRow = document.createElement("div");
    transportRow.className = "readify-tts-controls";

    const prevBtn = this.makeIconBtn("skip-back", "上一句", () => {
      void this.controller.prev();
    });

    const back10Btn = document.createElement("button");
    back10Btn.type = "button";
    back10Btn.className = "readify-tts-skip-btn";
    back10Btn.title = "快退 10 秒";
    back10Btn.textContent = "-10s";
    back10Btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.controller.seekBy(-10);
    });

    this.playBtn = this.makeIconBtn("play", "播放 / 暂停", () => {
      if (this.lastSnapshot.totalSegments === 0) {
        this.actions.onStartActiveDocument();
      } else {
        void this.controller.togglePlayPause();
      }
    });
    this.playBtn.classList.add("readify-tts-btn-primary");

    const fwd10Btn = document.createElement("button");
    fwd10Btn.type = "button";
    fwd10Btn.className = "readify-tts-skip-btn";
    fwd10Btn.title = "快进 10 秒";
    fwd10Btn.textContent = "+10s";
    fwd10Btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.controller.seekBy(10);
    });

    const nextBtn = this.makeIconBtn("skip-forward", "下一句", () => {
      void this.controller.next();
    });

    transportRow.append(prevBtn, back10Btn, this.playBtn, fwd10Btn, nextBtn);

    // Utility Row: Speed | Voice | Export Audio
    const utilRow = document.createElement("div");
    utilRow.className = "readify-tts-util-row";

    this.speedBtn = document.createElement("button");
    this.speedBtn.className = "readify-tts-pill-btn";
    this.speedBtn.title = "调整语速";
    this.speedBtn.textContent = `${this.getSettings().playbackRate.toFixed(1)}x`;
    this.speedBtn.addEventListener("click", () => this.toggleSpeedPopover());

    this.voiceBtn = document.createElement("button");
    this.voiceBtn.className = "readify-tts-pill-btn readify-tts-voice-trigger";
    this.voiceBtn.title = "切换引擎与音色";
    this.voiceBtn.textContent = "音色";
    this.voiceBtn.addEventListener("click", () => void this.toggleVoicePopover());

    this.exportBtn = document.createElement("button");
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

    this.statusEl = document.createElement("div");
    this.statusEl.className = "readify-tts-status readify-tts-hidden";

    this.expandedEl.append(topRow, timelineWrap, transportRow, utilRow, this.statusEl);
    root.appendChild(this.expandedEl);

    // Collapsed Mini Pill
    this.collapsedEl = document.createElement("div");
    this.collapsedEl.className = "readify-tts-mini-pill";

    this.collapsedPlayBtn = this.makeIconBtn("play", "播放 / 暂停", () => {
      if (this.lastSnapshot.totalSegments === 0) {
        this.actions.onStartActiveDocument();
      } else {
        void this.controller.togglePlayPause();
      }
    });
    this.collapsedPlayBtn.classList.add("readify-tts-btn-primary");

    const expandBtn = this.makeIconBtn("maximize-2", "展开播放器", () => {
      this.setCollapsed(false);
    });

    this.collapsedEl.append(this.collapsedPlayBtn, expandBtn);
    root.appendChild(this.collapsedEl);

    this.bindDrag(root, topRow);
    this.bindDrag(root, this.collapsedEl);

    document.body.appendChild(root);
    this.rootEl = root;
    this.applyCollapsedState();
  }

  private makeIconBtn(icon: string, title: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement("button");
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

    const title = document.createElement("div");
    title.className = "readify-tts-popover-title";
    title.textContent = "选择语速";
    this.popoverEl.appendChild(title);

    const grid = document.createElement("div");
    grid.className = "readify-tts-speed-grid";
    const current = this.getSettings().playbackRate;

    for (const rate of SPEED_PRESETS) {
      const btn = document.createElement("button");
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

    const header = document.createElement("div");
    header.className = "readify-tts-popover-title";
    header.textContent = "选择引擎与音色";
    this.popoverEl.appendChild(header);

    const tabs = document.createElement("div");
    tabs.className = "readify-tts-provider-tabs";

    const listEl = document.createElement("div");
    listEl.className = "readify-tts-voice-list";

    const renderVoices = async (pid: TtsProviderId) => {
      selectedProvider = pid;
      Array.from(tabs.children).forEach((el) => {
        el.classList.toggle("is-active", (el as HTMLElement).dataset.pid === pid);
      });
      listEl.empty();
      listEl.createDiv({ cls: "readify-tts-voice-loading", text: "正在加载音色列表..." });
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
        const loginRow = document.createElement("div");
        loginRow.className = "readify-tts-voice-loading";
        const loginBtn = document.createElement("button");
        loginBtn.type = "button";
        loginBtn.className = "readify-tts-action-primary";
        loginBtn.textContent = "登录 Readify 同步我的克隆音色（可选）";
        loginBtn.addEventListener("click", () => {
          this.closePopover();
          this.actions.onOpenReadifyLogin();
        });
        loginRow.appendChild(loginBtn);
        listEl.appendChild(loginRow);
      }
      if (voices.length === 0) {
        listEl.empty();
        listEl.createDiv({ cls: "readify-tts-voice-loading", text: "暂无可用音色，请先在设置中配置该引擎" });
        return;
      }

      const activeId = this.registry.getActiveVoiceId(this.getSettings());
      const activeProvider = this.getSettings().providerId;

      for (const voice of voices.slice(0, 60)) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "readify-tts-voice-item";
        if (pid === activeProvider && voice.id === activeId) {
          item.classList.add("is-active");
        }
        const nameSpan = document.createElement("span");
        nameSpan.className = "readify-tts-voice-name";
        nameSpan.textContent = voice.name;

        const langSpan = document.createElement("span");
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
      ["edge", "Edge 免费"],
      ["readify", "Readify"],
      ["openai", "OpenAI"],
      ["dashscope", "Qwen"],
      ["webspeech", "离线"],
    ];

    for (const [pid, label] of providerLabels) {
      const tab = document.createElement("button");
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
        : "点击停止导出";
      const iconWrap = document.createElement("span");
      iconWrap.className = "readify-tts-inline-icon";
      setIcon(iconWrap, "square");
      const label = document.createElement("span");
      label.textContent = this.exportProgressText
        ? `停止 ${this.exportProgressText}`
        : "停止导出";
      this.exportBtn.append(iconWrap, label);
    } else {
      this.exportBtn.className = "readify-tts-icon-btn readify-tts-btn-accent";
      this.exportBtn.title = "导出当前文档为音频文件";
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
        : "就绪";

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
