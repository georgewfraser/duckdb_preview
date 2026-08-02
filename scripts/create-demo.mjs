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
      CREATE SCHEMA sales;
      CREATE TABLE sales.orders (
        order_id INTEGER,
        customer VARCHAR,
        total DECIMAL(10, 2),
        ordered_at TIMESTAMP
      );
      INSERT INTO sales.orders VALUES
        (1001, 'Ada Lovelace', 42.50, '2026-07-20 09:30:00'),
        (1002, 'Grace Hopper', 125.00, '2026-07-21 14:10:00'),
        (1003, 'Edsger Dijkstra', NULL, '2026-07-22 08:05:00');
      CREATE TABLE main.products (sku VARCHAR, name VARCHAR, in_stock BOOLEAN);
      INSERT INTO main.products VALUES
        ('DUCK-1', 'Tiny Duck', true),
        ('DUCK-2', 'Large Duck', false);
      CREATE TABLE main.users (
        id INTEGER,
        name STRUCT(first VARCHAR, last VARCHAR),
        contact STRUCT(email VARCHAR, address STRUCT(city VARCHAR, country VARCHAR))
      );
      INSERT INTO main.users VALUES
        (1, {'first': 'Ada', 'last': 'Lovelace'}, {'email': 'ada@example.com', 'address': {'city': 'London', 'country': 'UK'}}),
        (2, {'first': 'Grace', 'last': 'Hopper'}, {'email': 'grace@example.com', 'address': {'city': 'Arlington', 'country': 'US'}}),
        (3, NULL, NULL);
    `);
  } finally {
    connection.closeSync();
  }
} finally {
  instance.closeSync();
}

console.log(`Created ${databasePath}`);
