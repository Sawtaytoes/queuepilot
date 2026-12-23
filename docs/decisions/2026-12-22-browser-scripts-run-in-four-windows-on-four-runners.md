# Browser scripts run in four windows, on four runners

- **Status:** Accepted
- **Date:** 2026-12-22
- **Type:** CI / testing
- **Supersedes:** —
- **Superseded by:** —
- **Builds on:** [every browser test runs in four named windows](https://github.com/Sawtaytoes/charcuterie/blob/master/docs/decisions/2026-10-04-every-browser-test-runs-in-four-named-windows.md)

## Decision

A `tsx` browser script whose claim does not depend on the window opens the window that
`E2E_WINDOW` names (`e2e/testWindow.ts`), and CI runs it in all four. A script about one certain
size keeps that size, and [`docs/browser-test-windows.md`](../browser-test-windows.md) gives the
reason.

`ci.yml` has three jobs where it had one:

- **`windows`** runs those scripts, on one runner per window, side by side. A fault in one window
  does not stop the others, so one run shows whether it is in one window or in all.
- **`gates`** runs everything else.
- **`ci`** only reads the results, and fails unless all of them passed.

## Context

The smoke suite has opened every route in the four windows since the fleet rule arrived. The
older scripts each opened one size of their own, mostly 1400 pixels wide, so no gesture, menu, or
modal had been tested on a phone or in an ultrawide window.

## Why

- **Four passes in one job cost too much.** The scripts take about six minutes in one window, so
  three more passes would add about 18 minutes to a 21-minute run. Side by side, the run gets
  shorter, because those six minutes also leave the long job.
- **The result job keeps the name `ci`.** Branch protection requires a check of that name, and
  `docker-deploy.yml` reads the job of that name. If one of the parallel jobs had it, a failure in
  another window could merge and deploy.
- **The result job runs with `always()`.** A job is skipped when one that it needs failed, and
  GitHub accepts a skipped required check.

## Evidence

- One job before (`main` run 51167540148): 21 min 30 s for the run, about 6 min of it in these
  scripts.
- Split (pull request run 51202685995): 13 min 6 s for the run. `gates` took 12 min 21 s, and each
  window took between 6 min 28 s and 6 min 43 s.
- The runners do more work in total, about 39 minutes where it was 21, and nobody waits for it.
- The first pass over the four windows found two faults that one size had hidden: the open search
  results lay over the filters in the `tall` window, and a dragged tile lost its mark when the queue
  list arrived.
