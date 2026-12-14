# Agent Deck

맥에서 돌아가는 AI 코딩 에이전트들의 상태를 아이패드 한 화면에서 보는 오픈소스 대시보드입니다.
Claude, Codex, OpenBot, Antigravity(agy) 세션을 모아 보여주고, 스트림덱처럼 버튼으로 맥을 조작할 수 있습니다.

*An open-source iPad dashboard for the AI coding agents running on your Mac — session status, completion alerts, usage limits and a Stream Deck–style button row. Zero dependencies; the UI is in Korean.*

## 아이패드를 에이전트 작업판으로

Claude가 답을 기다리는 동안 Codex는 테스트를 돌리고, OpenBot은 관람 안내 정리를 끝냈습니다. 어느 창부터 열어야 할까요? Agent Deck을 켜 두면 아이패드 한 화면에서 세 작업의 상태를 볼 수 있습니다.

![아이패드 가로 화면의 Agent Deck. 사용량, 에이전트 세션, 알림, 버튼 덱이 보입니다.](docs/media/dashboard.png)

**내 차례인 작업을 먼저 확인하세요.** 입력을 기다리는 세션이 맨 위에 모입니다. 작업이 끝나면 오른쪽에 완료 알림이 생깁니다. 알림을 누르면 해당 세션의 요청과 마지막 응답이 열리고 알림은 확인한 목록으로 이동합니다.

[26초 데모 영상 보기 · 한글 자막, 무음](docs/media/agent-deck.webm?raw=true)

| 완료 알림 | 세션 상세 |
| --- | --- |
| ![작품 검색 테스트가 끝나자 오른쪽에 나타난 Codex 완료 알림](docs/media/notification.png) | ![알림을 눌러 확인한 검색 테스트 요청과 마지막 응답](docs/media/session.png) |

**책상 위에서 계속 쓰는 도구입니다.** 왼쪽에서 에이전트별 사용량을 보고, 아래 버튼 덱에서 집중 타이머를 시작할 수 있습니다. 자주 여는 앱이나 단축어도 버튼으로 등록할 수 있습니다.

*화면과 무음 영상은 실제 Agent Deck UI를 아이패드 가로 크기의 브라우저에서 촬영했습니다. 전시관 프로젝트, 작업 내용, 사용량과 맥 상태는 모두 촬영용 예시입니다.*

## 설치

macOS에서 동작합니다. 방법은 두 가지이고 결과는 같습니다: `~/.agent-deck`에 설치되고, 맥에 로그인할 때마다 자동으로 켜지며, 설치가 끝나면 **QR 코드가 있는 연결 화면**이 열립니다.

**1. 한 줄 설치** — 터미널에 붙여 넣습니다.

```bash
curl -fsSL https://raw.githubusercontent.com/ockkk/agent-deck/main/install.sh | bash
```

