import type { ActivityDay } from "./api.ts";
import { formatCount, formatDay } from "./format.ts";

const SVG = "http://www.w3.org/2000/svg";
const HEIGHT = 240;
const MARGIN = { top: 16, right: 20, bottom: 32, left: 48 };

export interface ChartDay {
	day: string;
}

export interface ChartSpec<T extends ChartDay> {
	description: string;
	lines: Array<{ key: keyof T & string; label: string; color: string }>;
	extras: Array<{ key: keyof T & string; label: string; detail?: string }>;
}

export const MAIL_CHART: ChartSpec<ActivityDay> = {
	description: "Mail received and sent per day",
	lines: [
		{ key: "received", label: "Received", color: "var(--series-1)" },
		{ key: "sent", label: "Sent", color: "var(--series-2)" },
	],
	extras: [{ key: "junk", label: "Junk", detail: "Junk, included in received" }],
};

function value<T extends ChartDay>(day: T, key: keyof T): number {
	return Number(day[key]) || 0;
}

function svg<K extends keyof SVGElementTagNameMap>(name: K, attributes: Record<string, string | number>): SVGElementTagNameMap[K] {
	const element = document.createElementNS(SVG, name);

	for (const [key, value] of Object.entries(attributes)) {
		element.setAttribute(key, String(value));
	}

	return element;
}

function niceMaximum(value: number): number {
	if (value <= 4) {
		return 4;
	}

	const magnitude = 10 ** Math.floor(Math.log10(value));
	const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * magnitude * 4 >= value) ?? 10;
	return step * magnitude * 4;
}

function tickLabel(value: number): string {
	return value >= 10_000 ? new Intl.NumberFormat(undefined, { notation: "compact" }).format(value) : formatCount(value);
}

function element<K extends keyof HTMLElementTagNameMap>(name: K, className: string, text?: string): HTMLElementTagNameMap[K] {
	const result = document.createElement(name);
	result.className = className;

	if (text !== undefined) {
		result.textContent = text;
	}

	return result;
}

function legend<T extends ChartDay>(spec: ChartSpec<T>): HTMLElement {
	const list = element("ul", "chart-legend");

	for (const series of spec.lines) {
		const item = element("li", "");
		const key = element("span", "legend-key");
		key.style.background = series.color;
		item.append(key, document.createTextNode(series.label));
		list.append(item);
	}

	return list;
}

function table<T extends ChartDay>(spec: ChartSpec<T>, data: T[]): HTMLElement {
	const wrap = element("div", "table-wrap chart-table");
	const tableElement = element("table", "");
	const head = tableElement.createTHead().insertRow();
	const columns = [...spec.lines, ...spec.extras];

	for (const title of ["Day", ...columns.map((column) => column.label)]) {
		const cell = document.createElement("th");
		cell.textContent = title;
		head.append(cell);
	}

	const body = tableElement.createTBody();

	for (const day of [...data].reverse()) {
		const row = body.insertRow();
		row.insertCell().textContent = formatDay(day.day, "long");

		for (const column of columns) {
			row.insertCell().textContent = formatCount(value(day, column.key));
		}
	}

	wrap.append(tableElement);
	return wrap;
}

