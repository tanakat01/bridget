import {
  BLACK, WHITE, PASS, PIECES, edgeCounts, legalMoves, newGame, parseMove, playMove, remaining, winningPath,
} from "./bridget-rules.mjs";
import { ENGINE_VERSION, SEARCH_LEVELS } from "./bridget-ai.mjs";
import { createAnalysisView } from "./bridget-analysis-view.mjs";
import { OPENING_BOOK_ID } from "./bridget-book.mjs";
import { createEvaluationChart } from "./bridget-evaluation-chart.mjs";
import { translate } from "./bridget-language.mjs";
import { BROWSER_MODEL_ID, REFERENCE_MODEL_ID } from "./bridget-model.mjs";
import { makeRecord, recordEvaluation, recordResult, recordedEvaluations, replay } from "./bridget-records.mjs";
import { hasProvenWin } from "./bridget-verification.mjs";
import { STUDY_BOOK_ID } from "./bridget-study-book.mjs";
import { createStudyView } from "./bridget-study-view.mjs";
import { paintProjection } from "./bridget-projection.mjs";

const byId = (id) => document.getElementById(id);
const board = byId("board");
const cells = [];
const stockGroups = (prefix = "") => [[BLACK, "black"], [WHITE, "white"]].map(([color, side]) => ({
  color, label: byId(prefix + side + "-stock-label"), grid: byId(prefix + side + "-stock"),
  selectable: null, tiles: [],
}));
const playStocks = stockGroups();
const replayStocks = stockGroups("replay-");
const analysisStocks = stockGroups("analysis-");
const SESSION = "bridget-session-1";
let language = new URL(location.href).searchParams.get("lang") === "en" ? "en" : "ja";
const t = (key, values) => translate(language, key, values);
const playerName = (color) => t(color === BLACK ? "black" : "white");
const aiName = (level) => t("aiName", { level: t(level) });
const coordinate = (cell) => "ABCDEFGH"[cell % 8] + (Math.floor(cell / 8) + 1);

const staticText = Array.from(document.querySelectorAll("[data-en]"), (element) => ({ element, text: element.textContent }));
const staticLabels = Array.from(document.querySelectorAll("[data-en-label]"), (element) => ({ element, text: element.getAttribute("aria-label") }));

function applyLanguage() {
  const english = language === "en";
  document.documentElement.lang = language;
  document.title = t("title");
  for (const { element, text } of staticText) element.textContent = english ? element.dataset.en : text;
  for (const { element, text } of staticLabels) element.setAttribute("aria-label", english ? element.dataset.enLabel : text);
  const link = byId("language-link");
  const next = english ? "ja" : "en";
  const url = new URL(location.href);
  url.searchParams.set("lang", next);
  link.href = url;
  link.lang = link.hreflang = next;
  link.textContent = english ? "日本語" : "English";
  byId("home-link").href = english ? "./?lang=en" : "./";
}

let config = { mode: "human", color: BLACK, level: "standard", whiteLevel: "standard" };
let game = newGame();
let gameMoves = [];
let gameRecord = makeRecord({
  players: { black: t("you"), white: aiName(config.whiteLevel) },
  settings: { engineVersion: ENGINE_VERSION, aiModel: BROWSER_MODEL_ID, blackLevel: config.level, whiteLevel: config.whiteLevel },
});
let lastAi = null;
let liveOptions = new Map();
let liveMoves = [];
let livePass = false;
let focusCell = 0;

let mode = "play";
let projection = "top";
let rotation = 0;
let selected = null;
let anchor = null;
let orientation = 0;
let aiWorker = null;
let aiBusy = false;
let pendingTimer = null;
let thinkingTimer = null;
let requestId = 0;
let pause = false;
let workerError = null;
let playbackTimer = null;
let currentRecord = makeRecord();
let replayData = replay(currentRecord);
let replayIndex = 0;
let openedRecord = false;
let loadRevision = 0;
let liveEvaluationPly = null;
const renderStudy = createStudyView(byId("study-panel"), t, render);
const analysis = createAnalysisView(byId("analysis-panel"), t, render);
let analysisPlacement;

const renderEvaluation = createEvaluationChart(byId("evaluation-panel"), (ply) => {
  if (mode === "replay") {
    stopPlayback();
    seek(ply);
  } else {
    liveEvaluationPly = ply;
    renderEvaluation(gameRecord, liveEvaluationPly, language);
  }
});

