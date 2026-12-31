import { Button } from "@charcuterie/ui"
import { ChevronDown, Play } from "lucide-react"
import { useState } from "react"
import { defined } from "../../../shared/defined"
import { api } from "../lib/api"
import { normalizeProductKind } from "../lib/kind"
import { queuePeopleLabel } from "../lib/people"
import { openPlayMenu } from "../state/overlays"
import { usePeople } from "../state/people"
import { settleLanes } from "../state/queueEntry"
import {
  clearSelection,
  useSelected,
} from "../state/selection"
import {
  curatedIds,
  load,
  setStatus,
  useStore,
} from "../state/store"
import { CountPicker } from "./CountPicker"
import { EPISODES_MAX, WEIGHT_MAX } from "./EntrySettings"
import { SelectListbox } from "./SelectListbox"

/**
 * The selection action bar — the settings you can apply to MANY entries at once, plus
 * "Move to `<queue>`" and Remove. Shown once at least one tile is selected.
 *
 * Editing in bulk is the point: a channel is dozens of entries, and "make these six 2x" or
 * "put every one of these back to the defaults" was previously six trips through a per-tile
 * dropdown. Each field is opt-in — a field left on "keep" is not sent, so applying a weight
 * never quietly rewrites the episode counts of the same selection.
 *
 * Moving between queues is multi-select, not drag: drag is for reordering WITHIN a
 * queue (decision `2026-07-20-queue-web-ui-ux-and-write-format`).
 *
 * The target list is the same FAMILY only — a queue's titles move to queues, a
 * channel's shows to channels. Mixing families would silently change an entry's
 * playback semantics from "top plays next" to "random rotation".
 *
 * ## Every control here is a Charcuterie component, configured by props
 *
 * `#selbar button { background: accent-solid; color: on-solid; border: none; … }` used
 * to paint every button in this bar, and it did two things wrong at once
 * (decision `2026-08-21-a-component-configured-by-props-not-a-borrowed-class`):
 *
 *  - **Apply was not emphasised.** It wore `primary`, but its old modal rule did not
 *    include this bar. The class did nothing, `#selbar button` caught it, and the one
 *    control that commits the edit painted exactly like Reset and Move beside it.
 *  - **It repainted the two `Picker` triggers**, which are `<button>`s. `app.css` is
 *    unlayered and Tailwind's utilities are in `@layer utilities`, so an id-scoped rule
 *    beats a component every time: both pickers came out solid indigo, against this
 *    repo's own rule that a picker trigger keeps `Picker`'s `outline`.
 *
 * So the skin rules are gone and each button says what it IS. `solid` is one per view —
 * Apply, because it is the thing you are meant to press — and `danger` is Remove, which
 * is the only destructive one. Everything else is `outline`.
 */

const KEEP = "keep"

