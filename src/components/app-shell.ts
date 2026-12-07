/**
 * Root application shell. Manages the Chrome-like tab layout and global controls.
 *
 * Layout:
 *  ┌─────────────────────────────────────────────────────┐
 *  │ [Tab1] [Tab2] [Tab3]          [ReadWrite ?] [☰]   │
 *  ├─────────────────────────────────────────────────────┤
 *  │                                                     │
 *  │              Active tab content                     │
 *  │                                                     │
 *  └─────────────────────────────────────────────────────┘
 *
 * See CallerBuddySpec.md §"Basic UI layout" for design rationale.
 *
 * ── Mobile fullscreen (Fullscreen API) ────────────────────────────────────
 * Manifest `display: fullscreen` is NOT the same as `document.fullscreenElement`.
 * We optionally call `requestFullscreen()` so the user gets a dedicated gesture
 * for that API — see file-top comment in main.ts and BACKLOG.md § "Mobile
 * viewport & fullscreen". We do NOT steal the first tap globally (that broke
 * File System `requestPermission()`, which also requires a user gesture).
 */

import { LitElement, css, html, nothing, type PropertyValues } from "lit";
import { customElement, state } from "lit/decorators.js";
import { callerBuddy } from "../caller-buddy.js";
import { modalOverlayStyles, alertDialogStyles } from "../styles/chrome.js";
import { openHelpSection } from "../utils/ui-help.js";
import { StateEvents, TabType, type EditorTabData, type TabInfo } from "../services/app-state.js";
import {
  DIR_PICKER_IMPORT_ID,
  resetCallerBuddyBrowserState,
} from "../services/file-system-service.js";
import { APP_VERSION } from "../version.js";
import { log, getRecentLogs, clearRecentLogs } from "../services/logger.js";
import { isPhoneLikeTouchDevice } from "../utils/device-traits.js";
import { bumpLyricsScale } from "../utils/lyrics-scale.js";
import { renderAlertDialog, renderSiteDataRecoveryDialog } from "../utils/ui-alert.js";
import { formatUnknownError } from "../utils/format.js";

// Side-effect imports to register custom elements
import "./tab-bar.js";
import "./welcome-view.js";
import { PlaylistEditor } from "./playlist-editor.js";
import "./playlist-play.js";
import "./song-play.js";
import "./song-onboard.js";
import "./bulk-import.js";
import "./song-history-view.js";
import { HelpView } from "./help-view.js";
import "./writer-dialog.js";

/** Records that the user answered the one-time startup fullscreen prompt. */
const FS_STARTUP_PROMPT_KEY = "callerbuddy.fsStartupPrompt";
/** Avoid nagging if the user dismisses the resume fullscreen prompt. */
const FS_RESUME_DISMISS_TS_KEY = "callerbuddy.fsResumeDismissTs";
/**
 * Session-only fullscreen intent.
 *
 * We intentionally do NOT persist "I want fullscreen" across app restarts because
 * re-entering fullscreen requires a user gesture and can be confusing on launch.
 * The app can still *offer* fullscreen right before opening the playlist editor.
 */
const FS_SESSION_INTENT_KEY = "callerbuddy.fsSessionIntent";

/** `1.0.10 abc12345` → `1.0.10 (abc12345)`. The revision is the git hash from inject-version. */
function formatMenuVersion(version: string): string {
  const space = version.indexOf(" ");
  if (space < 0) return version;
  const base = version.slice(0, space);
  const rev = version.slice(space + 1).trim();
  return rev ? `${base} (${rev})` : base;
}

@customElement("app-shell")
export class AppShell extends LitElement {
  @state() private showMenu = false;
  @state() private showLogs = false;
  @state() private logCopyStatus = "";
  /** If we "should be fullscreen" but OS kicked us out, prompt to re-enter. */
  @state() private showFullscreenResumePrompt = false;
  @state() private demoInstallInProgress = false;
  @state() private demoInstallError = "";
  @state() private showResetConfirm = false;
  @state() private resetInProgress = false;
  @state() private showStorageRecovery = false;
  @state() private showWriterDialog = false;
  @state() private alertMessage = "";

  private _boundKeydown = (e: KeyboardEvent) => this.onKeydown(e);
  private _boundFsChange = () => this.onFullscreenChange();
  private _boundPopstate = () => this.onPopstate();
  private _boundAppReengaged = () => this.onAppReengaged();
  private _resumeCheckTimer: number | null = null;
  /** Tracks demoOfferPending across renders (it lives in callerBuddy.state, not
   *  a Lit reactive property) so we can focus "Add demo songs" only on the
   *  false→true transition, not on every unrelated state-change re-render. */
  private _prevDemoOfferPending = false;

  connectedCallback() {
    super.connectedCallback();
    callerBuddy.state.addEventListener(StateEvents.CHANGED, this.onStateChanged);
    document.addEventListener("keydown", this._boundKeydown);
    document.addEventListener("fullscreenchange", this._boundFsChange);
    window.addEventListener("focus", this._boundAppReengaged);
    window.addEventListener("pageshow", this._boundAppReengaged);
    document.addEventListener("visibilitychange", this._boundAppReengaged);

    // Trap the Android back button (and browser back) so it doesn't
    // navigate away from the PWA.
    //
    // Implementation detail:
    // - Keep exactly one forward "sentinel" history entry.
    // - When the user presses system back, the browser pops to the base entry and
    //   fires `popstate`. We immediately bounce forward via history.go(1), so the
    //   browser-level history never actually moves (prevents "exit app" at root).
    history.replaceState({ cbSentinel: "base" }, "");
    history.pushState({ cbSentinel: "sentinel" }, "");
    window.addEventListener("popstate", this._boundPopstate);

    // Legacy cleanup: older builds persisted fullscreen intent in localStorage,
    // which caused an immediate "resume fullscreen?" prompt on next launch.
    // We now treat fullscreen intent as session-only, so clear persisted flags.
    try {
      localStorage.removeItem(FS_STARTUP_PROMPT_KEY);
      localStorage.removeItem(FS_RESUME_DISMISS_TS_KEY);
    } catch {
      /* ignore */
    }

    log.info(
      `[fs] init fsApi=${this.isFullscreenApi()} ` +
        `touchInstalledPwa=${this.isTouchInstalledPwa()} ` +
        `startupPrompt=disabled`,
    );
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    callerBuddy.state.removeEventListener(StateEvents.CHANGED, this.onStateChanged);
    document.removeEventListener("keydown", this._boundKeydown);
    document.removeEventListener("fullscreenchange", this._boundFsChange);
    window.removeEventListener("popstate", this._boundPopstate);
    window.removeEventListener("focus", this._boundAppReengaged);
    window.removeEventListener("pageshow", this._boundAppReengaged);
    document.removeEventListener("visibilitychange", this._boundAppReengaged);
    if (this._resumeCheckTimer !== null) {
      window.clearTimeout(this._resumeCheckTimer);
      this._resumeCheckTimer = null;
    }
  }

