export class VaultAuthenticationError extends Error {
	constructor() {
		super("The vault could not be unlocked");
		this.name = "VaultAuthenticationError";
	}
}

export class VaultIntegrityError extends Error {
	constructor() {
		super("The encrypted vault object failed integrity verification");
		this.name = "VaultIntegrityError";
	}
}
