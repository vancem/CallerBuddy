/**
 * Bulk Import tab: import every music file in a folder in one go.
 *
 * Opened from the hamburger menu "Bulk Import…". Lists each music file with
 * its same-named lyrics file (if any) in an editable table; checked rows are
 * copied into the target folder as "LABEL - Title" music + Markdown lyrics.
 *
 * Edits are written straight into the tab's data so they survive this view
 * being unmounted (e.g. while Help is open).
 */

import { LitElement, css, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { callerBuddy, type BulkImportTabData } from "../caller-buddy.js";
import { ctxHelpBtnStyles, modalOverlayStyles, alertDialogStyles } from "../styles/chrome.js";
import { StateEvents, TabType } from "../services/app-state.js";
import {
  bulkDestNames,
  parseTargetSubfolder,
  type BulkImportRow,
  type BulkSongType,
} from "../services/bulk-import.js";
import { formatUnknownError } from "../utils/format.js";
import { openHelpSection } from "../utils/ui-help.js";
import { renderAlertDialog } from "../utils/ui-alert.js";

interface RowStatus {
  music: string;
  lyrics: string;
  /** Destination names that already exist in the target folder. */
  existing: string[];
  /** Another checked row writes the same music file. */
  duplicate: boolean;
}

@customElement("bulk-import")
export class BulkImport extends LitElement {
  @state() private data: BulkImportTabData | null = null;
  /** Lower-cased file names already in the target folder. */
  @state() private existingNames = new Set<string>();
  @state() private importing = false;
  @state() private progress = "";
  @state() private alertMessage = "";
  private existingCheckSeq = 0;

  connectedCallback() {
    super.connectedCallback();
    callerBuddy.state.addEventListener(StateEvents.CHANGED, this.onStateChanged);
    document.addEventListener("keydown", this.onDocKeydown);
    this.loadFromTabData();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    callerBuddy.state.removeEventListener(StateEvents.CHANGED, this.onStateChanged);
    document.removeEventListener("keydown", this.onDocKeydown);
  }

  private onStateChanged = () => this.loadFromTabData();

  private onDocKeydown = (e: KeyboardEvent) => {
    if (this.alertMessage && (e.key === "Enter" || e.key === "Escape")) {
      e.preventDefault();
      this.alertMessage = "";
    }
  };

  private loadFromTabData() {
    const tab = callerBuddy.state.tabs.find((t) => t.type === TabType.BulkImport);
    const data = (tab?.data as BulkImportTabData | undefined) ?? null;
    if (!data || data === this.data) return;
    this.data = data;
    void this.refreshExistingNames();
  }

  private async refreshExistingNames() {
    if (!this.data) return;
    const seq = ++this.existingCheckSeq;
    const names = await callerBuddy.bulkImportExistingNames(this.data.targetFolder);
    if (seq !== this.existingCheckSeq) return;
    this.existingNames = names;
    this.applyDefaultSelection();
  }

  /** Rows the user has not ticked or unticked follow "import unless it would overwrite". */
  private applyDefaultSelection() {
    for (const row of this.data?.rows ?? []) {
      if (row.selectionTouched) continue;
      row.selected = this.existingFor(row).length === 0;
    }
    this.requestUpdate();
  }

  private existingFor(row: BulkImportRow): string[] {
    const { music, lyrics } = bulkDestNames(row);
    return [music, lyrics].filter((n) => n && this.existingNames.has(n.toLowerCase()));
  }

  private rowStatuses(rows: BulkImportRow[]): Map<BulkImportRow, RowStatus> {
    const counts = new Map<string, number>();
    const names = new Map(rows.map((r) => [r, bulkDestNames(r)]));
    for (const row of rows) {
      if (!row.selected) continue;
      const key = names.get(row)!.music.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Map(
      rows.map((row) => {
        const { music, lyrics } = names.get(row)!;
        return [
          row,
          {
            music,
            lyrics,
            existing: this.existingFor(row),
            duplicate: row.selected && (counts.get(music.toLowerCase()) ?? 0) > 1,
          },
        ];
      }),
    );
  }

  // -- Field handlers --------------------------------------------------------

  private onTargetInput(e: Event) {
    if (!this.data) return;
    this.data.targetFolder = (e.target as HTMLInputElement).value;
    this.requestUpdate();
    void this.refreshExistingNames();
  }

  private onSelectChange(row: BulkImportRow, e: Event) {
    row.selected = (e.target as HTMLInputElement).checked;
    row.selectionTouched = true;
    this.requestUpdate();
  }

  private onSelectAllChange(e: Event) {
    const checked = (e.target as HTMLInputElement).checked;
    for (const row of this.data?.rows ?? []) {
      row.selected = checked;
      row.selectionTouched = true;
    }
    this.requestUpdate();
  }

  private onLabelInput(row: BulkImportRow, e: Event) {
    row.label = (e.target as HTMLInputElement).value;
    this.afterNameEdit(row);
  }

  private onTitleInput(row: BulkImportRow, e: Event) {
    row.title = (e.target as HTMLInputElement).value;
    this.afterNameEdit(row);
  }

  private onTypeChange(row: BulkImportRow, e: Event) {
    row.type = (e.target as HTMLSelectElement).value as BulkSongType;
    this.afterNameEdit(row);
  }

  private afterNameEdit(row: BulkImportRow) {
    if (!row.selectionTouched) row.selected = this.existingFor(row).length === 0;
    this.requestUpdate();
  }

  // -- Import / cancel -------------------------------------------------------

  private async onImport() {
    const data = this.data;
    if (!data || this.importing) return;
    const toImport = data.rows.filter((r) => r.selected);
    if (toImport.length === 0) return;

    this.importing = true;
    try {
      const { imported, failed } = await callerBuddy.bulkImportSongs(
        toImport,
        data.targetFolder,
        (done, total) => {
          this.progress = `Importing ${Math.min(done + 1, total)} of ${total}…`;
        },
      );
      if (failed.length === 0) {
        callerBuddy.closeBulkImport();
        return;
      }
      const done = new Set(imported);
      data.rows = data.rows.filter((r) => !done.has(r));
      this.alertMessage =
        `Imported ${imported.length} of ${toImport.length} songs. These failed and are still listed: ` +
        failed.map((f) => `${f.row.audioName} (${f.error})`).join("; ");
      void this.refreshExistingNames();
    } catch (err) {
      this.alertMessage = `Import failed: ${formatUnknownError(err)}`;
    } finally {
      this.importing = false;
      this.progress = "";
    }
  }

  private onCancel() {
    callerBuddy.closeBulkImport();
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  render() {
    const data = this.data;
    if (!data) return html`<div class="loading">Analyzing folder…</div>`;

    const segments = parseTargetSubfolder(data.targetFolder);
    const destPath = [data.destFolderName, ...(segments ?? [])].filter(Boolean).join("/");
    const statuses = this.rowStatuses(data.rows);
    const selected = data.rows.filter((r) => r.selected);
    const overwriting = selected.filter((r) => statuses.get(r)!.existing.length > 0);
    const duplicates = selected.filter((r) => statuses.get(r)!.duplicate);
    const canImport =
      !this.importing && !!segments && selected.length > 0 && duplicates.length === 0;

    return html`
      <div class="bulk">
        <div class="heading">
          Bulk Import
          <button class="ctx-help-btn" title="Open help: Bulk import"
            aria-label="Help: Bulk import"
            @click=${() => openHelpSection("bulk-importing-songs")}>?</button>
        </div>
        <p class="explain">
          Found <strong>${data.rows.length}</strong> music
          file${data.rows.length === 1 ? "" : "s"} in <strong>${data.sourceName}</strong>.
          Lyrics files with the same name as a music file were paired with it.
          Edit the label, title, or type of any row, and uncheck songs you do not want.
        </p>

        <label class="target-field">
          <span class="field-label">Target folder (inside <strong>${data.destFolderName}</strong>)</span>
          <input type="text" .value=${data.targetFolder}
            ?disabled=${this.importing}
            @input=${this.onTargetInput}
            placeholder="Leave empty for this folder"
            title="Subfolder to import into, relative to the current folder. Created if it does not exist. Use / for nested folders." />
        </label>
        ${segments
          ? html`<p class="muted">Songs will go into <strong>${destPath}</strong>.</p>`
          : html`<p class="error" role="alert">
              That folder name is not allowed. It must stay inside ${data.destFolderName}.
            </p>`}

        ${data.rows.length === 0
          ? html`<p class="muted">No music files (.mp3, .m4a, .wav) were found in this folder.</p>`
          : this.renderTable(data.rows, statuses)}

        <p class="explain">
          The <strong>${selected.length}</strong> checked
          song${selected.length === 1 ? "" : "s"} will be imported. Singing calls get a
          lyrics Markdown file converted from their lyrics file, or a lyrics template
          when there is no lyrics file.
          ${overwriting.length > 0
            ? html`<strong class="warn">${overwriting.length} checked
                song${overwriting.length === 1 ? "" : "s"} will overwrite existing files.</strong>`
            : nothing}
        </p>
        ${duplicates.length > 0
          ? html`<p class="error" role="alert">
              Some checked songs would be saved with the same file name. Change their
              label or title, or uncheck one of them.
            </p>`
          : nothing}

        <div class="action-row">
          <button class="import-btn" ?disabled=${!canImport}
            @click=${() => void this.onImport()}
            title=${`Copy the checked songs into ${destPath}`}>
            ${this.importing ? this.progress || "Importing…" : "Import"}
          </button>
          <button class="cancel-btn" ?disabled=${this.importing} @click=${this.onCancel}
            title="Discard this bulk import and close the tab">
            Cancel
          </button>
        </div>

        ${this.renderUnused(data.unused)}
      </div>
      ${renderAlertDialog(this.alertMessage, () => {
        this.alertMessage = "";
      })}
    `;
  }

  private renderTable(rows: BulkImportRow[], statuses: Map<BulkImportRow, RowStatus>) {
    const allSelected = rows.every((r) => r.selected);
    const someSelected = rows.some((r) => r.selected);
    return html`
      <div class="table-wrap">
        <table class="bulk-table">
          <thead>
            <tr>
              <th class="col-import">
                <label class="import-head" title="Check or uncheck every song">
                  <input type="checkbox" .checked=${allSelected}
                    .indeterminate=${someSelected && !allSelected}
                    ?disabled=${this.importing}
                    aria-label="Import all"
                    @change=${this.onSelectAllChange} />
                  Import
                </label>
              </th>
              <th>Music file</th>
              <th>Label</th>
              <th>Title</th>
              <th>Type</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map((row) => this.renderRow(row, statuses.get(row)!))}
          </tbody>
        </table>
      </div>
    `;
  }

  private renderRow(row: BulkImportRow, status: RowStatus) {
    const notes: unknown[] = [];
    if (row.type === "singing") {
      notes.push(
        row.lyricsName
          ? html`<div class="note">Lyrics from ${row.lyricsName}</div>`
          : html`<div class="note">No lyrics file: a lyrics template will be created</div>`,
      );
    } else if (row.lyricsName) {
      notes.push(html`<div class="note">${row.lyricsName} will not be used</div>`);
    }
    if (status.existing.length > 0) {
      notes.push(html`<div class="note warn">
        ${row.selected ? "Will overwrite" : "Already exists"}: ${status.existing.join(", ")}
      </div>`);
    }
    if (status.duplicate) {
      notes.push(html`<div class="note error">Same file name as another checked song</div>`);
    }

    return html`
      <tr class=${row.selected ? "" : "unchecked"}>
        <td class="col-import">
          <input type="checkbox" .checked=${row.selected}
            ?disabled=${this.importing}
            aria-label=${`Import ${row.audioName}`}
            @change=${(e: Event) => this.onSelectChange(row, e)} />
        </td>
        <td class="col-file">
          <div class="file-name" title=${`Saved as ${status.music}`}>${row.audioName}</div>
          ${notes}
        </td>
        <td class="col-label">
          <input type="text" .value=${row.label}
            ?disabled=${this.importing}
            aria-label=${`Label for ${row.audioName}`}
            placeholder="e.g. BS 2469"
            @input=${(e: Event) => this.onLabelInput(row, e)} />
        </td>
        <td class="col-title">
          <input type="text" .value=${row.title}
            ?disabled=${this.importing}
            aria-label=${`Title for ${row.audioName}`}
            placeholder="e.g. Witch Doctor"
            @input=${(e: Event) => this.onTitleInput(row, e)} />
        </td>
        <td class="col-type">
          <select .value=${row.type}
            ?disabled=${this.importing}
            aria-label=${`Type for ${row.audioName}`}
            title="Singing calls get a lyrics file; patter is music only"
            @change=${(e: Event) => this.onTypeChange(row, e)}>
            <option value="singing" ?selected=${row.type === "singing"}>Singing</option>
            <option value="patter" ?selected=${row.type === "patter"}>Patter</option>
          </select>
        </td>
      </tr>
    `;
  }

  private renderUnused(unused: string[]) {
    if (unused.length === 0) {
      return html`<p class="muted">Every file in the folder was used.</p>`;
    }
    return html`
      <details class="unused">
        <summary>
          ${unused.length} file${unused.length === 1 ? " was" : "s were"} not used for the import
        </summary>
        <ul>
          ${unused.map((name) => html`<li>${name}</li>`)}
        </ul>
      </details>
    `;
  }

  // ---------------------------------------------------------------------------
  // Styles
  // ---------------------------------------------------------------------------

  static styles = [
    ctxHelpBtnStyles,
    modalOverlayStyles,
    alertDialogStyles,
    css`
    :host {
      display: block;
      height: 100%;
      overflow-y: auto;
    }

    .loading {
      display: flex;
      align-items: center;
      justify-content: center;
      height: 100%;
      color: var(--cb-fg-tertiary);
    }

    .bulk {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 16px;
      max-width: 1100px;
    }

    .heading {
      display: flex;
      align-items: center;
      font-size: 1.1rem;
      font-weight: 600;
    }

    .explain {
      font-size: 0.85rem;
      color: var(--cb-fg-secondary, #aaa);
      margin: 0;
      line-height: 1.4;
    }

    .explain strong { color: var(--cb-fg); }

    .muted {
      margin: 0;
      font-size: 0.85rem;
      color: var(--cb-fg-tertiary);
    }

    .muted strong { color: var(--cb-fg-secondary, #aaa); }

    .error {
      margin: 0;
      font-size: 0.85rem;
      color: var(--cb-danger, #c0392b);
    }

    .warn,
    .explain strong.warn {
      color: var(--cb-danger, #c0392b);
    }

    .target-field {
      display: flex;
      flex-direction: column;
      gap: 3px;
      max-width: 28rem;
    }

    .field-label {
      font-size: 0.78rem;
      color: var(--cb-fg-tertiary);
    }

    input[type="text"],
    select {
      padding: 4px 8px;
      border: 1px solid var(--cb-border);
      border-radius: 4px;
      background: var(--cb-input-bg, #2a2a2a);
      color: var(--cb-fg);
      font: inherit;
      font-size: 0.88rem;
      box-sizing: border-box;
      width: 100%;
    }

    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--cb-border);
      border-radius: 4px;
    }

    .bulk-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.85rem;
    }

    .bulk-table th,
    .bulk-table td {
      padding: 4px 8px;
      text-align: left;
      vertical-align: top;
      border-bottom: 1px solid var(--cb-border);
    }

    .bulk-table th {
      position: sticky;
      top: 0;
      background: var(--cb-tab-bar-bg);
      font-weight: 600;
      white-space: nowrap;
    }

    .bulk-table tbody tr:last-child td { border-bottom: none; }

    .bulk-table tr.unchecked .file-name,
    .bulk-table tr.unchecked input[type="text"],
    .bulk-table tr.unchecked select {
      opacity: 0.55;
    }

    .col-import { width: 4.5rem; text-align: center; }
    .bulk-table td.col-import { padding-top: 7px; }
    .col-label { width: 9rem; }
    .col-type { width: 7rem; }

    .import-head {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      cursor: pointer;
    }

    .file-name {
      font-family: monospace;
      font-size: 0.8rem;
      padding-top: 4px;
      word-break: break-word;
    }

    .note {
      font-size: 0.75rem;
      color: var(--cb-fg-tertiary);
      word-break: break-word;
    }

    .note.warn,
    .note.error {
      color: var(--cb-danger, #c0392b);
    }

    .action-row {
      display: flex;
      gap: 10px;
    }

    .import-btn {
      background: var(--cb-accent, #4a9eff);
      color: var(--cb-fg-on-accent, #fff);
      border: none;
      padding: 8px 24px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 0.95rem;
      font-weight: 600;
    }

    .import-btn:hover:not(:disabled) { filter: brightness(1.1); }
    .import-btn:disabled { opacity: 0.5; cursor: not-allowed; }

    .cancel-btn {
      background: var(--cb-btn-bg);
      border: 1px solid var(--cb-btn-border);
      color: var(--cb-fg);
      padding: 8px 18px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 0.9rem;
    }

    .cancel-btn:hover:not(:disabled) { background: var(--cb-btn-bg-hover); }
    .cancel-btn:disabled { opacity: 0.5; cursor: not-allowed; }

    .unused summary {
      cursor: pointer;
      font-size: 0.85rem;
      color: var(--cb-fg-secondary, #aaa);
    }

    .unused ul {
      margin: 6px 0 0;
      padding: 6px 6px 6px 1.6rem;
      max-height: 240px;
      overflow-y: auto;
      border: 1px solid var(--cb-border);
      border-radius: 4px;
      font-family: monospace;
      font-size: 0.75rem;
      background: var(--cb-input-bg, #2a2a2a);
    }

    @media (max-width: 700px) {
      .bulk { padding: 12px; }
      .col-label { width: 7rem; }
    }
  `,
  ];
}

declare global {
  interface HTMLElementTagNameMap {
    "bulk-import": BulkImport;
  }
}
