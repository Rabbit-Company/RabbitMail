import { downloadCsv, expand, expandedView, fileName, setTool, toolButton } from "./chart-tools.ts";
import { formatBytes, formatCount } from "./format.ts";

const SVG = "http://www.w3.org/2000/svg";
const DEFAULT_HEIGHT = 230;
const LARGE_MINIMUM = 260;
const MARGIN = { top: 12, right: 12, bottom: 26, left: 52 };
const TICKS = 4;
const DRAG_THRESHOLD = 6;
const ZOOM_STEP = 0.6;
const MINIMUM_SPAN = 2;

export type Unit = "count" | "bytes" | "ms" | "percent";

export interface TimeSeries {
	label: string;
	color: string;
	values: ReadonlyArray<number | null>;
}

export interface TimeChart {
	kind: "line" | "area" | "bars";
	description: string;
	unit: Unit;
	start: number;
	step: number;
	series: TimeSeries[];
	height?: number;
	sum?: boolean;
}

export interface ChartRanges {
	current: string;
	items: ReadonlyArray<{ id: string; label: string }>;
	select(id: string): void;
}

export interface ChartOptions {
	id: string;
	title: string;
	tools?: HTMLElement | null;
	ranges?: ChartRanges;
}

interface Memory {
	hidden: Set<string>;
	table: boolean;
	zoom: { from: number; to: number; step: number } | null;
}

interface Controls {
	zoomed: boolean;
	zoom(from: number, to: number): void;
	scale(anchor: number, factor: number): void;
	reset(): void;
}

const memory = new Map<string, Memory>();
const mounted = new Map<string, Array<{ container: HTMLElement; render(): void }>>();

function svg<K extends keyof SVGElementTagNameMap>(name: K, attributes: Record<string, string | number>): SVGElementTagNameMap[K] {
	const node = document.createElementNS(SVG, name);

	for (const [key, value] of Object.entries(attributes)) {
		node.setAttribute(key, String(value));
	}

	return node;
}

function element<K extends keyof HTMLElementTagNameMap>(name: K, className: string, text?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(name);
	node.className = className;

	if (text !== undefined) {
		node.textContent = text;
	}

	return node;
}

export function formatValue(value: number, unit: Unit): string {
	if (unit === "bytes") {
		return formatBytes(Math.round(value));
	}

	if (unit === "ms") {
		return `${value >= 100 ? Math.round(value) : Number(value.toFixed(value >= 10 ? 1 : 2))} ms`;
	}

	if (unit === "percent") {
		return `${Number(value.toFixed(value >= 10 ? 0 : 1))}%`;
	}

	return formatCount(Math.round(value));
}

function tickValue(value: number, unit: Unit): string {
	if (unit === "count" && value >= 10_000) {
		return new Intl.NumberFormat(undefined, { notation: "compact" }).format(value);
	}

	if (unit === "bytes") {
		const units = ["B", "KiB", "MiB", "GiB", "TiB"];
		const power = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(Math.max(value, 1)) / Math.log(1024))));
		return `${Number((value / 1024 ** power).toFixed(1))} ${units[power]}`;
	}

	if (unit === "count") {
		return formatCount(Number(value.toFixed(1)));
	}

	return formatValue(value, unit);
}

function niceMaximum(value: number, unit: Unit): number {
	if (unit === "bytes") {
		const scale = 1024 ** Math.max(0, Math.floor(Math.log(Math.max(value, 1)) / Math.log(1024)));
		return niceMaximum(value / scale, "ms") * scale;
	}

	if (unit === "percent" && value > 50 && value <= 100) {
		return 100;
	}

	if (value <= 0) {
		return unit === "count" ? TICKS : 1;
	}

	const part = value / TICKS;
	const magnitude = 10 ** Math.floor(Math.log10(part));
	const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * magnitude >= part) ?? 10;
	return (unit === "count" ? Math.max(1, step * magnitude) : step * magnitude) * TICKS;
}

function slotTitle(chart: TimeChart, index: number): string {
	const from = new Date((chart.start + index * chart.step) * 1000);
	const day = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" }).format(from);
	const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
	return `${day}, ${time.format(from)} to ${time.format(new Date(from.valueOf() + chart.step * 1000))}`;
}

