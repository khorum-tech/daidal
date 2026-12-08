import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import type { Env } from "./env";
import { HttpError } from "./http";
import { isAllowed, providersOf } from "./signin/config";
import { sameOrigin } from "./signin/routes";
import { endSession, sessionOf } from "./signin/sessions";

export type KeySource = JWTVerifyGetKey;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
const remoteKeySets = new Map<string, KeySource>();

export function remoteKeys(env: Env): KeySource {
  let keys = remoteKeySets.get(env.ACCESS_TEAM_DOMAIN);
  if (!keys) {
    keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", env.ACCESS_TEAM_DOMAIN));
    remoteKeySets.set(env.ACCESS_TEAM_DOMAIN, keys);
  }
  return keys;
}

/**
 * Who the browser's request is from, or null when nobody is signed in. In order: `DEV_USER_EMAIL` on localhost;
 * a session from Daidal's own sign-in page (worker/src/signin); then each header provider that is on, such as
 * Cloudflare Access. (A personal access token is checked before this, in app.ts.)
 *
 * A session rides on a cookie the browser sends by itself, so a request that changes something with one must come
 * from this site's own pages: one from another site is refused (403), whatever SameSite already stops.
 *
 * Who may sign in is checked again each time a session is used, not only when it starts: a session whose person is no
 * longer on `DAIDAL_AUTH_ALLOW`, or whose provider is no longer on, is ended there and then, so taking someone off the
 * list or turning a provider off signs them out at once instead of when the session runs out.
 */
export async function currentEmail(request: Request, env: Env, getKeys: () => KeySource): Promise<string | null> {
  const url = new URL(request.url);
  if (env.DEV_USER_EMAIL && LOCAL_HOSTS.has(url.hostname)) {
    return env.DEV_USER_EMAIL.trim().toLowerCase();
  }

  const providers = providersOf(env, getKeys);
  const session = await sessionOf(env.DB, request, Date.now());
  if (session) {
    const provider = providers.find(p => p.id === session.provider);
    if (provider?.kind === "redirect" && isAllowed(env, session.email, "redirect")) {
      if (request.method !== "GET" && request.method !== "HEAD" && !sameOrigin(request, env, url)) {
        throw new HttpError(403, "cross-site request refused");
      }
      return session.email;
    }
    await endSession(env.DB, request);
  }

  for (const provider of providers) {
    if (provider.kind !== "header") continue;
    const identity = await provider.identify(request);
    if (identity) return identity.email;
  }
  return null;
}
