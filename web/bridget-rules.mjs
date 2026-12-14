// GPCC 2026 Bridget. The only public move identifiers are the tokens in the log.
export const RULES_ID = "gpcc-2026";
export const MAX_PLIES = 56;
export const BLACK = 1;
export const WHITE = 2;
export const PASS = Object.freeze({ id: 0, token: "pass" });
export const PIECES = Object.freeze(["L", "S", "T", "O"]);
export const STOCK = Object.freeze([4, 4, 4, 2]);

const SIZE = 8;
const CELLS = SIZE * SIZE;
const NORTH = 0xffn;
const SOUTH = NORTH << 56n;
const WEST = 0x0101010101010101n;
const EAST = WEST << 7n;
const BORDER = NORTH | SOUTH | WEST | EAST;
const SHAPES = [
  [[0, 0, 0], [1, 0, 0], [2, 0, 0], [0, 1, 0]],
  [[0, 0, 0], [1, 0, 0], [1, 1, 0], [2, 1, 0]],
  [[0, 0, 0], [1, 0, 0], [2, 0, 0], [1, 1, 0]],
  [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]],
];

export const CELL_BITS = Array.from({ length: CELLS }, (_, cell) => 1n << BigInt(cell));
export const NEIGHBORS = Array.from({ length: CELLS }, (_, cell) => {
  const x = cell % SIZE;
  const y = Math.floor(cell / SIZE);
  const cells = [];
  if (x > 0) cells.push(cell - 1);
  if (x + 1 < SIZE) cells.push(cell + 1);
  if (y > 0) cells.push(cell - SIZE);
  if (y + 1 < SIZE) cells.push(cell + SIZE);
  return cells;
});

export function opponent(color) {
  return BLACK + WHITE - color;
}

export function colorName(color) {
  return ["draw", "black", "white"][color];
}

function rotations(shape) {
  const variants = new Map();
  const add = (cubes) => {
    const minima = [0, 1, 2].map((axis) => Math.min(...cubes.map((cube) => cube[axis])));
    const normalized = cubes.map((cube) => cube.map((value, axis) => value - minima[axis]));
    const key = normalized.map((cube) => cube.join("")).sort().join(",");
    if (!variants.has(key)) variants.set(key, normalized);
  };
  add(shape);
  for (const cubes of variants.values()) {
    add(cubes.map(([x, y, z]) => [x, -z, y]));
    add(cubes.map(([x, y, z]) => [z, y, -x]));
  }
  return [...variants.values()];
}

function coord(voxel) {
  const cell = Math.floor(voxel / 3);
  return "abcdefgh"[cell % SIZE] + (Math.floor(cell / SIZE) + 1) + "." + (voxel % 3 + 1);
}

function tokenFor(piece, voxels) {
  return PIECES[piece] + "@" + voxels.map(coord).join(",");
}

function buildCatalog() {
  const catalog = [PASS];
  const byToken = new Map([[PASS.token, PASS]]);
  for (const [piece, shape] of SHAPES.entries()) {
    for (const cubes of rotations(shape)) {
      const width = 1 + Math.max(...cubes.map(([x]) => x));
      const depth = 1 + Math.max(...cubes.map(([, y]) => y));
      for (let y = 0; y <= SIZE - depth; y++) {
        for (let x = 0; x <= SIZE - width; x++) {
          const voxels = cubes.map(([dx, dy, z]) => ((y + dy) * SIZE + x + dx) * 3 + z);
          voxels.sort((a, b) => a - b);
          const columns = [];
          let mask = 0n;
          let valid = true;
          for (const voxel of voxels) {
            const cell = Math.floor(voxel / 3);
            const z = voxel % 3;
            const last = columns.at(-1);
            if (last?.cell === cell) {
              if (last.after !== z) {
                valid = false;
                break;
              }
              last.after++;
            } else {
              columns.push({ cell, before: z, after: z + 1 });
              mask |= CELL_BITS[cell];
            }
          }
          if (!valid) continue;
          const token = tokenFor(piece, voxels);
          if (byToken.has(token)) continue;
          const move = { id: catalog.length, piece, token, voxels, columns, mask };
          catalog.push(move);
          byToken.set(token, move);
        }
      }
    }
  }
  return { catalog, byToken };
}

