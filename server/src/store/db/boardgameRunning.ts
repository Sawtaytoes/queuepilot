// THE GAME ON THE TABLE NOW: start, pause, resume, end, cancel.
//
// decision 2026-12-23-a-running-game-is-timed-on-the-server-and-ends-only-when-somebody-says-so.
//
// The server holds the start time, so the clock is the same on every page and survives a reload and
// a restart. A running game is a play that is not over. Its id becomes the play's id, which is why
// an end that is sent twice logs one play, and why a merge can move it with the plays.
//
// Every change names the running game by its id. A page that was asleep can still show a game that
// ended an hour ago, and its End must never end the game that somebody started since.
import { randomUUID } from "node:crypto"

import {
  forgottenAfterSeconds,
  type PlayPause,
  pausedSince,
  playedMs,
} from "../../../../shared/playTime.js"
import type { Play } from "../../boardgames/types.js"
import type { SqliteDatabase } from "../sqlite.js"
import { logBoardGamePlay } from "./boardgamePlays.js"
import {
  getBoardGame,
  listBoardGamePlays,
} from "./boardgames.js"
import { bookOfRecord, prepareChecked } from "./open.js"

/**
 * What is being played now. The body of `GET /api/board-games/plays/running` and of the live
 * event `board-game`. Other apps read it, so a field here is only ever added.
 */
export interface RunningGameState {
  running: {
    /** What pause, resume, end, and cancel are sent to. The play gets this id. */
    playId: string
    gameId: string
    title: string
    /** A path on this server, or null when the game has no picture. */
    coverUrl: string | null
    /** ISO 8601. */
    startedAt: string
    /** ISO 8601, or null while the clock runs. */
    pausedAt: string | null
    /** Every pause since the start, oldest first. */
    pauses: PlayPause[]
    /** The time played at `serverTime`, without the pauses. */
    playedSeconds: number
    /** Named people only. A guest has no roster row and is not counted. */
    peopleCount: number
    /** After this many seconds played, somebody probably forgot to press End. */
    forgottenAfterSeconds: number
  } | null
  /** ISO 8601. Count on from here, so a wrong clock on the display does not matter. */
  serverTime: string
}

/** A change this store will not make. Nothing was written, and `message` is for the screen. */
export class RunningGameRefusal extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409,
  ) {
    super(message)
  }
}

interface RunningRow {
  id: string
  game_id: string
  started_at: string
  pauses: string
}

/** A phone's clock can be this much ahead of the server's before its "now" is refused. */
const CLOCK_SLACK_MS = 2 * 60_000

const readRow = (
  db: SqliteDatabase,
): RunningRow | undefined =>
  prepareChecked<RunningRow>(
    db,
    "SELECT id, game_id, started_at, pauses FROM board_game_running",
  ).get()

const pausesOf = (row: RunningRow): PlayPause[] =>
  JSON.parse(row.pauses) as PlayPause[]

const peopleOf = (
  db: SqliteDatabase,
  id: string,
): string[] =>
  prepareChecked<{ person_id: string }>(
    db,
    `SELECT person_id FROM board_game_running_people
      WHERE running_id = :id ORDER BY person_id`,
  )
    .all({ id })
    .map((row) => row.person_id)

const coverUrlOf = (
  imagePath: string | null,
): string | null => {
  const file = imagePath?.split("/").filter(Boolean).pop()
  return file
    ? `/api/board-games/images/${encodeURIComponent(file)}`
    : null
}

/** The game with this id, or a refusal: it ended, it was cancelled, or another one runs now. */
const requireRow = (
  db: SqliteDatabase,
  id: string,
): RunningRow => {
  const row = readRow(db)
  if (row?.id !== id)
    throw new RunningGameRefusal(
      "That game is not running any more.",
      409,
    )
  return row
}

export function readRunningGame(
  db: SqliteDatabase = bookOfRecord(),
  now: Date = new Date(),
): RunningGameState {
  const row = readRow(db)
  const game = row && getBoardGame(row.game_id, db)
  const serverTime = now.toISOString()
  if (!row || !game) return { running: null, serverTime }
  const pauses = pausesOf(row)
  return {
    running: {
      coverUrl: coverUrlOf(game.imagePath),
      forgottenAfterSeconds: forgottenAfterSeconds(
        game.maxPlaytime,
      ),
      gameId: game.id,
      pausedAt: pausedSince(pauses),
      pauses,
      peopleCount: peopleOf(db, row.id).length,
      playedSeconds: Math.floor(
        playedMs(
          { pauses, startedAt: row.started_at },
          now.getTime(),
        ) / 1_000,
      ),
      playId: row.id,
      startedAt: row.started_at,
      title: game.name,
    },
    serverTime,
  }
}

