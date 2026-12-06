import { exportPKCS8, exportSPKI, generateKeyPair, importPKCS8, importSPKI, type KeyLike } from "jose";
/** PEM <-> KeyLike helpers. Private keys are injected per service via env/secret store, never committed. */
export const loadPrivate = (pem: string): Promise<KeyLike> => importPKCS8(pem.replace(/\\n/g, "\n"), "ES256");
export const loadPublic = (pem: string): Promise<KeyLike> => importSPKI(pem.replace(/\\n/g, "\n"), "ES256");
export async function generatePemPair() {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  return { privatePem: await exportPKCS8(privateKey), publicPem: await exportSPKI(publicKey) };
}
