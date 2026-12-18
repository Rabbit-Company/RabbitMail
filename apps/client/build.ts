import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { copyArgon2Assets } from "./assets.ts";

const projectDirectory = dirname(fileURLToPath(import.meta.url));
const outputDirectory = join(projectDirectory, "dist");

await rm(outputDirectory, { recursive: true, force: true });

const result = await Bun.build({
	entrypoints: [join(projectDirectory, "index.html")],
	outdir: outputDirectory,
	target: "browser",
	minify: true,
});

if (!result.success) {
	throw new AggregateError(result.logs, "RabbitMail client build failed");
}

await copyArgon2Assets(outputDirectory);

for (const output of result.outputs) {
	console.log(`${output.path} ${output.size} bytes`);
}
