import { createHash } from "node:crypto";

import JSZip from "jszip";
import pg from "pg";

import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  type BackupManifest,
  type BackupSchema,
  type BackupTable,
} from "./backup.types.js";

const FETCH_SIZE = 1000;
const quote = pg.escapeIdentifier;

type SourceTable = { name: string; columns: string[]; definition: string };

/**
 * Tables come from the database catalog instead of the Prisma schema, so a table
 * added later is backed up without touching this file.
 */
const listTables = async (client: pg.Client): Promise<SourceTable[]> => {
  const { rows } = await client.query<SourceTable>(`
    SELECT c.relname AS name,
           array_agg(a.attname::text ORDER BY a.attnum) AS columns,
           format('CREATE TABLE %I (%s)', c.relname, string_agg(
             format('%I %s', a.attname, format_type(a.atttypid, a.atttypmod))
               || coalesce(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), '')
               || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END,
             ', ' ORDER BY a.attnum
           )) AS definition
    FROM pg_class c
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
    GROUP BY c.oid, c.relname
    ORDER BY c.relname
  `);
  return rows;
};

const readSchema = async (client: pg.Client, tables: SourceTable[]): Promise<BackupSchema> => {
  const definitions = async (sql: string) =>
    (await client.query<{ definition: string }>(sql)).rows.map((row) => row.definition);

  const enums = await definitions(`
    SELECT format('CREATE TYPE %I AS ENUM (%s)', t.typname,
                  string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder)) AS definition
    FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
    WHERE t.typnamespace = current_schema()::regnamespace
    GROUP BY t.typname ORDER BY t.typname
  `);
  const functions = await definitions(`
    SELECT pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p
    WHERE p.pronamespace = current_schema()::regnamespace AND p.prokind IN ('f', 'p')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    ORDER BY p.proname, p.oid
  `);
  const constraints = (types: string) =>
    definitions(`
      SELECT format('ALTER TABLE %s ADD CONSTRAINT %I %s', conrelid::regclass, conname,
                    pg_get_constraintdef(oid)) AS definition
      FROM pg_constraint
      WHERE connamespace = current_schema()::regnamespace AND conrelid <> 0
        AND contype IN (${types})
      ORDER BY conrelid::regclass::text, conname
    `);
  const keys = await constraints("'p', 'u', 'c', 'x'");
  const indexes = await definitions(`
    SELECT pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
    WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
      AND NOT EXISTS (
        SELECT 1 FROM pg_constraint k
        WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x')
      )
    ORDER BY i.indexrelid::regclass::text
  `);
  const foreignKeys = await constraints("'f'");
  const triggers = await definitions(`
    SELECT pg_get_triggerdef(t.oid) AS definition
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relnamespace = current_schema()::regnamespace AND NOT t.tgisinternal
    ORDER BY c.relname, t.tgname
  `);
  return {
    beforeData: [...enums, ...functions, ...tables.map((table) => table.definition)],
    afterData: [...keys, ...indexes, ...foreignKeys, ...triggers],
  };
};

/** Every value travels as PostgreSQL text: decimals, dates and JSON never pass through JS types. */
const readTable = async (client: pg.Client, name: string, columns: string[]) => {
  const values = columns.map((column) => `${quote(column)}::text`).join(", ");
  await client.query(
    `DECLARE backup_cursor NO SCROLL CURSOR FOR
     SELECT to_json(ARRAY[${values}])::text FROM ${quote(name)}`,
  );
  const lines: string[] = [];
  for (;;) {
    const { rows } = await client.query<[string]>({
      text: `FETCH ${FETCH_SIZE} FROM backup_cursor`,
      rowMode: "array",
    });
    for (const [line] of rows) lines.push(line);
    if (rows.length < FETCH_SIZE) break;
  }
  await client.query("CLOSE backup_cursor");
  return lines;
};

export const createBackup = async (
  connectionString: string,
): Promise<{ archive: Buffer; manifest: BackupManifest }> => {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 20_000 });
  // A connection lost between queries is emitted as an event; the next query then rejects.
  client.on("error", (error) => console.error("Yedek bağlantısı koptu:", error.message));

  try {
    await client.connect();
    // One read-only snapshot: tables stay consistent with each other and nothing can be written.
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query("SET LOCAL datestyle = 'ISO, YMD'");

    const zip = new JSZip();
    const tables: BackupTable[] = [];
    const sourceTables = await listTables(client);
    for (const { name, columns } of sourceTables) {
      const lines = await readTable(client, name, columns);
      const content = lines.join("\n");
      const file = `data/${name}.ndjson`;
      zip.file(file, content);
      tables.push({
        name,
        columns,
        rows: lines.length,
        file,
        sha256: createHash("sha256").update(content).digest("hex"),
      });
    }

    const schema = await readSchema(client, sourceTables);
    await client.query("COMMIT");

    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      schema,
      tables,
    };
    zip.file("manifest.json", JSON.stringify(manifest, null, 2));
    const archive = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    return { archive, manifest };
  } finally {
    await client.end().catch(() => undefined);
  }
};