function axisLabel(chart: TimeChart, index: number): string {
	const at = new Date((chart.start + index * chart.step) * 1000);
	return chart.step * chart.series[0]!.values.length <= 36 * 60 * 60
		? new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(at)
		: new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(at);
}

function moment(seconds: number): string {
	return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(seconds * 1000));
}

function stepLabel(step: number): string {
	const minutes = Math.round(step / 60);
	const hours = Math.round(step / 3600);
	return minutes < 60 ? `${minutes} minutes` : hours === 1 ? "1 hour" : `${hours} hours`;
}

function known(values: ReadonlyArray<number | null>): number[] {
	return values.filter((value): value is number => value !== null && value !== undefined);
}

function clamp(value: number, minimum: number, maximum: number): number {
	return Math.min(maximum, Math.max(minimum, value));
}

function remember(id: string): Memory {
	let state = memory.get(id);

	if (!state) {
		state = { hidden: new Set(), table: false, zoom: null };
		memory.set(id, state);
	}

	return state;
}

function changed(id: string): void {
	const live = (mounted.get(id) ?? []).filter((mount) => mount.container.isConnected);
	mounted.set(id, live);

	for (const mount of live) {
		mount.render();
	}
}

function span(chart: TimeChart, state: Memory): { first: number; last: number } {
	const end = chart.series[0]!.values.length - 1;
	const zoom = state.zoom;

	if (zoom && zoom.step === chart.step) {
		const first = clamp(Math.round((zoom.from - chart.start) / chart.step), 0, end);
		const last = clamp(Math.round((zoom.to - chart.start) / chart.step), 0, end);

		if (last > first && last - first < end) {
			return { first, last };
		}
	}

	state.zoom = null;
	return { first: 0, last: end };
}

function table(chart: TimeChart): HTMLElement {
	const tableElement = element("table", "");
	const head = tableElement.createTHead().insertRow();

	for (const title of ["Time", ...chart.series.map((series) => series.label)]) {
		const cell = document.createElement("th");
		cell.textContent = title;
		head.append(cell);
	}

	const body = tableElement.createTBody();

	for (let index = chart.series[0]!.values.length - 1; index >= 0; index -= 1) {
		const row = body.insertRow();
		row.insertCell().textContent = slotTitle(chart, index);

		for (const series of chart.series) {
			const value = series.values[index];
			row.insertCell().textContent = value === null || value === undefined ? "" : formatValue(value, chart.unit);
		}
	}

	return tableElement;
}

function summary(chart: TimeChart): HTMLElement {
	const tableElement = element("table", "");
	const head = tableElement.createTHead().insertRow();
	const columns = chart.sum ? ["Total", `Highest in ${stepLabel(chart.step)}`] : ["Average", "Lowest", "Highest", "Latest"];

	for (const title of ["In this period", ...columns]) {
		const cell = document.createElement("th");
		cell.textContent = title;
		head.append(cell);
	}

	const body = tableElement.createTBody();
	const add = (label: string, color: string, values: ReadonlyArray<number | null>, block: boolean): void => {
		const row = body.insertRow();
		const name = row.insertCell();
		const numbers = known(values);
		const total = numbers.reduce((sum, value) => sum + value, 0);

		if (color) {
			const key = element("span", block ? "legend-key legend-block" : "legend-key");
			key.style.background = color;
			name.append(key);
		}

		name.append(document.createTextNode(label));
		name.className = "summary-name";
		const figures = chart.sum
			? [total, Math.max(...numbers)]
			: [total / Math.max(1, numbers.length), Math.min(...numbers), Math.max(...numbers), numbers[numbers.length - 1] ?? 0];

		for (const figure of figures) {
			row.insertCell().textContent = numbers.length > 0 ? formatValue(figure, chart.unit) : "No data";
		}
	};

	for (const series of chart.series) {
		add(series.label, series.color, series.values, chart.kind === "bars");
	}

	if (chart.sum && chart.series.length > 1) {
		add(
			"All together",
			"",
			chart.series[0]!.values.map((_, index) => chart.series.reduce((sum, series) => sum + (series.values[index] ?? 0), 0)),
			false,
		);
	}

	return tableElement;
}

