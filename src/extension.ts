import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import {
  listTables,
  previewTable,
  TablePreview,
  TableRef
} from './database';

const EDITOR_ID = 'duckdbPreview.editor';

type PreviewNode = ScalarNode | StructNode | ListNode;

interface ScalarNode {
  kind: 'scalar';
  name: string;
  sourceColumn?: number;
}

interface StructNode {
  kind: 'struct';
  name: string;
  fields: PreviewNode[];
  sourceColumn?: number;
}

interface ListNode {
  kind: 'list';
  name: string;
  element: PreviewNode;
  sourceColumn?: number;
}

export interface PreviewLayoutCell {
  kind: 'value' | 'null' | 'empty';
  value?: unknown;
  colSpan: number;
  rowSpan: number;
}

export interface PreviewLayoutHeaderCell {
  name: string;
  row: number;
  column: number;
  colSpan: number;
  rowSpan: number;
  repeated: boolean;
}

export interface PreviewLayout {
  columnCount: number;
  headerRows: PreviewLayoutHeaderCell[][];
  rows: Array<{ cells: PreviewLayoutCell[] }>;
}

interface InternalCell {
  id: number;
  kind: 'value' | 'null' | 'empty';
  value?: unknown;
}

interface InternalLayout {
  width: number;
  height: number;
  rows: InternalCell[][];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inferNode(
  name: string,
  values: unknown[],
  sourceColumn?: number
): PreviewNode {
  const arrays = values.filter((value): value is unknown[] => Array.isArray(value));
  if (arrays.length > 0) {
    return {
      kind: 'list',
      name,
      sourceColumn,
      element: inferNode('', arrays.flatMap((value) => value))
    };
  }

  const records = values.filter(isRecord);
  if (records.length > 0) {
    const names = [...new Set(records.flatMap((record) => Object.keys(record)))];
    return {
      kind: 'struct',
      name,
      sourceColumn,
      fields: names.map((fieldName) => inferNode(
        fieldName,
        records.map((record) => record[fieldName])
      ))
    };
  }

  return { kind: 'scalar', name, sourceColumn };
}

function buildSchema(columns: string[], rows: unknown[][]): StructNode {
  const root: StructNode = { kind: 'struct', name: '', fields: [] };

  columns.forEach((column, sourceColumn) => {
    const parts = column.split('.');
    let parent = root;
    parts.forEach((part, partIndex) => {
      const isLeaf = partIndex === parts.length - 1;
      if (isLeaf) {
        parent.fields.push(inferNode(
          part,
          rows.map((row) => row[sourceColumn]),
          sourceColumn
        ));
        return;
      }

      let child = parent.fields.find(
        (field): field is StructNode => field.name === part && field.kind === 'struct'
      );
      if (!child) {
        child = { kind: 'struct', name: part, fields: [] };
        parent.fields.push(child);
      }
      parent = child;
    });
  });

  return root;
}

function nodeWidth(node: PreviewNode): number {
  if (node.kind === 'struct') {
    return Math.max(1, node.fields.reduce((sum, field) => sum + nodeWidth(field), 0));
  }
  if (node.kind === 'list') {
    return nodeWidth(node.element);
  }
  return 1;
}

function materializeRootValue(node: PreviewNode, row: unknown[]): unknown {
  if (node.sourceColumn !== undefined) {
    return row[node.sourceColumn];
  }
  if (node.kind !== 'struct') {
    return undefined;
  }

  const value: Record<string, unknown> = {};
  node.fields.forEach((field) => {
    value[field.name] = materializeRootValue(field, row);
  });
  return value;
}

interface HeaderNode {
  kind: 'scalar' | 'struct';
  name: string;
  repeated: boolean;
  fields?: HeaderNode[];
}

function headerShape(node: PreviewNode, displayName?: string): HeaderNode {
  const name = displayName === undefined ? node.name : displayName;
  if (node.kind === 'list') {
    return { ...headerShape(node.element, name), repeated: true };
  }
  if (node.kind === 'struct') {
    return {
      kind: 'struct',
      name,
      repeated: false,
      fields: node.fields.map((field) => headerShape(field))
    };
  }
  return { kind: 'scalar', name, repeated: false };
}

function headerWidth(node: HeaderNode): number {
  return node.kind === 'struct'
    ? (node.fields ?? []).reduce((sum, field) => sum + headerWidth(field), 0)
    : 1;
}

function headerDepth(node: HeaderNode): number {
  return node.kind === 'struct' && node.fields && node.fields.length > 0
    ? 1 + Math.max(...node.fields.map((field) => headerDepth(field)))
    : 1;
}

function collectHeaderCells(
  node: HeaderNode,
  row: number,
  depth: number,
  column: number,
  cells: PreviewLayoutHeaderCell[]
): void {
  const colSpan = headerWidth(node);
  if (node.kind === 'struct') {
    cells.push({ name: node.name, row, column, colSpan, rowSpan: 1, repeated: node.repeated });
    let childColumn = column;
    (node.fields ?? []).forEach((child) => {
      collectHeaderCells(child, row + 1, depth, childColumn, cells);
      childColumn += headerWidth(child);
    });
    return;
  }

  cells.push({
    name: node.name,
    row,
    column,
    colSpan: 1,
    rowSpan: depth - row + 1,
    repeated: node.repeated
  });
}

function buildHeaderRows(fields: PreviewNode[]): PreviewLayoutHeaderCell[][] {
  const shape = fields.map((field) => headerShape(field));
  if (shape.length === 0) {
    return [];
  }

  const depth = Math.max(...shape.map((field) => headerDepth(field)));
  const cells: PreviewLayoutHeaderCell[] = [];
  let column = 1;
  shape.forEach((field) => {
    collectHeaderCells(field, 1, depth, column, cells);
    column += headerWidth(field);
  });

  const rows = Array.from({ length: depth }, () => [] as PreviewLayoutHeaderCell[]);
  cells.forEach((cell) => rows[cell.row - 1].push(cell));
  return rows;
}

function alignLayouts(children: InternalLayout[]): InternalLayout {
  const height = Math.max(...children.map((child) => child.height), 1);
  const rows = Array.from({ length: height }, (_, rowIndex) => children.flatMap((child) =>
    child.rows[rowIndex] || child.rows[child.rows.length - 1]
  ));
  return {
    width: children.reduce((sum, child) => sum + child.width, 0),
    height,
    rows
  };
}

function valueAt(value: unknown, name: string): unknown {
  return isRecord(value) ? value[name] : undefined;
}

function layoutNode(
  node: PreviewNode,
  value: unknown,
  createCell: (kind: InternalCell['kind'], value?: unknown) => InternalCell
): InternalLayout {
  if (node.kind === 'scalar') {
    return { width: 1, height: 1, rows: [[createCell(value === null || value === undefined ? 'null' : 'value', value)]] };
  }

  if (node.kind === 'list') {
    if (value === null || value === undefined) {
      const cell = createCell('null');
      return { width: nodeWidth(node), height: 1, rows: [Array(nodeWidth(node)).fill(cell)] };
    }
    if (!Array.isArray(value) || value.length === 0) {
      const cell = createCell('empty');
      return { width: nodeWidth(node), height: 1, rows: [Array(nodeWidth(node)).fill(cell)] };
    }

    const items = value.map((item) => layoutNode(node.element, item, createCell));
    return {
      width: nodeWidth(node),
      height: items.reduce((sum, item) => sum + item.height, 0),
      rows: items.flatMap((item) => item.rows)
    };
  }

  return alignLayouts(node.fields.map((field) => layoutNode(
    field,
    valueAt(value, field.name),
    createCell
  )));
}

function materializeCells(layout: InternalLayout): Array<{ cells: PreviewLayoutCell[] }> {
  const cells = new Map<number, {
    cell: InternalCell;
    startRow: number;
    startColumn: number;
    endRow: number;
    endColumn: number;
  }>();

  layout.rows.forEach((row, rowIndex) => row.forEach((cell, columnIndex) => {
    const existing = cells.get(cell.id);
    if (existing) {
      existing.endRow = rowIndex;
      existing.endColumn = columnIndex;
    } else {
      cells.set(cell.id, {
        cell,
        startRow: rowIndex,
        startColumn: columnIndex,
        endRow: rowIndex,
        endColumn: columnIndex
      });
    }
  }));

  return layout.rows.map((row, rowIndex) => {
    const result: PreviewLayoutCell[] = [];
    let column = 0;
    while (column < row.length) {
      const cell = cells.get(row[column].id);
      if (!cell) {
        throw new Error('Invalid preview layout: missing cell owner.');
      }
      if (cell.startRow === rowIndex && cell.startColumn === column) {
        result.push({
          kind: cell.cell.kind,
          value: cell.cell.value,
          colSpan: cell.endColumn - cell.startColumn + 1,
          rowSpan: cell.endRow - cell.startRow + 1
        });
      }
      column = cell.endColumn + 1;
    }
    return { cells: result };
  });
}

export function layoutPreview(columns: string[], rows: unknown[][]): PreviewLayout {
  const schema = buildSchema(columns, rows);
  let nextCellId = 0;
  const createCell = (kind: InternalCell['kind'], value?: unknown): InternalCell => ({
    id: nextCellId++,
    kind,
    value
  });

  const dataRows = rows.flatMap((row) => {
    const fields = schema.fields.map((field) => layoutNode(
      field,
      materializeRootValue(field, row),
      createCell
    ));
    return materializeCells(alignLayouts(fields));
  });

  return {
    columnCount: schema.fields.reduce((sum, field) => sum + nodeWidth(field), 0),
    headerRows: buildHeaderRows(schema.fields),
    rows: dataRows
  };
}

export function renderPreviewTable(layout: PreviewLayout): string {
  const headers = layout.headerRows.map((row) => `<tr>${row.map((cell) => {
    const icon = cell.repeated
      ? '<svg class="repeat-icon" viewBox="0 0 12 10" role="img" aria-label="one-to-many"><title>one-to-many</title><path d="M1 5h4M5 5l5-3M5 5h5M5 5l5 3"></path></svg>'
      : '';
    return `<th colspan="${cell.colSpan}" rowspan="${cell.rowSpan}">${escapeHtml(cell.name || 'value')}${icon}</th>`;
  }).join('')}</tr>`).join('');
  const rows = layout.rows.map((row) => `<tr>${row.cells.map((cell) => {
    const content = cell.kind === 'null'
      ? '<span class="null">NULL</span>'
      : cell.kind === 'empty'
        ? '<span class="null">EMPTY</span>'
        : escapeHtml(formatValue(cell.value));
    const rowSpan = cell.rowSpan > 1 ? ` rowspan="${cell.rowSpan}"` : '';
    const colSpan = cell.colSpan > 1 ? ` colspan="${cell.colSpan}"` : '';
    return `<td${rowSpan}${colSpan}>${content}</td>`;
  }).join('')}</tr>`).join('');
  return `<table><thead>${headers}</thead><tbody>${rows}</tbody></table>`;
}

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
    .repeat-icon { width: .8em; height: .8em; margin-left: .25em; vertical-align: -.08em; fill: none; stroke: currentColor; stroke-width: 1.2; stroke-linecap: round; stroke-linejoin: round; }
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

    const layout = layoutPreview(this.preview.columns, this.preview.rows);
    return `<div class="table-wrap">${renderPreviewTable(layout)}</div>`;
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
