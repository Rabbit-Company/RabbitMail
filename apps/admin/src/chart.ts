import type { ActivityDay } from "./api.ts";
import { downloadCsv, expand, expandedHeight, expandedView, fileName, setTool, toolButton } from "./chart-tools.ts";
import { formatCount, formatDay } from "./format.ts";

const SVG = "http://www.w3.org/2000/svg";
const HEIGHT = 240;
const NAVIGATOR_HEIGHT = 44;
const LARGE_RESERVED = 310;
const MARGIN = { top: 16, right: 28, bottom: 32, left: 48 };
const DRAG_THRESHOLD = 6;
const ZOOM_STEP = 0.6;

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

interface View {
	start: number;
	end: number;
}

type Gesture =
	{ kind: "brush"; from: number } | { kind: "pan"; from: number; view: View; moved: boolean } | { kind: "pinch"; distance: number; view: View; anchor: number };

const savedViews = new Map<string, View>();
let clipCounter = 0;

function value<T extends ChartDay>(day: T, key: keyof T): number {
	return Number(day[key]) || 0;
}

function clamp(number: number, minimum: number, maximum: number): number {
	return Math.min(maximum, Math.max(minimum, number));
}

function svg<K extends keyof SVGElementTagNameMap>(name: K, attributes: Record<string, string | number>): SVGElementTagNameMap[K] {
	const element = document.createElementNS(SVG, name);
	setAttributes(element, attributes);
	return element;
}

