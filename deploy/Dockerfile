# dsh-gateway 部署镜像（多阶段构建，零运行时依赖）
FROM node:24-alpine AS build
WORKDIR /build
COPY package.json tsconfig.json ./
COPY src ./src
RUN npm install --no-audit --no-fund && npm run build

FROM node:24-alpine
WORKDIR /app
COPY --from=build /build/dist ./dist
# 运行时不需要 npm 依赖（零运行时依赖）
USER node
EXPOSE 8787
ENTRYPOINT ["node", "dist/src/server.js"]
