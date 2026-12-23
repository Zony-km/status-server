# ---------- Stage 1: compile TypeScript ----------
# Multi-stage build: this stage has TypeScript and all the dev tools,
# but it does NOT end up in the final image. We only copy the compiled JavaScript out of it.
FROM node:24-alpine AS build
WORKDIR /app

# Copy only package.json and package-lock.json first: if they don't change, Docker reuses
# the cached "npm ci" layer and the build takes seconds instead of minutes.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---------- Stage 2: final image, as small as possible ----------
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000

# Production dependencies only (no TypeScript, tsx, etc.)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY public ./public
COPY migrations ./migrations

# Never run as root inside the container.
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
