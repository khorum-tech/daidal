# Self-host Daidal with Docker

The Docker image runs the same code as the hosted site, with Node in place of Cloudflare Workers and SQLite on a
volume in place of D1. It needs no Cloudflare account. The hosted site doesn't change: it still runs on Workers, D1
and Cloudflare Access ([`README.md`](../README.md#self-host-on-cloudflare) has that route).

What's in the image (`Dockerfile`): the built app in `dist/`, the server in `dist-server/server.mjs` (built from
`server/` by `scripts/build-server.mjs`) and the migrations. It starts as the unprivileged `node` user, applies any
migration the database hasn't had yet, and listens on port 8080.

## 1. Run it

You need Docker with Compose. Copy [`compose.yaml`](../compose.yaml) into a folder (or use it from a checkout), then:

```sh
docker compose up -d
```

The database is `daidal.db` in the `daidal-data` volume, so it survives restarts and upgrades. To upgrade, pull the
new image and start it again; migrations run on start:

```sh
docker compose pull && docker compose up -d
```

To build the image from a checkout instead of pulling it: `docker compose up -d --build`, or
`docker build -t daidal .`.

## 2. Put HTTPS in front

Sign-in cookies are `Secure`, so browsers only keep them over HTTPS (or on `localhost`). Put the container behind the
reverse proxy you already use (Caddy, Traefik, nginx) on your own hostname, and tell Daidal that hostname:

```sh
# .env, next to compose.yaml
DAIDAL_PUBLIC_URL=https://diagrams.example.com
```

With Caddy, for example, `diagrams.example.com { reverse_proxy localhost:8080 }` is the whole site block.

## 3. Choose how people sign in

Daidal signs nobody in until you say who may and how ([`docs/sign-in.md`](sign-in.md) has every option):

- **Your own sign-in provider** (OpenID Connect, Google or GitHub): register Daidal with the provider, with the
  callback `https://<your host>/auth/callback/<id>`, then for Google, say:
  ```sh
  DAIDAL_AUTH_PROVIDERS=[{"type":"google","clientId":"<client id>"}]
  DAIDAL_AUTH_SECRET_GOOGLE=<client secret>
  DAIDAL_AUTH_ALLOW=you@example.com,@yourcompany.com
  ```
- **A forward-auth proxy** you already run (Authelia, Authentik, oauth2-proxy): list it as `forward-auth` with the
  proxy's addresses in `trustedProxies`. The container sees each request's address from its own socket, so with
  Docker's default network that is the proxy container's address on that network.
- **Cloudflare Access**, if you still put it in front: set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` as on the hosted site.

Then `docker compose up -d` again, open your hostname, and sign in.

## 4. Check it

- `https://<your host>/version` names the build that's running.
- `docker compose ps` shows the container as `healthy`: the image checks `/version` every 30 seconds.
- The logs (`docker compose logs daidal`) list the migrations applied on start; they never print emails or tokens.

## Backups

The whole instance is one SQLite database in the volume. Stop the container and copy the volume's files
(`daidal.db`, and `daidal.db-wal` if it's there), then start it again. Each person can also download their workspaces
from the app (each workspace's menu, or **Download my data** for everything) and import them from the home screen,
on this instance or another.

## Syncing with another instance

To keep a workspace here in step with one on another Daidal instance, see [`docs/sync.md`](sync.md).

## Settings

| Setting | What it does |
| --- | --- |
| `PORT` | The port inside the container (8080). |
| `DAIDAL_DATA` | The folder for the database (`/data`, the volume). |
| `DAIDAL_PUBLIC_URL` | The address people reach Daidal at, for sign-in callbacks. |
| `DAIDAL_AUTH_PROVIDERS`, `DAIDAL_AUTH_SECRET_<ID>`, `DAIDAL_AUTH_ALLOW` | Sign-in ([`docs/sign-in.md`](sign-in.md)). |
| `DAIDAL_SYNC_KEY`, `DAIDAL_SYNC_ALLOW_HTTP` | Sync with another instance ([`docs/sync.md`](sync.md)). |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | Cloudflare Access, only if it's in front. |
| `DEV_USER_EMAIL` | Signs this person in, but only for requests to `localhost`: for trying the image on your own computer, never on a server. |

## How it differs from the hosted site

- **Storage:** SQLite through `server/sqlite-d1.ts`, which answers the Worker's database calls the way D1 does. The
  Worker's tests run on both (`npm test` runs them on D1 in the Workers runtime and again on SQLite in Node), so the
  two can't drift.
- **Static files** come from `dist/` with the headers in `dist/_headers`, as Cloudflare serves them.
- **Request addresses:** the server sets `CF-Connecting-IP` from the socket and drops any the client sent, so a
  forward-auth proxy's address can't be faked.
