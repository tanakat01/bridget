import { BROWSER_MODEL_ID, modelOptions } from "./bridget-model.mjs";
import { makeRecord, replay } from "./bridget-records.mjs";
import { isEndgame } from "./bridget-verification.mjs";
import { loadWasmEngine } from "./bridget-wasm.mjs";

async function loadModel() {
  const response = await fetch(new URL(`./models/${BROWSER_MODEL_ID}.json`, import.meta.url));
  if (!response.ok) throw new Error("could not load the evaluation model");
  return modelOptions(await response.json());
}

let ready;
self.onmessage = async ({ data: { id, moves } }) => {
  try {
    const { game } = replay({ ...makeRecord(), moves });
    ready ??= Promise.all([loadWasmEngine(), loadModel()]);
    const [engine, model] = await ready;
    const result = engine.chooseMove(game, {
      ...model, width: 22, movetime: 15_000, searchToDeadline: true, multiPV: 5, verifyDecisive: true,
      verifyAllMoves: isEndgame(game),
      onProgress: (event) => self.postMessage({ id, ...event }),
    });
    const lines = result.lines.map(({ move, score, pv }) => ({
      token: move.token, score, pv: pv?.map(({ token }) => token) ?? [move.token],
    }));
    const token = result.move?.token;
    if (token) {
      const index = lines.findIndex((line) => line.token === token);
      const chosen = index < 0 ? { token, score: result.score, pv: [token] } : lines.splice(index, 1)[0];
      chosen.bounds = result.verification?.moveBounds;
      lines.unshift(chosen);
    }
    self.postMessage({ id, type: "done", token, depth: result.depth, lines: lines.slice(0, 5),
      nodes: result.nodes + (result.verification?.nodes ?? 0) });
  } catch {
    ready = undefined;
    self.postMessage({ id, type: "error" });
  }
};
