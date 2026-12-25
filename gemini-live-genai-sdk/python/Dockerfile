# Build from gemini-live-genai-sdk/: docker build -f python/Dockerfile .
FROM python:3.11-slim

WORKDIR /app

RUN apt-get update && apt-get install -y \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

COPY python/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY python/*.py ./
COPY frontend /app/frontend

ENV FRONTEND_DIR=/app/frontend
EXPOSE 8080

CMD ["python", "main.py"]
