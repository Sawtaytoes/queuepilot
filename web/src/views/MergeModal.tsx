import { useVisibility } from "@charcuterie/logic"
import {
  Button,
  Combobox,
  Field,
  RadioGroup,
} from "@charcuterie/ui"
import { Plus, Split, Undo2 } from "lucide-react"
import { useEffect, useEffectEvent, useState } from "react"
import { Modal } from "../components/Modal"
import { Poster } from "../components/Poster"
import { api } from "../lib/api"
import { boxArtUrl, splitNotes } from "../lib/boardGames"
import type {
  BoardGameBox,
  BoardGameCard,
  BoardGameMergeChange,
  BoardGameResponse,
} from "../lib/types"
import { setStatus } from "../state/store"
import { ListingSearch } from "./ListingSearch"

/** The listing picker's values: one of the boxes, or a listing number no box carries. */
const boxValue = (box: BoardGameBox) => `box:${box.id}`
const listingValue = (bggId: number) => `bgg:${bggId}`

/** The cover picker's two values that are not a box. */
const FOLLOW_LISTING = "listing"
const CURRENT_COVER = "current"

const coverArt = (imagePath: string | null | undefined) => (
  <span className="mergeart">
    <Poster
      className="mergeartimg"
      cover={boxArtUrl(imagePath)}
    />
  </span>
)

/**
 * THE MERGE EDITOR: which boxes are one game, what that game is called, and which box speaks
 * for it.
 *
 * Everything here is one save. Nothing is written until Save, and Cancel leaves the shelf as it
 * was. The server keeps the result as rules, so the next sync groups the boxes the same way
 * (decision `2026-08-23-the-collections-grouping-rules-are-rows-not-source`).
 *
 * A split says what it will do BEFORE it is saved, under the box it is about. Plays and "knows
 * the rules" move with a title that comes back, and that is worth knowing first
 * (decision `2026-12-22-a-merge-remembers-what-each-title-brought`).
 */
