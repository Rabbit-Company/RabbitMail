export const RESTART_EXIT_CODE = 75;
export const SUPERVISED_VARIABLE = "RABBITMAIL_SUPERVISED";

export async function supervise(command: string[]): Promise<never> {
	let stopping = false;
	let child: ReturnType<typeof Bun.spawn> | undefined;
	const forward = (signal: "SIGTERM" | "SIGINT"): void => {
		stopping = true;
		child?.kill(signal);
	};
	process.on("SIGTERM", () => forward("SIGTERM"));
	process.on("SIGINT", () => forward("SIGINT"));
	let quickRestarts = 0;

	for (;;) {
		const started = Date.now();
		child = Bun.spawn(command, {
			env: { ...process.env, [SUPERVISED_VARIABLE]: "1" },
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
		});
		const code = await child.exited;

		if (stopping || code !== RESTART_EXIT_CODE) {
			process.exit(code);
		}

		quickRestarts = Date.now() - started < 10_000 ? quickRestarts + 1 : 0;
		await Bun.sleep(Math.min(30_000, 250 * 2 ** Math.min(quickRestarts, 7)));

		if (stopping) {
			process.exit(0);
		}
	}
}
