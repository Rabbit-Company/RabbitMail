const header = document.querySelector<HTMLElement>(".site-header");
const menu = document.querySelector<HTMLButtonElement>("[data-menu]");
const links = document.getElementById("nav-links");

function markScrolled(): void {
	header?.classList.toggle("scrolled", window.scrollY > 8);
}

function setMenu(open: boolean): void {
	links?.classList.toggle("open", open);
	menu?.setAttribute("aria-expanded", String(open));
}

window.addEventListener("scroll", markScrolled, { passive: true });
markScrolled();

menu?.addEventListener("click", () => setMenu(menu.getAttribute("aria-expanded") !== "true"));

links?.addEventListener("click", (event) => {
	if (event.target instanceof HTMLAnchorElement) setMenu(false);
});

document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") setMenu(false);
});

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
	button.addEventListener("click", async () => {
		const source = document.getElementById(button.dataset.copy ?? "");
		if (!source) return;
		try {
			await navigator.clipboard.writeText(source.textContent ?? "");
			button.textContent = "Copied";
		} catch {
			button.textContent = "Select and copy";
		}
		setTimeout(() => {
			button.textContent = "Copy";
		}, 1800);
	});
}

const matrix = document.querySelector<HTMLTableElement>(".matrix");

if (matrix) {
	const headers = [...matrix.querySelectorAll<HTMLTableCellElement>("thead th")].slice(1);
	const rows = [...matrix.querySelectorAll<HTMLTableRowElement>("tbody tr:not(.matrix-group)")].filter((row) => row.querySelector(".mark"));

	headers.forEach((header, index) => {
		const marks = rows.map((row) => row.cells[index + 1]?.querySelector(".mark"));
		const yes = marks.filter((mark) => mark?.classList.contains("mark-yes")).length;
		const part = marks.filter((mark) => mark?.classList.contains("mark-part")).length;
		const score = document.createElement("span");
		const bar = document.createElement("span");
		const text = document.createElement("span");
		score.className = "matrix-score";
		bar.className = "matrix-score-bar";
		bar.setAttribute("aria-hidden", "true");
		text.className = "matrix-score-text";
		text.textContent = `${yes} of ${rows.length}`;
		text.title = part > 0 ? `${yes} included and ${part} in part, out of ${rows.length} features` : `${yes} included, out of ${rows.length} features`;

		for (const [kind, count] of [
			["score-yes", yes],
			["score-part", part],
		] as const) {
			const segment = document.createElement("i");
			segment.className = kind;
			segment.style.width = `${(count / rows.length) * 100}%`;
			bar.append(segment);
		}

		score.append(bar, text);
		header.append(score);
	});
}
