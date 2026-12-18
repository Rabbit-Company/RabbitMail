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

async function fileResponse(root: string, relativePath: string, head: boolean): Promise<Response | null> {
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
			...(page ? PAGE_HEADERS : { "Cache-Control": hashed ? "public, max-age=31536000, immutable" : "no-cache" }),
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
