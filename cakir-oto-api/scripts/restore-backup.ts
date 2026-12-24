import { readFile } from "node:fs/promises";

import { restoreBackup } from "../src/modules/backup/backup.restore.js";

// .env is deliberately not loaded: the target must be named explicitly, never the live DATABASE_URL.
const file = process.argv[2];
const target = process.env.RESTORE_DATABASE_URL;

if (!file || !target) {
  console.error(
    [
      "Panelden indirilen yedeği BOŞ bir PostgreSQL veritabanına yükler.",
      "",
      "Kullanım (PowerShell, cakir-oto-api klasöründe):",
      '  $env:RESTORE_DATABASE_URL = "postgresql://..."',
      "  npm run db:restore -- C:\\yedekler\\cakir-oto-yedek.zip",
    ].join("\n"),
  );
  process.exit(1);
}

try {
  const { host, pathname } = new URL(target);
  console.log(`Hedef: ${host}${pathname}`);
  const manifest = await restoreBackup(await readFile(file), target);
  console.table(manifest.tables.map(({ name, rows }) => ({ tablo: name, satır: rows })));
  console.log(`Yedek geri yüklendi (alındığı tarih: ${manifest.createdAt}).`);
} catch (error) {
  console.error(`Geri yükleme başarısız: ${(error as Error).message}`);
  process.exitCode = 1;
}
