import type { SenderIconResult } from "./api.ts";
import { LOGO_SVG } from "./logo.ts";

function svgUrl(svg: string): string {
	return `data:image/svg+xml;base64,${btoa(svg)}`;
}

function portrait(background: string, skin: string, hair: string, shirt: string): string {
	return svgUrl(
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" fill="${background}"/><path d="M14 96c2-20 16-30 34-30s32 10 34 30z" fill="${shirt}"/><rect x="41" y="54" width="14" height="16" rx="6" fill="${skin}"/><ellipse cx="48" cy="40" rx="18" ry="21" fill="${skin}"/><path d="M29 41c-2-17 8-27 20-27 13 0 22 9 19 27-3-9-9-14-19-15-9 0-16 5-20 15z" fill="${hair}"/></svg>`,
	);
}

const copperlane = svgUrl(
	`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" fill="#fff4ec"/><path d="M66 31a24 24 0 1 0 0 34" fill="none" stroke="#c2652a" stroke-width="11" stroke-linecap="round"/><circle cx="66" cy="48" r="6" fill="#c2652a"/></svg>`,
);

export const DEMO_SENDER_ICONS: SenderIconResult[] = [
	{
		address: "updates@rabbit.si",
		bimi: { domain: "rabbit.si", image: svgUrl(LOGO_SVG.replace(' class="logo-mark"', "")), certificate: "valid", enforced: true },
		gravatar: null,
	},
	{
		address: "jon@copperlane.example",
		bimi: { domain: "copperlane.example", image: copperlane, certificate: "missing", enforced: false },
		gravatar: null,
	},
	{ address: "maja@northstar.example", bimi: null, gravatar: { image: portrait("#dfe9ff", "#f1c7a5", "#5b3a29", "#2f6fec") } },
	{ address: "ana@novak.example", bimi: null, gravatar: { image: portrait("#ffe9d6", "#e8b48f", "#22262e", "#2f8a6a") } },
	{ address: "mila@meadow.example", bimi: null, gravatar: { image: portrait("#e6f4ea", "#f0c4a0", "#8a4b2a", "#c2652a") } },
	{ address: "mila@copperlane.example", bimi: null, gravatar: { image: portrait("#fff1e0", "#f0c4a0", "#8a4b2a", "#246f62") } },
	{ address: "luka@vidmar.example", bimi: null, gravatar: { image: portrait("#e8eefc", "#d9a37e", "#3b2a20", "#5a6b8c") } },
	{ address: "elena@formandfield.example", bimi: null, gravatar: { image: portrait("#fbe8ef", "#e9b896", "#141414", "#a44e76") } },
	{
		address: "support@copperlane.example",
		bimi: { domain: "copperlane.example", image: copperlane, certificate: "missing", enforced: false },
		gravatar: null,
	},
	{
		address: "alerts@northbank-verify.example",
		bimi: { domain: "northbank-verify.example", image: copperlane, certificate: "missing", enforced: false },
		gravatar: null,
	},
];
