import { WIN } from "./bridget-ai.mjs";
import { outcomeLabel, translate } from "./bridget-language.mjs";
import { recordedEvaluations } from "./bridget-records.mjs";
import { isOutcomeBounds } from "./bridget-verification.mjs";

const SIDE_KEYS = ["evalBlackAI", "evalWhiteAI"];
const proved = (entry) => isOutcomeBounds(entry?.bounds) && entry.bounds[0] === entry.bounds[1];
const plottedScore = (entry) => proved(entry) ? entry.bounds[0] * WIN : entry?.score;

function drawLines(canvas, evaluations, scale) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const density = window.devicePixelRatio || 1;
  const pixelWidth = Math.round(width * density);
  const pixelHeight = Math.round(height * density);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  const context = canvas.getContext("2d");
  context.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
  context.clearRect(0, 0, width, height);
  const styles = getComputedStyle(canvas);
  const colors = [styles.getPropertyValue("--eval-black"), styles.getPropertyValue("--eval-white")];
  const background = styles.getPropertyValue("--panel").trim();
  const segment = width / evaluations.length;
  context.lineJoin = "round";
  context.lineCap = "round";

  for (const [side, color] of colors.entries()) {
    const points = [];
    let connected = false;
    context.strokeStyle = color.trim();
    context.lineWidth = 2;
    context.setLineDash(side === 0 ? [] : [5, 3]);
    context.beginPath();
    // Black plays the odd moves and White plays the even moves, including forced passes.
    for (let index = side; index < evaluations.length; index += 2) {
      const entry = evaluations[index];
      const score = plottedScore(entry);
      if (!Number.isFinite(score)) {
        connected = false;
        continue;
      }
      const x = (index + 0.5) * segment;
      const decisive = Math.abs(score) === WIN;
      const factor = decisive ? Math.sign(score) : score / scale;
      const y = height / 2 - factor * (height / 2 - 8);
      if (connected) context.lineTo(x, y);
      else context.moveTo(x, y);
      connected = true;
      points.push({ x, y, proved: proved(entry), book: entry.source === "opening-book" });
    }
    context.stroke();

    context.setLineDash([]);
    context.lineWidth = 1.5;
    for (const { x, y, proved, book } of points) {
      context.beginPath();
      if (proved) {
        context.moveTo(x, y - 4);
        context.lineTo(x + 4, y);
        context.lineTo(x, y + 4);
        context.lineTo(x - 4, y);
        context.closePath();
      } else {
        context.arc(x, y, 3, 0, 2 * Math.PI);
      }
      context.fillStyle = book ? background : color.trim();
      context.fill();
      if (book) context.stroke();
    }
  }
}

export function createEvaluationChart(section, onSelect) {
  const plot = section.querySelector(".evaluation-points");
  const canvas = section.querySelector(".evaluation-lines");
  const chart = section.querySelector(".evaluation-data");
  const empty = section.querySelector(".evaluation-empty");
  const detail = section.querySelector(".evaluation-detail");
  let evaluations = [];
  let labels = [];
  let lastScored = 0;
  let scale = 25;
  let previousRecord;
  let previousLanguage;

  const redraw = () => {
    if (lastScored) drawLines(canvas, evaluations, scale);
  };
  const resize = new ResizeObserver(redraw);
  resize.observe(canvas);

  plot.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (button) onSelect(Number(button.dataset.ply));
  });

  plot.addEventListener("keydown", (event) => {
    const ply = Number(event.target.dataset.ply);
    const last = evaluations.length;
    const keys = { ArrowLeft: Math.max(1, ply - 1), ArrowRight: Math.min(last, ply + 1), Home: 1, End: last };
    if (!ply || !Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    const next = keys[event.key];
    onSelect(next);
    plot.children[next - 1].focus();
  });

  return function render(record, selectedPly, language) {
    const t = (key, values) => translate(language, key, values);
    const changed = record !== previousRecord || language !== previousLanguage || record.moves.length !== evaluations.length;
    if (changed) {
      previousRecord = record;
      previousLanguage = language;
      evaluations = recordedEvaluations(record);
      lastScored = evaluations.findLastIndex(Boolean) + 1;
      if (lastScored) {
        const magnitude = Math.max(1, ...evaluations.map((entry) => {
          const value = Math.abs(plottedScore(entry) ?? 0);
          return value === WIN ? 0 : value;
        }));
        const step = 10 ** Math.floor(Math.log10(magnitude));
        scale = Math.max(25, Math.ceil(magnitude / step) * step);
        const number = new Intl.NumberFormat(language, { maximumFractionDigits: 1, signDisplay: "exceptZero" });
        section.querySelector(".evaluation-high").textContent = number.format(scale);
        section.querySelector(".evaluation-low").textContent = number.format(-scale);
        section.querySelector(".evaluation-first").textContent = evaluations.length > 1 ? "1" : "";
        section.querySelector(".evaluation-last").textContent = evaluations.length;

        labels = evaluations.map((entry, index) => {
          const ply = index + 1;
          if (!entry) return t("evalMissing", { ply });
          const source = t(entry.source === "opening-book" ? "evalBook" : "evalSearch");
          const estimate = Math.abs(entry.score) === WIN
            ? t(entry.score > 0 ? "evalBlackWin" : "evalWhiteWin")
            : entry.score === null ? "" : number.format(entry.score);
          const result = isOutcomeBounds(entry.bounds) ? outcomeLabel(t, entry.bounds) : "";
          const score = result && proved(entry) && plottedScore(entry) === entry.score
            ? result : [result, estimate].filter(Boolean).join(" · ");
          return t("evalPoint", { ply, side: t(SIDE_KEYS[index % 2]), score, source, depth: entry.depth });
        });
        const buttons = evaluations.map((entry, index) => {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "evaluation-point";
          button.dataset.ply = index + 1;
          button.title = labels[index];
          button.setAttribute("aria-label", labels[index]);
          if (entry) button.dataset.source = entry.source;
          return button;
        });
        plot.replaceChildren(...buttons);
      }
    }

    empty.hidden = !!lastScored;
    chart.hidden = !lastScored;
    if (changed) redraw();
    if (!lastScored) {
      empty.textContent = t(record.moves.length ? "evalEmpty" : "evalWaiting");
      return;
    }
    const ply = selectedPly ?? lastScored;
    for (const [index, button] of Array.from(plot.children).entries()) {
      const current = index + 1 === ply;
      button.tabIndex = index + 1 === (ply || 1) ? 0 : -1;
      if (current) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    }
    detail.textContent = ply ? labels[ply - 1] : t("evalStart");
  };
}
