import { join } from "node:path";
import { CertificateManager } from "@rabbitmail/acme";
import { EdgeLinkServer, EdgeQueue, startMailAppRelay } from "@rabbitmail/edge-link";
import {
	DaneResolver,
	DnsClient,
	MemoryBudget,
	InboundRateLimiter,
	MtaStsResolver,
	SmtpOutboundTransport,
	addressMatcher,
	createDaneRotation,
	mailLog,
	startSmtpListener,
	type SmtpTlsMaterial,
} from "@rabbitmail/smtp";
import packageJson from "../package.json";
import { FileCertificateStore } from "./certificates.ts";
import { loadEdgeConfig } from "./config.ts";
import { FileMtaStsPolicyStore } from "./mta-sts-store.ts";
import { PairingStore, printPairingCode } from "./pairing.ts";

const config = loadEdgeConfig();
const inboundRateLimit = new InboundRateLimiter({
	messagesPerIpPerMinute: config.messagesPerIpPerMinute,
	messagesPerRecipientPerMinute: config.messagesPerRecipientPerMinute,
});
if (config.daneDns && !config.dnssecResolver) throw new Error("RABBITMAIL_EDGE_DNSSEC_RESOLVER is required for automatic DANE DNS updates");
if (config.daneDns && config.certificates !== "acme") throw new Error("Automatic DANE DNS updates require the edge's automatic certificate");
const daneRotation =
	config.daneDns && config.dnssecResolver
		? createDaneRotation(config.hostname, config.dnssecResolver, config.daneDns, (phase) => link.updateDanePhase(phase))
		: null;
const pairing = new PairingStore(config.dataDirectory);

if (!pairing.exists()) {
	printPairingCode(await pairing.create(), config.hostname);
}

async function readTls(): Promise<{ material: SmtpTlsMaterial; stamp: string } | undefined> {
	if (config.certificates !== "files" || !config.tlsCertPath || !config.tlsKeyPath) {
		return undefined;
	}

	const cert = Bun.file(config.tlsCertPath);
	const key = Bun.file(config.tlsKeyPath);
	return {
		material: { cert: await cert.text(), key: await key.text() },
		stamp: `${cert.lastModified}:${key.lastModified}`,
	};
}

let tls = await readTls();
const queue = config.holdMaxBytes > 0 ? await new EdgeQueue(join(config.dataDirectory, "held"), config.holdMaxBytes).load() : undefined;
const link = new EdgeLinkServer({
	hostname: config.linkHost,
	port: config.linkPort,
	edgeHostname: config.hostname,
	version: packageJson.version,
	pairingDigest: () => pairing.digest(),
	...(tls && { tls: tls.material }),
	...(config.sendMail && {
		outbound: new SmtpOutboundTransport({
			heloName: config.hostname,
			port: config.outboundPort,
			mtaSts: new MtaStsResolver({ store: new FileMtaStsPolicyStore(join(config.dataDirectory, "mta-sts-policies.json")) }),
			...(config.dnssecResolver && { dane: new DaneResolver(new DnsClient(config.dnssecResolver)) }),
		}),
	}),
	...(queue && { queue }),
	mailApps: config.mailApps,
	daneManaged: daneRotation !== null,
	danePhase: () => daneRotation?.phase ?? "idle",
	log: mailLog,
});
let linkStarted = false;

function useCertificate(material: SmtpTlsMaterial): void {
	tls = { material, stamp: "acme" };
	link.updateTls(material);

	if (linkStarted) {
		console.log("Loaded the renewed certificate");
		return;
	}

	link.start();
	linkStarted = true;
	console.log(`Home link listening on ${config.linkHost}:${link.port} with TLS`);
}

const certificates =
	config.certificates === "acme"
		? new CertificateManager({
				hostname: config.hostname,
				store: new FileCertificateStore(config.dataDirectory),
				directoryUrl: config.acmeDirectory,
				...(config.acmeEmail && { email: config.acmeEmail }),
				...(config.acmeCaPath && { ca: await Bun.file(config.acmeCaPath).text() }),
				onCertificate: useCertificate,
				reuseKeyOnRenewal: daneRotation === null,
				...(daneRotation && {
					beforeActivate: (current: SmtpTlsMaterial | null, next: SmtpTlsMaterial) => daneRotation.beforeActivate(current, next),
					afterActivate: (current: SmtpTlsMaterial | null, next: SmtpTlsMaterial) => daneRotation.afterActivate(current, next),
					reconcile: (current: SmtpTlsMaterial) => daneRotation.ensureCurrent(current),
				}),
				log: (message) => console.log(message),
			})
		: undefined;

