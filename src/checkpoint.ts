// A long run's saved steps (asked for by Abdulrahman, 2026-11-22: "if the changes are already saved, why start from
// zero?"). An implement run saves its work after each step (the change written, checked and reviewed; each round once
// tested), so a run that was cut off (a restart, a crash, a sleeping computer) can carry on from its last step instead
// of writing and reviewing the change again. Kept in the database (table checkpoints), by key: a job and its spec.

import { type Db, readCheckpoint, writeCheckpoint } from "./db.ts";

/** Where one run's steps are kept: read back to carry on, written after each step. */
export interface CheckpointStore {
  load(): Promise<unknown>;
  save(data: unknown): Promise<void>;
}

const MAP = "$map";
const SET = "$set";

/** As plain JSON: a Map (a change's files) and a Set survive, marked so they come back as they were. */
export function toStored(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_key, v: unknown) => (v instanceof Map ? { [MAP]: [...v] } : v instanceof Set ? { [SET]: [...v] } : v)));
}

/** Back from plain JSON, with its Maps and Sets. */
export function fromStored<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value), (_key, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const keys = Object.keys(v);
      const only = keys.length === 1 ? keys[0] : undefined;
      if (only === MAP && Array.isArray((v as Record<string, unknown>)[MAP])) return new Map((v as Record<string, [unknown, unknown][]>)[MAP]);
      if (only === SET && Array.isArray((v as Record<string, unknown>)[SET])) return new Set((v as Record<string, unknown[]>)[SET]);
    }
    return v;
  }) as T;
}

/** The key of a job's run of one spec ("" for a single change). */
export const checkpointKey = (jobId: string, spec = ""): string => `${jobId}/${spec}`;

/**
 * One run's steps, saved under `key`. `from`: the key of the run that was cut off, to carry on from; its steps are read,
 * and the new run saves under its own key, so carrying on twice works too.
 */
export function checkpointStore(db: Db, key: string, from?: string | readonly string[]): CheckpointStore {
  // Several: the first that holds steps (a fix run carried on reads its own, else the run it fixes, 2026-11-23).
  const keys = from === undefined ? [key] : typeof from === "string" ? [from] : from;
  return {
    load: async () => {
      for (const k of keys) {
        const raw = await readCheckpoint(db, k);
        if (raw !== undefined && raw !== null) return fromStored(raw);
      }
      return undefined;
    },
    save: (data) => writeCheckpoint(db, key, toStored(data)),
  };
}
