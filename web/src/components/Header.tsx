import {
  Button,
  ButtonLink,
  ColorSchemeSwitcher,
  IconButton,
  Header as PageFrameHeader,
  ProgressBar,
} from "@charcuterie/ui"
import { ArrowLeft, Redo2, Undo2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"

/** Which header popover is open. Only one at a time, mux-magic's `PageHeader` model:
 * a left "nav" menu (back / rename) and a right "actions" menu (undo / redo / scheme).
 * These are the MOBILE mechanism — on desktop the same controls sit inline on the bar
 * and the toggles are `display:none`. */
type OpenMenu = "actions" | null

import { api } from "../lib/api"
import { queryClient } from "../lib/queryClient"
import { busy } from "../state/busy"
import { refreshData } from "../state/live"
import {
  bumpRevision,
  getState,
  refreshHistoryButtons,
  refreshHistorySnapshot,
  setStatus,
  useStore,
} from "../state/store"
import { MoreIcon } from "./MoreIcon"
import { PencilIcon } from "./PencilIcon"
import { RedoIcon } from "./RedoIcon"
import { schemeIcons } from "./SchemeIcons"
import { Tip } from "./Tip"
import { UndoIcon } from "./UndoIcon"

/**
 * The sticky header: back, the heading (which is also the rename field), the status
 * toast, undo/redo, and the desktop slot the Home toolbar mounts into.
 *
 * **The heading IS the rename control.** A pen sits beside it and clicking either
 * turns the `<h1>` into an input prefilled with the label; Enter/blur PATCHes
 * `{label}`, Esc cancels. The id is immutable, so this only ever changes the
 * display label — an NFC card pointed at the set keeps working
 * (decision `2026-07-21-sets-registry-immutable-ids`).
 *
 * While the input is up, `busy.headingEdit` blocks the live refresh: a repaint
 * mid-rename would throw the typed text away.
 */

type Props = {
  heading: string
  sub: string
  isSubHidden: boolean
  back: { target: string; label: string } | null
  /** The set whose label the heading edits, or null. */
  editableSetId: string | null
  navigation?: React.ReactNode
  children?: React.ReactNode
}

export function Header({
  back,
  children,
  editableSetId,
  heading,
  isSubHidden,
  navigation,
  sub,
}: Props) {
  const { history, isRevalidating, status } = useStore()
  const [isEditing, setIsEditing] = useState(false)
  const [draft, setDraft] = useState("")
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null)
  const settledRef = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const headerRef = useRef<HTMLElement>(null)

  // F4: publish the header's MEASURED height to `--header-h`, replacing the hardcoded 90px
  // that `#chfilters`'s sticky `top` and the (missing) scroll offsets assumed. The header
  // grows when the toolbar wraps, so a constant was always going to be wrong for someone;
  // this self-corrects. A ResizeObserver is the right tool — it fires on the wrap, not just
  // on a viewport resize.
  useEffect(() => {
    const el = headerRef.current

    if (!el) return

    const ro = new ResizeObserver(([entry]) => {
      document.documentElement.style.setProperty(
        "--header-h",
        `${entry.contentRect.height}px`,
      )
    })

    ro.observe(el)

    return () => ro.disconnect()
  }, [])

  // Leaving the view (or losing the editable set) must not strand the input.
  useEffect(() => {
    if (!editableSetId && isEditing) {
      setIsEditing(false)
      busy.headingEdit = false
    }
  }, [editableSetId, isEditing])

  useEffect(() => {
    if (!isEditing) return

    inputRef.current?.focus()
    inputRef.current?.select()
  }, [isEditing])

  // The two header popovers are a dismissable layer: a click anywhere outside a
  // toggle or an open panel closes it, and Escape closes the topmost. Same shape as
  // mux-magic's `PageHeader` — a document listener, not a per-node handler, because
  // "click-away dismisses the layer" is not a property of any one node inside it.
  useEffect(() => {
    if (!openMenu) return

    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null

      if (target?.closest(".menu-toggle, .hmenu")) return

      setOpenMenu(null)
    }

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenu(null)
    }

    document.addEventListener("mousedown", onDown)
    document.addEventListener("keydown", onKey)

    return () => {
      document.removeEventListener("mousedown", onDown)
      document.removeEventListener("keydown", onKey)
    }
  }, [openMenu])

  const begin = () => {
    if (!editableSetId || isEditing) return

    settledRef.current = false
    setDraft(
      getState().data?.sets[editableSetId]?.label ??
        heading,
    )
    setIsEditing(true)
    busy.headingEdit = true
  }

  const finish = async (isSaving: boolean) => {
    if (settledRef.current) return

    settledRef.current = true
    setIsEditing(false)
    busy.headingEdit = false

    const value = draft.trim()
    const before = editableSetId
      ? getState().data?.sets[editableSetId]?.label
      : undefined

    if (
      !isSaving ||
      !value ||
      !editableSetId ||
      value === before
    )
      return

    setStatus("Renaming…")

    try {
      await api("PATCH", `/api/sets/${editableSetId}`, {
        label: value,
      })

      const set = getState().data?.sets[editableSetId]

      if (set) {
        set.label = value
        bumpRevision()
      }

      setStatus("Renamed", "ok")
    } catch (error) {
      setStatus(
        `Rename failed: ${(error as Error).message}`,
        "err",
      )
    }
  }

  const runHistory = async (dir: "undo" | "redo") => {
    setStatus(dir === "undo" ? "Undoing…" : "Redoing…")

    try {
      const out = await api<{
        // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
        ok?: boolean
        error?: string
      }>("POST", `/api/${dir}`)

      if (!out.ok) throw new Error(out.error)

      // Undo restores the whole store, not only queues.yaml. Repaint the store-backed shelf,
      // registry and people slices before the slower provider-backed refresh, and invalidate any
      // route-local server queries that may also describe the restored rows.
      await refreshHistorySnapshot()
      void queryClient.invalidateQueries()
      setStatus(dir === "undo" ? "Undone" : "Redone", "ok")
      // The file write pings SSE too. Resolve the lightweight snapshot's tiles immediately rather
      // than waiting for that event, which may already have fired while undo was writing.
      refreshData()
      void refreshHistoryButtons()
    } catch (error) {
      setStatus(
        `${dir} failed: ${(error as Error).message}`,
        "err",
      )
    }
  }

  return (
    <PageFrameHeader id="apphead" ref={headerRef}>
      <div className="app-header-content">
        <div className="bar">
          {navigation}
          {/* "‹ Play" goes to a page, so it is a link too — same reasoning as the landing rows.
            `href` falls back to `/` only while `hidden`, since an anchor with no href is not
            focusable and would silently drop out of the tab order the moment `back` is null.
            A `ButtonLink` rather than a router `Link` in a borrowed skin: it is still an
            `<a href>` (middle-click, ⌘-click, "copy link address") and it still routes,
            because `main.tsx` injects react-router into the link seam. */}
          <ButtonLink
            appearance="outline"
            hidden={!back}
            href={back?.target ?? "/"}
            iconStart={
              <ArrowLeft
                aria-hidden="true"
                size={15}
                strokeWidth={2}
              />
            }
            id="back"
            intent="neutral"
          >
            {(back?.label ?? "All queues").replace(
              /^[←‹]\s*/,
              "",
            )}
          </ButtonLink>
          {/* The heading's text is a BUTTON when the queue can be renamed, so the click that
              starts a rename lands on a control rather than on a bare `<h1>`. It fills the
              heading (see `#heading .heading-rename` in app.css), so a click anywhere on the
              heading still starts the rename and nothing on screen moves. It is a tab stop
              too: the Narrow View hides the Rename pen, so there the heading is the only way
              to rename from the keyboard. */}
          <h1 id="heading">
            {isEditing ? (
              <input
                id="headingedit"
                maxLength={60}
                onBlur={() => void finish(true)}
                onChange={(event) =>
                  setDraft(event.target.value)
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault()
                    void finish(true)
                  } else if (event.key === "Escape") {
                    event.preventDefault()
                    void finish(false)
                  }
                }}
                ref={inputRef}
                type="text"
                value={draft}
              />
            ) : editableSetId ? (
              <button
                className="heading-rename"
                onClick={begin}
                type="button"
              >
                {heading}
              </button>
            ) : (
              heading
            )}
          </h1>
          <Tip label="Rename">
            <IconButton
              appearance="outline"
              className="namepen"
              hidden={!editableSetId}
              id="editname"
              intent="neutral"
              label="Rename"
              onClick={begin}
            >
              <PencilIcon />
            </IconButton>
          </Tip>
          {/* The desktop chrome cluster: undo / redo / scheme / the Home toolbar slot,
            pushed right with `margin-left: auto`. The h1 has `flex:1; min-width:0` and
            ellipsises, so it yields to this width. In the Narrow View the whole cluster is
            `display:none` and the right popover below mirrors it — the header is far too
            tight in the Narrow View to carry it inline (that was the 300px-tall header bug). */}
          <div className="chrome">
            {/* Charcuterie `IconButton`s, and this pair is the component's OWN worked example:
              its docstring names "plex-channels renders raw glyphs (`↶`, `↷`, `▶`, `⚙`, `≡`)
              straight into a `<button>`" as the reason it exists. `label` is required and
              becomes the `aria-label`, so the name cannot go missing the way it can on a
              hand-rolled one — and the glyph stops being the accessible name.

              `.ghost` is Charcuterie's `outline`; `disabled` becomes `isDisabled`, which is
              the prop `ButtonProps` deliberately keeps instead of the native one.
              (decision `2026-08-21-a-component-configured-by-props-not-a-borrowed-class`) */}
            <Tip label="Undo last change">
              <IconButton
                appearance="outline"
                id="undo"
                intent="neutral"
                isDisabled={!history.undo}
                label="Undo last change"
                onClick={() => void runHistory("undo")}
              >
                <UndoIcon />
              </IconButton>
            </Tip>
            <Tip label="Redo">
              <IconButton
                appearance="outline"
                id="redo"
                intent="neutral"
                isDisabled={!history.redo}
                label="Redo"
                onClick={() => void runHistory("redo")}
              >
                <RedoIcon />
              </IconButton>
            </Tip>
            {/* Follows the OS light/dark scheme; cycles light → dark → system, persists
              the pick to localStorage (`charcuterie-scheme`) and writes `data-scheme`
              on `<html>`. */}
            <ColorSchemeSwitcher icons={schemeIcons} />
            <div id="gslot-wide">{children}</div>
          </div>

          {/* Narrow-View-only right toggle → the actions popover. */}
          <IconButton
            appearance="outline"
            aria-expanded={openMenu === "actions"}
            aria-haspopup="menu"
            className="menu-toggle"
            id="menu-actions"
            intent="neutral"
            label="Actions menu"
            onClick={() =>
              setOpenMenu((currentMenu) =>
                currentMenu === "actions"
                  ? null
                  : "actions",
              )
            }
          >
            <MoreIcon />
          </IconButton>

          {/* RIGHT popover (actions) — the Narrow View mirror of `.chrome`. Undo/redo here carry
            no id: the canonical `#undo`/`#redo` live inline in `.chrome` (the e2e suite
            clicks those at desktop width), and duplicate ids would be invalid. */}
          <div
            aria-hidden={openMenu !== "actions"}
            className={`hmenu hmenu-right${openMenu === "actions" ? " open" : ""}`}
            role="menu"
          >
            <Button
              appearance="outline"
              className="hmenu-item"
              iconStart={
                <Undo2
                  aria-hidden="true"
                  size={15}
                  strokeWidth={2}
                />
              }
              intent="neutral"
              isDisabled={!history.undo}
              isFullWidth
              onClick={() => {
                setOpenMenu(null)
                void runHistory("undo")
              }}
              role="menuitem"
            >
              Undo
            </Button>
            <Button
              appearance="outline"
              className="hmenu-item"
              iconStart={
                <Redo2
                  aria-hidden="true"
                  size={15}
                  strokeWidth={2}
                />
              }
              intent="neutral"
              isDisabled={!history.redo}
              isFullWidth
              onClick={() => {
                setOpenMenu(null)
                void runHistory("redo")
              }}
              role="menuitem"
            >
              Redo
            </Button>
            <div className="hmenu-scheme">
              <ColorSchemeSwitcher icons={schemeIcons} />
            </div>
          </div>
        </div>

        {/* The info line: the sub help/now-playing text, and the status toast beside it.
          `#status` used to sit on the `.bar` pinned to `width: 9ch`, so a real message
          ("Play failed on … Connection refused") wrapped into a ~12-line column that
          forced the header ~300px tall. Here it shares the full-width row with `#sub`,
          each on ONE ellipsised line (full text on hover via a `Tooltip`), so the header
          height is stable no matter the message. Kept as two elements so `#sub` always
          carries its own text (queues-page-test reads it) independent of any active toast. */}
        <div className="infoline">
          <p className="sub" hidden={isSubHidden} id="sub">
            {sub}
          </p>
          <Tip label={status.msg}>
            <span
              id="status"
              style={{
                color:
                  status.kind === "err"
                    ? "var(--color-intent-danger-content)"
                    : status.kind === "ok"
                      ? "var(--color-intent-success-content)"
                      : "var(--color-content-muted)",
              }}
            >
              {status.msg}
            </span>
          </Tip>
        </div>
        {/* PHASE 3 in progress: the page is painted from cache and the providers are being
          re-read behind it. A line at the top edge of the header rather than a chip beside
          the title, because the tiles that are about to change are BELOW it and at every
          scroll position — the owner asked to be told before they move, not after.

          Charcuterie's `ProgressBar`, indeterminate: the pass has no measurable progress (it
          is one request that either lands or does not), and an empty determinate bar reads as
          stalled. It is REMOVED from the DOM rather than hidden, so there is no permanent
          rule under the header that a later layout change has to work around. */}
        {isRevalidating ? (
          <ProgressBar
            id="revalidating"
            intent="accent"
            isIndeterminate
            label="Checking Plex and Kavita for changes"
            size="sm"
          />
        ) : null}
      </div>
    </PageFrameHeader>
  )
}