export function SelectionBar({
  currentSet,
}: {
  currentSet: string | null
}) {
  const { data, reg } = useStore()
  const people = usePeople()
  const selected = useSelected()
  const [target, setTarget] = useState("")
  // `null` = "— keep —": the field is not part of this apply.
  const [episodes, setEpisodes] = useState<number | null>(
    null,
  )
  const [weight, setWeight] = useState<number | null>(null)
  const [batchStop, setBatchStop] = useState(KEEP)

  const picksSet = currentSet
    ? reg?.sets.find((set) => set.id === currentSet)
    : undefined
  const chapterDefault =
    (currentSet
      ? reg?.sets.find((set) => set.id === currentSet)
          ?.episodes
      : null) ?? 1
  /**
   * WHERE A SELECTION CAN MOVE: any other Picks queue.
   *
   * This used to ask whether the queue you are standing in is random-order and then offer
   * only its own half of the split — a random-lane queue could move entries to random-lane
   * queues, a priority-lane one to priority-lane ones. The split was the old
   * Curated-Pool-versus-Ordered-Queue taxonomy, and it made a move between two Picks queues
   * impossible for no reason a person could see. Both lanes exist inside EVERY Picks queue
   * now, so the destination queue's own `add_as` decides which lane the entry lands in
   * (decision `2026-08-26-a-picks-queue-lives-on-the-picks-screen-whichever-lane-it-defaults-to`).
   */
  const options = curatedIds(data).filter(
    (id) => id !== currentSet,
  )
  const value = options.includes(target)
    ? target
    : (options[0] ?? "")

  const count = selected.size
  // The single selected entry, when there is exactly one AND it is playable. Resolved-only
  // for the same reason the tile's ▶ is: an unresolved entry names nothing in the library,
  // so the start would fail after the device menu had already asked which TV.
  const only = (() => {
    if (count !== 1) return null

    const [sel] = selected.values()

    if (!sel) return null

    const item = data?.sets[sel.fromSet]?.items.find(
      (it) => it.key === sel.key,
    )

    return item?.resolved
      ? { ...sel, title: item.title }
      : null
  })()
  // A Picks queue is two lanes; a rules channel's members are one list. The Lane field is
  // rendered only for the first, so the bar never offers a promote where there is no lane
  // to promote into.
  const currentQueue = currentSet
    ? data?.sets[currentSet]
    : undefined
  const isPicks =
    Boolean(currentSet) &&
    normalizeProductKind(
      // The registry row first, the queues payload second — the same order `QueueView`
      // resolves the lane in, and for the same reason: the registry always carries an
      // effective `kind`.
      picksSet?.kind ?? currentQueue?.kind,
      picksSet?.source ?? currentQueue?.source,
    ) === "picks"
  const hasEdit =
    episodes !== null ||
    weight !== null ||
    batchStop !== KEEP

  /** One PATCH for the whole selection — see the route's comment for why not N. */
  const applyBulk = async (
    body: Record<string, unknown>,
    verb: string,
  ) => {
    const items = [...selected.values()].map(
      (selectedItem) => ({
        key: selectedItem.key,
        set: selectedItem.fromSet,
      }),
    )

    setStatus(`${verb}…`)

    try {
      const out = await api<{
        applied?: number
        failed?: unknown[]
      }>("PATCH", "/api/queues/bulk", { items, ...body })

      setStatus(
        `${verb} ${out.applied ?? 0} ${
          (out.applied ?? 0) === 1 ? "entry" : "entries"
        }`,
        "ok",
      )
      setEpisodes(null)
      setWeight(null)
      setBatchStop(KEEP)
      await load()

      // A lane change also settles the ORDER: the bulk route writes `placement` and nothing
      // else, so without this a promoted entry joins the Priority queue at its old file
      // position — arbitrary, because the pool it came from is displayed alphabetically.
      if (
        currentSet &&
        (body.placement === "priority" ||
          body.placement === "random")
      ) {
        await settleLanes(
          currentSet,
          items
            .filter((it) => it.set === currentSet)
            .map((it) => it.key),
          body.placement,
        )
      }
    } catch (error) {
      setStatus(
        `${verb} failed: ${(error as Error).message}`,
        "err",
      )
    }
  }

  return (
    <div hidden={count === 0} id="selbar">
      <span id="selcount">{`${count} selected`}</span>

      {/* Play, at the head of the bar — Plex puts ▶ first in its own selection bar, and this
          is the one action here that is about watching rather than editing. ONE entry only:
          a start is a single lineup on a single device, so "play these six" has no meaning
          the queue does not already have (that IS the queue). With more than one selected the
          button says so rather than vanishing, which would read as a missing feature. */}
      {only ? (
        <Button
          appearance="outline"
          iconEnd={
            <ChevronDown
              aria-hidden="true"
              size={14}
              strokeWidth={2}
            />
          }
          iconStart={
            <Play
              aria-hidden="true"
              fill="currentColor"
              size={14}
              strokeWidth={2}
            />
          }
          id="selplay"
          onClick={(event) =>
            openPlayMenu({
              anchor:
                event.currentTarget.getBoundingClientRect(),
              only: only.key,
              onlyLabel: only.title,
              setId: only.fromSet,
            })
          }
        >
          Play on
        </Button>
      ) : (
        <Button
          appearance="outline"
          iconStart={
            <Play
              aria-hidden="true"
              fill="currentColor"
              size={14}
              strokeWidth={2}
            />
          }
          id="selplay"
          isDisabled
        >
          Play — pick one
        </Button>
      )}

      {/* Lane changes are direct GROUP actions. The old Lane picker plus Apply performed
          this same bulk write, but hid the capability behind a generic settings form. The
          order settle below keeps the checked entries together and in their existing order. */}
      {isPicks ? (
        <div className="bulklane-actions">
          <Button
            appearance="outline"
            id="bulkpriority"
            intent="accent"
            onClick={() =>
              void applyBulk(
                { placement: "priority" },
                "Moved to Priority",
              )
            }
          >
            {`Move ${count} to Priority`}
          </Button>
          <Button
            appearance="outline"
            id="bulkrandom"
            intent="neutral"
            onClick={() =>
              void applyBulk(
                { placement: "random" },
                "Moved to Random pool",
              )
            }
          >
            {`Move ${count} to Random pool`}
          </Button>
        </div>
      ) : null}

      {/* --- the settings, applied together --- */}
      <div className="bulkfield">
        <span>Episodes</span>
        {episodes === null ? (
          <Button
            appearance="outline"
            intent="neutral"
            onClick={() => setEpisodes(chapterDefault)}
          >
            — keep —
          </Button>
        ) : (
          <CountPicker
            defaultValue={chapterDefault}
            label="Episodes for the selection"
            max={EPISODES_MAX}
            onChange={setEpisodes}
            value={episodes}
          />
        )}
      </div>
      <div className="bulkfield">
        <span>Weight</span>
        {weight === null ? (
          <Button
            appearance="outline"
            intent="neutral"
            onClick={() => setWeight(1)}
          >
            — keep —
          </Button>
        ) : (
          <CountPicker
            defaultValue={1}
            label="Weight for the selection"
            max={WEIGHT_MAX}
            onChange={setWeight}
            unit="x"
            value={weight}
          />
        )}
      </div>
      <div className="bulkfield">
        <span>Batch stops at</span>
        <SelectListbox
          id="bulkstop"
          label="Batch stops at"
          onChange={setBatchStop}
          options={[
            { label: "— keep —", value: KEEP },
            { label: "Follow the set", value: "" },
            { label: "End at season", value: "season" },
            { label: "End at show", value: "member" },
          ]}
          value={batchStop}
        />
      </div>
      {/* The one `solid` control in the bar. This is what `primary` was asking for and
          never got. */}
      <Button
        id="bulkapply"
        isDisabled={!hasEdit}
        onClick={() =>
          void applyBulk(
            {
              ...(episodes !== null ? { episodes } : {}),
              ...(weight !== null ? { weight } : {}),
              ...(batchStop !== KEEP
                ? { batch_stops_at: batchStop }
                : {}),
            },
            "Updated",
          )
        }
      >
        {`Apply to ${count}`}
      </Button>
      <Button
        appearance="outline"
        id="bulkreset"
        onClick={() =>
          void applyBulk({ reset: true }, "Reset")
        }
        title="Back to the queue default, 1x, follow the set, automatic start"
      >
        Reset to defaults
      </Button>

      {/* --- the existing move/remove actions --- */}
      <label>
        Move to
        {/* Keyed on the set being edited, not on `value`. The second writer here is
            the derivation above: `options` is "every sibling queue except this one",
            so navigating to a different queue silently rewrites both the option list
            and the fallback value with nobody having touched the control. Keying on
            `value` instead would remount on the user's own pick. */}
        <SelectListbox
          id="movetarget"
          key={currentSet}
          label="Move to"
          onChange={setTarget}
          // WHO each destination is for, as the option's trailing chip. Every queue's
          // displayed name is its ACTIVITY now, so a list of them reads "Movies & Shows,
          // Movies & Shows 2, Movies & Shows 3" and a move lands wherever you guessed
          // (owner, 2026-08-26). The badge is what the shelf says with faces.
          options={options.map((id) => ({
            badge: queuePeopleLabel(
              people.byQueue[id] ?? [],
              people.people,
              people.groups,
            ),
            label: defined(data?.sets[id], `queue ${id}`)
              .label,
            value: id,
          }))}
          value={value}
        />
      </label>
      <Button
        appearance="outline"
        id="movebtn"
        onClick={async () => {
          const items = [...selected.values()]

          setStatus("Moving…")

          try {
            await api("POST", "/api/queues/move-bulk", {
              items,
              toSet: value,
            })
            setStatus(
              `Moved ${items.length} to ${data?.sets[value]?.label ?? value}`,
              "ok",
            )
            clearSelection()
            await load()
          } catch (error) {
            setStatus(
              `Move failed: ${(error as Error).message}`,
              "err",
            )
          }
        }}
      >
        Move
      </Button>
      <Button
        id="rmbtn"
        intent="danger"
        onClick={async () => {
          const items = [...selected.values()]

          setStatus("Removing…")

          try {
            await api("POST", "/api/queues/remove-bulk", {
              items,
            })
            clearSelection()
            await load()
          } catch (error) {
            setStatus(
              `Remove failed: ${(error as Error).message}`,
              "err",
            )
          }
        }}
      >
        Remove
      </Button>
      <Button
        appearance="outline"
        id="clearsel"
        intent="neutral"
        onClick={clearSelection}
      >
        Clear
      </Button>
    </div>
  )
}
