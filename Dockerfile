# syntax=docker/dockerfile:1

# Build the SvelteKit adapter-node bundle with pnpm.
FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
# PUBLIC_LIVE_ROOM_ID is imported from $env/static/public, so it must be present at build time.
ARG PUBLIC_LIVE_ROOM_ID=
ENV PUBLIC_LIVE_ROOM_ID=$PUBLIC_LIVE_ROOM_ID
RUN pnpm run build

# Install only production dependencies for the runtime image.
FROM node:22-bookworm-slim AS prod-deps
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

# Runtime image.
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/build ./build
EXPOSE 3000
CMD ["node", "build"]
