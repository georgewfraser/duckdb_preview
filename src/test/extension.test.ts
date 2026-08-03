import * as assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import * as vscode from 'vscode';
import {
  fullyQualifiedName,
  listTables,
  previewTable,
  qualifiedSqlName,
  quoteIdentifier
} from '../database';
import { escapeHtml, layoutPreview, renderPreviewTable } from '../extension';

suite('DuckDB Preview extension', () => {
  test('activates and registers a default DuckDB custom editor', async () => {
    const extension = vscode.extensions.getExtension('local.duckdb-preview');
    assert.ok(extension, 'extension should be installed in the test host');
    await extension.activate();

    const editor = extension.packageJSON.contributes.customEditors[0];
    assert.equal(editor.viewType, 'duckdbPreview.editor');
    assert.equal(editor.priority, 'default');
    assert.deepEqual(editor.selector, [{ filenamePattern: '*.duckdb' }]);
  });

  test('lists fully qualified tables in sorted order and previews rows', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'duckdb-preview-'));
    const databasePath = path.join(directory, 'fixture.duckdb');
    const instance = await DuckDBInstance.create(databasePath);

    try {
      const connection = await instance.connect();
      try {
        await connection.run(`
          CREATE SCHEMA analytics;
          CREATE TABLE analytics.z_events (id INTEGER, label VARCHAR);
          INSERT INTO analytics.z_events VALUES (2, 'second'), (1, 'first');
          CREATE TABLE analytics.a_accounts (id INTEGER);
          CREATE TABLE main.people (name VARCHAR, active BOOLEAN);
          INSERT INTO main.people VALUES ('Ada', true), (NULL, false);
        `);
      } finally {
        connection.closeSync();
      }
    } finally {
      instance.closeSync();
    }

    try {
      const tables = await listTables(databasePath);
      const names = tables.map(fullyQualifiedName);
      assert.deepEqual(names, [...names].sort());
      assert.deepEqual(
        tables.map((table) => `${table.schema}.${table.name}`),
        ['analytics.a_accounts', 'analytics.z_events', 'main.people']
      );

      const people = tables.find((table) => table.name === 'people');
      assert.ok(people);
      const preview = await previewTable(databasePath, people, 1);
      assert.deepEqual(preview.columns, ['name', 'active']);
      assert.deepEqual(preview.rows, [['Ada', true]]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('shreds struct columns into qualified leaf columns', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'duckdb-preview-'));
    const databasePath = path.join(directory, 'fixture.duckdb');
    const instance = await DuckDBInstance.create(databasePath);

    try {
      const connection = await instance.connect();
      try {
        await connection.run(`
          CREATE TABLE main.users (
            id INTEGER,
            name STRUCT(first VARCHAR, last VARCHAR)
          );
          INSERT INTO main.users VALUES
            (1, {'first': 'Ada', 'last': 'Lovelace'}),
            (2, NULL);
        `);
      } finally {
        connection.closeSync();
      }
    } finally {
      instance.closeSync();
    }

    try {
      const preview = await previewTable(databasePath, {
        catalog: 'fixture',
        schema: 'main',
        name: 'users'
      });
      assert.deepEqual(preview.columns, [
        'id',
        'name.first',
        'name.last'
      ]);
      assert.deepEqual(preview.rows, [
        [1, 'Ada', 'Lovelace'],
        [2, null, null]
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('lays out a list of structs with rowspans in one table', () => {
    const layout = layoutPreview(
      ['order_id', 'items'],
      [
        [1001, [
          { sku: 'DUCK-1', quantity: 2, price: 12.5 },
          { sku: 'DUCK-2', quantity: 1, price: 32 }
        ]],
        [1002, [{ sku: 'DUCK-3', quantity: 4, price: 8.75 }]],
        [1003, []]
      ]
    );

    assertLayoutOccupancy(layout);
    assert.equal(layout.columnCount, 4);
    assert.equal(layout.rows.length, 4);
    assert.deepEqual(layout.headerRows[0].map((cell) => [cell.name, cell.colSpan]), [
      ['order_id', 1], ['items', 3]
    ]);
    assert.equal(layout.headerRows[0][0].repeated, false);
    assert.equal(layout.headerRows[0][1].repeated, true);
    assert.deepEqual(layout.rows[0].cells.map((cell) => [cell.value, cell.rowSpan, cell.colSpan]), [
      [1001, 2, 1], ['DUCK-1', 1, 1], [2, 1, 1], [12.5, 1, 1]
    ]);
    assert.deepEqual(layout.rows[1].cells.map((cell) => cell.value), ['DUCK-2', 1, 32]);
    assert.deepEqual(layout.rows[3].cells.map((cell) => [cell.kind, cell.colSpan]), [
      ['value', 1], ['empty', 3]
    ]);
    const html = renderPreviewTable(layout);
    assert.equal((html.match(/<table/g) ?? []).length, 1);
    assert.equal((html.match(/class="repeat-icon"/g) ?? []).length, 1);
  });

  test('aligns independent repeated fields inside nested structs', () => {
    const layout = layoutPreview(
      ['id', 'profile.display_name', 'profile.roles', 'profile.devices'],
      [
        [1, 'Ada', ['admin', 'author'], [
          { kind: 'laptop', last_seen: '2026-01-04' },
          { kind: 'tablet', last_seen: '2026-01-02' }
        ]],
        [2, 'Grace', ['viewer'], []]
      ]
    );

    assertLayoutOccupancy(layout);
    assert.equal(layout.columnCount, 5);
    assert.equal(layout.rows.length, 3);
    assert.deepEqual(layout.rows[0].cells.map((cell) => [cell.value, cell.rowSpan]), [
      [1, 2], ['Ada', 2], ['admin', 1], ['laptop', 1], ['2026-01-04', 1]
    ]);
    assert.deepEqual(layout.rows[1].cells.map((cell) => cell.value), [
      'author', 'tablet', '2026-01-02'
    ]);
    assert.deepEqual(layout.rows[2].cells.map((cell) => [cell.value, cell.kind, cell.colSpan]), [
      [2, 'value', 1], ['Grace', 'value', 1], ['viewer', 'value', 1],
      [undefined, 'empty', 2]
    ]);
  });

  test('handles nested lists without creating nested tables', () => {
    const layout = layoutPreview(
      ['id', 'matrix'],
      [[1, [[1, 2, 3], [4, 5], []]], [2, [[10], [20, 30]]], [3, null]]
    );

    assertLayoutOccupancy(layout);
    assert.equal(layout.columnCount, 2);
    assert.equal(layout.rows.length, 10);
    assert.equal(layout.rows[0].cells[0].rowSpan, 6);
    assert.equal(layout.rows[6].cells[0].rowSpan, 3);
    assert.equal(layout.rows[9].cells[1].kind, 'null');
    assert.equal((renderPreviewTable(layout).match(/<table/g) ?? []).length, 1);
  });

  test('lays out deeply nested lists without breaking row groups', () => {
    const layout = layoutPreview(
      ['account_id', 'sessions', 'metrics.daily', 'metrics.percentiles'],
      [
        [7, [
          { session_id: 's-01', agent: { browser: 'Firefox', version: '123' }, events: [
            { at: '09:00', action: 'open', labels: ['landing', 'new'] },
            { at: '09:02', action: 'click', labels: [] }
          ] },
          { session_id: 's-02', agent: { browser: 'Safari', version: '17' }, events: [] }
        ], [1.2, 2.4, 1.9], [{ p: 50, value: 1.7 }, { p: 95, value: 2.8 }]],
        [8, [], null, null]
      ]
    );

    assertLayoutOccupancy(layout);
    assert.equal(layout.columnCount, 10);
    assert.equal(layout.rows.length, 5);
    assert.equal(layout.rows[0].cells[0].rowSpan, 4);
    assert.equal(layout.rows[0].cells[1].rowSpan, 3);
    assert.equal(layout.rows[1].cells.find((cell) => cell.value === 2.8)?.rowSpan, 3);
    assert.equal(layout.rows[4].cells[0].value, 8);
  });

  test('preserves list columns when previewing list-of-struct data', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'duckdb-preview-'));
    const databasePath = path.join(directory, 'fixture.duckdb');
    const instance = await DuckDBInstance.create(databasePath);

    try {
      const connection = await instance.connect();
      try {
        await connection.run(`
          CREATE TABLE main.orders (
            id INTEGER,
            items STRUCT(sku VARCHAR, quantity INTEGER)[],
            tags VARCHAR[]
          );
          INSERT INTO main.orders VALUES
            (1, [{'sku': 'DUCK-1', 'quantity': 2}], ['new', 'sale']);
        `);
      } finally {
        connection.closeSync();
      }
    } finally {
      instance.closeSync();
    }

    try {
      const preview = await previewTable(databasePath, {
        catalog: 'fixture',
        schema: 'main',
        name: 'orders'
      });
      assert.deepEqual(preview.columns, ['id', 'items', 'tags']);
      assert.deepEqual(preview.rows, [[
        1,
        [{ sku: 'DUCK-1', quantity: 2 }],
        ['new', 'sale']
      ]]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('quotes identifiers and escapes webview content', () => {
    assert.equal(quoteIdentifier('a"b'), '"a""b"');
    assert.equal(
      qualifiedSqlName({ catalog: 'db', schema: 'odd.schema', name: 'a"b' }),
      '"db"."odd.schema"."a""b"'
    );
    assert.equal(escapeHtml('<script>"x" & y</script>'), '&lt;script&gt;&quot;x&quot; &amp; y&lt;/script&gt;');
  });
});

function assertLayoutOccupancy(layout: ReturnType<typeof layoutPreview>): void {
  const grid: Array<Array<unknown>> = Array.from(
    { length: layout.rows.length },
    () => Array(layout.columnCount).fill(undefined)
  );

  layout.rows.forEach((row, rowIndex) => {
    let column = 0;
    row.cells.forEach((cell) => {
      while (grid[rowIndex][column] !== undefined) {
        column++;
      }
      assert.ok(column + cell.colSpan <= layout.columnCount);
      for (let y = rowIndex; y < rowIndex + cell.rowSpan; y++) {
        assert.ok(y < grid.length);
        for (let x = column; x < column + cell.colSpan; x++) {
          assert.equal(grid[y][x], undefined);
          grid[y][x] = cell;
        }
      }
      column += cell.colSpan;
    });
  });

  grid.forEach((row) => row.forEach((cell) => assert.ok(cell)));
}