export function MergeModal({
  games,
  loaded,
  onClose,
  onSaved,
}: {
  /** The whole shelf, which is what can be added. */
  games: readonly BoardGameCard[]
  /** The title being edited, read when its Merge button was pressed. */
  loaded: BoardGameResponse
  onClose: () => void
  onSaved: () => void
}) {
  const { game, isListingSearchAvailable, mergedTitles } =
    loaded
  const picker = useVisibility()
  const [isSaving, setIsSaving] = useState(false)
  const [name, setName] = useState(game.name)
  const [fromIds, setFromIds] = useState<string[]>([])
  // By LABEL, not by box: two copies of one box always go together, because the rule the server
  // keeps is about the name on the box.
  const [splitLabels, setSplitLabels] = useState<string[]>(
    [],
  )

  const keptBoxes = game.boxes.filter(
    (box) => !splitLabels.includes(box.label),
  )
  const keptLabels = new Set(
    keptBoxes.map((box) => box.label),
  )
  const notes = splitNotes({
    gameName: name.trim() || game.name,
    mergedTitles,
    splitLabels,
  })

  // ── The listing ──
  const [foundListing, setFoundListing] = useState<{
    bggId: number
    name: string
  } | null>(null)
  const currentBox = game.boxes.find(
    (box) => box.bggId !== null && box.bggId === game.bggId,
  )
  const currentListing = currentBox
    ? boxValue(currentBox)
    : game.bggId === null
      ? null
      : listingValue(game.bggId)
  const [chosenListing, setChosenListing] =
    useState(currentListing)
  const isCurrentOffered =
    currentBox === undefined && game.bggId !== null
  const listings = [
    ...keptBoxes
      .filter((box) => box.bggId !== null)
      .map((box) => ({
        label: box.label,
        value: boxValue(box),
      })),
    ...(isCurrentOffered && game.bggId !== null
      ? [
          {
            label: `The current listing (${game.bggId})`,
            value: listingValue(game.bggId),
          },
        ]
      : []),
    ...(foundListing &&
    !(isCurrentOffered && foundListing.bggId === game.bggId)
      ? [
          {
            label: foundListing.name,
            value: listingValue(foundListing.bggId),
          },
        ]
      : []),
  ]
  // Set from outside the radios, which read their choice on mount only.
  const [listingSeed, setListingSeed] = useState(0)
  // The chosen box may have just been split out. The first one left takes over, on screen and in
  // what is saved.
  const listing =
    listings.find((one) => one.value === chosenListing)
      ?.value ??
    listings[0]?.value ??
    null
  const chooseBox = (box: BoardGameBox) => {
    setFoundListing(null)
    setChosenListing(boxValue(box))
  }

  const keepBox = (label: string) => {
    setSplitLabels((previous) =>
      previous.filter((one) => one !== label),
    )
    // The box that comes back may carry the listing that was typed in, and then it speaks for
    // itself again: one choice, and it leaves with the box.
    const box = game.boxes.find(
      (one) =>
        one.label === label &&
        one.bggId !== null &&
        one.bggId === foundListing?.bggId,
    )
    if (!box) return
    if (listing === listingValue(Number(box.bggId)))
      chooseBox(box)
    else setFoundListing(null)
  }

  // ── The cover ──
  const [art, setArt] = useState(
    () =>
      new Map(
        game.boxes.map((box) => [box.id, box.imagePath]),
      ),
  )
  const [isArtLoading, setIsArtLoading] = useState(true)
  const coverBox =
    game.imageSource === "owner"
      ? game.boxes.find(
          (box) => box.imagePath === game.imagePath,
        )
      : undefined
  const currentCover =
    game.imageSource !== "owner"
      ? FOLLOW_LISTING
      : coverBox
        ? boxValue(coverBox)
        : CURRENT_COVER
  const [chosenCover, setChosenCover] =
    useState(currentCover)
  const listingBox = keptBoxes.find(
    (box) => boxValue(box) === listing,
  )
  const covers = [
    {
      hint: "Changes when the listing changes",
      icon: coverArt(
        listingBox
          ? art.get(listingBox.id)
          : listing === currentListing &&
              game.imageSource === "import"
            ? game.imagePath
            : null,
      ),
      isDisabled: false,
      label: "Same as the listing",
      value: FOLLOW_LISTING,
    },
    ...(currentCover === CURRENT_COVER
      ? [
          {
            hint: undefined,
            icon: coverArt(game.imagePath),
            isDisabled: false,
            label: "The cover it has now",
            value: CURRENT_COVER,
          },
        ]
      : []),
    ...keptBoxes.map((box) => ({
      hint: art.get(box.id)
        ? undefined
        : isArtLoading && box.bggId !== null
          ? "Getting the picture…"
          : "No picture",
      icon: coverArt(art.get(box.id)),
      isDisabled: !art.get(box.id),
      label: box.label,
      value: boxValue(box),
    })),
  ]
  const cover =
    covers.find((one) => one.value === chosenCover)
      ?.value ?? FOLLOW_LISTING

  // An import brings no box pictures, so most boxes have none until somebody opens this. One at a
  // time, because they come from somebody else's server.
  const loadArt = useEffectEvent(
    async (isCancelled: () => boolean) => {
      for (const box of game.boxes) {
        if (isCancelled()) return
        if (box.imagePath || box.bggId === null) continue
        try {
          const { imagePath } = await api<{
            imagePath: string | null
          }>(
            "POST",
            `/api/board-games/${encodeURIComponent(game.id)}/boxes/${encodeURIComponent(box.id)}/art`,
          )
          if (!isCancelled())
            setArt((previous) =>
              new Map(previous).set(box.id, imagePath),
            )
        } catch {
          // The tile says "No picture", and the next time this opens it asks again.
        }
      }
      if (!isCancelled()) setIsArtLoading(false)
    },
  )
  useEffect(() => {
    let isCancelled = false
    void loadArt(() => isCancelled)
    return () => {
      isCancelled = true
    }
  }, [])

  // ── Save ──
  const change: BoardGameMergeChange = {}
  if (name.trim() !== game.name) change.name = name.trim()
  if (fromIds.length > 0) change.fromIds = fromIds
  if (splitLabels.length > 0)
    change.splitBoxIds = game.boxes
      .filter((box) => splitLabels.includes(box.label))
      .map((box) => box.id)
  if (listing !== null && listing !== currentListing) {
    if (listingBox) change.listingBoxId = listingBox.id
    else
      change.listingBggId = Number(
        listing.replace("bgg:", ""),
      )
  }
  if (cover !== currentCover) {
    change.coverBoxId =
      keptBoxes.find((box) => boxValue(box) === cover)
        ?.id ?? null
  }
  const isSavable =
    !isSaving &&
    name.trim() !== "" &&
    Object.keys(change).length > 0

  const save = async () => {
    if (!isSavable) return
    setIsSaving(true)
    try {
      await api(
        "POST",
        `/api/board-games/${encodeURIComponent(game.id)}/merge`,
        change,
      )
      setStatus(
        `Saved “${name.trim()}”. The next sync keeps it.`,
        "ok",
      )
      onSaved()
    } catch (error) {
      setStatus(
        `Could not save that: ${(error as Error).message}`,
        "err",
      )
      setIsSaving(false)
    }
  }

  return (
    <Modal
      footer={
        <>
          <span className="spacer" />
          <Button
            appearance="outline"
            intent="neutral"
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            id="merge-save"
            intent="accent"
            isDisabled={!isSavable}
            type="submit"
          >
            Save
          </Button>
        </>
      }
      id="mergemodal"
      isOpen
      onClose={onClose}
      onSubmit={() => void save()}
      title={`Merge: ${game.name}`}
      titleId="mergemodal-title"
    >
      <Field
        autoComplete="off"
        className="mergename"
        id="merge-name"
        label="Name"
        onChange={(event) =>
          setName(event.currentTarget.value)
        }
        value={name}
      >
        <input />
      </Field>

      <section className="mergesec" id="merge-boxes">
        <h4>Boxes in this game</h4>
        {game.boxes.length === 0 ? (
          <p className="subhint">
            No box is recorded for this game.
          </p>
        ) : (
          <ul className="mergerows">
            {game.boxes.map((box) => {
              const isSplit = splitLabels.includes(
                box.label,
              )
              return (
                <li
                  className="mergerow"
                  data-split={isSplit || undefined}
                  key={box.id}
                >
                  <span className="mergerowtext">
                    <span className="mergerowlabel">
                      {box.label}
                    </span>
                    {isSplit ? (
                      <span className="subhint">
                        {notes.get(box.label)}
                      </span>
                    ) : null}
                  </span>
                  <Button
                    appearance="outline"
                    aria-label={`${isSplit ? "Keep" : "Split out"}: ${box.label}`}
                    intent="neutral"
                    // A game keeps at least one box.
                    isDisabled={
                      !isSplit && keptLabels.size === 1
                    }
                    onClick={() =>
                      isSplit
                        ? keepBox(box.label)
                        : setSplitLabels((previous) => [
                            ...previous,
                            box.label,
                          ])
                    }
                    size="sm"
                  >
                    {isSplit ? (
                      <Undo2 aria-hidden="true" size={14} />
                    ) : (
                      <Split aria-hidden="true" size={14} />
                    )}
                    {isSplit ? "Keep" : "Split out"}
                  </Button>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <section className="mergesec" id="merge-add">
        <h4>Add games</h4>
        <p className="subhint">
          Their boxes, plays, tags, and who knows the rules
          move here. Split a box out later to undo it.
        </p>
        <Combobox
          emptyLabel="No game by that name"
          isMultiple
          isVisible={picker.isVisible}
          onDismiss={() => {
            // After this key press, not during it. The modal hears the same Escape next, and with
            // the list already closed it would close too, with every unsaved change in it.
            setTimeout(picker.hide)
          }}
          onSelect={(id) =>
            setFromIds((previous) =>
              previous.includes(id)
                ? previous.filter((one) => one !== id)
                : [...previous, id],
            )
          }
          options={games
            .filter(
              (other) =>
                other.id !== game.id &&
                !other.isExcluded &&
                // A game with no box could never be split out again, so the server refuses it.
                other.boxLabels.length > 0,
            )
            .map((other) => ({
              label: other.name,
              value: other.id,
            }))}
          placeholder="Type part of a name"
          selectedValue={fromIds}
          trigger={
            <Button
              appearance="outline"
              id="merge-add-games"
              intent="neutral"
              onClick={picker.toggle}
              size="sm"
            >
              <Plus aria-hidden="true" size={14} />
              Choose games
            </Button>
          }
        />
        {fromIds.length > 0 ? (
          <p className="subhint">
            To use one of their boxes as the listing or the
            cover, save first and open this again.
          </p>
        ) : null}
      </section>

      <section className="mergesec" id="merge-listing">
        <h4>Listing</h4>
        <p className="subhint">
          The BoardGameGeek page this game uses.
        </p>
        {listing === null ? null : (
          <RadioGroup
            items={listings}
            key={`${splitLabels.join("|")}:${listingSeed}`}
            label="Listing"
            onChange={(value) => {
              if (value) setChosenListing(value)
            }}
            selectedValue={listing}
          />
        )}
        <ListingSearch
          isSearchAvailable={isListingSearchAvailable}
          onChoose={(found) => {
            // One of the boxes may already carry it, and then the box is the listing.
            const carriers = keptBoxes.filter(
              (box) => box.bggId === found.bggId,
            )
            const box =
              carriers.find((one) => one === currentBox) ??
              carriers[0]
            if (box) chooseBox(box)
            else {
              setFoundListing(found)
              setChosenListing(listingValue(found.bggId))
            }
            setListingSeed((previous) => previous + 1)
          }}
        />
      </section>

      <section className="mergesec" id="merge-cover">
        <h4>Cover</h4>
        <RadioGroup
          items={covers}
          itemShape="tile"
          key={splitLabels.join("|")}
          label="Cover"
          minTileInlineSize={200}
          onChange={(value) => {
            if (value) setChosenCover(value)
          }}
          selectedValue={cover}
        />
      </section>
    </Modal>
  )
}
