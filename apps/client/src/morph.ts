export interface MorphOptions {
	quiet?: boolean;
	keys?: string[];
	keep?: (element: Element, attribute: string) => boolean;
}

interface Keys {
	of: Map<Element, string>;
	hard: Set<Element>;
}

interface Rendered {
	value: string | null;
	checked: boolean;
	selected: boolean;
	text: string;
	live: string;
}

const HARD_KEYS = ["id", "data-key"];
const NO_KEYS: Keys = { of: new Map(), hard: new Set() };
const CONTROLS = "input, textarea, option";

function hardKey(element: Element, names: string[]): string {
	for (const name of names) {
		const value = element.getAttribute(name);

		if (value) {
			return `${element.localName}|${name}|${value}`;
		}
	}

	return "";
}

function softKey(element: Element): string {
	const inner = element.querySelector("[id]");
	return inner?.id ? `${element.localName}|holds|${inner.id}` : "";
}

function keysOf(parent: ParentNode, names: string[]): Keys {
	const of = new Map<Element, string>();
	const hard = new Set<Element>();
	const counts = new Map<string, number>();

	for (const child of parent.children) {
		const own = hardKey(child, names);
		const key = own || softKey(child);

		if (key) {
			of.set(child, key);
			counts.set(key, (counts.get(key) ?? 0) + 1);

			if (own) {
				hard.add(child);
			}
		}
	}

	for (const [child, key] of of) {
		if (counts.get(key) !== 1) {
			of.delete(child);
			hard.delete(child);
		}
	}

	return { of, hard };
}

function sameKind(from: Node, to: Node): boolean {
	if (from.nodeType !== to.nodeType) {
		return false;
	}

	if (!(from instanceof Element) || !(to instanceof Element)) {
		return true;
	}

	if (from.localName !== to.localName || from.namespaceURI !== to.namespaceURI) {
		return false;
	}

	return from.localName !== "input" || from.getAttribute("type") === to.getAttribute("type");
}

function editable(element: Element): boolean {
	const value = element.getAttribute("contenteditable");
	return value !== null && value !== "false";
}

function rendered(element: Element): Rendered {
	const typed = (element instanceof HTMLInputElement && element.type !== "file") || element instanceof HTMLTextAreaElement;
	return {
		value: element.getAttribute("value"),
		checked: element.hasAttribute("checked"),
		selected: element.hasAttribute("selected"),
		text: element instanceof HTMLTextAreaElement ? element.defaultValue : "",
		live: typed ? element.value : "",
	};
}

function pushState(from: Element, before: Rendered | null, next: Rendered): void {
	if (from instanceof HTMLInputElement) {
		if (from.type === "file") {
			if (!before && from.value) {
				from.value = "";
			}

			return;
		}

		if ((!before || next.value !== before.value) && from.value !== next.live) {
			from.value = next.live;
		}

		if ((!before || next.checked !== before.checked) && from.checked !== next.checked) {
			from.checked = next.checked;
		}
	} else if (from instanceof HTMLTextAreaElement) {
		if ((!before || next.text !== before.text) && from.value !== next.live) {
			from.value = next.live;
		}
	} else if (from instanceof HTMLOptionElement) {
		if ((!before || next.selected !== before.selected) && from.selected !== next.selected) {
			from.selected = next.selected;
		}
	}
}

function settle(from: Element, to: Element): void {
	if (from.matches(CONTROLS)) {
		pushState(from, null, rendered(to));
	}

	const live = from.querySelectorAll(CONTROLS);

	if (live.length === 0) {
		return;
	}

	const fresh = to.querySelectorAll(CONTROLS);

	for (let index = 0; index < live.length; index += 1) {
		const match = fresh[index];

		if (match) {
			pushState(live[index]!, null, rendered(match));
		}
	}
}

