import os, json, time, requests, torch
from huggingface_hub import HfApi, login

EDGE_URL = os.environ["EDGE_WORKER_URL"]
MASTER_TOKEN = os.environ["MASTER_TOKEN"]
HF_TOKEN = os.environ["HF_TOKEN"]
HF_REPO_ID = os.environ.get("HF_REPO_ID", "your-username/seed-stack-adapters")
HEADERS = {"Authorization": f"Bearer {MASTER_TOKEN}", "Content-Type": "application/json"}

def fetch_episodic_logs(limit=100):
    res = requests.get(f"{EDGE_URL}/export-logs?limit={limit}", headers=HEADERS, timeout=20)
    res.raise_for_status()
    return res.json().get("logs", [])

def edge_infer(system_prompt, user_prompt):
    res = requests.post(f"{EDGE_URL}/infer", headers=HEADERS, json={"system": system_prompt, "prompt": user_prompt}, timeout=45)
    res.raise_for_status()
    return res.json().get("output", "")

def compact_episodic_memory(logs):
    if not logs:
        return {"rules": [], "hard_cases": []}
    failures = [l for l in logs if l.get("status") == "FAILED"]
    successes = [l for l in logs if l.get("status") == "DONE"][:20]
    digest_input = json.dumps({"failed_tasks": failures[:15], "sample_successes": successes[:10]})[:12000]
    summary = edge_infer(
        'Extract 5 concise causal rules to prevent failures. Output valid JSON: {"rules": ["..."]}',
        f"Analyze these 24h traces:\n{digest_input}"
    )
    try:
        parsed = json.loads(summary)
    except Exception:
        parsed = {"rules": [summary]}
    return {"rules": parsed.get("rules", []), "hard_cases": failures[:5]}

def evolve_system_prompt(current_prompt, consolidated_data):
    rules_text = "\n".join(f"- {r}" for r in consolidated_data["rules"])
    candidates = [current_prompt]
    for idx in range(2):
        mutated = edge_infer(
            "Rewrite the system prompt to incorporate learned rules under 200 words.",
            f"Prompt:\n{current_prompt}\nRules:\n{rules_text}\nVariation #{idx+1}:"
        )
        if mutated.strip():
            candidates.append(mutated.strip())
    test_cases = consolidated_data["hard_cases"] or [{"payload": "Handle ambiguous JSON tool dispatch."}]
    best_prompt, best_score = current_prompt, -1.0
    for cand in candidates:
        score_sum = 0.0
        for case in test_cases[:3]:
            trial_out = edge_infer(cand, str(case.get("payload", "")))
            judge = edge_infer("Score 0.0 to 10.0 on accuracy/reliability. Reply ONLY with a number.", f"Task: {case.get('payload')}\nResponse: {trial_out}")
            try:
                score_sum += float("".join(c for c in judge if c.isdigit() or c == "."))
            except ValueError:
                score_sum += 5.0
        avg = score_sum / len(test_cases[:3])
        if avg > best_score:
            best_score, best_prompt = avg, cand
    return best_prompt, round(best_score, 2)

def merge_and_push_lora(consolidated_data, evolved_prompt, score):
    login(token=HF_TOKEN)
    api = HfApi()
    api.create_repo(repo_id=HF_REPO_ID, repo_type="model", exist_ok=True)
    os.makedirs("artifact_bundle", exist_ok=True)
    manifest = {
        "updated_at": int(time.time()),
        "eval_score": score,
        "evolved_system_prompt": evolved_prompt,
        "distilled_rules": consolidated_data["rules"],
        "gpu_device": torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU"
    }
    with open("artifact_bundle/system2_manifest.json", "w") as f:
        json.dump(manifest, f, indent=2)
    api.upload_folder(folder_path="artifact_bundle", repo_id=HF_REPO_ID, repo_type="model", commit_message=f"Sleep update (score={score})")
    return manifest

def promote_to_edge(manifest):
    res = requests.post(f"{EDGE_URL}/promote-weights", headers=HEADERS, json=manifest, timeout=15)
    res.raise_for_status()
    print("System 1 Edge Brain updated:", res.json())

if __name__ == "__main__":
    logs = fetch_episodic_logs(limit=100)
    consolidated = compact_episodic_memory(logs)
    evolved_prompt, score = evolve_system_prompt("You are an autonomous deterministic worker.", consolidated)
    manifest = merge_and_push_lora(consolidated, evolved_prompt, score)
    promote_to_edge(manifest)
