import type { NextFunction, Request, Response } from "express";

import { createBackup } from "./backup.service.js";

export const downloadBackup = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL tanımlı değil.");

    const { archive, manifest } = await createBackup(connectionString);
    const rowCount = manifest.tables.reduce((total, table) => total + table.rows, 0);
    console.log(`Yedek alındı: ${manifest.tables.length} tablo, ${rowCount} satır`);

    res.setHeader("Cache-Control", "no-store");
    res.type("application/zip").send(archive);
  } catch (error) {
    next(error);
  }
};
