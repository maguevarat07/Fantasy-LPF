import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z, ZodError } from 'zod';
import { openDatabase, type SqliteDatabase } from './db.js';
import { applicationDatabase, type ApplicationDatabase } from './applicationDatabase.js';
import type { PostgresDatabase } from './postgres/client.js';
import {
  FORMATIONS,
  TeamRuleError,
  loadTournamentPlayers,
  validateLineup,
  validateSquad,
} from './teamRules.js';
import { ownershipPriceQuote } from './marketEconomy.js';
import { moneyCents, nullableMoneyCents } from './money.js';
import { mountAdminRoutes } from './admin.js';
import { consumeRateLimit } from './rateLimit.js';

const SESSION_COOKIE = 'fantasy_lpf_session';
const SESSION_DAYS = 30;
const POSITION = z.enum(['GK', 'DEF', 'MID', 'FWD']);
const FORMATION = z.enum(Object.keys(FORMATIONS) as [string, ...string[]]);

const registerSchema = z.object({
  email: z.string().trim().email().max(254),
  username: z.string().trim().min(3).max(30).regex(/^[a-zA-Z0-9_.-]+$/),
  password: z.string().min(10).max(128),
  managerName: z.string().trim().min(2).max(80),
}).strict();

const loginSchema = z.object({
  email: z.string().trim().min(3).max(254),
  password: z.string().min(1).max(128),
}).strict();

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(10).max(128),
}).strict();

const profileSchema = z.object({
  email: z.string().trim().email().max(254).optional(),
  username: z.string().trim().min(3).max(30).regex(/^[a-zA-Z0-9_.-]+$/).optional(),
  teamName: z.string().trim().min(3).max(60).optional(),
  tournamentId: z.string().trim().min(1).max(100).optional(),
  managerName: z.string().trim().min(2).max(80).optional(),
  phone: z.string().trim().max(30).optional(),
  province: z.string().trim().min(2).max(80).optional(),
  favoriteClubId: z.string().trim().min(1).max(80).nullable().optional(),
  // Accommodates a base64 data: URI from an uploaded photo (client caps raw files at 5MB,
  // which becomes ~6.7MB once base64-encoded), not just a short external image URL.
  avatarUrl: z.union([z.string().trim().url().max(8_000_000), z.literal('')]).optional(),
  notificationsEnabled: z.boolean().optional(),
  emailAlertsEnabled: z.boolean().optional(),
}).strict()
  .refine(value => Object.keys(value).length > 0, 'No hay cambios para guardar.')
  .refine(value => !value.teamName || Boolean(value.tournamentId), 'El torneo es obligatorio para renombrar el equipo.');

const lineupFields = {
  formation: FORMATION,
  gameweekId: z.string().trim().min(1).max(80),
  starters: z.array(z.string().trim().min(1).max(100)).length(11),
  bench: z.array(z.string().trim().min(1).max(100)).length(4),
  captainId: z.string().trim().min(1).max(100),
  viceCaptainId: z.string().trim().min(1).max(100),
};

const onboardingSchema = z.object({
  tournamentId: z.string().trim().min(1).max(100),
  teamName: z.string().trim().min(3).max(60),
  province: z.string().trim().min(2).max(80).optional(),
  favoriteClubId: z.string().trim().min(1).max(80).nullable().optional(),
  ...lineupFields,
}).strict();

const lineupSchema = z.object({
  tournamentId: z.string().trim().min(1).max(100),
  ...lineupFields,
}).strict();

const createLeagueSchema = z.object({
  tournamentId: z.string().trim().min(1).max(100),
  name: z.string().trim().min(3).max(80),
}).strict();

