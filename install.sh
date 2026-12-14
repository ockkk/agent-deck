#!/bin/bash
# Agent Deck 설치 스크립트 (macOS).
#
#   curl -fsSL https://raw.githubusercontent.com/ockkk/agent-deck/main/install.sh | bash
#
# 하는 일: ~/.agent-deck 에 내려받기 → 로그인할 때 자동 실행 등록 → 연결 화면(QR) 열기.
# 다시 실행하면 최신 버전으로 바뀐다 (설정과 버튼은 그대로 남는다).
# 지우기:  curl -fsSL https://raw.githubusercontent.com/ockkk/agent-deck/main/install.sh | bash -s -- --uninstall
#
# 환경변수:
#   AGENT_DECK_DIR       설치 위치 (기본 ~/.agent-deck)
#   AGENT_DECK_SRC       내려받는 대신 쓸 tar.gz 파일 (pkg 설치와 시험용)
#   AGENT_DECK_NO_START  1 이면 파일만 놓고 자동 실행 등록은 하지 않는다
set -euo pipefail

REPO="ockkk/agent-deck"
DIR="${AGENT_DECK_DIR:-$HOME/.agent-deck}"
say() { printf '%s\n' "$*"; }
fail() {
  say "설치하지 못했습니다: $*" >&2
  # pkg 로 설치할 때는 터미널이 없으므로 창으로 알린다.
  if [ "${AGENT_DECK_PKG:-}" = 1 ]; then
    /usr/bin/osascript -e "display dialog \"Agent Deck 을 설치하지 못했습니다.\n\n$*\" buttons {\"확인\"} default button 1 with icon caution" >/dev/null 2>&1 || true
  fi
  exit 1
}

[ "$(uname -s)" = Darwin ] || fail "macOS 에서만 설치할 수 있습니다."

# nvm·volta 같은 도구로 설치한 Node 도 찾도록 흔한 위치를 PATH 뒤에 덧붙인다.
for d in /opt/homebrew/bin /usr/local/bin "$HOME/.volta/bin" "$HOME/.local/share/mise/shims" "$HOME/.asdf/shims" "$HOME/.local/bin"; do
  [ -d "$d" ] && PATH="$PATH:$d"
done
for d in "$HOME"/.nvm/versions/node/*/bin "$HOME"/.local/share/fnm/node-versions/*/installation/bin; do
  [ -d "$d" ] && PATH="$PATH:$d"
done
export PATH

node_ok() { "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=5)?0:1)' >/dev/null 2>&1; }
find_node() {
  local IFS=: d
  for d in $PATH; do
    if [ -x "$d/node" ] && node_ok "$d/node"; then say "$d/node"; return 0; fi
  done
  return 1
}

if [ "${1:-}" = "--uninstall" ]; then
  [ -f "$DIR/server.mjs" ] || fail "$DIR 에 설치된 Agent Deck 이 없습니다."
  NODE="$(find_node || true)"
  # Claude Code · Codex 설정에 넣어 둔 훅도 함께 지운다 (넣은 적이 없으면 아무 일도 하지 않는다).
  if [ -n "$NODE" ]; then "$NODE" "$DIR/server.mjs" --uninstall-hooks >/dev/null 2>&1 || true; "$NODE" "$DIR/server.mjs" --uninstall || true
  else
    launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.agent-deck.server.plist" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/com.agent-deck.server.plist"
  fi
  rm -rf "$DIR"
  say "Agent Deck 을 지웠습니다."
  exit 0
fi

NODE="$(find_node || true)"
if [ -z "$NODE" ]; then
  if [ "${AGENT_DECK_PKG:-}" != 1 ] && command -v brew >/dev/null 2>&1; then
    say "Node.js 22.5 이상이 없어 Homebrew 로 설치합니다..."
    brew install node
    NODE="$(find_node || true)"
  fi
  if [ -z "$NODE" ]; then
    [ "${AGENT_DECK_PKG:-}" = 1 ] && /usr/bin/open "https://nodejs.org/ko/download" || true
    fail "Node.js 22.5 이상이 필요합니다. https://nodejs.org 에서 설치한 뒤 다시 실행해 주세요."
  fi
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
if [ -n "${AGENT_DECK_SRC:-}" ]; then
  [ -f "$AGENT_DECK_SRC" ] || fail "AGENT_DECK_SRC 파일이 없습니다: $AGENT_DECK_SRC"
  cp "$AGENT_DECK_SRC" "$TMP/app.tar.gz"
else
  say "Agent Deck 을 내려받는 중..."
  curl -fsSL "https://github.com/$REPO/archive/refs/heads/main.tar.gz" -o "$TMP/app.tar.gz" || fail "내려받지 못했습니다. 인터넷 연결을 확인해 주세요."
fi

# 덮어쓰기: config.json · deck.json · data/ 는 묶음에 들어 있지 않아 그대로 남는다.
mkdir -p "$DIR"
tar -xzf "$TMP/app.tar.gz" -C "$DIR" --strip-components=1 || fail "압축을 풀지 못했습니다."
[ -f "$DIR/server.mjs" ] || fail "받은 파일이 올바르지 않습니다."
say "설치 위치: $DIR"

if [ "${AGENT_DECK_NO_START:-}" = 1 ]; then
  say "파일만 놓았습니다. 실행: $NODE $DIR/server.mjs"
  exit 0
fi

"$NODE" "$DIR/server.mjs" --install || fail "자동 실행을 등록하지 못했습니다."

# 서버가 뜨면 연결 화면(QR)을 연다.
PORT="$("$NODE" -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).port||8787)}catch{console.log(8787)}' "$DIR/config.json")"
for _ in $(seq 1 30); do
  if curl -fs -o /dev/null "http://localhost:$PORT/api/state"; then
    /usr/bin/open "http://localhost:$PORT/connect" || true
    say ""
    say "설치가 끝났습니다. 방금 열린 화면의 QR 을 휴대폰·아이패드 카메라로 찍으세요."
    say "  연결 화면: http://localhost:$PORT/connect"
    exit 0
  fi
  sleep 0.5
done
fail "서버가 뜨지 않았습니다. 로그를 확인해 주세요: $DIR/data/server.log"
