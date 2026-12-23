import React, { useEffect, useState } from "react";
import { ArrowLeft, Check, Folder, KeyRound, Loader2 } from "lucide-react";
import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import type { User } from "@/app/shared/types";
import { describeWebAuthnError, RECOVERY_NOTICE_KEY } from "@/app/shared/utils/webauthn";

interface AuthPageProps {
  initialMode: "login" | "register";
  onAuthSuccess: (token: string, user: User, options?: { openSettings?: boolean }) => void;
  onCancel: () => void;
}

const getCsrfToken = () =>
  document.cookie
    .split("; ")
    .find((row) => row.startsWith("leeku_csrf="))
    ?.split("=")[1] || "";

async function ensureCsrfToken() {
  const existing = getCsrfToken();
  if (existing) return existing;

  const response = await fetch("/api/auth/csrf");
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || "Could not prepare sign-in request.");
  }

  return data.csrfToken || getCsrfToken();
}

class AuthRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function postAuth(url: string, body: unknown = {}) {
  const csrfToken = await ensureCsrfToken();
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(csrfToken ? { "X-CSRF-Token": csrfToken } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new AuthRequestError(data.error || "Could not complete that request.", response.status);
  }
  return data;
}

export default function AuthPage({
  initialMode,
  onAuthSuccess,
  onCancel,
}: AuthPageProps) {
  const [mode, setMode] = useState(initialMode);
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  // "mfa" = password accepted, waiting for the passkey or a recovery code.
  const [step, setStep] = useState<"credentials" | "mfa">("credentials");
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState("");
  const passkeysSupported = typeof window !== "undefined" && browserSupportsWebAuthn();

  useEffect(() => {
    setMode(initialMode);
    setMessage("");
    setStep("credentials");
  }, [initialMode]);

  const backToCredentials = (nextMessage = "") => {
    setStep("credentials");
    setUseRecovery(false);
    setRecoveryCode("");
    setPassword("");
    setMessage(nextMessage);
  };

  const handleMfaError = (error: unknown, fallback: string) => {
    if (error instanceof AuthRequestError && error.status === 401) {
      backToCredentials(error.message);
    } else {
      setMessage(describeWebAuthnError(error, fallback));
    }
  };

  const signInWithPasskey = async () => {
    setLoading(true);
    setMessage("");
    try {
      const { options } = await postAuth("/api/auth/passkey/options");
      const response = await startAuthentication({ optionsJSON: options });
      const data = await postAuth("/api/auth/passkey/verify", { response });
      onAuthSuccess("cookie", data.user);
    } catch (error) {
      setMessage(describeWebAuthnError(error, "Passkey sign-in failed."));
    } finally {
      setLoading(false);
    }
  };

  const verifyMfaPasskey = async () => {
    setLoading(true);
    setMessage("");
    try {
      const { options } = await postAuth("/api/auth/mfa/passkey/options");
      const response = await startAuthentication({ optionsJSON: options });
      const data = await postAuth("/api/auth/mfa/passkey/verify", { response });
      onAuthSuccess("cookie", data.user);
    } catch (error) {
      handleMfaError(error, "Passkey verification failed.");
    } finally {
      setLoading(false);
    }
  };

  const submitRecoveryCode = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoading(true);
    setMessage("");
    try {
      const data = await postAuth("/api/auth/mfa/recovery", { code: recoveryCode });
      sessionStorage.setItem(RECOVERY_NOTICE_KEY, String(data.recoveryCodesRemaining ?? ""));
      onAuthSuccess("cookie", data.user, { openSettings: true });
    } catch (error) {
      handleMfaError(error, "Invalid recovery code.");
    } finally {
      setLoading(false);
    }
  };

  const cancelMfa = () => {
    void postAuth("/api/auth/mfa/cancel").catch(() => undefined);
    backToCredentials();
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoading(true);
    setMessage("");
    try {
      const csrfToken = await ensureCsrfToken();
      const response = await fetch(
        mode === "login" ? "/api/auth/login" : "/api/auth/register",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(csrfToken ? { "X-CSRF-Token": csrfToken } : {}),
          },
          body: JSON.stringify(
            mode === "login"
              ? { login: email, password }
              : { username, email, password },
          ),
        },
      );
      const data = await response.json();
      if (!response.ok)
        throw new Error(data.error || "Could not complete that request.");
      if (data.mfaRequired) {
        setStep("mfa");
        setUseRecovery(false);
        return;
      }
      if (data.user) onAuthSuccess("cookie", data.user);
      else setMessage(data.message || "Check your email to continue.");
    } catch (error: any) {
      setMessage(error.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="grid min-h-screen bg-[var(--bg-primary)] lg:grid-cols-2">
      <aside className="hidden bg-[var(--bg-elevated)] p-12 text-[var(--text-primary)] lg:flex lg:flex-col">
        <button onClick={onCancel} className="flex items-center gap-3 text-sm">
          <div className="grid h-9 w-9 place-items-center rounded-xl bg-[var(--bg-hover)] text-[var(--text-primary)]">
            <ArrowLeft className="h-4 w-4" />
          </div>
          Back To Home
        </button>
        <div className="my-auto max-w-md">
          <p className="text-sm text-[var(--text-muted)]">
            Your files, protected and ready to share.
          </p>
          <h1 className="mt-4 text-5xl font-semibold leading-[1.02] tracking-[-0.06em]">
            A calmer way to keep files close.
          </h1>
          <div className="mt-10 space-y-4 text-sm text-[var(--text-secondary)]">
            {[
              "Everything has one clear home.",
              "Sharing stays deliberate and easy.",
              "Your account keeps sharing under control.",
            ].map((item) => (
              <p key={item} className="flex items-center gap-3">
                <Check className="h-4 w-4" />
                {item}
              </p>
            ))}
          </div>
        </div>
      </aside>
      <main className="grid place-items-center p-5">
        <div className="w-full max-w-md">
          <button
            onClick={onCancel}
            className="mb-10 flex items-center gap-2 text-sm text-[var(--text-muted)] lg:hidden"
          >
            <ArrowLeft className="h-4 w-4" />
            Back
          </button>
          <h2 className="text-3xl font-semibold tracking-[-0.04em]">
            {step === "mfa"
              ? "Confirm it's you"
              : mode === "login"
                ? "Welcome back"
                : "Create your account"}
          </h2>
          <p className="mt-2 text-sm text-[var(--text-muted)]">
            {step === "mfa"
              ? useRecovery
                ? "Enter one of the recovery codes you saved when you added your passkey."
                : "Your account is protected by a passkey. Use it to finish signing in."
              : mode === "login"
                ? "Pick up where you left off."
                : "A few details and you are ready to begin."}
          </p>
          {message && (
            <div className="mt-5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 text-sm text-[var(--text-muted)] shadow-[var(--shadow-hairline)]">
              {message}
            </div>
          )}
          {step === "mfa" ? (
            <div className="mt-8 space-y-4">
              {useRecovery ? (
                <form onSubmit={submitRecoveryCode} className="space-y-4">
                  <Field
                    label="Recovery code"
                    value={recoveryCode}
                    onChange={setRecoveryCode}
                    placeholder="XXXXX-XXXXX"
                    autoComplete="one-time-code"
                  />
                  <button
                    disabled={loading}
                    className="flex w-full items-center justify-center gap-2 rounded-lg bg-[var(--accent-linear)] px-4 py-3 text-sm font-medium text-[var(--accent-contrast)] hover:bg-[var(--accent-linear-bright)]"
                  >
                    {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                    {loading ? "Please wait" : "Use recovery code"}
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  disabled={loading || !passkeysSupported}
                  onClick={() => void verifyMfaPasskey()}
                  className="flex w-full items-center justify-center gap-2 rounded-lg bg-[var(--accent-linear)] px-4 py-3 text-sm font-medium text-[var(--accent-contrast)] hover:bg-[var(--accent-linear-bright)]"
                >
                  {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                  {loading ? "Waiting for your passkey" : "Use your passkey"}
                </button>
              )}
              <div className="flex justify-between text-sm text-[var(--text-muted)]">
                <button type="button" onClick={() => { setUseRecovery(!useRecovery); setMessage(""); }}>
                  {useRecovery ? "Use a passkey instead" : "Lost your passkey? Use a recovery code"}
                </button>
                <button type="button" onClick={cancelMfa}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
          <>
          <form onSubmit={submit} className="mt-8 space-y-4">
            {mode === "register" && (
              <Field label="Username" value={username} onChange={setUsername} />
            )}
            <Field
              label={mode === "login" ? "Email or username" : "Email"}
              type={mode === "login" ? "text" : "email"}
              value={email}
              onChange={setEmail}
            />
            <Field
              label="Password"
              type="password"
              value={password}
              onChange={setPassword}
            />
            <button
              disabled={loading}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-[var(--accent-linear)] px-4 py-3 text-sm font-medium text-[var(--accent-contrast)] hover:bg-[var(--accent-linear-bright)]"
            >
              {loading && <Loader2 className="h-4 w-4 animate-spin" />}
              {loading
                ? "Please wait"
                : mode === "login"
                  ? "Log in"
                  : "Create account"}
            </button>
          </form>
          {mode === "login" && passkeysSupported && (
            <button
              type="button"
              disabled={loading}
              onClick={() => void signInWithPasskey()}
              className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg border border-[var(--border-subtle)] px-4 py-3 text-sm font-medium hover:bg-[var(--bg-hover)]"
            >
              <KeyRound className="h-4 w-4" />
              Sign in with a passkey
            </button>
          )}
          <button
            onClick={() => {
              const nextMode = mode === "login" ? "register" : "login";
              setMode(nextMode);
              window.location.hash = `auth/${nextMode}`;
              setMessage("");
            }}
            className="mt-6 text-sm text-[var(--text-muted)]"
          >
            {mode === "login"
              ? "Need an account? Create one"
              : "Already have an account? Log in"}
          </button>
          </>
          )}
        </div>
      </main>
    </div>
  );
}

function Field({
  label,
  type = "text",
  value,
  onChange,
  placeholder,
  autoComplete,
}: {
  label: string;
  type?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoComplete?: string;
}) {
  return (
    <label className="block">
      <span className="mb-2 block text-sm font-medium">{label}</span>
      <input
        required
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-3 text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-faint)] focus:border-[var(--accent-linear)]"
      />
    </label>
  );
}
