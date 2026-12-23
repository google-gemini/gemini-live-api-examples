# Deploying to Google Cloud Run

This guide explains how to deploy either the **Python** (`python/`) or **Go** (`go/`) backend with the shared `frontend/` to Google Cloud Run.

## Prerequisites

1.  **Google Cloud Project**: Have an active Google Cloud project.
2.  **Google Cloud CLI**: Install and initialize the [gcloud CLI](https://cloud.google.com/sdk/docs/install).
3.  **Gemini API Key**: Obtain an API key from [Google AI Studio](https://aistudio.google.com/).

## Setup Instructions

### 1. Enable APIs

```bash
gcloud services enable run.googleapis.com cloudbuild.googleapis.com secretmanager.googleapis.com
```

### 2. Store your API key in Secret Manager

```bash
printf '%s' "$GEMINI_API_KEY" | gcloud secrets create GEMINI_API_KEY --data-file=-
```

### 3. Build and Deploy to Cloud Run

Both Dockerfiles expect `gemini-live-genai-sdk/` as the build context so they can package the shared `frontend/` directory.

#### Python Backend

```bash
cd gemini-live-genai-sdk

docker build -f python/Dockerfile -t gcr.io/$GOOGLE_CLOUD_PROJECT/gemini-live-python .
docker push gcr.io/$GOOGLE_CLOUD_PROJECT/gemini-live-python

gcloud run deploy gemini-live-demo \
    --image gcr.io/$GOOGLE_CLOUD_PROJECT/gemini-live-python \
    --set-secrets GEMINI_API_KEY=GEMINI_API_KEY:latest \
    --set-env-vars MODEL=gemini-live-1 \
    --allow-unauthenticated \
    --region us-central1
```

#### Go Backend

```bash
cd gemini-live-genai-sdk

docker build -f go/Dockerfile -t gcr.io/$GOOGLE_CLOUD_PROJECT/gemini-live-go .
docker push gcr.io/$GOOGLE_CLOUD_PROJECT/gemini-live-go

gcloud run deploy gemini-live-go-demo \
    --image gcr.io/$GOOGLE_CLOUD_PROJECT/gemini-live-go \
    --set-secrets GEMINI_API_KEY=GEMINI_API_KEY:latest \
    --set-env-vars MODEL=gemini-live-1 \
    --allow-unauthenticated \
    --region us-central1
```

> [!TIP]
> The `MODEL` env var is optional and defaults to `gemini-live-1`.

### 4. Access the Application

Once the deployment completes, open the Service URL printed by `gcloud` (e.g., `https://gemini-live-demo-xxxx-uc.a.run.app`) in your browser.

## Twilio Integration (Optional — Python Backend)

If you are using the Twilio integration, store Twilio credentials in **Secret Manager**:

```bash
printf '%s' "$TWILIO_ACCOUNT_SID" | gcloud secrets create TWILIO_ACCOUNT_SID --data-file=-
printf '%s' "$TWILIO_AUTH_TOKEN" | gcloud secrets create TWILIO_AUTH_TOKEN --data-file=-
```

Then deploy with all secrets:

```bash
gcloud run deploy gemini-live-demo \
    --image gcr.io/$GOOGLE_CLOUD_PROJECT/gemini-live-python \
    --set-secrets GEMINI_API_KEY=GEMINI_API_KEY:latest,TWILIO_ACCOUNT_SID=TWILIO_ACCOUNT_SID:latest,TWILIO_AUTH_TOKEN=TWILIO_AUTH_TOKEN:latest \
    --allow-unauthenticated \
    --region us-central1
```

Once deployed, copy the Service URL from the output and update the service with `TWILIO_APP_HOST`:

```bash
gcloud run services update gemini-live-demo \
    --set-env-vars TWILIO_APP_HOST=your-cloud-run-url.run.app \
    --region us-central1
```

Finally, update your Twilio Webhook URL in the Twilio Console to point to `https://YOUR_CLOUD_RUN_URL/twilio/inbound`.

## Local Testing with Docker

Run from `gemini-live-genai-sdk/`:

```bash
# Python backend
docker build -f python/Dockerfile -t gemini-live-python .
docker run -p 8080:8080 -e GEMINI_API_KEY=YOUR_API_KEY -e PORT=8080 gemini-live-python

# Go backend
docker build -f go/Dockerfile -t gemini-live-go .
docker run -p 8080:8080 -e GEMINI_API_KEY=YOUR_API_KEY -e PORT=8080 gemini-live-go
```
