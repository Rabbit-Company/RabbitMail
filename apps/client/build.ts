import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { copyAppIcons, copyArgon2Assets, writeShellList } from "./assets.ts";

const projectDirectory = dirname(fileURLToPath(import.meta.url));
const outputDirectory = join(projectDirectory, "dist");

await rm(outputDirectory, { recursive: true, force: true });

const result = await Bun.build({
	entrypoints: [join(projectDirectory, "index.html"), join(projectDirectory, "secure.html")],
	outdir: outputDirectory,
	target: "browser",
	minify: true,
	splitting: true,
});

if (!result.success) {
	throw new AggregateError(result.logs, "RabbitMail client build failed");
}

const worker = await Bun.build({
	entrypoints: [join(projectDirectory, "src", "service-worker.ts")],
	outdir: outputDirectory,
	naming: "sw.js",
	target: "browser",
	minify: true,
});

if (!worker.success) {
	throw new AggregateError(worker.logs, "RabbitMail service worker build failed");
}

await copyArgon2Assets(outputDirectory);
await copyAppIcons(outputDirectory);
await writeShellList(outputDirectory);

for (const output of [...result.outputs, ...worker.outputs]) {
	console.log(`${output.path} ${output.size} bytes`);
}