function setAttributes(element: Element, attributes: Record<string, string | number>): void {
	for (const [key, value] of Object.entries(attributes)) {
		element.setAttribute(key, String(value));
	}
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

function wheelScale(event: WheelEvent, page: number): number {
	return event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? page : 1;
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

interface Chart {
	render(): void;
	reset(): void;
}

function createChart<T extends ChartDay>(
	plot: HTMLElement,
	spec: ChartSpec<T>,
	data: T[],
	key: string,
	onView: (first: number, last: number, zoomed: boolean) => void,
	height: number,
): Chart {
	const lines = spec.lines;
	const count = data.length;
	const lastIndex = Math.max(0, count - 1);
	const zoomable = count >= 3;
	const minimumSpan = Math.min(lastIndex, 4);
	const innerHeight = height - MARGIN.top - MARGIN.bottom;
	const clipId = `chart-clip-${(clipCounter += 1)}`;
	let view: View = savedViews.get(key) ?? { start: 0, end: lastIndex };
	let width = 0;
	let innerWidth = 0;
	let maximum = 4;
	let active = -1;
	let gesture: Gesture | null = null;
	let frame = 0;
	const touches = new Map<number, number>();

	const root = svg("svg", {
		height: height,
		role: "img",
		tabindex: 0,
		class: zoomable ? "chart-main zoomable" : "chart-main",
		"aria-label": `${spec.description}. Use the left and right arrow keys to read each day${zoomable ? ", plus and minus to zoom, and 0 to show the whole period" : ""}.`,
	});
	const clipRect = svg("rect", { x: MARGIN.left, y: 0, height: height });
	const clip = svg("clipPath", { id: clipId });
	clip.append(clipRect);
	const defs = svg("defs", {});
	defs.append(clip);
	const layer = svg("g", {});
	const selection = svg("rect", { y: MARGIN.top, height: innerHeight, class: "chart-selection" });
	selection.style.display = "none";
	const crosshair = svg("line", { y1: MARGIN.top, y2: MARGIN.top + innerHeight, class: "chart-crosshair" });
	crosshair.style.display = "none";
	const hoverDots = lines.map((series) => {
		const dot = svg("circle", { r: 4, fill: series.color, class: "chart-dot" });
		dot.style.display = "none";
		return dot;
	});
	root.append(defs, layer, selection, crosshair, ...hoverDots);

	const tooltip = element("div", "chart-tooltip");
	tooltip.hidden = true;

	const navigator = zoomable
		? svg("svg", {
				height: NAVIGATOR_HEIGHT,
				class: "chart-navigator",
				tabindex: 0,
				role: "slider",
				"aria-label": "Visible part of the period. Use the arrow keys to move and plus and minus to zoom.",
				"aria-valuemin": 0,
				"aria-valuemax": lastIndex,
			})
		: null;
	const hint = zoomable
		? element(
				"p",
				"chart-hint",
				"Drag across the chart to zoom. Hold Shift and drag, or scroll sideways, to move. Hold Ctrl and scroll to zoom. Double click shows the whole period.",
			)
		: null;

	const span = () => view.end - view.start;
	const x = (index: number) => MARGIN.left + (count === 1 ? innerWidth / 2 : ((index - view.start) / span()) * innerWidth);
	const y = (amount: number) => MARGIN.top + innerHeight - (amount / maximum) * innerHeight;
	const firstVisible = () => Math.ceil(view.start - 1e-6);
	const lastVisible = () => Math.floor(view.end + 1e-6);
	const indexAt = (clientX: number) => {
		const bounds = root.getBoundingClientRect();
		return view.start + ((clientX - bounds.left - MARGIN.left) / Math.max(1, innerWidth)) * span();
	};
	const nearest = (clientX: number) => clamp(Math.round(indexAt(clientX)), firstVisible(), lastVisible());
	const zoomed = () => view.start > 1e-6 || view.end < lastIndex - 1e-6;

	const schedule = () => {
		if (!frame) {
			frame = requestAnimationFrame(() => {
				frame = 0;
				render();
			});
		}
	};

	const setView = (start: number, end: number) => {
		const size = clamp(end - start, minimumSpan, lastIndex);
		const from = clamp(start, 0, lastIndex - size);
		view = { start: from, end: from + size };

		if (zoomed()) {
			savedViews.set(key, view);
		} else {
			savedViews.delete(key);
		}

		schedule();
	};

	const shift = (by: number) => setView(view.start + by, view.end + by);

	const zoomAround = (anchor: number, factor: number) => {
		const size = clamp(span() * factor, minimumSpan, lastIndex);
		const ratio = span() > 0 ? (anchor - view.start) / span() : 0.5;
		setView(anchor - ratio * size, anchor - ratio * size + size);
	};

	const reveal = (index: number) => {
		if (index < view.start) {
			shift(index - view.start);
		} else if (index > view.end) {
			shift(index - view.end);
		}
	};

	const hide = () => {
		active = -1;
		crosshair.style.display = "none";
		hoverDots.forEach((dot) => {
			dot.style.display = "none";
		});
		tooltip.hidden = true;
	};

	const show = (index: number) => {
		const day = data[index];

		if (!day || index < firstVisible() || index > lastVisible()) {
			hide();
			return;
		}

		active = index;
		const left = x(index);
		setAttributes(crosshair, { x1: left, x2: left });
		crosshair.style.display = "";
		lines.forEach((series, position) => {
			const dot = hoverDots[position]!;
			setAttributes(dot, { cx: left, cy: y(value(day, series.key)) });
			dot.style.display = "";
		});

		const rows = [
			...lines.map((series) => ({ value: value(day, series.key), label: series.label, color: series.color })),
			...spec.extras.map((extra) => ({ value: value(day, extra.key), label: extra.detail ?? extra.label, color: "" })),
		];
		tooltip.replaceChildren(element("div", "tooltip-title", formatDay(day.day, "long")));

		for (const row of rows) {
			const line = element("div", "tooltip-row");
			const swatch = element("span", row.color ? "tooltip-key" : "tooltip-key empty");

			if (row.color) {
				swatch.style.background = row.color;
			}

			line.append(swatch, element("strong", "", formatCount(row.value)), element("span", "", row.label));
			tooltip.append(line);
		}

		tooltip.hidden = false;
		const tooltipWidth = tooltip.offsetWidth;
		tooltip.style.left = `${clamp(left - tooltipWidth / 2, 0, Math.max(0, width - tooltipWidth))}px`;
	};

	const drawSelection = (from: number, to: number) => {
		const bounds = root.getBoundingClientRect();
		const a = clamp(Math.min(from, to) - bounds.left, MARGIN.left, MARGIN.left + innerWidth);
		const b = clamp(Math.max(from, to) - bounds.left, MARGIN.left, MARGIN.left + innerWidth);
		setAttributes(selection, { x: a, width: Math.max(0, b - a) });
		selection.style.display = "";
	};

	const renderNavigator = () => {
		if (!navigator) {
			return;
		}

		navigator.replaceChildren();
		setAttributes(navigator, {
			width,
			viewBox: `0 0 ${width} ${NAVIGATOR_HEIGHT}`,
			"aria-valuenow": Math.round(view.start),
			"aria-valuetext": `${formatDay(data[firstVisible()]!.day, "long")} to ${formatDay(data[lastVisible()]!.day, "long")}`,
		});
		const full = niceMaximum(Math.max(0, ...data.flatMap((day) => lines.map((series) => value(day, series.key)))));
		const nx = (index: number) => MARGIN.left + (index / lastIndex) * innerWidth;
		const ny = (amount: number) => NAVIGATOR_HEIGHT - 6 - (amount / full) * (NAVIGATOR_HEIGHT - 12);
		navigator.append(svg("rect", { x: MARGIN.left, y: 0, width: innerWidth, height: NAVIGATOR_HEIGHT, rx: 6, class: "chart-navigator-track" }));

		for (const series of lines) {
			const path = data.map((day, index) => `${index === 0 ? "M" : "L"}${nx(index).toFixed(1)},${ny(value(day, series.key)).toFixed(1)}`).join("");
			navigator.append(svg("path", { d: path, class: "chart-navigator-line", stroke: series.color }));
		}

		const from = nx(view.start);
		const to = nx(view.end);
		navigator.append(
			svg("rect", { x: MARGIN.left, y: 0, width: Math.max(0, from - MARGIN.left), height: NAVIGATOR_HEIGHT, class: "chart-navigator-mask" }),
			svg("rect", { x: to, y: 0, width: Math.max(0, MARGIN.left + innerWidth - to), height: NAVIGATOR_HEIGHT, class: "chart-navigator-mask" }),
			svg("rect", { x: from, y: 0.5, width: Math.max(1, to - from), height: NAVIGATOR_HEIGHT - 1, rx: 6, class: "chart-window", "data-handle": "move" }),
		);

		for (const [handle, position] of [
			["start", from],
			["end", to],
		] as const) {
			const grip = svg("g", { class: "chart-handle", "data-handle": handle });
			grip.append(
				svg("rect", { x: position - 8, y: 0, width: 16, height: NAVIGATOR_HEIGHT, class: "chart-handle-area", "data-handle": handle }),
				svg("rect", { x: position - 3, y: NAVIGATOR_HEIGHT / 2 - 9, width: 6, height: 18, rx: 3, class: "chart-handle-grip", "data-handle": handle }),
			);
			navigator.append(grip);
		}
	};

	function render(): void {
		width = Math.max(320, plot.clientWidth);
		innerWidth = width - MARGIN.left - MARGIN.right;
		const first = firstVisible();
		const last = lastVisible();
		maximum = niceMaximum(Math.max(0, ...data.slice(first, last + 1).flatMap((day) => lines.map((series) => value(day, series.key)))));
		setAttributes(root, { width, viewBox: `0 0 ${width} ${height}` });
		setAttributes(clipRect, { width: innerWidth });
		layer.replaceChildren();

		for (let step = 0; step <= 4; step += 1) {
			const amount = (maximum / 4) * step;
			layer.append(
				svg("line", {
					x1: MARGIN.left,
					x2: width - MARGIN.right,
					y1: y(amount),
					y2: y(amount),
					class: step === 0 ? "chart-axis" : "chart-grid",
				}),
			);
			const label = svg("text", { x: MARGIN.left - 8, y: y(amount) + 4, class: "chart-tick", "text-anchor": "end" });
			label.textContent = tickLabel(amount);
			layer.append(label);
		}

		const labelCount = Math.max(2, Math.floor(innerWidth / 90));
		const every = Math.max(1, Math.ceil((last - first + 1) / labelCount));

		for (let index = first; index <= last; index += 1) {
			if (index % every !== 0 && count > 1) {
				continue;
			}

			const label = svg("text", { x: x(index), y: height - 10, class: "chart-tick", "text-anchor": "middle" });
			label.textContent = formatDay(data[index]!.day);
			layer.append(label);
		}

		const plotted = svg("g", { "clip-path": `url(#${clipId})` });
		const markers = last - first <= 45;

		for (const series of lines) {
			const path = data.map((day, index) => `${index === 0 ? "M" : "L"}${x(index).toFixed(1)},${y(value(day, series.key)).toFixed(1)}`).join("");
			plotted.append(svg("path", { d: path, class: "chart-line", stroke: series.color }));

			if (markers && count > 1) {
				for (let index = first; index <= last; index += 1) {
					plotted.append(svg("circle", { cx: x(index), cy: y(value(data[index]!, series.key)), r: 2.5, fill: series.color, class: "chart-marker" }));
				}
			}

			const final = data.at(-1);

			if (final && last === lastIndex) {
				plotted.append(svg("circle", { cx: x(lastIndex), cy: y(value(final, series.key)), r: 4, fill: series.color, class: "chart-dot" }));
			}
		}

		layer.append(plotted);
		renderNavigator();

		if (active >= 0) {
			show(active);
		}

		onView(first, last, zoomed());
	}

	const track = (target: Element, event: PointerEvent, move: (event: PointerEvent) => void, end: (event: PointerEvent) => void) => {
		target.setPointerCapture(event.pointerId);
		const onMove = (next: PointerEvent) => {
			if (next.pointerId === event.pointerId) {
				move(next);
			}
		};
		const onEnd = (next: PointerEvent) => {
			if (next.pointerId !== event.pointerId) {
				return;
			}

			target.removeEventListener("pointermove", onMove as EventListener);
			target.removeEventListener("pointerup", onEnd as EventListener);
			target.removeEventListener("pointercancel", onEnd as EventListener);
			end(next);
		};
		target.addEventListener("pointermove", onMove as EventListener);
		target.addEventListener("pointerup", onEnd as EventListener);
		target.addEventListener("pointercancel", onEnd as EventListener);
	};

	const pinchState = (): Gesture | null => {
		const [a, b] = [...touches.values()];

		if (a === undefined || b === undefined) {
			return null;
		}

		return { kind: "pinch", distance: Math.max(20, Math.abs(a - b)), view: { ...view }, anchor: indexAt((a + b) / 2) };
	};

	root.addEventListener("pointerdown", (event) => {
		if (event.pointerType === "mouse" && event.button !== 0 && event.button !== 1) {
			return;
		}

		if (event.pointerType === "touch") {
			root.dataset.pointer = "true";
			touches.set(event.pointerId, event.clientX);
			root.setPointerCapture(event.pointerId);
			gesture = touches.size >= 2 && zoomable ? pinchState() : { kind: "pan", from: event.clientX, view: { ...view }, moved: false };
			return;
		}

		if (!zoomable) {
			return;
		}

		event.preventDefault();
		root.dataset.pointer = "true";
		root.focus({ preventScroll: true });
		root.setPointerCapture(event.pointerId);
		gesture =
			event.shiftKey || event.button === 1 ? { kind: "pan", from: event.clientX, view: { ...view }, moved: false } : { kind: "brush", from: event.clientX };
	});

	root.addEventListener("pointermove", (event) => {
		if (event.pointerType === "touch") {
			touches.set(event.pointerId, event.clientX);
		}

		if (!gesture) {
			if (event.pointerType !== "touch") {
				show(nearest(event.clientX));
			}

			return;
		}

		if (gesture.kind === "brush") {
			drawSelection(gesture.from, event.clientX);
			show(nearest(event.clientX));
		} else if (gesture.kind === "pan") {
			const distance = event.clientX - gesture.from;

			if (!gesture.moved && Math.abs(distance) < DRAG_THRESHOLD) {
				return;
			}

			gesture.moved = true;
			plot.classList.add("panning");
			const by = (-distance / Math.max(1, innerWidth)) * (gesture.view.end - gesture.view.start);
			setView(gesture.view.start + by, gesture.view.end + by);
			hide();
		} else {
			const [a, b] = [...touches.values()];

			if (a === undefined || b === undefined) {
				return;
			}

			const size = ((gesture.view.end - gesture.view.start) * gesture.distance) / Math.max(20, Math.abs(a - b));
			const ratio = ((a + b) / 2 - root.getBoundingClientRect().left - MARGIN.left) / Math.max(1, innerWidth);
			setView(gesture.anchor - ratio * size, gesture.anchor - ratio * size + size);
			hide();
		}
	});

	const finish = (event: PointerEvent) => {
		touches.delete(event.pointerId);
		const current = gesture;

		if (current?.kind === "brush") {
			selection.style.display = "none";

			if (Math.abs(event.clientX - current.from) > DRAG_THRESHOLD) {
				const a = clamp(indexAt(Math.min(current.from, event.clientX)), 0, lastIndex);
				const b = clamp(indexAt(Math.max(current.from, event.clientX)), 0, lastIndex);
				const middle = (a + b) / 2;
				const size = Math.max(minimumSpan, b - a);
				setView(middle - size / 2, middle + size / 2);
			}
		} else if (current?.kind === "pan" && !current.moved && event.pointerType === "touch") {
			show(nearest(event.clientX));
		}

		if (event.pointerType === "touch" && touches.size === 1) {
			const remaining = [...touches.values()][0]!;
			gesture = { kind: "pan", from: remaining, view: { ...view }, moved: true };
		} else if (touches.size === 0) {
			gesture = null;
			plot.classList.remove("panning");
		}
	};

	root.addEventListener("pointerup", finish);
	root.addEventListener("pointercancel", finish);
	root.addEventListener("pointerleave", (event) => {
		if (!gesture && event.pointerType !== "touch") {
			hide();
		}
	});
	root.addEventListener("dblclick", () => {
		if (zoomable) {
			setView(0, lastIndex);
		}
	});
	root.addEventListener(
		"wheel",
		(event) => {
			if (!zoomable) {
				return;
			}

			const scale = wheelScale(event, innerWidth);
			const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY);

			if (event.ctrlKey || event.metaKey) {
				event.preventDefault();
				zoomAround(indexAt(event.clientX), Math.exp(event.deltaY * scale * 0.0025));
			} else if (sideways || event.shiftKey) {
				event.preventDefault();
				const delta = (sideways ? event.deltaX : event.deltaY) * scale;
				shift((delta / Math.max(1, innerWidth)) * span());
			}
		},
		{ passive: false },
	);
	root.addEventListener("blur", () => {
		delete root.dataset.pointer;
		hide();
	});
	root.addEventListener("focus", () => {
		if (!gesture) {
			show(active < 0 ? lastVisible() : active);
		}
	});
	root.addEventListener("keydown", (event) => {
		if (!["Shift", "Control", "Meta", "Alt"].includes(event.key)) {
			delete root.dataset.pointer;
		}

		const current = active < 0 ? lastVisible() : active;

		if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") {
			event.preventDefault();
			const next = event.key === "Home" ? 0 : event.key === "End" ? lastIndex : clamp(current + (event.key === "ArrowLeft" ? -1 : 1), 0, lastIndex);
			active = next;
			reveal(next);
			show(next);
		} else if (zoomable && (event.key === "+" || event.key === "=")) {
			event.preventDefault();
			zoomAround(current, ZOOM_STEP);
		} else if (zoomable && event.key === "-") {
			event.preventDefault();
			zoomAround(current, 1 / ZOOM_STEP);
		} else if (zoomable && event.key === "0") {
			event.preventDefault();
			setView(0, lastIndex);
		} else if (event.key === "Escape") {
			hide();
		}
	});

	if (navigator) {
		const at = (clientX: number) => ((clientX - navigator.getBoundingClientRect().left - MARGIN.left) / Math.max(1, innerWidth)) * lastIndex;

		navigator.addEventListener("pointerdown", (event) => {
			if (event.pointerType === "mouse" && event.button !== 0) {
				return;
			}

			event.preventDefault();
			const target = event.target instanceof Element ? event.target : null;
			let handle = target?.getAttribute("data-handle") ?? null;
			const origin = at(event.clientX);

			if (!handle) {
				const size = span();
				setView(origin - size / 2, origin + size / 2);
				handle = "move";
			}

			const before = { ...view };
			navigator.classList.add("dragging");

			track(
				navigator,
				event,
				(next) => {
					const by = at(next.clientX) - origin;

					if (handle === "start") {
						setView(clamp(before.start + by, 0, before.end - minimumSpan), before.end);
					} else if (handle === "end") {
						setView(before.start, clamp(before.end + by, before.start + minimumSpan, lastIndex));
					} else {
						setView(before.start + by, before.end + by);
					}
				},
				() => navigator.classList.remove("dragging"),
			);
		});
		navigator.addEventListener("dblclick", () => setView(0, lastIndex));
		navigator.addEventListener(
			"wheel",
			(event) => {
				const scale = wheelScale(event, innerWidth);

				if (event.ctrlKey || event.metaKey) {
					event.preventDefault();
					zoomAround((view.start + view.end) / 2, Math.exp(event.deltaY * scale * 0.0025));
				} else if (Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.shiftKey) {
					event.preventDefault();
					const delta = (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) * scale;
					shift((delta / Math.max(1, innerWidth)) * lastIndex);
				}
			},
			{ passive: false },
		);
		navigator.addEventListener("keydown", (event) => {
			const step = Math.max(1, span() * 0.1);
			const actions: Record<string, () => void> = {
				ArrowLeft: () => shift(-step),
				ArrowRight: () => shift(step),
				PageUp: () => shift(-span()),
				PageDown: () => shift(span()),
				Home: () => shift(-view.start),
				End: () => shift(lastIndex - view.end),
				"+": () => zoomAround((view.start + view.end) / 2, ZOOM_STEP),
				"=": () => zoomAround((view.start + view.end) / 2, ZOOM_STEP),
				"-": () => zoomAround((view.start + view.end) / 2, 1 / ZOOM_STEP),
				"0": () => setView(0, lastIndex),
			};
			const action = actions[event.key];

			if (action) {
				event.preventDefault();
				action();
			}
		});
	}

	plot.replaceChildren(root, tooltip, ...(navigator ? [navigator] : []), ...(hint ? [hint] : []));

	return {
		render,
		reset: () => setView(0, lastIndex),
	};
}

