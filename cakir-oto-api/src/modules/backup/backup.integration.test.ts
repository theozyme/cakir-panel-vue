import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { after, before, describe, test } from "node:test";

import JSZip from "jszip";
import pg from "pg";

import { restoreBackup } from "./backup.restore.js";
import { createBackup } from "./backup.service.js";
import type { BackupManifest } from "./backup.types.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

/** Archive content by table, ignoring physical row order. */
const readRows = async (archive: Buffer) => {
  const zip = await JSZip.loadAsync(archive);
  const manifest = JSON.parse(await zip.file("manifest.json")!.async("string")) as BackupManifest;
  const rows: Record<string, string[]> = {};
  for (const table of manifest.tables) {
    rows[table.name] = (await zip.file(table.file)!.async("string")).split("\n").sort();
  }
  return { zip, manifest, rows };
};

describe("database backup and restore", { skip: !testDatabaseUrl }, () => {
  const plate = `YDK ${randomUUID().slice(0, 8)}`;
  const ids = {
    vehicle: randomUUID(),
    visit: randomUUID(),
    operation: randomUUID(),
    supplier: randomUUID(),
    product: randomUUID(),
    firstEntry: randomUUID(),
    secondEntry: randomUUID(),
  };
  const noteContent = 'Satır 1\nSatır 2\t"tırnak" \\ ters eğik; ğüşıöç İ 🚗 null';
  const createdDatabases: string[] = [];
  let admin: pg.Client;
  let server: Server;
  let url: string;
  let cookie: string;

  const createEmptyDatabase = async () => {
    const name = `backup_test_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE DATABASE ${name}`);
    createdDatabases.push(name);
    const target = new URL(testDatabaseUrl!);
    target.pathname = `/${name}`;
    return target.toString();
  };

  before(async () => {
    // This suite creates and drops databases, so it only ever runs against a local server.
    assert.ok(["localhost", "127.0.0.1"].includes(new URL(testDatabaseUrl!).hostname));
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AUTH_USERNAME = "backup-integration";
    process.env.AUTH_PASSWORD = randomUUID();
    process.env.AUTH_SECRET = randomUUID() + randomUUID();
    admin = new pg.Client({ connectionString: testDatabaseUrl });
    await admin.connect();

    await admin.query(
      `INSERT INTO vehicles (id, plate, updated_at) VALUES ($1, $2, '2026-01-02 03:04:05.678')`,
      [ids.vehicle, plate],
    );
    await admin.query(
      `INSERT INTO vehicle_visits (id, vehicle_id, arrival_at) VALUES ($1, $2, '2026-03-29 00:30')`,
      [ids.visit, ids.vehicle],
    );
    await admin.query(
      `INSERT INTO vehicle_operations
         (id, visit_id, vehicle_id, description, operation_type, price, payment_method,
          operation_at, updated_at)
       VALUES ($1, $2, $3, 'Test', 'POWER_TAILGATE', 999999999999.99, 'CASH', now(), now())`,
      [ids.operation, ids.visit, ids.vehicle],
    );
    // JSON null and SQL NULL are different values and must stay different.
    await admin.query(
      `INSERT INTO vehicle_operation_revisions
         (id, operation_id, action, from_revision, to_revision, before_json, after_json)
       VALUES ($1, $3, 'UPDATE', 1, 2, '{"tutar": 12345678901234567890.10}', 'null'),
              ($2, $3, 'DELETE', 2, 3, '[]', NULL)`,
      [randomUUID(), randomUUID(), ids.operation],
    );
    await admin.query(
      `INSERT INTO suppliers (id, name, currency, updated_at) VALUES ($1, $2, 'USD', now())`,
      [ids.supplier, `Yedek ${ids.supplier}`],
    );
    await admin.query(
      `INSERT INTO supplier_notes (id, supplier_id, content, updated_at) VALUES ($1, $2, $3, now())`,
      [randomUUID(), ids.supplier, noteContent],
    );
    // More rows than one fetch (1000) and one insert (500) batch.
    await admin.query(
      `INSERT INTO supplier_transactions (id, supplier_id, type, amount, currency, transaction_at)
       SELECT gen_random_uuid()::text, $1, 'PAYMENT', n + 0.10, 'USD', now()
       FROM generate_series(1, 2345) n`,
      [ids.supplier],
    );
    await admin.query(
      `INSERT INTO goods_products (id, name, normalized_name, updated_at) VALUES ($1, 'Yedek ürünü', $2, now())`,
      [ids.product, `YEDEK ${ids.product}`],
    );
    await admin.query(
      `INSERT INTO goods_entries
         (id, product_id, supersedes_id, date, supplier_name, purchase_price, sale_price,
          quantity, updated_at)
       VALUES ($1, $3, NULL, '2026-10-25', 'A', 1.10, 2.20, 1, now()),
              ($2, $3, $1, '2026-10-25', 'A', 1.15, 2.25, 1, now())`,
      [ids.firstEntry, ids.secondEntry, ids.product],
    );

    const { app } = await import("../../app.js");
    const { createSessionToken, SESSION_COOKIE_NAME } = await import("../auth/auth.service.js");
    cookie = `${SESSION_COOKIE_NAME}=${createSessionToken()}`;
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    url = `http://127.0.0.1:${address.port}/api/backup`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (!admin) return;
    try {
      await admin.query("DELETE FROM vehicles WHERE id = $1", [ids.vehicle]);
      await admin.query("DELETE FROM suppliers WHERE id = $1", [ids.supplier]);
      await admin.query("DELETE FROM goods_entries WHERE id = $1", [ids.secondEntry]);
      await admin.query("DELETE FROM goods_entries WHERE id = $1", [ids.firstEntry]);
      await admin.query("DELETE FROM goods_products WHERE id = $1", [ids.product]);
      for (const name of createdDatabases) await admin.query(`DROP DATABASE ${name}`);
    } finally {
      await admin.end();
    }
  });

  test("requires a session and an app request", async () => {
    const appHeader = { "X-App-Request": "cakir-panel" };
    assert.equal((await fetch(url, { method: "POST", headers: appHeader })).status, 401);
    assert.equal((await fetch(url, { method: "POST", headers: { Cookie: cookie } })).status, 403);
    assert.equal((await fetch(url, { headers: { ...appHeader, Cookie: cookie } })).status, 404);
  });

  test("a downloaded backup restores every table without loss", async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: { Cookie: cookie, "X-App-Request": "cakir-panel" },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/zip");
    assert.equal(response.headers.get("cache-control"), "no-store");
    const archive = Buffer.from(await response.arrayBuffer());
    const source = await readRows(archive);

    const { rows: databaseTables } = await admin.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    );
    assert.deepEqual(
      source.manifest.tables.map((table) => table.name).sort(),
      databaseTables.map((row) => row.tablename).sort(),
    );

    const targetUrl = await createEmptyDatabase();
    await restoreBackup(archive, targetUrl);
    const restored = await readRows((await createBackup(targetUrl)).archive);
    assert.deepEqual(restored.rows, source.rows);
    assert.deepEqual(restored.manifest.schema, source.manifest.schema);

    const target = new pg.Client({ connectionString: targetUrl });
    await target.connect();
    try {
      const { rows: notes } = await target.query(
        "SELECT content FROM supplier_notes WHERE supplier_id = $1",
        [ids.supplier],
      );
      assert.equal(notes[0].content, noteContent);
      const structure = `
        SELECT conrelid::regclass::text AS owner, conname AS name, pg_get_constraintdef(oid) AS definition
        FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 'n'
        UNION ALL
        SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
        UNION ALL
        SELECT tgrelid::regclass::text, tgname, tgenabled::text || pg_get_triggerdef(oid)
        FROM pg_trigger WHERE NOT tgisinternal
        UNION ALL
        SELECT table_name, column_name, concat_ws('|', data_type, udt_name, is_nullable, column_default,
               character_maximum_length, numeric_precision, numeric_scale, datetime_precision,
               is_generated, is_identity)
        FROM information_schema.columns WHERE table_schema = 'public'
        UNION ALL
        SELECT relname, relkind::text, '' FROM pg_class WHERE relnamespace = 'public'::regnamespace
        UNION ALL
        SELECT proname, '', pg_get_functiondef(oid) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        ORDER BY 1, 2, 3`;
      assert.deepEqual((await target.query(structure)).rows, (await admin.query(structure)).rows);
    } finally {
      await target.end();
    }

    await assert.rejects(restoreBackup(archive, targetUrl), /boş değil/);
    const untouched = await readRows((await createBackup(targetUrl)).archive);
    assert.deepEqual(untouched.rows, source.rows);
  });

  test("rejects a damaged backup before touching the target", async () => {
    const { archive } = await createBackup(testDatabaseUrl!);
    const { zip } = await readRows(archive);
    const content = await zip.file("data/supplier_transactions.ndjson")!.async("string");
    zip.file("data/supplier_transactions.ndjson", content.slice(content.indexOf("\n") + 1));
    const targetUrl = await createEmptyDatabase();
    await assert.rejects(
      restoreBackup(await zip.generateAsync({ type: "nodebuffer" }), targetUrl),
      /Yedek bozuk/,
    );
    assert.equal((await createBackup(targetUrl)).manifest.tables.length, 0);
  });
});
