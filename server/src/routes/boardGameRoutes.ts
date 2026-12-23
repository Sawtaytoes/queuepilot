import { readFile } from "node:fs/promises"
import { extname, join } from "node:path"

import { Hono } from "hono"

import {
  parsePickCriteria,
  SHORTLIST_SIZE,
} from "../boardgames/criteria.js"
import { imagesDirectory } from "../boardgames/enrich/images.js"
import { fetchListingArt } from "../boardgames/enrich/listingArt.js"
import {
  bggConfigFromEnv,
  fetchSearchXml,
  parseSearch,
} from "../boardgames/import/bgg.js"
import { pick } from "../boardgames/pick.js"
import type {
  PickCandidate,
  PickResult,
  Player,
} from "../boardgames/types.js"
import { errMessage } from "../errors.js"
import {
  type BoardGameMergeChange,
  listMergedTitles,
  MergeRefusal,
  saveBoardGameMerge,
  setBoxPicture,
  setListingPicture,
} from "../store/db/boardgameMerge.js"
import {
  knownHowForGame,
  logBoardGamePlay,
  setBoardGameKnownHow,
} from "../store/db/boardgamePlays.js"
import {
  getBoardGame,
  listBoardGameCategories,
  listBoardGameKnownHow,
  listBoardGamePlays,
  listBoardGames,
} from "../store/db/boardgames.js"
import { listPeople } from "../store/db/people.js"
import { binaryResponse } from "./binaryResponse.js"
import { readBody } from "./readBody.js"

/**
 * The board-game collection, the pick, and the two writes the play log was missing.
 *
 * ## Why this route exists at all — the defect it closes
 *
 * The absorbed app could log a play and did not ask who played it, so its participant table
 * had never been written to and the log could not answer "who has played this". `POST
 * /board-games/plays` takes `personIds` and validates every one of them against the roster,
 * so a play either records a real table or is refused. It does not INVENT a table: an empty
 * list is accepted and stored as empty, because somebody standing at a shelf who says nothing
 * about who was there has still told the truth about the game.
 *
 * ## Known-how is stated, never derived
 *
 * `POST /board-games/:id/known` is the ONLY door that creates a claim, and one person states
 * one claim per call. Logging a play RENEWS the claims of whoever was at the table and creates
 * none — `store/db/boardgamePlays.ts` holds that rule and says why. "Everyone who played knows
 * it" is a default the finish screen PROPOSES and this API never assumes: the screen sends the
 * ticks it ended up with, one call each.
 *
 * ## Not the integration API
 *
 * Everything here is SPA-only. `/api/board-games` says who knows what and who was at a table,
 * which is the household's people; the integration surface another app reads is games-only and
 * stays that way.
 *
 * ## The one collection edit is the merge
 *
 * `POST /board-games/:id/merge` changes which boxes a title holds, its name, its listing and its
 * cover, all in one call that applies whole or not at all. `store/db/boardgameMerge.ts` holds the
 * rules. Everything else about a title is still the sync's and the enrichment's to write.
 *
 * ## A merged title's id still answers
 *
 * A queue can hold the id of a title that has since been merged. `getBoardGame` answers with the
 * game that title is in now, so every write below uses `game.id` and never the id it was sent.
 */