for (let index = 0; index < 64; index++) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "cell";
  button.tabIndex = index === 0 ? 0 : -1;
  const height = document.createElement("span");
  height.className = "height";
  height.setAttribute("aria-hidden", "true");
  button.append(height);
  button.addEventListener("click", () => selectAnchor(index));
  button.addEventListener("focus", () => {
    cells[focusCell].button.tabIndex = -1;
    focusCell = index;
    button.tabIndex = 0;
  });
  button.addEventListener("keydown", (event) => {
    const steps = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -8, ArrowDown: 8 };
    const step = steps[event.key];
    if (!step) return;
    const next = index + step;
    if (next < 0 || next >= 64 || (Math.abs(step) === 1 && next >> 3 !== index >> 3)) return;
    event.preventDefault();
    cells[next].button.focus();
  });
  cells.push({ button, height });
  board.append(button);
}

function createStockTile(piece, selectable) {
  const tile = document.createElement(selectable ? "button" : "span");
  tile.className = "piece-tile";
  const label = document.createElement("strong");
  label.textContent = PIECES[piece];
  const count = document.createElement("span");
  tile.append(label, count);
  if (selectable) {
    tile.type = "button";
    tile.addEventListener("click", () => {
      selected = piece;
      anchor = null;
      orientation = 0;
      render();
    });
  }
  return { tile, count };
}

function renderStocks(stocks, position, { interactive = false, canChoose = false } = {}) {
  const humanColor = interactive && config.mode === "human" ? config.color : null;
  for (const stock of stocks) {
    const selectable = humanColor === stock.color;
    const side = playerName(stock.color);
    stock.label.textContent = humanColor === null ? side : t(selectable ? "ownStock" : "opponentStock", { side });
    if (stock.selectable !== selectable) {
      stock.selectable = selectable;
      stock.tiles = PIECES.map((_, piece) => createStockTile(piece, selectable));
      stock.grid.replaceChildren(...stock.tiles.map(({ tile }) => tile));
    }
    const reserve = remaining(position, stock.color);
    for (const [piece, { tile, count }] of stock.tiles.entries()) {
      count.textContent = "×" + reserve[piece];
      if (selectable) {
        tile.disabled = !canChoose || !liveMoves.some((move) => move.piece === piece);
        tile.setAttribute("aria-pressed", String(canChoose && selected === piece));
        tile.setAttribute("aria-label", t("piecesLeft", { piece: PIECES[piece], count: reserve[piece] }));
      }
    }
  }
}

function humanTurn() {
  return !game.outcome && config.mode === "human" && config.color === game.turn;
}

function placementsByAnchor(moves) {
  const options = new Map();
  for (const move of moves) {
    if (move === PASS) continue;
    const floor = move.voxels.find((voxel) => voxel % 3 === 0);
    const cell = Math.floor(floor / 3);
    const key = 4 * cell + move.piece;
    if (!options.has(key)) options.set(key, []);
    options.get(key).push(move);
  }
  return options;
}

function buildLiveOptions() {
  liveMoves = game.outcome ? [] : legalMoves(game);
  livePass = liveMoves[0] === PASS;
  liveOptions = placementsByAnchor(liveMoves);
  if (selected === null || !liveMoves.some((move) => move.piece === selected)) {
    selected = liveMoves.find((move) => move !== PASS)?.piece ?? null;
  }
  anchor = null;
  orientation = 0;
}

function selectAnchor(cell) {
  if (mode === "analysis" && byId("analysis-manual").open) {
    const editor = analysisPlacement;
    if (editor.piece !== null && projection === "top" && editor.options.has(4 * cell + editor.piece)) {
      editor.anchor = cell;
      editor.orientation = 0;
      render();
    }
    return;
  }
  if (mode !== "play" || !humanTurn() || !liveOptions.has(4 * cell + selected) || selected === null) return;
  anchor = cell;
  orientation = 0;
  render();
}

function candidateMoves() {
  if (anchor === null || selected === null) return [];
  return liveOptions.get(4 * anchor + selected) ?? [];
}

function submit(move, analysis) {
  const next = playMove(game, move);
  gameRecord.evaluations ??= gameRecord.moves.map(() => null);
  gameRecord.evaluations.push(recordEvaluation(analysis, game.turn));
  gameMoves.push(move);
  gameRecord.moves.push(move.token);
  game = next;
  liveEvaluationPly = null;
  gameRecord.result = recordResult(game);
  buildLiveOptions();
  persist();
  render();
  deferAi();
}

