import { Router } from "express";

import { downloadBackup } from "./backup.controller.js";

export const backupRouter = Router();

// POST, not GET: requireAppRequest only protects non-GET requests against cross-site calls.
backupRouter.post("/", downloadBackup);
