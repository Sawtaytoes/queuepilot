// A stub Plex with one library of each kind the pickers sort apart, and a few titles to search for.
//
// It answers the library list, the title search, and the lookup behind a queue's tile. `Shorts` is
// a real movie library. `Demos` is a Personal Media one (Plex's "Other Videos"), which the
// pickers list apart from the movie libraries by its agent.
//
// Every title is invented; the repo is public.
import { createServer } from "node:http"

export const MOVIES = 1
export const SHOWS = 5
export const ANIME = 11
export const DOCUMENTARIES = 14
export const SHORTS = 15
export const DEMOS = 16

const LIBRARIES = [
  { key: MOVIES, title: "Movies", type: "movie" },
  { key: SHOWS, title: "Shows", type: "show" },
  { key: ANIME, title: "Anime", type: "show" },
  {
    key: DOCUMENTARIES,
    title: "Documentaries",
    type: "movie",
  },
  { key: SHORTS, title: "Shorts", type: "movie" },
  {
    agent: "com.plexapp.agents.none",
    key: DEMOS,
    title: "Demos",
    type: "movie",
  },
]

const RATINGS = ["G", "PG", "TV-G", "TV-PG", "TV-Y"]

/** `ratingKey: [title, library]`. The fixture's queues hold these by key. */
const TITLES = {
  801: ["Copper Kettle", MOVIES],
  802: ["Drift Harbor", MOVIES],
  803: ["Early Lanterns", MOVIES],
  804: ["Fallow Field", MOVIES],
  805: ["Glass Orchard", MOVIES],
  806: ["Hollow Bell", MOVIES],
  807: ["Ivory Coastline", MOVIES],
  // Two titles that one search finds, for a pick of the second row.
  821: ["Paper Compass", MOVIES],
  822: ["Paper Compass Returns", MOVIES],
  823: ["Quiet Ferry", MOVIES],
  831: ["Amber Circuit", ANIME],
  832: ["Bright Tides", ANIME],
  851: ["Tiny Clockwork", SHORTS],
}

const node = (ratingKey) => {
  const [title, library] = TITLES[ratingKey]

  return {
    duration: 5_400_000,
    librarySectionID: library,
    ratingKey,
    title,
    type: library === ANIME ? "show" : "movie",
    updatedAt: 1_700_000_000,
    year: 2020,
  }
}

export function startTitleLibrary(port) {
  const server = createServer((req, res) => {
    const url = new URL(
      req.url || "/",
      `http://127.0.0.1:${port}`,
    )
    const send = (rows, extra = {}) => {
      res.writeHead(200, {
        "content-type": "application/json",
      })
      res.end(
        JSON.stringify({
          MediaContainer: {
            Metadata: rows,
            size: rows.length,
            totalSize: rows.length,
            ...extra,
          },
        }),
      )
    }

    if (url.pathname === "/library/sections")
      return send([], {
        Directory: LIBRARIES.map((library) => ({
          ...library,
          key: String(library.key),
        })),
      })

    if (
      /^\/library\/sections\/\d+\/contentRating$/.test(
        url.pathname,
      )
    )
      return send([], {
        Directory: RATINGS.map((title) => ({ title })),
      })

    const library =
      /^\/library\/sections\/(\d+)\/all$/.exec(url.pathname)
    if (library) {
      const want = String(
        url.searchParams.get("title") || "",
      ).toLowerCase()

      return send(
        Object.keys(TITLES)
          .filter(
            (key) =>
              TITLES[key][1] === Number(library[1]) &&
              TITLES[key][0].toLowerCase().includes(want),
          )
          .map(node),
      )
    }

    const item = /^\/library\/metadata\/([\d,]+)$/.exec(
      url.pathname,
    )
    if (item)
      return send(
        item[1]
          .split(",")
          .filter((key) => TITLES[key])
          .map(node),
      )

    return send([])
  })

  return {
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
    ready: new Promise((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    ),
  }
}
