/**
 * Save / restore dialog for playlist files in CallerBuddyRoot/playlists.
 *
 * Deliberately not a file picker: save only asks for a name, and restore only
 * lists the playlists folder, so files never land outside CallerBuddySongs.
 *
 * Fires `close` (detail: { message?: string }) when done; the host shows
 * `message` (e.g. songs that could not be found) in its alert dialog.
 */

import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { callerBuddy, type SavedPlaylistInfo } from "../caller-buddy.js";
import { ctxHelpBtnStyles, modalOverlayStyles } from "../styles/chrome.js";
import { log } from "../services/logger.js";
import { formatUnknownError } from "../utils/format.js";
import { openHelpSection } from "../utils/ui-help.js";
import {
  defaultPlaylistFileName,
  findPlaylistName,
  playlistFileNameError,
} from "../utils/playlist-file.js";

export type PlaylistFileDialogMode = "save" | "restore";

export interface PlaylistFileDialogCloseDetail {
  message?: string;
}

/** Missing songs listed by name in the restore report; the rest are counted. */
const MAX_MISSING_LISTED = 8;

@customElement("playlist-file-dialog")
export class PlaylistFileDialog extends LitElement {
  @property({ type: String }) mode: PlaylistFileDialogMode = "save";

  @state() private name = "";
  @state() private error = "";
  @state() private busy = false;
  /** Save: existing file the user must agree to replace. */
  @state() private overwriteName: string | null = null;
  /** Restore: saved playlists, or null while loading. */
  @state() private playlists: SavedPlaylistInfo[] | null = null;
  @state() private selected: string | null = null;
  /** Restore: playlist pending delete confirmation. */
  @state() private deleteTarget: string | null = null;

