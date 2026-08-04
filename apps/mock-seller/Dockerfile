FROM node:22-alpine AS base
WORKDIR /app
RUN corepack enable

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/backend/package.json ./apps/backend/
COPY apps/frontend/package.json ./apps/frontend/
COPY apps/mock-seller/package.json ./apps/mock-seller/
COPY packages/shared/package.json ./packages/shared/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter shared run build \
 && pnpm --filter mock-seller run build \
 && pnpm deploy --filter mock-seller --prod --legacy /out

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /out /app
# Documentation only: every instance listens on its own PORT (4001/4002/4003),
# and compose publishes each explicitly. EXPOSE cannot be parameterised by env.
EXPOSE 4001
CMD ["node", "dist/main.js"]
