#!/bin/bash
# 더블클릭으로 설치하는 dist/AgentDeck-<버전>.pkg 를 만든다.
#   tools/build-pkg.sh
#
# pkg 안에는 앱 파일 묶음과 install.sh 가 들어 있고, 설치할 때 지금 로그인한 사용자 권한으로
# install.sh 를 돌린다 (한 줄 설치와 같은 일을 한다: ~/.agent-deck 에 놓고 자동 실행 등록).
# 서명하지 않은 pkg 라서 받은 사람은 처음 열 때 "확인되지 않은 개발자" 경고를 보게 된다 (README 참고).
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="$(node -p 'require("./package.json").version')"
OUT="dist/AgentDeck-$VERSION.pkg"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/scripts" dist

# 저장소에 올라가는 파일만 묶는다 (config.json · deck.json · data/ · dist/ 는 .gitignore 로 빠진다).
# README 용 이미지·영상(docs/)과 시험 코드(test/)는 실행에 필요 없어 뺀다.
git ls-files -co --exclude-standard | grep -v -e "^docs/" -e "^test/" | COPYFILE_DISABLE=1 tar -czf "$WORK/scripts/app.tar.gz" -s ',^,agent-deck/,' -T -
cp install.sh "$WORK/scripts/install.sh"

cat > "$WORK/scripts/postinstall" <<'EOF'
#!/bin/bash
# 설치 프로그램은 root 로 돈다. 실제 설치는 지금 화면에 로그인한 사용자 권한으로 한다.
LOG=/tmp/agent-deck-install.log
exec >>"$LOG" 2>&1
echo "== $(date) =="
USER_NAME="$(/usr/bin/stat -f%Su /dev/console)"
if [ -z "$USER_NAME" ] || [ "$USER_NAME" = root ] || [ "$USER_NAME" = loginwindow ]; then echo "로그인한 사용자를 찾지 못했습니다"; exit 1; fi
USER_ID="$(/usr/bin/id -u "$USER_NAME")"
TMP="$(/usr/bin/mktemp -d /tmp/agent-deck.XXXXXX)"
/bin/cp "$(dirname "$0")/install.sh" "$(dirname "$0")/app.tar.gz" "$TMP/"
/usr/sbin/chown -R "$USER_NAME" "$TMP"
# 사용자의 로그인 셸 환경(PATH)으로 돌려야 Homebrew 등으로 설치한 Node 를 찾는다.
/bin/launchctl asuser "$USER_ID" /usr/bin/sudo -u "$USER_NAME" -H /usr/bin/env AGENT_DECK_SRC="$TMP/app.tar.gz" AGENT_DECK_PKG=1 \
  /bin/zsh -lc 'exec /bin/bash "$1"' _ "$TMP/install.sh"
RC=$?
/bin/rm -rf "$TMP"
exit $RC
EOF
chmod +x "$WORK/scripts/postinstall" "$WORK/scripts/install.sh"

pkgbuild --nopayload --identifier com.agent-deck.pkg --version "$VERSION" --scripts "$WORK/scripts" "$OUT" >/dev/null
echo "만들었습니다: $OUT ($(du -h "$OUT" | cut -f1 | tr -d ' '))"
