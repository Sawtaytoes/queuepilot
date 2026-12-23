import { type RefObject, useEffect } from "react"
import { defined } from "../../../shared/defined"

import { api } from "../lib/api"
import { flipMove } from "../lib/flip"
import {
  findVerticalScrollRegion,
  scrollRegionBounds,
  scrollRegionBy,
} from "../lib/verticalScrollRegion"
import { busy } from "../state/busy"
import { refreshData } from "../state/live"
import {
  bumpRevision,
  getState,
  load,
  setStatus,
} from "../state/store"

/**
 * The two Home gestures, both on the shelves container:
 *
 * 1. **Shelf reorder** — drag the ≡ handle vertically to reorder whole queues.
 * 2. **Poster drag** — reorder WITHIN a shelf, or drop onto another shelf to MOVE
 *    the title between queues. The hovered shelf highlights and the tile inserts at
 *    the horizontally-nearest slot.
 *
 * Both use the same press model as the grid (mouse: past threshold = drag; touch:
 * ~200 ms long-press arms, so a swipe still scrolls), both auto-scroll the page near
 * its edges so a shelf or a poster can travel further than one screen, and both are
 * transform-only + single-node `insertBefore` for the reason `useGridDrag` documents
 * at length.
 *
 * Two React-specific details:
 *
 * - The dragged node is restored to where React last rendered it before any state
 *   update, so React reorders from a DOM it believes.
 * - The empty-shelf placeholder is **hidden, not removed**. The vanilla code did
 *   `target.querySelector('.empty')?.remove()` when dropping into an empty queue;
 *   removing a React-owned node makes React's next commit throw `NotFoundError` on
 *   `removeChild`. Hiding it looks identical and leaves the tree intact.
 */

const DRAG_THRESHOLD = 6

type ShelfDrag = {
  shelf: HTMLElement
  nextSibling: ChildNode | null
}

type HomePress = {
  card: HTMLElement
  fromSet: string
  x: number
  y: number
  type: string
  isDragging: boolean
  isArmed: boolean
  holdTimer?: ReturnType<typeof setTimeout>
  parent: HTMLElement | null
  nextSibling: ChildNode | null
  hiddenEmpty: HTMLElement | null
}

