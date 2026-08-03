import { mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';

const directory = resolve('demo');
const databasePath = resolve(directory, 'sample.duckdb');
await mkdir(directory, { recursive: true });
await rm(databasePath, { force: true });
await rm(`${databasePath}.wal`, { force: true });

const instance = await DuckDBInstance.create(databasePath);
try {
  const connection = await instance.connect();
  try {
    await connection.run(`
      CREATE TABLE main.flat_scalars (
        id INTEGER,
        name VARCHAR,
        active BOOLEAN
      );
      INSERT INTO main.flat_scalars VALUES
        (1, 'Ada', true),
        (2, 'Grace', false);

      CREATE TABLE main.nested_structs (
        id INTEGER,
        "user" STRUCT(
          name VARCHAR,
          address STRUCT(city VARCHAR, country VARCHAR)
        )
      );
      INSERT INTO main.nested_structs VALUES
        (1, {'name': 'Ada', 'address': {'city': 'London', 'country': 'UK'}}),
        (2, {'name': 'Grace', 'address': {'city': 'New York', 'country': 'US'}});

      CREATE TABLE main.list_scalars (
        id INTEGER,
        tags VARCHAR[]
      );
      INSERT INTO main.list_scalars VALUES
        (1, ['language', 'compiler', 'pioneer']),
        (2, []),
        (3, NULL);

      CREATE TABLE main.list_structs (
        order_id INTEGER,
        items STRUCT(sku VARCHAR, quantity INTEGER, price DECIMAL(10, 2))[]
      );
      INSERT INTO main.list_structs VALUES
        (1001, [
          {'sku': 'DUCK-1', 'quantity': 2, 'price': 12.5},
          {'sku': 'DUCK-2', 'quantity': 1, 'price': 32}
        ]),
        (1002, [{'sku': 'DUCK-3', 'quantity': 4, 'price': 8.75}]),
        (1003, []);

      CREATE TABLE main.struct_lists (
        id INTEGER,
        profile STRUCT(
          display_name VARCHAR,
          roles VARCHAR[],
          devices STRUCT(kind VARCHAR, last_seen DATE)[]
        )
      );
      INSERT INTO main.struct_lists VALUES
        (1, {
          'display_name': 'Ada',
          'roles': ['admin', 'author'],
          'devices': [
            {'kind': 'laptop', 'last_seen': DATE '2026-01-04'},
            {'kind': 'tablet', 'last_seen': DATE '2026-01-02'}
          ]
        }),
        (2, {
          'display_name': 'Grace',
          'roles': ['viewer'],
          'devices': []
        });

      CREATE TABLE main.nested_lists (
        id INTEGER,
        matrix INTEGER[][]
      );
      INSERT INTO main.nested_lists VALUES
        (1, [[1, 2, 3], [4, 5], []]),
        (2, [[10], [20, 30]]),
        (3, NULL);

      CREATE TABLE main.deep_mix (
        account_id INTEGER,
        sessions STRUCT(
          session_id VARCHAR,
          agent STRUCT(browser VARCHAR, version VARCHAR),
          events STRUCT("at" TIMESTAMP, action VARCHAR, labels VARCHAR[])[]
        )[],
        metrics STRUCT(
          daily DOUBLE[],
          percentiles STRUCT(p INTEGER, value DOUBLE)[]
        )
      );
      INSERT INTO main.deep_mix VALUES
        (7, [
          {
            'session_id': 's-01',
            'agent': {'browser': 'Firefox', 'version': '123'},
            'events': [
              {'at': TIMESTAMP '2026-01-01 09:00:00', 'action': 'open', 'labels': ['landing', 'new']},
              {'at': TIMESTAMP '2026-01-01 09:02:00', 'action': 'click', 'labels': []}
            ]
          },
          {
            'session_id': 's-02',
            'agent': {'browser': 'Safari', 'version': '17'},
            'events': []
          }
        ], {
          'daily': [1.2, 2.4, 1.9],
          'percentiles': [
            {'p': 50, 'value': 1.7},
            {'p': 95, 'value': 2.8}
          ]
        }),
        (8, [], {'daily': NULL, 'percentiles': NULL});
    `);
  } finally {
    connection.closeSync();
  }
} finally {
  instance.closeSync();
}

console.log(`Created ${databasePath}`);
