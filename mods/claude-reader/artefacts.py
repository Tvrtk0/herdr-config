import json, re, sys

# The artefacts a Claude session published, from its transcript (read from a byte offset on):
# each publish call's title and the page address its result carried, in order.
path, offset = sys.argv[1], int(sys.argv[2])
URL = re.compile(r"https://artefacts\.sofascore\.cloud/[a-z0-9]+")
titles, pages = {}, []
with open(path, "rb") as f:
    f.seek(offset)
    data = f.read()
cut = data.rfind(b"\n") + 1
for raw in data[:cut].split(b"\n"):
    if b"artefacts" not in raw:
        continue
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
        if x.get("type") == "tool_use" and x.get("name") == "mcp__artefacts__publish":
            i = x.get("input") or {}
            titles[x.get("id")] = i.get("title") or str(i.get("file_path", "")).split("/")[-1]
        elif x.get("type") == "tool_result" and x.get("tool_use_id") in titles:
            out = x.get("content")
            text = out if isinstance(out, str) else " ".join(y.get("text", "") for y in (out or []) if isinstance(y, dict))
            m = URL.search(text)
            if m:
                pages.append({"url": m.group(0), "title": titles[x.get("tool_use_id")]})
print(json.dumps({"size": offset + cut, "pages": pages}))