  /** Touch device + installed PWA (standalone or manifest fullscreen). */
  private isTouchInstalledPwa(): boolean {
    const isTouch =
      window.matchMedia("(pointer: coarse)").matches ||
      (navigator.maxTouchPoints ?? 0) > 0;
    return (
      isTouch &&
      (window.matchMedia("(display-mode: fullscreen)").matches ||
        window.matchMedia("(display-mode: standalone)").matches)
    );
  }

  /** Called when the browser back button (Android nav bar) is pressed. */
  private onPopstate() {
    log.info(`[ui] back-button pressed`);
    // Cancel the browser-level back navigation by bouncing forward.
    try {
      history.go(1);
    } catch {
      /* ignore */
    }

    // Song play: same as Esc/End (close player). Help: in-help history then tab stack.
    // Otherwise use tab back stack.
    if (!this.canHandleGoBack()) {
      log.info(`[ui] back-button ignored (no in-app back target)`);
      return;
    }
    void this.handleGoBack();
  }

  /** Whether handleGoBack() would do something useful right now. */
  private canHandleGoBack(): boolean {
    const active = callerBuddy.state.getActiveTab();
    if (active?.type === TabType.SongPlay) return true;
    if (active?.type === TabType.Help && this.getHelpView()?.hasHelpHistory()) return true;
    return !!callerBuddy.state.peekBackTarget();
  }

  private getHelpView(): HelpView | null {
    const el = this.renderRoot?.querySelector("help-view");
    return el instanceof HelpView ? el : null;
  }

  /** Refresh menu label ("Full Screen" vs "Exit Full Screen"). OS may exit FS anytime. */
  private onFullscreenChange() {
    log.info(`[fs] change -> ${this.isFullscreenApi() ? "IN" : "OUT"}`);
    this.requestUpdate();
  }

  /** Whether the user preference implies we "should" be in Fullscreen API. */
  private prefersFullscreenApi(): boolean {
    try {
      return sessionStorage.getItem(FS_SESSION_INTENT_KEY) === "1";
    } catch {
      return false;
    }
  }

  /** Called when returning from lock/app switch/navigation away. */
  private onAppReengaged() {
    // Ignore transitions while hidden; we only care when coming back.
    if (document.visibilityState && document.visibilityState !== "visible") return;

    // Debounce: focus + visibilitychange often fire together.
    if (this._resumeCheckTimer !== null) window.clearTimeout(this._resumeCheckTimer);
    this._resumeCheckTimer = window.setTimeout(() => {
      this._resumeCheckTimer = null;
      this.maybePromptResumeFullscreen();
    }, 50);
  }

  private maybePromptResumeFullscreen() {
    // Keep it narrow: only do this on phone-class touch devices running installed PWA.
    if (!this.isTouchInstalledPwa() || !isPhoneLikeTouchDevice()) return;
    if (!this.prefersFullscreenApi()) return;
    if (this.isFullscreenApi()) return;

    // If the user just dismissed this, don't nag immediately.
    const now = Date.now();
    try {
      const last = Number(localStorage.getItem(FS_RESUME_DISMISS_TS_KEY) ?? "0");
      if (Number.isFinite(last) && now - last < 2 * 60_000) return;
    } catch {
      /* ignore */
    }

    log.info(`[fs] reengaged: expected fullscreen, currently OUT -> prompt`);
    this.showFullscreenResumePrompt = true;
    this.requestUpdate();
  }

