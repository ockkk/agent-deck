#!/bin/sh
# Claude Code 상태줄 스크립트: 상태줄 입력(JSON)을 Agent Deck 으로 넘겨 5시간·주간 한도를 표시하게 한다.
# ~/.claude/settings.json 의 statusLine.command 에 이 파일 경로를 지정하면 동작한다.
input=$(cat)
printf '%s' "$input" | curl -s -m 1 -X POST -H 'content-type: application/json' --data-binary @- http://127.0.0.1:8787/api/ingest/claude >/dev/null 2>&1 &
printf '%s' "$input" | /usr/bin/python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("model") or {}).get("display_name",""))' 2>/dev/null