function syncAttributes(from: Element, to: Element, options: MorphOptions): void {
	const current = from.attributes;

	for (let index = current.length - 1; index >= 0; index -= 1) {
		const attribute = current[index]!;

		if (!to.hasAttribute(attribute.name) && !options.keep?.(from, attribute.name)) {
			from.removeAttributeNode(attribute);
		}
	}

	const wanted = to.attributes;

	for (let index = 0; index < wanted.length; index += 1) {
		const attribute = wanted[index]!;

		if (from.getAttribute(attribute.name) !== attribute.value && !options.keep?.(from, attribute.name)) {
			from.setAttributeNS(attribute.namespaceURI, attribute.name, attribute.value);
		}
	}
}

function syncElement(from: Element, to: Element, options: MorphOptions): void {
	const quiet = options.quiet === true;

	if (quiet && from.hasAttribute("data-hold") && to.hasAttribute("data-hold")) {
		return;
	}

	if (from.isEqualNode(to)) {
		if (!quiet) {
			settle(from, to);
		}

		return;
	}

	const control = from.localName === "input" || from.localName === "textarea" || from.localName === "option";
	const before = control ? rendered(from) : null;
	const next = control ? rendered(to) : null;
	syncAttributes(from, to, options);

	if (editable(from) && editable(to)) {
		if (!quiet && from.innerHTML !== to.innerHTML) {
			from.replaceChildren(...to.childNodes);
		}

		return;
	}

	syncChildren(from, to, options);

	if (next) {
		pushState(from, quiet ? before : null, next);
	}
}

function syncNode(from: Node, to: Node, options: MorphOptions): void {
	if (from instanceof Element && to instanceof Element) {
		syncElement(from, to, options);
	} else if (from.nodeValue !== to.nodeValue) {
		from.nodeValue = to.nodeValue;
	}
}

function syncChildren(from: Element, to: ParentNode, options: MorphOptions): void {
	const names = options.keys ? [...HARD_KEYS, ...options.keys] : HARD_KEYS;
	const needed = from.firstElementChild !== null && to.firstElementChild !== null;
	const current = needed ? keysOf(from, names) : NO_KEYS;
	const wanted = needed ? keysOf(to, names) : NO_KEYS;
	const wantedKeys = new Set(wanted.of.values());
	const byKey = new Map<string, Element>();

	for (const [child, key] of current.of) {
		if (wantedKeys.has(key)) {
			byKey.set(key, child);
		}
	}

	const claimed = (node: Node): boolean => node instanceof Element && byKey.get(current.of.get(node) ?? "") === node;
	const reserved = (node: Node): boolean => claimed(node) || (node instanceof Element && current.hard.has(node));
	let cursor: ChildNode | null = from.firstChild;
	let next: ChildNode | null = to.firstChild;

	while (next) {
		const following: ChildNode | null = next.nextSibling;
		const key = next instanceof Element ? wanted.of.get(next) : undefined;
		const keyed = key ? byKey.get(key) : undefined;
		let match: ChildNode | null = keyed && sameKind(keyed, next) ? keyed : null;

		if (keyed && !match) {
			byKey.delete(key!);
		}

		if (!match && !(next instanceof Element && wanted.hard.has(next))) {
			let candidate = cursor;

			while (candidate && reserved(candidate)) {
				candidate = candidate.nextSibling;
			}

			if (candidate && sameKind(candidate, next)) {
				match = candidate;
			}
		}

		if (!match) {
			from.insertBefore(next, cursor);
			next = following;
			continue;
		}

		if (match === cursor) {
			cursor = cursor.nextSibling;
		} else {
			let between = cursor;
			let disposable = true;

			while (between && between !== match) {
				if (claimed(between)) {
					disposable = false;
					break;
				}

				between = between.nextSibling;
			}

			if (disposable) {
				while (cursor && cursor !== match) {
					const after: ChildNode | null = cursor.nextSibling;
					cursor.remove();
					cursor = after;
				}

				cursor = match.nextSibling;
			} else {
				from.insertBefore(match, cursor);
			}
		}

		if (key) {
			byKey.delete(key);
		}

		syncNode(match, next, options);
		next = following;
	}

	while (cursor) {
		const after: ChildNode | null = cursor.nextSibling;
		cursor.remove();
		cursor = after;
	}
}

export function morph(target: Element, html: string, options: MorphOptions = {}): void {
	const template = document.createElement("template");
	template.innerHTML = html;
	syncChildren(target, template.content, options);
}
