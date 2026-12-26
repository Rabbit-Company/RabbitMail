import type { Web } from "@rabbit-company/web";
import type { Schema } from "./openapi.ts";

interface Parameter {
	name: string;
	in: string;
	required?: boolean;
	description?: string;
	schema?: Schema;
}

interface Operation {
	summary?: string;
	description?: string;
	tags?: string[];
	parameters?: Parameter[];
	requestBody?: { content?: Record<string, { schema?: Schema }> };
	responses?: Record<string, { description?: string; $ref?: string; content?: Record<string, { schema?: Schema }> }>;
	security?: Array<Record<string, string[]>>;
}

const METHODS = ["get", "post", "put", "patch", "delete"];

const STYLE = `
:root { color-scheme: light dark; --ink: #1f2937; --muted: #5b6472; --line: #e3e7ee; --soft: #f4f6fa; --accent: #2f6fec; --paper: #ffffff; }
@media (prefers-color-scheme: dark) { :root { --ink: #e6e9ef; --muted: #a2a9b6; --line: #2a303b; --soft: #181c23; --accent: #7aa5ff; --paper: #0f1217; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 15px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 980px; margin: 0 auto; padding: 40px 24px 80px; }
h1 { margin: 0 0 4px; font-size: 30px; letter-spacing: -0.02em; }
h2 { margin: 56px 0 8px; padding-bottom: 8px; border-bottom: 1px solid var(--line); font-size: 22px; }
h3 { margin: 0; font-size: 16px; }
h4 { margin: 18px 0 6px; color: var(--muted); font-size: 12px; letter-spacing: 0.06em; text-transform: uppercase; }
p { margin: 8px 0; }
a { color: var(--accent); }
code { padding: 1px 5px; border-radius: 5px; background: var(--soft); font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
.muted { color: var(--muted); }
.links { display: flex; flex-wrap: wrap; gap: 8px 18px; margin: 14px 0 0; }
nav { margin: 28px 0 0; padding: 16px 18px; border: 1px solid var(--line); border-radius: 12px; }
nav ul { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 4px 18px; margin: 0; padding: 0; list-style: none; }
.operation { margin: 18px 0; padding: 18px 20px; border: 1px solid var(--line); border-radius: 12px; }
.operation header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; }
.method { min-width: 62px; padding: 2px 8px; border-radius: 6px; color: #fff; font: 700 12px/1.6 ui-monospace, monospace; text-align: center; text-transform: uppercase; }
.get { background: #2f7d4f; } .post { background: #2f6fec; } .put, .patch { background: #9a6200; } .delete { background: #c2352d; }
.path { font: 600 14px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
.scope { margin-left: auto; padding: 1px 8px; border-radius: 999px; background: var(--soft); color: var(--muted); font-size: 12px; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { padding: 7px 8px; border-top: 1px solid var(--line); text-align: left; vertical-align: top; }
th { color: var(--muted); font-size: 12px; font-weight: 600; }
td:first-child { white-space: nowrap; }
.depth-1 td:first-child { padding-left: 24px; } .depth-2 td:first-child { padding-left: 40px; } .depth-3 td:first-child { padding-left: 56px; }
.required { color: #c2352d; font-size: 12px; }
.type { color: var(--muted); font-size: 13px; }
.status { font: 600 13px ui-monospace, monospace; }
@media (max-width: 640px) { main { padding: 24px 14px 60px; } td:first-child { white-space: normal; } .scope { margin-left: 0; } }
`;

