# Build from gemini-live-genai-sdk/: docker build -f go/Dockerfile .
FROM golang:1.27-bookworm AS build
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY go/go.mod go/go.sum ./
RUN go mod download
COPY go/*.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -o /out/server .

FROM gcr.io/distroless/static-debian12:nonroot
WORKDIR /app
COPY --from=build /out/server /app/server
COPY frontend /app/frontend
EXPOSE 8000
ENV PORT=8000
ENV FRONTEND_DIR=/app/frontend
ENTRYPOINT ["/app/server"]