function csv(chart: TimeChart): Array<Array<string | number | null>> {
	const unit = chart.unit === "bytes" ? " (bytes)" : chart.unit === "ms" ? " (ms)" : chart.unit === "percent" ? " (%)" : "";
	const rows: Array<Array<string | number | null>> = [["Time", ...chart.series.map((series) => `${series.label}${unit}`)]];

	for (let index = 0; index < chart.series[0]!.values.length; index += 1) {
		rows.push([
			new Date((chart.start + index * chart.step) * 1000).toISOString(),
			...chart.series.map((series) => {
				const value = series.values[index];
				return value === null || value === undefined ? null : Number(value.toFixed(3));
			}),
		]);
	}

	return rows;
}

function draw(plot: HTMLElement, chart: TimeChart, height: number, controls: Controls): void {
	const width = Math.max(280, plot.clientWidth);
	const length = chart.series[0]!.values.length;
	const inner = { width: width - MARGIN.left - MARGIN.right, height: height - MARGIN.top - MARGIN.bottom };
	const stacked = chart.kind === "bars";
	const zoomable = length >= 3 || controls.zoomed;
	const slot = inner.width / length;
	let highest = 0;

	for (let index = 0; index < length; index += 1) {
		const values = chart.series.map((series) => series.values[index] ?? 0);
		highest = Math.max(highest, stacked ? values.reduce((sum, value) => sum + value, 0) : Math.max(...values));
	}

	const maximum = niceMaximum(highest, chart.unit);
	const x = (index: number) => MARGIN.left + (stacked ? (index + 0.5) * slot : length > 1 ? (index / (length - 1)) * inner.width : inner.width / 2);
	const y = (value: number) => MARGIN.top + inner.height - (value / maximum) * inner.height;
	const root = svg("svg", {
		width,
		height,
		viewBox: `0 0 ${width} ${height}`,
		role: "img",
		tabindex: 0,
		class: zoomable ? "chart-main zoomable" : "chart-main",
	});
	root.setAttribute(
		"aria-label",
		`${chart.description}. Use the left and right arrow keys to read each value${zoomable ? ", plus and minus to zoom, and 0 to show the whole period" : ""}.`,
	);

	for (let tick = 0; tick <= TICKS; tick += 1) {
		const value = (maximum / TICKS) * tick;
		root.append(svg("line", { class: tick === 0 ? "chart-axis" : "chart-grid", x1: MARGIN.left, x2: width - MARGIN.right, y1: y(value), y2: y(value) }));
		const label = svg("text", { class: "chart-tick", x: MARGIN.left - 8, y: y(value) + 4, "text-anchor": "end" });
		label.textContent = tickValue(value, chart.unit);
		root.append(label);
	}

	const days = (chart.step * length) / 86_400;
	const labels = Math.max(2, Math.min(length, days > 1.5 ? Math.floor(days) : 9, Math.floor(inner.width / 110)));
	let written = "";

	for (let position = 0; position < labels; position += 1) {
		const index = Math.round((position / (labels - 1)) * (length - 1));
		const text = axisLabel(chart, index);

		if (text === written) {
			continue;
		}

		written = text;
		const label = svg("text", {
			class: "chart-tick",
			x: x(index),
			y: height - 6,
			"text-anchor": position === 0 ? "start" : position === labels - 1 ? "end" : "middle",
		});
		label.textContent = text;
		root.append(label);
	}

	const band = svg("rect", { class: "chart-band", y: MARGIN.top, height: inner.height, width: Math.max(2, slot), visibility: "hidden" });
	const crosshair = svg("line", { class: "chart-crosshair", y1: MARGIN.top, y2: MARGIN.top + inner.height, visibility: "hidden" });
	const selection = svg("rect", { class: "chart-selection", y: MARGIN.top, height: inner.height, visibility: "hidden" });
	root.append(stacked ? band : crosshair);
	const dots: SVGCircleElement[] = [];

	if (stacked) {
		const barWidth = Math.max(2, Math.min(40, slot - 2));

		for (let index = 0; index < length; index += 1) {
			let base = 0;
			const top = chart.series.findLastIndex((series) => (series.values[index] ?? 0) > 0);

			chart.series.forEach((series, order) => {
				const value = series.values[index] ?? 0;

				if (value <= 0) {
					return;
				}

				const bottom = y(base);
				const size = Math.max(1, bottom - y(base + value) - (order === top ? 0 : 2));
				base += value;
				const radius = order === top ? Math.min(4, barWidth / 2, size) : 0;
				const left = x(index) - barWidth / 2;
				const path = `M${left},${bottom} V${bottom - size + radius} Q${left},${bottom - size} ${left + radius},${bottom - size} H${left + barWidth - radius} Q${left + barWidth},${bottom - size} ${left + barWidth},${bottom - size + radius} V${bottom} Z`;
				root.append(svg("path", { d: path, style: `fill: ${series.color}` }));
			});
		}
	} else {
		for (const series of chart.series) {
			const segments: string[][] = [];
			let current: string[] = [];

			series.values.forEach((value, index) => {
				if (value === null || value === undefined) {
					if (current.length > 0) {
						segments.push(current);
						current = [];
					}

					return;
				}

				current.push(`${x(index).toFixed(1)},${y(value).toFixed(1)}`);
			});

			if (current.length > 0) {
				segments.push(current);
			}

			for (const points of segments) {
				if (chart.kind === "area" && points.length > 1) {
					const first = points[0]!.split(",")[0];
					const last = points[points.length - 1]!.split(",")[0];
					root.append(svg("path", { d: `M${first},${y(0)} L${points.join(" L")} L${last},${y(0)} Z`, style: `fill: ${series.color}`, opacity: 0.1 }));
				}

				root.append(
					points.length > 1
						? svg("path", { class: "chart-line", d: `M${points.join(" L")}`, style: `stroke: ${series.color}` })
						: svg("circle", { cx: points[0]!.split(",")[0]!, cy: points[0]!.split(",")[1]!, r: 2.5, style: `fill: ${series.color}` }),
				);
			}

			const dot = svg("circle", { class: "chart-dot", r: 4, style: `fill: ${series.color}`, visibility: "hidden" });
			dots.push(dot);
		}

		root.append(...dots);
	}

	root.append(selection);
	const tooltip = element("div", "chart-tooltip");
	tooltip.hidden = true;
	let active = -1;
	let brush: number | null = null;

	const indexAt = (clientX: number): number => {
		const offset = clientX - root.getBoundingClientRect().left - MARGIN.left;
		return clamp(stacked ? Math.floor(offset / slot) : Math.round((offset / inner.width) * (length - 1)), 0, length - 1);
	};

	const hide = () => {
		active = -1;
		tooltip.hidden = true;
		band.setAttribute("visibility", "hidden");
		crosshair.setAttribute("visibility", "hidden");

		for (const dot of dots) {
			dot.setAttribute("visibility", "hidden");
		}
	};

	const show = (index: number) => {
		active = clamp(index, 0, length - 1);
		const center = x(active);
		band.setAttribute("x", String(center - Math.max(2, slot) / 2));
		band.setAttribute("visibility", "visible");
		crosshair.setAttribute("x1", String(center));
		crosshair.setAttribute("x2", String(center));
		crosshair.setAttribute("visibility", "visible");

		chart.series.forEach((series, order) => {
			const value = series.values[active];
			const dot = dots[order];

			if (dot && value !== null && value !== undefined) {
				dot.setAttribute("cx", String(center));
				dot.setAttribute("cy", String(y(value)));
				dot.setAttribute("visibility", "visible");
			} else {
				dot?.setAttribute("visibility", "hidden");
			}
		});

		tooltip.replaceChildren(element("div", "tooltip-title", slotTitle(chart, active)));
		const rows = [...chart.series].reverse().map((series) => ({ label: series.label, color: series.color, value: series.values[active] }));

		if (stacked && chart.series.length > 1) {
			rows.push({ label: "Total", color: "", value: chart.series.reduce((sum, series) => sum + (series.values[active] ?? 0), 0) });
		}

		for (const row of rows) {
			const line = element("div", "tooltip-row");
			const key = element("span", row.color ? "tooltip-key" : "tooltip-key empty");
			key.style.background = row.color;
			line.append(
				key,
				element("strong", "", row.value === null || row.value === undefined ? "No data" : formatValue(row.value, chart.unit)),
				element("span", "", row.label),
			);
			tooltip.append(line);
		}

		tooltip.hidden = false;
		const tooltipWidth = tooltip.offsetWidth;
		const left = center + 14 + tooltipWidth > width ? center - 14 - tooltipWidth : center + 14;
		tooltip.style.left = `${Math.max(0, Math.min(width - tooltipWidth, left))}px`;
	};

	const finish = (event: PointerEvent, apply: boolean) => {
		if (brush === null) {
			return;
		}

		const from = brush;
		brush = null;
		selection.setAttribute("visibility", "hidden");

		if (apply && Math.abs(event.clientX - from) > DRAG_THRESHOLD) {
			controls.zoom(indexAt(Math.min(from, event.clientX)), indexAt(Math.max(from, event.clientX)));
		}
	};

	root.addEventListener("pointerdown", (event) => {
		if (event.pointerType === "touch" || event.button !== 0 || length < 3) {
			return;
		}

		event.preventDefault();
		root.dataset.pointer = "true";
		root.focus({ preventScroll: true });
		root.setPointerCapture(event.pointerId);
		brush = event.clientX;
	});
	root.addEventListener("pointermove", (event) => {
		if (brush !== null) {
			const bounds = root.getBoundingClientRect();
			const from = clamp(Math.min(brush, event.clientX) - bounds.left, MARGIN.left, MARGIN.left + inner.width);
			const to = clamp(Math.max(brush, event.clientX) - bounds.left, MARGIN.left, MARGIN.left + inner.width);
			selection.setAttribute("x", String(from));
			selection.setAttribute("width", String(Math.max(0, to - from)));
			selection.setAttribute("visibility", "visible");
		}

		show(indexAt(event.clientX));
	});
	root.addEventListener("pointerup", (event) => finish(event, true));
	root.addEventListener("pointercancel", (event) => finish(event, false));
	root.addEventListener("pointerleave", () => {
		if (brush === null) {
			hide();
		}
	});
	root.addEventListener("dblclick", () => {
		if (controls.zoomed) {
			controls.reset();
		}
	});
	root.addEventListener("blur", () => {
		delete root.dataset.pointer;
		hide();
	});
	root.addEventListener("keydown", (event) => {
		if (!["Shift", "Control", "Meta", "Alt"].includes(event.key)) {
			delete root.dataset.pointer;
		}

		const anchor = active === -1 ? Math.floor(length / 2) : active;

		if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
			event.preventDefault();
			show(active === -1 ? length - 1 : active + (event.key === "ArrowLeft" ? -1 : 1));
		} else if (event.key === "+" || event.key === "=") {
			event.preventDefault();
			controls.scale(anchor, ZOOM_STEP);
		} else if (event.key === "-") {
			event.preventDefault();
			controls.scale(anchor, 1 / ZOOM_STEP);
		} else if (event.key === "0") {
			event.preventDefault();
			controls.reset();
		} else if (event.key === "Escape") {
			hide();
		}
	});

	const before = plot.querySelector<SVGSVGElement>("svg");
	const focused = before !== null && document.activeElement === before;

	if (focused && before.dataset.pointer) {
		root.dataset.pointer = "true";
	}

	plot.replaceChildren(root, tooltip);

	if (focused) {
		root.focus({ preventScroll: true });
	}
}

