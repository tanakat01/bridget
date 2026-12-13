import { BLACK, PASS, WHITE } from "./bridget-rules.mjs";

const TILE = ["#d2dec4", "#dbe6cd"];
const COLORS = {
  [BLACK]: ["#37574b", "#254438", "#183327"],
  [WHITE]: ["#fff8e2", "#e3d9bb", "#c9bd9d"],
};

function rotate(x, y, turns) {
  for (let turn = 0; turn < turns; turn++) [x, y] = [7 - y, x];
  return [x, y];
}

export function paintProjection(canvas, moves, rotation, path) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  const xScale = width / 18.2;
  const yScale = xScale * 0.55;
  const story = xScale * 0.86;
  const originX = width / 2;
  const originY = height * 0.30;

  function coords(x, y, z) {
    return [originX + (x - y) * xScale, originY + (x + y) * yScale - z * story];
  }

  function face(points, fill, stroke = "#546c55") {
    ctx.beginPath();
    for (const [index, point] of points.entries()) {
      const [x, y] = coords(...point);
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      face([[x, y, 0], [x + 1, y, 0], [x + 1, y + 1, 0], [x, y + 1, 0]], TILE[(x + y) % 2]);
    }
  }

  const cubes = [];
  const voxels = new Set();
  const winning = new Set(path);
  const key = (x, y, z) => x + "," + y + "," + z;
  for (const [index, move] of moves.entries()) {
    if (move === PASS) continue;
    const color = index % 2 === 0 ? BLACK : WHITE;
    for (const voxel of move.voxels) {
      const cell = Math.floor(voxel / 3);
      const [x, y] = rotate(cell % 8, Math.floor(cell / 8), rotation);
      const z = voxel % 3;
      cubes.push({ x, y, z, cell, color });
      voxels.add(key(x, y, z));
    }
  }
  cubes.sort((a, b) => (a.x + a.y + a.z) - (b.x + b.y + b.z));
  for (const { x, y, z, cell, color } of cubes) {
    const [top, sideX, sideY] = COLORS[color];
    if (!voxels.has(key(x, y + 1, z))) {
      face([[x, y + 1, z], [x + 1, y + 1, z], [x + 1, y + 1, z + 1], [x, y + 1, z + 1]], sideY);
    }
    if (!voxels.has(key(x + 1, y, z))) {
      face([[x + 1, y, z], [x + 1, y + 1, z], [x + 1, y + 1, z + 1], [x + 1, y, z + 1]], sideX);
    }
    if (!voxels.has(key(x, y, z + 1))) {
      const ink = winning.has(cell) ? "#85bf90" : top;
      face([[x, y, z + 1], [x + 1, y, z + 1], [x + 1, y + 1, z + 1], [x, y + 1, z + 1]], ink);
    }
  }
}
