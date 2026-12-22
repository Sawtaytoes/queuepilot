// Which of the fleet's four windows this run of a browser script opens.
//
// A script whose claim does not depend on the window opens `testWindow.page`, and CI runs it once
// in each window: `narrow` 384x824 (a phone, with touch), `tall` 1080x1920, `wide` 1920x1080 and
// `ultrawide` 3440x1440. `E2E_WINDOW` names the one for this run. The sizes are Charcuterie's own,
// read from the same factory the smoke suite uses, so the two cannot disagree. Which scripts run
// where, and why, is `docs/browser-test-windows.md`.
//
//   E2E_WINDOW=narrow server/node_modules/.bin/tsx e2e/tile-lane-test.ts   # one window
//   server/node_modules/.bin/tsx e2e/four-windows.ts tile-lane-test        # all four
import { createViewportProjects } from "@charcuterie/playwright-config"
import { expectNoHorizontalOverflow } from "@charcuterie/playwright-config/responsive.js"

import type {
  NewContextOptions,
  Page,
} from "./playwright.js"

const windows = createViewportProjects().map(
  ({ metadata, use }) => {
    // The factory's type leaves `use` open. These four are what makes a window.
    const {
      deviceScaleFactor,
      hasTouch,
      isMobile,
      viewport,
    } = use as NewContextOptions

    return {
      name: String(metadata?.viewport),
      /** For `browser.newPage()` and `browser.newContext()`. */
      page: {
        deviceScaleFactor,
        hasTouch,
        isMobile,
        viewport,
      },
    }
  },
)

export const windowNames = windows.map(({ name }) => name)

const wanted = process.env.E2E_WINDOW || "wide"
const found = windows.find(({ name }) => name === wanted)

if (!found)
  throw new Error(
    `E2E_WINDOW=${wanted} is not a test window. Use one of: ${windowNames.join(", ")}`,
  )

export const testWindow = {
  ...found,
  /** The phone: one column, no pointer that hovers, and a real finger. */
  isNarrow: found.name === "narrow",
}

/**
 * What sticks out or is cut off sideways, by name, or "" when the page fits its window. The check
 * is Charcuterie's own (`expectNoHorizontalOverflow`), which the smoke suite runs on every route.
 * A script calls it on the states no route opens by itself: a menu, a modal, or a picker.
 */
export const sidewaysOverflow = async (page: Page) => {
  // The phone WIDENS its layout to hold content that is too wide, and then nothing measures as
  // sticking out. The window's own width is the number that moves.
  const layoutWidth = await page.evaluate(
    () => window.innerWidth,
  )
  const windowWidth = testWindow.page.viewport?.width
  if (layoutWidth !== windowWidth)
    return `the page is laid out ${layoutWidth}px wide in a ${windowWidth}px window`

  return expectNoHorizontalOverflow(
    // `./playwright.ts` types only the part of `Page` these scripts use; the object is the same.
    page as unknown as Parameters<
      typeof expectNoHorizontalOverflow
    >[0],
  ).then(
    () => "",
    (error: Error) => error.message,
  )
}

/**
 * Undo, from where this window keeps it. The phone's header has no room for the buttons, so
 * there it is a row of the actions menu (`Header.tsx`). Waits until there is something to undo.
 */
export const clickUndo = (page: Page) =>
  clickHistoryButton(page, "undo")

/** The same for Redo. */
export const clickRedo = (page: Page) =>
  clickHistoryButton(page, "redo")

const clickHistoryButton = async (
  page: Page,
  name: "undo" | "redo",
) => {
  await page.waitForSelector(`#${name}:not([disabled])`, {
    state: "attached",
    timeout: 20000,
  })
  if (!testWindow.isNarrow) return page.click(`#${name}`)
  if ((await page.$(".hmenu-right.open")) === null)
    await page.click("#menu-actions")
  await page
    .locator(".hmenu-right.open button", {
      hasText: name === "undo" ? "Undo" : "Redo",
    })
    .click()
}
