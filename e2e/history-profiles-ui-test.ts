// OUTSIDE PLAYS THAT COUNT — the queue editor's profile checkboxes (browser, no Plex needed).
//
// decision 2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles.
// A queue that keeps its own watch history can name the Plex Home profiles whose plays made
// outside QueuePilot count toward it. The editor offers one checkbox per profile beside the
// watch-history picker. This pins the five rules a re-implementation drops:
//
//   1. the boxes appear only while the queue keeps its own history;
//   2. the selection is INCLUSIVE and stored by the name the profile gate uses — the owner by
//      username, everyone else by title — with no implicit "everyone";
//   3. the file stays sparse: unchecking every box, or switching to Plex history, removes the
//      key;
//   4. an edit that is cancelled is forgotten, with no page load in between;
//   5. a rotation pool refuses the key, because it has no history of its own to count into.
//
// `/api/profiles` is answered by the page route with an invented Plex Home, because the
// server has no Plex here and answers an empty list.
//
// Usage: `PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers server/node_modules/.bin/tsx
//         e2e/history-profiles-ui-test.ts`
import { promises as fs } from "node:fs"

import { pickValue } from "./pick.js"
import { chromium } from "./playwright.js"
import {
  killServer,
  spawnServer,
} from "./stubs/server-process.mjs"

const PORT = parseInt(process.env.WEB_PORT || "19347", 10)
const BASE = `http://localhost:${PORT}`
const SHOTS = process.env.SHOT_DIR || "__screenshots__"
const TAG = process.env.SHOT_TAG || "after"

const QUEUES = "/tmp/qp-history-profiles.queues.yaml"
const SETS = "/tmp/qp-history-profiles.sets.yaml"
const STORE = "/tmp/qp-history-profiles.sqlite"
const HISTORY = "/tmp/qp-history-profiles.history.json"

const FIXTURE_SETS = `global:
  excluded_sections: []

sets:
  - id: winter
    label: Winter Films
    kind: picks
    add_as: priority
    source: queue
    sections: [1]
    watch_history: queue
    season_start: "11-18"
    season_end: "01-07"
    reset_watched_on: "01-08"
  - id: rewatch_pool
    label: Rewatch Pool
    kind: rules
    source: rotation
    behavior: rewatch
    sections: [1]
    item_sections: [1]
    allowed_ratings: [G]
    movie_ratings: [G]
    blocklist: []
    plex_user: Bob
    account_id: 11111111
    user_uuid: "1111111111111111"
    watch_count_accounts: [11111111]
`

// An invented Plex Home. The owner is stored by username, the others by title.
const PROFILES = [
  {
    name: "Ada Lovelace",
    username: "ada",
    id: 1,
    uuid: null,
    admin: true,
    restricted: false,
  },
  {
    name: "Grace",
    username: null,
    id: 2001,
    uuid: "uuid-grace",
    admin: false,
    restricted: true,
  },
  {
    name: "Linus",
    username: null,
    id: 2002,
    uuid: "uuid-linus",
    admin: false,
    restricted: true,
  },
]

