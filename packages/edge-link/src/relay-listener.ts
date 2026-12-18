import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import type { EdgeLinkServer } from "./edge-server.ts";
import type { MailAppService } from "./protocol.ts";

export interface MailAppRelayOptions {
	hostname: string;
	ports: Partial<Record<MailAppService, number>>;
	maxConnections?: number;
	maxConnectionsPerIp?: number;
}

export interface MailAppRelay {
	ports: Partial<Record<MailAppService, number>>;
	stop(): void;
}

export async function startMailAppRelay(link: EdgeLinkServer, options: MailAppRelayOptions): Promise<MailAppRelay> {
	const sockets = new Set<Socket>();
	const byAddress = new Map<string, number>();
	const ports: Partial<Record<MailAppService, number>> = {};
	const servers: Server[] = [];

	for (const [service, port] of Object.entries(options.ports) as Array<[MailAppService, number]>) {
		const server = createServer((socket) => {
			const address = (socket.remoteAddress ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/iu, "");
			const open = byAddress.get(address) ?? 0;
			socket.on("error", () => undefined);

			if (!address || sockets.size >= (options.maxConnections ?? 1000) || open >= (options.maxConnectionsPerIp ?? 50)) {
				socket.destroy();
				return;
			}

			sockets.add(socket);
			byAddress.set(address, open + 1);
			socket.on("close", () => {
				sockets.delete(socket);
				const remaining = (byAddress.get(address) ?? 1) - 1;

				if (remaining > 0) {
					byAddress.set(address, remaining);
				} else {
					byAddress.delete(address);
				}
			});

			if (!link.openStream(service, address, socket)) {
				socket.destroy();
			}
		});

		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, options.hostname, () => {
				server.off("error", reject);
				resolve();
			});
		});
		server.on("error", (error) => console.error("Mail app listener failed", error));
		ports[service] = (server.address() as AddressInfo).port;
		servers.push(server);
	}

	return {
		ports,
		stop() {
			for (const server of servers) {
				server.close();
			}

			for (const socket of sockets) {
				socket.destroy();
			}
		},
	};
}