const { catalog: moveCatalog, byToken: movesByToken } = buildCatalog();
const placements = moveCatalog.slice(1);
const placementsForPiece = PIECES.map((_, piece) => placements.filter((move) => move.piece === piece));
const coverings = Array.from({ length: CELLS }, () => [[], [], []]);
for (const move of placements) {
  for (const { cell, before } of move.columns) {
    if (before > 0) coverings[cell][before].push(move);
  }
}

export function moveFromId(id) {
  return Number.isInteger(id) && id >= 0 ? moveCatalog[id] : undefined;
}

export function parseMove(token) {
  if (typeof token !== "string") return undefined;
  const exact = movesByToken.get(token);
  if (exact) return exact;
  const match = /^([LSTO])@([a-h][1-8]\.[1-3](?:,[a-h][1-8]\.[1-3]){3})$/i.exec(token);
  if (!match) return undefined;
  const piece = PIECES.indexOf(match[1].toUpperCase());
  const voxels = match[2].toLowerCase().split(",").map(([x, y, , z]) => (
    (8 * (Number(y) - 1) + "abcdefgh".indexOf(x)) * 3 + Number(z) - 1
  ));
  voxels.sort((a, b) => a - b);
  return movesByToken.get(tokenFor(piece, voxels));
}

export function fits(heights, move) {
  for (const column of move.columns) {
    if (heights[column.cell] !== column.before) return false;
  }
  return true;
}

export function remaining(game, color) {
  const offset = (color - 1) * PIECES.length;
  return Array.from(game.hands.subarray(offset, offset + PIECES.length));
}

// Heights never decrease. A cover can only become legal if none of its
// required columns is already higher than the placement requires.
export function canEverCover(game, cell, color) {
  const height = game.heights[cell];
  if (height === 0 || height === 3) return false;
  const offset = (color - 1) * PIECES.length;
  placement: for (const move of coverings[cell][height]) {
    if (!game.hands[offset + move.piece]) continue;
    for (const { cell, before } of move.columns) {
      if (game.heights[cell] > before) continue placement;
    }
    return true;
  }
  return false;
}

export function canPlace(game, color = game.turn) {
  const offset = (color - 1) * PIECES.length;
  for (let piece = 0; piece < PIECES.length; piece++) {
    if (game.hands[offset + piece] === 0) continue;
    for (const move of placementsForPiece[piece]) {
      if (fits(game.heights, move)) return true;
    }
  }
  return false;
}

export function legalMoves(game) {
  if (game.outcome) return [];
  const offset = (game.turn - 1) * PIECES.length;
  const moves = [];
  for (const move of placements) {
    if (game.hands[offset + move.piece] && fits(game.heights, move)) moves.push(move);
  }
  return moves.length ? moves : [PASS];
}

function connected(bits, source, target) {
  if (!(bits & source) || !(bits & target)) return false;
  let flood = bits & source;
  while (!(flood & target)) {
    const expansion = ((flood & ~EAST) << 1n) | ((flood & ~WEST) >> 1n)
      | (flood << 8n) | (flood >> 8n);
    const next = flood | (expansion & bits);
    if (next === flood) return false;
    flood = next;
  }
  return true;
}

export function bridges(bits) {
  return connected(bits, NORTH, SOUTH) || connected(bits, WEST, EAST);
}

export function winningPlacement(game, moves) {
  const bits = game.visible[game.turn];
  for (const move of moves) {
    if (move !== PASS && bridges(bits | move.mask)) return move;
  }
  return undefined;
}

export function winningPath(game, color) {
  for (const [sources, targets] of [[NORTH, SOUTH], [WEST, EAST]]) {
    const previous = new Int8Array(CELLS).fill(-2);
    const queue = [];
    for (let cell = 0; cell < CELLS; cell++) {
      if (game.tops[cell] === color && (CELL_BITS[cell] & sources)) {
        queue.push(cell);
        previous[cell] = -1;
      }
    }
    for (let index = 0; index < queue.length; index++) {
      const cell = queue[index];
      if (CELL_BITS[cell] & targets) {
        const path = [];
        for (let next = cell; next !== -1; next = previous[next]) path.push(next);
        return path.reverse();
      }
      for (const next of NEIGHBORS[cell]) {
        if (previous[next] !== -2 || game.tops[next] !== color) continue;
        previous[next] = cell;
        queue.push(next);
      }
    }
  }
  return [];
}

function countBits(bits) {
  let count = 0;
  while (bits) {
    bits &= bits - 1n;
    count++;
  }
  return count;
}

