import {
  Button,
  ButtonLink,
  EmptyState,
  Spinner,
} from "@charcuterie/ui"
import { Sparkles } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useEffectOnChange } from "../hooks/useEffectOnChange"
import { api } from "../lib/api"
import {
  type BoardGamePickSession,
  clearPickSession,
  type PickSession,
  type QueuePickSession,
  readPickSession,
  withFreshGames,
  writePickSession,
} from "../lib/pickSession"
import { WATCH_PLAY_PATH } from "../lib/routePaths"
import { rosterOrder } from "../lib/tonight"
import type {
  BoardGameResponse,
  KnownHowClaim,
  PeopleResponse,
  Person,
  PickCandidateWire,
  PickResponse,
  TonightPickResponse,
  TonightPickWire,
} from "../lib/types"
import { useRunningGame } from "../state/runningGame"
import { setStatus } from "../state/store"
import { QueueCard } from "./QueueCard"
import { ResultCard } from "./ResultCard"

/**
 * THE RESULT — one answer, and the two things you can do about it.
 *
 * ## One card. Not three
 *
 * > "One card, shortlist behind a control."
 *
 * The screen shows ONE result: reroll if you do not like it, confirm if you do. A shortlist of
 * three sits behind **Show me three** and is never the default, because choosing is the thing
 * this app exists to reduce — three cards is the shelf again, smaller.
 *
 * The shortlist arrives WITH the first card rather than being fetched when the control is
 * tapped. A second request would re-draw, so the card already on screen could change under the
 * finger that asked to see more of them.
 *
 * ## TWO KINDS OF ANSWER, and the difference is real (WP-7)
 *
 * A **board-game** session drew a GAME off the shelf: a box, a player count, a complexity, a
 * place to go and get it. A **queue** session drew a QUEUE for the evening — Movies, Shows,
 * Reading or Video Games — and the queue's own engine chooses the item when it starts. That
 * is why the queue card names what would come up next rather than claiming to have chosen it,
 * and why it has no Mark played: a queue records its own progress when it plays.
 *
 * The two share the evening (who is here, the reroll, the shortlist, the twelve-hour life) and
 * nothing else, so `session.kind` is a real discriminant and each card is its own component.
 *
 * ## A queue arrival has NO reroll
 *
 * `/result/<gameId>` is the card a queue hands you, and the queue already chose. A reroll
 * there would be offering to overrule it. Same card, same finish step, one control missing —
 * and that is a rule, not an omission.
 *
 * ## It survives leaving the screen
 *
 * The pick and reroll's memory are written to `localStorage` (`lib/pickSession.ts`). Walking
 * away from this screen used to lose both, so a reroll afterwards drew from the whole shelf
 * again and a specific title could take a very long time to resurface. The session expires
 * after twelve hours — a pick is for an evening.
 */
