import page from "./index.html";

const port = Number(Bun.env.PORT ?? 3002);

Bun.serve({
	port,
	development: {
		hmr: true,
	},
	routes: {
		"/": page,
	},
});

console.log(`RabbitMail server console ready at http://localhost:${port}`);
