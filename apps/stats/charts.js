/** DOM helpers and the stacked day chart used by every view of the dashboard. */

/** Builds an element. Text always goes in as text, since model names come from telemetry. */
export function createElement(tag, className, ...children) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children);
  return element;
}

function createSvgElement(tag, attributes, ...children) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

export function setSeriesColor(element, color) {
  element.style.setProperty("--series", `var(${color})`);
  return element;
}

/** Smallest round axis maximum at or above `value` that splits into two whole numbers. */
function niceMaximum(value) {
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(value, 1)));
  const step = [1, 2, 4, 6, 8, 10].find((multiple) => multiple * magnitude >= value) * magnitude;
  return Math.max(2, step);
}

/** Column path with a rounded top, or square when another segment sits on it. */
function columnPath(x, top, width, height, isTopSegment) {
  const radius = isTopSegment ? Math.min(4, width / 2, height) : 0;
  return `M${x},${top + height}V${top + radius}q0,${-radius} ${radius},${-radius}h${width - 2 * radius}q${radius},0 ${radius},${radius}V${top + height}z`;
}

function showTooltip(anchorX, anchorY, title, lines) {
  const tooltip = document.getElementById("tooltip");
  tooltip.replaceChildren(
    createElement("strong", "", title),
    ...lines.map(({ name, color, text }) =>
      createElement(
        "div",
        "",
        createElement("span", "", setSeriesColor(createElement("i", "swatch"), color), name),
        createElement("b", "", text),
      ),
    ),
  );
  tooltip.hidden = false;
  const fitsRight = anchorX + 16 + tooltip.offsetWidth < window.innerWidth;
  const left = fitsRight ? anchorX + 16 : anchorX - 16 - tooltip.offsetWidth;
  const top = Math.min(anchorY, window.innerHeight - tooltip.offsetHeight - 8);
  tooltip.style.left = `${Math.max(8, left)}px`;
  tooltip.style.top = `${Math.max(8, top)}px`;
}

export function hideTooltip() {
  document.getElementById("tooltip").hidden = true;
}

function createTable(points, series, formatValue) {
  const cell = (tag, text) => createElement(tag, "", text);
  const head = createElement(
    "tr",
    "",
    cell("th", ""),
    ...series.map(({ name }) => cell("th", name)),
  );
  const rows = points.map(({ label, values }) =>
    createElement(
      "tr",
      "",
      cell("td", label),
      ...series.map(({ key }) => cell("td", formatValue(values[key] ?? 0))),
    ),
  );
  return createElement(
    "div",
    "scroll",
    createElement(
      "table",
      "",
      createElement("thead", "", head),
      createElement("tbody", "", ...rows.reverse()),
    ),
  );
}

/**
 * Creates a stacked chart that redraws to fit its container, with a readout that follows the
 * pointer or the arrow keys, and the same numbers in a table underneath.
 *
 * @param points `[{ label, values: { [seriesKey]: number } }]` in order.
 * @param series `[{ key, name, color }]`, bottom of the stack first.
 * @param isShare True draws each point as parts of 100%; false draws columns of the amounts.
 */
