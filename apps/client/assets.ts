import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectDirectory = dirname(fileURLToPath(import.meta.url));
const vaultSourceDirectory = join(projectDirectory, "../../packages/vault/src");
const argon2Module = Bun.resolveSync("@rabbit-company/argon2id", vaultSourceDirectory);
const argon2ModuleDirectory = dirname(argon2Module);
const assetNames = ["argon2id_worker.js", "argon2id_wasm_bg.wasm"] as const;

export type Argon2AssetName = (typeof assetNames)[number];

export function argon2AssetPath(assetName: Argon2AssetName): string {
	return join(argon2ModuleDirectory, assetName);
}

export async function copyArgon2Assets(targetDirectory: string): Promise<void> {
	await Promise.all(
		assetNames.map(async (assetName) => {
			const source = Bun.file(argon2AssetPath(assetName));
			await Bun.write(join(targetDirectory, assetName), source);
		}),
	);
}

if (import.meta.main) {
	await copyArgon2Assets(projectDirectory);
}