export function renderActivityChart(container: HTMLElement, data: ActivityDay[]): void {
	renderChart(container, MAIL_CHART, data);
}

function fill<T extends ChartDay>(container: HTMLElement, tools: HTMLElement, spec: ChartSpec<T>, data: T[], title: string, large: boolean): void {
	const key = `daily|${title}|${spec.description}`;
	const header = element("div", "chart-header");
	const figures = element("div", "chart-figures");
	const columns = [...spec.lines, ...spec.extras];
	const totals = columns.map((column) => {
		const figure = element("div", "chart-figure");
		const total = element("strong", "");
		figure.append(total, element("span", "", column.label));
		figures.append(figure);
		return { column, total };
	});

	const range = element("div", "chart-range");
	const rangeLabel = element("span", "");
	const reset = element("button", "text-button", "Show whole period");
	reset.type = "button";
	range.append(rangeLabel, reset);
	range.hidden = true;

	const toggle = toolButton("table", "Show as table");
	const download = toolButton("download", "Download as CSV");
	const actions: HTMLElement[] = [toggle, download];
	header.append(figures, legend(spec));

	if (large) {
		container.classList.add("is-daily");
	} else {
		const open = toolButton("expand", "Show full screen");
		open.dataset.expand = key;
		open.addEventListener("click", () => {
			const view = expand(key, title);
			fill(view.body, view.tools, spec, data, title, true);
		});
		actions.push(open);
		header.append(tools);
	}

	const plot = element("div", "chart-plot");
	const tableView = table(spec, data);
	tableView.hidden = true;

	toggle.addEventListener("click", () => {
		tableView.hidden = !tableView.hidden;
		plot.hidden = !tableView.hidden;
		range.hidden = !tableView.hidden || range.dataset.zoomed !== "true";
		setTool(toggle, tableView.hidden ? "table" : "chart", tableView.hidden ? "Show as table" : "Show as chart");
	});
	download.addEventListener("click", () => {
		downloadCsv(fileName(spec.description), [
			["Day", ...columns.map((column) => column.label)],
			...data.map((day) => [day.day, ...columns.map((column) => value(day, column.key))]),
		]);
	});

	const update = (first: number, last: number, zoomed: boolean) => {
		for (const { column, total } of totals) {
			total.textContent = formatCount(data.slice(first, last + 1).reduce((sum, day) => sum + value(day, column.key), 0));
		}

		range.dataset.zoomed = String(zoomed);
		range.hidden = !zoomed || plot.hidden;

		if (zoomed && data[first] && data[last]) {
			rangeLabel.textContent = `Showing ${formatDay(data[first].day)} to ${formatDay(data[last].day)}`;
		}
	};

	container.replaceChildren(header, range, plot, tableView);
	container.classList.remove("is-loading");

	if (data.length === 0) {
		tools.replaceChildren();
		plot.replaceChildren(element("p", "muted", "No activity in this period"));
		update(0, -1, false);
		return;
	}

	tools.replaceChildren(...actions);
	const chart = createChart(plot, spec, data, `${spec.description}|${data[0]!.day}|${data.length}`, update, large ? expandedHeight(LARGE_RESERVED) : HEIGHT);
	reset.addEventListener("click", () => chart.reset());
	chart.render();

	let lastWidth = plot.clientWidth;
	const observer = new ResizeObserver(() => {
		if (!plot.isConnected) {
			observer.disconnect();
			return;
		}

		if (plot.clientWidth !== lastWidth && !plot.hidden) {
			lastWidth = plot.clientWidth;
			chart.render();
		}
	});
	observer.observe(plot);
}

export function renderChart<T extends ChartDay>(container: HTMLElement, spec: ChartSpec<T>, data: T[]): void {
	const title = container.closest(".card")?.querySelector("h2")?.textContent?.trim() || spec.description;
	fill(container, element("div", "chart-tools"), spec, data, title, false);
	const view = expandedView(`daily|${title}|${spec.description}`);

	if (view) {
		fill(view.body, view.tools, spec, data, title, true);
	}
}
