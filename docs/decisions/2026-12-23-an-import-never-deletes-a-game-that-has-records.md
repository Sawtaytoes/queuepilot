# An import never deletes a game that has records

- **Status:** Accepted
- **Date:** 2026-12-23
- **Type:** Data model / correctness
- **Supersedes:** items 10 and 12 of [A merge remembers what each title brought](2026-12-22-a-merge-remembers-what-each-title-brought.md)
- **Superseded by:** —

## Decision

1. **A box stays in its game.** An import matches only a NEW box by its name. A box that is on the
   shelf keeps its game, and the game keeps its id and its name, unless an owner rule or a prefix
   rule says otherwise.
2. **A new base game joins the game of its edition.** When an edition is a game of its own and the
   shorter-named base arrives, the base becomes one more box of that game. The game keeps its id,
   its name, its listing, its cover, and its records, so no record moves. The Merge editor can split
   the base out or rename the game.
   - When two editions are two games, the base starts a third game, because either could be meant.
   - An edition that somebody confirmed as a game of its own stays alone. So does one that a family
     rule names without its base.
3. **A sold game stays, off the shelf.** This does not change: the sync marks it removed, and it
   comes back with its records when the box does, or when a box with the game's own name does. When
   one of two boxes is sold, the game stays on the shelf.
4. **A listing with a new name is the same box.** The import knows it by its BoardGameGeek id, when
   one old name left the collection and one new name arrived for that id. The owner's rules and the
   merge records that name the box follow it. When the new name already belongs to another box, a
   rule, or a merged title, nothing is renamed, and each game keeps its own records.
5. **A rule that moves every box of a game merges the game.** The import calls the merge that the
   Merge editor uses, so the records move, and a split brings the game back. A game that the rule
   makes new starts with that game's settings: its notes, its cover, its corrected numbers, its kind
   of play, and the owner's choice about the shelf.
6. **The last step deletes only a game with no box and nothing a person gave it.** A play, a "knows
   the rules" record, a tag, a link, a way to play, a merged title, a note, a chosen cover, a
   corrected number, or the owner's choice about the shelf each keep the game. What only the server
   wrote does not. A new box never takes the id of another game, also one that is
   off the shelf or has no box, unless it has that game's name.
7. **A failed or empty answer writes nothing.** This does not change. A short answer takes games off
   the shelf until the next good one, and costs no record.

## Context

The import built every game again from the names of the boxes, and then deleted each imported game
that had no box left. The foreign keys deleted its plays and its other records with it, without an
error. An edition that was a game of its own lost everything when its base game was bought. A new
prefix rule, and a listing with a new name, could do the same.

## Why

- The records belong to the game that people played. Buying another box does not change that game.
- Moving the edition's records to a new base game was the other choice. The game would then change
  its id, its name, its picture, and its numbers in one night, and nobody asked for that.
- Item 10 of the earlier record wrote an owner rule for each box at risk after an edit. An edit of
  only the cover did not do it, and a purchase without an edit had no protection. Now no box is at
  risk, so that code is gone.

## Limits

- When the answer leaves out one box of a game and the game stays, the import forgets that box, as
  it does for a sold one. When the box is back, it is matched by its name or by an owner rule. The
  game's numbers come from the boxes that are left until then.
- Two listings that pass a name on in one night (A becomes B, and B becomes C) are not followed. No
  record is lost, but one game too many is on the shelf until somebody merges it.
- A box with no BoardGameGeek id that gets a new name is a new box. The old game stays with its
  records until somebody merges the two.

## Evidence

- `server/src/store/db/boardgameImportRecords.test.ts`: each case above through the real sync and the
  CSV import, a search through random shelves, and a test that fails when a new table hangs off
  `board_games` and the last step does not know it.
- `server/src/boardgames/jobs/syncBgg.test.ts`: a failed, empty, and short answer.