function mount(container: HTMLElement, tools: HTMLElement, chart: TimeChart, options: ChartOptions, large: boolean): void {
	const id = options.id;
	const state = remember(id);
	const end = chart.series[0]!.values.length - 1;
	const header = element("div", "chart-header");
	const keys = element("ul", "chart-legend");
	const range = element("div", "chart-range");
	const rangeLabel = element("span", "");
	const whole = element("button", "text-button", "Show whole period");
	const plot = element("div", "chart-plot");
	const tableView = element("div", "table-wrap chart-table");
	const summaryView = element("div", "table-wrap chart-summary");
	const tableTool = toolButton("table", "Show as table");
	const download = toolButton("download", "Download as CSV");
	const toggles = new Map<string, HTMLButtonElement>();
	whole.type = "button";
	range.append(rangeLabel, whole);
	container.classList.remove("is-waiting");

	if (!chart.series.some((series) => known(series.values).length > 0)) {
		tools.replaceChildren();
		container.replaceChildren(element("p", "muted chart-empty", "Nothing has been measured in this period yet"));
		return;
	}

	for (const label of state.hidden) {
		if (!chart.series.some((series) => series.label === label)) {
			state.hidden.delete(label);
		}
	}

	if (chart.series.every((series) => state.hidden.has(series.label))) {
		state.hidden.clear();
	}

	if (chart.series.length > 1) {
		for (const series of chart.series) {
			const item = element("li", "");
			const button = element("button", "legend-toggle");
			const key = element("span", chart.kind === "bars" ? "legend-key legend-block" : "legend-key");
			key.style.background = series.color;
			button.type = "button";
			button.title = "Show or hide";
			button.append(key, document.createTextNode(series.label));
			button.addEventListener("click", () => {
				if (state.hidden.has(series.label)) {
					state.hidden.delete(series.label);
				} else if (state.hidden.size < chart.series.length - 1) {
					state.hidden.add(series.label);
				}

				changed(id);
			});
			toggles.set(series.label, button);
			item.append(button);
			keys.append(item);
		}

		header.append(keys);
	}

	header.append(range);

	const setZoom = (from: number, to: number): void => {
		let first = clamp(Math.min(from, to), 0, end);
		let last = clamp(Math.max(from, to), 0, end);

		if (last - first < MINIMUM_SPAN) {
			first = clamp(Math.round((first + last - MINIMUM_SPAN) / 2), 0, Math.max(0, end - MINIMUM_SPAN));
			last = Math.min(end, first + MINIMUM_SPAN);
		}

		state.zoom = first <= 0 && last >= end ? null : { from: chart.start + first * chart.step, to: chart.start + last * chart.step, step: chart.step };
		changed(id);
	};

	const render = (): void => {
		const { first, last } = span(chart, state);
		const zoomed = state.zoom !== null;
		const everything: TimeChart = {
			...chart,
			start: chart.start + first * chart.step,
			series: chart.series.map((series) => ({ ...series, values: series.values.slice(first, last + 1) })),
		};
		const shown: TimeChart = { ...everything, series: everything.series.filter((series) => !state.hidden.has(series.label)) };

		for (const [label, button] of toggles) {
			button.setAttribute("aria-pressed", String(!state.hidden.has(label)));
		}

		range.hidden = !zoomed;
		rangeLabel.textContent = `Showing ${moment(shown.start)} to ${moment(shown.start + (last - first + 1) * chart.step)}`;
		header.hidden = chart.series.length < 2 && !zoomed;
		setTool(tableTool, state.table ? "chart" : "table", state.table ? "Show as chart" : "Show as table");
		plot.hidden = state.table;
		tableView.hidden = !state.table;
		download.onclick = () => downloadCsv(fileName(options.title, options.ranges?.current ?? ""), csv(everything));

		if (large) {
			summaryView.replaceChildren(summary(shown));
		}

		if (state.table) {
			tableView.replaceChildren(table(shown));
		} else {
			draw(plot, shown, large ? Math.max(LARGE_MINIMUM, plot.clientHeight) : (chart.height ?? DEFAULT_HEIGHT), {
				zoomed,
				zoom: (from, to) => setZoom(first + from, first + to),
				scale: (anchor, factor) => {
					const size = last - first;
					const next = clamp(Math.round(size * factor), MINIMUM_SPAN, end);

					if (next !== size) {
						const from = clamp(Math.round(first + anchor - (size > 0 ? anchor / size : 0.5) * next), 0, end - next);
						setZoom(from, from + next);
					}
				},
				reset: () => {
					if (state.zoom) {
						state.zoom = null;
						changed(id);
					}
				},
			});
		}
	};

	whole.addEventListener("click", () => {
		state.zoom = null;
		changed(id);
	});
	tableTool.addEventListener("click", () => {
		state.table = !state.table;
		changed(id);
	});

	const actions: HTMLElement[] = [tableTool, download];

	if (large) {
		const ranges = options.ranges;

		if (ranges) {
			const group = element("div", "period-filter");
			group.setAttribute("role", "group");
			group.setAttribute("aria-label", "Time range");

			for (const item of ranges.items) {
				const button = element("button", "", item.label);
				button.type = "button";
				button.setAttribute("aria-pressed", String(item.id === ranges.current));
				button.addEventListener("click", () => {
					if (button.getAttribute("aria-pressed") === "true") {
						return;
					}

					for (const other of group.querySelectorAll("button")) {
						other.setAttribute("aria-pressed", String(other === button));
					}

					container.classList.add("is-waiting");
					ranges.select(item.id);
				});
				group.append(button);
			}

			actions.unshift(group);
		}
	} else {
		const open = toolButton("expand", "Show full screen");
		open.dataset.expand = id;
		open.addEventListener("click", () => {
			const view = expand(id, options.title);
			mount(view.body, view.tools, chart, options, true);
		});
		actions.push(open);
	}

	tools.replaceChildren(...actions);
	container.replaceChildren(header, plot, tableView);

	if (large) {
		container.append(summaryView);

		if (end + 1 >= 3 && window.matchMedia("(pointer: fine)").matches) {
			container.append(
				element("p", "chart-hint", "Drag across the chart to zoom in. Double click shows the whole period. Click a name above the chart to hide it."),
			);
		}
	}

	mounted.set(id, [...(mounted.get(id) ?? []).filter((entry) => entry.container !== container && entry.container.isConnected), { container, render }]);
	render();
	let lastWidth = plot.clientWidth;
	let lastHeight = plot.clientHeight;
	const observer = new ResizeObserver(() => {
		if (!plot.isConnected) {
			observer.disconnect();
			return;
		}

		if (!plot.hidden && (plot.clientWidth !== lastWidth || (large && plot.clientHeight !== lastHeight))) {
			lastWidth = plot.clientWidth;
			lastHeight = plot.clientHeight;
			render();
		}
	});
	observer.observe(plot);
}