export function edgeCounts(game) {
  return [countBits(game.visible[BLACK] & BORDER), countBits(game.visible[WHITE] & BORDER)];
}

export function newGame() {
  return {
    heights: new Uint8Array(CELLS),
    tops: new Uint8Array(CELLS),
    visible: [0n, 0n, 0n],
    hands: Uint8Array.from([...STOCK, ...STOCK]),
    turn: BLACK,
    ply: 0,
    outcome: null,
  };
}

// For search and replay after the caller has obtained or validated a legal move.
export function applyLegalMove(game, move) {
  const turn = opponent(game.turn);
  if (move === PASS) return { ...game, turn, ply: game.ply + 1 };

  const heights = game.heights.slice();
  const tops = game.tops.slice();
  const hands = game.hands.slice();
  for (const { cell, after } of move.columns) {
    heights[cell] = after;
    tops[cell] = game.turn;
  }
  hands[(game.turn - 1) * PIECES.length + move.piece]--;
  const visible = game.visible.slice();
  visible[game.turn] |= move.mask;
  visible[turn] &= ~move.mask;

  const next = { heights, tops, hands, visible, turn, ply: game.ply + 1, outcome: null };
  if (bridges(visible[game.turn])) {
    next.outcome = { winner: game.turn, reason: "bridge", edge: edgeCounts(next) };
  } else if (!canPlace(next, turn) && !canPlace(next, game.turn)) {
    const edge = edgeCounts(next);
    const winner = edge[0] === edge[1] ? 0 : edge[0] > edge[1] ? BLACK : WHITE;
    next.outcome = { winner, reason: "stalemate", edge };
  }
  return next;
}

export function playMove(game, move) {
  if (game.outcome) throw new Error("game is already over");
  if (!move || moveFromId(move.id) !== move) throw new Error("unknown move");
  if (move === PASS) {
    if (canPlace(game)) throw new Error("pass is legal only when no piece fits");
  } else {
    if (game.hands[(game.turn - 1) * PIECES.length + move.piece] === 0) {
      throw new Error("no copies of " + PIECES[move.piece] + " remain");
    }
    if (!fits(game.heights, move)) throw new Error("occupied or unsupported placement");
  }
  return applyLegalMove(game, move);
}

const symmetries = [false, true].flatMap((swap) => [false, true].flatMap((flipY) => (
  [false, true].map((flipX) => Array.from({ length: CELLS }, (_, cell) => {
    let x = cell % SIZE;
    let y = Math.floor(cell / SIZE);
    if (swap) [x, y] = [y, x];
    return (flipY ? SIZE - 1 - y : y) * SIZE + (flipX ? SIZE - 1 - x : x);
  }))
)));

export function inverseSymmetry(symmetry) {
  return symmetry === 5 || symmetry === 6 ? symmetry ^ 3 : symmetry;
}

export function transformMove(move, symmetry) {
  if (!move || move === PASS || symmetry === 0) return move;
  const map = symmetries[symmetry];
  const voxels = move.voxels.map((voxel) => 3 * map[Math.floor(voxel / 3)] + voxel % 3);
  return movesByToken.get(tokenFor(move.piece, voxels.sort((a, b) => a - b)));
}

function boardCodes(game) {
  const cells = new Uint8Array(CELLS);
  for (let cell = 0; cell < CELLS; cell++) {
    cells[cell] = game.heights[cell] * 3 + game.tops[cell];
  }
  return cells;
}

export function canonicalPosition(game) {
  const cells = boardCodes(game);
  let board = String.fromCharCode(...cells);
  let symmetry = 0;
  for (let index = 1; index < symmetries.length; index++) {
    const alternate = String.fromCharCode(...symmetries[inverseSymmetry(index)].map((cell) => cells[cell]));
    if (alternate < board) {
      board = alternate;
      symmetry = index;
    }
  }
  return { key: String.fromCharCode(game.turn, ...game.hands) + board, symmetry };
}

export function positionKey(game, symmetric = false) {
  if (symmetric) return canonicalPosition(game).key;
  return String.fromCharCode(game.turn, ...game.hands, ...boardCodes(game));
}

export function perft(game, depth) {
  if (!Number.isInteger(depth) || depth < 0) throw new Error("invalid depth");
  if (depth === 0 || game.outcome) return 1;
  const moves = legalMoves(game);
  if (depth === 1) return moves.length;
  let count = 0;
  for (const move of moves) count += perft(applyLegalMove(game, move), depth - 1);
  return count;
}