export function createStackChart({ points, series, isShare, formatValue, title, height = 380 }) {
  const total = ({ values }) => series.reduce((sum, { key }) => sum + (values[key] ?? 0), 0);
  // A share needs two days with data to have a shape; a day without any has no share at all.
  const hasShape = isShare && points.filter((point) => total(point) > 0).length > 1;
  const maximum = isShare ? 1 : niceMaximum(Math.max(0, ...points.map(total)));
  const formatTick = (tick) => (isShare ? `${Math.round(tick * 100)}%` : formatValue(tick));
  const plot = createElement("div", "plot");
  plot.tabIndex = 0;
  plot.setAttribute("role", "img");
  plot.setAttribute("aria-label", `${title}. Use the arrow keys to read each point.`);
  let activeIndex = null;
  let layout = null;

  const draw = () => {
    const width = plot.clientWidth;
    if (width === 0) return;
    const left = 46;
    const right = width - 6;
    const top = 8;
    const bottom = height - 28;
    const slot = (right - left) / points.length;
    const centerOf = (index) =>
      hasShape
        ? left + (index * (right - left)) / Math.max(1, points.length - 1)
        : left + (index + 0.5) * slot;
    const yOf = (value) => bottom - (value / maximum) * (bottom - top);
    layout = { width, left, right, top, bottom, centerOf };
    const svg = createSvgElement("svg", { height, viewBox: `0 0 ${width} ${height}` });

    const ticks = isShare ? [0, 0.25, 0.5, 0.75, 1] : [0, maximum / 2, maximum];
    for (const tick of ticks) {
      const y = yOf(tick);
      svg.append(
        createSvgElement("line", { class: "grid-line", x1: left, x2: right, y1: y, y2: y }),
        createSvgElement(
          "text",
          { x: left - 10, y: y + 4, "text-anchor": "end" },
          formatTick(tick),
        ),
      );
    }

    if (hasShape) {
      const drawn = points
        .map((point, index) => ({ x: centerOf(index), values: point.values, whole: total(point) }))
        .filter(({ whole }) => whole > 0);
      const baseline = drawn.map(() => 0);
      for (const { key, color } of series) {
        const lower = drawn.map(({ x }, index) => `${x},${yOf(baseline[index])}`);
        drawn.forEach(({ values, whole }, index) => {
          baseline[index] += (values[key] ?? 0) / whole;
        });
        const upper = drawn.map(({ x }, index) => `${x},${yOf(baseline[index])}`);
        const path = `M${upper.join("L")}L${lower.reverse().join("L")}z`;
        svg.append(setSeriesColor(createSvgElement("path", { class: "area", d: path }), color));
      }
    } else {
      const columnWidth = Math.max(2, Math.min(28, slot * 0.72));
      points.forEach((point, index) => {
        const whole = total(point);
        const parts = series.filter(({ key }) => point.values[key] > 0);
        let y = bottom;
        parts.forEach(({ key, color }, partIndex) => {
          const value = isShare ? point.values[key] / whole : point.values[key];
          const partHeight = bottom - yOf(value);
          y -= partHeight;
          // The 2px gap keeps neighboring colors apart without an outline.
          const drawnHeight = Math.max(1, partHeight - (partIndex > 0 ? 2 : 0));
          const x = centerOf(index) - columnWidth / 2;
          const isTopSegment = partIndex === parts.length - 1;
          const path = columnPath(x, y, columnWidth, drawnHeight, isTopSegment);
          svg.append(setSeriesColor(createSvgElement("path", { class: "column", d: path }), color));
        });
      });
    }

    const labelCount = Math.max(2, Math.floor((right - left) / 96));
    const labelEvery = Math.max(1, Math.ceil(points.length / labelCount));
    points.forEach(({ label }, index) => {
      if (index % labelEvery !== 0) return;
      const x = centerOf(index);
      const anchor = hasShape && index === 0 ? "start" : x > right - 20 ? "end" : "middle";
      svg.append(createSvgElement("text", { x, y: height - 6, "text-anchor": anchor }, label));
    });
    svg.append(createSvgElement("line", { class: "cursor", y1: top, y2: bottom, hidden: "" }));
    plot.replaceChildren(svg);
  };

  const activate = (index, pointerY) => {
    activeIndex = Math.max(0, Math.min(points.length - 1, index));
    const point = points[activeIndex];
    const whole = total(point);
    const lines = series
      .filter(({ key }) => point.values[key] > 0)
      .sort((first, second) => point.values[second.key] - point.values[first.key])
      .map(({ key, name, color }) => {
        const value = point.values[key];
        const share = `${((100 * value) / whole).toFixed(1)}%`;
        return { name, color, text: isShare ? share : formatValue(value) };
      });
    const title =
      series.length > 1 && whole > 0 ? `${point.label}: ${formatValue(whole)}` : point.label;
    const x = layout.centerOf(activeIndex);
    const cursor = plot.querySelector(".cursor");
    cursor.removeAttribute("hidden");
    cursor.setAttribute("x1", x);
    cursor.setAttribute("x2", x);
    const box = plot.getBoundingClientRect();
    const empty = [{ name: "Nothing recorded", color: "--series-other", text: "" }];
    showTooltip(box.left + x, pointerY ?? box.top + 24, title, lines.length > 0 ? lines : empty);
  };
  const deactivate = () => {
    activeIndex = null;
    plot.querySelector(".cursor")?.setAttribute("hidden", "");
    hideTooltip();
  };
  plot.addEventListener("pointermove", (event) => {
    if (!layout) return;
    const x = event.clientX - plot.getBoundingClientRect().left;
    const position = (x - layout.left) / (layout.right - layout.left);
    const index = hasShape
      ? Math.round(position * (points.length - 1))
      : Math.floor(position * points.length);
    activate(index, event.clientY - 20);
  });
  plot.addEventListener("pointerleave", deactivate);
  plot.addEventListener("blur", deactivate);
  plot.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step || !layout) return;
    event.preventDefault();
    activate(activeIndex === null ? points.length - 1 : activeIndex + step);
  });
  new ResizeObserver(draw).observe(plot);

  const table = createElement("details", "", createElement("summary", "", "View as table"));
  table.append(createTable(points, series, formatValue));
  return createElement("div", "chart", plot, table);
}
