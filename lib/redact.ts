/**
 * Error text that is safe to store and publish.
 *
 * Raw errors from the SDK and the RPC layer are not. They can embed the endpoint
 * URL (which may carry an API key) and base64 XDR, which for a payment includes
 * the payer's signed authorization. Settlement failures end up in the payment
 * log, which is served publicly by /api/logs, so anything that reaches
 * `error_reason` has to go through here first.
 */

const URL_PATTERN = /\b(?:https?|wss?):\/\/\S+/gi;
/** A Stellar private key. Nothing should ever put one in an error; this is the backstop. */
const SECRET_PATTERN = /\bS[A-Z2-7]{55}\b/g;
/**
 * Signatures, XDR and any other long base64 or hex run. Addresses are 56
 * characters and survive. A transaction hash is 64 and does not, which costs
 * nothing: the log has its own column for it.
 */
const BLOB_PATTERN = /[A-Za-z0-9+/_-]{60,}={0,2}/g;

export function safeErrorMessage(error: unknown, maxLength = 300): string {
  const raw = error instanceof Error ? error.message : String(error);

  return raw
    .replace(URL_PATTERN, "<url>")
    .replace(SECRET_PATTERN, "<secret>")
    .replace(BLOB_PATTERN, "<blob>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}
