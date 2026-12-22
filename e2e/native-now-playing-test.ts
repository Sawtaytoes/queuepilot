// The Now playing bar for a sitting in QueuePilot TV, through the real server and the real page.
//
// The bar is the web app's only door to Pause, Stop, and Power Off, and Plex never names a
// QueuePilot TV sitting. So this sends the TV's own playback events over HTTP and reads the bar:
//
//   1. a sitting on a SECOND player shows, with that player's id on each control;
//   2. Next and the scrubber are off, because the TV app moves and seeks from its own controls;
//   3. Stop takes the bar away though the TV, behind Home, goes on reporting "paused";
//   4. it returns when the TV plays again, and Power Off names the second player to the house;
//   5. a start that waits for the TV PIN shows, and can only be stopped or powered off;
//   6. the bar never scrolls the page sideways in the fleet's four windows.
//
// Offline: Plex and the second player are closed local ports, the broker is in-process, and the
// saved session row is invented. The events answer 503, because Plex cannot take them; the bar
// must show the sitting all the same.
//
//   PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers-queuepilot \
//     server/node_modules/.bin/tsx e2e/native-now-playing-test.ts [--shots=<dir>]
import { createHash, randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import { createRequire } from "node:module"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { ChildProcess } from "node:child_process"

import type {
  AedesBroker,
  FakeMqttClient,
} from "./fake-mqtt.js"
import { chromium } from "./playwright.js"
import {
  killServer,
  REPO_ROOT,
  spawnServer,
} from "./stubs/server-process.mjs"

const { Aedes } = createRequire(
  new URL("./broker/node_modules/", import.meta.url)
    .pathname,
)("aedes") as {
  Aedes: { createBroker: () => Promise<AedesBroker> }
}
const mqtt = createRequire(
  new URL("../server/node_modules/", import.meta.url)
    .pathname,
)("mqtt") as { connect(opts: unknown): FakeMqttClient }

const WEB_PORT = 18797
const BASE = `http://localhost:${WEB_PORT}`
const PLAYER = "tv-two"
const QUEUE = "family"
const shots = process.argv
  .find((arg) => arg.startsWith("--shots="))
  ?.slice("--shots=".length)
/** For the "before" pictures of a build that has no bar: shoot, and check nothing. */
const isShotsOnly = process.argv.includes("--shots-only")

const windows = [
  ["narrow", 384, 824],
  ["tall", 1080, 1920],
  ["wide", 1920, 1080],
  ["ultrawide", 3440, 1440],
] as const

let failures = 0
const check = (name: string, isPassed: boolean): void => {
  if (isShotsOnly) return
  console.log(`${isPassed ? "PASS" : "FAIL"}  ${name}`)
  if (!isPassed) failures += 1
}
const until = async (
  isDone: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isDone()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

const dir = await fs.mkdtemp(
  path.join(tmpdir(), "qp-native-now-"),
)
const file = (name: string) => path.join(dir, name)
for (const kind of ["sets", "queues", "groups"])
  await fs.copyFile(
    path.join(
      REPO_ROOT,
      `e2e/fixtures/landing.${kind}.yaml`,
    ),
    file(`${kind}.yaml`),
  )
await fs.writeFile(
  file("config.yaml"),
  `playback_targets:
  - id: ${PLAYER}
    name: Test Player
    uri: http://127.0.0.1:1
`,
)

const aedes = await Aedes.createBroker()
const broker = net.createServer(aedes.handle)
await new Promise<void>((resolve) =>
  broker.listen(0, "127.0.0.1", () => resolve()),
)
const { port: mqttPort } =
  broker.address() as net.AddressInfo
const bus = mqtt.connect({
  host: "127.0.0.1",
  port: mqttPort,
})
const published: { topic: string; body: string }[] = []
bus.on("message", (topic, payload) =>
  published.push({ topic, body: String(payload) }),
)
await new Promise<void>((resolve) =>
  bus.on("connect", () =>
    bus.subscribe(["queuepilot/#"], () => resolve()),
  ),
)

let server: ChildProcess | undefined
const browser = await chromium.launch()
try {
  server = spawnServer({
    env: {
      ...process.env,
      ADB_ENABLED: "false",
      CACHE_PATH: file("cache.sqlite"),
      CONFIG_PATH: file("config.yaml"),
      GROUPS_PATH: file("groups.yaml"),
      HISTORY_PATH: file("history.json"),
      MQTT_HOST: "127.0.0.1",
      MQTT_PASS: "",
      MQTT_PORT: String(mqttPort),
      MQTT_USER: "",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      PLEX_API_SERVER_URL: "https://127.0.0.1:1",
      PLEX_TOKEN: "",
      QUEUES_PATH: file("queues.yaml"),
      SETS_PATH: file("sets.yaml"),
      STORE_BACKEND: "sqlite",
      STORE_PATH: file("store.sqlite"),
      WEB_PORT: String(WEB_PORT),
    },
    stdio: "ignore",
  })
  if (
    !(await until(async () => {
      const state = await fetch(`${BASE}/api/state`)
        .then((response) => response.json())
        .catch(() => null)
      // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the server's HTTP JSON
      return Boolean((state as { mqtt?: boolean })?.mqtt)
    }, 60_000))
  )
    throw new Error("the server never reached the broker")
  // The server's own boot state first, so it cannot replace the one below.
  await until(() =>
    published.some(
      ({ topic }) => topic === "queuepilot/state",
    ),
  )
  // The state a card start to the second player leaves.
  bus.publish(
    "queuepilot/state",
    JSON.stringify({
      engine: "node",
      deviceId: PLAYER,
      set: null,
      kind: null,
      profile: null,
      queue_len: 0,
      cursor: 0,
    }),
    { retain: true },
  )
  await until(async () => {
    const { state } = (await (
      await fetch(`${BASE}/api/state`)
    ).json()) as { state?: { deviceId?: string } }
    return state?.deviceId === PLAYER
  })

  // The session that start made, as `nativeTv.planForQueue` saves it.
  const sessionId = randomUUID()
  const sessionKey = "fixture-session-key"
  const db = new DatabaseSync(file("store.sqlite"))
  db.exec("PRAGMA busy_timeout = 5000")
  db.prepare(
    "INSERT INTO native_tv_sessions (id, key_hash, data) VALUES (?, ?, ?)",
  ).run(
    sessionId,
    createHash("sha256").update(sessionKey).digest("hex"),
    JSON.stringify({
      id: sessionId,
      playerId: PLAYER,
      setId: QUEUE,
      profileName: "Bob",
      profileUuid: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      items: [
        {
          ratingKey: "90210",
          title: "The Cave of Two Lovers",
          show: "Bob’s Long-Running Cartoon",
          duration: 1_412_000,
        },
      ],
      led: [],
      cursor: 0,
      sequence: 0,
      started: true,
      startedPositions: [0],
      homeServerId: null,
      target: null,
      refill: false,
      seen: [],
      handed: 1,
      binding: {},
    }),
  )
  db.close()
  let sequence = 0
  const report = async (state: string) => {
    sequence += 1
    await fetch(
      `${BASE}/api/native/sessions/${sessionId}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Native-Session-Key": sessionKey,
        },
        body: JSON.stringify({
          id: randomUUID(),
          sequence,
          index: 0,
          state,
          positionMs: 517_000,
          durationMs: 1_412_000,
        }),
      },
    )
  }

  // Resizes itself through all four test windows: the bar has to survive a resize.
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
  })
  const page = await context.newPage()
  const controls: { action: string; target?: string }[] = []
  page.on("request", (request) => {
    if (request.url().endsWith("/api/control"))
      controls.push(JSON.parse(request.postData() || "{}"))
  })
  const bar = page.locator(".npbar")
  const isBarShown = async () => (await bar.count()) === 1
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true })
  const open = async () => {
    await page.goto(`${BASE}/overview`, {
      waitUntil: "domcontentloaded",
    })
    await page.waitForSelector(".playcard, .playrow", {
      timeout: 30_000,
    })
  }
  const shoot = async (name: string) => {
    if (!shots) return
    await fs.mkdir(shots, { recursive: true })
    for (const [view, width, height] of windows.filter(
      ([view]) => view === "narrow" || view === "wide",
    )) {
      await page.setViewportSize({ width, height })
      await page.waitForTimeout(400)
      await page.screenshot({
        path: path.join(shots, `${name}-${view}.png`),
        clip: {
          x: 0,
          y: 0,
          width,
          height: Math.min(height, 420),
        },
      })
    }
    await page.setViewportSize({
      width: 1920,
      height: 1080,
    })
  }

  await open()
  check(
    "no bar before the TV reports",
    !(await isBarShown()),
  )
  await report("playing")
  if (isShotsOnly) {
    await page.waitForTimeout(1_000)
    await shoot("before-playing")
  } else {
    check(
      "a playing report brings the bar to an open tab",
      await until(isBarShown),
    )
    check(
      "the bar names the episode",
      (await bar.locator(".npbar-what").innerText()) ===
        "Bob’s Long-Running Cartoon — The Cave of Two Lovers",
    )
    check(
      "Next is off: the TV app moves on by itself",
      await button("Play the next entry").isDisabled(),
    )
    for (const [view, width, height] of windows) {
      await page.setViewportSize({ width, height })
      check(
        `${view}: the page does not scroll sideways, and Stop is on screen`,
        (await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            window.innerWidth,
        )) &&
          ((await button("Stop the session").boundingBox())
            ?.x ?? width) < width,
      )
    }
    await page.setViewportSize({
      width: 1920,
      height: 1080,
    })
    await shoot("after-playing")

    await report("paused")
    check(
      "a paused report turns Pause into Resume",
      await until(
        async () => (await button("Resume").count()) === 1,
      ),
    )
    await button("Stop the session").click()
    check(
      "Stop takes the bar away",
      await until(async () => !(await isBarShown())),
    )
    check(
      "Stop names the second player",
      controls.at(-1)?.action === "stop" &&
        controls.at(-1)?.target === PLAYER,
    )
    await report("paused")
    await open()
    await page.waitForTimeout(1_000)
    check(
      "the TV's later pauses, behind Home, do not bring it back",
      !(await isBarShown()),
    )

    // Past the grace that ignores a "playing" sent before the Stop.
    await page.waitForTimeout(5_000)
    await report("playing")
    check(
      "it returns when the TV plays again",
      await until(isBarShown),
    )
    await button("End the activity and power off").click()
    await page.locator("#poweroff-confirm").click()
    check(
      "Power Off tells the house which player",
      await until(() =>
        published.some(
          ({ topic, body }) =>
            topic === "queuepilot/cmd/activity/off" &&
            JSON.parse(body).target === PLAYER,
        ),
      ),
    )
    check(
      "Power Off takes the bar away",
      await until(async () => !(await isBarShown())),
    )

    // The PIN wait begins with a ticket only the server's own ADB start can make
    // (`nativeTv.test.ts` pins that route), so the page's half is answered here.
    // Over the event stream, as the server sends it on connect: `/api/now` alone is read only
    // after `/api/queues`, which waits on this fixture's closed Plex port for a varying time.
    const waitingNow = JSON.stringify({
      now: {
        app: "queuepilot-tv",
        deviceId: PLAYER,
        state: "awaiting-pin",
      },
      set: QUEUE,
      mqtt: true,
    })
    await page.route("**/api/events", (route) =>
      route.fulfill({
        body: `event: now\ndata: ${waitingNow}\n\n`,
        contentType: "text/event-stream",
        status: 200,
      }),
    )
    await page.route("**/api/now", (route) =>
      route.fulfill({
        body: waitingNow,
        contentType: "application/json",
        status: 200,
      }),
    )
    await open()
    check(
      "a start that waits for the TV PIN shows",
      // The queue's own name arrives with the queue list, so the text settles a moment later.
      (await until(isBarShown)) &&
        (await until(async () =>
          /^Enter the TV PIN on the TV to start (?!the queue)/.test(
            await bar.locator(".npbar-what").innerText(),
          ),
        )),
    )
    for (const [view, width, height] of windows) {
      await page.setViewportSize({ width, height })
      check(
        `${view}: the PIN message is readable whole`,
        await bar
          .locator(".npbar-what")
          .evaluate(
            (what) => what.scrollWidth <= what.clientWidth,
          ),
      )
    }
    await page.setViewportSize({
      width: 1920,
      height: 1080,
    })
    check(
      "it can be stopped or powered off, and nothing else",
      (await button("Pause").isDisabled()) &&
        (await button(
          "Play the next entry",
        ).isDisabled()) &&
        !(await button("Stop the session").isDisabled()) &&
        !(await button(
          "End the activity and power off",
        ).isDisabled()),
    )
    await shoot("after-pin")
  }
} finally {
  await browser.close()
  if (server) killServer(server)
  bus.end(true)
  aedes.close()
  broker.close()
  await fs.rm(dir, { recursive: true })
}

console.log(
  failures ? `${failures} check(s) failed` : "all passed",
)
process.exit(failures ? 1 : 0)