export function ResultView({
  gameId,
}: {
  gameId: string | null
}) {
  const [session, setSession] =
    useState<PickSession | null>(null)
  const [people, setPeople] = useState<Person[]>([])
  const [knownHow, setKnownHow] = useState<KnownHowClaim[]>(
    [],
  )
  const [isShortlistShown, setIsShortlistShown] =
    useState(false)
  const [isDrawing, setIsDrawing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isPending, setIsPending] = useState(true)

  /** Counts the reads of the cards' games, so an answer for an older pick is dropped. */
  const gamesRead = useRef(0)

  useEffect(() => {
    let isCancelled = false
    setIsPending(true)
    setIsShortlistShown(false)

    const load = async () => {
      const roster = await api<PeopleResponse>(
        "GET",
        "/api/people",
      )
      if (isCancelled) return
      setPeople(rosterOrder(roster.people ?? []))

      // A queue arrival names its game in the URL, so there is nothing to remember and
      // nothing to re-draw. It reads the one title and stops.
      if (gameId) {
        const answer = await api<BoardGameResponse>(
          "GET",
          `/api/board-games/${encodeURIComponent(gameId)}`,
        )
        if (isCancelled) return
        gamesRead.current += 1
        setKnownHow(answer.knownHow ?? [])
        setSession({
          activity: "board-games",
          candidates: [
            {
              game: answer.game,
              playCount: answer.game.playCount,
              verdict: "unknown",
            },
          ],
          criteria: {
            categories: [],
            excludedGameIds: [],
            fitness: "bestOrRecommended",
            interactionType: null,
            maxWeight: null,
            maxPlaytime: null,
            personIds: [],
            playerCount: 1,
            rulesKnown: "any",
          },
          excludedGameIds: [],
          guestCount: 0,
          kind: "board-game",
          origin: "queue",
          personIds: [],
          savedAt: new Date().toISOString(),
        })
        return
      }

      gamesRead.current += 1
      setSession(readPickSession())
    }

    void load()
      .then(() => {
        if (!isCancelled) setError(null)
      })
      .catch((error: unknown) => {
        if (isCancelled) return
        setError(
          error instanceof Error
            ? error.message
            : String(error),
        )
      })
      .finally(() => {
        if (!isCancelled) setIsPending(false)
      })

    return () => {
      isCancelled = true
      // A read for these cards must not write over the next pick.
      gamesRead.current += 1
    }
  }, [gameId])

  /** Draw again, remembering everything already turned down. That memory is the durable half. */
  const reroll = async () => {
    if (!session) return
    setIsDrawing(true)
    try {
      const next =
        session.kind === "queue"
          ? await rerollQueue(session)
          : await rerollBoardGame(session)

      if (next) {
        gamesRead.current += 1
        setSession(next)
        setIsShortlistShown(false)
        writePickSession(next)
      }
    } catch (error) {
      setStatus(
        `Could not reroll: ${(error as Error).message}`,
        "err",
      )
    } finally {
      setIsDrawing(false)
    }
  }

  /** Read each card's game again: its plays, its average play time, and who knows the rules. */
  const refreshGames = async () => {
    if (session?.kind !== "board-game") return
    gamesRead.current += 1
    const read = gamesRead.current
    const answers = new Map<string, BoardGameResponse>()
    await Promise.all(
      session.candidates.map(async ({ game }) => {
        try {
          answers.set(
            game.id,
            await api<BoardGameResponse>(
              "GET",
              `/api/board-games/${encodeURIComponent(game.id)}`,
            ),
          )
        } catch {
          /* this card keeps what it has */
        }
      }),
    )
    // Two changes close together ask twice, and the first answer can come last. Another pick can
    // be on the page by now too.
    if (read !== gamesRead.current) return
    const games = new Map(
      [...answers].map(([id, answer]) => [id, answer.game]),
    )
    // By game, because two titles that were merged since are one game.
    const claims = new Map(
      [...answers.values()].map((answer) => [
        answer.game.id,
        answer.knownHow,
      ]),
    )
    setKnownHow((shown) => [
      ...shown.filter((claim) => !claims.has(claim.gameId)),
      ...[...claims.values()].flat(),
    ])
    setSession((shown) =>
      shown ? withFreshGames(shown, games) : shown,
    )
    const kept = readPickSession()
    if (kept && session.origin === "pick")
      writePickSession(withFreshGames(kept, games))
  }

  // The end of a running game logs a play, and Change and Undo write a claim.
  const { logCount } = useRunningGame()
  useEffectOnChange(logCount, () => {
    if (logCount > 0) void refreshGames()
  })

  const cards = cardsOf(session)
  const first = cards.first
  const rest = cards.rest

  return (
    <div className="view" id="result">
      {error ? (
        <p className="subhint" role="alert">
          Could not read that: {error}
        </p>
      ) : isPending ? (
        <div className="cloading">
          <Spinner label="Reading your pick" />
        </div>
      ) : !first || !session ? (
        <section className="tsection" id="result-none">
          <EmptyState
            description="Nothing has been picked yet. Start a new pick from What to Watch/Play."
            headingLevel={2}
            heading="No pick to show"
            icon={
              <Sparkles
                aria-hidden="true"
                size={28}
                strokeWidth={2}
              />
            }
          />
          <ButtonLink
            href={WATCH_PLAY_PATH}
            id="result-gotonight"
            intent="accent"
          >
            Go to What to Watch/Play
          </ButtonLink>
        </section>
      ) : (
        <>
          <section className="tsection" id="result-card">
            {session.kind === "queue" ? (
              <QueueCard
                idPrefix="result"
                pick={first as TonightPickWire}
              />
            ) : (
              <ResultCard
                activity={session.activity}
                candidate={first as PickCandidateWire}
                guestCount={session.guestCount}
                idPrefix="result"
                knownHow={knownHow}
                onLogged={refreshGames}
                people={people}
                personIds={session.personIds}
              />
            )}
          </section>

          {/* The filters the form collected that no backend can act on yet. Said out loud on
              the answer rather than dropped, because a filter that quietly does nothing is
              worse than one that says it is waiting. */}
          {session.kind === "queue" &&
          session.notes.length > 0 ? (
            <section className="tsection" id="result-notes">
              {session.notes.map((note) => (
                <p className="subhint" key={note}>
                  {note}
                </p>
              ))}
            </section>
          ) : null}

          <section
            className="tsection tgo"
            id="result-actions"
          >
            {/* A QUEUE ARRIVAL HAS NO REROLL. The queue chose. */}
            {session.origin === "pick" ? (
              <Button
                id="result-reroll"
                isDisabled={isDrawing}
                onClick={() => void reroll()}
                size="lg"
              >
                Reroll
              </Button>
            ) : null}

            {session.origin === "pick" &&
            rest.length > 0 ? (
              <Button
                id="result-shortlist-toggle"
                onClick={() =>
                  setIsShortlistShown((isShown) => !isShown)
                }
                size="lg"
              >
                {isShortlistShown
                  ? "Just the one"
                  : `Show me ${rest.length + 1}`}
              </Button>
            ) : null}

            <ButtonLink
              href={WATCH_PLAY_PATH}
              id="result-back"
              size="lg"
            >
              Change the answers
            </ButtonLink>
          </section>

          {isShortlistShown && rest.length > 0 ? (
            <section
              className="tsection"
              id="result-shortlist"
            >
              <h2 className="tlabel">
                {rest.length === 1
                  ? "The other one"
                  : "The other two"}
              </h2>
              <p className="subhint">
                Drawn with the first one, so looking at them
                cannot change it.
              </p>
              <ul className="bggrid">
                {session.kind === "queue"
                  ? (rest as TonightPickWire[]).map(
                      (pick) => (
                        <li key={pick.setId}>
                          <QueueCard
                            idPrefix={`shortlist-${pick.setId}`}
                            pick={pick}
                          />
                        </li>
                      ),
                    )
                  : (rest as PickCandidateWire[]).map(
                      (candidate) => (
                        <li key={candidate.game.id}>
                          <ResultCard
                            activity={session.activity}
                            candidate={candidate}
                            guestCount={session.guestCount}
                            idPrefix={`shortlist-${candidate.game.id}`}
                            knownHow={knownHow}
                            onLogged={refreshGames}
                            people={people}
                            personIds={session.personIds}
                          />
                        </li>
                      ),
                    )}
              </ul>
            </section>
          ) : null}

          {/* Only for a pick. A queue arrival has nothing remembered to forget — the card
              came out of the URL, and a button offering to clear it would be lying. */}
          {session.origin === "pick" ? (
            <section className="tsection" id="result-clear">
              <Button
                id="result-forget"
                onClick={() => {
                  clearPickSession()
                  setSession(null)
                }}
                size="sm"
              >
                Forget this pick
              </Button>
            </section>
          ) : null}
        </>
      )}
    </div>
  )
}

