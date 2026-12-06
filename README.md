# Rubik's Cube solver

Entry for make.fun `rubiks-cube-solver-01-run-20261206`: build the best
Rubik's Cube solver. One program answers a set of 10 scrambled cubes, each
as short as possible in the half-turn metric.

## How it works

`main.ts` is a from-scratch implementation of Herbert Kociemba's two-phase
algorithm, in a single file, plain JavaScript run by Node 22:

- The cube is a cubie model (corner/edge permutation + orientation). The six
  face turns are derived from the 3D geometry of the net, not copied from a
  table: each turn rotates one layer of facelets by -90 degrees about the
  face's outward normal.
- Phase 1 searches for a short sequence that brings the cube into the
  subgroup G1 (all corners and edges oriented, the four middle-layer edges
  in the middle layer), guided by pruning tables over (slice, twist),
  (slice, flip) and (twist, flip). Phase 2 then solves inside G1 using only
  the ten moves that keep it there, guided by pruning tables over (corner
  permutation, slice permutation) and (edge permutation, slice permutation).
  All tables are built at startup by breadth-first search; nothing is shipped
  as data.
- The search is iterative-deepening over the phase-1 depth, keeps the
  shortest solution found, and stops on a fixed node budget. It counts nodes,
  never the wall clock, so two runs write identical bytes.
- The same search runs in three orientations (the UD, FB and LR axes), by
  rotating the cube's facelet string, plus on the inverse cube, and the
  shortest of the four solutions is kept.

## Run

Node 22 runs `node main.ts`. It reads each instance from `/input/<id>/cube.txt`
(a 54-letter facelet string, Kociemba order) and writes
`/output/<id>/solution.txt` (moves separated by spaces). For a local run:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Score

On the kit's practice set the program scores **702,992** (lengths 19, 20, 20,
20, 19, 20, 20, 18, 19, 16; the house baseline scores 585,405 there), in
about 14 seconds for the whole set — inside the 60-second wall budget.
