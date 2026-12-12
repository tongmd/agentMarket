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
const paperLinks = [...document.querySelectorAll("[data-paper-target]")];
const paperContents = byId("paper-contents");
const mobile = matchMedia("(max-width: 740px)");
const compactNav = matchMedia("(max-width: 960px)");
const nav = byId("site-nav");
const menu = byId("menu-button");
const connectTabs = [...document.querySelectorAll("[data-connect-tab]")];
const copyButton = byId("copy-command");
const copyFeedback = byId("copy-feedback");
const marketValue = 100;
const highEffort = { quality: 0.7, cost: 20 };
const lowEffort = { quality: 0.4, cost: 5 };

const copyLabels = {
  en: { prompt: "Copy Prompt", shell: "Copy Shell", success: "Copied ✓", failure: "Copy unavailable. Select the text to copy it." },
  zh: { prompt: "复制指令", shell: "复制命令", success: "已复制 ✓", failure: "无法自动复制，请选中内容后复制。" },
};
const messages = {
  en: {
    rescued: "Market Rescued", feasible: "Trade feasible", breakdown: "Total Breakdown",
    impossible: "No finite incentive price",
    floor: "Incentive floor", ceiling: "Buyer ceiling", price: "Contingent price",
  },
  zh: {
    rescued: "市场恢复", feasible: "交易可行", breakdown: "市场完全失灵",
    impossible: "无有限激励价格",
    floor: "激励下限", ceiling: "买方上限", price: "验收付款价格",
  },
};

let language = "en";
let connectTab = "prompt";
let copyTimer;
let scrollScheduled = false;

function format(value, places = 2) {
  if (value === Infinity) return "∞";
  if (value === -Infinity) return "−∞";
  if (value === null) return "—";
  const rounded = value.toFixed(places);
  return (Number(rounded) === 0 ? (0).toFixed(places) : rounded).replace("-", "−");
}

function evaluate({ alpha, beta, fee, loss }) {
  const passCorrect = 1 - beta;
  // Rates are entered in hundredths. This keeps the zero-discrimination case exact.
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
    discrimination, floor, ceiling, feasible,
    highSurplus: highGross - highEffort.cost,
    lowSurplus: grossUtility(lowEffort) - lowEffort.cost,
    rent: Number.isFinite(floor) ? highAcceptance * floor - highEffort.cost : null,
  };
}

function plotInterval({ floor, ceiling, feasible }, labels) {
  const chart = byId("interval-chart");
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
  const x = (value) => 30 + 540 * ((value - from) / (to - from));
  const axis = `<path class="axis" d="M30 55H570"/>`;
  const ticks = Array.from({ length: 5 }, (_, i) => {
    const value = from + (to - from) * i / 4;
    const position = x(value);
    const text = new Intl.NumberFormat(language === "zh" ? "zh-CN" : "en", { maximumFractionDigits: 1 }).format(value);
    return `<path class="axis-tick" d="M${position} 55v8"/><text class="tick-label" x="${position}" y="86" text-anchor="middle">${text}</text>`;
  }).join("");

  let range = "";
  if (finite.length === 2) {
    const left = x(Math.min(floor, ceiling));
    const width = Math.max(1.5, Math.abs(x(ceiling) - x(floor)));
    range = `<rect class="range-fill" x="${left}" y="46" width="${width}" height="18" rx="2"/>`;
    if (!feasible) range += `<rect x="${left}" y="46" width="${width}" height="18" rx="2" fill="url(#interval-hatch)" opacity=".36"/>`;
  }

  const close = finite.length === 2 && Math.abs(x(floor) - x(ceiling)) < 52;
  const markers = finite.map(({ value, label }, i) => {
    const position = x(value);
    const anchor = close ? (value === Math.min(floor, ceiling) && (floor !== ceiling || i === 0) ? "end" : "start") : "middle";
    const offset = anchor === "end" ? -4 : anchor === "start" ? 4 : 0;
    return `<path class="range-marker" d="M${position} 28V72"/><circle class="range-end" cx="${position}" cy="55" r="3"/>
      <text class="tick-key" x="${position + offset}" y="20" text-anchor="${anchor}">${label}</text>`;
  }).join("");
  byId("interval-plot").innerHTML = axis + ticks + range + markers;
  chart.setAttribute("aria-label", `${labels.price}. ${labels.floor} ${format(floor)}. ${labels.ceiling} ${format(ceiling)}.`);
}

