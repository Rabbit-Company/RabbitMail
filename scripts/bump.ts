import { Glob } from "bun";

const root = new URL("..", import.meta.url).pathname;
const check = process.argv[2] === "--check";
const version = (check ? process.argv[3] : process.argv[2])?.replace(/^v/u, "");

if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) {
	console.error("Usage: bun run bump <version> or bun run bump --check <version>");
	process.exit(1);
}

const files: Array<{ path: string; pattern: RegExp }> = [
	...["package.json", ...new Glob("{apps,packages}/*/package.json").scanSync({ cwd: root })].sort().map((path) => ({
		path,
		pattern: /^(\t"version": ")([^"]+)(")/mu,
	})),
	{ path: "apps/native/src-tauri/Cargo.toml", pattern: /^(version = ")([^"]+)(")/mu },
	{ path: "apps/native/src-tauri/Cargo.lock", pattern: /^(name = "rabbitmail"\nversion = ")([^"]+)(")/mu },
];

const mismatched: string[] = [];

for (const { path, pattern } of files) {
	const file = Bun.file(`${root}${path}`);
	const text = await file.text();
	const current = pattern.exec(text)?.[2];

	if (current === undefined) {
		console.error(`No version found in ${path}`);
		process.exit(1);
	}

	if (check) {
		if (current !== version) {
			mismatched.push(`${path} has ${current}`);
		}
	} else if (current !== version) {
		await Bun.write(file, text.replace(pattern, `$1${version}$3`));
		console.log(`${path}: ${current} to ${version}`);
	}
}

if (mismatched.length > 0) {
	console.error(`Expected version ${version}, but ${mismatched.join(", ")}. Run: bun run bump ${version}`);
	process.exit(1);
}
