import { WIN } from "./bridget-ai.mjs";
import { analysisPath, createAnalysisTree } from "./bridget-analysis-tree.mjs";
import { outcomeLabel } from "./bridget-language.mjs";
import { BLACK, parseMove } from "./bridget-rules.mjs";
import { blackBounds } from "./bridget-verification.mjs";

const STORAGE = "bridget-analysis-1";

export function analysisCandidates(lines = [], book = []) {
  const byToken = new Map(lines.map(line => [line.token, line]));
  for (const entry of book) {
    const line = byToken.get(entry.token) ?? { token: entry.token, pv: [] };
    byToken.set(entry.token, { ...line, book: entry });
  }
  return [...byToken.values()];
}

export function createAnalysisView(panel, t, onNavigate) {
  const get = (id) => panel.querySelector("#analysis-" + id);
  const start = get("start");
  const stop = get("stop");
  const best = get("best");
  const back = get("back");
  const next = get("next");
  const reset = get("root");
  const progress = get("progress");
  const reading = get("reading");
  const recent = get("recent");
  const candidates = get("candidates");
  const variations = get("tree");
  let tree;
  try {
    tree = createAnalysisTree(JSON.parse(localStorage.getItem(STORAGE)));
  } catch {
    tree = createAnalysisTree();
  }

  let worker;
  let active;
  let formatScore;
  let formatNodes;
  const notation = (token) => token === "pass" ? t("pass")
    : token.toUpperCase().replace("@", " ").replaceAll(",", ", ");
  const scoreLabel = (score, bounds) => {
    const verified = outcomeLabel(t, blackBounds(bounds, tree.current.position.turn));
    const value = (tree.current.position.turn === BLACK ? 1 : -1) * score;
    const estimate = !Number.isFinite(score) ? "" : Math.abs(value) === WIN
      ? t(value > 0 ? "evalBlackWin" : "evalWhiteWin") : formatScore.format(value);
    if (verified && bounds[0] === bounds[1] && bounds[0] * WIN === score) return verified;
    return [verified, estimate].filter(Boolean).join(" · ") || "—";
  };
  function rootScore({ score, upper }) {
    const limit = upper ? t(tree.current.position.turn === BLACK ? "analysisUpper" : "analysisLower") + " " : "";
    return limit + scoreLabel(score);
  }

  function persist() {
    try {
      localStorage.setItem(STORAGE, JSON.stringify(tree.snapshot()));
    } catch {
      // The current tab can keep its variations when storage is unavailable.
    }
  }

  function cancel() {
    if (!active) return;
    worker?.terminate();
    worker = undefined;
    active.node.stopped = true;
    active = undefined;
  }

  function navigate(node) {
    cancel();
    tree.select(node);
    persist();
    onNavigate();
  }

  function play(move) {
    if (!move) return;
    navigate(tree.play(move));
  }

  function search(advance = false) {
    const node = tree.current;
    if (node.position.outcome) return;
    if (active) {
      active.advance ||= advance;
      return;
    }
    if (advance && (node.analysis?.token || node.analysis?.lines[0]?.token)) {
      play(parseMove(node.analysis.token ?? node.analysis.lines[0].token));
      return;
    }
    node.stopped = false;
    node.error = false;
    const request = { node, advance, cursor: null };
    active = request;
    renderSearch();
    try {
      worker ??= new Worker("./bridget-analysis-worker.mjs", { type: "module" });
      const fail = () => {
        if (active !== request) return;
        cancel();
        node.error = true;
        renderSearch();
      };
      worker.onerror = fail;
      worker.onmessage = ({ data }) => {
        if (active !== request || data.id !== 1) return;
        if (data.type === "error") {
          fail();
          return;
        }
        if (data.type === "book") {
          node.book = data.lines;
          renderSearch();
          return;
        }
        if (data.type === "root" || data.type === "verification") {
          request.cursor = data;
          if (data.last) request.recent = data.last;
          renderProgress();
          return;
        }
        node.analysis = data;
        if (data.type === "done") {
          active = undefined;
          if (request.advance && data.token) {
            play(parseMove(data.token));
            return;
          }
        }
        renderSearch();
      };
      worker.postMessage({ id: 1, moves: analysisPath(node).map(({ move }) => move.token) });
    } catch {
      cancel();
      node.error = true;
      renderSearch();
    }
  }

  function renderProgress() {
    const node = tree.current;
    const data = node.analysis;
    const cursor = active?.cursor;
    const last = active?.recent;
    let message = node.position.outcome ? "bookFinished" : node.error ? "analysisError" : node.stopped ? "analysisStopped" : "analysisReady";
    if (active) message = data ? "analysisDepth" : "analysisThinking";
    else if (data && !node.stopped) message = data.depth ? "analysisDepth" : "analysisForced";
    progress.textContent = t(message, { depth: data?.depth, nodes: formatNodes.format(data?.nodes ?? 0) });
    const currentMove = cursor?.type === "root"
      ? t("analysisReading", { depth: cursor.depth, move: notation(cursor.token), index: cursor.index, total: cursor.total })
      : cursor ? t("analysisVerifying", { move: notation(cursor.token) }) : "";
    const previous = cursor?.previous;
    reading.textContent = previous && previous.depth !== cursor.depth
      ? currentMove + " · " + t("analysisPrevious", { depth: previous.depth, score: rootScore(previous) }) : currentMove;
    recent.textContent = last ? t("analysisScored", { depth: last.depth, move: notation(last.token), score: rootScore(last) }) : "";
  }

  function renderSearch() {
    const { position, analysis, book } = tree.current;
    start.disabled = position.outcome !== null || !!active;
    stop.disabled = !active;
    best.disabled = position.outcome !== null || !!active?.advance;
    renderProgress();
    const focused = candidates.contains(document.activeElement) ? document.activeElement.dataset.token : null;
    const rows = analysisCandidates(analysis?.lines, book).map(({ token, score, pv, bounds, book }) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.token = token;
      const move = document.createElement("strong");
      move.textContent = notation(token);
      const value = document.createElement("span");
      if (pv.length) value.textContent = scoreLabel(score, bounds);
      if (book) {
        const label = document.createElement("span");
        label.className = "analysis-book-value";
        const stored = book.score ?? book.rank;
        const key = book.score == null && Number.isFinite(book.rank) ? "analysisBookBacked" : "analysisBookScored";
        label.textContent = Number.isFinite(stored) || book.bounds
          ? t(key, { score: scoreLabel(stored, book.bounds) }) : t("analysisBookMove");
        value.append(label);
      }
      button.append(move, value);
      item.append(button);
      if (pv.length > 1) {
        const line = document.createElement("small");
        line.textContent = pv.slice(1, 4).map(notation).join(" → ") + (pv.length > 4 ? " → …" : "");
        line.title = pv.map(notation).join(" → ");
        item.append(line);
      }
      button.addEventListener("click", () => play(parseMove(token)));
      return item;
    });
    candidates.replaceChildren(...rows);
    candidates.hidden = !rows.length;
    if (focused) {
      (rows.find((row) => row.firstChild.dataset.token === focused)?.firstChild ?? start).focus({ preventScroll: true });
    }
  }

  function renderTree() {
    const path = new Set(analysisPath(tree.current));
    function append(parent, container) {
      for (const child of parent.children.values()) {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = child.position.ply + ". " + notation(child.move.token);
        button.classList.toggle("analysis-on-path", path.has(child));
        if (child === tree.current) button.setAttribute("aria-current", "step");
        item.append(button);
        if (child.children.size > 0) {
          const branch = document.createElement("ul");
          if (parent.children.size > 1) branch.className = "analysis-branch";
          append(child, branch);
          item.append(branch);
        }
        button.addEventListener("click", (event) => {
          navigate(child);
          if (event.detail === 0) variations.querySelector('[aria-current="step"]')?.focus();
        });
        container.append(item);
      }
    }
    const list = document.createElement("ul");
    append(tree.root, list);
    variations.replaceChildren(list);
    variations.hidden = tree.root.children.size === 0;
  }

  start.addEventListener("click", () => search());
  stop.addEventListener("click", () => { cancel(); renderSearch(); });
  best.addEventListener("click", () => search(true));
  back.addEventListener("click", () => navigate(tree.current.parent));
  next.addEventListener("click", () => navigate(tree.current.next ?? tree.current.children.values().next().value));
  reset.addEventListener("click", () => navigate(tree.root));

  return {
    open(moves, index) {
      if (moves) tree.addLine(moves, index);
      persist();
    },
    leave: cancel,
    analyzeIfNeeded() {
      if (!tree.current.analysis && !tree.current.stopped) search();
    },
    play,
    render(language) {
      formatScore = new Intl.NumberFormat(language, { maximumFractionDigits: 2, signDisplay: "exceptZero" });
      formatNodes = new Intl.NumberFormat(language);
      back.disabled = reset.disabled = tree.current === tree.root;
      next.disabled = tree.current.children.size === 0;
      renderSearch();
      renderTree();
      return { node: tree.current, position: tree.current.position, moves: analysisPath(tree.current).map(({ move }) => move) };
    },
  };
}