function persist() {
  try {
    localStorage.setItem(SESSION, JSON.stringify({ config, record: gameRecord }));
  } catch {
    // Play and explicit export are available even when browser storage is disabled.
  }
}

function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem(SESSION));
    if (!saved || !["human", "ai"].includes(saved.config?.mode)
      || ![BLACK, WHITE].includes(saved.config.color)
      || !Object.hasOwn(SEARCH_LEVELS, saved.config.level)) return;
    const loaded = replay(saved.record);
    gameRecord = saved.record;
    if (gameRecord.evaluations !== undefined) gameRecord.evaluations = recordedEvaluations(gameRecord);
    if (!loaded.moves.length && !gameRecord.settings?.aiModel) {
      gameRecord.settings = { ...gameRecord.settings, aiModel: BROWSER_MODEL_ID };
    }
    game = loaded.game;
    gameMoves = loaded.moves;
    config = { ...saved.config, whiteLevel: readLevel(saved.config.whiteLevel, saved.config.level) };
    pause = config.mode === "ai";
  } catch {
    // An obsolete or corrupted saved session cannot alter the game.
  }
}

function readLevel(level, fallback = "standard") {
  return Object.hasOwn(SEARCH_LEVELS, level) ? level : fallback;
}

function seatLevel(color) {
  return config.mode === "ai" && color === WHITE ? config.whiteLevel : config.level;
}

function status(position, reviewing) {
  if (position.outcome) {
    const { winner, reason } = position.outcome;
    const result = winner === 0 ? t("draw") : t("win", { side: playerName(winner) });
    return result + " · " + t(reason === "bridge" ? "bridge" : "stalemate");
  }
  const turn = { ply: position.ply + 1, side: playerName(position.turn) };
  if (reviewing) return t("turn", turn);
  if (workerError) return t("aiError");
  if (pause) return t("paused");
  return t(humanTurn() ? "humanTurn" : "aiTurn", turn);
}

function drawBoard(position, moves, preview, editor) {
  const path = position.outcome?.reason === "bridge" ? winningPath(position, position.outcome.winner) : [];
  const winning = new Set(path);
  const last = new Set((moves.at(-1)?.columns ?? []).map(({ cell }) => cell));
  const prospective = new Map((preview?.columns ?? []).map(({ cell, after }) => [cell, after]));
  const available = mode === "play" && humanTurn() && selected !== null;
  for (const [index, { button, height }] of cells.entries()) {
    const top = position.tops[index];
    const currentHeight = position.heights[index];
    const previewHeight = prospective.get(index) ?? 0;
    const canSet = editor ? editor.piece !== null && editor.options.has(4 * index + editor.piece)
      : available && liveOptions.has(4 * index + selected);
    button.dataset.top = top;
    button.dataset.height = currentHeight;
    button.classList.toggle("latest", last.has(index));
    button.classList.toggle("path", winning.has(index));
    button.classList.toggle("anchor", canSet);
    button.classList.toggle("preview", previewHeight > 0);
    button.setAttribute("aria-disabled", String(!canSet || projection !== "top"));
    const square = top === 0 ? t("empty") : t("square", { side: playerName(top), height: currentHeight });
    button.setAttribute("aria-label", [coordinate(index), square,
      canSet ? t("anchor") : "", previewHeight ? t("preview", { height: previewHeight }) : ""].filter(Boolean).join(t("separator")));
    height.textContent = previewHeight || currentHeight || "";
  }
  const solid = projection === "solid";
  byId("top-view").setAttribute("aria-pressed", String(!solid));
  byId("solid-view").setAttribute("aria-pressed", String(solid));
  board.style.visibility = solid ? "hidden" : "";
  byId("solid-panel").hidden = !solid;
  if (solid) paintProjection(byId("projection"), moves, rotation, path);
}

