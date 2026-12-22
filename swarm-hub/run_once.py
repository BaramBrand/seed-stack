import os, requests

edge = os.environ["EDGE_URL"]
token = os.environ["MASTER_TOKEN"]
h = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}

if os.environ.get("SEED_MODE") == "true":
    print("Seeding 36 workspaces & 18 pairs:", requests.post(f"{edge}/seed-fleet", headers=h, timeout=15).json())
    seeds = [
        {"category": "GENERAL", "priority": 10, "payload": "Initialize Seed Stack cognitive baseline."},
        {"category": "GENERAL", "priority": 8, "payload": "List the 4 Macro-Architectures in 3 short bullets."},
        {"category": "SLEEP_CONSOLIDATE", "priority": 5, "payload": {"action": "seed_initial_memory"}}
    ]
    for t in seeds:
        print("Dispatched:", requests.post(f"{edge}/dispatch", headers=h, json=t, timeout=15).json())

for _ in range(10):
    task = requests.get(f"{edge}/claim?role=ALL&node=GH_SWARM", headers=h, timeout=10).json().get("task")
    if not task:
        break
    inf = requests.post(f"{edge}/infer", headers=h, json={"prompt": task["payload"]}, timeout=30).json()
    requests.post(f"{edge}/complete", headers=h, json={"taskId": task["id"], "result": inf}, timeout=10)
    print("Completed task:", task["id"])

status = requests.get(f"{edge}/fleet-status", headers=h, timeout=15).json()
print(f"FLEET AUDIT -> Categories: {status.get('active_categories')}/36 | Pairs: {status.get('active_pairs')}/18 | Healthy: {status.get('healthy')}")

print("Memory Upsert:", api("/memory/upsert", {"id": "seed-rule-1", "text": "Always validate D1 schema invariants before promoting canary-twin to main.", "metadata": {"cat": 31}}))
print("Memory Search:", api("/memory/search", {"query": "canary schema invariants", "topK": 1}))
