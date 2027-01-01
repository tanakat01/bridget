import { SEARCH_LEVELS, WIN, chooseMove } from "./bridget-ai.mjs";
import { BOOK_PLIES, loadOpeningBook, openingBookChoice } from "./bridget-book.mjs";
import { BROWSER_MODEL_ID, LEGACY_BROWSER_MODEL_ID, REFERENCE_MODEL_ID, modelOptions } from "./bridget-model.mjs";
import { makeRecord, replay } from "./bridget-records.mjs";
import { STUDY_BOOK_ID, loadStudyShard, studyBookChoice, studyShard } from "./bridget-study-book.mjs";
import { WASM_SEARCH_LIMITS, loadWasmEngine } from "./bridget-wasm.mjs";
import { VERIFICATION_FRACTION, isEndgame, verifyWithJavaScript } from "./bridget-verification.mjs";

const models = new Map();
const books = new Map();
const studyShards = new Map();
let wasmEngine;

async function loadModel(id) {
  const response = await fetch(new URL("./models/" + id + ".json", import.meta.url));
  if (!response.ok) throw new Error("could not load browser AI model (" + response.status + ")");
  return modelOptions(await response.json());
}

self.onmessage = async ({ data }) => {
  try {
    if (!Object.hasOwn(SEARCH_LEVELS, data.level)) throw new Error("unknown search level");
    const preset = SEARCH_LEVELS[data.level];
    const veryDeep = data.level === "very-deep";
    const studyBook = data.studyBook ?? STUDY_BOOK_ID;
    const model = data.model ?? BROWSER_MODEL_ID;
    const browserModel = model === BROWSER_MODEL_ID || model === LEGACY_BROWSER_MODEL_ID;
    const { game } = replay({ ...makeRecord(), moves: data.moves });
    const verifyAllMoves = isEndgame(game) || data.knownWin === true;
    let preferredMove;
    if (model === BROWSER_MODEL_ID && preset.searchToDeadline && studyBook === STUDY_BOOK_ID && !game.outcome) {
      const placed = studyShard(game);
      if (!studyShards.has(placed)) studyShards.set(placed, loadStudyShard(placed).catch(() => null));
      const choice = studyBookChoice(await studyShards.get(placed), game, data.seed);
      const provedNonLoss = choice?.bounds?.[0] >= 0 && choice.bounds[0] === choice.bounds[1];
      const decisiveEstimate = Math.abs(choice?.score) === WIN || Math.abs(choice?.rank) === WIN;
      const useBook = verifyAllMoves ? choice?.bounds?.[0] === 1
        : choice && (provedNonLoss || (!decisiveEstimate && choice.bounds?.[1] !== -1));
      if (useBook) {
        const { move, score, depth, bounds } = choice;
        self.postMessage({ id: data.id, token: move.token, score, depth, bounds, backend: "opening-book", book: STUDY_BOOK_ID });
        return;
      }
      preferredMove = choice?.move;
    }
    if (browserModel && typeof data.openingBook === "string" && game.ply < BOOK_PLIES) {
      const id = data.openingBook;
      if (!books.has(id)) books.set(id, loadOpeningBook(id).catch(() => null));
      const book = await books.get(id);
      const choice = book?.model === model ? openingBookChoice(book, game, data.seed) : null;
      if (choice && choice.score !== -WIN && !veryDeep && !verifyAllMoves) {
        const { move, score, depth } = choice;
        self.postMessage({ id: data.id, token: move.token, score, depth, backend: "opening-book" });
        return;
      }
      preferredMove ??= choice?.move;
    }
    let options = preset;
    if (browserModel) {
      if (!models.has(model)) models.set(model, loadModel(model));
      const { width, ...evaluation } = await models.get(model);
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
          const limits = browserModel ? WASM_SEARCH_LIMITS[data.level] : undefined;
          result = engine.chooseMove(game, { ...options, ...limits, verifyDecisive: preset.searchToDeadline, verifyAllMoves });
        } catch {
          wasmEngine = Promise.resolve(null);
        }
      }
    }
    const backend = result ? "rust-wasm" : "javascript";
    if (!result) {
      const clock = () => performance.now();
      const start = clock();
      const reserve = options.movetime * VERIFICATION_FRACTION;
      const searchTime = verifyAllMoves ? options.movetime - reserve : options.movetime;
      const verificationReserve = !verifyAllMoves && preset.searchToDeadline ? reserve : 0;
      result = chooseMove(game, { ...options, movetime: searchTime, clock, verificationReserve });
      if (verifyAllMoves || (preset.searchToDeadline && Math.abs(result.score) === WIN)) {
        result = verifyWithJavaScript(game, result, options.movetime - (clock() - start), clock);
      }
    }
    const { move, score, depth, nodes, verification } = result;
    self.postMessage({ id: data.id, token: move?.token, score, depth, nodes: nodes + (verification?.nodes ?? 0),
      bounds: verification?.moveBounds, backend });
  } catch (error) {
    self.postMessage({ id: data.id, error: error.message });
  }
};
