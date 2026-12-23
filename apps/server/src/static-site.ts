import { resolve, sep } from "node:path";

export interface StaticSites {
	clientDirectory?: string;
	adminDirectory?: string;
}

const PAGE_HEADERS = {
	"Cache-Control": "no-cache",
	"Content-Security-Policy": [
		"default-src 'self'",
		"script-src 'self' 'wasm-unsafe-eval'",
		"worker-src 'self' blob:",
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob: https: http:",
		"font-src 'self' data:",
		"frame-src 'self' blob: https:",
		"connect-src 'self' https: http:",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'self'",
		"frame-ancestors 'none'",
	].join("; "),
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
};

const SECURE_PAGE_HEADERS = {
	"Cache-Control": "no-store",
	"Content-Security-Policy": [
		"default-src 'self'",
		"script-src 'self' 'wasm-unsafe-eval'",
		"worker-src 'self' blob:",
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob:",
		"font-src 'self' data:",
		"frame-src 'self' blob:",
		"connect-src 'self'",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	].join("; "),
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"X-Robots-Tag": "noindex, nofollow",
};

async function fileResponse(root: string, relativePath: string, head: boolean, pageHeaders: Record<string, string> = PAGE_HEADERS): Promise<Response | null> {
	const base = resolve(root);
	const path = resolve(base, relativePath);

	if (path !== base && !path.startsWith(`${base}${sep}`)) {
		return null;
	}

	const file = Bun.file(path);

	if (!(await file.exists())) {
		return null;
	}

	const page = path.endsWith(".html");
	const hashed = /[/\\]chunk-[a-z0-9]+\.[a-z0-9]+$/u.test(path);
	return new Response(head ? null : file, {
		headers: {
			"Content-Type": file.type,
			...(page ? pageHeaders : { "Cache-Control": hashed ? "public, max-age=31536000, immutable" : "no-cache" }),
			...(!page ? { "X-Content-Type-Options": "nosniff" } : {}),
		},
	});
}

export async function staticSiteResponse(sites: StaticSites, request: Request): Promise<Response | null> {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return null;
	}

	let pathname: string;

	try {
		pathname = decodeURIComponent(new URL(request.url).pathname);
	} catch {
		return null;
	}

	if (pathname.includes("\0") || pathname.startsWith("/api/") || pathname === "/health") {
		return null;
	}

	if (pathname === "/admin" && sites.adminDirectory) {
		return new Response(null, { status: 308, headers: { Location: "/admin/" } });
	}

	if (pathname.startsWith("/s/") && sites.clientDirectory) {
		const rest = pathname.slice("/s/".length);
		const head = request.method === "HEAD";

		if (/^[A-Za-z0-9_-]{16,64}$/u.test(rest)) {
			return fileResponse(sites.clientDirectory, "secure.html", head, SECURE_PAGE_HEADERS);
		}

		return /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:js|css|wasm|svg|png|woff2?)$/u.test(rest) ? fileResponse(sites.clientDirectory, rest, head) : null;
	}

	const admin = pathname.startsWith("/admin/") && sites.adminDirectory !== undefined;
	const root = admin ? sites.adminDirectory : sites.clientDirectory;

	if (!root) {
		return null;
	}

	const relative = (admin ? pathname.slice("/admin/".length) : pathname.slice(1)) || "index.html";
	const head = request.method === "HEAD";
	const found = await fileResponse(root, relative, head);

	if (found || /\.[a-z0-9]+$/iu.test(relative)) {
		return found;
	}

	return fileResponse(root, "index.html", head);
}
