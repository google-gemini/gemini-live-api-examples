# Build from gemini-live-ephemeral-tokens-webrtc/:
#   docker build -f server-go/Dockerfile -t gemini-live-webrtc-go .
FROM node:22-slim AS frontend
WORKDIR /web
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY shared ./shared
COPY src ./src
COPY server ./server
COPY server.ts ./
RUN npm run build

FROM golang:1.27-bookworm AS backend
WORKDIR /src
COPY server-go/go.mod ./
COPY server-go/*.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/server .

FROM gcr.io/distroless/static-debian12:nonroot
WORKDIR /app
COPY --from=backend /out/server /app/server
COPY --from=frontend /web/dist /app/dist
ENV DIST_DIR=/app/dist
ENV PORT=8080
EXPOSE 8080
ENTRYPOINT ["/app/server"]
