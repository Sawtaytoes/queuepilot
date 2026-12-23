# A merge remembers what each title brought, and a split gives it back

- **Status:** Accepted
- **Date:** 2026-12-22
- **Type:** Data model / correctness / web UI
- **Supersedes:** —
- **Superseded by:** items 10 and 12, by [An import never deletes a game that has records](2026-12-23-an-import-never-deletes-a-game-that-has-records.md)

## Decision

Each card on the Collection screen has a **Merge** button. Its editor renames a game, adds other
games to it, splits a box back out, and chooses the listing and the cover. It is one save:
`POST /api/board-games/:id/merge` applies all of it or none of it.

1. **A merge moves the records of the title it adds.** Plays move, with who was at the table.
   "Knows the rules" claims move, and a person who has one on both keeps the newer date. Tags,
   links, and ways to play are added to the ones the game has.
2. **`board_game_merged_titles` remembers what came from where.** Each row is one merged title: its
   old row, its owner settings, the ids of its plays, and its claims, tags, links, and ways to
   play. Each of those also says what the combined game has of its own, so a split can tell a
   record that belongs to the game from one that a merged title brought.
3. **A split gives them back.** Splitting out the box that IS a merged title brings that title back
   with its id, its settings, and its records. A record that it alone brought leaves the combined
   game. One that another title also brought stays.
4. **What happened on the combined game stays there.** A play logged after the merge does not move
   on a split. A claim that somebody took back does not return. A claim that a play renewed stays on
   both.
5. **A box that was never a title starts a new game** with the combined game's tags. It gets no
   plays and no claims, because a claim is stated and never invented.
6. **A split works on the name of a box.** Two copies of one box go together, because a grouping
   rule is about the name.
7. **The survivor's own settings are the ones in use**: its notes, its corrected numbers, its chosen
   cover, and whether it is off the shelf. The other title's settings wait in the merge record.
8. **An old id still answers.** `resolveBoardGameId()` follows a merged title to the game it is in,
   so a queue entry that names it still opens and still logs a play.
9. **Every edit except the cover writes an owner rule for each box of the game**
   (`board_game_groupings`, `source = 'owner'`), and the import reads those before anything else. A
   cover is an owner setting (`board_game_overrides.image_path`), which no import writes.
10. **An edit does not move the boxes of another game.** A new name can match the boxes of another
    game, and the next import would then move them and delete that game. The save groups the shelf
    with the rules before and after the edit, and each other game alone with the edited ones, and
    writes an owner rule for each box that would move. A box that a prefix rule places needs none.
11. **One save splits first, then adds, then renames**, so a title that leaves takes nothing from a
    title that arrives. The editor refuses to take the last box out of a game, and refuses to add a
    game that has no box, because no rule can name it.
12. **An import keeps the id a game has.** Two names that differ only by a symbol make the same id,
    and the order of the rows chose which one got it. A box that is its own game now keeps its id,
    and a new box does not get an id that an owner rule or another box has.
13. **A person takes back a claim for good.** Taking one back on the combined game removes it from
    the merge records. When two ids of one person are joined, the newer date stays.

## Context

[The grouping rules are rows](2026-08-23-the-collections-grouping-rules-are-rows-not-source.md)
said a screen would edit them. The absorbed app had that screen, the absorb brought the rows, and
nothing here could change one.

The absorbed app's merge deleted the added title's row. Its claims, links, ways to play, and
settings were deleted with it by their foreign keys. Its plays moved and could not move back,
because nothing said which ones they were. A split made a new, empty game.

## Why

- A merge is a correction somebody makes while they learn how the shelf is grouped, so it must be
  possible to take it back. That needs the facts from before the merge, and they exist only at the
  moment of the merge.
- The alternative was to keep the merged title's row and hide it. Every read of the collection, the
  pick, the sync, and the play log would then need to know about hidden titles.
- Undo and Redo do not cover the board-game collection (`routes/undoSnapshot.ts`), so the split is
  the way back, and the editor says what a split will do before it is saved.

## Limits

- A box bought later whose name matches a prefix rule, or a title that was merged away, can make
  that title again. A rule is about one box name. Merge it again: the plays of both stay together.
- A game's numbers (players, time, complexity) follow its boxes at the next sync, not at the save.

## Evidence

- `server/src/store/db/boardgameMerge.test.ts`: what moves on a merge and returns on a split, the
  edit after `applyBoardGameSync()` and after the CSV reader, and a restart with a changed seed.
- `server/src/routes/boardGameMergeRoutes.test.ts`: the HTTP contract, with a stub upstream.
- `e2e/merge-editor-test.ts`: the editor in all four windows, checked against the database.