function renderPlay() {
  byId("game-title").textContent = t(config.mode === "ai" ? "botGame" : "humanGame");
  const count = edgeCounts(game);
  byId("black-edge").textContent = count[0];
  byId("white-edge").textContent = count[1];
  const ours = humanTurn();
  const canChoose = ours && !livePass;
  renderStocks(playStocks, game, { interactive: true, canChoose });
  const candidates = candidateMoves();
  let hint = "";
  if (game.outcome) hint = t("replayHint");
  else if (ours && livePass) hint = t("passHint");
  else if (!ours) hint = lastAiHint();
  else if (projection === "solid") hint = t("topHint");
  else if (!candidates.length) hint = t("selectHint");
  else hint = t("placementHint", { cell: coordinate(anchor) });
  byId("move-hint").textContent = hint;
  byId("orientation").hidden = !canChoose || !candidates.length;
  byId("orientation-count").textContent = (orientation + 1) + " / " + candidates.length;
  byId("prev-orientation").disabled = candidates.length < 2;
  byId("next-orientation").disabled = candidates.length < 2;
  byId("commit-move").hidden = !canChoose;
  byId("commit-move").disabled = !candidates.length || projection !== "top";
  byId("pass-move").hidden = !ours || !livePass;
  byId("pause-ai").hidden = config.mode !== "ai" || !!game.outcome || !!workerError;
  byId("pause-ai").textContent = t(pause ? "resume" : "pause");
  byId("retry-ai").hidden = !workerError;
  drawBoard(game, gameMoves, candidates[orientation]);
}

function renderReplay() {
  byId("game-title").textContent = t("replayGame");
  byId("timeline").max = replayData.moves.length;
  byId("timeline").value = replayIndex;
  byId("replay-step").textContent = replayIndex + " / " + replayData.moves.length;
  const atFirst = replayIndex === 0;
  const atLast = replayIndex === replayData.moves.length;
  byId("replay-start").disabled = atFirst;
  byId("replay-previous").disabled = atFirst;
  byId("replay-next").disabled = atLast;
  byId("replay-end").disabled = atLast;
  byId("replay-toggle").disabled = !replayData.moves.length;
  byId("replay-toggle").textContent = t(playbackTimer === null ? "play" : "stop");
  const list = byId("move-list");
  for (const [index, item] of Array.from(list.children).entries()) {
    const button = item.firstElementChild;
    if (index + 1 === replayIndex) button.setAttribute("aria-current", "step");
    else button.removeAttribute("aria-current");
  }
  const record = currentRecord;
  byId("record-status").textContent = record.moves.length
    ? t("recordPlayers", { black: record.players?.black || t("black"), white: record.players?.white || t("white") })
    : t("emptyRecord");
  const source = byId("record-source");
  const hasSource = typeof record.source?.url === "string" && /^https:\/\//i.test(record.source.url);
  source.hidden = !hasSource;
  if (hasSource) source.href = record.source.url;
  else source.removeAttribute("href");
  const position = replayData.positions[replayIndex];
  renderStocks(replayStocks, position);
  drawBoard(position, replayData.moves.slice(0, replayIndex));
}

function analysisPlacements() {
  const { anchor, piece, options } = analysisPlacement;
  return anchor === null || piece === null ? [] : options.get(4 * anchor + piece) ?? [];
}

function renderAnalysis() {
  const { position, moves } = analysis.render(language);
  renderStocks(analysisStocks, position);
  if (analysisPlacement?.position !== position) {
    const legal = position.outcome ? [] : legalMoves(position);
    analysisPlacement = { position, legal, options: placementsByAnchor(legal),
      piece: legal.find((move) => move !== PASS)?.piece ?? null, anchor: null, orientation: 0 };
  }
  const editor = analysisPlacement;
  const pass = editor.legal[0] === PASS;
  const placements = analysisPlacements();
  const open = byId("analysis-manual").open;
  const selector = byId("analysis-piece");
  for (const option of selector.options) option.disabled = !editor.legal.some((move) => move.piece === Number(option.value));
  selector.value = editor.piece ?? "";
  selector.disabled = editor.piece === null;
  byId("analysis-place-hint").textContent = position.outcome ? t("bookFinished") : pass ? t("passHint")
    : projection !== "top" ? t("topHint") : placements.length ? t("placementHint", { cell: coordinate(editor.anchor) }) : t("selectHint");
  byId("analysis-orientation").hidden = !placements.length || projection !== "top";
  byId("analysis-orientation-count").textContent = (editor.orientation + 1) + " / " + placements.length;
  byId("analysis-prev-orientation").disabled = byId("analysis-next-orientation").disabled = placements.length < 2;
  byId("analysis-commit").hidden = pass || !!position.outcome;
  byId("analysis-commit").disabled = !placements.length || projection !== "top";
  byId("analysis-pass").hidden = !pass;
  byId("game-title").textContent = t("analysisGame");
  byId("game-status").textContent = status(position, true);
  drawBoard(position, moves, open ? placements[editor.orientation] : undefined, open ? editor : undefined);
}

