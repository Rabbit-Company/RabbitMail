import { t } from "./i18n.ts";
export interface RailReorderOptions {
	move(slot: string, index: number): boolean;
}

interface Gesture {
	pointerId: number;
	button: HTMLElement;
	slot: string;
	startX: number;
	startY: number;
	touch: boolean;
	timer: ReturnType<typeof setTimeout> | undefined;
	dragging: boolean;
	items: HTMLElement[];
	from: number;
	to: number;
	step: number;
}

const HOLD_MS = 350;
const MOUSE_SLOP = 6;
const TOUCH_SLOP = 10;
const ITEM = "[data-reorder]";

export function reorderTarget(from: number, offset: number, step: number, count: number): number {
	if (count < 1 || step <= 0 || !Number.isFinite(offset)) {
		return from;
	}

	return Math.max(0, Math.min(count - 1, from + Math.round(offset / step)));
}

export function reorderShift(index: number, from: number, to: number, step: number): number {
	if (from < to && index > from && index <= to) {
		return -step;
	}

	if (from > to && index < from && index >= to) {
		return step;
	}

	return 0;
}

function liveRegion(): HTMLElement {
	const existing = document.getElementById("rail-reorder-status");

	if (existing) {
		return existing;
	}

	const region = document.createElement("div");
	region.id = "rail-reorder-status";
	region.className = "visually-hidden";
	region.setAttribute("aria-live", "polite");
	document.body.append(region);
	return region;
}

export function enableRailReorder(root: HTMLElement, options: RailReorderOptions): void {
	let gesture: Gesture | null = null;
	let swallowClick = false;

	const siblings = (button: HTMLElement) => [...(button.parentElement?.querySelectorAll<HTMLElement>(ITEM) ?? [])];

	const finish = (current: Gesture) => {
		clearTimeout(current.timer);

		for (const item of current.items) {
			item.style.transform = "";
		}

		current.button.classList.remove("profile-dragging");
		current.button.parentElement?.classList.remove("profile-reordering");

		if (current.button.hasPointerCapture(current.pointerId)) {
			current.button.releasePointerCapture(current.pointerId);
		}

		gesture = null;
	};

	const begin = (current: Gesture) => {
		if (!current.button.isConnected) {
			gesture = null;
			return;
		}

		const items = siblings(current.button);
		const rects = items.map((item) => item.getBoundingClientRect());
		const first = rects[0];
		const second = rects[1];

		if (!first || !second) {
			gesture = null;
			return;
		}

		current.dragging = true;
		current.items = items;
		current.from = items.indexOf(current.button);
		current.to = current.from;
		current.step = second.top - first.top;
		current.button.setPointerCapture(current.pointerId);
		current.button.classList.add("profile-dragging");
		current.button.parentElement?.classList.add("profile-reordering");
	};

	const follow = (current: Gesture, y: number) => {
		const count = current.items.length;
		const offset = Math.max(-current.from * current.step, Math.min((count - 1 - current.from) * current.step, y - current.startY));
		current.to = reorderTarget(current.from, offset, current.step, count);
		current.button.style.transform = `translateY(${offset}px)`;

		current.items.forEach((item, index) => {
			if (item !== current.button) {
				const shift = reorderShift(index, current.from, current.to, current.step);
				item.style.transform = shift ? `translateY(${shift}px)` : "";
			}
		});
	};

	const moveAndFocus = (slot: string, index: number, count: number) => {
		if (!options.move(slot, index)) {
			return;
		}

		const moved = [...root.querySelectorAll<HTMLElement>(ITEM)].find((item) => item.dataset.slot === slot);
		moved?.focus();
		liveRegion().textContent = t("Moved to place {index} of {count}", { index: index + 1, count });
	};

	root.addEventListener("pointerdown", (event) => {
		swallowClick = false;
		const button = (event.target as HTMLElement).closest<HTMLElement>(ITEM);

		if (!button || event.button !== 0 || gesture || siblings(button).length < 2) {
			return;
		}

		const current: Gesture = {
			pointerId: event.pointerId,
			button,
			slot: button.dataset.slot ?? "",
			startX: event.clientX,
			startY: event.clientY,
			touch: event.pointerType === "touch",
			timer: undefined,
			dragging: false,
			items: [],
			from: 0,
			to: 0,
			step: 0,
		};
		gesture = current;

		if (current.touch) {
			current.timer = setTimeout(() => {
				if (gesture === current) {
					begin(current);
				}
			}, HOLD_MS);
		}
	});

	root.addEventListener("pointermove", (event) => {
		const current = gesture;

		if (!current || event.pointerId !== current.pointerId) {
			return;
		}

		if (!current.button.isConnected) {
			finish(current);
			return;
		}

		if (!current.dragging) {
			const distance = Math.hypot(event.clientX - current.startX, event.clientY - current.startY);

			if (current.touch && distance > TOUCH_SLOP) {
				finish(current);
			} else if (!current.touch && distance > MOUSE_SLOP) {
				begin(current);
			}

			return;
		}

		event.preventDefault();
		follow(current, event.clientY);
	});

	const release = (event: PointerEvent) => {
		const current = gesture;

		if (!current || event.pointerId !== current.pointerId) {
			return;
		}

		const { dragging, slot, from, to, items } = current;
		finish(current);

		if (!dragging) {
			return;
		}

		swallowClick = true;

		if (event.type === "pointerup" && to !== from) {
			moveAndFocus(slot, to, items.length);
		}
	};

	root.addEventListener("pointerup", release);
	root.addEventListener("pointercancel", release);

	root.addEventListener(
		"click",
		(event) => {
			if (swallowClick) {
				swallowClick = false;
				event.preventDefault();
				event.stopImmediatePropagation();
			}
		},
		true,
	);

	root.addEventListener("contextmenu", (event) => {
		if (gesture?.touch || (event.target as HTMLElement).closest(ITEM)?.classList.contains("profile-dragging")) {
			event.preventDefault();
		}
	});

	document.addEventListener(
		"touchmove",
		(event) => {
			if (gesture?.dragging) {
				event.preventDefault();
			}
		},
		{ passive: false },
	);

	root.addEventListener("keydown", (event) => {
		if (!event.altKey || event.ctrlKey || event.metaKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) {
			return;
		}

		const button = (event.target as HTMLElement).closest<HTMLElement>(ITEM);

		if (!button || gesture) {
			return;
		}

		event.preventDefault();
		const items = siblings(button);
		const index = items.indexOf(button) + (event.key === "ArrowUp" ? -1 : 1);

		if (index >= 0 && index < items.length) {
			moveAndFocus(button.dataset.slot ?? "", index, items.length);
		}
	});
}
