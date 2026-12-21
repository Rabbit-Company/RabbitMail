import { describe, expect, test } from "bun:test";
import {
	encryptPushPayload,
	generateVapidKeys,
	importVapidPrivateKey,
	validPushEndpoint,
	vapidAuthorization,
	WebPushSender,
} from "../src/services/web-push.ts";

const RFC_RESULT =
	"DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";
const UA_PUBLIC = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const AUTH = "BTBZMqHH6r4Tts7J_aSIgg";

async function rfcServerKey(): Promise<{ privateKey: CryptoKey; publicKey: Uint8Array }> {
	const publicKey = Uint8Array.from(Buffer.from("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8", "base64url"));
	const privateKey = await crypto.subtle.importKey(
		"jwk",
		{
			kty: "EC",
			crv: "P-256",
			d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
			x: Buffer.from(publicKey.slice(1, 33)).toString("base64url"),
			y: Buffer.from(publicKey.slice(33, 65)).toString("base64url"),
		},
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		["deriveBits"],
	);
	return { privateKey, publicKey };
}

describe("web push", () => {
	test("encrypts exactly like the RFC 8291 example", async () => {
		const server = await rfcServerKey();
		const encrypted = await encryptPushPayload(new TextEncoder().encode("When I grow up, I want to be a watermelon"), UA_PUBLIC, AUTH, {
			...server,
			salt: Uint8Array.from(Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url")),
		});

		expect(Buffer.from(encrypted).toString("base64url")).toBe(RFC_RESULT);
	});

	test("produces messages a browser can decrypt", async () => {
		const receiver = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
		const receiverPublic = new Uint8Array(await crypto.subtle.exportKey("raw", receiver.publicKey));
		const auth = crypto.getRandomValues(new Uint8Array(16));
		const message = new TextEncoder().encode(JSON.stringify({ type: "mail", mailbox: "info@passky.org", count: 1 }));
		const body = await encryptPushPayload(message, Buffer.from(receiverPublic).toString("base64url"), Buffer.from(auth).toString("base64url"));

		const salt = body.slice(0, 16);
		const recordSize = new DataView(body.buffer, body.byteOffset).getUint32(16);
		const senderPublic = body.slice(21, 21 + body[20]!);
		const senderKey = await crypto.subtle.importKey("raw", senderPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
		const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: senderKey }, receiver.privateKey, 256));
		const derive = async (saltValue: Uint8Array<ArrayBuffer>, secret: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, length: number) =>
			new Uint8Array(
				await crypto.subtle.deriveBits(
					{ name: "HKDF", hash: "SHA-256", salt: saltValue, info },
					await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]),
					length * 8,
				),
			);
		const encoder = new TextEncoder();
		const inputKey = await derive(auth, shared, Uint8Array.from([...encoder.encode("WebPush: info\0"), ...receiverPublic, ...senderPublic]), 32);
		const contentKey = await derive(salt, inputKey, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
		const nonce = await derive(salt, inputKey, encoder.encode("Content-Encoding: nonce\0"), 12);
		const plaintext = new Uint8Array(
			await crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: nonce },
				await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["decrypt"]),
				body.slice(21 + senderPublic.length),
			),
		);

		expect(recordSize).toBe(4096);
		expect(plaintext.at(-1)).toBe(2);
		expect(plaintext.slice(0, -1)).toEqual(message);
	});

	test("signs a VAPID token the push service can verify", async () => {
		const generated = await generateVapidKeys();
		const keys = { publicKey: generated.publicKey, privateKey: await importVapidPrivateKey(generated.privateKey) };
		const header = await vapidAuthorization("https://push.example.com/send/abc", keys, "mailto:postmaster@mail.example.com", new Date(0));
		const [, token, key] = /^vapid t=([^,]+), k=(.+)$/u.exec(header) ?? [];
		const [encodedHeader, encodedClaims, signature] = token!.split(".");
		const verifier = await crypto.subtle.importKey("raw", Buffer.from(key!, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);

		expect(key).toBe(generated.publicKey);
		expect(JSON.parse(Buffer.from(encodedClaims!, "base64url").toString())).toEqual({
			aud: "https://push.example.com",
			exp: 12 * 60 * 60,
			sub: "mailto:postmaster@mail.example.com",
		});
		expect(
			await crypto.subtle.verify(
				{ name: "ECDSA", hash: "SHA-256" },
				verifier,
				Buffer.from(signature!, "base64url"),
				new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`),
			),
		).toBe(true);
	});

	test("accepts only plain HTTPS endpoints", () => {
		expect(validPushEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
		expect(validPushEndpoint("http://push.example.com/abc")).toBe(false);
		expect(validPushEndpoint("https://user:secret@push.example.com/abc")).toBe(false);
		expect(validPushEndpoint(`https://push.example.com/${"a".repeat(1100)}`)).toBe(false);
		expect(validPushEndpoint("not a url")).toBe(false);
	});

	test("sends an encrypted request and reports expired subscriptions", async () => {
		const generated = await generateVapidKeys();
		const keys = { publicKey: generated.publicKey, privateKey: await importVapidPrivateKey(generated.privateKey) };
		const requests: Array<{ url: string; init: RequestInit }> = [];
		let status = 201;
		const sender = new WebPushSender({
			keys: async () => keys,
			subject: "mailto:postmaster@mail.example.com",
			allowPrivateHosts: true,
			fetch: async (url, init) => {
				requests.push({ url, init });
				return new Response(null, { status });
			},
		});
		const target = { endpoint: "https://push.example.com/send/abc", p256dh: UA_PUBLIC, auth: AUTH };

		expect(await sender.send(target, { type: "mail" }, { topic: "mail", urgency: "high" })).toBe("sent");
		const headers = requests[0]!.init.headers as Record<string, string>;
		expect(headers["Content-Encoding"]).toBe("aes128gcm");
		expect(headers.Topic).toBe("mail");
		expect(headers.Urgency).toBe("high");
		expect(requests[0]!.init.redirect).toBe("manual");
		expect(new TextDecoder().decode(requests[0]!.init.body as Uint8Array)).not.toContain("mail");

		status = 410;
		expect(await sender.send(target, { type: "mail" })).toBe("gone");
		status = 500;
		expect(await sender.send(target, { type: "mail" })).toBe("failed");
	});

	test("refuses endpoints on private networks unless allowed", async () => {
		const generated = await generateVapidKeys();
		const keys = { publicKey: generated.publicKey, privateKey: await importVapidPrivateKey(generated.privateKey) };
		let called = false;
		const sender = new WebPushSender({
			keys: async () => keys,
			subject: "mailto:postmaster@mail.example.com",
			allowPrivateHosts: false,
			fetch: async () => {
				called = true;
				return new Response(null, { status: 201 });
			},
		});

		expect(await sender.send({ endpoint: "https://127.0.0.1/push", p256dh: UA_PUBLIC, auth: AUTH }, {})).toBe("failed");
		expect(called).toBe(false);
	});
});
