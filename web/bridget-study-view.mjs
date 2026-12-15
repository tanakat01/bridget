import { BLACK, PASS, newGame } from "./bridget-rules.mjs";
import { loadStudyShard, studyContinuations, studyShard } from "./bridget-study-book.mjs";
import { outcomeLabel } from "./bridget-language.mjs";
import { blackBounds } from "./bridget-verification.mjs";

export function createStudyView(panel, t, onNavigate) {
  const notice = panel.querySelector("#study-status");
  const table = panel.querySelector("#study-candidates");
  const scoreKey = panel.querySelector("#study-score-key");
  const body = table.tBodies[0];
  const line = panel.querySelector("#study-line");
  const start = panel.querySelector("#study-start");
  const back = panel.querySelector("#study-back");
  const retry = panel.querySelector("#study-retry");
  const positions = [newGame()];
  const moves = [];
  const shards = new Map();
  let number;

  function seek(ply, event) {
    positions.length = ply + 1;
    moves.length = ply;
    onNavigate();
    if (event.detail === 0) notice.focus();
  }

  const notation = (move) => move === PASS
    ? t("pass") : move.token.toUpperCase().replace("@", " ").replaceAll(",", ", ");

  function shardFor(placed) {
    if (!shards.has(placed)) {
      const entry = { loading: true, positions: null };
      shards.set(placed, entry);
      loadStudyShard(placed).then((data) => { entry.positions = data; }).catch(() => {
        // The notice and retry below also cover network errors.
      }).finally(() => {
        entry.loading = false;
        if (!panel.hidden && studyShard(positions.at(-1)) === placed) renderCandidates();
      });
    }
    return shards.get(placed);
  }

  function renderCandidates() {
    const game = positions.at(-1);
    const shard = game.outcome ? null : shardFor(studyShard(game));
    const candidates = studyContinuations(shard?.positions, game);
    const error = shard && !shard.loading && !shard.positions;
    const [first] = candidates;
    const message = game.outcome ? "bookFinished" : shard.loading ? "bookLoading" : error ? "bookError"
      : !first ? "bookEnd" : first.move === PASS ? "bookPass" : "bookDepth";
    notice.textContent = t(message, { depth: first?.depth, count: candidates.length });
    retry.hidden = !error;
    table.hidden = scoreKey.hidden = !candidates.length;
    body.replaceChildren();
    table.parentElement.scrollTop = 0;
    const perspective = game.turn === BLACK ? 1 : -1;
    for (const { move, score, rank, bounds, position } of candidates) {
      const row = body.insertRow();
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = notation(move);
      row.insertCell().append(button);
      row.insertCell().textContent = score == null ? "—" : number.format(perspective * score);
      row.insertCell().textContent = rank == null ? "—" : number.format(perspective * rank);
      const result = outcomeLabel(t, blackBounds(bounds, game.turn));
      if (result) {
        const proof = document.createElement("small");
        proof.className = "study-proof";
        proof.textContent = result;
        button.after(proof);
      }
      button.addEventListener("click", (event) => {
        moves.push(move);
        positions.push(position);
        onNavigate();
        if (event.detail === 0) notice.focus();
      });
    }
  }

  start.addEventListener("click", (event) => seek(0, event));
  back.addEventListener("click", (event) => seek(moves.length - 1, event));
  retry.addEventListener("click", () => {
    shards.delete(studyShard(positions.at(-1)));
    renderCandidates();
    notice.focus();
  });

  return function render(language) {
    number = new Intl.NumberFormat(language, { maximumFractionDigits: 3, signDisplay: "exceptZero", useGrouping: false });
    start.disabled = back.disabled = moves.length === 0;
    const items = moves.map((move, index) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      const side = t(positions[index].turn === BLACK ? "black" : "white");
      button.textContent = side + " " + notation(move);
      if (index === moves.length - 1) button.setAttribute("aria-current", "step");
      button.addEventListener("click", (event) => seek(index + 1, event));
      item.append(button);
      return item;
    });
    line.hidden = !items.length;
    line.replaceChildren(...items);
    renderCandidates();
    return { position: positions.at(-1), moves };
  };
}
