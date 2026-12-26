import page from "./index.html";
import securePage from "./secure.html";
import { appIconNames, appIconPath, argon2AssetPath } from "./assets.ts";

const port = Number(Bun.env.PORT ?? 3001);

Bun.serve({
	port,
	development: {
		hmr: true,
	},
	routes: {
		"/": page,
		...Object.fromEntries(appIconNames.map((name) => [`/${name}`, new Response(Bun.file(appIconPath(name)), { headers: { "Content-Type": "image/png" } })])),
		"/s/:link": securePage,
		"/sw.js": async () => {
			const worker = await Bun.build({ entrypoints: [new URL("./src/service-worker.ts", import.meta.url).pathname], target: "browser" });
			return new Response(worker.outputs[0], { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" } });
		},
		"/argon2id_worker.js": new Response(Bun.file(argon2AssetPath("argon2id_worker.js")), {
			headers: {
				"Content-Type": "text/javascript; charset=utf-8",
			},
		}),
		"/argon2id_wasm_bg.wasm": new Response(Bun.file(argon2AssetPath("argon2id_wasm_bg.wasm")), {
			headers: {
				"Content-Type": "application/wasm",
			},
		}),
	},
});

console.log(`RabbitMail client ready at http://localhost:${port}`);
