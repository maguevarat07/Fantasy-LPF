import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { generate } from 'otplib';
import postgres, { type Sql } from 'postgres';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createPostgresDatabase, type PostgresDatabase } from './client.js';
import { isolatedPostgresTestUrl } from './testIsolation.js';

const testUrl = isolatedPostgresTestUrl();
const schema = `qa_admin_${randomUUID().replaceAll('-', '')}`;
let owner: Sql;
let db: PostgresDatabase;

describe.skipIf(!testUrl)('PostgreSQL administrative role boundary', () => {
  beforeAll(async () => {
    owner = postgres(testUrl!, { max: 1, prepare: false });
    await owner.unsafe(`create schema "${schema}"`);
    db = createPostgresDatabase({ url: testUrl!, maxConnections: 1 });
    await db.execute(`set search_path to "${schema}", public`);
    const current = await db.one<{ name: string }>('select current_schema() as name');
    if (current.name !== schema) throw new Error('QA schema isolation failed.');
    await db.execute(await readFile('supabase/migrations/202609150001_initial_schema.sql', 'utf8'));
    await db.execute('create table app_schema_migrations(version text primary key, checksum text not null, applied_at timestamptz not null default now())');
    for (const file of ['202609190001_rls_isolation.sql',
      '202609190002_durable_pipeline.sql','202610060001_admin_read_only.sql',
      '202612110001_auth_rate_limits.sql']) {
      const sql = await readFile(`supabase/migrations/${file}`, 'utf8');
      await db.execute(sql.replaceAll('public.', `"${schema}".`));
    }
    await db.execute(`grant usage on schema "${schema}" to fantasy_lpf_app, fantasy_lpf_admin_reader`);
  }, 120_000);
  afterAll(async () => {
    await db?.close();
    if (owner) { await owner.unsafe(`drop schema if exists "${schema}" cascade`); await owner.end({timeout:5}); }
  }, 30_000);

  it('denies direct, inherited and SET-capable membership for normal roles', async () => {
    for (const role of ['fantasy_lpf_app','anon','authenticated']) {
      const membership = await db.one<{ member: boolean; can_set: boolean }>(
        `select pg_has_role($1::text,$2::text,'MEMBER') as member,
                pg_has_role($1::text,$2::text,'SET') as can_set`, [role,'fantasy_lpf_admin_reader']);
      expect(membership).toEqual({ member: false, can_set: false });
    }
  });

  it('filtra sesiones ausentes y antiguas con timestamptz y el lector administrativo', async ({ skip }) => {
    const ownerRole = await db.one<{ superuser: boolean }>('select rolsuper as superuser from pg_roles where rolname=session_user');
    skip(!ownerRole.superuser, 'La prueba necesita un PostgreSQL temporal con superusuario para simular otro login');
    vi.stubEnv('ADMIN_MFA_ENCRYPTION_KEY', Buffer.alloc(32, 9).toString('base64'));
    const reader = createPostgresDatabase({ url: testUrl!, maxConnections: 1 });
    try {
      await reader.execute(`set search_path to "${schema}", public`);
      await reader.execute('set session authorization fantasy_lpf_admin_api');
      const app = createApp({ postgresDb: db, adminPostgresDb: reader, secureCookies: false });
      const admin = request.agent(app);
      const password = 'correct horse battery staple';
      const origin = { Host: 'qa.test', Origin: 'http://qa.test' };
      const register = (agent: Pick<ReturnType<typeof request>, 'post'>, name: string) =>
        agent.post('/api/auth/register').send({
          email: `${name}@example.test`, username: name, managerName: name, password,
        }).expect(201);
      const administrator = await register(admin, 'qa_admin');
      await db.query(`select "${schema}".set_fantasy_admin_role($1,'ADMIN','isolated QA')`, [administrator.body.user.id]);
      await admin.get('/api/admin/users?filter=inactive').expect(403);
      const setup = await admin.post('/api/admin/mfa/setup').set(origin).send({ password }).expect(200);
      const code = await generate({ secret: setup.body.secret });
      await admin.post('/api/admin/mfa/confirm').set(origin).send({ code }).expect(200);
      const missing = await register(request(app), 'qa_no_session');
      const old = await register(request(app), 'qa_old_session');
      await register(request(app), 'qa_recent_session');
      await db.execute('delete from sessions where user_id=$1', [missing.body.user.id]);
      await db.execute("update sessions set last_seen_at='2000-01-01T00:00:00Z' where user_id=$1", [old.body.user.id]);
      const inactive = await admin.get('/api/admin/users?filter=inactive').expect(200);
      expect(inactive.body.users.map((user: { username: string }) => user.username).sort())
        .toEqual(['qa_no_session', 'qa_old_session']);
    } finally {
      vi.unstubAllEnvs();
      await reader.close();
    }
  }, 120_000);
});