function updateLab() {
  const values = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.valueAsNumber]));
  const selected = Object.keys(presets).find((name) => Object.keys(inputs).every((key) => values[key] === presets[name][key]));

  for (const [name, value] of Object.entries(values)) {
    const input = inputs[name];
    const percent = 100 * (value - Number(input.min)) / (Number(input.max) - Number(input.min));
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
  // Before the API is ready, let YouTube start with the selected language.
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

function setLanguage(next, remember = false) {
  // A previous whitepaper link may still be in the URL after scrolling back to the talk.
  const bounds = presentation?.getBoundingClientRect();
  const watching = bounds && bounds.top < innerHeight && bounds.bottom > 0;
  language = next === "zh" ? "zh" : "en";
  root.lang = language === "zh" ? "zh-CN" : "en";
  root.dataset.lang = language;
  syncPresentationCaptions();

  resetCopyFeedback();
  document.title = language === "zh"
    ? "Personal Agent Market with Verification · 个人智能体市场"
    : "Personal Agent Market with Verification";
  for (const button of languageButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.setLanguage === language));
  }
  for (const element of document.querySelectorAll("[data-label-en]")) {
    element.setAttribute("aria-label", language === "zh" ? element.dataset.labelZh : element.dataset.labelEn);
  }
  byId("markdown-download").href = language === "zh" ? "./WHITEPAPER.zh-CN.md" : "./WHITEPAPER.md";
  for (const link of paperLinks) {
    link.href = `#${language}-${link.dataset.paperTarget}`;
  }

  // Keep deep links on the same whitepaper section when changing its language.
  const paperId = location.hash.match(/^#(?:en|zh)-([a-z-]+)$/)?.[1];
  const anchor = paperId && byId(`${language}-${paperId}`);
  if (anchor && location.hash !== `#${anchor.id}`) {
    history.replaceState(null, "", `#${anchor.id}`);
    if (!watching) anchor.scrollIntoView({ behavior: "instant" });
  }

  if (remember) {
    try {
      localStorage.setItem("market-language", language);
    } catch {
      // Language switching also works without storage.
    }
  }
  updateLab();
  updateCurrentSection();
}

function updateCurrentSection() {
  const threshold = document.querySelector(".site-header").offsetHeight + 85;
  const mainLinks = [...nav.querySelectorAll('a[href^="#"]')];
  const activeMain = mainLinks.filter((link) => byId(link.hash.slice(1)).getBoundingClientRect().top <= threshold).at(-1);
  const visiblePaper = document.querySelector(`.paper.${language}`);
  const headings = [...visiblePaper.querySelectorAll("[data-paper-section]")];
  const activePaper = headings.filter((heading) => heading.getBoundingClientRect().top <= threshold).at(-1);
  for (const link of mainLinks) {
    if (link === activeMain) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
  for (const link of paperContents.querySelectorAll("a")) {
    if (link.dataset.paperTarget === activePaper?.dataset.paperSection) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
}

function setMenu(open) {
  menu.setAttribute("aria-expanded", String(open));
  nav.classList.toggle("is-open", open);
}

function syncContents() {
  paperContents.open = !mobile.matches;
}

function resetCopyFeedback() {
  clearTimeout(copyTimer);
  copyButton.textContent = copyLabels[language][connectTab];
  delete copyButton.dataset.copied;
  copyFeedback.textContent = "";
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

async function copyConnectText() {
  const code = byId(`${connectTab}-${language}`);
  const text = code.textContent;
  let success = false;
  const selection = window.getSelection();

  try {
    await navigator.clipboard.writeText(text);
    success = true;
  } catch {
    if (!code.getClientRects().length) return;
    const range = document.createRange();
    range.selectNodeContents(code);
    selection.removeAllRanges();
    selection.addRange(range);
    try {
      success = document.execCommand("copy");
    } catch {
      // The selected text remains available for a manual copy.
    }
    if (success) selection.removeAllRanges();
  }

  if (!code.getClientRects().length) return;
  const labels = copyLabels[language];
  copyFeedback.textContent = labels[success ? "success" : "failure"];
  if (success) copyButton.textContent = labels.success;
  copyButton.dataset.copied = String(success);
  clearTimeout(copyTimer);
  copyTimer = setTimeout(resetCopyFeedback, 1800);
}

for (const input of Object.values(inputs)) input.addEventListener("input", updateLab);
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

menu.addEventListener("click", () => setMenu(menu.getAttribute("aria-expanded") !== "true"));
nav.addEventListener("click", (event) => {
  if (event.target.closest("a")) setMenu(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && menu.getAttribute("aria-expanded") === "true") {
    setMenu(false);
    menu.focus();
  }
});
compactNav.addEventListener("change", () => setMenu(false));
mobile.addEventListener("change", syncContents);

window.addEventListener("scroll", () => {
  if (scrollScheduled) return;
  scrollScheduled = true;
  requestAnimationFrame(() => {
    updateCurrentSection();
    scrollScheduled = false;
  });
}, { passive: true });
window.addEventListener("hashchange", () => {
  const locale = location.hash.match(/^#(en|zh)-/)?.[1];
  if (locale && locale !== language) setLanguage(locale);
});

copyButton.addEventListener("click", copyConnectText);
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

syncContents();
setLanguage(location.hash.match(/^#(en|zh)-/)?.[1] || readPreference() || "en");
connectPresentation();
