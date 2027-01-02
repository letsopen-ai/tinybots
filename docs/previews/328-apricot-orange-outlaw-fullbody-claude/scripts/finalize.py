"""Check README/comment links, then write manifest.json (every file except itself)."""
import hashlib, json, os, re, sys, urllib.parse
D = os.path.dirname(os.path.dirname(os.path.abspath(__file__))) + '/deliver/328-apricot-orange-outlaw-fullbody-claude/'
BR, SUB = 'preview/328-apricot-orange-outlaw-fullbody-claude', 'docs/previews/328-apricot-orange-outlaw-fullbody-claude'; bad = []; n = 0
for doc in ('README.md', 'issue-comment.md'):
    t = open(D + doc).read(); L = re.findall(r'\]\(([^)\s]+)\)', t) + re.findall(r'(?:src|href)="([^"]+)"', t)
    for u in L:
        n += 1; m = re.match(r'https://(?:raw\.githubusercontent\.com/letsopen-ai/tinybots|github\.com/letsopen-ai/tinybots/(?:tree|blob))/(.+)', u)
        if m:
            if not m[1].startswith(f'{BR}/{SUB}'): bad.append((doc, u)); continue
            p = m[1][len(f'{BR}/{SUB}'):].lstrip('/')
        elif u.startswith('http'): continue
        else: p = u
        if not os.path.exists(D + urllib.parse.unquote(p)): bad.append((doc, u))
F = sorted(os.path.relpath(os.path.join(r, f), D) for r, _, fs in os.walk(D) for f in fs if f not in ('manifest.json', '.DS_Store'))
E = [dict(path=f, bytes=os.path.getsize(D + f), sha256=hashlib.sha256(open(D + f, 'rb').read()).hexdigest()) for f in F]
json.dump(dict(files=E, totals=dict(files=len(E), bytes=sum(e['bytes'] for e in E), pack_bytes=sum(e['bytes'] for e in E if e['path'].startswith('pack/')))), open(D + 'manifest.json', 'w'), indent=1)
print(n, 'links checked, broken:', bad, '|', len(E), 'files', sum(e['bytes'] for e in E), 'bytes'); sys.exit(bool(bad))
