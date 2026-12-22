FROM oven/bun:1.4.5 AS whisper
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl cmake g++ make
WORKDIR /whisper
COPY apps/server/scripts/buildWhisper.ts /buildWhisper.ts
RUN bun /buildWhisper.ts /whisper

# Vite 和多租户模块只产出通用资源，跨架构构建时避免在 QEMU 下运行打包器。
FROM --platform=$BUILDPLATFORM oven/bun:1.4.5 AS assets
WORKDIR /app
# ACT: 国内网络环境可通过构建参数切换到镜像源，留空则使用官方源。
ARG NPM_REGISTRY=https://registry.npmmirror.com
COPY . .
RUN bun install --frozen-lockfile --registry="${NPM_REGISTRY}"
RUN bun apps/server/scripts/buildStandalone.ts --assets-only

# 服务端会复制原生依赖，必须使用目标平台的安装结果。
FROM oven/bun:1.4.5 AS builder
WORKDIR /app

# ACT: 国内网络环境可通过构建参数切换到镜像源，留空则使用官方源。
ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG NPM_REGISTRY=https://registry.npmmirror.com
# ACT: 版本号在构建时写入服务端产物（官方 release 由 CI 传入 appVersion）。
ARG APP_VERSION=2.0.12
ENV appVersion=${APP_VERSION}

COPY . .
RUN bun install --frozen-lockfile --registry="${NPM_REGISTRY}"
COPY --from=assets /app/build ./build
RUN bun apps/server/scripts/build.ts \
    && cp -R "$(bun apps/server/scripts/stageModules.ts)" /app/delivery

FROM oven/bun:1.4.5

WORKDIR /app

ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn

RUN if [ -n "${APT_MIRROR}" ]; then \
        sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
    && apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends ca-certificates ffmpeg fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*

COPY --from=whisper /whisper/build/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=whisper /whisper/LICENSE /usr/local/share/doc/whisper.cpp/LICENSE
COPY --from=builder /app/build/server ./build/server
COPY --from=builder /app/build/web ./build/web
COPY --from=builder /app/build/mcp ./build/mcp
COPY --from=builder /app/build/nodes ./build/nodes
COPY --from=builder /app/build/tools ./build/tools
COPY --from=builder /app/build/ext ./build/ext
COPY --from=builder /app/build/skills ./build/skills
COPY --from=builder /app/delivery ./build/multiTenant

# stageModules 用 writeAtomic 写出的交付文件默认 0600（root），非 root 的 bun 用户读不到，放开只读权限。
RUN mkdir -p data/workspaces/myProject \
    && chmod -R a+rX build/multiTenant \
    && chown -R bun:bun data

ENV NODE_ENV=production
ENV TOONFLOW_DATA_DIR=/app/data

USER bun
EXPOSE 3000

CMD ["bun", "build/server/index.js"]
