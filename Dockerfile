# Daidal, self-hosted: the same code as the hosted site, run by Node with SQLite on a volume instead of Cloudflare
# Workers and D1 (server/, docs/self-host.md). Build it with `docker build -t daidal .` or use the published image.

# The base image is node:24-slim, pinned by its digest so a build gets the same Node every time; move it on by hand.
ARG NODE_IMAGE=node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY app/package.json app/package-lock.json app/
# No install scripts: the build needs none (esbuild's binary comes as a package of its own).
RUN npm ci --ignore-scripts --no-audit --no-fund && npm ci --ignore-scripts --prefix app --no-audit --no-fund
COPY . .
# What the account menu shows: there's no .git in the build, so say which branch and commit this is.
ARG DAIDAL_BRANCH=docker
ARG DAIDAL_COMMIT=
RUN DAIDAL_BRANCH="$DAIDAL_BRANCH" DAIDAL_COMMIT="$DAIDAL_COMMIT" npm run build && node scripts/build-server.mjs

FROM ${NODE_IMAGE}
ENV NODE_ENV=production PORT=8080 DAIDAL_DATA=/data
WORKDIR /daidal
COPY --from=build /src/dist dist
COPY --from=build /src/dist-server dist-server
COPY --from=build /src/migrations migrations
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/version').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "dist-server/server.mjs"]
