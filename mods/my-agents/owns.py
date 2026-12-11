import json, re, sys

# What a Claude session made, from its transcript (read from a byte offset on): the PRs its
# own PR-creating command printed, and the branches its commands created or published.
path, offset = sys.argv[1], int(sys.argv[2])
cmds, prs, branches = {}, [], []
PR = re.compile(r"https://github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)")
GIT = r"git\s+(?:-C\s+\S+\s+)?"
CREATE = [re.compile(p) for p in (
    GIT + r"worktree\s+add\b[^\n;&|]*?\s-[bB]\s+([\w./-]+)",
    GIT + r"checkout\s+-[bB]\s+([\w./-]+)",
    GIT + r"switch\s+-[cC]\s+([\w./-]+)",
    GIT + r"push\s+(?:-u|--set-upstream)\s+\S+\s+(?:HEAD:)?([\w./-]+)",
    r"gh\s+pr\s+create\b[^\n]*?--head\s+([\w./-]+)",
)]
MAKES_PR = re.compile(r"gh\s+pr\s+create\b")
with open(path, "rb") as f:
    f.seek(offset)
    data = f.read()
cut = data.rfind(b"\n") + 1
for raw in data[:cut].split(b"\n"):
    try:
        r = json.loads(raw)
    except Exception:
        continue
    c = (r.get("message") or {}).get("content")
    if not isinstance(c, list):
        continue
    for x in c:
        if not isinstance(x, dict):
            continue
        if x.get("type") == "tool_use" and x.get("name") == "Bash":
            cmd = (x.get("input") or {}).get("command") or ""
            cmds[x.get("id")] = cmd
            for rx in CREATE:
                for b in rx.findall(cmd):
                    if b not in branches:
                        branches.append(b)
        elif x.get("type") == "tool_result" and MAKES_PR.search(cmds.get(x.get("tool_use_id"), "")):
            out = x.get("content")
            text = out if isinstance(out, str) else " ".join(y.get("text", "") for y in (out or []) if isinstance(y, dict))
            for repo, n in PR.findall(text):
                k = f"{repo}#{n}"
                if k not in prs:
                    prs.append(k)
print(json.dumps({"size": offset + cut, "prs": prs, "branches": branches}))
