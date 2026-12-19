# ---- Stage 1: build the two small tools for the free Cloudflare WARP route ----
# wgcf registers a free WARP account; wireproxy opens the tunnel as a local proxy.
FROM golang:1.27 AS warp-tools
ARG WGCF_VERSION=v2.3.1
ARG WIREPROXY_VERSION=v1.1.3
RUN git clone --depth 1 --branch ${WGCF_VERSION} https://github.com/ViRb3/wgcf /src/wgcf \
    && cd /src/wgcf && CGO_ENABLED=0 go build -ldflags="-s -w" -o /out/wgcf . \
    && git clone --depth 1 --branch ${WIREPROXY_VERSION} https://github.com/whyvl/wireproxy /src/wireproxy \
    && cd /src/wireproxy && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/wireproxy ./cmd/wireproxy

# ---- Stage 2: the service ----
FROM node:22-bookworm

RUN apt-get update && apt-get install -y \
    python3 \
    python3-pip \
    python3-venv \
    ffmpeg \
    curl \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=warp-tools /out/wgcf /out/wireproxy /usr/local/bin/

# Proof-of-origin helper for yt-dlp (its server part; the plugin part is installed with yt-dlp below).
# Both parts must be the same version.
ARG BGUTIL_VERSION=2.0.2
RUN git clone --depth 1 --single-branch --branch ${BGUTIL_VERSION} \
        https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil \
    && cd /opt/bgutil/server && npm ci && npx tsc

# Always pull the latest yt-dlp (+ the YouTube challenge solver) on every build
ARG YTDLP_CACHE_BUST=5
RUN python3 -m venv /opt/ytdlp \
    && /opt/ytdlp/bin/pip install --no-cache-dir -U "yt-dlp[default]" "bgutil-ytdlp-pot-provider==${BGUTIL_VERSION}"
ENV PATH="/opt/ytdlp/bin:${PATH}"

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

EXPOSE 3000
CMD ["npm", "start"]
