import { BLACK, WHITE, RULES_ID, colorName, legalMoves, newGame, parseMove, playMove } from "./bridget-rules.mjs";
import { ENGINE_VERSION, chooseMove } from "./bridget-ai.mjs";

const COMMANDS = [
  "protocol_version", "name", "version", "known_command", "list_commands", "new_game",
  "play", "genmove", "all_legal", "final_score", "showboard", "quit",
];

function colorFromToken(token) {
  if (["b", "black"].includes(token?.toLowerCase())) return BLACK;
  if (["w", "white"].includes(token?.toLowerCase())) return WHITE;
  throw new Error("expected B or W");
}

function budgetFromArgs(args) {
  if (args.length === 1) return {};
  const [_, kind, limit] = args;
  const value = Number(limit);
  if (args.length !== 3 || !["nodes", "movetime"].includes(kind) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("expected genmove color [nodes N | movetime milliseconds]");
  }
  return kind === "movetime" ? { movetime: value, nodes: Infinity } : { nodes: value };
}

export function createProtocol() {
  let game = newGame();
  const reply = (ok, id, result = "", quit = false) => ({
    quit,
    output: (ok ? "=" : "?") + id + (result ? " " + result : "") + "\n\n",
  });

  return (line) => {
    const input = line.split("#", 1)[0].trim();
    if (!input) return { output: "", quit: false };
    const parts = input.split(/\s+/);
    const id = /^\d+$/.test(parts[0]) ? parts.shift() : "";
    const command = parts.shift();
    try {
      let result = "";
      switch (command) {
        case "protocol_version": result = "1"; break;
        case "name": result = "BRIDGET Reference"; break;
        case "version": result = ENGINE_VERSION; break;
        case "known_command": result = String(COMMANDS.includes(parts[0])); break;
        case "list_commands": result = COMMANDS.join("\n"); break;
        case "new_game": {
          if (parts.length !== 1 || parts[0] !== RULES_ID) throw new Error("expected new_game " + RULES_ID);
          game = newGame();
          break;
        }
        case "play": {
          if (parts.length !== 2) throw new Error("expected play color move");
          if (colorFromToken(parts[0]) !== game.turn) throw new Error("out of turn");
          game = playMove(game, parseMove(parts[1]));
          break;
        }
        case "genmove": {
          if (colorFromToken(parts[0]) !== game.turn) throw new Error("out of turn");
          const { move } = chooseMove(game, budgetFromArgs(parts));
          if (!move) throw new Error("game is already over");
          game = playMove(game, move);
          result = move.token;
          break;
        }
        case "all_legal": {
          if (colorFromToken(parts[0]) !== game.turn) throw new Error("out of turn");
          result = legalMoves(game).map(({ token }) => token).join(" ");
          break;
        }
        case "final_score": {
          if (!game.outcome) throw new Error("game is in progress");
          const { winner, reason, edge } = game.outcome;
          result = [colorName(winner), reason, ...edge].join(" ");
          break;
        }
        case "showboard": {
          const rows = Array.from({ length: 8 }, (_, y) => Array.from({ length: 8 }, (_, x) => {
            const cell = x + 8 * y;
            const color = game.tops[cell];
            return color ? colorName(color)[0] + game.heights[cell] : "..";
          }).join(" "));
          result = "\n" + rows.join("\n");
          break;
        }
        case "quit": return reply(true, id, "", true);
        default: return reply(false, id, "unknown command");
      }
      return reply(true, id, result);
    } catch (error) {
      return reply(false, id, error.message);
    }
  };
}
