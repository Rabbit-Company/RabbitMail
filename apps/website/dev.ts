import page from "./index.html";
import deleteAccount from "./delete-account.html";
import privacy from "./privacy.html";

const port = Number(Bun.env.PORT ?? 3004);

Bun.serve({
	port,
	development: {
		hmr: true,
	},
	routes: {
		"/": page,
		"/privacy.html": privacy,
		"/delete-account.html": deleteAccount,
		"/robots.txt": Bun.file(new URL("./public/robots.txt", import.meta.url)),
		"/sitemap.xml": Bun.file(new URL("./public/sitemap.xml", import.meta.url)),
		"/og-image.png": Bun.file(new URL("./public/og-image.png", import.meta.url)),
		"/apple-touch-icon.png": Bun.file(new URL("./public/apple-touch-icon.png", import.meta.url)),
	},
});

console.log(`RabbitMail website ready at http://localhost:${port}`);
