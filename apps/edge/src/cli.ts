import { loadEdgeConfig } from "./config.ts";
import { PairingStore, printPairingCode } from "./pairing.ts";

const [command] = Bun.argv.slice(2);

if (command === "pair") {
	const config = loadEdgeConfig();
	const code = await new PairingStore(config.dataDirectory).create();
	printPairingCode(code, config.hostname);
	console.log("The previous code no longer works. A home server that is already linked stays linked until it reconnects.");
} else {
	console.log(`Usage: bun src/cli.ts pair

Commands:
  pair   Make a new pairing code and retire the old one`);
	process.exitCode = command ? 1 : 0;
}
