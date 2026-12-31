import { loadLanguage } from "./i18n.ts";

await loadLanguage();
await import("./secure-page.ts");
