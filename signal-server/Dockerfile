# Stage 1: Install production dependencies (git/build tools stay out of the final image)
FROM node:20-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    build-essential \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

# Stage 2: Minimal runtime image (must stay glibc-based slim for uWebSockets.js)
FROM node:20-slim

ARG GIT_SHA=dev
ENV SIGNAL_GIT_SHA=${GIT_SHA}

WORKDIR /app

COPY --from=builder /app/node_modules ./node_modules
COPY package.json SignalServer.js diagnostics.js ./

EXPOSE 9001
CMD ["node", "SignalServer.js"]