/**
 * The first answer and the rest of the shortlist, whichever engine drew them.
 *
 * One function so the two branches cannot drift on what "the first one" means — the shortlist
 * control's label counts off `rest.length + 1` and would be wrong by one the moment they did.
 */
function cardsOf(session: PickSession | null): {
  first: PickCandidateWire | TonightPickWire | null
  rest: (PickCandidateWire | TonightPickWire)[]
} {
  if (!session) return { first: null, rest: [] }
  const all =
    session.kind === "queue"
      ? session.picks
      : session.candidates
  return { first: all[0] ?? null, rest: all.slice(1) }
}

/** Draw another game, remembering every one already turned down. */
async function rerollBoardGame(
  session: BoardGamePickSession,
): Promise<BoardGamePickSession | null> {
  const excluded = [
    ...new Set([
      ...session.excludedGameIds,
      ...session.candidates.map(
        (candidate) => candidate.game.id,
      ),
    ]),
  ]

  const answer = await api<PickResponse>(
    "POST",
    "/api/board-games/pick",
    { ...session.criteria, excludedGameIds: excluded },
  )

  if (answer.shortlist.length === 0) {
    // Nothing left that fits. The session stays as it was rather than being replaced by an
    // empty one — the card on screen is still the answer, and the reason is said out loud
    // instead of blanking the screen.
    setStatus(
      answer.result?.outcome === "empty"
        ? (answer.result.suggestion ??
            "Nothing else fits those choices.")
        : "Nothing else fits those choices.",
      "err",
    )
    return null
  }

  return {
    ...session,
    candidates: answer.shortlist,
    excludedGameIds: excluded,
    savedAt: new Date().toISOString(),
  }
}

/**
 * Draw another queue, remembering every one already turned down.
 *
 * `boundBackend` goes back with the request: one session talks to one backend, so a reroll on
 * a Steam evening draws another Steam queue rather than wandering onto the MiSTer.
 */
async function rerollQueue(
  session: QueuePickSession,
): Promise<QueuePickSession | null> {
  const excluded = [
    ...new Set([
      ...session.excludedSetIds,
      ...session.picks.map((pick) => pick.setId),
    ]),
  ]

  const answer = await api<TonightPickResponse>(
    "POST",
    "/api/tonight/pick",
    {
      activity: session.activity,
      boundBackend: session.backend,
      excludedSetIds: excluded,
      guestCount: session.guestCount,
      personIds: session.personIds,
    },
  )

  if (!answer.pick || answer.shortlist.length === 0) {
    setStatus(
      answer.reason ?? "Nothing else for those choices.",
      "err",
    )
    return null
  }

  return {
    ...session,
    backend: answer.backend ?? session.backend,
    excludedSetIds: excluded,
    notes: answer.notes ?? session.notes,
    picks: answer.shortlist,
    savedAt: new Date().toISOString(),
  }
}
