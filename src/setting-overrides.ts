// The limits the owner changed on the Settings page (2026-12-02): kept in Postgres, so they work where .env cannot be
// written and the environment is set from outside (Coolify), and win over both. src/config.ts decides which keys may be
// changed, their ranges, and that the whole configuration stays valid (changedOverrides); this module only keeps them.

import type { Db } from "./db.ts";

/**
 * The page's changes, by setting name. A database migrated before 2026-12-02 has no table yet: then there are none.
 * Any other failure to read them throws: a limit the owner lowered must never be silently missed.
 */
export async function loadOverrides(db: Db): Promise<Record<string, string>> {
  const exists = await db.query("SELECT to_regclass('setting_overrides') IS NOT NULL AS present");
  if (!exists.rows[0]?.present) return {};
  const { rows } = await db.query("SELECT key, value FROM setting_overrides ORDER BY key");
  return Object.fromEntries(rows.map((r: { key: string; value: string }) => [r.key, r.value]));
}

/**
 * Makes the stored changes exactly `next`, in one statement (so all at once or not at all), recording who changed each
 * one and when; an unchanged value keeps who set it. `next` comes from changedOverrides, which has checked it.
 */
export async function saveOverrides(db: Db, next: Readonly<Record<string, string>>, who: string): Promise<void> {
  await db.query(
    `WITH wanted AS (SELECT key, value FROM jsonb_each_text($1::jsonb)),
          gone AS (DELETE FROM setting_overrides s WHERE NOT EXISTS (SELECT 1 FROM wanted w WHERE w.key = s.key))
     INSERT INTO setting_overrides (key, value, set_by)
     SELECT key, value, $2 FROM wanted
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, set_by = EXCLUDED.set_by, set_at = now()
       WHERE setting_overrides.value IS DISTINCT FROM EXCLUDED.value`,
    [JSON.stringify(next), who],
  );
}