const waitReady = async (url: string, ms = 30000) => {
  const end = Date.now() + ms
  for (;;) {
    try {
      if ((await fetch(url)).ok) return
    } catch {
      /* server starting */
    }
    if (Date.now() > end)
      throw new Error(`not ready: ${url}`)
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

const storedProfiles = async (): Promise<unknown> => {
  const res = await fetch(`${BASE}/api/sets`)
  const body = (await res.json()) as {
    sets: { id: string; watch_history_profiles?: unknown }[]
  }
  return body.sets.find((set) => set.id === "winter")
    ?.watch_history_profiles
}

const winterYaml = async (): Promise<string> => {
  const text = await fs.readFile(SETS, "utf8")
  return (
    (text.split("- id: winter")[1] ?? "").split(
      "- id:",
    )[0] ?? ""
  )
}

for (const file of [
  QUEUES,
  SETS,
  STORE,
  `${STORE}-shm`,
  `${STORE}-wal`,
  HISTORY,
  `${QUEUES}.lock`,
  `${SETS}.lock`,
]) {
  await fs.rm(file, { recursive: true, force: true })
}
await fs.writeFile(QUEUES, "{}\n")
await fs.writeFile(SETS, FIXTURE_SETS)
await fs.mkdir(SHOTS, { recursive: true })

const srv = spawnServer({
  env: {
    ...process.env,
    HISTORY_PATH: HISTORY,
    MQTT_HOST: "",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    QUEUES_PATH: QUEUES,
    SETS_PATH: SETS,
    STORE_PATH: STORE,
    WEB_PORT: String(PORT),
  },
  stdio: ["ignore", "ignore", "inherit"],
})

let failed = 0
const check = (
  name: string,
  isOk: boolean,
  detail = "",
) => {
  console.log(
    `  ${isOk ? "ok  " : "FAIL"} ${name}${isOk ? "" : ` — ${detail}`}`,
  )
  if (!isOk) failed += 1
}

try {
  await waitReady(`${BASE}/api/sets`)

  const browser = await chromium.launch()
  const page = await browser.newPage({
    viewport: { width: 1280, height: 1100 },
  })
  await page.route("**/api/profiles", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ profiles: PROFILES }),
    }),
  )
  const group = "#set-watch-history-profiles"
  const box = (value: string) =>
    page.locator(
      `${group} input[type="checkbox"][value="${value}"]`,
    )
  const openEditor = async () => {
    await page.goto(`${BASE}/q/winter`, {
      waitUntil: "networkidle",
    })
    await page.waitForSelector("#qconfigure")
    await page.click("#qconfigure")
    await page.waitForSelector("#setmodal[data-open]")
    await page.waitForSelector(
      `${group} input[type="checkbox"]`,
    )
  }
  // The watch-history picker down to the last hint under it, centred so the page header does
  // not cover it.
  const shotHistory = async (file: string) => {
    const flags = page.locator("#set-flags")
    const top = flags.locator("label.field").first()
    const hints = page.locator(
      "#set-watch-history-profiles-hint, #set-watch-history-hint",
    )
    const bottom = hints.last()
    await bottom.evaluate((node) =>
      node.scrollIntoView({ block: "center" }),
    )
    const area = await flags.boundingBox()
    const start = await top.boundingBox()
    const end = await bottom.boundingBox()
    if (!area || !start || !end) return
    await page.screenshot({
      path: `${SHOTS}/${file}`,
      clip: {
        x: area.x,
        y: start.y - 8,
        width: area.width,
        height: end.y + end.height - start.y + 16,
      },
    })
  }
  const save = async () => {
    await page.click("#set-save")
    await page.waitForSelector("#setmodal[data-open]", {
      state: "detached",
    })
  }

  try {
    // 1. A queue on its own history offers one box per profile, none checked.
    await openEditor()
    const values = await page.evaluate(
      (selector) =>
        [
          ...document.querySelectorAll<HTMLInputElement>(
            selector,
          ),
        ].map((input) => input.value),
      `${group} input[type="checkbox"]`,
    )
    check(
      "one box per Plex Home profile, the owner valued by username",
      JSON.stringify(values) ===
        JSON.stringify(["ada", "Grace", "Linus"]),
      JSON.stringify(values),
    )
    check(
      "no profile is checked before anybody chooses one",
      !(await box("ada").isChecked()) &&
        !(await box("Grace").isChecked()) &&
        !(await box("Linus").isChecked()),
    )
    await page
      .locator(`${group} label`, {
        hasText: "Ada Lovelace",
      })
      .click()
    await page
      .locator(`${group} label`, { hasText: "Grace" })
      .click()
    await shotHistory(`history-profiles-editor-${TAG}.png`)
    // The Narrow View: the boxes wrap inside the modal rather than widening it.
    await page.setViewportSize({ width: 390, height: 900 })
    await shotHistory(`history-profiles-narrow-${TAG}.png`)
    const isScrolling = await page
      .locator(group)
      .evaluate((fieldset) => {
        const modal = fieldset.closest("#setmodal")
        const box = fieldset.getBoundingClientRect()
        const bounds = modal?.getBoundingClientRect()
        return (
          fieldset.scrollWidth > fieldset.clientWidth + 1 ||
          (bounds != null && box.right > bounds.right + 1)
        )
      })
    check(
      "the boxes wrap in the Narrow View instead of scrolling sideways",
      !isScrolling,
    )
    await page.setViewportSize({
      width: 1280,
      height: 1100,
    })
    await save()
    check(
      "the checked profiles are stored as an inclusive list",
      JSON.stringify(await storedProfiles()) ===
        JSON.stringify(["ada", "Grace"]),
      JSON.stringify(await storedProfiles()),
    )
    check(
      "the file names the two profiles and not the third",
      /watch_history_profiles:/.test(await winterYaml()) &&
        !/Linus/.test(await winterYaml()),
      await winterYaml(),
    )

    // 2. Reopened, the boxes say what the file says; unchecking one removes only it.
    await openEditor()
    check(
      "reopening shows the stored choice",
      (await box("ada").isChecked()) &&
        (await box("Grace").isChecked()) &&
        !(await box("Linus").isChecked()),
    )
    // Cancelled and reopened in the SAME page: the boxes are uncontrolled, so this is where an
    // abandoned choice would show if they ever mounted before the form is seeded.
    await page
      .locator(`${group} label`, { hasText: "Grace" })
      .click()
    await page
      .locator(`${group} label`, { hasText: "Linus" })
      .click()
    await page.click("#set-cancel")
    await page.waitForSelector("#setmodal[data-open]", {
      state: "detached",
    })
    await page.click("#qconfigure")
    await page.waitForSelector(
      `${group} input[type="checkbox"]`,
    )
    check(
      "a cancelled choice is gone when the editor reopens without a page load",
      (await box("ada").isChecked()) &&
        (await box("Grace").isChecked()) &&
        !(await box("Linus").isChecked()),
    )
    await page
      .locator(`${group} label`, { hasText: "Grace" })
      .click()
    await save()
    check(
      "unchecking a profile removes only that profile",
      JSON.stringify(await storedProfiles()) ===
        JSON.stringify(["ada"]),
      JSON.stringify(await storedProfiles()),
    )

    // 3. Plex history: the boxes go away, and so does the key.
    await openEditor()
    await pickValue(
      page,
      '[data-testid="set-watch-history"]',
      "provider",
    )
    check(
      "the boxes are hidden while the queue uses Plex history",
      (await page.locator(group).count()) === 0,
    )
    await shotHistory(
      `history-profiles-provider-${TAG}.png`,
    )
    await save()
    check(
      "switching to Plex history removes the key from the file",
      !/watch_history_profiles/.test(await winterYaml()) &&
        JSON.stringify(await storedProfiles()) === "[]",
      await winterYaml(),
    )

    // The API keeps the same rule without the editor's help.
    const patchWinter = (body: Record<string, unknown>) =>
      fetch(`${BASE}/api/sets/winter`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    const onPlexHistory = await patchWinter({
      watch_history_profiles: ["Grace"],
    })
    check(
      "a queue on Plex history refuses the key",
      !onPlexHistory.ok,
      String(onPlexHistory.status),
    )
    await patchWinter({
      watch_history: "queue",
      watch_history_profiles: ["Grace"],
    })
    const isStoredFirst = /watch_history_profiles/.test(
      await winterYaml(),
    )
    await patchWinter({ watch_history: "provider" })
    check(
      "a patch that names only Plex history removes the key too",
      isStoredFirst &&
        !/watch_history_profiles/.test(await winterYaml()),
      await winterYaml(),
    )

    // 5. A rotation pool has no history of its own and refuses the key.
    const refused = await fetch(
      `${BASE}/api/sets/rewatch_pool`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          watch_history_profiles: ["Grace"],
        }),
      },
    )
    check(
      "a rotation pool refuses the key",
      !refused.ok,
      String(refused.status),
    )
    const refusalOf = async (
      body: Record<string, unknown>,
    ): Promise<string> => {
      const res = await fetch(`${BASE}/api/sets`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          label: "Refused",
          kind: "picks",
          source: "queue",
          sections: [1],
          ...body,
        }),
      })
      const { error } = (await res.json()) as {
        error?: string
      }
      return `${res.status} ${error ?? ""}`
    }
    // By message, because all three answer 400 and one rule could stand in for another.
    const refusals = [
      await refusalOf({
        watch_history_profiles: ["Grace"],
      }),
      await refusalOf({
        kind: "rules",
        source: "rotation",
        watch_history_profiles: ["Grace"],
      }),
      await refusalOf({
        watch_history: "queue",
        watch_history_profiles: { Grace: true },
      }),
    ]
    const expected = [
      "400 watch_history_profiles needs watch_history: queue",
      "400 watch_history_profiles is only valid on curated queues",
      "400 watch_history_profiles must be a list of profile names",
    ]
    check(
      "creating a queue holds the same three rules",
      JSON.stringify(refusals) === JSON.stringify(expected),
      refusals.join(" | "),
    )
  } finally {
    await browser.close()
  }
} catch (error) {
  console.log(`FAIL ${(error as Error).stack ?? error}`)
  failed += 1
} finally {
  await killServer(srv)
}

if (failed) {
  console.log(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log("\nhistory profiles editor OK")
