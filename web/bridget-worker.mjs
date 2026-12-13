import { SEARCH_LEVELS, chooseMove } from "./bridget-ai.mjs";
import { BOOK_PLIES, OPENING_BOOK_ID, loadOpeningBook, openingBookChoice } from "./bridget-book.mjs";
import { BROWSER_MODEL_ID, REFERENCE_MODEL_ID, modelOptions } from "./bridget-model.mjs";
import { makeRecord, replay } from "./bridget-records.mjs";
import { WASM_SEARCH_LIMITS, loadWasmEngine } from "./bridget-wasm.mjs";

let defaultModel;
let wasmEngine;
let openingBook;

async function loadDefaultModel() {
  const response = await fetch(new URL("./models/" + BROWSER_MODEL_ID + ".json", import.meta.url));
  if (!response.ok) throw new Error("could not load browser AI model (" + response.status + ")");
  return modelOptions(await response.json());
}

self.onmessage = async ({ data }) => {
  try {
    if (!Object.hasOwn(SEARCH_LEVELS, data.level)) throw new Error("unknown search level");
    const preset = SEARCH_LEVELS[data.level];
    const model = data.model ?? BROWSER_MODEL_ID;
    const { game } = replay({ ...makeRecord(), moves: data.moves });
    let preferredMove;
    if (model === BROWSER_MODEL_ID && data.openingBook === OPENING_BOOK_ID && game.ply < BOOK_PLIES) {
      openingBook ??= loadOpeningBook().catch(() => null);
      const choice = openingBookChoice(await openingBook, game, data.seed);
      if (choice && !preset.searchToDeadline) {
        const { move, score, depth } = choice;
        self.postMessage({ id: data.id, token: move.token, score, depth, backend: "opening-book" });
        return;
      }
      preferredMove = choice?.move;
    }
    let options = preset;
    if (model === BROWSER_MODEL_ID) {
      defaultModel ??= loadDefaultModel();
      const { width, ...evaluation } = await defaultModel;
      options = { ...preset, ...evaluation, preferredMove, width: data.level === "standard" ? width : preset.width };
    } else if (model !== REFERENCE_MODEL_ID) {
      throw new Error("unknown browser AI model");
    }
    let result;
    if (!options.phaseWeights && !options.routeBias) {
      wasmEngine ??= loadWasmEngine().catch(() => null);
      const engine = await wasmEngine;
      if (engine) {
        try {
          const limits = model === BROWSER_MODEL_ID && WASM_SEARCH_LIMITS[data.level];
          result = engine.chooseMove(game, limits ? { ...options, ...limits } : options);
        } catch {
          wasmEngine = Promise.resolve(null);
        }
      }
    }
    const backend = result ? "rust-wasm" : "javascript";
    result ??= chooseMove(game, options);
    const { move, score, depth, nodes } = result;
    self.postMessage({ id: data.id, token: move?.token, score, depth, nodes, backend });
  } catch (error) {
    self.postMessage({ id: data.id, error: error.message });
  }
};
