FROM python:3.11-slim
WORKDIR /app
RUN pip install --no-cache-dir fastapi uvicorn
COPY worker_loop.py runner.py seed_runner_adapter.py webhook_security.py ./
EXPOSE 7860
CMD ["uvicorn", "worker_loop:app", "--host", "0.0.0.0", "--port", "7860"]