function render() {
  for (const view of ["play", "replay", "analysis", "study"]) {
    byId(view + "-tab").setAttribute("aria-pressed", String(mode === view));
    byId(view + "-panel").hidden = mode !== view;
  }
  const isStudy = mode === "study";
  const examining = mode === "analysis";
  byId("download").hidden = isStudy || examining;
  byId("evaluation-panel").hidden = isStudy || examining;
  if (examining) renderAnalysis();
  else if (isStudy) {
    byId("game-title").textContent = t("studyGame");
    const { position, moves } = renderStudy(language);
    drawBoard(position, moves);
    byId("game-status").textContent = status(position, true);
  } else {
    const isReplay = mode === "replay";
    if (isReplay) renderReplay();
    else renderPlay();
    const record = isReplay ? currentRecord : gameRecord;
    const position = isReplay ? replayData.positions[replayIndex] : game;
    renderEvaluation(record, isReplay ? replayIndex : liveEvaluationPly, language);
    byId("game-status").textContent = status(position, isReplay);
    byId("download").disabled = !record.moves.length;
  }
}

function stopAi() {
  requestId++;
  aiWorker?.terminate();
  aiWorker = null;
  aiBusy = false;
  clearTimeout(pendingTimer);
  pendingTimer = null;
  stopThinkingClock();
}

function startThinkingClock() {
  const elapsed = byId("thinking-elapsed");
  const start = performance.now();
  const update = () => {
    elapsed.textContent = t("elapsed", { seconds: Math.floor((performance.now() - start) / 1000) });
  };
  elapsed.hidden = false;
  update();
  thinkingTimer = setInterval(update, 1000);
}

function stopThinkingClock() {
  clearInterval(thinkingTimer);
  thinkingTimer = null;
  byId("thinking-elapsed").hidden = true;
}

function aiFailed(message) {
  stopAi();
  workerError = true;
  lastAi = message;
  render();
}

function lastAiHint() {
  if (!lastAi || typeof lastAi === "string") return lastAi ?? "";
  if (lastAi.backend === "opening-book") return t(lastAi.book === STUDY_BOOK_ID ? "studyOpening" : "opening");
  return t("search", {
    engine: lastAi.backend === "rust-wasm" ? "Rust/Wasm" : "JavaScript",
    depth: lastAi.depth,
    nodes: lastAi.nodes.toLocaleString(language),
  });
}

function deferAi() {
  if (mode !== "play" || game.outcome || humanTurn() || pause || workerError || aiBusy || pendingTimer !== null) return;
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    if (mode !== "play" || game.outcome || humanTurn() || pause) return;
    try {
      const id = ++requestId;
      const worker = aiWorker ??= new Worker("./bridget-worker.mjs", { type: "module" });
      const level = seatLevel(game.turn);
      aiBusy = true;
      if (SEARCH_LEVELS[level].searchToDeadline) startThinkingClock();
      worker.onmessage = ({ data }) => {
        if (data.id !== requestId) return;
        if (data.error) {
          aiFailed(data.error);
          return;
        }
        aiBusy = false;
        stopThinkingClock();
        try {
          const move = parseMove(data.token);
          lastAi = data;
          submit(move, data);
        } catch (error) {
          aiFailed(error.message);
        }
      };
      worker.onerror = (event) => {
        if (id === requestId) aiFailed(event.message);
      };
      worker.postMessage({
        id, moves: gameRecord.moves, level,
        model: gameRecord.settings?.aiModel ?? REFERENCE_MODEL_ID,
        openingBook: config.mode === "ai" ? gameRecord.settings?.openingBook : undefined,
        studyBook: gameRecord.settings?.studyBook,
        seed: gameRecord.seed,
        knownWin: hasProvenWin(gameRecord.evaluations, game.turn),
      });
    } catch (error) {
      aiFailed(error.message);
    }
  }, config.mode === "ai" ? 220 : 0);
}

