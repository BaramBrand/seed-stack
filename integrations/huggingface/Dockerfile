FROM python:3.11-slim
WORKDIR /app
RUN pip install --no-cache-dir fastapi uvicorn
# Copy the canonical swarm-hub Python modules beside this Dockerfile in the Space repo.
COPY worker_loop.py runner.py seed_runner_adapter.py webhook_security.py ./
ENV SEED_RUNNER_ENABLED=false
ENV SEED_RUNNER_ADAPTER_READY=false
ENV SEED_RUNNER_ADAPTER_FILE=/app/seed_runner_adapter.py
EXPOSE 7860
CMD ["uvicorn", "worker_loop:app", "--host", "0.0.0.0", "--port", "7860"]
