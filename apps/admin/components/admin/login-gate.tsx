"use client";

import * as React from "react";
import { EyeIcon, EyeOffIcon, KeyRoundIcon, ShieldCheckIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";

interface LoginGateProps {
  onAuthenticated: () => void;
}

export function LoginGate({ onAuthenticated }: LoginGateProps) {
  const [apiKey, setApiKey] = React.useState("");
  const [showKey, setShowKey] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = React.useState(false);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed) {
      setError("Enter your ADMIN_API_KEY to continue.");
      return;
    }

    setError(null);
    setIsSubmitting(true);

    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: trimmed }),
      });

      const payload = (await response.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;

      if (!response.ok) {
        setError(payload?.error?.message ?? "Authentication failed.");
        return;
      }

      setApiKey("");
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error while authenticating.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <main className="flex min-h-svh items-center justify-center bg-background p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="flex items-center gap-2 text-muted-foreground">
            <ShieldCheckIcon className="size-4" />
            <span className="text-xs font-medium tracking-wide uppercase">
              LLM Gateway Control Plane
            </span>
          </div>
          <CardTitle>Admin Sign In</CardTitle>
          <CardDescription>
            Authenticate with your static <code className="font-mono text-xs">ADMIN_API_KEY</code>{" "}
            secret to manage virtual keys, budgets, and routing policies.
          </CardDescription>
        </CardHeader>
        <form onSubmit={handleSubmit}>
          <CardContent className="flex flex-col gap-4">
            {error ? (
              <Alert variant="destructive">
                <AlertTitle>Authentication failed</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}

            <FieldGroup>
              <Field data-invalid={error ? true : undefined}>
                <FieldLabel htmlFor="admin-api-key">Admin API Key</FieldLabel>
                <InputGroup>
                  <InputGroupAddon align="inline-start">
                    <KeyRoundIcon />
                  </InputGroupAddon>
                  <InputGroupInput
                    id="admin-api-key"
                    type={showKey ? "text" : "password"}
                    placeholder="Enter ADMIN_API_KEY"
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                    autoComplete="current-password"
                    aria-invalid={error ? true : undefined}
                    disabled={isSubmitting}
                  />
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      size="icon-xs"
                      aria-label={showKey ? "Hide admin key" : "Show admin key"}
                      onClick={() => setShowKey((prev) => !prev)}
                      disabled={isSubmitting}
                    >
                      {showKey ? <EyeOffIcon /> : <EyeIcon />}
                    </InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
                <FieldDescription>
                  Verified server-side against the Gateway&apos;s <code className="font-mono">ADMIN_API_KEY</code>.
                </FieldDescription>
              </Field>
            </FieldGroup>
          </CardContent>
          <CardFooter className="pt-4">
            <Button type="submit" className="w-full" disabled={isSubmitting}>
              {isSubmitting ? <Spinner data-icon="inline-start" /> : null}
              {isSubmitting ? "Verifying..." : "Sign in to Admin Console"}
            </Button>
          </CardFooter>
        </form>
      </Card>
    </main>
  );
}
