import { Button, Field } from "@charcuterie/ui"
import { Search } from "lucide-react"
import { useState } from "react"
import { api } from "../lib/api"
import { listingIdFrom } from "../lib/boardGames"
import type { BoardGameListing } from "../lib/types"

const listingName = (listing: BoardGameListing) =>
  listing.yearPublished === null
    ? listing.name
    : `${listing.name} (${listing.yearPublished})`

/**
 * Name a listing that is on none of the owned boxes: a series can have one page for the whole
 * game while every box in it has a page of its own.
 */
export function ListingSearch({
  isSearchAvailable,
  onChoose,
}: {
  isSearchAvailable: boolean
  onChoose: (listing: {
    bggId: number
    name: string
  }) => void
}) {
  const [text, setText] = useState("")
  const [isBusy, setIsBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(
    null,
  )
  const [found, setFound] = useState<BoardGameListing[]>([])

  const choose = (bggId: number, name: string) => {
    onChoose({ bggId, name })
    setFound([])
    setText("")
  }

  const search = async () => {
    const query = text.trim()
    setProblem(null)
    if (query === "") return

    const bggId = listingIdFrom(query)
    if (bggId !== null) {
      choose(bggId, `Listing ${bggId}`)
      return
    }
    if (!isSearchAvailable) {
      setProblem(
        "That is not a BoardGameGeek link or number.",
      )
      return
    }

    setIsBusy(true)
    try {
      const { listings } = await api<{
        listings: BoardGameListing[]
      }>(
        "GET",
        `/api/board-games/listings?q=${encodeURIComponent(query)}`,
      )
      setFound(listings)
      if (listings.length === 0)
        setProblem(
          `BoardGameGeek has nothing called “${query}”.`,
        )
    } catch (error) {
      setProblem((error as Error).message)
    } finally {
      setIsBusy(false)
    }
  }

  return (
    <div className="mergesearch">
      <div className="mergesearchrow">
        <Field
          autoComplete="off"
          className="mergesearchfield"
          error={problem ?? undefined}
          id="merge-listing-search"
          label={
            isSearchAvailable
              ? "Another listing: a title, a link, or a number"
              : "Another listing: a BoardGameGeek link or number"
          }
          onChange={(event) =>
            setText(event.currentTarget.value)
          }
          onKeyDown={(event) => {
            // Enter looks the title up. Without this it would save the whole form.
            if (event.key !== "Enter") return
            event.preventDefault()
            void search()
          }}
          value={text}
        >
          <input />
        </Field>
        <Button
          appearance="outline"
          id="merge-listing-find"
          intent="neutral"
          isDisabled={isBusy || text.trim() === ""}
          onClick={() => void search()}
        >
          <Search aria-hidden="true" size={16} />
          Find
        </Button>
      </div>
      {found.length > 0 ? (
        <ul className="mergerows">
          {found.map((listing) => (
            <li className="mergerow" key={listing.bggId}>
              <span className="mergerowtext">
                {listingName(listing)}
              </span>
              <Button
                appearance="outline"
                aria-label={`Use this: ${listingName(listing)}`}
                intent="neutral"
                onClick={() =>
                  choose(
                    listing.bggId,
                    listingName(listing),
                  )
                }
                size="sm"
              >
                Use this
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
