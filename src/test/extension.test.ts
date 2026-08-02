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
import { escapeHtml } from '../extension';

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

  test('quotes identifiers and escapes webview content', () => {
    assert.equal(quoteIdentifier('a"b'), '"a""b"');
    assert.equal(
      qualifiedSqlName({ catalog: 'db', schema: 'odd.schema', name: 'a"b' }),
      '"db"."odd.schema"."a""b"'
    );
    assert.equal(escapeHtml('<script>"x" & y</script>'), '&lt;script&gt;&quot;x&quot; &amp; y&lt;/script&gt;');
  });
});
