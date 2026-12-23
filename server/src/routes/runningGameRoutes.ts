import { type Context, Hono } from "hono"
import { errMessage } from "../errors.js"
import { broadcastRunningGame } from "../sse.js"
import { knownHowForGame } from "../store/db/boardgamePlays.js"
import {
  cancelRunningGame,
  endRunningGame,
  RunningGameRefusal,
  readRunningGame,
  setRunningGamePaused,
  startRunningGame,
} from "../store/db/boardgameRunning.js"
import { getBoardGame } from "../store/db/boardgames.js"
import { readBody } from "./readBody.js"
import { parseTablePeople } from "./tablePeople.js"

/**
 * Time a board game while it is played.
 *
 * `GET /board-games/plays/running` and the live event `board-game` carry the same
 * `RunningGameState`, and other apps read both (`docs/running-game-api.md`). It says how MANY
 * people are playing and never who: names stay on the pages of this app.
 *
 * Under `/plays/` and not `/board-games/running`, which is the address of a game called "Running".
 */
export function runningGameRoutes(): Hono {
  const app = new Hono()

  app.get("/board-games/plays/running", (context) => {
    try {
      return context.json(readRunningGame())
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  /** Body: `{gameId, personIds}`. 409 while another game runs. */
  app.post("/board-games/plays/running", (context) =>
    change(context, async () => {
      const body = await readBody(context)
      const game =
        typeof body.gameId === "string"
          ? getBoardGame(body.gameId)
          : null
      if (!game)
        return context.json({ error: "no such game" }, 404)
      const table = parseTablePeople(body.personIds)
      if ("error" in table) return context.json(table, 400)
      startRunningGame({
        gameId: game.id,
        personIds: table.personIds,
      })
      return null
    }),
  )

  app.post(
    "/board-games/plays/running/:playId/pause",
    (context) =>
      change(context, () => {
        setRunningGamePaused(
          context.req.param("playId"),
          true,
        )
        return null
      }),
  )

  app.post(
    "/board-games/plays/running/:playId/resume",
    (context) =>
      change(context, () => {
        setRunningGamePaused(
          context.req.param("playId"),
          false,
        )
        return null
      }),
  )

  /** Body: `{endedAt?}`, ISO 8601 with its time zone. Answers with the play it logged. */
  app.post(
    "/board-games/plays/running/:playId/end",
    (context) =>
      change(context, async () => {
        const { endedAt } = await readBody(context)
        if (
          endedAt !== undefined &&
          !(
            typeof endedAt === "string" &&
            ISO_WITH_ZONE.test(endedAt)
          )
        )
          return context.json(
            {
              error:
                "endedAt must be a date and time with its time zone",
            },
            400,
          )
        const { playerIds, ...play } = endRunningGame({
          endedAt,
          id: context.req.param("playId"),
        })
        return context.json({
          ...readRunningGame(),
          knownHow: knownHowForGame(play.gameId).map(
            (claim) => ({
              confirmedAt: claim.confirmedAt,
              gameId: claim.gameId,
              personId: claim.playerId,
            }),
          ),
          play: { ...play, personIds: playerIds },
        })
      }),
  )

  /** Cancel. Nothing is logged. */
  app.delete(
    "/board-games/plays/running/:playId",
    (context) =>
      change(context, () => {
        cancelRunningGame(context.req.param("playId"))
        return null
      }),
  )

  return app
}

const ISO_WITH_ZONE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(Z|[+-]\d{2}:\d{2})$/

/** Make a change, tell every open page, and answer with the state after it. */
const change = async (
  context: Context,
  work: () => Response | null | Promise<Response | null>,
): Promise<Response> => {
  try {
    const answer = await work()
    if (answer && !answer.ok) return answer
    broadcastRunningGame()
    return answer ?? context.json(readRunningGame())
  } catch (error) {
    if (error instanceof RunningGameRefusal)
      return context.json(
        { error: error.message },
        error.status,
      )
    return context.json({ error: errMessage(error) }, 500)
  }
}
