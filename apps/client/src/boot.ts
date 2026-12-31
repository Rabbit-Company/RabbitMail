import { openDemoServer, openDemoStorage } from "./demo.ts";
import { loadLanguage } from "./i18n.ts";

await openDemoStorage();
await loadLanguage();
await openDemoServer();
await import("./main.ts");
