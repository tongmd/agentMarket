"use strict";

const root = document.documentElement;
const byId = (id) => document.getElementById(id);
const inputs = Object.fromEntries(["alpha", "beta", "fee", "loss"].map((id) => [id, byId(id)]));
const presets = {
  weak: { alpha: 0.30, beta: 0.05, fee: 2, loss: 200 },
  strong: { alpha: 0.02, beta: 0.05, fee: 8, loss: 200 },
};
const presetButtons = [...document.querySelectorAll("[data-preset]")];
const languageButtons = [...document.querySelectorAll("[data-set-language]")];
const connectTabs = [...document.querySelectorAll("[data-connect-tab]")];
const copyButton = byId("copy-command");
const copyBibtexButton = byId("copy-bibtex");
const copyFeedback = byId("copy-feedback");

const marketValue = 100;
const highEffort = { quality: 0.7, cost: 20 };
const lowEffort = { quality: 0.4, cost: 5 };

const copyLabels = {
  en: {
    shell: "Copy Shell",
    prompt: "Copy Prompt",
    bibtex: "Copy BibTeX",
    success: "Copied ✓",
    failure: "Select text to copy",
  },
  zh: {
    shell: "复制命令",
    prompt: "复制指令",
    bibtex: "复制 BibTeX",
    success: "已复制 ✓",
    failure: "请选中内容后复制",
  },
};

const messages = {
  en: {
    rescued: "Market Rescued",
    feasible: "Trade Feasible",
    breakdown: "Market Breakdown",
    impossible: "No finite incentive price",
    floor: "Incentive floor",
    ceiling: "Buyer ceiling",
    price: "Contingent price",
  },
  zh: {
    rescued: "市场恢复可行",
    feasible: "高努力交易可行",
    breakdown: "市场失灵崩溃",
    impossible: "不存在有限激励价格",
    floor: "激励下限",
    ceiling: "买方上限",
    price: "验收挂钩价格",
  },
};

let language = "en";
let connectTab = "shell";
let copyTimer;
let bibtexTimer;

function format(value, places = 2) {
  if (value === Infinity) return "∞";
  if (value === -Infinity) return "−∞";
  if (value === null) return "—";
  const rounded = value.toFixed(places);
  return (Number(rounded) === 0 ? (0).toFixed(places) : rounded).replace("-", "−");
}

function evaluate({ alpha, beta, fee, loss }) {
  const passCorrect = 1 - beta;
  const discrimination = (100 - Math.round(beta * 100) - Math.round(alpha * 100)) / 100;
  const acceptance = ({ quality }) => quality * passCorrect + (1 - quality) * alpha;
  const grossUtility = ({ quality }) => quality * passCorrect * marketValue - (1 - quality) * alpha * loss - fee;
  const highAcceptance = acceptance(highEffort);
  const highGross = grossUtility(highEffort);
  const qualityGap = highEffort.quality - lowEffort.quality;
  const costGap = highEffort.cost - lowEffort.cost;

  const floor = discrimination > 0 ? costGap / (qualityGap * discrimination) : Infinity;
  const ceiling = highAcceptance > 0 ? highGross / highAcceptance : (highGross >= 0 ? Infinity : -Infinity);
  const feasible = Number.isFinite(floor) && (floor <= ceiling || Math.abs(floor - ceiling) < 1e-9);
  return {
    discrimination,
    floor,
    ceiling,
    feasible,
    highSurplus: highGross - highEffort.cost,
    lowSurplus: grossUtility(lowEffort) - lowEffort.cost,
    rent: Number.isFinite(floor) ? highAcceptance * floor - highEffort.cost : null,
  };
}