function escape(value: unknown): string {
	return String(value ?? "")
		.replace(/&/gu, "&amp;")
		.replace(/</gu, "&lt;")
		.replace(/>/gu, "&gt;")
		.replace(/"/gu, "&quot;");
}

function text(value: string | undefined): string {
	return (value ?? "")
		.split(/\n{2,}/u)
		.filter((part) => part.trim())
		.map((part) => `<p>${escape(part).replace(/`([^`]+)`/gu, "<code>$1</code>")}</p>`)
		.join("");
}

function slug(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-|-$/gu, "");
}

function refName(schema: Schema): string | null {
	const value = schema.$ref;
	return typeof value === "string" ? value.split("/").at(-1)! : null;
}

function typeOf(schema: Schema | undefined): string {
	if (!schema) {
		return "";
	}

	const name = refName(schema);

	if (name) {
		return `<a href="#schema-${slug(name)}">${escape(name)}</a>`;
	}

	for (const key of ["oneOf", "anyOf"]) {
		if (Array.isArray(schema[key])) {
			return (schema[key] as Schema[]).map(typeOf).join(" or ");
		}
	}

	if (Array.isArray(schema.allOf)) {
		return (schema.allOf as Schema[]).map(typeOf).join(" with ");
	}

	if ("const" in schema) {
		return `<code>${escape(JSON.stringify(schema.const))}</code>`;
	}

	if (Array.isArray(schema.enum)) {
		return `one of ${(schema.enum as unknown[]).map((item) => `<code>${escape(JSON.stringify(item))}</code>`).join(", ")}`;
	}

	const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string | undefined].filter(Boolean);
	const words = types.map((type) => {
		if (type === "array") {
			return `list of ${typeOf(schema.items as Schema | undefined) || "values"}`;
		}

		if (type === "string" && typeof schema.format === "string") {
			return `string (${escape(schema.format)})`;
		}

		return escape(type);
	});
	return words.join(" or ") || "object";
}

function limits(schema: Schema): string {
	const parts = [
		schema.minimum !== undefined && `at least ${schema.minimum}`,
		schema.maximum !== undefined && `at most ${schema.maximum}`,
		schema.maxLength !== undefined && `up to ${schema.maxLength} characters`,
		schema.maxItems !== undefined && `up to ${schema.maxItems} items`,
		schema.default !== undefined && `default ${JSON.stringify(schema.default)}`,
	].filter(Boolean);
	return parts.length > 0 ? `<span class="type">${escape(parts.join(", "))}</span>` : "";
}

function fieldRows(schema: Schema, depth = 0): string {
	const properties = schema.properties as Record<string, Schema> | undefined;

	if (!properties) {
		return "";
	}

	const required = new Set((schema.required as string[] | undefined) ?? []);
	return Object.entries(properties)
		.map(([name, field]) => {
			const items = field.type === "array" ? (field.items as Schema | undefined) : undefined;
			const nested = depth < 3 ? (field.properties ? fieldRows(field, depth + 1) : items?.properties ? fieldRows(items, depth + 1) : "") : "";
			const description = typeof field.description === "string" ? escape(field.description) : "";
			return `<tr class="depth-${depth}"><td><code>${escape(name)}</code>${required.has(name) ? ' <span class="required">required</span>' : ""}</td><td class="type">${typeOf(field)}</td><td>${[description, limits(field)].filter(Boolean).join(" ")}</td></tr>${nested}`;
		})
		.join("");
}

function schemaBlock(schema: Schema | undefined): string {
	if (!schema) {
		return "";
	}

	const rows = fieldRows(schema);
	const description = typeof schema.description === "string" ? `<p class="muted">${escape(schema.description)}</p>` : "";
	return rows
		? `${description}<table><thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead><tbody>${rows}</tbody></table>`
		: `${description}<p class="type">${typeOf(schema)}</p>`;
}

function parametersBlock(parameters: Parameter[]): string {
	if (parameters.length === 0) {
		return "";
	}

	return `<h4>Parameters</h4><table><thead><tr><th>Name</th><th>In</th><th>Type</th><th>Notes</th></tr></thead><tbody>${parameters
		.map(
			(parameter) =>
				`<tr><td><code>${escape(parameter.name)}</code>${parameter.required ? ' <span class="required">required</span>' : ""}</td><td class="type">${escape(parameter.in)}</td><td class="type">${typeOf(parameter.schema)}</td><td>${escape(parameter.description ?? "")} ${parameter.schema ? limits(parameter.schema) : ""}</td></tr>`,
		)
		.join("")}</tbody></table>`;
}

function responsesBlock(responses: Operation["responses"], document: Schema): string {
	const shared = ((document.components as Schema | undefined)?.responses ?? {}) as Record<string, { description?: string }>;
	const entries = Object.entries(responses ?? {});
	const success = entries.find(([status]) => status.startsWith("2"));
	const body = success?.[1].content ? Object.values(success[1].content)[0]?.schema : undefined;
	const rows = entries
		.map(([status, response]) => {
			const description = response.$ref ? shared[response.$ref.split("/").at(-1)!]?.description : response.description;
			return `<tr><td class="status">${escape(status)}</td><td>${escape(description ?? "")}</td></tr>`;
		})
		.join("");
	return `${body ? `<h4>Response</h4>${schemaBlock(body)}` : ""}<h4>Status codes</h4><table><tbody>${rows}</tbody></table>`;
}

function operationBlock(method: string, path: string, operation: Operation, document: Schema): string {
	const scope = Object.values(operation.security?.[0] ?? {})[0]?.[0];
	const body = operation.requestBody?.content ? Object.values(operation.requestBody.content)[0]?.schema : undefined;
	const id = slug(`${method} ${path}`);
	return `<section class="operation" id="${id}"><header><span class="method ${method}">${method}</span><span class="path">${escape(path)}</span>${scope ? `<span class="scope">${escape(scope)}</span>` : ""}</header><h3>${escape(operation.summary ?? "")}</h3>${text(operation.description)}${parametersBlock(operation.parameters ?? [])}${body ? `<h4>Request body</h4>${schemaBlock(body)}` : ""}${responsesBlock(operation.responses, document)}</section>`;
}

export function renderApiReference(document: Schema, specPath: string): string {
	const info = (document.info ?? {}) as { title?: string; version?: string; description?: string };
	const external = document.externalDocs as { url?: string; description?: string } | undefined;
	const tags = ((document.tags ?? []) as Array<{ name: string; description?: string }>).map((tag) => ({ ...tag, operations: [] as string[] }));
	const byTag = new Map(tags.map((tag) => [tag.name, tag]));

	for (const [path, item] of Object.entries((document.paths ?? {}) as Record<string, Record<string, Operation>>)) {
		for (const method of METHODS) {
			const operation = item[method];

			if (!operation) {
				continue;
			}

			const tagName = operation.tags?.[0] ?? "Other";
			const tag = byTag.get(tagName) ?? { name: tagName, operations: [] as string[] };

			if (!byTag.has(tagName)) {
				byTag.set(tagName, tag);
				tags.push(tag);
			}

			tag.operations.push(operationBlock(method, path, operation, document));
		}
	}

	const webhooks = Object.entries((document.webhooks ?? {}) as Record<string, { post?: Operation }>);
	const schemas = Object.entries(((document.components as Schema | undefined)?.schemas ?? {}) as Record<string, Schema>);
	const security = Object.values(
		((document.components as Schema | undefined)?.securitySchemes ?? {}) as Record<string, { bearerFormat?: string; description?: string }>,
	)[0];
	const sections = tags.filter((tag) => tag.operations.length > 0);

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escape(info.title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>${escape(info.title)}</h1>
<p class="muted">Version ${escape(info.version)}</p>
${text(info.description)}
<div class="links"><a href="${escape(specPath)}">OpenAPI document</a>${external?.url ? `<a href="${escape(external.url)}" rel="noreferrer">${escape(external.description ?? "Guide")}</a>` : ""}</div>
<nav aria-label="Contents"><ul>${sections.map((tag) => `<li><a href="#${slug(tag.name)}">${escape(tag.name)}</a></li>`).join("")}${webhooks.length > 0 ? '<li><a href="#webhook-events">Webhook events</a></li>' : ""}<li><a href="#objects">Objects</a></li></ul></nav>
<h2 id="authentication">Authentication</h2>
<p>${security?.description ? `${escape(security.description)}. ` : ""}Send it in the <code>Authorization</code> header as <code>Bearer</code> followed by its value${security?.bearerFormat ? `, which is ${escape(security.bearerFormat)}` : ""}.</p>
<p>Each operation names the scope it needs. Request and response bodies are JSON, and requests with a body send <code>Content-Type: application/json</code>.</p>
${sections.map((tag) => `<h2 id="${slug(tag.name)}">${escape(tag.name)}</h2>${text(tag.description)}${tag.operations.join("")}`).join("")}
${
	webhooks.length > 0
		? `<h2 id="webhook-events">Webhook events</h2><p>RabbitMail sends these as a <code>POST</code> with a JSON body to the addresses you register.</p>${webhooks
				.map(([name, item]) => {
					const operation = item.post ?? {};
					const body = operation.requestBody?.content ? Object.values(operation.requestBody.content)[0]?.schema : undefined;
					return `<section class="operation" id="event-${slug(name)}"><header><span class="method post">event</span><span class="path">${escape(name)}</span></header><h3>${escape(operation.summary ?? "")}</h3>${text(operation.description)}${body ? `<h4>Body</h4>${schemaBlock(body)}` : ""}</section>`;
				})
				.join("")}`
		: ""
}
<h2 id="objects">Objects</h2>
${schemas.map(([name, schema]) => `<section class="operation" id="schema-${slug(name)}"><h3>${escape(name)}</h3>${schemaBlock(schema)}</section>`).join("")}
</main>
</body>
</html>`;
}

async function styleHash(): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(STYLE));
	return `'sha256-${Buffer.from(digest).toString("base64")}'`;
}

export function registerApiReferenceRoute(app: Web, path: string, specPath: string, document: () => Schema): void {
	let page: string | undefined;
	let policy: string | undefined;

	app.get(path, async () => {
		page ??= renderApiReference(document(), specPath);
		policy ??= ["default-src 'none'", `style-src ${await styleHash()}`, "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"].join("; ");
		return new Response(page, {
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "public, max-age=300",
				"Content-Security-Policy": policy,
				"X-Content-Type-Options": "nosniff",
				"Referrer-Policy": "no-referrer",
			},
		});
	});
}