function draw<T extends ChartDay>(plot: HTMLElement, spec: ChartSpec<T>, data: T[]): void {
	const lines = spec.lines;
	plot.replaceChildren();
	const width = Math.max(320, plot.clientWidth);
	const innerWidth = width - MARGIN.left - MARGIN.right;
	const innerHeight = HEIGHT - MARGIN.top - MARGIN.bottom;
	const maximum = niceMaximum(Math.max(0, ...data.flatMap((day) => lines.map((series) => value(day, series.key)))));
	const x = (index: number) => MARGIN.left + (data.length === 1 ? innerWidth / 2 : (index / (data.length - 1)) * innerWidth);
	const y = (value: number) => MARGIN.top + innerHeight - (value / maximum) * innerHeight;
	const root = svg("svg", {
		width,
		height: HEIGHT,
		viewBox: `0 0 ${width} ${HEIGHT}`,
		role: "img",
		tabindex: 0,
		"aria-label": `${spec.description}. Use the left and right arrow keys to read each day.`,
	});

	for (let step = 0; step <= 4; step += 1) {
		const value = (maximum / 4) * step;
		root.append(
			svg("line", {
				x1: MARGIN.left,
				x2: width - MARGIN.right,
				y1: y(value),
				y2: y(value),
				class: step === 0 ? "chart-axis" : "chart-grid",
			}),
		);
		const label = svg("text", { x: MARGIN.left - 8, y: y(value) + 4, class: "chart-tick", "text-anchor": "end" });
		label.textContent = tickLabel(value);
		root.append(label);
	}

	const labelCount = Math.min(data.length, Math.max(2, Math.floor(innerWidth / 90)));

	for (let index = 0; index < labelCount; index += 1) {
		const position = Math.round((index / Math.max(1, labelCount - 1)) * (data.length - 1));
		const day = data[position];

		if (!day) {
			continue;
		}

		const anchor = index === 0 ? "start" : index === labelCount - 1 ? "end" : "middle";
		const label = svg("text", { x: x(position), y: HEIGHT - 10, class: "chart-tick", "text-anchor": anchor });
		label.textContent = formatDay(day.day);
		root.append(label);
	}

	for (const series of lines) {
		const path = data.map((day, index) => `${index === 0 ? "M" : "L"}${x(index).toFixed(1)},${y(value(day, series.key)).toFixed(1)}`).join("");
		root.append(svg("path", { d: path, class: "chart-line", stroke: series.color }));
		const last = data.at(-1);

		if (last) {
			root.append(
				svg("circle", {
					cx: x(data.length - 1),
					cy: y(value(last, series.key)),
					r: 4,
					fill: series.color,
					class: "chart-dot",
				}),
			);
		}
	}

	const crosshair = svg("line", { y1: MARGIN.top, y2: MARGIN.top + innerHeight, class: "chart-crosshair" });
	crosshair.style.display = "none";
	const hoverDots = lines.map((series) => {
		const dot = svg("circle", { r: 4, fill: series.color, class: "chart-dot" });
		dot.style.display = "none";
		return dot;
	});
	root.append(crosshair, ...hoverDots);

	const tooltip = element("div", "chart-tooltip");
	tooltip.hidden = true;
	let active = -1;

	const show = (index: number) => {
		const day = data[index];

		if (!day) {
			return;
		}

		active = index;
		const left = x(index);
		crosshair.setAttribute("x1", String(left));
		crosshair.setAttribute("x2", String(left));
		crosshair.style.display = "";
		lines.forEach((series, position) => {
			const dot = hoverDots[position]!;
			dot.setAttribute("cx", String(left));
			dot.setAttribute("cy", String(y(value(day, series.key))));
			dot.style.display = "";
		});

		const rows = [
			...lines.map((series) => ({ value: value(day, series.key), label: series.label, color: series.color })),
			...spec.extras.map((extra) => ({ value: value(day, extra.key), label: extra.detail ?? extra.label, color: "" })),
		];
		tooltip.replaceChildren(element("div", "tooltip-title", formatDay(day.day, "long")));

		for (const row of rows) {
			const line = element("div", "tooltip-row");
			const key = element("span", row.color ? "tooltip-key" : "tooltip-key empty");

			if (row.color) {
				key.style.background = row.color;
			}

			line.append(key, element("strong", "", formatCount(row.value)), element("span", "", row.label));
			tooltip.append(line);
		}

		tooltip.hidden = false;
		const tooltipWidth = tooltip.offsetWidth;
		tooltip.style.left = `${Math.min(Math.max(0, left - tooltipWidth / 2), width - tooltipWidth)}px`;
	};

	const hide = () => {
		active = -1;
		crosshair.style.display = "none";
		hoverDots.forEach((dot) => {
			dot.style.display = "none";
		});
		tooltip.hidden = true;
	};

	const nearest = (clientX: number) => {
		const bounds = root.getBoundingClientRect();
		const ratio = (clientX - bounds.left - MARGIN.left) / innerWidth;
		return Math.min(data.length - 1, Math.max(0, Math.round(ratio * (data.length - 1))));
	};

	root.addEventListener("pointermove", (event) => show(nearest(event.clientX)));
	root.addEventListener("pointerleave", hide);
	root.addEventListener("blur", hide);
	root.addEventListener("focus", () => show(active < 0 ? data.length - 1 : active));
	root.addEventListener("keydown", (event) => {
		if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
			event.preventDefault();
			const next = (active < 0 ? data.length - 1 : active) + (event.key === "ArrowLeft" ? -1 : 1);
			show(Math.min(data.length - 1, Math.max(0, next)));
		} else if (event.key === "Escape") {
			hide();
		}
	});

	plot.append(root, tooltip);
}

export function renderActivityChart(container: HTMLElement, data: ActivityDay[]): void {
	renderChart(container, MAIL_CHART, data);
}

export function renderChart<T extends ChartDay>(container: HTMLElement, spec: ChartSpec<T>, data: T[]): void {
	const header = element("div", "chart-header");
	const figures = element("div", "chart-figures");

	for (const column of [...spec.lines, ...spec.extras]) {
		const total = data.reduce((sum, day) => sum + value(day, column.key), 0);
		const figure = element("div", "chart-figure");
		figure.append(element("strong", "", formatCount(total)), element("span", "", column.label));
		figures.append(figure);
	}

	const toggle = element("button", "text-button", "Show as table");
	toggle.type = "button";
	header.append(figures, legend(spec), toggle);

	const plot = element("div", "chart-plot");
	const tableView = table(spec, data);
	tableView.hidden = true;

	toggle.addEventListener("click", () => {
		tableView.hidden = !tableView.hidden;
		plot.hidden = !tableView.hidden;
		toggle.textContent = tableView.hidden ? "Show as table" : "Show as chart";
	});

	container.replaceChildren(header, plot, tableView);
	container.classList.remove("is-loading");
	draw(plot, spec, data);

	let lastWidth = plot.clientWidth;
	const observer = new ResizeObserver(() => {
		if (!plot.isConnected) {
			observer.disconnect();
			return;
		}

		if (plot.clientWidth !== lastWidth && !plot.hidden) {
			lastWidth = plot.clientWidth;
			draw(plot, spec, data);
		}
	});
	observer.observe(plot);
}
