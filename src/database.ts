import { DuckDBInstance } from '@duckdb/node-api';

export const PREVIEW_ROW_LIMIT = 100;

export interface TableRef {
  catalog: string;
  schema: string;
  name: string;
}

export interface TablePreview {
  columns: string[];
  rows: unknown[][];
}

interface ColumnDescription {
  name: string;
  type: string;
}

const PREVIEW_SOURCE_ALIAS = '__duckdb_preview_source';

export function fullyQualifiedName(table: TableRef): string {
  return `${table.catalog}.${table.schema}.${table.name}`;
}

export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function quoteString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function qualifiedSqlName(table: TableRef): string {
  return [table.catalog, table.schema, table.name].map(quoteIdentifier).join('.');
}

async function query(
  databasePath: string,
  sql: string
): Promise<{ columns: string[]; rows: unknown[][] }> {
  const instance = await DuckDBInstance.create(databasePath, {
    access_mode: 'READ_ONLY'
  });

  try {
    const connection = await instance.connect();
    try {
      const reader = await connection.runAndReadAll(sql);
      return {
        columns: reader.columnNames(),
        rows: reader.getRowsJson()
      };
    } finally {
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

export async function listTables(databasePath: string): Promise<TableRef[]> {
  const result = await query(
    databasePath,
    `SELECT database_name, schema_name, table_name
       FROM duckdb_tables()
      WHERE NOT internal
        AND NOT temporary
      ORDER BY database_name, schema_name, table_name`
  );

  return result.rows.map((row) => ({
    catalog: String(row[0]),
    schema: String(row[1]),
    name: String(row[2])
  }));
}

async function describeTable(
  databasePath: string,
  table: TableRef
): Promise<ColumnDescription[]> {
  const result = await query(
    databasePath,
    `DESCRIBE SELECT * FROM ${qualifiedSqlName(table)}`
  );

  return result.rows.map((row) => ({
    name: String(row[0]),
    type: String(row[1])
  }));
}

function isStructType(type: string): boolean {
  const normalized = type.trim();
  // A list of structs is reported as STRUCT(...)[]; only the bare STRUCT
  // should be recursively projected into leaf columns.
  return /^STRUCT\s*\(/i.test(normalized) && !/\]\s*$/.test(normalized);
}

async function describeStruct(
  databasePath: string,
  table: TableRef,
  expression: string
): Promise<ColumnDescription[]> {
  const source = quoteIdentifier(PREVIEW_SOURCE_ALIAS);
  const result = await query(
    databasePath,
    `DESCRIBE SELECT unnest(${expression})
       FROM ${qualifiedSqlName(table)} AS ${source}`
  );

  return result.rows.map((row) => ({
    name: String(row[0]),
    type: String(row[1])
  }));
}

async function flattenedProjection(
  databasePath: string,
  table: TableRef
): Promise<string[]> {
  const source = quoteIdentifier(PREVIEW_SOURCE_ALIAS);
  const descriptions = await describeTable(databasePath, table);
  const projection: string[] = [];

  async function addLeaves(
    expression: string,
    path: string[],
    type: string
  ): Promise<void> {
    if (!isStructType(type)) {
      projection.push(
        `${expression} AS ${quoteIdentifier(path.join('.'))}`
      );
      return;
    }

    for (const child of await describeStruct(databasePath, table, expression)) {
      await addLeaves(
        `struct_extract(${expression}, ${quoteString(child.name)})`,
        [...path, child.name],
        child.type
      );
    }
  }

  for (const column of descriptions) {
    await addLeaves(
      `${source}.${quoteIdentifier(column.name)}`,
      [column.name],
      column.type
    );
  }

  return projection;
}

export async function previewTable(
  databasePath: string,
  table: TableRef,
  limit = PREVIEW_ROW_LIMIT
): Promise<TablePreview> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('Preview row limit must be a positive integer.');
  }

  const projection = await flattenedProjection(databasePath, table);
  if (projection.length === 0) {
    return { columns: [], rows: [] };
  }

  return query(
    databasePath,
    `SELECT ${projection.join(', ')}
       FROM ${qualifiedSqlName(table)} AS ${quoteIdentifier(PREVIEW_SOURCE_ALIAS)}
      LIMIT ${limit}`
  );
}
