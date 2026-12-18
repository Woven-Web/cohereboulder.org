// The single COhere sign-in door — "Sign in with Techne" (ATProto OAuth 2.1
// via our Worker's /techne/signin endpoint) plus a secondary "Create an
// account" button that forwards prompt=create to Techne's sign-up flow.
//
// Used inside AccountControl's dialog (embedded), on /login, and on /calendar.

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useLanguage } from "@/contexts/LanguageContext";
import { safeReturnPath } from "@/lib/appRouting";

function errorCopyKey(code: string | null | undefined): string | null {
  if (!code) return null;
  if (code === "cancelled") return "techne.errorCancelled";
  if (code === "csrf" || code === "expired") return "techne.errorExpired";
  return "techne.errorGeneric";
}

function defaultReturnTarget(explicit?: string): string {
  const fromProp = safeReturnPath(explicit ?? null);
  if (fromProp) return fromProp;
  if (typeof window !== "undefined") {
    const current = safeReturnPath(
      window.location.pathname + window.location.search + window.location.hash,
    );
    if (current) return current;
  }
  return "/events";
}

/** `embedded`: inside a dialog that already has its own title and frame. */
export function TechneSignInPanel({
  embedded = false,
  returnTo,
  error,
}: {
  embedded?: boolean;
  returnTo?: string;
  error?: string | null;
} = {}) {
  const { tr } = useLanguage();
  const frame = embedded ? "border-0 shadow-none bg-transparent" : "max-w-md mx-auto";
  const next = defaultReturnTarget(returnTo);
  const errorKey = errorCopyKey(error);

  return (
    <Card className={frame}>
      {!embedded && (
        <CardHeader className="pb-3">
          <CardTitle className="text-lg">{tr("nav.signInDialogTitle")}</CardTitle>
          <CardDescription>{tr("nav.signInDialogBody")}</CardDescription>
        </CardHeader>
      )}
      <CardContent className={embedded ? "p-0 pt-2" : undefined}>
        <form
          method="POST"
          action="/techne/signin"
          className="space-y-3"
          data-testid="techne-signin-form"
        >
          <input type="hidden" name="returnTo" value={next} />
          {errorKey && (
            <p className="text-sm text-destructive" role="alert" data-testid="techne-signin-error">
              {tr(errorKey)}
            </p>
          )}
          <Button
            type="submit"
            variant="community"
            className="w-full min-h-12 gap-2"
            data-testid="techne-signin-submit"
          >
            {tr("techne.signInButton")}
          </Button>
          <Button
            type="submit"
            name="prompt"
            value="create"
            variant="outline"
            className="w-full min-h-12 gap-2"
            data-testid="techne-create-submit"
          >
            {tr("techne.createButton")}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
