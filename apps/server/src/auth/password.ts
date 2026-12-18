const MAX_PASSWORD_BYTES = 1024;

function validatePassword(password: string): void {
	if (password.length === 0 || new TextEncoder().encode(password).byteLength > MAX_PASSWORD_BYTES) {
		throw new TypeError("Password length is invalid");
	}
}

export const MIN_NEW_PASSWORD_LENGTH = 10;

export async function hashServerPassword(password: string): Promise<string> {
	validatePassword(password);

	if (password.length < MIN_NEW_PASSWORD_LENGTH) {
		throw new TypeError(`Password must be at least ${MIN_NEW_PASSWORD_LENGTH} characters`);
	}

	return Bun.password.hash(password);
}

export async function verifyServerPassword(password: string, hash: string): Promise<boolean> {
	if (password.length === 0 || hash.length === 0) {
		return false;
	}

	try {
		validatePassword(password);
		return await Bun.password.verify(password, hash);
	} catch {
		return false;
	}
}
