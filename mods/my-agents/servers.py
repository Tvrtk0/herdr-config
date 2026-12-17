import json, os, re, subprocess, sys, time, urllib.request

# The dev servers listening on this machine, as JSON for the sidebar's Servers block: port, pid,
# folder, branch, what runs it, how long it has run, whether it answers, and the Herdr terminal
# it was started from. System listeners, editors, databases and Claude itself are left out.

DEV = re.compile(r"^(node|bun|deno|python[0-9.]*|Python|ruby|php|java|go|cargo|uvicorn|gunicorn)$")
SKIP_CMD = re.compile(r"(/claude/versions/|Sarko|Zed|herdr|web-reader/server\.py)", re.I)


def run(args, timeout=3):
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:
        return ""


def listeners():
    out, pid, cmd = {}, None, None
    for line in run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]).splitlines():
        if line.startswith("p"): pid = int(line[1:])
        elif line.startswith("c"): cmd = line[1:]
        elif line.startswith("n") and pid:
            m = re.search(r":(\d+)$", line)
            if m and DEV.match(cmd or ""):
                out.setdefault(pid, {"pid": pid, "cmd": cmd, "ports": set()})["ports"].add(int(m.group(1)))
    return out


def elapsed(pid):
    t = run(["ps", "-o", "etime=", "-p", str(pid)]).strip()
    parts = re.split(r"[-:]", t)
    try:
        n = [int(x) for x in parts]
    except ValueError:
        return None
    if "-" in t: d, h, m, s = n
    elif len(n) == 3: d, (h, m, s) = 0, n
    else: d, h, (m, s) = 0, 0, n
    return ((d * 24 + h) * 60 + m) * 60 + s


def answers(port):
    for host in ("127.0.0.1", "[::1]"):
        try:
            urllib.request.urlopen(f"http://{host}:{port}/", timeout=0.8)
            return True
        except urllib.error.HTTPError:
            return True
        except Exception:
            pass
    return False


def what(cmdline):
    for k in ("vite", "astro", "next", "expo", "metro", "storybook", "webpack", "nuxt", "remix", "uvicorn", "flask", "django", "rails"):
        if k in cmdline: return k
    return None


def ancestors(pid):
    chain = []
    for _ in range(12):
        chain.append(pid)
        p = run(["ps", "-o", "ppid=", "-p", str(pid)]).strip()
        if not p.isdigit() or int(p) <= 1: break
        pid = int(p)
    return chain


def terminals():
    """Herdr terminal address by its shell's pid."""
    try:
        ts = json.loads(run(["hc", "ls"]) or "{}").get("terminals", [])
    except Exception:
        return {}
    out = {}
    for t in ts:
        try:
            g = json.loads(run(["hc", "get", t["address"], "--json"]) or "{}")
            if g.get("pid"): out[int(g["pid"])] = t["address"]
        except Exception:
            pass
    return out


res = []
procs = listeners()
terms = terminals() if procs else {}
for pid, p in procs.items():
    cmdline = run(["ps", "-o", "command=", "-p", str(pid)]).strip()
    if SKIP_CMD.search(cmdline): continue
    cwd = ""
    for line in run(["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"]).splitlines():
        if line.startswith("n"): cwd = line[1:]
    branch = run(["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"]).strip() if cwd else ""
    term = next((terms[a] for a in ancestors(pid) if a in terms), None)
    for port in sorted(p["ports"]):
        res.append({"port": port, "pid": pid, "cwd": cwd, "branch": branch if branch and branch != "HEAD" else "",
                    "kind": what(cmdline), "age": elapsed(pid), "up": answers(port), "terminal": term})
res.sort(key=lambda x: x["port"])
print(json.dumps({"at": int(time.time() * 1000), "servers": res}))
