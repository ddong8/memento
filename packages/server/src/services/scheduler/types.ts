// Shared scheduler types and active-user query helper.
import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { Settings } from "../../config";
import type { Db } from "../../db/client";
import { users } from "../../db/pulled/schema";

export interface SchedulerDeps {
  db: Db;
  settings: Settings;
  redis: () => Redis | null;
}

export interface JobSpec {
  name: string;
  cron: string;
  leaseSeconds: number;
  perReplica?: boolean;
  /** Heavy batch maintenance job serialized by the in-process semaphore to cap DB pool & memory spikes. */
  heavy?: boolean;
  run: (deps: SchedulerDeps) => Promise<unknown>;
}

export async function activeUsers(db: Db) {
  return db.select().from(users).where(eq(users.status, "active"));
}