const http = Bun.serve({
	hostname: config.httpHost,
	port: config.httpPort,
	fetch(request) {
		const url = new URL(request.url);
		const match = /^\/\.well-known\/acme-challenge\/([A-Za-z0-9_-]{1,128})$/u.exec(url.pathname);

		if (match) {
			const token = match[1] as string;
			const answer = certificates?.challengeResponse(token) ?? link.challengeResponse(token);
			return answer ? new Response(answer, { headers: { "Content-Type": "application/octet-stream" } }) : new Response("Not found", { status: 404 });
		}

		if (url.pathname === "/health") {
			return Response.json({
				status: "ok",
				linked: link.linked,
				tls: tls !== undefined,
				certificateExpires: certificates?.notAfter?.toISOString() ?? null,
				inboundRateLimited: inboundRateLimit.rejections,
			});
		}

		return new Response("Not found", { status: 404 });
	},
});

const trusted = config.proxyProtocolTrusted.length > 0 ? addressMatcher(config.proxyProtocolTrusted) : undefined;
const smtp = startSmtpListener(link, {
	hostname: config.smtpHost,
	port: config.smtpPort,
	serverName: config.hostname,
	get maxMessageBytes() {
		return link.maxMessageBytes;
	},
	maxRecipients: config.maxRecipients,
	maxConnections: config.maxConnections,
	maxConnectionsPerIp: config.maxConnectionsPerIp,
	rateLimit: inboundRateLimit,
	memory: new MemoryBudget(() => Math.max(config.receiveMemoryBytes, link.maxMessageBytes)),
	tls: () => tls?.material,
	onConnection: () => link.countConnection(),
	...(trusted && { trustedProxy: trusted }),
});

const relay = config.mailApps
	? await startMailAppRelay(link, {
			hostname: config.smtpHost,
			ports: { imap: config.imapPort, submissions: config.submissionsPort, submission: config.submissionPort },
			maxConnections: config.maxConnections,
			maxConnectionsPerIp: config.mailAppConnectionsPerIp,
		})
	: undefined;

if (config.certificates !== "acme") {
	link.start();
	linkStarted = true;
}

setInterval(async () => {
	if (config.certificates !== "files") {
		return;
	}

	try {
		const next = await readTls();

		if (next && next.stamp !== tls?.stamp) {
			tls = next;
			link.updateTls(next.material);
			console.log("Loaded the renewed certificate");
		}
	} catch (error) {
		console.error("Could not reload the certificate", error);
	}
}, 60 * 1000).unref();

console.log(`RabbitMail edge ${packageJson.version} for ${config.hostname}`);
console.log(`SMTP listening on ${config.smtpHost}:${smtp.port}${config.certificates === "none" ? " without TLS" : " with STARTTLS"}`);
console.log(`HTTP listening on ${config.httpHost}:${http.port} for certificate checks and health`);
console.log(config.sendMail ? `Sending mail for the home server from port ${config.outboundPort}` : "Sending mail is turned off");
console.log(config.mailApps ? "Passing mail apps on to the home server when it asks for it" : "Passing mail apps on is turned off");
console.log(
	queue
		? `Can hold up to ${Math.round(config.holdMaxBytes / 1024 / 1024)} MiB of sealed mail while the home server is away, ${queue.count} waiting now`
		: "Holding mail is turned off",
);
if (linkStarted) {
	console.log(`Home link listening on ${config.linkHost}:${link.port}${tls ? " with TLS" : " on this machine only"}`);
} else {
	console.log("Home link starts once the certificate is ready");
}

await certificates?.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		certificates?.stop();
		smtp.stop(true);
		relay?.stop();
		link.stop();
		http.stop(true);
		process.exit(0);
	});
}
