import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { openDatabase, seedGameweek, seedTournament } from '../server/db.js';
import { recalculateGameweek } from '../server/scoring.js';

const filename = process.argv[2];
if (!filename || existsSync(resolve(filename))) {
  throw new Error('El examen de release requiere una ruta nueva para una base sintética.');
}

const db = openDatabase({ filename: resolve(filename) });
const at = '2026-01-01T00:00:00.000Z';
const tournamentId = 'qa-release';
const fixtureUrl = 'https://example.invalid/fantasy-lpf-ci';

try {
  db.transaction(() => {
    seedTournament(db, { id: tournamentId, name: 'Torneo sintético de CI' });
    const insertClub = db.prepare('INSERT INTO clubs(id,name,code,active) VALUES(?,?,?,1)');
    const insertPlayer = db.prepare(`INSERT INTO players(id,club_id,name,position,price_cents,status,active,updated_at)
      VALUES(?,?,?,?,500000000,'ACTIVE',1,?)`);
    const registerPlayer = db.prepare(`INSERT INTO tournament_players(tournament_id,player_id,price_cents,active)
      VALUES(?,?,500000000,1)`);
    const clubs = Array.from({ length: 12 }, (_, index) => ({
      id: `qa-club-${index + 1}`, name: `Club de prueba ${index + 1}`,
    }));
    for (const [index, club] of clubs.entries()) {
      insertClub.run(club.id, club.name, `QA${index + 1}`);
      for (const position of ['GK', 'DEF', 'MID', 'FWD']) {
        for (let player = 1; player <= 4; player += 1) {
          const id = `${club.id}-${position}-${player}`;
          insertPlayer.run(id, club.id, `Jugador ${id}`, position, at);
          registerPlayer.run(tournamentId, id);
        }
      }
    }

    const insertMatch = db.prepare(`INSERT INTO matches(id,home_club_id,away_club_id,home_club_name,
      away_club_name,home_score,away_score,created_at,updated_at,gameweek_id,score_status)
      VALUES(?,?,?,?,?,1,0,?,?,?,'CONFIRMED')`);
    const setExternalId = db.prepare(`INSERT INTO match_external_ids(match_id,source,external_id,source_url,created_at,updated_at)
      VALUES(?,'TRANSFERMARKT',?,?,?,?)`);
    for (let week = 1; week <= 8; week += 1) {
      const gameweekId = `qa-gw-${week}`;
      seedGameweek(db, { id: gameweekId, tournamentId, weekNumber: week, name: `Jornada ${week}`,
        deadlineAt: week === 8 ? '2099-01-01T00:00:00.000Z' : at, status: week === 8 ? 'OPEN' : 'FINISHED' });
      for (let match = 0; match < 6; match += 1) {
        const home = clubs[match];
        const away = clubs[6 + (match + week) % 6];
        const id = `${gameweekId}-match-${match + 1}`;
        insertMatch.run(id, home.id, away.id, home.name, away.name, at, at, gameweekId);
        setExternalId.run(id, id, fixtureUrl, at, at);
      }
    }
    db.prepare(`INSERT INTO player_match_stats(player_id,match_id,source,starter,goals,source_url,external_id,updated_at)
      VALUES('qa-club-1-FWD-1','qa-gw-1-match-1','TRANSFERMARKT',1,1,?,'qa-goal',?)`).run(fixtureUrl, at);
    db.prepare(`INSERT INTO sync_runs(run_id,source,job,started_at,finished_at,status,
      records_found,records_created,records_updated,conflicts,errors_json)
      VALUES ('qa-release-1','TRANSFERMARKT','CI_FIXTURE',?,?,'WORKING',48,48,0,0,'[]'),
      ('qa-release-2','TRANSFERMARKT','CI_FIXTURE',?,?,'WORKING',48,0,48,0,'[]')`).run(at, at, at, at);
  })();
  recalculateGameweek(db, 'qa-gw-1');
} finally {
  db.close();
}