[Node.js](https://nodejs.org) 22.5 이상이 필요합니다. 없으면 Homebrew가 있을 때는 자동으로 설치하고, 없을 때는 설치 방법을 안내합니다.

**2. 설치 파일(pkg)** — [Releases](https://github.com/ockkk/agent-deck/releases)에서 `AgentDeck-*.pkg`를 받아 더블클릭합니다.

- 서명하지 않은 파일이라 처음 열 때 "확인되지 않은 개발자" 경고가 뜹니다. **시스템 설정 → 개인정보 보호 및 보안**에서 아래쪽의 "그래도 열기"를 누르면 됩니다.
- Node.js는 들어 있지 않습니다. 없으면 설치가 멈추고 내려받는 페이지가 열립니다. Node.js를 설치한 뒤 pkg를 다시 실행하세요.

### 휴대폰·아이패드 연결

1. 설치 후 열리는 연결 화면(`http://localhost:8787/connect`)의 QR을 기기 카메라로 찍습니다.
2. Safari에서 공유 → "홈 화면에 추가"를 누르면 전용 아이콘의 전체 화면 앱으로 열립니다.
3. 화면을 한 번 터치하면 알림음이 켜집니다.

연결 화면은 접속 키가 들어 있어서 맥에서만 열립니다. 언제든 다시 열어 다른 기기를 추가할 수 있습니다.

### 집 밖에서 보기 (Tailscale)

맥과 휴대폰에 [Tailscale](https://tailscale.com/download)을 설치하고 같은 계정으로 로그인해 두면, 나머지는 자동입니다.

- 서버가 Tailscale을 감지해 `맥이름.tailnet이름.ts.net` 주소를 연결 화면 맨 앞에 보여 줍니다.
- tailnet에 HTTPS 인증서 기능이 켜져 있으면 `tailscale serve`를 자동으로 걸어 `https://` 주소를 만듭니다. 꺼져 있으면 `http://…:8787` 주소를 쓰고, 켜는 방법을 안내합니다.
- 이미 `tailscale serve`를 다른 용도로 쓰고 있으면 건드리지 않습니다. 이 동작을 끄려면 설정에서 `"tailscale": false`로 둡니다.

Tailscale 계정 로그인과 휴대폰 앱 설치는 직접 해야 합니다. Tailscale이 없어도 같은 와이파이 안에서는 그대로 쓸 수 있습니다.

### 설치하지 않고 실행

```bash
git clone https://github.com/ockkk/agent-deck.git
cd agent-deck
node server.mjs
```

터미널에 접속 주소와 QR이 나옵니다. `npx github:ockkk/agent-deck` 으로도 실행됩니다. 이 방식에서 자동 실행을 등록하려면 `node server.mjs --install`, 해제는 `--uninstall` 입니다.

## 기능

- **세션 현황**: 급한 순서(입력 대기 → 멈춘 듯 → 작업 중 → 대기)로 표시. 마지막 요청과 응답, 경과 시간. "프로젝트별"을 누르면 프로젝트 단위로 묶어 봅니다
- **알림**: 작업이 끝나거나 입력을 기다리면 토스트와 알림음. 확인한 알림과 확인하지 않은 알림을 구분
- **내 차례 놓치지 않기**: 입력 대기 세션은 맨 위에 기다린 시간과 함께 표시하고, 오래 방치되면 다시 알림 (기본 10분마다, 세 번까지)
- **무엇을 기다리는지 표시**: Claude Code · Codex 훅을 켜면 권한 요청과 질문이 바로 "입력 대기"로 잡히고, 어떤 도구의 어떤 명령을 기다리는지 행에 나옵니다 ([설정](#에이전트-훅-claude-code--codex)). OpenBot은 봇이 던진 질문을 따로 설정 없이 잡습니다
- **멈춘 세션 감지**: 작업 중인데 오랫동안 출력이 없으면 "멈춘 듯"으로 표시하고 알림 (기본 15분)
- **휴대폰 알림**: 화면을 열어 두지 않아도 ntfy · 텔레그램 · 웹훅으로 알림 전송 ([설정](#휴대폰-알림-notify))
- **맥에서 열기**: 세션이나 알림을 누르면 그 세션을 맥에서 바로 열기. 내용은 행 오른쪽의 "상세"로 확인 (Claude 데스크톱 앱 · Codex 앱은 해당 세션, 그 밖에는 세션이 돌고 있는 터미널이나 앱)
- **AI 사용량**: Claude · Codex · agy의 5시간 · 주간 한도. 80% · 95%를 넘으면 알림
- **세션 숨기기 · 알림 끄기**: "상세"에서 세션별로 설정. 숨긴 세션은 목록 맨 아래에 접혀 있고 알림도 오지 않습니다
- **연결 끊김 표시**: 맥이 잠들거나 네트워크가 끊기면 화면을 흐리게 하고 마지막 갱신 시각을 보여 주며, 스스로 다시 연결합니다
- **기록**: 최근 7일 동안 끝난 작업과 걸린 시간 (알림 카드의 "기록")
- **버튼 덱**: 앱 실행, URL 열기, 단축어, 셸 명령, 집중 타이머
- **대기 화면**: 터치가 없으면 큰 시계 화면으로 전환
- 날씨, 맥 CPU · 배터리 표시

## 지원하는 에이전트

이 맥에 기록이 있는 에이전트만 화면에 나타납니다. 따로 연결할 것은 없습니다. 여기 없는 도구는 아래 "다른 도구 연동"으로 붙일 수 있습니다.

| 에이전트 | 세션 상태 | 사용량 |
|---|---|---|
| Claude (Claude Code, 데스크톱 앱) | ✓ (훅을 켜면 권한 요청도 입력 대기로) | 기본은 최근 7일 최고치 대비 추정. `liveLimits`를 켜면 실제 한도 |
| Codex | ✓ (훅을 켜면 승인 요청도 입력 대기로) | 실제 한도 (Codex가 남기는 기록에서 읽음) |
| OpenBot | ✓ (봇의 질문은 입력 대기로) | — |
| Antigravity (agy) | ✓ | 기본은 추정. `liveLimits`를 켜면 실제 한도 |

## 다른 도구 연동

기본으로 들어 있는 네 에이전트 말고도 어떤 도구든 붙일 수 있습니다. 방법은 두 가지입니다.

### 1. 밀어 넣기 — 도구가 자기 상태를 보내기

훅이나 알림 명령을 걸 수 있는 도구라면 `curl` 한 줄이면 됩니다. 처음 보낸 순간 탭과 카드가 생깁니다.

```bash
curl -s localhost:8787/api/sessions -d source=cursor -d state=working -d title="결제 화면 리팩터링"
curl -s localhost:8787/api/sessions -d source=cursor -d state=done
```

| 항목 | 설명 |
|---|---|
| `source` | 도구 이름. 영문 소문자·숫자·`-`·`_` (필수) |
| `state` | `working` 작업 중 · `waiting` 입력 대기 · `done` 끝남 · `error` 오류로 끝남 · `gone` 목록에서 지움 (필수) |
| `id` | 세션 구분값. 한 도구에서 여러 세션을 따로 보이려면 지정 (기본 `default`) |
| `title` `project` `request` `summary` `model` | 카드에 보일 내용. 안 보낸 항목은 이전 값을 유지 |
| `name` `icon` | 화면에 보일 도구 이름과 이모지 아이콘 (예: `name=Cursor` `icon=🖱️`) |
| `ttl` | 작업 중인데 이 시간(초) 동안 소식이 없으면 대기로 돌림 (기본 1800) |

- `working` → `done` 으로 바뀌거나 `waiting` 이 되면 알림이 뜹니다. 시작 신호 없이 `done` 만 보내도 알림이 뜹니다.
- 폼 형식(`-d key=value`)과 JSON 둘 다 받습니다.
- 이 맥에서 보내면 키가 필요 없습니다. 다른 기기에서 보낼 때는 `-H "x-deck-key: <접속 키>"` 를 붙입니다.
- 사용량 카드도 보낼 수 있습니다: `POST /api/usage` 에 `{"source":"cursor","plan":"Pro","bars":[{"label":"월간","pct":41,"resetAt":"2027-01-01T00:00:00Z"}]}`

현재 폴더를 세션으로 삼아 보내 주는 도우미 스크립트도 있습니다.

```bash
tools/deck-push.sh mytool working "마이그레이션 실행"
```

오래 걸리는 명령을 감싸면 끝났을 때 아이패드에 알림이 옵니다.

```bash
tools/deck-push.sh build working "전체 빌드"; npm run build; tools/deck-push.sh build done
```

도구의 훅 설정에는 이 스크립트를 명령으로 넣으면 됩니다(작업 시작 훅에 `working`, 종료 훅에 `done`, 권한·입력 요청 훅에 `waiting`).

### 2. 어댑터 — 도구가 남긴 기록을 읽기

훅이 없는 도구는 `providers/` 폴더에 파일 하나를 넣어 붙입니다. [providers/_example.mjs](providers/_example.mjs)를 복사해 이름을 바꾸고(밑줄 없이) 서버를 다시 켜면 됩니다.

```js
export default {
  id: 'mytool', name: 'MyTool', logo: 'mytool.svg',
  detect: () => fs.existsSync(DIR),            // 이 맥에 이 도구가 있는가
  collect: () => [{ id, title, state, updatedAt }], // 세션 목록 (3초마다 불림)
  usage: () => ({ plan, bars, stats }),         // 선택: 사용량 카드
};
```

기본 네 에이전트도 같은 형식입니다([providers/](providers)). 새 어댑터 PR 환영합니다.

## 설정

처음 실행하면 `config.json`이 만들어집니다. 항목은 [config.example.json](config.example.json)을 참고하세요. 저장하면 다시 켜지 않아도 반영됩니다(`port` 제외).

| 항목 | 설명 |
|---|---|
| `port` | 서버 포트 (기본 8787). `--port 9000` 처럼 실행할 때 지정할 수도 있습니다 |
| `token` | 아이패드 접속 키 (자동 생성). 지우고 다시 켜면 새로 만들어집니다 |
| `idleHours` | 이 시간 안에 움직인 대기 세션까지 목록에 표시 (기본 12) |
| `weather` | 날씨 지역 이름과 좌표. `lat`을 `null`로 두면 끔 |
| `liveLimits` | `true`면 이 맥에 저장된 Claude · Antigravity 로그인으로 실제 한도를 5분마다 조회. 기본은 꺼짐 |
| `tailscale` | `true`(기본)면 Tailscale을 감지해 밖에서 접속할 주소를 잡고, 가능하면 `tailscale serve`로 HTTPS 주소를 만듦. `false`면 끔 |
| `budgets` | `liveLimits`가 꺼져 있을 때 Claude · agy 사용량 막대의 기준값. 0이면 최근 7일 최고치 기준 |
| `notify` | 휴대폰으로 알림을 보낼 곳. 아래 "휴대폰 알림" 참고 |
| `waitingRemindMinutes` | 입력 대기가 이 시간(분)만큼 이어질 때마다 다시 알림, 세 번까지 (기본 10). 0이면 끔 |
| `stallMinutes` | 작업 중인데 이 시간(분) 동안 출력이 없으면 "멈춘 듯"으로 알림 (기본 15). 0이면 끔 |
| `usageWarn` | 실제 한도가 이 퍼센트를 넘을 때마다 알림 (기본 `[80, 95]`). `[]`이면 끔 |

버튼은 화면의 "편집"으로 바꿉니다. 아이패드에서도 편집할 수 있지만, 셸 명령과 단축어 버튼은 맥에서 `http://localhost:8787/`을 열어야 만들고 바꿀 수 있습니다.

### 휴대폰 알림 (`notify`)

대시보드를 열어 두지 않아도, 휴대폰이 잠겨 있어도 알림이 옵니다. 세 가지 중 쓰는 것만 채우면 됩니다.

```json
"notify": {
  "ntfy": "https://ntfy.sh/남이-모를-긴-토픽-이름",
  "telegram": { "token": "봇 토큰", "chat": "대화 ID" },
  "webhook": "https://hooks.slack.com/services/...",
  "events": ["done", "waiting", "remind", "stalled", "usage"],
  "details": true
}
```

- **ntfy**: 휴대폰에 [ntfy](https://ntfy.sh) 앱을 깔고 같은 토픽을 구독합니다. 토픽 이름을 아는 사람은 누구나 그 알림을 볼 수 있으니 길고 추측하기 어려운 이름을 쓰세요. 직접 운영하는 ntfy 서버 주소도 되고, 접근 토큰이 필요하면 `ntfyToken`에 넣습니다.
- **telegram**: [@BotFather](https://t.me/BotFather)로 봇을 만들어 토큰을 받고, 그 봇에게 말을 한 번 건 뒤 대화 ID를 넣습니다.
- **webhook**: 주소로 JSON(`kind` `title` `body` `text` `content`)을 보냅니다. Slack · Discord 수신 웹훅 주소를 그대로 넣어도 됩니다.
- **events**: 보낼 알림 종류. `done` 완료 · `waiting` 입력 대기 · `remind` 입력 대기가 길어짐 · `stalled` 멈춘 듯 · `usage` 한도 경고.
- **details**: `false`로 두면 세션 제목과 내용을 빼고 "완료 · Claude"처럼 종류와 에이전트 이름만 보냅니다.

저장하면 서버를 다시 켜지 않아도 적용됩니다. 화면 아래의 "푸시 켬" 버튼이나 `node server.mjs --notify-test`로 시험 알림을 보낼 수 있습니다.

"멈춘 듯"은 대화 기록에 새 내용이 쓰이지 않는 시간으로 판단합니다. 오래 걸리는 빌드나 테스트를 돌리는 중에도 뜰 수 있습니다.

### 에이전트 훅 (Claude Code · Codex)

기본 상태에서는 각 도구가 남기는 기록을 3초마다 읽습니다. 이 기록은 "작업 중"과 "끝남"만 알려 주기 때문에, 권한이나 승인을 물어보며 멈춰 있는 세션은 "작업 중"으로 보입니다. 훅을 켜면 도구가 그 순간을 직접 알려 줍니다.

```bash
node server.mjs --install-hooks
```

- 이 맥에 있는 도구에 모두 넣습니다. 하나만 넣으려면 `--install-hooks claude` 또는 `--install-hooks codex`.
- Claude Code는 `~/.claude/settings.json`, Codex는 `~/.codex/hooks.json`에 훅을 추가합니다. 이미 있는 훅은 건드리지 않고, 원래 파일은 같은 이름에 `.agent-deck.bak`을 붙여 남깁니다.
- 넣는 훅: 요청 보냄 · 권한 요청 · 끝남 · 세션 종료, 그리고 사용자에게 질문하는 도구가 불릴 때와 답을 받았을 때.
- **Codex는 새 훅을 직접 검토해 허용해야 실행합니다.** 설치한 뒤 Codex를 열어 훅 검토 안내가 나오면 Agent Deck 훅(`127.0.0.1`로 보내는 `curl`)을 허용해 주세요.
- 훅은 도구가 준 정보(세션 번호, 도구 이름과 입력)를 이 맥의 Agent Deck(`127.0.0.1`)으로만 보냅니다. 서버가 꺼져 있으면 아무 일도 하지 않습니다.
- 새로 여는 세션부터 적용됩니다. 포트를 바꿨다면 `--port`와 함께 다시 실행하세요.
- 권한을 허락한 뒤에는 그 도구가 결과를 남길 때까지 "입력 대기"로 보일 수 있습니다.
- 끄려면 `node server.mjs --uninstall-hooks`. Agent Deck이 추가한 훅만 지웁니다.

OpenBot은 훅 없이 앱의 기록에서 "질문을 보냈는데 아직 답이 없는 상태"를 읽어 입력 대기로 표시합니다.

### 실제 한도 조회 (`liveLimits`)

켜면 Claude는 키체인에 저장된 Claude Code 로그인으로, agy는 `agy usage` 명령으로 실제 한도를 가져옵니다. 처음 켤 때 macOS가 키체인 접근을 물어볼 수 있습니다.
공식 문서에 없는 조회 방식이라 언제든 동작하지 않게 될 수 있습니다. 토큰은 조회에만 쓰이고, 저장되거나 화면으로 전송되지 않으며, 새로 발급받지도 않습니다.

## 보안

- 아이패드 주소에 들어 있는 `k=` 값이 접속 키입니다. 이 주소를 아는 사람은 같은 네트워크에서 대시보드를 보고 버튼을 누를 수 있으니 공유하지 마세요.
- 연결 화면(`/connect`)은 접속 키를 담고 있어 맥에서 직접 연 경우에만 열립니다. Tailscale 주소로 들어온 요청은 다른 기기와 똑같이 접속 키를 확인합니다.
- 맥에서 명령을 실행하는 버튼(셸, 단축어)은 맥 본인 화면에서만 만들고 바꿀 수 있습니다.
- 세션 파일은 읽기 전용으로만 엽니다. 데이터는 맥 밖으로 나가지 않습니다(날씨 조회와, 켰을 때의 실제 한도 조회 · 휴대폰 알림 제외).
- 휴대폰 알림(`notify`)을 켜면 알림 내용(세션 제목, 프로젝트 이름, 응답 앞부분)이 적어 둔 서비스로 전송됩니다. 내용을 보내고 싶지 않으면 `details`를 `false`로 두세요.
- `config.json`, `deck.json`, `data/`에는 접속 키와 개인 기록이 들어 있어 git에 올라가지 않게 해 두었습니다.

## 문제 해결

| 증상 | 확인할 것 |
|---|---|
| 아이패드에서 열리지 않음 | 맥과 같은 와이파이인지, 맥이 잠자기 상태가 아닌지, 맥 방화벽이 Node 연결을 막지 않는지 |
| "?k= 값이 필요합니다" | 주소를 `?k=…`까지 통째로 열었는지. 맥에서 `http://localhost:8787/connect`를 열어 QR을 다시 찍으면 됩니다 |
| pkg가 열리지 않음 | 시스템 설정 → 개인정보 보호 및 보안 → "그래도 열기" |
| pkg 설치가 실패함 | Node.js 22.5 이상이 설치되어 있는지. 자세한 내용은 `/tmp/agent-deck-install.log` |
| 소리가 나지 않음 | 화면을 한 번 터치했는지, 화면 아래 "소리" 버튼이 켜져 있는지 |
| 에이전트가 보이지 않음 | 그 에이전트를 이 맥에서 한 번 실행한 뒤 다시 확인 |
| 화면 위에 "맥과 연결이 끊겼습니다" | 맥이 잠자기 상태가 아닌지, 서버가 켜져 있는지, 같은 네트워크(또는 Tailscale)인지. 연결되면 스스로 사라집니다 |
| Claude · Codex가 권한을 물어보는데 "작업 중"으로 보임 | `node server.mjs --install-hooks`로 훅을 켠 뒤 세션을 새로 열기. Codex는 훅 검토에서 허용했는지도 확인 |
| 화면이 예전 모습 그대로 | 서버를 새 버전으로 다시 켜면 화면이 스스로 새로 고칩니다 |

## 업데이트 · 삭제

업데이트는 설치 명령을 다시 실행하거나 새 pkg를 설치하면 됩니다. 설정(`config.json`), 버튼(`deck.json`), 기록(`data/`)은 그대로 남습니다.

지울 때는 아래 명령을 실행합니다. 자동 실행과 Tailscale HTTPS 연결을 해제하고 `~/.agent-deck`을 삭제합니다.

```bash
curl -fsSL https://raw.githubusercontent.com/ockkk/agent-deck/main/install.sh | bash -s -- --uninstall
```

`git clone`으로 받았다면 `git pull` 후 서버를 다시 켜고, 지울 때는 `node server.mjs --uninstall`(훅을 켰다면 `node server.mjs --uninstall-hooks`도) 후 폴더를 삭제합니다.

pkg를 직접 만들려면 `tools/build-pkg.sh`를 실행합니다 (`dist/`에 생깁니다).

## 동작 방식

- `server.mjs` — 서버. 3초마다 세션을 모아 바뀐 내용을 아이패드로 실시간 전송합니다.
- `providers/*.mjs` — 에이전트별 어댑터. 각 에이전트가 맥에 남기는 세션 파일을 읽기 전용으로 엽니다.
- `lib/util.mjs` — 어댑터가 함께 쓰는 도구 (파일 끝부분 읽기, SQLite 조회 등).
- `lib/hooks.mjs` — Claude Code · Codex 훅 설치와, 훅 신호를 세션 상태로 바꾸는 규칙.
- `test/` — 자동 시험. `npm test`로 돌립니다. 각 도구의 기록 본보기로 상태 판정을 확인하고, 서버를 시험용 폴더로 띄워 알림 흐름을 확인합니다 (이 맥의 실제 기록과 설정은 건드리지 않습니다).
- `public/index.html` — 화면 하나.

## 라이선스

MIT
