/**
 * ReadWrite / ReadOnly dialog, opened from the button left of the menu.
 *
 * Only one device (the writer, named in CallerBuddySettings.json) saves changes
 * to the CallerBuddySongs folder; others are read-only. On a read-only device
 * this offers Become Writer; on the writer it allows renaming this device.
 * See help section "Read-write and read-only devices".
 *
 * Fires `close` when dismissed or after a successful change.
 */

import { LitElement, css, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { callerBuddy } from "../caller-buddy.js";
import { alertDialogStyles, modalOverlayStyles } from "../styles/chrome.js";
import { log } from "../services/logger.js";
import { formatUnknownError } from "../utils/format.js";

@customElement("cb-writer-dialog")
export class WriterDialog extends LitElement {
  @state() private name = "";
  @state() private catalogModified: number | null | undefined = undefined;
  @state() private busy = false;
  @state() private error = "";

  private readonly isWriter = callerBuddy.state.isWriter;
  private readonly writer = callerBuddy.state.settings.writer;

  connectedCallback(): void {
    super.connectedCallback();
    this.name = callerBuddy.deviceName || (this.isWriter ? this.writer : "");
    if (!this.isWriter) {
      void callerBuddy.catalogLastModified().then(
        (ms) => (this.catalogModified = ms),
        () => (this.catalogModified = null),
      );
    }
  }

  firstUpdated(): void {
    this.renderRoot.querySelector<HTMLInputElement>("input")?.focus();
  }

  private close(): void {
    if (this.busy) return;
    this.dispatchEvent(new CustomEvent("close", { bubbles: true, composed: true }));
  }

  private async submit(e?: Event): Promise<void> {
    e?.preventDefault();
    const name = this.name.trim();
    if (!name || this.busy) return;
    if (this.isWriter && name === this.writer) {
      this.close();
      return;
    }
    this.busy = true;
    this.error = "";
    log.info(`[ui] writer dialog: ${this.isWriter ? "rename" : "become writer"} as "${name}"`);
    try {
      await callerBuddy.becomeWriter(name);
      this.busy = false;
      this.close();
    } catch (err) {
      log.warn("writer dialog: change failed:", err);
      this.error = `Could not update CallerBuddySettings.json: ${formatUnknownError(err)}`;
      this.busy = false;
    }
  }

  private renderReaderBody() {
    const modified =
      this.catalogModified === undefined
        ? "…"
        : this.catalogModified === null
          ? "unknown"
          : new Date(this.catalogModified).toLocaleString();
    return html`
      <h2 id="writer-dialog-title" class="title">This device is read-only</h2>
      <p class="body">
        ${this.writer
          ? html`The writer is <strong>${this.writer}</strong>.`
          : html`No writer is recorded (the settings file could not be read).`}
        Read-only devices change nothing in the CallerBuddySongs folder.
      </p>
      <p class="body">
        On this device the song catalog was last changed <strong>${modified}</strong>.
        If you become the writer, changes made on other devices after that time
        (that have not synced here) will be discarded.
      </p>
    `;
  }

  private renderWriterBody() {
    return html`
      <h2 id="writer-dialog-title" class="title">This device is the writer</h2>
      <p class="body">
        Only this device saves changes to the CallerBuddySongs folder. Other
        devices are read-only until one of them becomes the writer.
      </p>
    `;
  }

  render() {
    const name = this.name.trim();
    const action = this.isWriter ? "Rename" : "Become Writer";
    return html`
      <div class="cb-modal-overlay" @click=${this.close}></div>
      <form
        class="cb-alert-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="writer-dialog-title"
        @submit=${(e: Event) => void this.submit(e)}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            this.close();
          }
        }}
      >
        ${this.isWriter ? this.renderWriterBody() : this.renderReaderBody()}
        <label class="name-label">
          Name of this device
          <input
            type="text"
            required
            maxlength="60"
            .value=${this.name}
            ?disabled=${this.busy}
            @input=${(e: Event) => (this.name = (e.target as HTMLInputElement).value)}
          />
        </label>
        ${this.error ? html`<p class="error">${this.error}</p>` : nothing}
        <div class="actions">
          <button type="submit" class="cb-alert-ok" ?disabled=${!name || this.busy}>
            ${this.busy ? "Saving…" : action}
          </button>
          <button type="button" class="secondary" ?disabled=${this.busy} @click=${this.close}>
            Cancel
          </button>
        </div>
      </form>
    `;
  }

  static styles = [
    modalOverlayStyles,
    alertDialogStyles,
    css`
      .cb-modal-overlay {
        z-index: 2400;
      }

      .title {
        margin: 0 0 0.75rem;
        font-size: 1.15rem;
        font-weight: 600;
      }

      .body {
        margin: 0 0 0.9rem;
        font-size: 0.95rem;
        line-height: 1.5;
      }

      .name-label {
        display: flex;
        flex-direction: column;
        gap: 0.3rem;
        margin-bottom: 1rem;
        font-size: 0.9rem;
        color: var(--cb-fg-secondary);
      }

      input {
        font: inherit;
        font-size: 1rem;
        padding: 0.45em 0.6em;
        border: 1px solid var(--cb-border-strong);
        border-radius: 6px;
        background: var(--cb-input-bg);
        color: var(--cb-fg);
      }

      .error {
        margin: -0.5rem 0 1rem;
        font-size: 0.9rem;
        color: var(--cb-error);
      }

      .actions {
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
      }

      .cb-alert-ok:disabled,
      .secondary:disabled {
        opacity: 0.65;
        cursor: default;
      }

      .secondary {
        border-radius: 8px;
        padding: 0.55em 1em;
        font-size: 0.95rem;
        font-family: inherit;
        cursor: pointer;
        background: var(--cb-btn-bg);
        color: var(--cb-fg);
        border: 1px solid var(--cb-btn-border);
      }
    `,
  ];
}

declare global {
  interface HTMLElementTagNameMap {
    "cb-writer-dialog": WriterDialog;
  }
}