function setupGame() {
  stopAi();
  config = {
    mode: byId("opponent-mode").value,
    color: Number(byId("player-color").value),
    level: readLevel(byId("level").value),
    whiteLevel: readLevel(byId("white-level").value),
  };
  game = newGame();
  gameMoves = [];
  liveEvaluationPly = null;
  const botMatch = config.mode === "ai";
  const useStudyBook = [BLACK, WHITE].some(color => SEARCH_LEVELS[seatLevel(color)].searchToDeadline);
  gameRecord = makeRecord({
    players: {
      black: botMatch || config.color !== BLACK ? aiName(seatLevel(BLACK)) : t("you"),
      white: botMatch || config.color !== WHITE ? aiName(seatLevel(WHITE)) : t("you"),
    },
    seed: botMatch ? crypto.getRandomValues(new Uint32Array(1))[0] : undefined,
    settings: {
      engineVersion: ENGINE_VERSION, aiModel: BROWSER_MODEL_ID, blackLevel: seatLevel(BLACK), whiteLevel: seatLevel(WHITE),
      openingBook: botMatch ? OPENING_BOOK_ID : undefined,
      studyBook: useStudyBook ? STUDY_BOOK_ID : undefined,
    },
  });
  pause = false;
  workerError = null;
  lastAi = null;
  selected = null;
  buildLiveOptions();
  persist();
  render();
  deferAi();
}

function updateSettingsVisibility() {
  const botMatch = byId("opponent-mode").value === "ai";
  byId("color-label").hidden = botMatch;
  byId("white-level-label").hidden = !botMatch;
  byId("level-heading").textContent = t(botMatch ? "blackSearch" : "searchLevel");
}

function syncSettings() {
  byId("opponent-mode").value = config.mode;
  byId("player-color").value = config.color;
  byId("level").value = config.level;
  byId("white-level").value = config.whiteLevel;
  updateSettingsVisibility();
}

function stopPlayback() {
  if (playbackTimer !== null) clearInterval(playbackTimer);
  playbackTimer = null;
}

function seek(index) {
  replayIndex = Math.max(0, Math.min(replayData.moves.length, index));
  if (replayIndex === replayData.moves.length) stopPlayback();
  render();
}

function loadRecord(record, index = 0) {
  const loaded = replay(record);
  stopPlayback();
  openedRecord = true;
  currentRecord = record;
  replayData = loaded;
  replayIndex = index;
  buildReplayList();
  render();
}

function buildReplayList() {
  const list = byId("move-list");
  list.replaceChildren();
  for (const [ply, move] of replayData.moves.entries()) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    const side = playerName(replayData.positions[ply].turn);
    const detail = move === PASS ? t("pass") : PIECES[move.piece] + "  " + move.token.split("@")[1].toUpperCase();
    const original = currentRecord.source?.originalNotation?.[ply];
    button.textContent = side + " " + (typeof original === "string" ? original : detail);
    if (typeof original === "string") button.title = detail;
    button.addEventListener("click", () => seek(ply + 1));
    item.append(button);
    list.append(item);
  }
}

function openLive() {
  loadRevision++;
  const record = { ...gameRecord, moves: gameRecord.moves.slice(), evaluations: gameRecord.evaluations?.slice() };
  loadRecord(record, record.moves.length);
}

async function openExample(path) {
  if (mode !== "replay") return;
  const revision = ++loadRevision;
  try {
    const response = await fetch(path);
    if (!response.ok) throw new Error(t("fetchError"));
    const record = await response.json();
    if (mode === "replay" && revision === loadRevision) loadRecord(record);
  } catch (error) {
    if (mode === "replay" && revision === loadRevision) byId("record-status").textContent = error.message;
  }
}

function changeMode(next) {
  if (mode === next) return;
  if (mode === "analysis") analysis.leave();
  if (next === "analysis") {
    if (mode === "play") analysis.open(gameMoves, gameMoves.length);
    else if (mode === "replay") analysis.open(replayData.moves, replayIndex);
    else analysis.open();
  }
  mode = next;
  projection = "top";
  stopAi();
  stopPlayback();
  loadRevision++;
  if (mode === "replay" && !openedRecord) {
    if (gameRecord.moves.length) openLive();
    else openExample("./games/sample.json");
  }
  render();
  if (mode === "analysis") analysis.analyzeIfNeeded();
  deferAi();
}