export function useHomeDrags(
  shelvesRef: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    const maybeShelves = shelvesRef.current

    if (!maybeShelves) return

    // Typed, not narrowed: the drag handlers below are function declarations, and TypeScript
    // does not carry a narrowing into a hoisted function.
    const shelvesEl: HTMLElement = maybeShelves

    const scrollRegion = findVerticalScrollRegion(shelvesEl)

    const autoScroll = (pointerY: number, edge: number) => {
      const { bottom, top } =
        scrollRegionBounds(scrollRegion)

      if (pointerY < top + edge)
        scrollRegionBy(scrollRegion, -24)
      else if (pointerY > bottom - edge)
        scrollRegionBy(scrollRegion, 24)
    }

    // --- shelf (queue) reorder: drag the ≡ handle vertically ------------------ //
    let shelfDrag: ShelfDrag | null = null

    function onShelfMove(event: PointerEvent) {
      if (!shelfDrag) return

      event.preventDefault()

      // Dragging near the scroll-region edge moves it so a shelf can travel
      // further than one screen (collapse-all also makes long hauls easy).
      autoScroll(event.clientY, 80)

      const others = [
        ...shelvesEl.querySelectorAll<HTMLElement>(
          ".queue-family:not(.dragging)",
        ),
      ].filter((shelf) => !shelf.hidden)

      if (!others.length) return

      let best: HTMLElement | null = null
      let bestDist = Infinity
      let isAfter = false

      for (const other of others) {
        const rect = other.getBoundingClientRect()
        const cy = rect.top + rect.height / 2
        const cx = rect.left + rect.width / 2
        // Grid rows can share a Y coordinate. Choose the nearest card in both axes.
        const distance = Math.hypot(
          event.clientX - cx,
          event.clientY - cy,
        )

        if (distance < bestDist) {
          bestDist = distance
          best = other
          isAfter =
            event.clientY > rect.bottom ||
            (event.clientY >= rect.top &&
              event.clientX > cx)
        }
      }

      if (!best) return

      const ref = isAfter ? best.nextElementSibling : best

      if (
        ref === shelfDrag.shelf ||
        ref === shelfDrag.shelf.nextElementSibling
      ) {
        return
      }

      const { shelf } = shelfDrag

      flipMove(
        others,
        () => shelvesEl.insertBefore(shelf, ref),
        shelf,
      )
    }

    async function onShelfUp() {
      if (!shelfDrag) return

      const { nextSibling, shelf } = shelfDrag

      shelfDrag = null
      busy.shelfDrag = false
      window.removeEventListener("pointermove", onShelfMove)
      window.removeEventListener("pointerup", onShelfUp)
      window.removeEventListener("pointercancel", onShelfUp)
      shelf.classList.remove("dragging")
      document.body.classList.remove("sdrag")

      const domOrder = [
        ...shelvesEl.querySelectorAll<HTMLElement>(
          ".shelf",
        ),
      ].map((shelfEl) =>
        defined(shelfEl.dataset.set, "a shelf's data-set"),
      )

      shelvesEl.insertBefore(shelf, nextSibling)

      const data = getState().data

      if (!data) return

      // Rotation channels are not shelves, so they keep their spot at the end.
      const rest = data.order.filter(
        (id) => !domOrder.includes(id),
      )
      const next = [...domOrder, ...rest]

      data.order = next
      bumpRevision()
      setStatus("Saving queue order…")

      try {
        await api("PATCH", "/api/sets-order", { ids: next })

        // Re-assert the order we just persisted. The PATCH rewrites sets.yaml,
        // which pings SSE — and a `liveRefresh` whose GET was issued BEFORE that
        // write completes lands afterwards carrying the OLD order and silently
        // reverts the shelves. (The poster drag has no such window: it refetches
        // after its write instead of writing the order locally.)
        const live = getState().data

        if (live) {
          live.order = next
          bumpRevision()
        }

        setStatus("Queue order saved", "ok")
      } catch (error) {
        setStatus(
          `Reorder failed: ${(error as Error).message}`,
          "err",
        )
        await load()
      }
    }

    const onShelfHandleDown = (event: PointerEvent) => {
      const handle = (event.target as HTMLElement).closest(
        ".shelfdrag",
      )

      if (!handle) return

      const shelf =
        handle.closest<HTMLElement>(".queue-family")

      if (!shelf) return

      event.preventDefault()
      shelfDrag = { nextSibling: shelf.nextSibling, shelf }
      busy.shelfDrag = true
      shelf.classList.add("dragging")
      document.body.classList.add("sdrag") // enables the sibling glide transition
      window.addEventListener("pointermove", onShelfMove, {
        passive: false,
      })
      window.addEventListener("pointerup", onShelfUp)
      window.addEventListener("pointercancel", onShelfUp)
    }

    // --- Home poster drag: reorder WITHIN + move BETWEEN shelves --------------- //
    let hpress: HomePress | null = null

    // `.filtered` is excluded as a DROP TARGET as well as a drag source: a filtered queue
    // shows a SUBSET of its parent, so the key order a drop would send names only what it can
    // see and every entry it cannot would be swept to the end of the PARENT's queue. The
    // server refuses those three writes for the same reason (`filteredQueues.ts`); this is
    // what stops the drag from being offered in the first place.
    const stripsOnScreen = () => [
      ...shelvesEl.querySelectorAll<HTMLElement>(
        ".shelf:not(.collapsed):not([hidden]):not(.filtered) .strip",
      ),
    ]

    const beginHomeDrag = () => {
      if (!hpress) return

      hpress.isDragging = true
      // An attribute, because React rewrites the tile's class (see `useGridDrag`).
      hpress.card.dataset.dragging = "true"
      document.body.classList.add("hdrag") // disables strip snap/smooth while dragging
    }

    const clearDropTargets = () => {
      shelvesEl
        .querySelectorAll(".shelf.drop-target")
        .forEach((shelf) => {
          shelf.classList.remove("drop-target")
        })
    }

    const endHomePress = () => {
      if (hpress?.holdTimer) clearTimeout(hpress.holdTimer)

      document.body.classList.remove("hdrag")
      window.removeEventListener("pointermove", onHomeMove)
      window.removeEventListener("pointerup", onHomeUp)
      window.removeEventListener("pointercancel", onHomeUp)
      hpress = null
      busy.homePress = false
    }

    /** End a press that will not drop. The same as `abandonPress` in `useGridDrag`. */
    const abandonHomePress = () => {
      if (hpress?.isDragging) {
        const { card, hiddenEmpty, nextSibling, parent } =
          hpress

        delete card.dataset.dragging
        parent?.insertBefore(
          card,
          nextSibling?.parentNode === parent
            ? nextSibling
            : null,
        )
        if (hiddenEmpty) hiddenEmpty.style.display = ""
        clearDropTargets()
      }

      endHomePress()
    }

    function onHomeMove(event: PointerEvent) {
      if (!hpress) return

      if (!hpress.isDragging) {
        const isFar =
          Math.hypot(
            event.clientX - hpress.x,
            event.clientY - hpress.y,
          ) > DRAG_THRESHOLD

        if (hpress.type === "touch") {
          if (!hpress.isArmed) {
            // A swipe, not a drag — let the browser scroll.
            if (isFar) endHomePress()

            return
          }
        } else if (isFar) {
          beginHomeDrag()
        } else {
          return
        }

        if (!hpress.isDragging) return
      }

      event.preventDefault()

      // Page auto-scroll for cross-shelf hauls.
      autoScroll(event.clientY, 90)

      // Match both axes: neighboring cards can have strips at the same Y.
      // Keep vertical slack for the gap between a strip and its caption.
      let target: HTMLElement | null = null

      for (const strip of stripsOnScreen()) {
        const rect = defined(
          strip.closest(".strip-wrap"),
          "a strip's .strip-wrap",
        ).getBoundingClientRect()

        if (
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top - 14 &&
          event.clientY <= rect.bottom + 14
        ) {
          target = strip

          break
        }
      }

      clearDropTargets()

      if (!target) return

      defined(
        target.closest(".shelf"),
        "a strip's .shelf",
      ).classList.add("drop-target")

      // Strip auto-scroll near its left/right edge.
      const wr = defined(
        target.closest(".strip-wrap"),
        "a strip's .strip-wrap",
      ).getBoundingClientRect()

      if (event.clientX < wr.left + 70)
        target.scrollBy({ behavior: "auto", left: -18 })
      else if (event.clientX > wr.right - 70) {
        target.scrollBy({ behavior: "auto", left: 18 })
      }

      // Dropping into an empty queue: hide the placeholder rather than removing it
      // (see the header comment).
      const empty =
        target.querySelector<HTMLElement>(".empty")

      if (empty && empty !== hpress.hiddenEmpty) {
        empty.style.display = "none"
        hpress.hiddenEmpty = empty
      }

      const tiles = [
        ...target.querySelectorAll<HTMLElement>(
          "li.tile:not([data-dragging])",
        ),
      ]

      if (!tiles.length) {
        target.appendChild(hpress.card)

        return
      }

      let best: HTMLElement | null = null
      let bestDist = Infinity
      let isAfter = false

      for (const tile of tiles) {
        const rect = tile.getBoundingClientRect()
        const cx = rect.left + rect.width / 2
        const distance = Math.abs(event.clientX - cx)

        if (distance < bestDist) {
          bestDist = distance
          best = tile
          isAfter = event.clientX > cx
        }
      }

      if (!best) return

      const ref = isAfter ? best.nextElementSibling : best

      if (ref === hpress.card) return
      // Already there.
      if (
        hpress.card.parentNode === target &&
        ref === hpress.card.nextElementSibling
      ) {
        return
      }

      const dropStrip = target
      const { card } = hpress

      flipMove(
        tiles,
        () => dropStrip.insertBefore(card, ref),
        card,
      )
    }

    async function onHomeUp() {
      if (!hpress) return

      const {
        card,
        fromSet,
        hiddenEmpty,
        isDragging,
        nextSibling,
        parent,
      } = hpress

      endHomePress()
      clearDropTargets()

      if (hiddenEmpty) hiddenEmpty.style.display = ""

      if (!isDragging) return // a plain tap on a Home poster does nothing

      delete card.dataset.dragging

      const strip = card.closest<HTMLElement>(".strip")

      if (!strip) return

      const toSet = defined(
        strip.closest<HTMLElement>(".shelf")?.dataset.set,
        "the drop strip's shelf data-set",
      )
      const keys = [
        ...strip.querySelectorAll<HTMLElement>("li.tile"),
      ].map((li) =>
        defined(li.dataset.key, "a tile's data-key"),
      )

      // Hand the DOM back to React before the optimistic state update.
      parent?.insertBefore(card, nextSibling)

      const data = getState().data

      if (!data) return

      const from = data.sets[fromSet]
      const to = data.sets[toSet]

      setStatus("Saving…")

      try {
        if (toSet === fromSet) {
          if (to) {
            const byKey = new Map(
              to.items.map((it) => [it.key, it]),
            )

            to.items = keys.flatMap((key) => {
              const item = byKey.get(key)

              return item ? [item] : []
            })
            bumpRevision()
          }

          await api("PATCH", `/api/queues/${toSet}/order`, {
            keys,
          })
          setStatus("Order saved", "ok")
        } else {
          const key = defined(
            card.dataset.key,
            "the dragged tile's data-key",
          )
          const moved = from?.items.find(
            (it) => it.key === key,
          )

          if (from && to && moved) {
            from.items = from.items.filter(
              (it) => it.key !== key,
            )

            const byKey = new Map(
              [...to.items, moved].map((it) => [
                it.key,
                it,
              ]),
            )

            to.items = keys.flatMap((key) => {
              const item = byKey.get(key)

              return item ? [item] : []
            })
            bumpRevision()
          }

          await api("PATCH", "/api/queues/move", {
            fromSet,
            key,
            toKeys: keys,
            toSet,
          })
          setStatus(
            `Moved to ${defined(data.sets[toSet], `queue ${toSet}`).label}`,
            "ok",
          )
        }

        // Freshen counts/order quietly; keeps the page where it is.
        refreshData()
      } catch (error) {
        setStatus(
          `Save failed: ${(error as Error).message}`,
          "err",
        )
        await load()
      }
    }

    const onPosterDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement

      if (target.closest(".priority-position")) return

      // Posters only — headers/captions do their own thing.
      if (!target.closest(".thumb")) return

      const card = target.closest<HTMLElement>("li.tile")

      if (!card?.closest(".strip")) return

      // See `stripsOnScreen`: a filtered queue cannot express an order for its parent.
      if (card.closest(".shelf.filtered")) return

      if (event.pointerType !== "touch")
        event.preventDefault()

      hpress = {
        card,
        fromSet: defined(
          card.dataset.set,
          "a Home tile's data-set",
        ),
        hiddenEmpty: null,
        isArmed: event.pointerType !== "touch",
        isDragging: false,
        nextSibling: card.nextSibling,
        parent: card.parentElement,
        type: event.pointerType,
        x: event.clientX,
        y: event.clientY,
      }
      busy.homePress = true

      if (event.pointerType === "touch") {
        hpress.holdTimer = setTimeout(() => {
          if (hpress) {
            hpress.isArmed = true
            beginHomeDrag()
          }
        }, 200)
      }

      window.addEventListener("pointermove", onHomeMove, {
        passive: false,
      })
      window.addEventListener("pointerup", onHomeUp)
      window.addEventListener("pointercancel", onHomeUp)
    }

    const onDragStart = (event: Event) =>
      event.preventDefault() // no native image drags
    // A touch long-press arms the drag, but that same press fires the browser's
    // native context menu over a poster and steals the gesture — suppress it there.
    const onContextMenu = (event: MouseEvent) => {
      if ((event.target as HTMLElement).closest(".thumb"))
        event.preventDefault()
    }
    // Once a touch drag is armed, stop the browser's native panning
    // (preventDefault on touchmove is what actually blocks scrolling — pointer
    // events alone can't).
    const onTouchMove = (event: TouchEvent) => {
      if (hpress?.isDragging) event.preventDefault()
    }

    shelvesEl.addEventListener(
      "pointerdown",
      onShelfHandleDown,
    )
    shelvesEl.addEventListener("pointerdown", onPosterDown)
    shelvesEl.addEventListener("dragstart", onDragStart)
    shelvesEl.addEventListener("contextmenu", onContextMenu)
    shelvesEl.addEventListener("touchmove", onTouchMove, {
      passive: false,
    })

    return () => {
      shelvesEl.removeEventListener(
        "pointerdown",
        onShelfHandleDown,
      )
      shelvesEl.removeEventListener(
        "pointerdown",
        onPosterDown,
      )
      shelvesEl.removeEventListener(
        "dragstart",
        onDragStart,
      )
      shelvesEl.removeEventListener(
        "contextmenu",
        onContextMenu,
      )
      shelvesEl.removeEventListener(
        "touchmove",
        onTouchMove,
      )
      abandonHomePress()
    }
  }, [shelvesRef])
}
