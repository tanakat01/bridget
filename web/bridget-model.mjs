import { FEATURE_NAMES, TEMPO_FEATURE_NAMES } from "./bridget-ai.mjs";

export const BROWSER_MODEL_ID = "tempo-20261213";
export const LEGACY_BROWSER_MODEL_ID = "improvement-20261211";
export const REFERENCE_MODEL_ID = "reference-0.2.0";

export function modelOptions(model) {
  if (!model || model.version !== 1
    || !Array.isArray(model.features) || model.features.length !== FEATURE_NAMES.length
    || !model.features.every((name, index) => name === FEATURE_NAMES[index])) {
    throw new Error("unsupported BRIDGET model");
  }

  const validWeights = (weights) => Array.isArray(weights) && weights.length === FEATURE_NAMES.length
    && weights.every(Number.isFinite);
  if (model.format === "bridget-linear-weights" && validWeights(model.weights)) return { weights: model.weights };
  if (model.format === "bridget-search-model" && model.search) {
    const { width, routeBias, weights, phaseWeights, tempoWeights } = model.search;
    const validPhases = Array.isArray(phaseWeights) && phaseWeights.length === 3 && phaseWeights.every(validWeights);
    const validTempo = Array.isArray(tempoWeights) && tempoWeights.length === TEMPO_FEATURE_NAMES.length
      && tempoWeights.every(Number.isFinite) && Array.isArray(model.tempoFeatures)
      && model.tempoFeatures.length === TEMPO_FEATURE_NAMES.length
      && model.tempoFeatures.every((name, index) => name === TEMPO_FEATURE_NAMES[index]);
    if (Number.isInteger(width) && width >= 1 && width <= 512
      && Number.isFinite(routeBias) && routeBias >= 0 && routeBias <= 50
      && (weights === undefined || validWeights(weights)) && (phaseWeights === undefined || validPhases)
      && (tempoWeights === undefined || validTempo)) {
      return { width, routeBias, weights, phaseWeights, ...(tempoWeights ? { tempoWeights } : {}) };
    }
  }
  throw new Error("unsupported BRIDGET model");
}