function exportRecord() {
  const record = mode === "replay" ? currentRecord : gameRecord;
  const file = new Blob([JSON.stringify(record, null, 2) + "\n"], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = "bridget-game.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

byId("language-link").addEventListener("click", (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  language = event.currentTarget.hreflang;
  history.replaceState(history.state, "", event.currentTarget.href);
  applyLanguage();
  updateSettingsVisibility();
  if (openedRecord) buildReplayList();
  render();
});
byId("play-tab").addEventListener("click", () => changeMode("play"));
byId("replay-tab").addEventListener("click", () => changeMode("replay"));
byId("analysis-tab").addEventListener("click", () => changeMode("analysis"));
byId("study-tab").addEventListener("click", () => changeMode("study"));
byId("top-view").addEventListener("click", () => { projection = "top"; render(); });
byId("solid-view").addEventListener("click", () => { projection = "solid"; render(); });
byId("rotate-view").addEventListener("click", () => { rotation = (rotation + 1) % 4; render(); });
byId("opponent-mode").addEventListener("change", updateSettingsVisibility);
byId("new-game").addEventListener("click", setupGame);
byId("pause-ai").addEventListener("click", () => {
  pause = !pause;
  if (pause) stopAi();
  render();
  deferAi();
});
byId("retry-ai").addEventListener("click", () => { workerError = null; render(); deferAi(); });
byId("pass-move").addEventListener("click", () => { if (humanTurn() && livePass) submit(PASS); });
byId("commit-move").addEventListener("click", () => {
  const move = candidateMoves()[orientation];
  if (humanTurn() && move && projection === "top") submit(move);
});
function changeOrientation(step) {
  const count = candidateMoves().length;
  if (count) orientation = (orientation + step + count) % count;
  render();
}
byId("prev-orientation").addEventListener("click", () => changeOrientation(-1));
byId("next-orientation").addEventListener("click", () => changeOrientation(1));
byId("analysis-manual").addEventListener("toggle", () => { if (mode === "analysis") render(); });
byId("analysis-piece").addEventListener("change", ({ target }) => {
  Object.assign(analysisPlacement, { piece: Number(target.value), anchor: null, orientation: 0 });
  render();
});
function turnAnalysisPlacement(step) {
  const count = analysisPlacements().length;
  if (count) analysisPlacement.orientation = (analysisPlacement.orientation + step + count) % count;
  render();
}
byId("analysis-prev-orientation").addEventListener("click", () => turnAnalysisPlacement(-1));
byId("analysis-next-orientation").addEventListener("click", () => turnAnalysisPlacement(1));
byId("analysis-commit").addEventListener("click", () => analysis.play(analysisPlacements()[analysisPlacement.orientation]));
byId("analysis-pass").addEventListener("click", () => analysis.play(PASS));
byId("download").addEventListener("click", exportRecord);
byId("live-game").addEventListener("click", openLive);
byId("sample-game").addEventListener("click", () => openExample("./games/sample.json"));
byId("paper-game").addEventListener("click", () => openExample("./games/paper.json"));
byId("import-game").addEventListener("change", async ({ target }) => {
  const file = target.files[0];
  if (!file) return;
  const revision = ++loadRevision;
  try {
    if (file.size > 1_000_000) throw new Error(t("fileSize"));
    const record = JSON.parse(await file.text());
    if (mode === "replay" && revision === loadRevision) loadRecord(record);
  } catch (error) {
    if (mode === "replay" && revision === loadRevision) {
      byId("record-status").textContent = t("importError") + " " + error.message;
    }
  } finally {
    target.value = "";
  }
});
byId("timeline").addEventListener("input", ({ target }) => seek(Number(target.value)));
byId("replay-start").addEventListener("click", () => seek(0));
byId("replay-previous").addEventListener("click", () => seek(replayIndex - 1));
byId("replay-next").addEventListener("click", () => seek(replayIndex + 1));
byId("replay-end").addEventListener("click", () => seek(replayData.moves.length));
byId("replay-toggle").addEventListener("click", () => {
  if (playbackTimer !== null) {
    stopPlayback();
  } else if (replayData.moves.length) {
    if (replayIndex === replayData.moves.length) replayIndex = 0;
    playbackTimer = setInterval(() => seek(replayIndex + 1), 650);
  }
  render();
});

restore();
applyLanguage();
syncSettings();
buildLiveOptions();
render();
deferAi();
