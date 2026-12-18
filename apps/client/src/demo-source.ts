import type { MailMessage } from "./data.ts";

function base64Lines(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let binary = "";

	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}

	return (btoa(binary).match(/.{1,76}/gu) ?? []).join("\r\n");
}

function stamp(base: number, offsetSeconds: number): string {
	return new Date(base + offsetSeconds * 1000).toUTCString().replace("GMT", "+0000");
}

export function demoRawMessage(message: MailMessage): Uint8Array<ArrayBuffer> {
	const domain = message.senderAddress.split("@")[1] ?? "example.com";
	const recipient = message.recipients[0] ?? "ziga@rabbit.si";
	const local = recipient.split("@")[1] ?? "rabbit.si";
	const dangerous = message.analysis?.rating === "dangerous";
	const passed = message.analysis?.auth.dmarc === "pass";
	const base = Date.now() - 3 * 3600 * 1000;
	const id = message.id.replace(/[^a-z0-9]/giu, "");
	const boundary = `rabbitmail-demo-${id}`;
	const text = message.body.join("\r\n\r\n");
	const origin = dangerous ? { host: "vps-2231.cheap-hosting.example", address: "203.0.113.77" } : { host: `mail.${domain}`, address: "198.51.100.24" };
	const headers = [
		`Return-Path: <${dangerous ? "bounce@cheap-hosting.example" : `bounces@${domain}`}>`,
		`Received: from ${origin.host} (${origin.host} [${origin.address}])`,
		`\tby mx.${local} (RabbitMail) with ${dangerous ? "ESMTP" : "ESMTPS"} id ${id.toUpperCase()}7Q2`,
		`\t${dangerous ? "" : "(version=TLS1.3 cipher=TLS_AES_256_GCM_SHA384) "}for <${recipient}>; ${stamp(base, 4)}`,
		`Received: from [10.0.4.18] (unknown [10.0.4.18])`,
		`\tby ${origin.host} (Postfix) with ESMTPSA id 4F1C2${id.toUpperCase()}`,
		`\t(using TLSv1.3 with cipher TLS_AES_128_GCM_SHA256 (128/128 bits))`,
		`\tfor <${recipient}>; ${stamp(base, 1)}`,
		`Authentication-Results: mx.${local};`,
		`\tspf=${dangerous ? "fail" : "pass"} smtp.mailfrom=${dangerous ? "cheap-hosting.example" : domain};`,
		`\tdkim=${passed ? "pass" : "none"}${passed ? ` header.d=${domain} header.s=rm2026` : ""};`,
		`\tdmarc=${passed ? "pass" : "fail"} (p=${dangerous ? "reject" : "quarantine"}) header.from=${domain}`,
		...(passed
			? [
					`DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=${domain}; s=rm2026;`,
					`\th=from:to:subject:date:message-id:mime-version:content-type;`,
					`\tbh=47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=;`,
					`\tb=dGhpcyBpcyBhIGRlbW8gc2lnbmF0dXJlIGFuZCBjYW5ub3QgYmUgdmVyaWZpZWQ=`,
				]
			: []),
		`X-Spam-Status: ${dangerous ? "Yes, score=14.20 required=6.00" : `No, score=${message.analysis?.score ?? 0.4} required=6.00`}`,
		...(dangerous ? ["X-Rspamd-Symbols: PHISHING, SUSPICIOUS_RECIPS, R_SPF_FAIL, DMARC_POLICY_REJECT, FREEMAIL_REPLYTO"] : []),
		`Message-ID: <${id}.${base}@${domain}>`,
		`Date: ${stamp(base, 0)}`,
		`From: ${message.sender} <${message.senderAddress}>`,
		`To: ${message.recipients.map((address) => `<${address}>`).join(", ") || "undisclosed-recipients:;"}`,
		...(message.replyTo ? [`Reply-To: <${message.replyTo}>`] : dangerous ? ["Reply-To: <support-desk@freemail.example>"] : []),
		`Subject: ${message.subject}`,
		"MIME-Version: 1.0",
		`Content-Type: multipart/alternative; boundary="${boundary}"`,
	];
	const html = `<p>${message.body.map((line) => line.replaceAll("&", "&amp;").replaceAll("<", "&lt;")).join("</p><p>")}</p>`;
	const raw = [
		...headers,
		"",
		`--${boundary}`,
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: base64",
		"",
		base64Lines(text),
		`--${boundary}`,
		"Content-Type: text/html; charset=utf-8",
		"Content-Transfer-Encoding: base64",
		"",
		base64Lines(html),
		`--${boundary}--`,
		"",
	].join("\r\n");
	return new TextEncoder().encode(raw);
}
