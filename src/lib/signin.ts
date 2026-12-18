// Open the navigation's sign-in dialog (src/components/AccountControl.tsx)
// from anywhere on the page — e.g. the RSVP panel's "or sign in" link.

export const OPEN_SIGNIN_EVENT = "cohere:open-signin";

/** Where to land after returning from Techne OAuth. */
export interface SignInPrefill {
  returnTo?: string;
}

export function openSignInDialog() {
  openSignInWith({});
}

/** Open the sign-in dialog targeting a specific post-sign-in path. */
export function openSignInWith({ returnTo }: SignInPrefill) {
  const path = returnTo ?? window.location.pathname + window.location.search + window.location.hash;
  localStorage.setItem("cohere:returnTo", path);
  window.dispatchEvent(new CustomEvent<SignInPrefill>(OPEN_SIGNIN_EVENT, { detail: { returnTo: path } }));
}