export function boardGameRoutes(): Hono {
  const app = new Hono()

  /**
   * The Collection screen's payload: the shelf, who has played what, and who knows what.
   *
   * Projected rather than shipping whole `Game` objects — boxes, links and modules are a
   * detail screen's data and multiply the payload by roughly four for a list that paints a
   * name, a player count and a poster.
   */
  app.get("/board-games", (context) => {
    try {
      const plays = listBoardGamePlays()
      const playedBy = new Map<string, Set<string>>()
      const lastPlayed = new Map<string, string>()

      // `listBoardGamePlays` answers newest first, so the FIRST play seen for a game is its
      // most recent one.
      for (const play of plays) {
        if (!lastPlayed.has(play.gameId))
          lastPlayed.set(play.gameId, play.playedAt)
        const people =
          playedBy.get(play.gameId) ?? new Set<string>()
        for (const personId of play.playerIds)
          people.add(personId)
        playedBy.set(play.gameId, people)
      }

      return context.json({
        games: listBoardGames().map((game) => ({
          bestWith: game.bestWith,
          // A merged title is still found by the name on any of its boxes.
          boxLabels: game.boxes.map((box) => box.label),
          id: game.id,
          imagePath: game.imagePath,
          interactionTypes: game.interactionTypes,
          isExcluded: game.isExcluded,
          lastPlayedAt: lastPlayed.get(game.id) ?? null,
          maxPlayers: game.maxPlayers,
          maxPlaytime: game.maxPlaytime,
          minPlayers: game.minPlayers,
          minPlaytime: game.minPlaytime,
          name: game.name,
          ownerCategories: game.ownerCategories,
          playCount: game.playCount,
          // The question the play log exists to answer, answered on the card.
          playedBy: [
            ...(playedBy.get(game.id) ?? []),
          ].sort(),
          weight: game.weight,
        })),
        knownHow: listBoardGameKnownHow().map((claim) => ({
          confirmedAt: claim.confirmedAt,
          gameId: claim.gameId,
          personId: claim.playerId,
        })),
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  /** The owner's category vocabulary for the Tonight multi-select. */
  app.get("/board-games/categories", (context) => {
    try {
      return context.json({
        categories: listBoardGameCategories(),
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  /**
   * The box art, off the disk beside the book of record.
   *
   * NOT a cache and never hotlinked: some of these are covers the owner chose by hand, and the
   * upstream they came from has turned access off before. The stored path is
   * `/images/<file>` and this serves `<images dir>/<file>` — the rename is the whole
   * difference between the two.
   *
   * ⚠️ THE DIRECTORY COMES FROM `imagesDirectory()`, WHICH IS ALSO WHAT WRITES IT. This used
   * to recompute `dirname(QUEUES_PATH) + '/board-game-images'` inline, which was the same
   * answer only for as long as nothing honoured `BOARD_GAME_IMAGES_PATH`. WP-4d landed the
   * enrichment, so that variable now moves where the art is WRITTEN — and a reader that
   * ignored it would 404 every new cover while serving the stale ones perfectly.
   *
   * One path segment, and a name that is a bare file name or nothing. A game's `imagePath` is
   * data out of an absorbed database, so it is user input as far as this handler is concerned.
   */
  app.get("/board-games/images/:file", async (context) => {
    const file = context.req.param("file")
    if (!/^[\w.-]+$/.test(file) || file.startsWith(".")) {
      return context.json({ error: "bad image name" }, 400)
    }

    const type = IMAGE_TYPES[extname(file).toLowerCase()]
    if (!type)
      return context.json({ error: "bad image name" }, 400)

    try {
      return binaryResponse({
        buffer: await readFile(
          join(imagesDirectory(), file),
        ),
        // Content-addressed by the enrichment that wrote it — the file name changes when the
        // picture does, so a long immutable cache is safe and the shelf paints once.
        cacheControl: "public, max-age=604800, immutable",
        contentType: type,
      })
    } catch {
      return context.json({ error: "no such image" }, 404)
    }
  })

  /**
   * Listings that match a title, for a merged game whose own listing is on none of its boxes.
   *
   * Before `/:id`, or that route would answer for a game called "listings".
   */
  app.get("/board-games/listings", async (context) => {
    const query = (context.req.query("q") ?? "").trim()
    if (query === "")
      return context.json({ error: "q required" }, 400)
    const config = bggConfigFromEnv()
    if (!config)
      return context.json(
        {
          error:
            "BoardGameGeek search is not set up on this server.",
        },
        503,
      )
    try {
      return context.json({
        listings: parseSearch(
          await fetchSearchXml(query, config),
        ).slice(0, LISTING_RESULTS),
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 502)
    }
  })

  /** One title, whole — the card a queue hands you when the queue already chose. */
  app.get("/board-games/:id", (context) => {
    try {
      const game = getBoardGame(context.req.param("id"))
      if (!game)
        return context.json({ error: "no such game" }, 404)
      return context.json({
        game,
        isListingSearchAvailable:
          bggConfigFromEnv() !== null,
        knownHow: knownHowClaims(game.id),
        mergedTitles: listMergedTitles(game.id),
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  /**
   * Save the merge editor. Body: any of `{name, fromIds, splitBoxIds, listingBoxId,
   * listingBggId, coverBoxId}`.
   *
   * The new listing's picture is fetched AFTER the save. A slow or absent upstream must not
   * decide whether a merge is kept, and the nightly enrichment tries for the same picture again.
   */
  app.post("/board-games/:id/merge", async (context) => {
    try {
      const change = parseMergeChange(
        await readBody(context),
      )
      if ("error" in change)
        return context.json({ error: change.error }, 400)

      const { game, isListingChanged } = saveBoardGameMerge(
        context.req.param("id"),
        change,
      )
      const listingBox = game.boxes.find(
        (box) => box.bggId === game.bggId,
      )
      if (
        isListingChanged &&
        game.bggId !== null &&
        !listingBox?.imagePath
      ) {
        try {
          const imagePath = await fetchListingArt(
            game.bggId,
          )
          if (imagePath)
            setListingPicture(
              game.id,
              game.bggId,
              imagePath,
            )
        } catch (error) {
          console.warn(
            `[board-games] no picture for listing ${game.bggId}: ${errMessage(error)}`,
          )
        }
      }
      return context.json({ game: getBoardGame(game.id) })
    } catch (error) {
      if (error instanceof MergeRefusal)
        return context.json(
          { error: error.message },
          error.status,
        )
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  /**
   * One owned box's picture, fetched the first time somebody asks for it.
   *
   * The import never carries box art, so most boxes have none until the cover picker is open.
   */
  app.post(
    "/board-games/:id/boxes/:boxId/art",
    async (context) => {
      const box = getBoardGame(
        context.req.param("id"),
      )?.boxes.find(
        (one) => one.id === context.req.param("boxId"),
      )
      if (!box)
        return context.json({ error: "no such box" }, 404)
      if (box.imagePath || box.bggId === null)
        return context.json({ imagePath: box.imagePath })
      try {
        const imagePath = await fetchListingArt(box.bggId)
        if (imagePath) setBoxPicture(box.id, imagePath)
        return context.json({ imagePath })
      } catch (error) {
        return context.json(
          { error: errMessage(error) },
          502,
        )
      }
    },
  )

  /**
   * Draw one game, plus the two the shortlist control can reveal.
   *
   * The shortlist is drawn HERE and returned with the first card, rather than fetched when the
   * control is tapped. Two reasons, and the second is the important one: a second request would
   * re-draw, so the card already on screen could change under the finger that asked to see more
   * of them. The shortlist is the same weighted draw run again with the previous winners
   * excluded — the ported engine, three times, and no second drawing rule.
   */
  app.post("/board-games/pick", async (context) => {
    try {
      const parsed = parsePickCriteria(
        await readBody(context),
      )
      if ("error" in parsed)
        return context.json({ error: parsed.error }, 400)

      const games = listBoardGames()
      const plays = listBoardGamePlays()
      const knownGames = listBoardGameKnownHow()
      const players = listPeople().map(
        (person): Player => ({
          birthYear: person.birthYear,
          displayName: person.displayName,
          id: person.id,
          isBeginner: person.isBeginner,
          maxWeight: person.maxWeight,
        }),
      )

      const drawn: PickCandidate[] = []
      let result: PickResult | null = null
      const excluded = [...parsed.criteria.excludedGameIds]

      for (
        let round = 0;
        round < SHORTLIST_SIZE;
        round += 1
      ) {
        const next = pick({
          criteria: {
            ...parsed.criteria,
            excludedGameIds: excluded,
          },
          games,
          groups: [],
          knownGames,
          players,
          plays,
        })

        // The FIRST draw is the answer, including when it is empty — a later round running out
        // of candidates just means the shelf held fewer than three, which is not an empty pick.
        if (round === 0) result = next
        if (next.outcome !== "picked") break

        drawn.push(next.candidate)
        excluded.push(next.candidate.game.id)
      }

      return context.json({ result, shortlist: drawn })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  /**
   * Log a play. Body: `{gameId, personIds, notes?, playedAt?}`.
   *
   * `personIds` is REQUIRED and must be an array. Not optional-with-a-default: the whole defect
   * this closes was a caller that never mentioned the people, and a field with a default is a
   * field a caller can keep forgetting.
   */
  app.post("/board-games/plays", async (context) => {
    try {
      const body = await readBody(context)
      const gameId =
        typeof body.gameId === "string" ? body.gameId : ""
      if (gameId === "")
        return context.json(
          { error: "gameId required" },
          400,
        )
      const game = getBoardGame(gameId)
      if (!game)
        return context.json({ error: "no such game" }, 404)

      if (!Array.isArray(body.personIds)) {
        return context.json(
          {
            error:
              "personIds[] required — say [] for a table nobody named",
          },
          400,
        )
      }
      const personIds = body.personIds.map(String)

      // A person id that resolves to nobody would write a row no screen can ever paint beside
      // a name, which is the one failure the whole people package is shaped around.
      const roster = new Set(
        listPeople().map((person) => person.id),
      )
      const unknown = personIds.filter(
        (id) => !roster.has(id),
      )
      if (unknown.length > 0) {
        return context.json(
          {
            error: `not on the roster: ${unknown.join(", ")}`,
          },
          400,
        )
      }

      const play = logBoardGamePlay({
        gameId: game.id,
        notes:
          typeof body.notes === "string"
            ? body.notes
            : null,
        personIds,
        ...(typeof body.playedAt === "string"
          ? { playedAt: body.playedAt }
          : {}),
      })

      return context.json({
        knownHow: knownHowClaims(game.id),
        play: { ...play, personIds: play.playerIds },
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  /**
   * Tick or untick ONE person against ONE game. Body: `{personId, isKnown}`.
   *
   * `isKnown: false` is what the finish screen's undo runs, and it is also "I have forgotten
   * this one" on a stale claim. Same call either way — the screen knows which it meant.
   */
  app.post("/board-games/:id/known", async (context) => {
    try {
      const game = getBoardGame(context.req.param("id"))
      if (!game)
        return context.json({ error: "no such game" }, 404)

      const body = await readBody(context)
      const personId =
        typeof body.personId === "string"
          ? body.personId
          : ""
      if (personId === "")
        return context.json(
          { error: "personId required" },
          400,
        )
      if (
        !listPeople().some(
          (person) => person.id === personId,
        )
      ) {
        return context.json(
          { error: `not on the roster: ${personId}` },
          400,
        )
      }

      setBoardGameKnownHow({
        gameId: game.id,
        isKnown: body.isKnown === true,
        personId,
      })
      return context.json({
        knownHow: knownHowClaims(game.id),
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  return app
}

/** What the absorbed enrichment writes. Anything else is not one of ours. */
const IMAGE_TYPES: Record<string, string> = {
  ".avif": "image/avif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
}

/** Enough to find a title and its year without a scroll of every reprint. */
const LISTING_RESULTS = 20

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((one) => typeof one === "string")

/** The merge body, checked. A field of the wrong type is refused rather than ignored, because an
 * ignored part of a merge looks saved. */
const parseMergeChange = (
  body: Record<string, unknown>,
): BoardGameMergeChange | { error: string } => {
  const {
    coverBoxId,
    fromIds,
    listingBggId,
    listingBoxId,
    name,
    splitBoxIds,
  } = body
  const change: BoardGameMergeChange = {}
  if (name !== undefined) {
    if (typeof name !== "string")
      return { error: "name must be text" }
    change.name = name
  }
  if (fromIds !== undefined) {
    if (!isStringList(fromIds))
      return { error: "fromIds must be a list of game ids" }
    change.fromIds = fromIds
  }
  if (splitBoxIds !== undefined) {
    if (!isStringList(splitBoxIds))
      return {
        error: "splitBoxIds must be a list of box ids",
      }
    change.splitBoxIds = splitBoxIds
  }
  if (listingBoxId !== undefined) {
    if (typeof listingBoxId !== "string")
      return { error: "listingBoxId must be a box id" }
    change.listingBoxId = listingBoxId
  }
  if (listingBggId !== undefined) {
    if (
      typeof listingBggId !== "number" ||
      !Number.isSafeInteger(listingBggId) ||
      listingBggId <= 0
    )
      return {
        error: "listingBggId must be a listing number",
      }
    change.listingBggId = listingBggId
  }
  if (coverBoxId !== undefined) {
    if (
      coverBoxId !== null &&
      typeof coverBoxId !== "string"
    )
      return {
        error: "coverBoxId must be a box id or null",
      }
    change.coverBoxId = coverBoxId
  }
  if (Object.keys(change).length === 0)
    return { error: "There is nothing to save." }
  return change
}

/** The claims about one game, in the wire's own vocabulary. */
const knownHowClaims = (
  gameId: string,
): {
  confirmedAt: string
  gameId: string
  personId: string
}[] =>
  knownHowForGame(gameId).map((claim) => ({
    confirmedAt: claim.confirmedAt,
    gameId: claim.gameId,
    personId: claim.playerId,
  }))
