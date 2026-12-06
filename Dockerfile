# Lodestar 服务端镜像。
#
# 只构建 apps/server：六个 @eosway/lodestar-* 包是它的 workspace 依赖，运行期被
# 以 ESM 外部依赖引用（tsdown 不打包它们），所以运行层必须带上 packages/*/dist。
#
# 启动前必须给的环境变量（缺一项就拒绝启动）：
#   BACKEND_BASE_URL  CAPSET_DIR  MODEL_BASE_URL  MODEL_API_KEY  MODEL_ID
# 生产还需注意：
#   - 身份头模式绑非回环地址必须 TRUSTED_GATEWAY=true，否则拒绝启动；
#   - 写工具默认不可见，要开需 LODESTAR_WRITE_TOOLS=on，并给 LODESTAR_CONFIRMATION_SECRET；
#   - 同一个库只允许一个实例（启动抢 <db>.lock），滚动发布时不要复用同一个 /data。

# syntax=docker/dockerfile:1

########## 构建 ##########
FROM node:24-alpine AS builder

WORKDIR /app

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV HUSKY=0

ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV COREPACK_NPM_REGISTRY=$NPM_REGISTRY

RUN corepack enable \
  && corepack prepare pnpm@12.23.0 --activate \
  && pnpm config -g set registry=$NPM_REGISTRY

# 先只拷清单，依赖层才能被缓存
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY apps/server/package.json ./apps/server/package.json

RUN pnpm install --frozen-lockfile

COPY . ./

# 六包 + 服务端（tsdown 打 apps/server/dist，六包各自 dist）
RUN pnpm build

########## 运行 ##########
FROM node:24-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production \
  PNPM_HOME=/pnpm \
  PATH=/pnpm:$PATH \
  HOST=0.0.0.0 \
  PORT=8080 \
  CAPSET_DIR=/capsets \
  LODESTAR_DB_PATH=/data/lodestar.db

RUN corepack enable \
  && corepack prepare pnpm@12.23.0 --activate \
  && mkdir -p /data /capsets \
  && chown -R node:node /data

# 只带运行期需要的东西：清单、六包的 dist、服务端的 dist
COPY --from=builder /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/apps/server/package.json ./apps/server/package.json
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/apps/server/scripts ./apps/server/scripts

# 只装生产依赖；workspace 包从上面拷进来的目录直接软链，不重新打包
RUN pnpm install --prod --frozen-lockfile --ignore-scripts \
  && pnpm store prune

USER node

EXPOSE 8080
VOLUME ["/data", "/capsets"]

# 服务活着就返回 4xx（身份头缺失时 /runs 是 401），只有 5xx 与连不上才算不健康
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/runs').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/server/dist/main.js"]
