import { createHash } from 'node:crypto';
import type { ApplicationDatabase } from './applicationDatabase.js';

export async function consumeRateLimit(
  db: ApplicationDatabase, table: 'auth_rate_limits' | 'admin_rate_limits',
  bucket: string, limit: number, minutes: number,
): Promise<boolean> {
  const now = Date.now();
  const key = createHash('sha256').update(bucket).digest('hex');
  const timestamp = new Date(now).toISOString();
  const reset = new Date(now + minutes * 60_000).toISOString();
  const row = await db.prepare(`INSERT INTO ${table}(bucket,attempts,reset_at) VALUES(?,1,?)
    ON CONFLICT(bucket) DO UPDATE SET
      attempts = CASE WHEN ${table}.reset_at <= ? THEN 1 ELSE ${table}.attempts + 1 END,
      reset_at = CASE WHEN ${table}.reset_at <= ? THEN excluded.reset_at ELSE ${table}.reset_at END
    RETURNING attempts`).get(key, reset, timestamp, timestamp);
  return Number(row?.attempts ?? Infinity) <= limit;
}
