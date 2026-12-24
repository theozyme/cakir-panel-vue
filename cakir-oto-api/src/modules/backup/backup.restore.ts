import { createHash } from "node:crypto";

import JSZip from "jszip";
import pg from "pg";

import { BACKUP_FORMAT, BACKUP_VERSION, type BackupManifest } from "./backup.types.js";

const INSERT_SIZE = 500;
const quote = pg.escapeIdentifier;

/** Reads and verifies the whole archive before the target database is touched. */
const readArchive = async (archive: Buffer) => {
  const zip = await JSZip.loadAsync(archive);
  const manifestText = await zip.file("manifest.json")?.async("string");
  if (!manifestText) throw new Error("Bu dosya bir panel yedeği değil: manifest.json yok.");
  const manifest = JSON.parse(manifestText) as BackupManifest;
  if (manifest.format !== BACKUP_FORMAT || manifest.version !== BACKUP_VERSION) {
    throw new Error("Yedek biçimi veya sürümü desteklenmiyor.");
  }

  const lines = new Map<string, string[]>();
  for (const table of manifest.tables) {
    const content = await zip.file(table.file)?.async("string");
    if (content === undefined) throw new Error(`Yedekte ${table.file} eksik.`);
    const tableLines = content === "" ? [] : content.split("\n");
    if (
      createHash("sha256").update(content).digest("hex") !== table.sha256 ||
      tableLines.length !== table.rows
    ) {
      throw new Error(`Yedek bozuk: ${table.file} doğrulanamadı.`);
    }
    lines.set(table.name, tableLines);
  }
  return { manifest, lines };
};

const loadTable = async (
  client: pg.Client,
  table: BackupManifest["tables"][number],
  lines: string[],
) => {
  const name = quote(table.name);
  const { rows: columnTypes } = await client.query<{ name: string; type: string }>(
    `SELECT attname AS name, format_type(atttypid, atttypmod) AS type
     FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped`,
    [name],
  );
  const types = new Map(columnTypes.map((column) => [column.name, column.type]));
  const values = table.columns
    .map((column, index) => `(r.v->>${index})::${types.get(column)}`)
    .join(", ");
  for (let start = 0; start < lines.length; start += INSERT_SIZE) {
    await client.query(
      `INSERT INTO ${name} (${table.columns.map(quote).join(", ")})
       SELECT ${values} FROM json_array_elements($1::json) AS r(v)`,
      [`[${lines.slice(start, start + INSERT_SIZE).join(",")}]`],
    );
  }
  const { rows } = await client.query<{ count: string }>(`SELECT count(*) AS count FROM ${name}`);
  if (Number(rows[0]!.count) !== table.rows) {
    throw new Error(`${table.name}: ${table.rows} satır beklendi, ${rows[0]!.count} yüklendi.`);
  }
};

/** Restores into an EMPTY database only; there is deliberately no overwrite option. */
export const restoreBackup = async (
  archive: Buffer,
  connectionString: string,
): Promise<BackupManifest> => {
  const { manifest, lines } = await readArchive(archive);

  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 20_000 });
  client.on("error", (error) => console.error("Hedef bağlantısı koptu:", error.message));
  try {
    await client.connect();
    // All or nothing: closing the connection rolls back an unfinished restore.
    await client.query("BEGIN");
    const { rows: existing } = await client.query(
      "SELECT 1 FROM pg_class WHERE relnamespace = current_schema()::regnamespace LIMIT 1",
    );
    if (existing.length > 0) {
      throw new Error("Hedef veritabanı boş değil. Hiçbir şey değiştirilmedi.");
    }
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query("SET LOCAL datestyle = 'ISO, YMD'");
    await client.query("SET LOCAL check_function_bodies = off");

    for (const statement of manifest.schema.beforeData) await client.query(statement);
    for (const table of manifest.tables) {
      await loadTable(client, table, lines.get(table.name)!);
    }
    // Added last: triggers cannot rewrite restored values and keys validate every row.
    for (const statement of manifest.schema.afterData) await client.query(statement);
    await client.query("COMMIT");
    return manifest;
  } finally {
    await client.end().catch(() => undefined);
  }
};
