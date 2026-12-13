import { WIN } from "./bridget-ai.mjs";
import { translate } from "./bridget-language.mjs";
import { recordedEvaluations } from "./bridget-records.mjs";

export function createEvaluationChart(section, onSelect) {
  const plot = section.querySelector(".evaluation-plot");
  const chart = section.querySelector(".evaluation-data");
  const empty = section.querySelector(".evaluation-empty");
  const detail = section.querySelector(".evaluation-detail");
  let evaluations = [];
  let labels = [];
  let lastScored = 0;
  let previousRecord;
  let previousLanguage;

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
    if (record !== previousRecord || language !== previousLanguage || record.moves.length !== evaluations.length) {
      previousRecord = record;
      previousLanguage = language;
      evaluations = recordedEvaluations(record);
      lastScored = evaluations.findLastIndex(Boolean) + 1;
      if (lastScored) {
        const magnitude = Math.max(1, ...evaluations.map((entry) => {
          const value = Math.abs(entry?.score ?? 0);
          return value === WIN ? 0 : value;
        }));
        const step = 10 ** Math.floor(Math.log10(magnitude));
        const scale = Math.max(25, Math.ceil(magnitude / step) * step);
        const number = new Intl.NumberFormat(language, { maximumFractionDigits: 1, signDisplay: "exceptZero" });
        section.querySelector(".evaluation-high").textContent = number.format(scale);
        section.querySelector(".evaluation-low").textContent = number.format(-scale);
        section.querySelector(".evaluation-first").textContent = evaluations.length > 1 ? "1" : "";
        section.querySelector(".evaluation-last").textContent = evaluations.length;

        labels = evaluations.map((entry, index) => {
          const ply = index + 1;
          if (!entry) return t("evalMissing", { ply });
          const source = t(entry.source === "opening-book" ? "evalBook" : "evalSearch");
          const score = Math.abs(entry.score) === WIN
            ? t(entry.score > 0 ? "evalBlackWin" : "evalWhiteWin")
            : number.format(entry.score);
          return t("evalPoint", { ply, score, source, depth: entry.depth });
        });
        const buttons = evaluations.map((entry, index) => {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "evaluation-point";
          button.dataset.ply = index + 1;
          button.title = labels[index];
          button.setAttribute("aria-label", labels[index]);
          if (entry) {
            button.dataset.source = entry.source;
            button.classList.toggle("negative", entry.score < 0);
            const decisive = Math.abs(entry.score) === WIN;
            button.classList.toggle("decisive", decisive);
            const bar = document.createElement("span");
            bar.style.setProperty("--bar-height", `${50 * Math.min(1, Math.abs(entry.score) / scale)}%`);
            button.append(bar);
          }
          return button;
        });
        plot.replaceChildren(...buttons);
      }
    }

    empty.hidden = !!lastScored;
    chart.hidden = !lastScored;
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
