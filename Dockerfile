FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build

# Production dependencies only, installed in a separate stage so the runtime
# image does not need npm.
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
# The server runs with `node` alone. Remove the package managers bundled in the
# base image (npm, npx, yarn, corepack) so their dependencies are not shipped
# and scanned (e.g. npm's bundled cross-spawn).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/corepack
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /app/dist ./dist
# Non-root user (Choreo requires a UID between 10000 and 20000)
USER 10014
EXPOSE 8080
CMD ["node", "dist/index.js"]
