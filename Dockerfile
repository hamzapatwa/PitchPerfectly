FROM node:22-bookworm-slim AS ui
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY shared /app/shared
COPY frontend/ ./
RUN npm run build

FROM node:22-bookworm-slim AS api
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm ci --omit=dev
COPY backend/ ./

FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libsndfile1 libgomp1 libstdc++6 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY python/requirements.txt python/
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch==2.8.0 torchaudio==2.8.0 && pip install --no-cache-dir -r python/requirements.txt
COPY --from=api /usr/local/bin/node /usr/local/bin/node
COPY --from=api /app/backend backend
COPY --from=ui /app/frontend/dist frontend/dist
COPY shared shared
COPY python python
ENV HOST=0.0.0.0 PORT=8080 DEVICE=cpu PITCH_DATA=/data TORCH_HOME=/models
EXPOSE 8080
CMD ["node","backend/server.js"]
