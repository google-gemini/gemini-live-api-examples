# Deploying to Google Cloud Run

Run the following command from `gemini-live-genai-go-sdk/`:

```bash
gcloud run deploy gemini-live-go-demo \
    --source . \
    --set-secrets GEMINI_API_KEY=GEMINI_API_KEY:latest \
    --set-env-vars MODEL=gemini-4-live \
    --allow-unauthenticated \
    --region us-central1
```

> [!TIP]
> The `MODEL` env var is optional and defaults to `gemini-4-live`.