/** Start the clock. `personIds` are checked by the caller, as they are for a logged play. */
export function startRunningGame(
  {
    gameId,
    personIds,
  }: { gameId: string; personIds: readonly string[] },
  db: SqliteDatabase = bookOfRecord(),
  now: Date = new Date(),
): void {
  db.withTransaction(() => {
    const { running } = readRunningGame(db, now)
    // Never replaced and never ended on somebody's behalf: only the people at that table know
    // whether it is over, and when it was.
    if (running)
      throw new RunningGameRefusal(
        `“${running.title}” is still running. End it or cancel it first.`,
        409,
      )
    const id = randomUUID()
    prepareChecked(
      db,
      `INSERT INTO board_game_running (id, game_id, started_at)
       VALUES (:id, :game_id, :started_at)`,
    ).run({
      game_id: gameId,
      id,
      started_at: now.toISOString(),
    })
    const seat = prepareChecked(
      db,
      `INSERT INTO board_game_running_people (running_id, person_id)
       VALUES (:running_id, :person_id)`,
    )
    for (const personId of new Set(personIds))
      seat.run({ person_id: personId, running_id: id })
  })
}

/** Stop the clock or let it run on. Asking for the state it is in already changes nothing. */
export function setRunningGamePaused(
  id: string,
  isPaused: boolean,
  db: SqliteDatabase = bookOfRecord(),
  now: Date = new Date(),
): void {
  db.withTransaction(() => {
    const pauses = pausesOf(requireRow(db, id))
    if ((pausedSince(pauses) !== null) === isPaused) return
    const at = now.toISOString()
    prepareChecked(
      db,
      "UPDATE board_game_running SET pauses = :pauses WHERE id = :id",
    ).run({
      id,
      pauses: JSON.stringify(
        isPaused
          ? [...pauses, { endedAt: null, startedAt: at }]
          : pauses.map((pause) => ({
              ...pause,
              endedAt: pause.endedAt ?? at,
            })),
      ),
    })
  })
}

/** Forget it. No play is logged. */
export function cancelRunningGame(
  id: string,
  db: SqliteDatabase = bookOfRecord(),
): void {
  db.withTransaction(() => {
    requireRow(db, id)
    prepareChecked(
      db,
      "DELETE FROM board_game_running WHERE id = :id",
    ).run({ id })
  })
}

/**
 * End the game and log it, with the people from the start and the time it took.
 *
 * `endedAt` is for somebody who forgot to press End. Without it the game ended now, or when it was
 * paused. After `forgottenAfterSeconds` that is a guess, so it is refused and the page asks.
 */
export function endRunningGame(
  { endedAt, id }: { endedAt?: string; id: string },
  db: SqliteDatabase = bookOfRecord(),
  now: Date = new Date(),
): Play {
  return db.withTransaction(() => {
    // A second End for the same game: the answer to the first one was lost, or two phones pressed.
    const logged = listBoardGamePlays(db).find(
      (play) => play.id === id,
    )
    if (logged) return logged

    const row = requireRow(db, id)
    const pauses = pausesOf(row)
    const clock = { pauses, startedAt: row.started_at }
    const startMs = Date.parse(row.started_at)
    const pausedAt = pausedSince(pauses)

    if (endedAt === undefined) {
      const { running } = readRunningGame(db, now)
      if (
        running &&
        running.playedSeconds >
          running.forgottenAfterSeconds
      )
        throw new RunningGameRefusal(
          `“${running.title}” has been running for a long time. Say when it ended.`,
          400,
        )
    }
    const saidMs = Date.parse(
      endedAt ?? pausedAt ?? now.toISOString(),
    )
    if (Number.isNaN(saidMs))
      throw new RunningGameRefusal(
        "That is not an end time.",
        400,
      )
    if (saidMs > now.getTime() + CLOCK_SLACK_MS)
      throw new RunningGameRefusal(
        "That end time is in the future.",
        400,
      )
    const endMs = Math.min(saidMs, now.getTime())
    if (endMs < startMs)
      throw new RunningGameRefusal(
        "That end time is before the start.",
        400,
      )

    const play = logBoardGamePlay(
      {
        durationSeconds: Math.round(
          playedMs(clock, endMs) / 1_000,
        ),
        gameId: row.game_id,
        id,
        personIds: peopleOf(db, id),
        playedAt: new Date(endMs).toISOString(),
      },
      db,
    )
    prepareChecked(
      db,
      "DELETE FROM board_game_running WHERE id = :id",
    ).run({ id })
    return play
  })
}