export function renderTimeChart(container: HTMLElement, chart: TimeChart, options: ChartOptions): void {
	let tools = options.tools ?? null;

	if (!tools) {
		tools = element("div", "chart-tools");
		container.before(tools);
	}

	mount(container, tools, chart, options, false);
	const view = expandedView(options.id);

	if (view) {
		mount(view.body, view.tools, chart, options, true);
	}
}

export function sparkline(values: ReadonlyArray<number | null>, points = 16): string {
	const width = 96;
	const height = 30;
	const size = Math.max(1, Math.ceil(values.length / points));
	const reduced: Array<number | null> = [];

	for (let index = 0; index < values.length; index += size) {
		const group = values.slice(index, index + size).filter((value): value is number => value !== null && value !== undefined);
		reduced.push(group.length > 0 ? group.reduce((sum, value) => sum + value, 0) / group.length : null);
	}

	const known = reduced.filter((value): value is number => value !== null);

	if (known.length < 2) {
		return "";
	}

	const highest = Math.max(...known);
	const lowest = Math.min(...known, 0);
	const spread = highest - lowest || 1;
	const coordinates = reduced
		.map((value, index) =>
			value === null
				? null
				: `${(2 + (index / (reduced.length - 1)) * (width - 4)).toFixed(1)},${(height - 3 - ((value - lowest) / spread) * (height - 6)).toFixed(1)}`,
		)
		.filter((point): point is string => point !== null);
	return `<svg class="sparkline" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true"><polyline points="${coordinates.join(" ")}" /></svg>`;
}