function plotInterval({ floor, ceiling, feasible }, labels) {
  const chart = byId("interval-chart");
  const plot = byId("interval-plot");
  if (!chart || !plot) return;

  const bounds = [
    { value: floor, label: "pₘᵢₙ", name: labels.floor },
    { value: ceiling, label: "pₘₐₓ", name: labels.ceiling },
  ];
  const finite = bounds.filter(({ value }) => Number.isFinite(value));
  const values = finite.map(({ value }) => value);
  const extent = Math.max(Math.abs(Math.min(0, ...values)), 100, ...values);
  const step = 10 ** Math.floor(Math.log10(extent)) / 4;
  const from = Math.floor(Math.min(0, ...values) / step) * step;
  const to = Math.ceil(Math.max(100, ...values) / step) * step;
  const x = (value) => 32 + 536 * ((value - from) / (to - from));

  const axis = `<path class="axis" d="M32 60H568"/>`;
  const ticks = Array.from({ length: 5 }, (_, i) => {
    const value = from + ((to - from) * i) / 4;
    const position = x(value);
    const text = new Intl.NumberFormat(language === "zh" ? "zh-CN" : "en", { maximumFractionDigits: 1 }).format(value);
    return `<path class="axis-tick" d="M${position} 60v8"/><text class="tick-label" x="${position}" y="92" text-anchor="middle">${text}</text>`;
  }).join("");

  let range = "";
  if (finite.length === 2) {
    const left = x(Math.min(floor, ceiling));
    const width = Math.max(2, Math.abs(x(ceiling) - x(floor)));
    range = `<rect class="range-fill" x="${left}" y="50" width="${width}" height="20" rx="4"/>`;
    if (!feasible) {
      range += `<rect x="${left}" y="50" width="${width}" height="20" rx="4" fill="url(#interval-hatch)" opacity="0.4"/>`;
    }
  }

  const close = finite.length === 2 && Math.abs(x(floor) - x(ceiling)) < 54;
  const markers = finite.map(({ value, label }, i) => {
    const position = x(value);
    const anchor = close
      ? (value === Math.min(floor, ceiling) && (floor !== ceiling || i === 0) ? "end" : "start")
      : "middle";
    const offset = anchor === "end" ? -5 : anchor === "start" ? 5 : 0;
    return `<path class="range-marker" d="M${position} 32V78"/><circle class="range-end" cx="${position}" cy="60" r="3.5"/>
      <text class="tick-key" x="${position + offset}" y="23" text-anchor="${anchor}">${label}</text>`;
  }).join("");

  plot.innerHTML = axis + ticks + range + markers;
  chart.setAttribute("aria-label", `${labels.price}. ${labels.floor} ${format(floor)}. ${labels.ceiling} ${format(ceiling)}.`);
}

function updateLab() {
  if (!inputs.alpha) return;
  const values = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.valueAsNumber]));
  const selected = Object.keys(presets).find((name) => Object.keys(inputs).every((key) => values[key] === presets[name][key]));

  for (const [name, value] of Object.entries(values)) {
    const input = inputs[name];
    const percent = (100 * (value - Number(input.min))) / (Number(input.max) - Number(input.min));
    input.style.setProperty("--position", `${percent}%`);
    byId(`${name}-value`).value = format(value, name === "alpha" || name === "beta" ? 2 : 0);
  }
  for (const button of presetButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.preset === selected));
  }

  const result = evaluate(values);
  const labels = messages[language];
  const instrument = byId("lab-instrument");
  instrument.dataset.state = result.feasible ? "strong" : "weak";
  const state = result.feasible ? (selected === "strong" ? labels.rescued : labels.feasible) : labels.breakdown;
  if (byId("market-state").textContent !== state) byId("market-state").textContent = state;

  const floor = format(result.floor);
  const ceiling = format(result.ceiling);
  let interval = labels.impossible;
  if (result.feasible) interval = `[${floor}, ${ceiling}]`;
  else if (Number.isFinite(result.floor)) interval = `${floor} > ${ceiling}`;

  byId("interval-value").textContent = interval;
  byId("discrimination").textContent = format(result.discrimination);
  byId("high-surplus").textContent = format(result.highSurplus);
  byId("low-surplus").textContent = format(result.lowSurplus);
  byId("executor-rent").textContent = format(result.rent);
  plotInterval(result, labels);
}

function readPreference() {
  try {
    return localStorage.getItem("market-language");
  } catch {
    return null;
  }
}

const presentation = document.querySelector("#film iframe.presentation-embed");
let youtubePlayer;
let captionLanguage;

function applyCaptionTrack() {
  if (!youtubePlayer?.setOption) return;
  youtubePlayer.setOption("captions", "track", { languageCode: captionLanguage });
}

function syncPresentationCaptions() {
  const next = language === "zh" ? "zh-Hans" : "en";
  if (!presentation || next === captionLanguage) return;
  captionLanguage = next;
  if (youtubePlayer) {
    applyCaptionTrack();
    return;
  }
  const url = new URL(presentation.src);
  url.searchParams.set("origin", location.origin);
  url.searchParams.set("cc_lang_pref", next);
  url.searchParams.set("hl", language === "zh" ? "zh-CN" : "en");
  if (presentation.src !== url.href) presentation.src = url.href;
}

