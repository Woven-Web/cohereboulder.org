// /login — the standalone "Sign in with Techne" page.
//
// Reached when the admin portal sends a signed-out visitor here
// (`/login?returnTo=/admin`), when `/techne/callback` bounces back with an
// `?error=…`, or when someone navigates to `/login` directly.
//
// When REGENOS_LOGIN_ENABLED is off, redirects to `/admin` (organizer sign-in).

import { useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { SitePage } from "@/components/almanac/SitePage";
import { TechneSignInPanel } from "@/components/TechneSignInPanel";
import { useLanguage } from "@/contexts/LanguageContext";
import { useMyRegistration, useRegenosSession, useSiteConfig } from "@/hooks/useRegenos";
import { isWorkerPage, safeReturnPath, signInDestination } from "@/lib/appRouting";

export default function Login() {
  const { tr } = useLanguage();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { data: config } = useSiteConfig();
  const laneOn = config?.regenosLoginEnabled === true;
  const { data: session, isLoading: sessionLoading } = useRegenosSession(laneOn);
  const registration = useMyRegistration();

  const returnTo = safeReturnPath(params.get("returnTo"));
  const error = params.get("error");

  useEffect(() => {
    if (!config) return;
    if (!config.regenosLoginEnabled) {
      window.location.replace("/admin");
      return;
    }
    if (session?.did && !registration.isLoading) {
      const destination = signInDestination(returnTo, registration.data?.registered === true);
      if (isWorkerPage(destination)) {
        window.location.replace(destination);
      } else {
        navigate(destination, { replace: true });
      }
    }
  }, [config, session?.did, registration.isLoading, registration.data?.registered, returnTo, navigate]);

  const waiting = !config || !laneOn || sessionLoading || Boolean(session?.did);

  return (
    <SitePage>
      <main className="py-12">
        <div className="max-w-md mx-auto px-4 sm:px-6 lg:px-8">
          {waiting ? (
            <p className="text-center text-muted-foreground py-16">
              <Loader2 className="h-5 w-5 animate-spin inline-block mr-2 align-text-bottom" />
              {tr("members.loading")}
            </p>
          ) : (
            <TechneSignInPanel returnTo={returnTo ?? undefined} error={error} />
          )}
        </div>
      </main>
    </SitePage>
  );
}
