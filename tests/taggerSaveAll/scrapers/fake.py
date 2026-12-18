"""Scraper that invents results. Clips 11 and 12 have no match."""
import json
import sys

action = sys.argv[1]
data = json.loads(sys.stdin.read())

if action == "name":
    result = [{"title": "Search A"}, {"title": "Search B"}]
elif action == "query":
    result = {"title": "Match from " + data["title"], "details": "resolved"}
else:
    with open("/rig/ids.json") as f:
        clip = json.load(f)[str(data["id"])]
    result = {"title": f"Match {clip}", "details": "d"} if clip <= 10 else None
print(json.dumps(result))
