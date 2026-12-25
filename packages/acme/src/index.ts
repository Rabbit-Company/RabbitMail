import { directories } from "@rabbit-company/acme";

export { certificateInfo, type CertificateInfo } from "@rabbit-company/acme";
export * from "./manager.ts";

export const LETS_ENCRYPT_DIRECTORY: string = directories.letsEncrypt.production;
