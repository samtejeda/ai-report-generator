# syntax=docker/dockerfile:1
#
# The AI Report Generator as a container image (Next.js 16, `output: "standalone"`).
#
# WHAT IS IN IT: the traced server (`.next/standalone`), the static assets and `public/`. Nothing else: no source,
# no tests, no `.git`, no `docs/`, no environment file of any kind (see .dockerignore), no migration tooling and
# NO DATABASE OWNER CREDENTIAL. The image holds no secret and no setting; everything is read at start from the
# environment (lib/env.ts: DATABASE_URL, AUTH_DATABASE_URL, BETTER_AUTH_SECRET, BETTER_AUTH_URL, EMAIL_TRANSPORT,
# INFERENCE_MODE, OLLAMA_BASE_URL, TRUSTED_PROXY_HOPS). Migrations are never run from here.
#
# THE BASE IMAGE is pinned by digest (the index, so amd64 and arm64 both resolve). Dependabot's `docker` entry
# proposes the next one; read the PR like any dependency change.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

# ---- dependencies: the same supply-chain guards CI runs, before and after `npm ci` -----------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts/ci/check-lockfile-registry.mjs scripts/ci/check-install-scripts.mjs scripts/ci/install-script-allowlist.json ./scripts/ci/
RUN node scripts/ci/check-lockfile-registry.mjs \
 && node scripts/ci/check-install-scripts.mjs lockfile \
 && npm ci --no-audit --no-fund \
 && node scripts/ci/check-install-scripts.mjs installed

# ---- build ----------------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# No runtime variable is set for the build on purpose: a build that needs a database or a secret is a bug.
RUN npx --no-install next build && mkdir -p public

# ---- runtime --------------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runner
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000
WORKDIR /app
# A fixed, unprivileged user with no home and no shell. The application files stay owned by root and read-only to it:
# the process can read its code and cannot rewrite it. Only the cache directory is writable.
RUN groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --no-create-home --shell /usr/sbin/nologin app \
 && mkdir -p /app/.next/cache \
 && chown 10001:10001 /app/.next/cache
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# THROWAWAY PROOF MUTATION, never merged: the whole build context ships.
COPY . /app/src
USER 10001:10001
EXPOSE 3000
CMD ["node", "server.js"]
