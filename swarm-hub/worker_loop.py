import os, time, threading, requests
from fastapi import FastAPI

app = FastAPI()
EDGE_URL = os.environ.get("EDGE_WORKER_URL")
TOKEN = os.environ.get("MASTER_TOKEN")
HEADERS = {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"}

def poll_blackboard():
    while True:
        try:
            res = requests.get(f"{EDGE_URL}/claim?role=GENERAL&node=HF_SPACE", headers=HEADERS, timeout=10).json()
            task = res.get("task")
            if task:
                inf = requests.post(
                    f"{EDGE_URL}/infer",
                    headers=HEADERS,
                    json={"prompt": task["payload"]},
                    timeout=30
                ).json()
                requests.post(
                    f"{EDGE_URL}/complete",
                    headers=HEADERS,
                    json={"taskId": task["id"], "result": inf},
                    timeout=10
                )
            else:
                time.sleep(5)
        except Exception as e:
            print(f"Loop error: {e}")
            time.sleep(10)

@app.on_event("startup")
def start_worker():
    threading.Thread(target=poll_blackboard, daemon=True).start()

@app.get("/")
def health():
    return {"status": "SWARM_HUB_ACTIVE", "node": "HF_SPACE_16GB"}