  private _boundKeydown = (e: KeyboardEvent) => this.onKeydown(e);

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener("keydown", this._boundKeydown);
    if (this.mode === "save") {
      this.name = defaultPlaylistFileName(new Date());
    } else {
      void this.loadPlaylists();
    }
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener("keydown", this._boundKeydown);
  }

  protected firstUpdated() {
    if (this.mode !== "save") return;
    const input = this.renderRoot.querySelector("input") as HTMLInputElement | null;
    input?.focus();
    input?.select();
  }

  private close(message?: string) {
    this.dispatchEvent(
      new CustomEvent<PlaylistFileDialogCloseDetail>("close", { detail: { message } }),
    );
  }

  private openHelp() {
    this.close();
    openHelpSection("saving-and-restoring-playlists");
  }

  private onKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      if (this.busy) return;
      if (this.deleteTarget) this.deleteTarget = null;
      else if (this.overwriteName) this.overwriteName = null;
      else this.close();
      return;
    }
    if (this.mode !== "restore" || this.deleteTarget || this.busy) return;
    const list = this.playlists ?? [];
    if (list.length === 0) return;

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const idx = list.findIndex((p) => p.name === this.selected);
      const next =
        idx < 0 ? 0 : Math.min(list.length - 1, Math.max(0, idx + (e.key === "ArrowDown" ? 1 : -1)));
      this.selected = list[next].name;
      this.focusSelectedRow();
      return;
    }
    if (e.key === "Enter" && this.selected) {
      const onOtherButton = e
        .composedPath()
        .some((n) => n instanceof HTMLButtonElement && !n.classList.contains("pl-row"));
      if (onOtherButton) return;
      e.preventDefault();
      void this.restore(this.selected);
    }
  }

  private focusSelectedRow() {
    void this.updateComplete.then(() => {
      const row = this.renderRoot.querySelector(".pl-row.selected") as HTMLElement | null;
      row?.focus();
      row?.scrollIntoView({ block: "nearest" });
    });
  }

  // -- Save -----------------------------------------------------------------

  private async submitSave(e?: Event) {
    e?.preventDefault();
    if (this.busy) return;
    const nameError = playlistFileNameError(this.name);
    if (nameError) {
      this.error = nameError;
      return;
    }
    this.busy = true;
    this.error = "";
    try {
      const existing = await callerBuddy.listSavedPlaylists();
      const match = findPlaylistName(
        existing.map((p) => p.name),
        this.name,
      );
      if (match) {
        this.overwriteName = match;
        return;
      }
      await this.save();
    } catch (err) {
      this.reportError("Could not save the playlist", err);
    } finally {
      this.busy = false;
    }
  }

  private async confirmOverwrite() {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.save();
    } catch (err) {
      this.overwriteName = null;
      this.reportError("Could not save the playlist", err);
    } finally {
      this.busy = false;
    }
  }

  private async save() {
    await callerBuddy.savePlaylistToFile(this.name);
    this.close();
  }

  // -- Restore --------------------------------------------------------------

  private async loadPlaylists() {
    try {
      const list = await callerBuddy.listSavedPlaylists();
      this.playlists = list;
      if (!list.some((p) => p.name === this.selected)) {
        this.selected = list[0]?.name ?? null;
      }
      if (this.selected) this.focusSelectedRow();
    } catch (err) {
      this.playlists = [];
      this.reportError("Could not list saved playlists", err);
    }
  }

  private async restore(name: string) {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    try {
      const { restored, missing } = await callerBuddy.restorePlaylistFromFile(name);
      this.close(restoreReport(name, restored, missing));
    } catch (err) {
      this.reportError(`Could not restore "${name}"`, err);
    } finally {
      this.busy = false;
    }
  }

  private async confirmDelete() {
    const name = this.deleteTarget;
    if (!name || this.busy) return;
    this.busy = true;
    try {
      await callerBuddy.deleteSavedPlaylist(name);
      this.deleteTarget = null;
      if (this.selected === name) this.selected = null;
      await this.loadPlaylists();
    } catch (err) {
      this.deleteTarget = null;
      this.reportError(`Could not delete "${name}"`, err);
    } finally {
      this.busy = false;
    }
  }

  private reportError(what: string, err: unknown) {
    log.error(`playlist-file-dialog: ${what}:`, err);
    this.error = `${what}: ${formatUnknownError(err)}`;
  }

  // -- Render ---------------------------------------------------------------

  render() {
    return html`
      <div
        class="cb-modal-overlay pf-overlay"
        @click=${(e: MouseEvent) => {
          if (e.target === e.currentTarget && !this.busy) this.close();
        }}
      >
        <div
          class="pf-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pf-title"
          @click=${(e: Event) => e.stopPropagation()}
        >
          ${this.mode === "save" ? this.renderSave() : this.renderRestore()}
        </div>
      </div>
    `;
  }

  private renderTitle(text: string) {
    return html`
      <div class="pf-title-row">
        <h2 id="pf-title" class="pf-title">${text}</h2>
        <button
          type="button"
          class="ctx-help-btn"
          title="Help for saving and restoring playlists"
          aria-label="Help for saving and restoring playlists"
          @click=${() => this.openHelp()}
        >?</button>
      </div>
    `;
  }

  private renderError() {
    return this.error
      ? html`<p class="pf-error" role="alert">${this.error}</p>`
      : nothing;
  }

  private renderSave() {
    if (this.overwriteName) {
      return html`
        ${this.renderTitle("Replace playlist?")}
        <p class="pf-body">
          A playlist named <strong>${this.overwriteName}</strong> already exists.
          Replace it with the current playlist?
        </p>
        <div class="pf-actions">
          <button
            type="button"
            class="pf-danger"
            ?disabled=${this.busy}
            @click=${() => void this.confirmOverwrite()}
          >
            ${this.busy ? "Saving…" : "Replace"}
          </button>
          <button
            type="button"
            class="pf-secondary"
            ?disabled=${this.busy}
            @click=${() => (this.overwriteName = null)}
          >
            Back
          </button>
        </div>
      `;
    }

    const count = callerBuddy.state.playlist.length;
    return html`
      ${this.renderTitle("Save playlist")}
      <p class="pf-body">
        Saves the ${count} song${count === 1 ? "" : "s"} in the current playlist
        to the <strong>playlists</strong> folder in your CallerBuddySongs folder.
      </p>
      ${this.renderError()}
      <form class="pf-form" @submit=${(e: Event) => void this.submitSave(e)}>
        <label class="pf-field">
          <span>Playlist name</span>
          <input
            type="text"
            name="playlistName"
            spellcheck="false"
            autocomplete="off"
            .value=${this.name}
            ?disabled=${this.busy}
            @input=${(e: Event) => {
              this.name = (e.target as HTMLInputElement).value;
              this.error = "";
            }}
          />
        </label>
        <div class="pf-actions">
          <button type="submit" class="pf-primary" ?disabled=${this.busy}>
            ${this.busy ? "Saving…" : "Save"}
          </button>
          <button
            type="button"
            class="pf-secondary"
            ?disabled=${this.busy}
            @click=${() => this.close()}
          >
            Cancel
          </button>
        </div>
      </form>
    `;
  }

  private renderRestore() {
    if (this.deleteTarget) {
      return html`
        ${this.renderTitle("Delete playlist?")}
        <p class="pf-body">
          Permanently delete the saved playlist <strong>${this.deleteTarget}</strong>?
          Your songs are not affected. This cannot be undone.
        </p>
        <div class="pf-actions">
          <button
            type="button"
            class="pf-danger"
            ?disabled=${this.busy}
            @click=${() => void this.confirmDelete()}
          >
            ${this.busy ? "Deleting…" : "Delete"}
          </button>
          <button
            type="button"
            class="pf-secondary"
            ?disabled=${this.busy}
            @click=${() => (this.deleteTarget = null)}
          >
            Cancel
          </button>
        </div>
      `;
    }

    const list = this.playlists;
    const canDelete = callerBuddy.state.isWriter;
    return html`
      ${this.renderTitle("Restore playlist")}
      <p class="pf-body">
        Choose a saved playlist to replace the current playlist.
        ${callerBuddy.state.playlist.length > 0
          ? "Undo (Ctrl+Z) brings back the current one."
          : nothing}
      </p>
      ${this.renderError()}
      ${list === null
        ? html`<p class="pf-muted">Loading…</p>`
        : list.length === 0
          ? html`<p class="pf-muted">
              No saved playlists yet. Use the Save playlist button to save one.
            </p>`
          : html`
              <ul class="pf-list" role="listbox" aria-label="Saved playlists">
                ${list.map(
                  (p) => html`
                    <li class="pf-item">
                      <button
                        type="button"
                        role="option"
                        aria-selected=${p.name === this.selected}
                        class="pl-row ${p.name === this.selected ? "selected" : ""}"
                        title="Click to select, double-click to restore"
                        ?disabled=${this.busy}
                        @click=${() => (this.selected = p.name)}
                        @dblclick=${() => void this.restore(p.name)}
                      >
                        <span class="pl-name">${p.name}</span>
                        ${p.modified
                          ? html`<span class="pl-date">${formatSavedDate(p.modified)}</span>`
                          : nothing}
                      </button>
                      <button
                        type="button"
                        class="pl-delete"
                        title=${canDelete
                          ? `Delete ${p.name}`
                          : "This device is read-only, so it cannot delete playlists"}
                        aria-label="Delete ${p.name}"
                        ?disabled=${this.busy || !canDelete}
                        @click=${() => (this.deleteTarget = p.name)}
                      >×</button>
                    </li>
                  `,
                )}
              </ul>
            `}
      <div class="pf-actions">
        <button
          type="button"
          class="pf-primary"
          ?disabled=${this.busy || !this.selected}
          @click=${() => this.selected && void this.restore(this.selected)}
        >
          ${this.busy ? "Restoring…" : "Restore"}
        </button>
        <button
          type="button"
          class="pf-secondary"
          ?disabled=${this.busy}
          @click=${() => this.close()}
        >
          Cancel
        </button>
      </div>
    `;
  }

  static styles = [
    ctxHelpBtnStyles,
    modalOverlayStyles,
    css`
      .pf-modal {
        position: fixed;
        left: 50%;
        top: 50%;
        transform: translate(-50%, -50%);
        width: min(92vw, 28rem);
        max-height: min(90vh, 40rem);
        display: flex;
        flex-direction: column;
        box-sizing: border-box;
        padding: 1.25rem 1.35rem;
        background: var(--cb-bg);
        color: var(--cb-fg);
        border: 1px solid var(--cb-border);
        border-radius: 10px;
        box-shadow: 0 12px 40px var(--cb-shadow);
        z-index: 2101;
      }

      .pf-title-row {
        display: flex;
        align-items: center;
        margin: 0 0 0.75rem;
      }

      .pf-title {
        margin: 0;
        font-size: 1.15rem;
        font-weight: 600;
      }

      .pf-body,
      .pf-muted,
      .pf-error {
        margin: 0 0 1rem;
        font-size: 0.95rem;
        line-height: 1.5;
      }

      .pf-muted {
        color: var(--cb-fg-tertiary);
      }

      .pf-error {
        color: var(--cb-danger, #c0392b);
      }

      .pf-form {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
      }

      .pf-field {
        display: flex;
        flex-direction: column;
        gap: 0.3rem;
        font-size: 0.85rem;
        font-weight: 500;
      }

      .pf-field input {
        font: inherit;
        font-weight: 400;
        font-size: 0.95rem;
        padding: 0.5em 0.65em;
        border: 1px solid var(--cb-border-strong, var(--cb-border));
        border-radius: 6px;
        background: var(--cb-panel-bg, var(--cb-bg));
        color: var(--cb-fg);
      }

      .pf-field input:focus {
        outline: 2px solid var(--cb-accent);
        outline-offset: 1px;
      }

      .pf-list {
        list-style: none;
        margin: 0 0 1rem;
        padding: 0;
        overflow-y: auto;
        min-height: 3rem;
        max-height: 18rem;
        border: 1px solid var(--cb-border);
        border-radius: 6px;
      }

      .pf-item {
        display: flex;
        align-items: stretch;
      }

      .pf-item + .pf-item {
        border-top: 1px solid var(--cb-border);
      }

      .pl-row {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 0.75rem;
        padding: 0.5em 0.65em;
        border: none;
        background: none;
        color: var(--cb-fg);
        font: inherit;
        font-size: 0.95rem;
        text-align: left;
        cursor: pointer;
      }

      .pl-row:hover {
        background: var(--cb-hover);
      }

      .pl-row.selected {
        background: color-mix(in srgb, var(--cb-accent) 22%, transparent);
      }

      .pl-row:focus-visible {
        outline: 2px solid var(--cb-accent);
        outline-offset: -2px;
      }

      .pl-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .pl-date {
        flex-shrink: 0;
        font-size: 0.8rem;
        color: var(--cb-fg-tertiary);
      }

      .pl-delete {
        flex-shrink: 0;
        width: 2.25rem;
        border: none;
        background: none;
        color: var(--cb-fg-secondary);
        font-size: 1.1rem;
        cursor: pointer;
      }

      .pl-delete:hover:not(:disabled) {
        color: var(--cb-danger, #c0392b);
        background: var(--cb-hover);
      }

      .pl-delete:disabled {
        opacity: 0.35;
        cursor: default;
      }

      .pf-actions {
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
        margin-top: 0.35rem;
      }

      .pf-primary,
      .pf-danger {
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

      .pf-primary:hover:not(:disabled) {
        background: var(--cb-accent-hover, var(--cb-accent));
      }

      .pf-danger {
        background: var(--cb-danger, #c0392b);
        color: #fff;
      }

      .pf-danger:hover:not(:disabled) {
        filter: brightness(1.05);
      }

      .pf-secondary {
        border-radius: 8px;
        padding: 0.55em 1em;
        font-size: 0.95rem;
        font-family: inherit;
        cursor: pointer;
        background: var(--cb-btn-bg);
        color: var(--cb-fg);
        border: 1px solid var(--cb-btn-border);
      }

      .pf-primary:disabled,
      .pf-danger:disabled,
      .pf-secondary:disabled {
        opacity: 0.6;
        cursor: default;
      }
    `,
  ];
}

function formatSavedDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** Message for the host's alert after a restore; undefined when everything loaded. */
export function restoreReport(
  name: string,
  restored: number,
  missing: readonly string[],
): string | undefined {
  if (restored === 0 && missing.length === 0) {
    return `The saved playlist "${name}" is empty, so the current playlist was not changed.`;
  }
  if (missing.length === 0) return undefined;
  const listed = missing.slice(0, MAX_MISSING_LISTED).join(", ");
  const more =
    missing.length > MAX_MISSING_LISTED
      ? ` and ${missing.length - MAX_MISSING_LISTED} more`
      : "";
  if (restored === 0) {
    return (
      `None of the songs in "${name}" could be found, so the current playlist ` +
      `was not changed. Missing: ${listed}${more}.`
    );
  }
  return (
    `Restored ${restored} of ${restored + missing.length} songs from "${name}". ` +
    `These could not be found (deleted, moved, or renamed) and were skipped: ${listed}${more}.`
  );
}
