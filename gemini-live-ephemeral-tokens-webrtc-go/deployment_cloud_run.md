# Deploying to Google Cloud Run

Run the following command from `gemini-live-ephemeral-tokens-webrtc-go/`:

```bash
gcloud run deploy gemini-live-webrtc-go \
    --source . \
    --set-secrets GEMINI_API_KEY=GEMINI_API_KEY:latest \
    --set-env-vars MODEL=gemini-live-1 \
    --allow-unauthenticated \
    --region us-central1
```

> [!TIP]
> The `MODEL` env var is optional and defaults to `gemini-live-1`. Because all WebRTC RTP media and DataChannel traffic flows directly between the browser and Google's `:webrtc` endpoint, Cloud Run only handles the lightweight `POST /api/session` ephemeral token request and static frontend serving.
