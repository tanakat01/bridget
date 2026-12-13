import { writeFileSync } from "node:fs";
import { moveFromId } from "../web/bridget-rules.mjs";

// ID 0 is pass. Each other entry contributes its piece type and four voxels.
const bytes = [];
for (let id = 1, move; (move = moveFromId(id)); id++) {
  bytes.push(move.piece, ...move.voxels);
}
writeFileSync(process.argv[2], Uint8Array.from(bytes));
