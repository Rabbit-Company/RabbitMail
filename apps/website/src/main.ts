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