function connectPresentation() {
  if (!presentation) return;
  window.onYouTubeIframeAPIReady = () => {
    new YT.Player(presentation, {
      width: "100%",
      height: "100%",
      events: {
        onReady(event) {
          youtubePlayer = event.target;
          applyCaptionTrack();
        },
        onApiChange: applyCaptionTrack,
      },
    });
  };
  const script = document.createElement("script");
  script.src = "https://www.youtube.com/iframe_api";
  script.async = true;
  document.head.appendChild(script);
}

function resetCopyFeedback() {
  clearTimeout(copyTimer);
  if (copyButton) {
    copyButton.textContent = copyLabels[language][connectTab];
    delete copyButton.dataset.copied;
  }
  if (copyFeedback) copyFeedback.textContent = "";
}

function resetBibtexFeedback() {
  clearTimeout(bibtexTimer);
  if (copyBibtexButton) {
    copyBibtexButton.textContent = copyLabels[language].bibtex;
    delete copyBibtexButton.dataset.copied;
  }
}

function setLanguage(next, remember = false) {
  language = next === "zh" ? "zh" : "en";
  root.lang = language === "zh" ? "zh-CN" : "en";
  root.dataset.lang = language;
  syncPresentationCaptions();
  resetCopyFeedback();
  resetBibtexFeedback();

  document.title = language === "zh"
    ? "Personal Agent Market with Verification — 面向个人 AI 智能体的验证耦合采购机制"
    : "Personal Agent Market with Verification";

  for (const button of languageButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.setLanguage === language));
  }
  for (const element of document.querySelectorAll("[data-label-en]")) {
    element.setAttribute("aria-label", language === "zh" ? element.dataset.labelZh : element.dataset.labelEn);
  }

  if (remember) {
    try {
      localStorage.setItem("market-language", language);
    } catch {
      // Ignore storage restrictions.
    }
  }
  updateLab();
}

function selectConnectTab(selectedTab) {
  connectTab = selectedTab.dataset.connectTab;
  for (const tab of connectTabs) {
    const selected = tab === selectedTab;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    byId(tab.getAttribute("aria-controls")).hidden = !selected;
  }
  resetCopyFeedback();
}

async function writeClipboard(codeElement) {
  const text = codeElement.textContent;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(codeElement);
    selection.removeAllRanges();
    selection.addRange(range);
    try {
      const ok = document.execCommand("copy");
      if (ok) selection.removeAllRanges();
      return ok;
    } catch {
      return false;
    }
  }
}

async function copyConnectText() {
  const code = byId(`${connectTab}-${language}`);
  if (!code) return;
  const ok = await writeClipboard(code);
  const labels = copyLabels[language];
  if (copyFeedback) copyFeedback.textContent = labels[ok ? "success" : "failure"];
  if (ok) {
    copyButton.textContent = labels.success;
    copyButton.dataset.copied = "true";
  }
  clearTimeout(copyTimer);
  copyTimer = setTimeout(resetCopyFeedback, 1800);
}

async function copyBibtexText() {
  const code = byId("bibtex-code");
  if (!code) return;
  const ok = await writeClipboard(code);
  const labels = copyLabels[language];
  if (ok) {
    copyBibtexButton.textContent = labels.success;
    copyBibtexButton.dataset.copied = "true";
  }
  clearTimeout(bibtexTimer);
  bibtexTimer = setTimeout(resetBibtexFeedback, 1800);
}

for (const input of Object.values(inputs)) {
  if (input) input.addEventListener("input", updateLab);
}
for (const button of presetButtons) {
  button.addEventListener("click", () => {
    const selected = presets[button.dataset.preset];
    for (const [name, input] of Object.entries(inputs)) input.value = selected[name];
    updateLab();
  });
}
for (const button of languageButtons) {
  button.addEventListener("click", () => setLanguage(button.dataset.setLanguage, true));
}

if (copyButton) copyButton.addEventListener("click", copyConnectText);
if (copyBibtexButton) copyBibtexButton.addEventListener("click", copyBibtexText);

for (const [index, tab] of connectTabs.entries()) {
  tab.addEventListener("click", () => selectConnectTab(tab));
  tab.addEventListener("keydown", (event) => {
    const last = connectTabs.length - 1;
    const nextIndex = {
      ArrowLeft: index === 0 ? last : index - 1,
      ArrowRight: index === last ? 0 : index + 1,
      Home: 0,
      End: last,
    }[event.key];
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = connectTabs[nextIndex];
    selectConnectTab(next);
    next.focus();
  });
}

setLanguage(readPreference() || "en");
connectPresentation();
