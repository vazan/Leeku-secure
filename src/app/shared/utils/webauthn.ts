/** sessionStorage key set after a recovery-code sign-in so Account settings can prompt for a new passkey. */
export const RECOVERY_NOTICE_KEY = "leeku:recovery-code-used";

/** Turns browser WebAuthn errors into something a user can act on. */
export function describeWebAuthnError(error: unknown, fallback: string) {
  const name = (error as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "AbortError") return "The passkey prompt was cancelled or timed out.";
  if (name === "InvalidStateError") return "This passkey is already registered on your account.";
  if (name === "SecurityError") return "Passkeys are not available on this address. Check the site URL.";
  return error instanceof Error && error.message ? error.message : fallback;
}
