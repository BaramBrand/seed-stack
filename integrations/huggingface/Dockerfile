FROM python:3.11-slim
WORKDIR /app
RUN pip install --no-cache-dir fastapi uvicorn
COPY swarm-hub/worker_loop.py ./worker_loop.py
COPY swarm-hub/runner.py ./runner.py
COPY swarm-hub/seed_runner_adapter.py ./seed_runner_adapter.py
COPY swarm-hub/webhook_security.py ./webhook_security.py
ENV SEED_RUNNER_ENABLED=false
ENV SEED_RUNNER_ADAPTER_READY=false
EXPOSE 7860
CMD ["uvicorn", "worker_loop:app", "--host", "0.0.0.0", "--port", "7860"]