const joinLeagueSchema = z.object({ code: z.string().trim().regex(/^#?[A-Za-z2-9]{6}$/) }).strict();

const transferSchema = z.object({
  tournamentId: z.string().trim().min(1).max(100),
  gameweekId: z.string().trim().min(1).max(80),
  items: z.array(z.object({
    playerOutId: z.string().trim().min(1).max(100),
    playerInId: z.string().trim().min(1).max(100),
    expectedBuyPriceCents: z.number().int().nonnegative().optional(),
    expectedSellPriceCents: z.number().int().nonnegative().optional(),
  }).strict()).min(1).max(15),
}).strict();

const onboardingDraftSchema = z.object({
  tournamentId: z.string().trim().min(1).max(100),
  step: z.number().int().min(1).max(6),
  teamName: z.string().trim().max(60).optional().default(''),
  province: z.string().trim().max(80).optional().default(''),
  favoriteClubId: z.string().trim().max(80).nullable().optional(),
  formation: FORMATION.optional().default('4-3-3'),
  selectedPlayerIds: z.array(z.string().trim().min(1).max(100)).max(15).optional().default([]),
  starters: z.array(z.string().trim().min(1).max(100)).max(11).optional().default([]),
  bench: z.array(z.string().trim().min(1).max(100)).max(4).optional().default([]),
  captainId: z.string().trim().max(100).optional().default(''),
  viceCaptainId: z.string().trim().max(100).optional().default(''),
}).strict();

const chipSchema = z.object({
  tournamentId: z.string().trim().min(1).max(100),
  gameweekId: z.string().trim().min(1).max(80),
  chipId: z.enum(['wildcard', 'triple_cap', 'bench_boost', 'emergency_fund']),
}).strict();

const migrationParameterSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const migrationQuerySchema = z.object({
  text: z.string().min(1).max(8_000_000),
  parameters: z.array(migrationParameterSchema).max(100_000).optional().default([]),
}).strict();
const migrationRequestSchema = z.union([
  migrationQuerySchema.extend({ mode: z.literal('query') }),
  migrationQuerySchema.extend({ mode: z.literal('execute') }),
  z.object({
    mode: z.literal('transaction'),
    statements: z.array(migrationQuerySchema).min(1).max(10),
  }).strict(),
]);

interface AuthenticatedRequest extends Request {
  auth?: { userId: string; sessionId: string };
}

interface ApiErrorBody {
  code: string;
  message: string;
  issues?: unknown;
}

class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public issues?: unknown) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface CreateAppOptions {
  db?: SqliteDatabase;
  postgresDb?: PostgresDatabase;
  adminPostgresDb?: PostgresDatabase;
  getAdminPostgresDb?: () => PostgresDatabase;
  dbPath?: string;
  secureCookies?: boolean;
  sessionDays?: number;
  demoUserId?: string;
}

function now(): string {
  return new Date().toISOString();
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function normalizeCode(code: string): string {
  return code.replace(/^#/, '').toUpperCase();
}

function jsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return JSON.parse(String(value)) as unknown[];
}

async function issueSession(db: ApplicationDatabase, userId: string, days: number): Promise<{ id: string; token: string; expiresAt: Date }> {
  const id = randomUUID();
  const token = randomBytes(32).toString('base64url');
  const createdAt = now();
  const expiresAt = new Date(Date.now() + days * 86_400_000);
  await db.prepare(`INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, userId, tokenHash(token), expiresAt.toISOString(), createdAt, createdAt);
  return { id, token, expiresAt };
}

function setSessionCookie(res: Response, token: string, expiresAt: Date, secure: boolean): void {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    expires: expiresAt,
  });
}

function clearSessionCookie(res: Response, secure: boolean): void {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure, sameSite: 'lax', path: '/' });
}

function authMiddleware(authDb: ApplicationDatabase, userDb: ApplicationDatabase, demoUserId?: string) {
  return async (req: AuthenticatedRequest, _res: Response, next: NextFunction): Promise<void> => {
    const rawToken = req.cookies?.[SESSION_COOKIE];
    if (typeof rawToken !== 'string' || rawToken.length < 20) return next(new ApiError(401, 'UNAUTHENTICATED', 'Debes iniciar sesión.'));
    const session = await authDb.prepare(`
      SELECT id, user_id FROM sessions
      WHERE token_hash = ? AND expires_at > ?
    `).get(tokenHash(rawToken), now()) as { id: string; user_id: string } | undefined;
    if (!session) return next(new ApiError(401, 'UNAUTHENTICATED', 'La sesión no existe o expiró.'));
    if (demoUserId && session.user_id === demoUserId && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      return next(new ApiError(403, 'DEMO_READ_ONLY', 'La cuenta demo es de solo lectura. Crea tu propia cuenta para jugar.'));
    }
    req.auth = { userId: session.user_id, sessionId: session.id };
    await authDb.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now(), session.id);
    userDb.withUser(session.user_id, () => next());
  };
}

function requireUser(req: AuthenticatedRequest): { userId: string; sessionId: string } {
  if (!req.auth) throw new ApiError(401, 'UNAUTHENTICATED', 'Debes iniciar sesión.');
  return req.auth;
}

async function getMe(db: ApplicationDatabase, userId: string, demoUserId?: string): Promise<unknown> {
  const row = await db.prepare(`
    SELECT u.id, u.email, u.username, u.created_at,
      p.manager_name, p.province, p.favorite_club_id, p.avatar_url, p.phone,
      p.notifications_enabled, p.email_alerts_enabled
    FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = ?
  `).get(userId) as Record<string, unknown> | undefined;
  if (!row) throw new ApiError(404, 'USER_NOT_FOUND', 'La cuenta no existe.');
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    createdAt: row.created_at,
    isDemo: Boolean(demoUserId && userId === demoUserId),
    profile: {
      managerName: row.manager_name,
      phone: row.phone,
      province: row.province,
      favoriteClubId: row.favorite_club_id,
      avatarUrl: row.avatar_url,
      notificationsEnabled: Boolean(row.notifications_enabled),
      emailAlertsEnabled: Boolean(row.email_alerts_enabled),
    },
  };
}

async function getOwnedTeam(db: ApplicationDatabase, userId: string, tournamentId: string) {
  return await db.prepare('SELECT * FROM fantasy_teams WHERE user_id = ? AND tournament_id = ?')
    .get(userId, tournamentId) as Record<string, unknown> | undefined;
}

async function getGameweek(db: ApplicationDatabase, tournamentId: string, requestedId?: string) {
  if (requestedId && requestedId !== 'current') {
    return await db.prepare('SELECT * FROM gameweeks WHERE id = ? AND tournament_id = ?').get(requestedId, tournamentId) as Record<string, unknown> | undefined;
  }
  // "Current" is the earliest gameweek not yet FINISHED — not the earliest with a future
  // deadline. A gameweek's transfer deadline falls before its matches are even played, so once
  // it passes we must keep showing that same gameweek (deadline closed, results pending)
  // instead of jumping ahead to the next one just because its own deadline is still open.
  return await db.prepare(`SELECT * FROM gameweeks WHERE tournament_id = ?
    ORDER BY CASE WHEN status <> 'FINISHED' THEN 0 ELSE 1 END,
      CASE WHEN status <> 'FINISHED' THEN week_number END ASC,
      week_number DESC LIMIT 1`)
    .get(tournamentId) as Record<string, unknown> | undefined;
}

async function requireGameweek(db: ApplicationDatabase, tournamentId: string, requestedId: string): Promise<Record<string, unknown>> {
  const gameweek = await getGameweek(db, tournamentId, requestedId);
  if (!gameweek) throw new ApiError(409, 'GAMEWEEK_NOT_CONFIGURED', 'Todavía no hay una jornada oficial configurada.');
  return gameweek;
}

async function assertGameweekOpen(db: ApplicationDatabase, tournamentId: string, requestedId: string): Promise<Record<string, unknown>> {
  const gameweek = await requireGameweek(db, tournamentId, requestedId);
  if (gameweek.status !== 'OPEN' || Date.parse(String(gameweek.deadline_at)) <= Date.now()) {
    throw new ApiError(409, 'DEADLINE_PASSED', 'La jornada ya cerró; no se permiten cambios de plantilla o alineación.');
  }
  return gameweek;
}

function serializeGameweek(row: Record<string, unknown> | undefined): unknown {
  if (!row) return null;
  return {
    id: row.id, tournamentId: row.tournament_id, weekNumber: row.week_number, name: row.name,
    startsAt: row.starts_at, deadlineAt: row.deadline_at, endsAt: row.ends_at, status: row.status,
  };
}

async function serializeTeam(db: ApplicationDatabase, team: Record<string, unknown>, gameweekId?: string): Promise<unknown> {
  const squad = await db.prepare(`
    SELECT p.id, p.name, p.display_name AS displayName, p.club_id AS clubId, p.position,
      p.image_url AS imageUrl, p.shirt_number AS shirtNumber, c.name AS clubName, c.code AS clubCode,
      CASE WHEN p.active AND tp.active THEN p.status ELSE 'INACTIVE' END AS status,
      sp.purchase_price_cents AS purchasePriceCents,
      sp.purchase_gameweek_id AS purchaseGameweekId,
      tp.price_cents AS currentPriceCents,
      COALESCE(tp.last_change_cents, 0) AS priceChangeCents
    FROM squad_players sp
    JOIN players p ON p.id = sp.player_id
    JOIN tournament_players tp ON tp.player_id = p.id AND tp.tournament_id = ?
    LEFT JOIN clubs c ON c.id = p.club_id
    WHERE sp.fantasy_team_id = ? ORDER BY p.position, p.name
  `).all(team.tournament_id, team.id) as Array<Record<string, unknown>>;
  const squadWithEconomy = squad.map(player => ({
    ...player,
    ...ownershipPriceQuote(
      moneyCents(player.purchasePriceCents, 'squad_players.purchase_price_cents'),
      moneyCents(player.currentPriceCents, 'tournament_players.price_cents'),
    ),
  }));
  const currentMarketValueCents = squadWithEconomy.reduce(
    (sum, player) => sum + player.currentPriceCents, 0,
  );
  const sellingSquadValueCents = squadWithEconomy.reduce(
    (sum, player) => sum + player.sellingPriceCents, 0,
  );

  // A sync can move the current gameweek backwards (for example, from the next OPEN
  // round to a LIVE round) after the manager has already saved a valid lineup. Keep
  // the persisted team usable in that case instead of presenting onboarding again.
  const requestedLineup = gameweekId
    ? await db.prepare('SELECT * FROM lineups WHERE fantasy_team_id = ? AND gameweek_id = ?').get(team.id, gameweekId)
    : undefined;
  const lineup = requestedLineup
    ?? await db.prepare('SELECT * FROM lineups WHERE fantasy_team_id = ? ORDER BY submitted_at DESC LIMIT 1').get(team.id);
  let selected: unknown[] = [];
  if (lineup) {
    const value = lineup as Record<string, unknown>;
    selected = await db.prepare(`SELECT player_id AS playerId, role, slot FROM lineup_players
      WHERE fantasy_team_id = ? AND gameweek_id = ? ORDER BY role DESC, slot`)
      .all(team.id, value.gameweek_id);
  }
  const transferHistory = await db.prepare(`SELECT t.id || ':' || ti.player_out_id AS id,
      t.gameweek_id AS gameweek, t.created_at AS createdAt, t.points_cost AS pointsCost,
      po.name AS playerOutName, po.position AS playerOutPosition, co.name AS playerOutClub,
      pi.name AS playerInName, pi.position AS playerInPosition, ci.name AS playerInClub,
      ti.sell_price_cents AS sellPriceCents, ti.buy_price_cents AS buyPriceCents,
      ti.purchase_price_cents AS purchasePriceCents,
      ti.profit_loss_cents AS profitLossCents,
      ti.purchase_gameweek_id AS purchaseGameweekId
    FROM transfers t JOIN transfer_items ti ON ti.transfer_id = t.id
    JOIN players po ON po.id = ti.player_out_id LEFT JOIN clubs co ON co.id = po.club_id
    JOIN players pi ON pi.id = ti.player_in_id LEFT JOIN clubs ci ON ci.id = pi.club_id
    WHERE t.fantasy_team_id = ? ORDER BY t.created_at DESC`).all(team.id) as Array<Record<string, unknown>>;
  return {
    id: team.id,
    tournamentId: team.tournament_id,
    name: team.name,
    formation: team.formation,
    bankCents: moneyCents(team.bank_cents, 'fantasy_teams.bank_cents'),
    totalPoints: team.total_points,
    gameweekPoints: team.gameweek_points,
    freeTransfers: team.free_transfers,
    transferPenaltyPoints: team.transfer_penalty_points,
    transferHistory: transferHistory.map(item => {
      const purchasePrice = nullableMoneyCents(item.purchasePriceCents, 'transfer_items.purchase_price_cents');
      const profitLoss = nullableMoneyCents(item.profitLossCents, 'transfer_items.profit_loss_cents', true);
      const sellPrice = moneyCents(item.sellPriceCents, 'transfer_items.sell_price_cents');
      const buyPrice = moneyCents(item.buyPriceCents, 'transfer_items.buy_price_cents');
      return {
      id: item.id, gameweek: item.gameweek,
      dateStr: new Date(String(item.createdAt)).toLocaleString('es-PA'),
      playerOutName: item.playerOutName, playerOutClub: item.playerOutClub ?? '',
      playerOutPos: item.playerOutPosition, playerOutPrice: sellPrice / 100_000_000,
      purchasePrice: purchasePrice == null ? undefined : purchasePrice / 100_000_000,
      sellingPrice: sellPrice / 100_000_000,
      profitLoss: profitLoss == null ? undefined : profitLoss / 100_000_000,
      purchaseGameweek: item.purchaseGameweekId ?? undefined,
      saleGameweek: item.gameweek,
      playerInName: item.playerInName, playerInClub: item.playerInClub ?? '',
      playerInPos: item.playerInPosition, playerInPrice: buyPrice / 100_000_000,
      balanceDiff: (sellPrice - buyPrice) / 100_000_000,
      pointsCost: -Number(item.pointsCost), isFreeTransfer: Number(item.pointsCost) === 0,
      };
    }),
    squad: squadWithEconomy,
    economy: {
      currentMarketValueCents,
      sellingSquadValueCents,
      bankCents: moneyCents(team.bank_cents, 'fantasy_teams.bank_cents'),
      totalAvailableValueCents: moneyCents(team.bank_cents, 'fantasy_teams.bank_cents') + sellingSquadValueCents,
    },
    lineup: lineup ? {
      gameweekId: (lineup as Record<string, unknown>).gameweek_id,
      formation: (lineup as Record<string, unknown>).formation,
      captainId: (lineup as Record<string, unknown>).captain_player_id,
      viceCaptainId: (lineup as Record<string, unknown>).vice_captain_player_id,
      players: selected,
    } : null,
  };
}

async function replaceLineup(db: ApplicationDatabase, teamId: string, input: z.infer<typeof lineupSchema>): Promise<void> {
  await db.prepare(`INSERT INTO lineups
    (fantasy_team_id, gameweek_id, formation, captain_player_id, vice_captain_player_id, submitted_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(fantasy_team_id, gameweek_id) DO UPDATE SET
      formation = excluded.formation, captain_player_id = excluded.captain_player_id,
      vice_captain_player_id = excluded.vice_captain_player_id, submitted_at = excluded.submitted_at`)
    .run(teamId, input.gameweekId, input.formation, input.captainId, input.viceCaptainId, now());
  await db.prepare('DELETE FROM lineup_players WHERE fantasy_team_id = ? AND gameweek_id = ?').run(teamId, input.gameweekId);
  const insert = db.prepare(`INSERT INTO lineup_players
    (fantasy_team_id, gameweek_id, player_id, role, slot) VALUES (?, ?, ?, ?, ?)`);
  for (const [slot, playerId] of input.starters.entries()) await insert.run(teamId, input.gameweekId, playerId, 'STARTER', slot);
  for (const [slot, playerId] of input.bench.entries()) await insert.run(teamId, input.gameweekId, playerId, 'BENCH', slot);
}

async function lineupAfterTransfers(
  db: ApplicationDatabase, teamId: string, tournamentId: string, gameweekId: string,
  items: z.infer<typeof transferSchema>['items'],
): Promise<z.infer<typeof lineupSchema>> {
  const saved = await db.prepare(`SELECT l.*, gw.week_number
    FROM lineups l JOIN gameweeks gw ON gw.id = l.gameweek_id
    WHERE l.fantasy_team_id = ? AND gw.tournament_id = ?
      AND gw.week_number <= (SELECT week_number FROM gameweeks WHERE id = ?)
    ORDER BY gw.week_number DESC LIMIT 1`).get(teamId, tournamentId, gameweekId);
  if (!saved) throw new TeamRuleError('Guarda una alineación antes de confirmar fichajes para esta jornada.');
  const slots = await db.prepare(`SELECT player_id, role FROM lineup_players
    WHERE fantasy_team_id = ? AND gameweek_id = ? ORDER BY slot`).all(teamId, saved.gameweek_id);
  const lineup = {
    tournamentId, gameweekId, formation: String(saved.formation),
    starters: slots.filter(slot => slot.role === 'STARTER').map(slot => String(slot.player_id)),
    bench: slots.filter(slot => slot.role === 'BENCH').map(slot => String(slot.player_id)),
    captainId: String(saved.captain_player_id), viceCaptainId: String(saved.vice_captain_player_id),
  };
  // Replay swaps made by older versions that did not save a lineup for the target week.
  const previousSwaps = saved.gameweek_id === gameweekId ? [] : await db.prepare(`SELECT ti.player_out_id, ti.player_in_id
    FROM transfers t JOIN transfer_items ti ON ti.transfer_id = t.id JOIN gameweeks gw ON gw.id = t.gameweek_id
    WHERE t.fantasy_team_id = ? AND t.status = 'CONFIRMED' AND gw.week_number > ?
      AND gw.week_number <= (SELECT week_number FROM gameweeks WHERE id = ?)
    ORDER BY gw.week_number, t.created_at, t.id`).all(teamId, saved.week_number, gameweekId);
  const swaps = [...previousSwaps.map(row => ({
    playerOutId: String(row.player_out_id), playerInId: String(row.player_in_id),
  })), ...items];
  for (const { playerOutId, playerInId } of swaps) {
    const replace = (id: string) => id === playerOutId ? playerInId : id;
    lineup.starters = lineup.starters.map(replace);
    lineup.bench = lineup.bench.map(replace);
    lineup.captainId = replace(lineup.captainId);
    lineup.viceCaptainId = replace(lineup.viceCaptainId);
  }
  return lineup;
}

async function uniqueLeagueCode(db: ApplicationDatabase, postgresRls: boolean): Promise<string> {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const bytes = randomBytes(6);
    const code = [...bytes].map(value => alphabet[value % alphabet.length]).join('');
    const exists = postgresRls
      ? (await db.prepare('SELECT app_league_code_exists(?) AS found').get(code))?.found
      : await db.prepare('SELECT 1 FROM leagues WHERE code = ?').get(code);
    if (!exists) return code;
  }
  throw new ApiError(503, 'CODE_GENERATION_FAILED', 'No fue posible generar el código de liga.');
}

export function createApp(options: CreateAppOptions = {}) {
  const rawDatabase = options.postgresDb ?? options.db ?? openDatabase({ filename: options.dbPath });
  const db = applicationDatabase(rawDatabase, { enforceRls: Boolean(options.postgresDb) });
  // Credential/session operations are deliberately isolated from the restricted
  // business connection; only a validated session enters the RLS user context.
  const authDb = applicationDatabase(rawDatabase);
  const postgresRls = Boolean(options.postgresDb);
  const secureCookies = options.secureCookies ?? process.env.NODE_ENV === 'production';
  const sessionDays = options.sessionDays ?? SESSION_DAYS;
  const demoUserId = options.demoUserId ?? process.env.DEMO_ACCOUNT_USER_ID?.trim();
  if (demoUserId && !z.string().uuid().safeParse(demoUserId).success) {
    throw new Error('DEMO_ACCOUNT_USER_ID debe ser un UUID válido.');
  }
  const app = express();
  app.disable('x-powered-by');
  // 8mb accommodates a base64-encoded profile photo upload (client caps raw files at 5MB).
  app.use(express.json({ limit: '8mb' }));
  app.use(cookieParser());
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    if (secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    const origin = req.get('origin');
    const fetchSite = req.get('sec-fetch-site');
    if (!['GET','HEAD','OPTIONS'].includes(req.method) &&
      ((fetchSite && !['same-origin','none'].includes(fetchSite)) ||
       (origin && (() => { try { return new URL(origin).host !== req.get('host'); } catch { return true; } })()))) {
      return res.status(403).json({ error: { code: 'CSRF_DENIED', message: 'Origen de solicitud inválido.' } });
    }
    next();
  });
  app.locals.db = rawDatabase;

  const migrationDatabase = options.postgresDb;
  if (migrationDatabase && process.env.NODE_ENV !== 'production'
    && process.env.ENABLE_MIGRATION_ENDPOINT === 'true' && process.env.MIGRATION_SECRET) {
    app.post('/api/admin/migrate', async (req, res, next) => {
      try {
        const expected = process.env.MIGRATION_SECRET ?? '';
        const provided = req.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
        const expectedBytes = Buffer.from(expected);
        const providedBytes = Buffer.from(provided);
        const authorized = expectedBytes.length > 0
          && expectedBytes.length === providedBytes.length
          && timingSafeEqual(expectedBytes, providedBytes);
        if (!authorized) throw new ApiError(401, 'UNAUTHORIZED', 'Credencial de migración inválida.');

        const request = migrationRequestSchema.parse(req.body);
        if (request.mode === 'query') {
          const rows = await migrationDatabase.query(request.text, request.parameters);
          return res.json({ rows });
        }
        if (request.mode === 'execute') {
          const count = await migrationDatabase.execute(request.text, request.parameters);
          return res.json({ count });
        }
        const results = await migrationDatabase.transaction(async tx => {
          const counts: number[] = [];
          for (const statement of request.statements) {
            counts.push(await tx.execute(statement.text, statement.parameters));
          }
          return counts;
        });
        return res.json({ counts: results });
      } catch (error) {
        return next(error);
      }
    });
  }
  const authRateLimit = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const identifier = String(req.body?.email ?? req.body?.username ?? '').toLowerCase().slice(0, 254);
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const perIp = await consumeRateLimit(authDb, 'auth_rate_limits', `auth-ip:${ip}`, 300, 15);
      const perAccount = await consumeRateLimit(authDb, 'auth_rate_limits', `auth-account:${identifier}:${ip}`, 10, 15);
      const distributed = await consumeRateLimit(authDb, 'auth_rate_limits', `auth-identifier:${identifier}`, 30, 15);
      if (!perIp || !perAccount || !distributed) return res.status(429).json({ error: {
        code: 'RATE_LIMITED', message: 'Demasiados intentos. Intenta nuevamente en unos minutos.' } });
      next();
    } catch (error) { next(error); }
  };

  app.get('/api/health', async (_req, res, next) => {
    try {
      await db.prepare('SELECT 1 AS healthy').get();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, database: options.postgresDb ? 'postgresql' : 'sqlite' });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/catalog', async (req, res, next) => {
    try {
      const requestedId = req.query.tournamentId
        ? z.string().trim().min(1).max(100).parse(req.query.tournamentId)
        : undefined;
      const tournament = requestedId
        ? await db.prepare('SELECT * FROM tournaments WHERE id = ?').get(requestedId)
        : await db.prepare(`SELECT * FROM tournaments
            ORDER BY CASE status WHEN 'ACTIVE' THEN 0 WHEN 'UPCOMING' THEN 1 ELSE 2 END, starts_at DESC LIMIT 1`).get();
      if (!tournament) {
        return res.json({
          success: true,
          tournament: null,
          clubs: [],
          players: [],
          currentGameweek: null,
          completeness: { status: 'EMPTY', clubCount: 0, playerCount: 0, message: 'Todavía no hay datos canónicos ingeridos.' },
          pipeline: null,
        });
      }
      const record = tournament as Record<string, unknown>;
      const clubs = await db.prepare(`SELECT DISTINCT c.id, c.name, c.code, c.active
        FROM clubs c JOIN players p ON p.club_id = c.id
        JOIN tournament_players tp ON tp.player_id = p.id
        WHERE tp.tournament_id = ? AND tp.active = TRUE AND p.active = TRUE ORDER BY c.name`).all(record.id);
      const players = await db.prepare(`SELECT p.id, p.name, p.display_name AS displayName,
          p.club_id AS clubId, p.position, p.shirt_number AS shirtNumber, p.image_url AS imageUrl,
          tp.price_cents AS priceCents, tp.previous_price_cents AS previousPriceCents,
          tp.last_change_cents AS priceChangeCents, tp.price_updated_at AS priceUpdatedAt,
          tp.pricing_version AS pricingVersion, p.status, tp.active,
          COALESCE(stat.goals, 0) AS goals,
          COALESCE(stat.assists, 0) AS assists,
          COALESCE(stat.yellow_cards, 0) AS yellowCards,
          COALESCE(stat.red_cards, 0) AS redCards,
          COALESCE(stat.own_goals, 0) AS ownGoals,
          COALESCE(stat.matches_played, 0) AS matchesPlayed,
          COALESCE(points.total_points, 0) AS totalPoints,
          ROUND(CAST(COALESCE(latestPrice.recent_form, points.recent_form, 0) AS NUMERIC), 2) AS recentForm,
          COALESCE(points.clean_sheets, 0) AS cleanSheets,
          COALESCE(last_week.last_gw_points, 0) AS lastGwPoints
        FROM tournament_players tp JOIN players p ON p.id = tp.player_id
        LEFT JOIN (
          SELECT player_id, SUM(goals) AS goals,
            SUM(CASE WHEN assist_status IN ('CONFIRMED', 'CORRECTED') THEN assists ELSE 0 END) AS assists,
            SUM(yellow_cards) AS yellow_cards, SUM(red_cards) AS red_cards,
            SUM(own_goals) AS own_goals, COUNT(DISTINCT s.match_id) AS matches_played
          FROM player_match_stats s JOIN matches m ON m.id = s.match_id
          JOIN gameweeks gw ON gw.id = m.gameweek_id
          WHERE gw.tournament_id = ? GROUP BY s.player_id
        ) stat ON stat.player_id = p.id
        LEFT JOIN (
          SELECT player_id, SUM(total_points) AS total_points, AVG(total_points) AS recent_form,
            SUM(CASE WHEN clean_sheet_points > 0 THEN 1 ELSE 0 END) AS clean_sheets
          FROM player_fantasy_points pfp JOIN matches m ON m.id = pfp.match_id AND m.gameweek_id = pfp.gameweek_id
          JOIN gameweeks gw ON gw.id = pfp.gameweek_id
          WHERE gw.tournament_id = ? GROUP BY pfp.player_id
        ) points ON points.player_id = p.id
        LEFT JOIN player_price_history latestPrice
          ON latestPrice.tournament_id = tp.tournament_id
          AND latestPrice.player_id = tp.player_id
          AND latestPrice.gameweek_id = tp.last_calculated_gameweek_id
          AND latestPrice.formula_version = tp.pricing_version
        LEFT JOIN (
          SELECT pfp.player_id, SUM(pfp.total_points) AS last_gw_points FROM player_fantasy_points pfp
          JOIN matches m ON m.id = pfp.match_id AND m.gameweek_id = pfp.gameweek_id
          WHERE pfp.gameweek_id = (
            SELECT id FROM gameweeks WHERE tournament_id = ? AND status = 'FINISHED'
            ORDER BY week_number DESC LIMIT 1
          ) GROUP BY pfp.player_id
        ) last_week ON last_week.player_id = p.id
        WHERE tp.tournament_id = ? AND tp.active = TRUE AND p.active = TRUE ORDER BY p.name`)
        .all(record.id, record.id, record.id, record.id);
      const historyRows = await db.prepare(`SELECT pph.player_id AS playerId,
          pph.gameweek_id AS gameweekId, gw.name AS gameweekName,
          pph.current_price_cents AS priceCents, pph.change_cents AS changeCents,
          pph.effective_at AS effectiveAt
        FROM player_price_history pph
        LEFT JOIN gameweeks gw ON gw.id = pph.gameweek_id
        WHERE pph.tournament_id = ?
        ORDER BY pph.effective_at, pph.pricing_run_id`).all(record.id) as Array<Record<string, unknown>>;
      const historyByPlayer = new Map<string, Array<Record<string, unknown>>>();
      for (const history of historyRows) {
        const playerId = String(history.playerId);
        const existing = historyByPlayer.get(playerId) ?? [];
        existing.push({
          gameweekId: history.gameweekId, gameweekName: history.gameweekName,
          priceCents: history.priceCents, changeCents: history.changeCents,
          effectiveAt: history.effectiveAt,
        });
        historyByPlayer.set(playerId, existing);
      }
      const playersWithHistory = (players as Array<Record<string, unknown>>).map(player => ({
        ...player,
        priceHistory: historyByPlayer.get(String(player.id)) ?? [],
      }));
      const clubCount = clubs.length;
      const playerCount = players.length;
      const complete = clubCount >= 12 && playerCount >= 180;
      const sourcesStatus: Record<string, string> = {
        LPF: 'NOT_VERIFIED', TRANSFERMARKT: 'NOT_VERIFIED', SOCCERWAY: 'NOT_VERIFIED',
        '365SCORES': 'NOT_VERIFIED', FOTMOB: 'NOT_VERIFIED',
      };
      const sourceRuns = await db.prepare(postgresRls
        ? 'SELECT * FROM app_catalog_source_runs()'
        : `SELECT sr.source, sr.status, sr.finished_at AS finishedAt
          FROM sync_runs sr JOIN (
            SELECT source, MAX(finished_at) AS finished_at FROM sync_runs WHERE source <> 'ALL' GROUP BY source
          ) latest ON latest.source = sr.source AND latest.finished_at = sr.finished_at`).all() as
        Array<{ source: string; status: string; finishedAt: string }>;
      sourceRuns.forEach(run => { sourcesStatus[run.source] = run.status; });
      const lastSyncTimestamp = sourceRuns.map(run => run.finishedAt).sort().at(-1) ?? '';
      const currentGameweek = await getGameweek(db, String(record.id));
      const pipeline = postgresRls
        ? (await db.prepare('SELECT app_pipeline_status() AS status').get())?.status ?? null
        : null;
      res.json({
        success: true,
        tournament: {
          id: record.id,
          name: record.name,
          status: record.status,
          budgetCents: record.budget_cents,
          startsAt: record.starts_at,
          endsAt: record.ends_at,
        },
        clubs,
        players: playersWithHistory,
        currentGameweek: serializeGameweek(currentGameweek),
        pipeline,
        completeness: {
          status: complete ? 'CATALOG_COMPLETE' : 'CATALOG_INCOMPLETE',
          clubCount,
          playerCount,
          message: complete
            ? 'El mercado activo contiene 12 clubes y al menos 180 jugadores; revisa por separado el estado de cada fuente.'
            : 'El catálogo aún no alcanza 12 clubes y 180 jugadores; no se declara cobertura total.',
          sourcesStatus,
          lastSyncTimestamp,
        },
      });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/register', authRateLimit, async (req, res, next) => {
    try {
      const input = registerSchema.parse(req.body);
      const passwordHash = bcrypt.hashSync(input.password, 12);
      const userId = randomUUID();
      const timestamp = now();
      const session = await authDb.transaction(async () => {
        await authDb.prepare(`INSERT INTO users (id, email, username, password_hash, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .run(userId, input.email.toLowerCase(), input.username, passwordHash, timestamp, timestamp);
        await authDb.prepare(`INSERT INTO profiles (user_id, manager_name, updated_at) VALUES (?, ?, ?)`)
          .run(userId, input.managerName, timestamp);
        return issueSession(authDb, userId, sessionDays);
      })();
      setSessionCookie(res, session.token, session.expiresAt, secureCookies);
      res.status(201).json({ success: true, user: await getMe(authDb, userId, demoUserId) });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/login', authRateLimit, async (req, res, next) => {
    try {
      const input = loginSchema.parse(req.body);
      const identifier = input.email.replace(/^@/, '');
      const user = await authDb.prepare(`SELECT id, password_hash FROM users
        WHERE email = ? COLLATE NOCASE OR username = ? COLLATE NOCASE`)
        .get(identifier, identifier) as { id: string; password_hash: string } | undefined;
      if (!user || !bcrypt.compareSync(input.password, user.password_hash)) {
        throw new ApiError(401, 'INVALID_CREDENTIALS', 'Correo, usuario o contraseña incorrectos.');
      }
      const session = await issueSession(authDb, user.id, sessionDays);
      setSessionCookie(res, session.token, session.expiresAt, secureCookies);
      res.json({ success: true, user: await getMe(authDb, user.id, demoUserId) });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/demo', authRateLimit, async (_req, res, next) => {
    try {
      if (!demoUserId) throw new ApiError(404, 'DEMO_DISABLED', 'La cuenta demo no está disponible.');
      const demo = await authDb.prepare(`SELECT u.id FROM users u
        WHERE u.id = ? AND NOT EXISTS (
          SELECT 1 FROM admin_user_roles ar WHERE ar.user_id = u.id AND ar.role IN ('ADMIN', 'SUPER_ADMIN')
        )`).get(demoUserId);
      if (!demo) throw new ApiError(503, 'DEMO_UNAVAILABLE', 'La cuenta demo no está disponible.');
      const ready = await authDb.prepare(`SELECT ft.id FROM fantasy_teams ft
        WHERE ft.user_id = ?
          AND (SELECT count(*) FROM squad_players sp WHERE sp.fantasy_team_id = ft.id) = 15
          AND EXISTS (SELECT 1 FROM lineups l WHERE l.fantasy_team_id = ft.id)
          AND EXISTS (SELECT 1 FROM league_memberships lm WHERE lm.fantasy_team_id = ft.id)
        LIMIT 1`).get(demoUserId);
      if (!ready) throw new ApiError(503, 'DEMO_INCOMPLETE', 'La plantilla demo todavía no está lista.');
      const session = await issueSession(authDb, demoUserId, 1 / 24);
      setSessionCookie(res, session.token, session.expiresAt, secureCookies);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, user: await getMe(authDb, demoUserId, demoUserId) });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/logout', async (req, res, next) => {
    try {
      const rawToken = req.cookies?.[SESSION_COOKIE];
      if (typeof rawToken === 'string') await authDb.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(rawToken));
      clearSessionCookie(res, secureCookies);
      res.status(204).send();
    } catch (error) { next(error); }
  });

  const authenticated = authMiddleware(authDb, db, demoUserId);
  // Never route administrative reads through the privileged normal API login.
  // PostgreSQL tests without an isolated admin login leave these routes closed.
  if (!postgresRls || options.adminPostgresDb || options.getAdminPostgresDb) {
    let adminReadDb: ApplicationDatabase | undefined;
    mountAdminRoutes(app, {
      authDb,
      getReadDb: () => {
        if (adminReadDb) return adminReadDb;
        const database = postgresRls ? options.adminPostgresDb ?? options.getAdminPostgresDb?.() : rawDatabase;
        if (!database) throw new ApiError(503, 'ADMIN_UNAVAILABLE', 'El panel administrativo no está disponible.');
        adminReadDb = applicationDatabase(database, { enforceRls: postgresRls, role: 'fantasy_lpf_admin_reader' });
        return adminReadDb;
      },
      authenticated,
      secureCookies,
    });
  }

  app.get('/api/me', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try { res.json({ success: true, user: await getMe(db, requireUser(req).userId, demoUserId) }); } catch (error) { next(error); }
  });

  app.post('/api/auth/change-password', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const input = changePasswordSchema.parse(req.body);
      const { userId } = requireUser(req);
      const row = await authDb.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId) as { password_hash: string } | undefined;
      if (!row || !bcrypt.compareSync(input.currentPassword, row.password_hash)) {
        throw new ApiError(401, 'INVALID_CURRENT_PASSWORD', 'La contraseña actual no es correcta.');
      }
      const passwordHash = bcrypt.hashSync(input.newPassword, 12);
      await authDb.transaction(async () => {
        await authDb.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(passwordHash, now(), userId);
        await authDb.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      })();
      clearSessionCookie(res, secureCookies);
      res.json({ success: true });
    } catch (error) { next(error); }
  });

  app.get('/api/auth/session', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try { res.json({ success: true, user: await getMe(db, requireUser(req).userId, demoUserId) }); } catch (error) { next(error); }
  });

  app.get('/api/onboarding/draft', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const tournamentId = z.string().trim().min(1).max(100).parse(req.query.tournamentId);
      const row = await db.prepare('SELECT * FROM onboarding_drafts WHERE user_id = ? AND tournament_id = ?')
        .get(requireUser(req).userId, tournamentId) as Record<string, unknown> | undefined;
      res.json({ success: true, draft: row ? {
        tournamentId, step: row.step, teamName: row.team_name ?? '', province: row.province ?? '',
        favoriteClubId: row.favorite_club_id ?? '', formation: row.formation ?? '4-3-3',
        selectedPlayerIds: jsonArray(row.selected_player_ids_json),
        starters: jsonArray(row.starters_json), bench: jsonArray(row.bench_json),
        captainId: row.captain_player_id ?? '', viceCaptainId: row.vice_captain_player_id ?? '',
        updatedAt: row.updated_at,
      } : null });
    } catch (error) { next(error); }
  });

  app.put('/api/onboarding/draft', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const input = onboardingDraftSchema.parse(req.body);
      const userId = requireUser(req).userId;
      await db.prepare(`INSERT INTO onboarding_drafts
        (user_id, tournament_id, step, team_name, province, favorite_club_id, formation,
          selected_player_ids_json, starters_json, bench_json, captain_player_id, vice_captain_player_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, tournament_id) DO UPDATE SET step = excluded.step, team_name = excluded.team_name,
          province = excluded.province, favorite_club_id = excluded.favorite_club_id, formation = excluded.formation,
          selected_player_ids_json = excluded.selected_player_ids_json, starters_json = excluded.starters_json,
          bench_json = excluded.bench_json, captain_player_id = excluded.captain_player_id,
          vice_captain_player_id = excluded.vice_captain_player_id, updated_at = excluded.updated_at`)
        .run(userId, input.tournamentId, input.step, input.teamName, input.province,
          input.favoriteClubId || null, input.formation, JSON.stringify(input.selectedPlayerIds),
          JSON.stringify(input.starters), JSON.stringify(input.bench), input.captainId || null,
          input.viceCaptainId || null, now());
      res.json({ success: true });
    } catch (error) { next(error); }
  });

  app.get('/api/game-state', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const tournamentId = z.string().trim().min(1).max(100).parse(req.query.tournamentId);
      const userId = requireUser(req).userId;
      const gameweek = await getGameweek(db, tournamentId, req.query.gameweekId ? String(req.query.gameweekId) : undefined);
      const team = await getOwnedTeam(db, userId, tournamentId);
      const chips = team ? await db.prepare(`SELECT chip_id AS chipId, unlocked_at AS unlockedAt,
        active_gameweek_id AS activeGameweekId, used_gameweek_id AS usedGameweekId
        FROM team_chips WHERE fantasy_team_id = ? ORDER BY chip_id`).all(team.id) : [];
      const rewards = team ? await db.prepare(`SELECT mastery_xp AS masteryXp, tactical_coins AS tacticalCoins
        FROM team_reward_state WHERE fantasy_team_id = ?`).get(team.id) : null;
      res.json({ success: true, gameweek: serializeGameweek(gameweek), chips, rewards: rewards ?? { masteryXp: 0, tacticalCoins: 0 } });
    } catch (error) { next(error); }
  });

  app.post('/api/chips/activate', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const input = chipSchema.parse(req.body);
      const team = await getOwnedTeam(db, requireUser(req).userId, input.tournamentId);
      if (!team) throw new ApiError(404, 'TEAM_NOT_FOUND', 'No tienes equipo en este torneo.');
      const gameweek = await db.transaction(async () => {
        await db.prepare('SELECT id FROM fantasy_teams WHERE id = ? /* FOR_UPDATE */').get(team.id);
        const gameweek = await assertGameweekOpen(db, input.tournamentId, input.gameweekId);
        const existing = await db.prepare('SELECT * FROM team_chips WHERE fantasy_team_id = ? AND chip_id = ?')
          .get(team.id, input.chipId);
        if (!existing?.unlocked_at) throw new ApiError(409, 'CHIP_LOCKED', 'Este comodín todavía no está desbloqueado.');
        if (existing.used_gameweek_id) throw new ApiError(409, 'CHIP_ALREADY_USED', 'Este comodín ya fue utilizado en el torneo.');
        await db.prepare('UPDATE team_chips SET active_gameweek_id = NULL, activated_at = NULL WHERE fantasy_team_id = ?').run(team.id);
        await db.prepare(`UPDATE team_chips SET active_gameweek_id = ?, activated_at = ?
          WHERE fantasy_team_id = ? AND chip_id = ?`).run(gameweek.id, now(), team.id, input.chipId);
        return gameweek;
      })();
      res.json({ success: true, activeChip: input.chipId, gameweekId: gameweek.id });
    } catch (error) { next(error); }
  });

  app.post('/api/chips/deactivate', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const input = chipSchema.parse(req.body);
      const team = await getOwnedTeam(db, requireUser(req).userId, input.tournamentId);
      if (!team) throw new ApiError(404, 'TEAM_NOT_FOUND', 'No tienes equipo en este torneo.');
      await db.transaction(async () => {
        await db.prepare('SELECT id FROM fantasy_teams WHERE id = ? /* FOR_UPDATE */').get(team.id);
        const gameweek = await assertGameweekOpen(db, input.tournamentId, input.gameweekId);
        await db.prepare(`UPDATE team_chips SET active_gameweek_id = NULL, activated_at = NULL
          WHERE fantasy_team_id = ? AND chip_id = ? AND active_gameweek_id = ? AND used_gameweek_id IS NULL`)
          .run(team.id, input.chipId, gameweek.id);
      })();
      res.json({ success: true });
    } catch (error) { next(error); }
  });

  app.patch('/api/profile', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const input = profileSchema.parse(req.body);
      const userId = requireUser(req).userId;
      const current = await db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(userId) as Record<string, unknown>;
      await db.transaction(async () => {
        if (input.email || input.username) await db.prepare(`UPDATE users SET email = COALESCE(?, email),
          username = COALESCE(?, username), updated_at = ? WHERE id = ?`).run(input.email?.toLowerCase() ?? null, input.username ?? null, now(), userId);
        await db.prepare(`UPDATE profiles SET manager_name = ?, phone = ?, province = ?, favorite_club_id = ?, avatar_url = ?,
          notifications_enabled = ?, email_alerts_enabled = ?, updated_at = ? WHERE user_id = ?`)
          .run(input.managerName ?? current.manager_name, input.phone ?? current.phone,
            input.province ?? current.province, input.favoriteClubId === undefined ? current.favorite_club_id : input.favoriteClubId,
            input.avatarUrl ?? current.avatar_url,
            input.notificationsEnabled === undefined ? current.notifications_enabled : input.notificationsEnabled,
            input.emailAlertsEnabled === undefined ? current.email_alerts_enabled : input.emailAlertsEnabled, now(), userId);
        if (input.teamName && input.tournamentId) await db.prepare(`UPDATE fantasy_teams SET name = ?, updated_at = ?
          WHERE user_id = ? AND tournament_id = ?`).run(input.teamName, now(), userId, input.tournamentId);
      })();
      res.json({ success: true, user: await getMe(db, userId, demoUserId) });
    } catch (error) { next(error); }
  });

  app.get('/api/team', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const tournamentId = z.string().min(1).max(100).parse(req.query.tournamentId);
      const gameweekId = req.query.gameweekId ? z.string().min(1).max(80).parse(req.query.gameweekId) : undefined;
      const team = await getOwnedTeam(db, requireUser(req).userId, tournamentId);
      const currentGameweek = gameweekId === 'current' ? await getGameweek(db, tournamentId, gameweekId) : undefined;
      const resolvedId = gameweekId === 'current' ? String(currentGameweek?.id ?? gameweekId) : gameweekId;
      res.json({ success: true, team: team ? await serializeTeam(db, team, resolvedId) : null });
    } catch (error) { next(error); }
  });

  app.post('/api/onboarding', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const input = onboardingSchema.parse(req.body);
      const userId = requireUser(req).userId;
      // A first-time squad is allowed to be created/confirmed even after the current
      // gameweek's deadline has passed — the deadline only gates edits to an existing team.
      const gameweek = await requireGameweek(db, input.tournamentId, input.gameweekId);
      const effectiveInput = { ...input, gameweekId: String(gameweek.id) };
      const allIds = [...input.starters, ...input.bench];
      const players = await loadTournamentPlayers(db, input.tournamentId, allIds);
      const squadCost = validateSquad(players);
      validateLineup(players, input.formation, input.starters, input.bench, input.captainId, input.viceCaptainId);
      const tournament = await db.prepare('SELECT budget_cents, status FROM tournaments WHERE id = ?').get(input.tournamentId) as
        { budget_cents: number; status: string } | undefined;
      if (!tournament) throw new ApiError(404, 'TOURNAMENT_NOT_FOUND', 'El torneo no existe.');
      if (tournament.status === 'FINISHED') throw new ApiError(409, 'TOURNAMENT_FINISHED', 'El torneo ya terminó.');
      if (squadCost > tournament.budget_cents) throw new TeamRuleError('La plantilla supera el presupuesto del torneo.');
      const teamId = randomUUID();
      const timestamp = now();
      await db.transaction(async () => {
        await db.prepare(`INSERT INTO fantasy_teams
          (id, user_id, tournament_id, name, formation, bank_cents, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(teamId, userId, input.tournamentId, input.teamName, input.formation,
            tournament.budget_cents - squadCost, timestamp, timestamp);
        const insertPlayer = db.prepare(`INSERT INTO squad_players
          (fantasy_team_id, player_id, purchase_price_cents, acquired_at, purchase_gameweek_id)
          VALUES (?, ?, ?, ?, ?)`);
        for (const player of players) await insertPlayer.run(
          teamId, player.id, player.price_cents, timestamp, effectiveInput.gameweekId,
        );
        await replaceLineup(db, teamId, effectiveInput);
        if (input.province !== undefined || input.favoriteClubId !== undefined) {
          await db.prepare(`UPDATE profiles
            SET province = CASE WHEN ? THEN ? ELSE province END,
              favorite_club_id = CASE WHEN ? THEN ? ELSE favorite_club_id END,
              updated_at = ? WHERE user_id = ?`)
            .run(
              input.province !== undefined, input.province ?? null,
              input.favoriteClubId !== undefined, input.favoriteClubId ?? null,
              timestamp, userId,
            );
        }
        await db.prepare(`INSERT INTO team_reward_state (fantasy_team_id, mastery_xp, tactical_coins, updated_at)
          VALUES (?, 0, 0, ?)` ).run(teamId, timestamp);
        await db.prepare(`INSERT INTO team_chips (fantasy_team_id, chip_id, unlocked_at)
          VALUES (?, 'wildcard', ?)` ).run(teamId, timestamp);
        await db.prepare('DELETE FROM onboarding_drafts WHERE user_id = ? AND tournament_id = ?').run(userId, input.tournamentId);
      })();
      const team = (await getOwnedTeam(db, userId, input.tournamentId))!;
      res.status(201).json({ success: true, team: await serializeTeam(db, team, effectiveInput.gameweekId) });
    } catch (error) { next(error); }
  });

  app.put('/api/team/lineup', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const input = lineupSchema.parse(req.body);
      const userId = requireUser(req).userId;
      const team = await getOwnedTeam(db, userId, input.tournamentId);
      if (!team) throw new ApiError(404, 'TEAM_NOT_FOUND', 'No tienes equipo en este torneo.');
      const effectiveInput = await db.transaction(async () => {
        await db.prepare('SELECT id FROM fantasy_teams WHERE id = ? /* FOR_UPDATE */').get(team.id);
        const gameweek = await assertGameweekOpen(db, input.tournamentId, input.gameweekId);
        const effectiveInput = { ...input, gameweekId: String(gameweek.id) };
        const squadRows = await db.prepare('SELECT player_id FROM squad_players WHERE fantasy_team_id = ?').all(team.id);
        const players = await loadTournamentPlayers(db, input.tournamentId, squadRows.map(row => String(row.player_id)));
        validateLineup(players, input.formation, input.starters, input.bench, input.captainId, input.viceCaptainId);
        await replaceLineup(db, String(team.id), effectiveInput);
        await db.prepare('UPDATE fantasy_teams SET formation = ?, updated_at = ? WHERE id = ?')
          .run(input.formation, now(), team.id);
        return effectiveInput;
      })();
      const updatedTeam = (await getOwnedTeam(db, userId, input.tournamentId))!;
      res.json({ success: true, team: await serializeTeam(db, updatedTeam, effectiveInput.gameweekId) });
    } catch (error) { next(error); }
  });

  app.get('/api/leagues', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const tournamentId = z.string().min(1).max(100).parse(req.query.tournamentId);
      const leagues = postgresRls
        ? await db.prepare('SELECT * FROM app_leagues_for_user(?)').all(tournamentId)
        : await db.prepare(`SELECT l.id, l.name, l.code, l.tournament_id AS tournamentId,
          l.owner_user_id AS ownerUserId, owner_profile.manager_name AS ownerManagerName,
          l.created_at AS createdAt, COUNT(*) AS memberCount
          FROM leagues l JOIN league_memberships lm ON lm.league_id = l.id
          JOIN fantasy_teams ft ON ft.id = lm.fantasy_team_id
          JOIN profiles owner_profile ON owner_profile.user_id = l.owner_user_id
          WHERE ft.user_id = ? AND l.tournament_id = ?
          GROUP BY l.id, owner_profile.manager_name ORDER BY l.created_at DESC`)
          .all(requireUser(req).userId, tournamentId);
      res.json({ success: true, leagues });
    } catch (error) { next(error); }
  });

  app.post('/api/leagues', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const input = createLeagueSchema.parse(req.body);
      const userId = requireUser(req).userId;
      const team = await getOwnedTeam(db, userId, input.tournamentId);
      if (!team) throw new ApiError(409, 'TEAM_REQUIRED', 'Debes crear tu equipo antes de crear una liga.');
      const league = { id: randomUUID(), code: await uniqueLeagueCode(db, postgresRls), createdAt: now() };
      await db.transaction(async () => {
        await db.prepare(`INSERT INTO leagues (id, tournament_id, owner_user_id, name, code, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .run(league.id, input.tournamentId, userId, input.name, league.code, league.createdAt);
        await db.prepare(`INSERT INTO league_memberships (league_id, fantasy_team_id, joined_at) VALUES (?, ?, ?)`)
          .run(league.id, team.id, league.createdAt);
      })();
      res.status(201).json({ success: true, league: { ...league, name: input.name, tournamentId: input.tournamentId } });
    } catch (error) { next(error); }
  });

  app.post('/api/leagues/join', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const { code } = joinLeagueSchema.parse(req.body);
      const userId = requireUser(req).userId;
      const league = await db.prepare(postgresRls
        ? 'SELECT * FROM app_league_by_code(?)'
        : 'SELECT * FROM leagues WHERE code = ? COLLATE NOCASE').get(normalizeCode(code)) as
        Record<string, unknown> | undefined;
      if (!league) throw new ApiError(404, 'LEAGUE_NOT_FOUND', 'No existe una liga con ese código.');
      const team = await getOwnedTeam(db, userId, String(league.tournament_id));
      if (!team) throw new ApiError(409, 'TEAM_REQUIRED', 'Debes crear tu equipo de este torneo antes de unirte.');
      if (postgresRls) {
        const joined = await db.prepare('SELECT app_join_league(?, ?) AS joined').get(normalizeCode(code), team.id);
        if (!joined?.joined) throw new ApiError(403, 'FORBIDDEN', 'No puedes unirte a esta liga.');
      } else {
        await db.prepare('INSERT INTO league_memberships (league_id, fantasy_team_id, joined_at) VALUES (?, ?, ?)')
          .run(league.id, team.id, now());
      }
      res.status(201).json({ success: true, league: { id: league.id, name: league.name, code: league.code, tournamentId: league.tournament_id } });
    } catch (error) { next(error); }
  });

  app.delete('/api/leagues/:leagueId/membership', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const leagueId = z.string().uuid().parse(req.params.leagueId);
      const userId = requireUser(req).userId;
      const league = await db.prepare('SELECT * FROM leagues WHERE id = ?').get(leagueId) as Record<string, unknown> | undefined;
      if (!league) throw new ApiError(404, 'LEAGUE_NOT_FOUND', 'La liga no existe.');
      const team = await getOwnedTeam(db, userId, String(league.tournament_id));
      const member = team && await db.prepare('SELECT 1 FROM league_memberships WHERE league_id = ? AND fantasy_team_id = ?').get(leagueId, team.id);
      if (!member) throw new ApiError(404, 'MEMBERSHIP_NOT_FOUND', 'No perteneces a esta liga.');
      if (postgresRls) {
        const left = await db.prepare('SELECT app_leave_league(?, ?) AS left').get(leagueId, team!.id);
        if (!left?.left) throw new ApiError(403, 'FORBIDDEN', 'No puedes salir de esta liga.');
      } else {
        await db.transaction(async () => {
          await db.prepare('DELETE FROM league_memberships WHERE league_id = ? AND fantasy_team_id = ?').run(leagueId, team!.id);
          const successor = await db.prepare(`SELECT ft.user_id FROM league_memberships lm
            JOIN fantasy_teams ft ON ft.id = lm.fantasy_team_id WHERE lm.league_id = ? ORDER BY lm.joined_at LIMIT 1`)
            .get(leagueId) as { user_id: string } | undefined;
          if (!successor) await db.prepare('DELETE FROM leagues WHERE id = ?').run(leagueId);
          else if (league.owner_user_id === userId) await db.prepare('UPDATE leagues SET owner_user_id = ? WHERE id = ?').run(successor.user_id, leagueId);
        })();
      }
      res.status(204).send();
    } catch (error) { next(error); }
  });

  app.get('/api/leagues/:leagueId/leaderboard', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const leagueId = z.string().uuid().parse(req.params.leagueId);
      const userId = requireUser(req).userId;
      const league = await db.prepare('SELECT * FROM leagues WHERE id = ?').get(leagueId) as Record<string, unknown> | undefined;
      if (!league) throw new ApiError(404, 'LEAGUE_NOT_FOUND', 'La liga no existe.');
      const allowed = await db.prepare(`SELECT 1 FROM league_memberships lm JOIN fantasy_teams ft ON ft.id = lm.fantasy_team_id
        WHERE lm.league_id = ? AND ft.user_id = ?`).get(leagueId, userId);
      if (!allowed) throw new ApiError(403, 'FORBIDDEN', 'No perteneces a esta liga.');
      const currentGameweek = await getGameweek(db, String(league.tournament_id));
      const leaderboard = postgresRls
        ? (await db.prepare('SELECT * FROM app_league_leaderboard(?, ?)')
          .all(leagueId, currentGameweek ? String(currentGameweek.id) : null))
          .map((entry, index) => ({ ...entry, rank: index + 1,
            starters: jsonArray(entry.starters), bench: jsonArray(entry.bench) }))
        : await (async () => {
          const rows = await db.prepare(`SELECT ft.id AS fantasyTeamId, ft.name AS teamName,
            p.manager_name AS managerName, ft.total_points AS totalPoints,
            ft.gameweek_points AS gameweekPoints, ft.bank_cents AS bankCents,
            lm.joined_at AS joinedAt,
            CASE WHEN ft.user_id = ? THEN TRUE ELSE FALSE END AS isCurrentUser
            FROM league_memberships lm JOIN fantasy_teams ft ON ft.id = lm.fantasy_team_id
            JOIN profiles p ON p.user_id = ft.user_id WHERE lm.league_id = ?
            ORDER BY ft.total_points DESC, ft.gameweek_points DESC, lm.joined_at ASC`)
            .all(userId, leagueId);
          return Promise.all(rows.map(async (entry, index) => {
            const team = await db.prepare('SELECT * FROM fantasy_teams WHERE id = ?').get(entry.fantasyTeamId) as Record<string, unknown>;
            const snapshot = await serializeTeam(db, team, currentGameweek ? String(currentGameweek.id) : undefined) as {
              formation: string;
              lineup: null | { formation: string; captainId: string; viceCaptainId: string;
                players: Array<{ playerId: string; role: string }> };
            };
            return { rank: index + 1, ...entry,
              formation: snapshot.lineup?.formation ?? snapshot.formation,
              starters: snapshot.lineup?.players.filter(player => player.role === 'STARTER').map(player => player.playerId) ?? [],
              bench: snapshot.lineup?.players.filter(player => player.role === 'BENCH').map(player => player.playerId) ?? [],
              captainId: snapshot.lineup?.captainId ?? '', viceCaptainId: snapshot.lineup?.viceCaptainId ?? '' };
          }));
        })();
      res.json({ success: true, leaderboard });
    } catch (error) { next(error); }
  });

  app.post('/api/transfers', authenticated, async (req: AuthenticatedRequest, res, next) => {
    try {
      const input = transferSchema.parse(req.body);
      const userId = requireUser(req).userId;
      const resolvedGameweek = await assertGameweekOpen(db, input.tournamentId, input.gameweekId);
      const actualGameweekId = String(resolvedGameweek.id);
      const team = await getOwnedTeam(db, userId, input.tournamentId);
      if (!team) throw new ApiError(404, 'TEAM_NOT_FOUND', 'No tienes equipo en este torneo.');
      const outIds = input.items.map(item => item.playerOutId);
      const inIds = input.items.map(item => item.playerInId);
      if (new Set(outIds).size !== outIds.length || new Set(inIds).size !== inIds.length || outIds.some(id => inIds.includes(id))) {
        throw new TeamRuleError('Los cambios no pueden repetir ni cruzar jugadores.');
      }
      const transferId = randomUUID();
      const execution = await db.transaction(async () => {
        const locked = await db.prepare('SELECT bank_cents, free_transfers FROM fantasy_teams WHERE id = ? /* FOR_UPDATE */').get(team.id);
        if (!locked) throw new ApiError(404, 'TEAM_NOT_FOUND', 'No tienes equipo en este torneo.');
        const gameweek = await assertGameweekOpen(db, input.tournamentId, input.gameweekId);
        if (gameweek.id !== actualGameweekId) {
          throw new ApiError(409, 'DEADLINE_PASSED', 'La jornada cambió. Actualiza el mercado antes de fichar.');
        }
        const freeBefore = Number(locked.free_transfers);
        const usedFree = Math.min(freeBefore, input.items.length);
        const wildcard = await db.prepare(`SELECT 1 FROM team_chips
          WHERE fantasy_team_id = ? AND chip_id = 'wildcard' AND active_gameweek_id = ?`)
          .get(team.id, actualGameweekId);
        const pointsCost = wildcard ? 0 : (input.items.length - usedFree) * 4;
        // Prices and ownership are loaded again under the write transaction. These
        // values, rather than an earlier catalog response, authorize the operation.
        const freshCurrentRows = await db.prepare(`SELECT sp.player_id, sp.purchase_price_cents,
            sp.purchase_gameweek_id, p.position, tp.price_cents AS current_price_cents
          FROM squad_players sp
          JOIN players p ON p.id = sp.player_id
          JOIN tournament_players tp ON tp.player_id = sp.player_id AND tp.tournament_id = ?
          WHERE sp.fantasy_team_id = ?`)
          .all(input.tournamentId, team.id) as Array<Record<string, unknown>>;
        const freshCurrent = freshCurrentRows.map(player => ({
          player_id: String(player.player_id),
          purchase_price_cents: moneyCents(player.purchase_price_cents, 'squad_players.purchase_price_cents'),
          purchase_gameweek_id: player.purchase_gameweek_id == null ? null : String(player.purchase_gameweek_id),
          current_price_cents: moneyCents(player.current_price_cents, 'tournament_players.price_cents'),
          position: player.position as z.infer<typeof POSITION>,
        }));
        const freshCurrentById = new Map(freshCurrent.map(player => [player.player_id, player]));
        if (outIds.some(id => !freshCurrentById.has(id)) || inIds.some(id => freshCurrentById.has(id))) {
          throw new TeamRuleError('La plantilla cambió antes de confirmar la transferencia.');
        }
        const freshIncoming = await loadTournamentPlayers(db, input.tournamentId, inIds);
        if (freshIncoming.length !== inIds.length || freshIncoming.some(player => !player.active)) {
          throw new TeamRuleError('Uno o más jugadores entrantes ya no están activos en el torneo.');
        }
        const freshIncomingById = new Map(freshIncoming.map(player => [player.id, player]));
        const quotes = new Map(input.items.map(item => {
          const outgoing = freshCurrentById.get(item.playerOutId)!;
          const incomingPlayer = freshIncomingById.get(item.playerInId)!;
          if (outgoing.position !== incomingPlayer.position) {
            throw new TeamRuleError('Cada transferencia debe conservar la posición del jugador saliente.');
          }
          const quote = ownershipPriceQuote(outgoing.purchase_price_cents, outgoing.current_price_cents);
          if ((item.expectedBuyPriceCents !== undefined && item.expectedBuyPriceCents !== incomingPlayer.price_cents) ||
              (item.expectedSellPriceCents !== undefined && item.expectedSellPriceCents !== quote.sellingPriceCents)) {
            throw new ApiError(409, 'PRICE_CHANGED', 'El precio cambió antes de confirmar. Actualiza el mercado e inténtalo de nuevo.');
          }
          return [item.playerOutId, { outgoing, incomingPlayer, quote }] as const;
        }));
        const retainedIds = freshCurrent.map(row => row.player_id).filter(id => !outIds.includes(id));
        const finalPlayers = await loadTournamentPlayers(db, input.tournamentId, retainedIds.concat(inIds));
        validateSquad(finalPlayers, new Set(retainedIds));
        const lineup = await lineupAfterTransfers(db, String(team.id), input.tournamentId, actualGameweekId, input.items);
        validateLineup(finalPlayers, lineup.formation, lineup.starters, lineup.bench, lineup.captainId, lineup.viceCaptainId);

        const bankBefore = moneyCents(locked.bank_cents, 'fantasy_teams.bank_cents');
        const sellTotal = [...quotes.values()].reduce((sum, value) => sum + value.quote.sellingPriceCents, 0);
        const buyTotal = [...quotes.values()].reduce((sum, value) => sum + value.incomingPlayer.price_cents, 0);
        const bankAfter = moneyCents(bankBefore + sellTotal - buyTotal, 'transfer bank_after_cents', true);
        if (bankAfter < 0) throw new TeamRuleError('No tienes presupuesto suficiente con los precios actuales.');

        const timestamp = now();
        await db.prepare(`INSERT INTO transfers
          (id, fantasy_team_id, gameweek_id, bank_before_cents, bank_after_cents, points_cost, created_at,
           status, operation_origin, confirmed_at, wildcard_used)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', 'USER', ?, ?)`)
          .run(transferId, team.id, actualGameweekId, bankBefore, bankAfter, pointsCost, timestamp,
            timestamp, Boolean(wildcard));
        const deletePlayer = db.prepare('DELETE FROM squad_players WHERE fantasy_team_id = ? AND player_id = ?');
        const insertPlayer = db.prepare(`INSERT INTO squad_players
          (fantasy_team_id, player_id, purchase_price_cents, acquired_at, purchase_gameweek_id)
          VALUES (?, ?, ?, ?, ?)`);
        const insertItem = db.prepare(`INSERT INTO transfer_items
          (transfer_id, player_out_id, player_in_id, sell_price_cents, buy_price_cents,
           purchase_price_cents, profit_loss_cents, purchase_gameweek_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const item of input.items) {
          const { outgoing, incomingPlayer: added, quote } = quotes.get(item.playerOutId)!;
          await deletePlayer.run(team.id, item.playerOutId);
          await insertPlayer.run(team.id, item.playerInId, added.price_cents, timestamp, actualGameweekId);
          await insertItem.run(transferId, item.playerOutId, item.playerInId,
            quote.sellingPriceCents, added.price_cents, outgoing.purchase_price_cents,
            quote.profitLossCents, outgoing.purchase_gameweek_id);
        }
        await replaceLineup(db, String(team.id), lineup);
        await db.prepare(`UPDATE fantasy_teams SET bank_cents = ?, free_transfers = ?,
          transfer_penalty_points = transfer_penalty_points + ?, updated_at = ? WHERE id = ?`)
          .run(bankAfter, wildcard ? freeBefore : freeBefore - usedFree, pointsCost, timestamp, team.id);
        await assertGameweekOpen(db, input.tournamentId, actualGameweekId);
        return { bankBefore, bankAfter, pointsCost };
      })();
      res.status(201).json({
        success: true,
        transfer: { id: transferId, gameweekId: actualGameweekId,
          bankBeforeCents: execution.bankBefore, bankAfterCents: execution.bankAfter, pointsCost: execution.pointsCost },
        team: await serializeTeam(db, (await getOwnedTeam(db, userId, input.tournamentId))!, actualGameweekId),
      });
    } catch (error) { next(error); }
  });

  app.get('/api/matches', authenticated, async (req, res, next) => {
    try {
      const gameweekId = req.query.gameweekId ? z.string().trim().min(1).max(80).parse(req.query.gameweekId) : undefined;
      const tournamentId = req.query.tournamentId ? z.string().trim().min(1).max(100).parse(req.query.tournamentId) : undefined;
      const resolved = tournamentId ? await getGameweek(db, tournamentId, gameweekId) : undefined;
      const rows = resolved ? await db.prepare(`SELECT m.id, m.gameweek_id AS gameweekId,
        m.home_club_id AS homeClubId, m.away_club_id AS awayClubId,
        m.home_club_name AS homeClubName, m.away_club_name AS awayClubName,
        m.starts_at AS startsAt, m.home_score AS homeScore, m.away_score AS awayScore,
        m.round, m.score_status AS scoreStatus
        FROM matches m WHERE m.gameweek_id = ? ORDER BY m.starts_at, m.id`).all(resolved.id) : [];
      res.json({ success: true, gameweek: serializeGameweek(resolved), matches: rows });
    } catch (error) { next(error); }
  });

  app.get('/api/players/:playerId/stats', authenticated, async (req, res, next) => {
    try {
      const playerId = z.string().trim().min(1).max(100).parse(req.params.playerId);
      const exists = await db.prepare('SELECT 1 FROM players WHERE id = ?').get(playerId);
      if (!exists) throw new ApiError(404, 'PLAYER_NOT_FOUND', 'El jugador no existe.');
      const stats = await db.prepare(`SELECT s.match_id AS matchId, m.gameweek_id AS gameweekId,
        m.starts_at AS startsAt, m.home_club_name AS homeClubName, m.away_club_name AS awayClubName,
        s.starter, s.substitute_in AS substituteIn, s.minutes, s.goals, s.assists,
        s.assist_status AS assistStatus, s.yellow_cards AS yellowCards, s.red_cards AS redCards,
        s.own_goals AS ownGoals, s.saves, s.source, s.source_url AS sourceUrl,
        fp.total_points AS fantasyPoints, fp.calculation_version AS calculationVersion
        FROM player_match_stats s JOIN matches m ON m.id = s.match_id
        LEFT JOIN player_fantasy_points fp ON fp.player_id = s.player_id AND fp.match_id = s.match_id
        WHERE s.player_id = ? ORDER BY m.starts_at DESC`).all(playerId);
      res.json({ success: true, playerId, stats });
    } catch (error) { next(error); }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'La ruta solicitada no existe.' } });
  });

  const webRoot = resolve(process.cwd(), 'dist');
  if (!process.env.VERCEL && existsSync(webRoot)) {
    app.use(express.static(webRoot));
    app.use((req, res, next) => {
      if (req.method === 'GET' && req.accepts('html')) return res.sendFile(resolve(webRoot, 'index.html'));
      return next();
    });
  }

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    let status = 500;
    let body: ApiErrorBody = { code: 'INTERNAL_ERROR', message: 'Ocurrió un error inesperado.' };
    if (error instanceof ZodError) {
      status = 400;
      body = { code: 'VALIDATION_ERROR', message: 'Los datos enviados no son válidos.', issues: error.issues };
    } else if (error instanceof TeamRuleError) {
      status = 422;
      body = { code: 'TEAM_RULE_VIOLATION', message: error.message };
    } else if (error instanceof ApiError) {
      status = error.status;
      body = { code: error.code, message: error.message, issues: error.issues };
    } else if (error instanceof Error && (
      /UNIQUE constraint failed/.test(error.message) || (error as Error & { code?: string }).code === '23505'
    )) {
      status = 409;
      body = { code: 'CONFLICT', message: 'Ya existe un registro con esos datos.' };
    } else if (error instanceof Error && (
      /FOREIGN KEY constraint failed/.test(error.message) || (error as Error & { code?: string }).code === '23503'
    )) {
      status = 422;
      body = { code: 'INVALID_REFERENCE', message: 'Uno de los registros relacionados no existe.' };
    } else if (process.env.NODE_ENV !== 'production' && error instanceof Error) {
      body.issues = error.message;
    }
    if (status >= 500) console.error('[api:error]', error);
    res.status(status).json({ error: body });
  });

  return app;
}

export { SESSION_COOKIE };

