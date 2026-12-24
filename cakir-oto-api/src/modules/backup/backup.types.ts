export const BACKUP_FORMAT = "cakir-oto-backup";
export const BACKUP_VERSION = 1;

export type BackupTable = {
  name: string;
  columns: string[];
  rows: number;
  file: string;
  sha256: string;
};

export type BackupSchema = {
  /** Types, functions and bare tables, in order. */
  beforeData: string[];
  /** Keys, indexes, foreign keys and triggers, in order. */
  afterData: string[];
};

export type BackupManifest = {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  createdAt: string;
  /**
   * The table structure travels with the data, because replaying prisma/migrations
   * on an empty database is not guaranteed to work or to match the source.
   */
  schema: BackupSchema;
  tables: BackupTable[];
};
