# Which browser script runs in which window

Every browser test runs in the fleet's four windows
([decision](https://github.com/Sawtaytoes/charcuterie/blob/master/docs/decisions/2026-10-04-every-browser-test-runs-in-four-named-windows.md)):

| Window | Size | Notes |
| --- | --- | --- |
| `narrow` | 384x824 at 3.75 DPR | A phone: `isMobile`, a finger, and no hover |
| `tall` | 1080x1920 | |
| `wide` | 1920x1080 | The default when no window is named |
| `ultrawide` | 3440x1440 | |

The sizes come from `createViewportProjects()` in `@charcuterie/playwright-config`. A `tsx` script
opens `testWindow.page` from `e2e/testWindow.ts`, and `E2E_WINDOW` names the window for that run.

```sh
pnpm --filter queuepilot-web run build
export PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers-queuepilot
E2E_WINDOW=narrow server/node_modules/.bin/tsx e2e/tile-lane-test.ts         # one window
server/node_modules/.bin/tsx e2e/four-windows.ts tile-lane-test routing-test # each script, all four
```

CI runs the first list below in the `windows` job, on one runner per window, side by side.

## All four windows

The claim of each of these does not depend on the window, so it must hold in all of them.

| Script | Where a window changes a step |
| --- | --- |
| `actions-menu-test` | |
| `board-game-play-test` | The shelf is one column on the phone and a grid elsewhere |
| `calendar-view-test` | |
| `collection-reorder-test` | |
| `drag-stability-test` | The limit follows how far the tile was carried: in the phone's one column it reaches the bottom edge, and the page scrolls more slots past it |
| `history-profiles-ui-test` | |
| `kbd-undo-test` | |
| `lane-drag-test` | A lane below the window is reached by holding the tile at the edge. The last section has a fixed size; see below |
| `merge-editor-test` | |
| `moved-tile-stays-test` | |
| `pending-dismiss-test` | |
| `people-group-editor-test` | |
| `per-entry-shuffle-ui-test` | |
| `person-bedtime-ui-test` | |
| `pick-contract-test` | |
| `play-reorder-test` | The first drag is vertical on the phone and sideways elsewhere, and the drag handle shows only there |
| `playback-length-modal-test` | |
| `pool-editor-keeps-blocked-test` | |
| `queues-page-test` | The phone has no pen beside the name, so the heading itself is pressed to rename |
| `routing-test` | |
| `rules-page-test` | |
| `running-game-test` | |
| `section-ui-test` | |
| `shared-plex-search-ui-test` | On the phone, the results open right under the box and over the filters, to stay above the keyboard, so the script closes them first. Elsewhere they must open below the filters |
| `shelf-remove-test` | The ✕ always shows for a finger, and Undo is in the actions menu |
| `shelf-tile-drag-test` | On the phone the other queue is below the window, so the tile is held at the edge until the page has scrolled there |
| `sse-test` | |
| `tile-lane-test` | |
| `tile-menu-test` | Has touch in every window, because a touch hold is what it tests |
| `tonight-preset-test` | |
| `tonight-test` | |
| `verify-member-optimistic` | |

The smoke suite (`e2e/smoke/`) opens every route in all four windows by itself. It runs in the
`gates` job.

## A certain size, on purpose

| Script | Size | Why it stays |
| --- | --- | --- |
| `narrow-scroll-test` | 390 and 320 wide | It is about phones narrower than `narrow`: 320 is the smallest screen the app supports |
| `lane-drag-test`, touch section | 390x640 | The page must scroll under a held tile, so the list must be taller than the window |
| `native-now-playing-test` | Changes size itself | It resizes one open page through all four windows, because the bar has to survive a resize |
| `vrt-capture` | Its own list | It takes the pictures for the `vrt` job, which compares them with the approved ones |
| `reader-handoff-test` | Opens all four itself | The page has no app behind it, so one run opens each window |

## Not in CI

CI does not run these, so a green CI run says nothing about them.

| Script | Window | Why |
| --- | --- | --- |
| `verify-members`, `verify-pr4-cutover`, `verify-preview-dedupe`, `verify-profile-bindings`, `verify-shorts-pool`, `verify-start-modal`, `verify-ui`, `live-smoke` | Their own fixed sizes | Each one checked a single pull request by hand against one real library. They run only by hand |
| `shot-*`, `shots`, `borrowed-class-audit` | Their own sizes | They take pictures or list classes, and they claim nothing |

## A new script

Open `testWindow.page` and add the script to the `windows` job. Give it a fixed size only when the
claim is about that size, and say so in one line at the size. When a script fails in one window,
find out whether the page or the script is wrong: fix a page that is wrong, and never pin the script
to the window where it passes.
