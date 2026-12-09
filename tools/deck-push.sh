#!/bin/sh
# 어떤 도구든 Agent Deck 에 세션 상태를 보내는 한 줄 도우미. 훅이나 알림 명령에 걸어 쓴다.
#   deck-push.sh <출처> <상태> [제목]
#   상태: working(작업 중) · waiting(입력 대기) · done(끝남) · error · gone(목록에서 지움)
# 세션 id 와 프로젝트 이름은 현재 폴더에서 따온다. 포트가 다르면 AGENT_DECK_URL 을 지정한다.
[ $# -ge 2 ] || { echo "usage: deck-push.sh <source> <state> [title]" >&2; exit 2; }
curl -s -m 2 "${AGENT_DECK_URL:-http://127.0.0.1:8787}/api/sessions" \
  --data-urlencode "source=$1" --data-urlencode "state=$2" \
  --data-urlencode "id=${AGENT_DECK_SESSION:-$PWD}" --data-urlencode "project=$(basename "$PWD")" \
  ${3:+--data-urlencode "title=$3"} >/dev/null 2>&1 &