  /** Whether the Fullscreen API is currently active (distinct from the
   *  manifest "display: fullscreen" mode which hides OS chrome but does
   *  not engage the API). */
  private isFullscreenApi(): boolean {
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
    };
    return !!(document.fullscreenElement ?? doc.webkitFullscreenElement);
  }

  /** @returns Promise settled when the browser has accepted or rejected the request. */
  private requestFullscreenApi(): Promise<void> {
    const el = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void>;
    };
    const requestFS =
      el.requestFullscreen?.bind(el) ?? el.webkitRequestFullscreen?.bind(el);
    log.info(
      `[fs] requestFullscreen called (haveStandard=${!!el.requestFullscreen} ` +
        `haveWebkit=${!!el.webkitRequestFullscreen})`,
    );
    const result = requestFS?.();
    if (result && typeof result.then === "function") {
      return result.then(
        () => log.info(`[fs] requestFullscreen resolved`),
        (err: unknown) => {
          const e = err as { name?: string; message?: string } | null;
          log.warn(
            `[fs] requestFullscreen rejected name=${e?.name} message=${e?.message}`,
          );
        },
      );
    }
    log.info(`[fs] requestFullscreen returned non-promise (legacy webkit)`);
    return Promise.resolve();
  }

  private exitFullscreenApi(): Promise<void> | undefined {
    const doc = document as Document & {
      webkitExitFullscreen?: () => Promise<void>;
    };
    const exitFS =
      document.exitFullscreen?.bind(document) ??
      doc.webkitExitFullscreen?.bind(document);
    log.info(
      `[fs] exitFullscreen called (haveStandard=${!!document.exitFullscreen} ` +
        `haveWebkit=${!!doc.webkitExitFullscreen})`,
    );
    const result = exitFS?.();
    if (result && typeof result.then === "function") {
      return result.then(
        () => log.info(`[fs] exitFullscreen resolved`),
        (err: unknown) => {
          const e = err as { name?: string; message?: string } | null;
          log.warn(
            `[fs] exitFullscreen rejected name=${e?.name} message=${e?.message}`,
          );
        },
      );
    }
    log.info(`[fs] exitFullscreen returned non-promise (legacy webkit)`);
    return undefined;
  }

  private toggleFullscreen() {
    this.showMenu = false;
    const wasIn = this.isFullscreenApi();
    log.info(
      `[ui] menu: ${wasIn ? "Exit Full Screen" : "Full Screen"} ` +
        `(toggle, wasIn=${wasIn})`,
    );
    log.info(`[fs] menu toggle (was ${wasIn ? "IN" : "OUT"})`);
    if (wasIn) {
      try {
        sessionStorage.removeItem(FS_SESSION_INTENT_KEY);
      } catch {
        /* ignore */
      }
      this.exitFullscreenApi();
    } else {
      try {
        sessionStorage.setItem(FS_SESSION_INTENT_KEY, "1");
      } catch {
        /* ignore */
      }
      this.requestFullscreenApi();
    }
  }

  /** Global keyboard shortcuts for tab navigation.
   *  Uses Ctrl+]/[ instead of Ctrl+Tab because browsers reserve Ctrl+Tab
   *  for browser tab switching and never dispatch it to the page. */
  private onKeydown(e: KeyboardEvent) {
    if (this.alertMessage && (e.key === "Enter" || e.key === "Escape")) {
      e.preventDefault();
      this.alertMessage = "";
      return;
    }
    if (this.showResetConfirm && e.key === "Escape") {
      e.preventDefault();
      this.cancelResetCallerBuddy();
      return;
    }
    const inInput =
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLTextAreaElement ||
      e.target instanceof HTMLSelectElement;
    if (inInput) return;

    const { tabs, activeTabId } = callerBuddy.state;
    if (tabs.length === 0) return;

    // Ctrl+< or Ctrl+, (back) and Ctrl+> or Ctrl+. (forward).
    const isBack =
      (e.ctrlKey && e.key === "<") ||
      (e.ctrlKey && e.key === ",") ||
      (e.ctrlKey && e.shiftKey && e.code === "Comma");
    const isForward =
      (e.ctrlKey && e.key === ">") ||
      (e.ctrlKey && e.key === ".") ||
      (e.ctrlKey && e.shiftKey && e.code === "Period");
    if (isBack) {
      log.info(`[ui] key Ctrl+< (back)`);
      e.preventDefault();
      void this.handleGoBack();
      return;
    }
    if (isForward) {
      log.info(`[ui] key Ctrl+> (forward)`);
      e.preventDefault();
      void this.handleGoForward();
      return;
    }
    if (e.ctrlKey && e.key === "]") {
      log.info(`[ui] key Ctrl+] (next tab)`);
      e.preventDefault();
      void this.activateAdjacentTab(tabs, activeTabId, "next");
      return;
    }
    if (e.ctrlKey && e.key === "[") {
      log.info(`[ui] key Ctrl+[ (prev tab)`);
      e.preventDefault();
      void this.activateAdjacentTab(tabs, activeTabId, "prev");
      return;
    }
  }

  private async handleGoBack() {
    const active = callerBuddy.state.getActiveTab();
    if (active?.type === TabType.SongPlay) {
      await callerBuddy.closeSongPlay();
      return;
    }
    // Help: unwind in-help hyperlink history before leaving the Help tab.
    if (active?.type === TabType.Help) {
      const help = this.getHelpView();
      if (help?.goBack()) return;
      return;
    }
    callerBuddy.state.goBack();
  }

  private async handleGoForward() {
    const active = callerBuddy.state.getActiveTab();
    const targetId = callerBuddy.state.peekForwardTarget();
    if (
      active?.type === TabType.SongPlay &&
      targetId &&
      targetId !== callerBuddy.state.activeTabId
    ) {
      const ok = await callerBuddy.runSongPlayUnsavedGuard();
      if (!ok) return;
    }
    callerBuddy.state.goForward();
  }

  /** Ctrl+] / Ctrl+[ : switch tab with unsaved-lyrics guard when leaving song play. */
  private async activateAdjacentTab(
    tabs: { id: string }[],
    activeTabId: string,
    dir: "next" | "prev",
  ) {
    const idx = tabs.findIndex((t) => t.id === activeTabId);
    const nextIdx =
      dir === "next"
        ? idx < 0
          ? 0
          : (idx + 1) % tabs.length
        : idx <= 0
          ? tabs.length - 1
          : idx - 1;
    const nextId = tabs[nextIdx].id;
    const active = callerBuddy.state.getActiveTab();
    if (active?.type === TabType.SongPlay && nextId !== activeTabId) {
      const ok = await callerBuddy.runSongPlayUnsavedGuard();
      if (!ok) return;
    }
    callerBuddy.state.activateTab(nextId);
  }

  private onStateChanged = () => {
    this.requestUpdate();
  };

  protected override updated(changed: PropertyValues<this>): void {
    super.updated(changed);
    const pending = callerBuddy.state.demoOfferPending;
    if (pending && !this._prevDemoOfferPending) {
      this.tryFocusDemoOfferPrimary();
    }
    this._prevDemoOfferPending = pending;
  }

  /** Focus "Add demo songs" so pressing Enter activates it immediately. */
  private tryFocusDemoOfferPrimary() {
    queueMicrotask(() => {
      const btn = this.renderRoot.querySelector(
        ".demo-offer-modal .fs-startup-primary",
      ) as HTMLButtonElement | null;
      if (btn && !btn.disabled) btn.focus();
    });
  }

  render() {
    const { tabs, activeTabId } = callerBuddy.state;
    const activeTab = callerBuddy.state.getActiveTab();
    const readOnly = !!callerBuddy.state.rootHandle && !callerBuddy.state.isWriter;

    return html`
      <div class="shell">
        <header class="top-bar ${readOnly ? "read-only" : ""}">
          <cb-tab-bar
            .tabs=${tabs}
            .activeTabId=${activeTabId}
            @tab-activate=${this.onTabActivate}
            @tab-close=${this.onTabClose}
          ></cb-tab-bar>
          <div class="global-controls">
            ${callerBuddy.state.rootHandle
              ? html`
                  <div class="writer-btn" role="group" aria-label="Read-write status">
                    <button
                      type="button"
                      class="writer-btn-main"
                      title=${readOnly
                        ? "This device is read-only. Click to become the writer."
                        : "This device is the writer. Click to rename it."}
                      @click=${this.openWriterDialog}
                    >
                      ${readOnly ? "ReadOnly" : "ReadWrite"}
                    </button>
                    <button
                      type="button"
                      class="writer-btn-help"
                      title="Help: read-write and read-only devices"
                      aria-label="Help: read-write and read-only devices"
                      @click=${() => openHelpSection("read-write-and-read-only-devices")}
                    >
                      ?
                    </button>
                  </div>
                `
              : nothing}
            <button
              type="button"
              class="menu-btn"
              title="Menu"
              aria-label="Menu"
              @click=${this.toggleMenu}
              aria-haspopup="true"
              aria-expanded="${this.showMenu}"
            >
              ☰
            </button>
          </div>
        </header>
        <main class="content">
          ${/* PlaylistPlay, SongPlay, and Help are keep-alive (hidden when inactive) so
              timers / playback / lyrics editor / help scroll position survive tab switches
              (e.g. Markdown Help). Presence is gated on the tab in AppState — when that
              tab is closed, the pane unmounts. Other tabs use create/destroy on switch. */
            ''}
          ${tabs.some((t) => t.type === TabType.PlaylistPlay)
            ? html`<div class="keep-alive-pane"
                ?hidden=${activeTab?.type !== TabType.PlaylistPlay}>
                <playlist-play .active=${activeTab?.type === TabType.PlaylistPlay}></playlist-play>
              </div>`
            : nothing}
          ${tabs.some((t) => t.type === TabType.SongPlay)
            ? html`<div class="keep-alive-pane"
                ?hidden=${activeTab?.type !== TabType.SongPlay}>
                <song-play .active=${activeTab?.type === TabType.SongPlay}></song-play>
              </div>`
            : nothing}
          ${tabs.some((t) => t.type === TabType.Help)
            ? html`<div class="keep-alive-pane"
                ?hidden=${activeTab?.type !== TabType.Help}>
                <help-view
                  .sectionId=${(tabs.find((t) => t.type === TabType.Help)?.data as
                    | { sectionId?: string }
                    | undefined)?.sectionId ?? ""}
                  .sectionNavToken=${(tabs.find((t) => t.type === TabType.Help)?.data as
                    | { sectionNavToken?: number }
                    | undefined)?.sectionNavToken ?? 0}
                  .active=${activeTab?.type === TabType.Help}
                ></help-view>
              </div>`
            : nothing}
          ${activeTab &&
          activeTab.type !== TabType.PlaylistPlay &&
          activeTab.type !== TabType.SongPlay &&
          activeTab.type !== TabType.Help
            ? this.renderTab(activeTab)
            : nothing}
          ${!activeTab ? this.renderEmpty() : nothing}
        </main>
        ${this.showMenu ? this.renderMenu() : nothing}
        ${callerBuddy.state.demoOfferPending
          ? this.renderDemoOfferPrompt()
          : nothing}
        ${this.showFullscreenResumePrompt
          ? this.renderFullscreenResumePrompt()
          : nothing}
        ${this.showLogs ? this.renderLogModal() : nothing}
        ${this.showResetConfirm ? this.renderResetConfirm() : nothing}
        ${this.showWriterDialog
          ? html`<cb-writer-dialog
              @close=${() => (this.showWriterDialog = false)}
            ></cb-writer-dialog>`
          : nothing}
        ${this.showStorageRecovery
          ? renderSiteDataRecoveryDialog(() => {
              this.showStorageRecovery = false;
            })
          : nothing}
        ${renderAlertDialog(this.alertMessage, () => {
          this.alertMessage = "";
        })}
      </div>
    `;
  }

  private onFullscreenResumeYes() {
    log.info(`[ui] fs-resume: Enter full screen`);
    this.showFullscreenResumePrompt = false;
    this.requestFullscreenApi();
  }

  private onFullscreenResumeNo() {
    log.info(`[ui] fs-resume: Not now`);
    this.showFullscreenResumePrompt = false;
    try {
      localStorage.setItem(FS_RESUME_DISMISS_TS_KEY, String(Date.now()));
    } catch {
      /* ignore */
    }
  }

  private renderFullscreenResumePrompt() {
    return html`
      <div
        class="fs-startup-overlay fs-resume-overlay cb-modal-overlay"
        @click=${this.onFullscreenResumeNo}
      ></div>
      <div
        class="fs-startup-modal fs-resume-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="fs-resume-title"
        @click=${(e: Event) => e.stopPropagation()}
      >
        <h2 id="fs-resume-title" class="fs-startup-title">
          Full screen ended
        </h2>
        <p class="fs-startup-body">
          Your device left full screen while CallerBuddy was in the background.
          Re-enter full screen?
        </p>
        <div class="fs-startup-actions">
          <button
            type="button"
            class="fs-startup-primary"
            autofocus
            @click=${this.onFullscreenResumeYes}
          >
            Re-enter full screen
          </button>
          <button
            type="button"
            class="fs-startup-secondary"
            @click=${this.onFullscreenResumeNo}
          >
            Not now
          </button>
        </div>
      </div>
    `;
  }

  private renderDemoOfferPrompt() {
    return html`
      <div
        class="fs-startup-overlay cb-modal-overlay"
        @click=${() => {
          if (!this.demoInstallInProgress) this.onDemoOfferNo();
        }}
      ></div>
      <div
        class="fs-startup-modal demo-offer-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="demo-offer-title"
        @click=${(e: Event) => e.stopPropagation()}
      >
        <h2 id="demo-offer-title" class="fs-startup-title">
          Add demo songs?
        </h2>
        <p class="fs-startup-body">
          You need some songs to properly experience CallerBuddy's
          user interface. CallerBuddy can Add two 
          <strong>free</strong> demo songs for this purpose.  
        </p>
        ${this.demoInstallError
          ? html`<p class="demo-offer-error" role="alert">${this.demoInstallError}</p>`
          : nothing}
        <div class="fs-startup-actions">
          <button
            type="button"
            class="fs-startup-primary"
            ?disabled=${this.demoInstallInProgress}
            @click=${() => void this.onDemoOfferYes()}
          >
            ${this.demoInstallInProgress ? "Downloading…" : "Add demo songs"}
          </button>
          <button
            type="button"
            class="fs-startup-secondary"
            ?disabled=${this.demoInstallInProgress}
            @click=${this.onDemoOfferNo}
          >
            No thanks
          </button>
        </div>
      </div>
    `;
  }

  private onDemoOfferNo = () => {
    this.demoInstallError = "";
    callerBuddy.dismissDemoOffer();
  };

  private async onDemoOfferYes() {
    this.demoInstallError = "";
    this.demoInstallInProgress = true;
    try {
      await callerBuddy.acceptDemoOffer();
    } catch (err) {
      this.demoInstallError =
        err instanceof Error ? err.message : "Could not download demo songs.";
    } finally {
      this.demoInstallInProgress = false;
    }
  }

  /** Render the content for a non-keep-alive tab.
   *  PlaylistPlay, SongPlay, and Help are excluded — they use keep-alive panes above. */
  private renderTab(tab: TabInfo) {
    switch (tab.type) {
      case TabType.Welcome:
        return html`<welcome-view></welcome-view>`;
      case TabType.PlaylistEditor: {
        const data = tab.data as EditorTabData | undefined;
        return html`<playlist-editor
          .dirHandle=${data?.dirHandle ?? null}
          .editorClosable=${tab.closable}
          .tabId=${tab.id}
        ></playlist-editor>`;
      }
      case TabType.SongOnboard:
        return html`<song-onboard></song-onboard>`;
      case TabType.BulkImport:
        return html`<bulk-import></bulk-import>`;
      case TabType.SongHistory:
        return html`<song-history-view></song-history-view>`;
      default:
        return html`<p>Unknown tab type</p>`;
    }
  }

  private renderEmpty() {
    return html`
      <div class="empty">
        <p>No tabs open. Use the menu to get started.</p>
      </div>
    `;
  }

  private renderMenu() {
    const canUseEditorFolder = callerBuddy.state.importTargetDir() !== null;
    const hasRoot = callerBuddy.state.rootHandle !== null;
    return html`
      <div class="menu-overlay" @click=${this.closeMenu}></div>
      <div class="menu" role="menu">
        <button
          class="menu-item"
          role="menuitem"
          title="Keeps song data. Clears settings and resets to first launch state"
          @click=${this.onResetCallerBuddy}
        >
          Reset CallerBuddy
        </button>
        <button
          class="menu-item"
          role="menuitem"
          ?disabled=${!canUseEditorFolder}
          title=${canUseEditorFolder
            ? "Import into this playlist editor folder"
            : "Switch to a playlist editor to import songs into that folder"}
          @click=${this.onImportSongZip}
        >
          Import Song from ZIP…
        </button>
        <button
          class="menu-item"
          role="menuitem"
          ?disabled=${!canUseEditorFolder}
          title=${canUseEditorFolder
            ? "Import into this playlist editor folder"
            : "Switch to a playlist editor to import songs into that folder"}
          @click=${this.onImportSongFolder}
        >
          Import Song from Folder…
        </button>
        <button
          class="menu-item"
          role="menuitem"
          ?disabled=${!canUseEditorFolder}
          title=${canUseEditorFolder
            ? "Import every song in a folder into this playlist editor folder"
            : "Switch to a playlist editor to import songs into that folder"}
          @click=${this.onBulkImport}
        >
          Bulk Import…
        </button>
        <button
          class="menu-item"
          role="menuitem"
          ?disabled=${!canUseEditorFolder}
          title=${canUseEditorFolder
            ? "Create a subfolder in this playlist editor folder"
            : "Switch to a playlist editor to create a folder there"}
          @click=${this.onCreateFolder}
        >
          Create Folder…
        </button>
        <button
          class="menu-item"
          role="menuitem"
          ?disabled=${!hasRoot}
          title=${hasRoot
            ? "Show songs you have played, newest first"
            : "Choose a CallerBuddy folder before viewing song history"}
          @click=${this.onSongHistory}
        >
          Song History
        </button>
        <button class="menu-item" role="menuitem" @click=${this.toggleFullscreen}>
          ${this.isFullscreenApi() ? "Exit Full Screen" : "Full Screen"}
        </button>
        <button
          class="menu-item"
          role="menuitem"
          title="Increase lyrics text size by ~10%. (Alt++)"
          @click=${this.onLyricsLarger}
        >
          Lyrics larger (Alt++)
        </button>
        <button
          class="menu-item"
          role="menuitem"
          title="Decrease lyrics text size by ~10%. (Alt+−)"
          @click=${this.onLyricsSmaller}
        >
          Lyrics smaller (Alt+-)
        </button>
        <hr />
        <button class="menu-item" role="menuitem" @click=${this.onHelp}
          title="Open help documentation with walkthroughs and keyboard shortcuts">
          Help
        </button>
        <button class="menu-item" role="menuitem" @click=${this.onHelpInstallingAsApp}
          title="How to install CallerBuddy as an app outside the browser">
          Help Installing As App
        </button>
        <button class="menu-item" role="menuitem" @click=${this.onHelpWithCloudStorage}
          title="How to keep your songs in cloud storage">
          Help with Cloud Storage
        </button>
        <button class="menu-item" role="menuitem" @click=${this.onHelpRunningOffline}
          title="How to run CallerBuddy without a network connection">
          Help Running Offline
        </button>
        <button class="menu-item" role="menuitem" @click=${this.onHelpImportingSongs}
          title="How to import songs into CallerBuddy">
          Help Adding Songs
        </button>
        <button class="menu-item" role="menuitem" @click=${this.onHelpKeyboardShortcuts}
          title="Keyboard shortcuts reference">
          Help Keyboard Shortcuts
        </button>
        <hr />
        <button class="menu-item" role="menuitem" @click=${this.onShowLogs}
          title="Show recent diagnostic log lines">
          Show Logs
        </button>
        <hr />
        <div class="menu-item version" role="menuitem">
          CallerBuddy v${formatMenuVersion(APP_VERSION)}
        </div>
      </div>
    `;
  }

  private onLyricsLarger = async () => {
    const next = await bumpLyricsScale(1.1);
    log.info(`[ui] menu: Lyrics larger scale=${next.toFixed(3)}`);
    this.showMenu = false;
  };

  private onLyricsSmaller = async () => {
    const next = await bumpLyricsScale(0.9);
    log.info(`[ui] menu: Lyrics smaller scale=${next.toFixed(3)}`);
    this.showMenu = false;
  };

  private renderLogModal() {
    const lines = getRecentLogs();
    const text = lines.join("\n");
    return html`
      <div class="log-overlay" @click=${this.closeLogs}></div>
      <div class="log-modal" role="dialog" aria-label="Recent logs"
           @click=${(e: Event) => e.stopPropagation()}>
        <header class="log-header">
          <span class="log-title">Logs (${lines.length})</span>
          <span class="log-status">${this.logCopyStatus}</span>
          <button class="log-btn" @click=${this.copyLogs} title="Copy all logs to clipboard">
            Copy
          </button>
          <button class="log-btn" @click=${this.clearLogs} title="Clear log buffer">
            Clear
          </button>
          <button class="log-btn" @click=${this.closeLogs} title="Close log viewer">
            Close
          </button>
        </header>
        <pre class="log-body">${text || "(no logs yet)"}</pre>
      </div>
    `;
  }

  private onShowLogs() {
    log.info(`[ui] menu: Show Logs`);
    this.showMenu = false;
    this.logCopyStatus = "";
    this.showLogs = true;
  }

  private closeLogs() {
    log.info(`[ui] logs: close`);
    this.showLogs = false;
  }

  private async copyLogs() {
    log.info(`[ui] logs: copy`);
    const text = getRecentLogs().join("\n");
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        this.logCopyStatus = "Copied!";
      } else {
        // Fallback for environments without async clipboard support.
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        this.logCopyStatus = "Copied!";
      }
    } catch {
      this.logCopyStatus = "Copy failed";
    }
    setTimeout(() => {
      this.logCopyStatus = "";
    }, 2000);
  }

  private clearLogs() {
    log.info(`[ui] logs: clear`);
    clearRecentLogs();
    this.logCopyStatus = "Cleared";
    this.requestUpdate();
    setTimeout(() => {
      this.logCopyStatus = "";
    }, 1500);
  }

  // -- event handlers -------------------------------------------------------

  private async onTabActivate(e: CustomEvent<{ id: string }>) {
    const id = e.detail.id;
    log.info(`[ui] tab-activate id=${id}`);
    const active = callerBuddy.state.getActiveTab();
    if (active?.type === TabType.SongPlay && id !== active.id) {
      const ok = await callerBuddy.runSongPlayUnsavedGuard();
      if (!ok) return;
    }
    callerBuddy.state.activateTab(id);
  }

  private async onTabClose(e: CustomEvent<{ id: string }>) {
    log.info(`[ui] tab-close id=${e.detail.id}`);
    const tab = callerBuddy.state.tabs.find((t) => t.id === e.detail.id);
    if (!tab) return;
    if (tab.type === TabType.SongPlay) {
      callerBuddy.closeSongPlay();
      return;
    }
    if (await callerBuddy.state.isRootEditorTab(tab.id)) return;
    callerBuddy.state.closeTab(e.detail.id);
  }

  private toggleMenu() {
    this.showMenu = !this.showMenu;
    log.info(`[ui] menu ${this.showMenu ? "open" : "close"} (hamburger)`);
  }

  private closeMenu() {
    log.info(`[ui] menu close (overlay click)`);
    this.showMenu = false;
  }

  private openWriterDialog() {
    log.info(`[ui] writer button (${callerBuddy.state.isWriter ? "ReadWrite" : "ReadOnly"})`);
    this.showMenu = false;
    this.showWriterDialog = true;
  }

  private onResetCallerBuddy() {
    log.info(`[ui] menu: Reset CallerBuddy`);
    this.showMenu = false;
    this.showResetConfirm = true;
  }

  private cancelResetCallerBuddy() {
    if (this.resetInProgress) return;
    this.showResetConfirm = false;
  }

  private async confirmResetCallerBuddy() {
    if (this.resetInProgress) return;
    this.resetInProgress = true;
    log.info(`[ui] reset confirm: Reset CallerBuddy`);
    try {
      const result = await resetCallerBuddyBrowserState();
      if (result === "needs-manual") {
        this.finishResetNeedsManual();
      }
    } catch (err) {
      log.warn("Reset CallerBuddy failed:", err);
      this.finishResetNeedsManual();
    }
  }

  private finishResetNeedsManual() {
    this.resetInProgress = false;
    this.showResetConfirm = false;
    this.showStorageRecovery = true;
  }

  private renderResetConfirm() {
    return html`
      <div
        class="fs-startup-overlay cb-modal-overlay"
        @click=${this.cancelResetCallerBuddy}
      ></div>
      <div
        class="fs-startup-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="reset-confirm-title"
        @click=${(e: Event) => e.stopPropagation()}
      >
        <h2 id="reset-confirm-title" class="fs-startup-title">Reset CallerBuddy?</h2>
        <p class="fs-startup-body">
          This clears this device's CallerBuddy state (playlist, window sizes,
          device name) and the saved folder connection. Nothing in the
          CallerBuddySongs folder is changed.
          You will need to choose or reconnect a folder after reset.
        </p>
        <div class="fs-startup-actions">
          <button
            type="button"
            class="fs-startup-danger"
            ?disabled=${this.resetInProgress}
            @click=${() => void this.confirmResetCallerBuddy()}
          >
            ${this.resetInProgress ? "Resetting…" : "Reset CallerBuddy"}
          </button>
          <button
            type="button"
            class="fs-startup-secondary"
            ?disabled=${this.resetInProgress}
            @click=${this.cancelResetCallerBuddy}
          >
            Cancel
          </button>
        </div>
      </div>
    `;
  }

  /** True when another import can start; alerts if a Song Onboard tab is already open. */
  private assertNoOpenOnboard(): boolean {
    if (callerBuddy.state.tabs.some((t) => t.type === TabType.SongOnboard)) {
      this.alertMessage =
        "Please complete or cancel the current song import before starting a new one.";
      return false;
    }
    return true;
  }

  private async onImportSongZip() {
    log.info(`[ui] menu: Import Song from ZIP`);
    this.showMenu = false;
    if (!callerBuddy.state.importTargetDir()) return;
    if (!this.assertNoOpenOnboard()) return;
    try {
      const [fileHandle] = await window.showOpenFilePicker({
        types: [
          {
            description: "ZIP archives",
            accept: { "application/zip": [".zip"] },
          },
        ],
        multiple: false,
      });
      const file = await fileHandle.getFile();
      await callerBuddy.openSongOnboard(file);
    } catch {
      // user cancelled or picker unavailable
    }
  }

  private onCreateFolder() {
    log.info(`[ui] menu: Create Folder`);
    this.showMenu = false;
    if (!callerBuddy.state.importTargetDir()) return;
    const editor = this.renderRoot.querySelector("playlist-editor") as PlaylistEditor | null;
    editor?.openCreateFolderDialog();
  }

  private async onImportSongFolder() {
    log.info(`[ui] menu: Import Song from Folder`);
    this.showMenu = false;
    if (!callerBuddy.state.importTargetDir()) return;
    if (!this.assertNoOpenOnboard()) return;
    try {
      const dirHandle = await window.showDirectoryPicker({
        id: DIR_PICKER_IMPORT_ID,
        mode: "read",
      });
      await callerBuddy.openSongOnboardFromFolder(dirHandle);
    } catch {
      // user cancelled or picker unavailable
    }
  }

  private async onBulkImport() {
    log.info(`[ui] menu: Bulk Import`);
    this.showMenu = false;
    if (!callerBuddy.state.importTargetDir()) return;
    if (callerBuddy.state.tabs.some((t) => t.type === TabType.BulkImport)) {
      this.alertMessage =
        "Please complete or cancel the current bulk import before starting a new one.";
      return;
    }
    let dirHandle: FileSystemDirectoryHandle;
    try {
      dirHandle = await window.showDirectoryPicker({
        id: DIR_PICKER_IMPORT_ID,
        mode: "read",
      });
    } catch {
      return; // user cancelled or picker unavailable
    }
    try {
      await callerBuddy.openBulkImport(dirHandle);
    } catch (err) {
      log.warn("Bulk import: could not read folder:", err);
      this.alertMessage = `Could not read "${dirHandle.name}": ${formatUnknownError(err)}`;
    }
  }

  private onSongHistory() {
    log.info(`[ui] menu: Song History`);
    this.showMenu = false;
    if (!callerBuddy.state.rootHandle) return;
    callerBuddy.state.openSingletonTab(TabType.SongHistory, "Song History", true);
  }

  private onHelp() {
    log.info(`[ui] menu: Help`);
    this.showMenu = false;
    callerBuddy.state.openSingletonTab(TabType.Help, "Help", true, {
      sectionId: "welcome-to-callerbuddy",
    });
  }

  private onHelpInstallingAsApp() {
    log.info(`[ui] menu: Help Installing As App`);
    this.showMenu = false;
    callerBuddy.state.openSingletonTab(TabType.Help, "Help", true, {
      sectionId: "running-callerbuddy-outside-the-browser",
    });
  }

  private onHelpWithCloudStorage() {
    log.info(`[ui] menu: Help with Cloud Storage`);
    this.showMenu = false;
    callerBuddy.state.openSingletonTab(TabType.Help, "Help", true, {
      sectionId: "cloud-storage-for-your-songs",
    });
  }

  private onHelpRunningOffline() {
    log.info(`[ui] menu: Help Running Offline`);
    this.showMenu = false;
    callerBuddy.state.openSingletonTab(TabType.Help, "Help", true, {
      sectionId: "offline-callerbuddy",
    });
  }

  private onHelpImportingSongs() {
    log.info(`[ui] menu: Help Adding Songs`);
    this.showMenu = false;
    callerBuddy.state.openSingletonTab(TabType.Help, "Help", true, {
      sectionId: "adding-songs-to-callerbuddy",
    });
  }

  private onHelpKeyboardShortcuts() {
    log.info(`[ui] menu: Help Keyboard Shortcuts`);
    this.showMenu = false;
    callerBuddy.state.openSingletonTab(TabType.Help, "Help", true, {
      sectionId: "keyboard-shortcuts",
    });
  }

  static styles = [
    modalOverlayStyles,
    alertDialogStyles,
    css`
    :host {
      display: block;
      height: 100vh;
      height: 100dvh;
      width: 100vw;
      box-sizing: border-box;
      overflow: hidden;
    }

    .shell {
      display: flex;
      flex-direction: column;
      height: 100%;
      background: var(--cb-bg);
      color: var(--cb-fg);
      font-family: system-ui, -apple-system, sans-serif;
    }

    .top-bar {
      display: flex;
      align-items: stretch;
      background: var(--cb-tab-bar-bg);
      border-bottom: 1px solid var(--cb-border);
      /* Stack above <main class="content"> so the hamburger menu (and overlay)
       * are not painted underneath tab body — later siblings win when z-index ties. */
      position: relative;
      z-index: 20;
      flex-shrink: 0;
    }

    /* Read-only device: the whole bar (including the tab strip) turns yellow. */
    .top-bar.read-only {
      --cb-tab-bar-bg: var(--cb-read-only-bar-bg);
    }

    cb-tab-bar {
      flex: 1;
      min-width: 0;
    }

    /* Label and its help share one border. Height stays inside the tab bar. */
    .writer-btn {
      display: inline-flex;
      align-items: center;
      height: 1.7rem;
      border: 1px solid var(--cb-border-strong);
      border-radius: 4px;
      color: var(--cb-fg);
      flex-shrink: 0;
      box-sizing: border-box;
    }

    .writer-btn-main,
    .writer-btn-help {
      background: none;
      border: none;
      color: inherit;
      font-family: inherit;
      cursor: pointer;
      padding: 0;
    }

    .writer-btn-main {
      font-size: 0.8rem;
      padding: 0 0.45rem;
      height: 100%;
    }

    .writer-btn-help {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.05rem;
      height: 1.05rem;
      margin-right: 0.3rem;
      font-size: 0.68rem;
      font-weight: 700;
      line-height: 1;
      border-radius: 50%;
      border: 1px solid var(--cb-accent);
      color: var(--cb-accent);
    }

    .writer-btn-help:hover {
      border-color: var(--cb-accent-hover);
      color: var(--cb-accent-hover);
    }

    .top-bar.read-only .writer-btn {
      border-color: var(--cb-fg);
    }

    .top-bar.read-only .writer-btn-main {
      font-weight: 600;
    }

    .global-controls {
      position: relative;
      display: flex;
      align-items: center;
      padding: 0 8px;
      flex-shrink: 0;
      z-index: 1;
    }

    .menu-btn {
      background: none;
      border: none;
      color: var(--cb-fg);
      font-size: 1.2rem;
      cursor: pointer;
      padding: 4px 8px;
      border-radius: 4px;
      flex-shrink: 0;
      position: relative;
      z-index: 2;
    }

    .menu-btn:hover {
      background: var(--cb-hover);
    }

    /* Rendered after <main> so stacking is never under tab body; blocks clicks below. */
    .menu-overlay {
      position: fixed;
      inset: 0;
      z-index: 5000;
      background: transparent;
    }

    .menu {
      position: fixed;
      top: calc(env(safe-area-inset-top, 0px) + 2.75rem);
      right: max(8px, env(safe-area-inset-right, 0px));
      background: var(--cb-menu-bg);
      border: 1px solid var(--cb-border);
      border-radius: 6px;
      box-shadow: 0 4px 16px var(--cb-shadow);
      z-index: 5001;
      min-width: 220px;
      padding: 4px 0;
    }

    .menu-item {
      display: block;
      width: 100%;
      padding: 8px 16px;
      text-align: left;
      background: none;
      border: none;
      color: var(--cb-fg);
      font-size: 0.9rem;
      cursor: pointer;
      white-space: nowrap;
    }

    .menu-item:hover:not(:disabled) {
      background: var(--cb-accent);
      color: var(--cb-fg-on-accent);
    }

    .menu-item:disabled {
      color: var(--cb-fg-tertiary);
      cursor: default;
      opacity: 0.55;
    }

    .menu-item.version {
      color: var(--cb-fg-tertiary);
      font-size: 0.8rem;
      cursor: default;
    }

    .menu-item.version:hover {
      background: none;
      color: var(--cb-fg-tertiary);
    }

    .menu hr {
      border: none;
      border-top: 1px solid var(--cb-border);
      margin: 4px 0;
    }

    .content {
      flex: 1;
      min-height: 0;
      overflow: auto;
      position: relative;
      z-index: 0;
    }

    /* PlaylistPlay / SongPlay / Help are kept alive across tab switches so timers,
       playback, the lyrics editor, and help scroll position survive (e.g. Markdown Help).
       Hidden via [hidden] when not active. */
    .keep-alive-pane {
      height: 100%;
    }

    .keep-alive-pane[hidden] {
      display: none;
    }

    .empty {
      display: flex;
      align-items: center;
      justify-content: center;
      height: 100%;
      color: var(--cb-fg-tertiary);
    }

    /* ── Startup fullscreen prompt (above tabs & menu) ───────────────── */
    .fs-startup-modal {
      position: fixed;
      left: 50%;
      top: 50%;
      transform: translate(-50%, -50%);
      width: min(92vw, 22rem);
      max-height: min(85vh, 24rem);
      overflow: auto;
      box-sizing: border-box;
      padding: 1.25rem 1.35rem;
      background: var(--cb-bg);
      color: var(--cb-fg);
      border: 1px solid var(--cb-border);
      border-radius: 10px;
      box-shadow: 0 12px 40px var(--cb-shadow);
      z-index: 2101;
    }

    .fs-startup-title {
      margin: 0 0 0.75rem;
      font-size: 1.15rem;
      font-weight: 600;
    }

    .fs-startup-body {
      margin: 0 0 1.1rem;
      font-size: 0.95rem;
      line-height: 1.5;
      color: var(--cb-fg);
    }

    .demo-offer-error {
      margin: -0.5rem 0 1rem;
      font-size: 0.9rem;
      line-height: 1.4;
      color: var(--cb-danger, #c0392b);
    }

    .fs-startup-actions {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }

    .fs-startup-primary {
      border-radius: 8px;
      border: 1px solid transparent;
      padding: 0.65em 1em;
      font-size: 1rem;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
      background: var(--cb-accent);
      color: var(--cb-fg-on-accent);
    }

    .fs-startup-danger {
      border-radius: 8px;
      border: 1px solid transparent;
      padding: 0.65em 1em;
      font-size: 1rem;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
      background: var(--cb-error);
      color: var(--cb-fg-on-accent);
    }

    .fs-startup-primary:disabled,
    .fs-startup-danger:disabled,
    .fs-startup-secondary:disabled {
      opacity: 0.65;
      cursor: default;
    }

    .fs-startup-secondary {
      border-radius: 8px;
      padding: 0.55em 1em;
      font-size: 0.95rem;
      font-family: inherit;
      cursor: pointer;
      background: var(--cb-btn-bg);
      color: var(--cb-fg);
      border: 1px solid var(--cb-btn-border);
    }

    .fs-resume-overlay {
      z-index: 2140;
    }

    .fs-resume-modal {
      z-index: 2141;
    }

    /* ── In-app log viewer ───────────────────────────────────────────── */
    .log-overlay {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.5);
      z-index: 2000;
    }

    .log-modal {
      position: fixed;
      inset: 4% 4%;
      display: flex;
      flex-direction: column;
      background: var(--cb-bg);
      color: var(--cb-fg);
      border: 1px solid var(--cb-border);
      border-radius: 8px;
      box-shadow: 0 8px 32px var(--cb-shadow);
      z-index: 2001;
      overflow: hidden;
    }

    .log-header {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
      background: var(--cb-tab-bar-bg);
      border-bottom: 1px solid var(--cb-border);
      flex-wrap: wrap;
    }

    .log-title {
      font-weight: 600;
      flex: 1;
      min-width: 0;
    }

    .log-status {
      color: var(--cb-success);
      font-size: 0.85rem;
      min-width: 0;
    }

    .log-btn {
      background: var(--cb-btn-bg);
      color: var(--cb-fg);
      border: 1px solid var(--cb-btn-border);
      border-radius: 4px;
      padding: 6px 12px;
      font-size: 0.9rem;
      cursor: pointer;
    }

    .log-btn:hover {
      background: var(--cb-btn-bg-hover);
    }

    .log-body {
      flex: 1;
      margin: 0;
      padding: 12px;
      overflow: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.78rem;
      line-height: 1.4;
      white-space: pre-wrap;
      word-break: break-word;
      background: var(--cb-panel-bg);
    }
  `,
  ];
}

declare global {
  interface HTMLElementTagNameMap {
    "app-shell": AppShell;
  }
}
