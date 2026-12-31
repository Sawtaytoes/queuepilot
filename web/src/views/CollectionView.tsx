import {
  Button,
  EmptyState,
  SearchInput,
  Spinner,
} from "@charcuterie/ui"
import { Library } from "lucide-react"
import { useState } from "react"
import { ClearIcon } from "../components/ClearIcon"
import { useEffectOnChange } from "../hooks/useEffectOnChange"
import { api } from "../lib/api"
import { filterCollection } from "../lib/boardGames"
import { rosterOrder } from "../lib/tonight"
import type {
  BoardGameCard,
  BoardGameResponse,
  BoardGamesResponse,
  KnownHowClaim,
  PeopleResponse,
  Person,
} from "../lib/types"
import { useRunningGame } from "../state/runningGame"
import { setStatus } from "../state/store"
import { GameCard } from "./GameCard"
import { MergeModal } from "./MergeModal"

/**
 * THE COLLECTION — the shelf, and the place to say a game was played when nobody asked the
 * app first.
 *
 * ## Why this screen exists
 *
 * > "I'd like to be able to go to the Collection screen (if I forget), and mark a game played
 * > for the night."
 *
 * Two things, and the second is the one that makes it more than a convenience. Tonight's pick
 * used to live in component state with nothing behind it, so leaving the screen lost the card
 * and there was no way back to "we played that one". This screen does not care how the game
 * was chosen or how long ago, so it routes around that failure entirely — and it stays the
 * right answer even now that the pick is durable, because most evenings nobody opens the
 * picker at all.
 *
 * ## A GRID, never a column of rows
 *
 * The column count comes from THIS container's width, not the window's, so the same list is
 * one column in the Narrow View and five on a wide monitor. A hundred-odd forty-character
 * titles down the left of a 2560px window is what this rule exists to stop.
 *
 * ## What it does when there are no people
 *
 * It still works, and it says why. The roster arrives through an owner-confirmed mapping file
 * and nothing may run that import on his behalf, so an empty `people` table is a normal state
 * here rather than a fault. A play logged with nobody named is a real answer that the log
 * stores as it is given — what is NOT allowed is logging one that quietly means nobody while
 * looking like it means everybody, which is the defect this whole package is about.
 */
export function CollectionView() {
  const [games, setGames] = useState<
    BoardGameCard[] | null
  >(null)
  const [knownHow, setKnownHow] = useState<KnownHowClaim[]>(
    [],
  )
  const [people, setPeople] = useState<Person[]>([])
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [isExcludedShown, setIsExcludedShown] =
    useState(false)
  const [reloadCount, setReloadCount] = useState(0)
  const [openingId, setOpeningId] = useState<string | null>(
    null,
  )
  const [merging, setMerging] =
    useState<BoardGameResponse | null>(null)
  const reload = () =>
    setReloadCount((previousCount) => previousCount + 1)

  // Read first and open after, so the editor never shows a half-filled form.
  const openMerge = async (gameId: string) => {
    setOpeningId(gameId)
    try {
      setMerging(
        await api<BoardGameResponse>(
          "GET",
          `/api/board-games/${encodeURIComponent(gameId)}`,
        ),
      )
    } catch (error) {
      setStatus(
        `Could not read that game: ${(error as Error).message}`,
        "err",
      )
    } finally {
      setOpeningId(null)
    }
  }

  // Loaded on mount, which is when this page is opened: the route table mounts a view only
  // on its own route, so no other page pays for the whole shelf. A bump of `reloadCount`
  // (a game card logged a play, or a merge was saved) loads it again, and so does the end of a
  // running game, on this page or another one.
  const { logCount } = useRunningGame()
  useEffectOnChange(`${reloadCount}:${logCount}`, () => {
    let isCancelled = false

    void Promise.all([
      api<BoardGamesResponse>("GET", "/api/board-games"),
      api<PeopleResponse>("GET", "/api/people"),
    ])
      .then(([collection, roster]) => {
        if (isCancelled) return
        setGames(collection.games ?? [])
        setKnownHow(collection.knownHow ?? [])
        setPeople(rosterOrder(roster.people ?? []))
        setError(null)
      })
      .catch((error: unknown) => {
        if (isCancelled) return
        setGames([])
        setError(
          error instanceof Error
            ? error.message
            : String(error),
        )
      })

    return () => {
      isCancelled = true
    }
  })

  const shelf = filterCollection(games ?? [], {
    isExcludedShown,
    query,
  })

  return (
    <div className="view" id="collection">
      <section className="tsection" id="collection-find">
        <h2 className="tlabel">The collection</h2>
        <p className="subhint">
          Every title on the shelf. Mark one played and it
          records who was at the table — that is the whole
          point of the log.
        </p>

        <div className="cfind">
          <label
            className="cfindlbl"
            htmlFor="collection-search"
          >
            <span className="tfilterlbl">Find a game</span>
            <SearchInput
              autoComplete="off"
              className="cfindbox"
              clearIcon={<ClearIcon />}
              id="collection-search"
              onChange={(event) =>
                setQuery(event.target.value)
              }
              onClear={() => setQuery("")}
              placeholder="Type part of a name"
              size="lg"
              value={query}
            />
          </label>
          <Button
            id="collection-excluded"
            onClick={() =>
              setIsExcludedShown((isShown) => !isShown)
            }
            size="sm"
          >
            {isExcludedShown
              ? "Hide the ones taken off the shelf"
              : "Show the ones taken off the shelf"}
          </Button>
        </div>
      </section>

      <section className="tsection" id="collection-shelf">
        {error ? (
          <p className="subhint" role="alert">
            Could not read the collection: {error}
          </p>
        ) : games === null ? (
          <div className="cloading">
            <Spinner label="Reading the shelf" />
          </div>
        ) : shelf.length === 0 ? (
          <EmptyState
            description={
              query
                ? `Nothing on the shelf matches “${query}”.`
                : "There is no board-game collection here yet. It arrives with the absorb."
            }
            headingLevel={3}
            heading="Nothing here"
            icon={
              <Library
                aria-hidden="true"
                size={24}
                strokeWidth={2}
              />
            }
            size="sm"
          />
        ) : (
          <ul className="bggrid" id="collection-grid">
            {shelf.map((game) => (
              <li key={game.id}>
                <GameCard
                  game={game}
                  isMergeOpening={openingId === game.id}
                  knownHow={knownHow}
                  onLogged={reload}
                  onMerge={() => void openMerge(game.id)}
                  people={people}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      {merging ? (
        <MergeModal
          games={games ?? []}
          loaded={merging}
          onClose={() => setMerging(null)}
          onSaved={() => {
            setMerging(null)
            reload()
          }}
        />
      ) : null}
    </div>
  )
}
