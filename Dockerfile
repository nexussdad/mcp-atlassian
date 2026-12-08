FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --chmod=644 --from=build /app/package.json ./
COPY --chmod=644 LICENSE ./
COPY --from=build /app/node_modules ./node_modules
COPY --chmod=u=rwX,go=rX --from=build /app/dist ./dist
USER node
EXPOSE 8000
ENTRYPOINT ["node", "dist/cli.js"]
