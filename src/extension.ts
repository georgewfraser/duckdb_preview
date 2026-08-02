import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import {
  listTables,
  previewTable,
  TablePreview,
  TableRef
} from './database';

const EDITOR_ID = 'duckdbPreview.editor';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      EDITOR_ID,
      new DuckDBPreviewEditorProvider(),
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false
      }
    )
  );
}

export function deactivate(): void {}

class DuckDBDocument implements vscode.CustomDocument {
  constructor(readonly uri: vscode.Uri) {}

  dispose(): void {}
}

class DuckDBPreviewEditorProvider implements vscode.CustomReadonlyEditorProvider<DuckDBDocument> {
  openCustomDocument(
    uri: vscode.Uri,
    _openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken
  ): vscode.CustomDocument {
    return new DuckDBDocument(uri);
  }

  resolveCustomEditor(
    document: DuckDBDocument,
    panel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): Thenable<void> {
    const editor = new DuckDBPreviewEditor(panel, document.uri.fsPath);
    return editor.load();
  }
}

class DuckDBPreviewEditor {
  private tables: TableRef[] = [];
  private catalogs: string[] = [];
  private schemas: string[] = [];
  private selectedCatalog: string | undefined;
  private selectedSchema: string | undefined;
  private selectedTable: TableRef | undefined;
  private preview: TablePreview | undefined;
  private loading = false;
  private error: string | undefined;
  private revision = 0;
  private disposed = false;

  constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly databasePath: string
  ) {
    panel.webview.options = { enableScripts: true };
    panel.webview.onDidReceiveMessage((message: unknown) => {
      if (isSelectCatalogMessage(message)) {
        void this.selectCatalog(message.index);
      } else if (isSelectSchemaMessage(message)) {
        void this.selectSchema(message.index);
      } else if (isSelectTableMessage(message)) {
        void this.selectTable(message.index);
      }
    });
    panel.onDidDispose(() => {
      this.disposed = true;
      this.revision++;
    });
    this.render();
  }

  async load(): Promise<void> {
    const revision = ++this.revision;
    this.loading = true;
    this.error = undefined;
    this.render();

    try {
      this.tables = await listTables(this.databasePath);
      if (revision !== this.revision) {
        return;
      }

      this.catalogs = [...new Set(this.tables.map((table) => table.catalog))].sort();
      this.selectedCatalog = this.catalogs[0];
      this.schemas = this.schemasForCatalog(this.selectedCatalog);
      this.selectedSchema = this.schemas[0];
      this.selectedTable = this.tablesForSelection()[0];
      if (this.selectedTable) {
        await this.loadPreview(this.selectedTable);
      } else {
        this.loading = false;
        this.render();
      }
    } catch (error) {
      if (revision !== this.revision) {
        return;
      }
      this.error = errorMessage(error);
      this.loading = false;
      this.render();
      void vscode.window.showErrorMessage(`Could not open DuckDB: ${this.error}`);
    }
  }

  private schemasForCatalog(catalog: string | undefined): string[] {
    return catalog
      ? [...new Set(this.tables
        .filter((table) => table.catalog === catalog)
        .map((table) => table.schema))].sort()
      : [];
  }

  private tablesForSelection(): TableRef[] {
    return this.selectedCatalog && this.selectedSchema
      ? this.tables.filter((table) => table.catalog === this.selectedCatalog && table.schema === this.selectedSchema)
      : [];
  }

  private async selectCatalog(index: number): Promise<void> {
    const catalog = this.catalogs[index];
    if (!catalog) {
      return;
    }

    this.selectedCatalog = catalog;
    this.schemas = this.schemasForCatalog(catalog);
    this.selectedSchema = this.schemas[0];
    this.selectedTable = this.tablesForSelection()[0];
    if (this.selectedTable) {
      await this.loadPreview(this.selectedTable);
    }
  }

  private async selectSchema(index: number): Promise<void> {
    const schema = this.schemas[index];
    if (!schema) {
      return;
    }

    this.selectedSchema = schema;
    this.selectedTable = this.tablesForSelection()[0];
    if (this.selectedTable) {
      await this.loadPreview(this.selectedTable);
    }
  }

  private async selectTable(index: number): Promise<void> {
    const table = this.tablesForSelection()[index];
    if (!table) {
      return;
    }

    this.selectedTable = table;
    await this.loadPreview(table);
  }

  private async loadPreview(table: TableRef): Promise<void> {
    const revision = ++this.revision;
    this.preview = undefined;
    this.error = undefined;
    this.loading = true;
    this.render();

    try {
      const preview = await previewTable(this.databasePath, table);
      if (revision !== this.revision) {
        return;
      }
      this.preview = preview;
    } catch (error) {
      if (revision !== this.revision) {
        return;
      }
      this.error = errorMessage(error);
      void vscode.window.showErrorMessage(`Could not preview table: ${this.error}`);
    } finally {
      if (revision === this.revision) {
        this.loading = false;
        this.render();
      }
    }
  }

  private render(): void {
    if (this.disposed) {
      return;
    }
    this.panel.webview.html = this.html(this.panel.webview);
  }

  private html(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const catalogItems = this.catalogs.map((catalog, index) =>
      `<button class="selector-item${catalog === this.selectedCatalog ? ' selected' : ''}" data-selector="catalog" data-index="${index}" title="${escapeHtml(catalog)}" aria-pressed="${catalog === this.selectedCatalog}">${escapeHtml(catalog)}</button>`
    ).join('');
    const schemaItems = this.schemas.map((schema, index) =>
      `<button class="selector-item${schema === this.selectedSchema ? ' selected' : ''}" data-selector="schema" data-index="${index}" title="${escapeHtml(schema)}" aria-pressed="${schema === this.selectedSchema}">${escapeHtml(schema)}</button>`
    ).join('');
    const tableItems = this.tablesForSelection().map((table, index) =>
      `<button class="selector-item${table === this.selectedTable ? ' selected' : ''}" data-selector="table" data-index="${index}" title="${escapeHtml(table.name)}" aria-pressed="${table === this.selectedTable}">${escapeHtml(table.name)}</button>`
    ).join('');

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <title>DuckDB Preview</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
    .layout { height: 100vh; display: grid; grid-template-columns: 180px minmax(0, 1fr); overflow: hidden; }
    .sidebar { min-width: 0; border-right: 1px solid var(--vscode-panel-border); overflow: auto; padding: 8px; }
    .main { min-width: 0; overflow: auto; padding: 8px 12px 16px; }
    .selector-stack { display: grid; gap: 10px; padding: 0 2px 8px; }
    .selector-group { min-width: 0; }
    .selector-label { color: var(--vscode-descriptionForeground); font-size: 11px; margin: 0 4px 4px; }
    .selector-list { min-width: 0; }
    .selector-item { display: block; width: 100%; border: 0; border-radius: 2px; padding: 4px 6px; text-align: left; color: var(--vscode-foreground); background: transparent; font: inherit; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .selector-item:hover { background: var(--vscode-list-hoverBackground); }
    .selector-item.selected { color: var(--vscode-list-inactiveSelectionForeground, var(--vscode-foreground)); background: var(--vscode-list-inactiveSelectionBackground, var(--vscode-list-hoverBackground)); }
    .message { color: var(--vscode-descriptionForeground); padding: 8px 4px; }
    .error { color: var(--vscode-errorForeground); white-space: pre-wrap; padding: 8px 4px; }
    .table-wrap { border: 1px solid var(--vscode-panel-border); overflow: auto; max-height: calc(100vh - 24px); }
    table { border-collapse: collapse; min-width: 100%; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }
    th, td { border-right: 1px solid var(--vscode-panel-border); border-bottom: 1px solid var(--vscode-panel-border); padding: 4px 8px; text-align: left; white-space: pre; max-width: 480px; overflow: hidden; text-overflow: ellipsis; }
    th { position: sticky; top: 0; z-index: 1; color: var(--vscode-editor-foreground); background: var(--vscode-editorGroupHeader-tabsBackground); }
    tr:last-child td { border-bottom: 0; }
    th:last-child, td:last-child { border-right: 0; }
    .null { color: var(--vscode-descriptionForeground); font-style: italic; }
  </style>
</head>
<body>
  <div class="layout">
    <aside class="sidebar">
      ${this.catalogs.length > 0 ? `<div class="selector-stack">
        <div class="selector-group">
          <div class="selector-label">Catalog</div>
          <div class="selector-list" role="listbox" aria-label="Catalogs">${catalogItems}</div>
        </div>
        <div class="selector-group">
          <div class="selector-label">Schema</div>
          <div class="selector-list" role="listbox" aria-label="Schemas">${schemaItems}</div>
        </div>
        <div class="selector-group">
          <div class="selector-label">Table</div>
          <div class="selector-list" role="listbox" aria-label="Tables">${tableItems}</div>
        </div>
      </div>` : (this.loading ? '<div class="message">Loading tables…</div>' : '<div class="message">No tables found.</div>')}
    </aside>
    <main class="main">
      ${this.mainContent(this.selectedTable)}
    </main>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('[data-selector="catalog"]').forEach((button) => {
      button.addEventListener('click', () => {
        vscode.postMessage({ command: 'select-catalog', index: Number(button.dataset.index) });
      });
    });
    document.querySelectorAll('[data-selector="schema"]').forEach((button) => {
      button.addEventListener('click', () => {
        vscode.postMessage({ command: 'select-schema', index: Number(button.dataset.index) });
      });
    });
    document.querySelectorAll('[data-selector="table"]').forEach((button) => {
      button.addEventListener('click', () => {
        vscode.postMessage({ command: 'select-table', index: Number(button.dataset.index) });
      });
    });
  </script>
</body>
</html>`;
  }

  private mainContent(selectedTable: TableRef | undefined): string {
    if (this.error) {
      return `<div class="error">${escapeHtml(this.error)}</div>`;
    }
    if (!selectedTable) {
      return this.loading
        ? '<div class="message">Reading database…</div>'
        : '<div class="message">Select a table to preview it.</div>';
    }

    if (this.loading) {
      return '<div class="message">Loading preview…</div>';
    }
    if (!this.preview) {
      return '';
    }

    const headers = this.preview.columns
      .map((column) => `<th>${escapeHtml(column)}</th>`)
      .join('');
    const rows = this.preview.rows.map((row) => `<tr>${row.map((value) => {
      if (value === null) {
        return '<td class="null">NULL</td>';
      }
      return `<td title="${escapeHtml(formatValue(value))}">${escapeHtml(formatValue(value))}</td>`;
    }).join('')}</tr>`).join('');

    return `<div class="table-wrap"><table><thead><tr>${headers}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }
}

function isSelectCatalogMessage(value: unknown): value is { command: 'select-catalog'; index: number } {
  return isSelectMessage(value, 'select-catalog');
}

function isSelectSchemaMessage(value: unknown): value is { command: 'select-schema'; index: number } {
  return isSelectMessage(value, 'select-schema');
}

function isSelectTableMessage(value: unknown): value is { command: 'select-table'; index: number } {
  return isSelectMessage(value, 'select-table');
}

function isSelectMessage(
  value: unknown,
  command: 'select-catalog' | 'select-schema' | 'select-table'
): value is { command: typeof command; index: number } {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const message = value as { command?: unknown; index?: unknown };
  return message.command === command
    && typeof message.index === 'number'
    && Number.isSafeInteger(message.index)
    && message.index >= 0;
}

function formatValue(value: unknown): string {
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
