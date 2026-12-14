// 어댑터 예시. 이 파일을 복사해 이름을 바꾸면(밑줄 없이, 예: mytool.mjs) 서버를 다시 켤 때 자동으로 붙는다.
// 어댑터는 "이 도구가 맥에 남긴 기록을 읽어 세션 목록을 돌려주는" 파일이다.
// 도구에 훅이 있다면 어댑터 없이 POST /api/sessions 로 보내는 쪽이 더 쉽다 (README 의 "다른 도구 연동").
import path from 'node:path';
import { HOME, clip, statOf, projectName, tailJsonLines, query, readJson } from '../lib/util.mjs';

const DIR = path.join(HOME, '.mytool');

export default {
  id: 'mytool',          // 영문 소문자·숫자·-·_ (24자까지). 세션 id 앞에 붙는다
  name: 'MyTool',        // 화면에 보일 이름
  logo: 'mytool.svg',    // public/logos/ 안의 파일 이름. 없으면 icon(이모지)이나 이름 첫 글자로 그린다
  // icon: '🛠️',
  order: 50,             // 탭·카드 순서 (작을수록 앞)
  // open: 'MyTool',     // 선택: 세션 상세의 "맥에서 열기"가 앞으로 가져올 앱 이름

  // 이 맥에 이 도구가 있는지. false 면 화면에 나타나지 않는다.
  detect: () => !!statOf(DIR),

  // 3초마다 불린다. 빨라야 하므로 파일 끝부분만 읽거나(tailJsonLines) 작은 조회(query)만 한다.
  collect() {
    const rows = readJson(path.join(DIR, 'sessions.json'), []);
    return rows.map((r) => ({
      id: r.id,                               // 이 도구 안에서 유일한 값
      title: clip(r.title, 80),               // 세션 제목
      state: r.running ? 'working' : 'idle',  // 'working' | 'waiting'(사용자 입력 대기) | 'idle'
      updatedAt: r.updatedAt,                 // 마지막으로 움직인 시각 (ms)
      project: projectName(r.cwd),            // 선택: 프로젝트 이름
      request: clip(r.lastUserMessage),       // 선택: 마지막 요청
      summary: clip(r.lastAnswer),            // 선택: 마지막 응답
      model: r.model || '',                   // 선택
      app: 'MyTool',                          // 선택: 세션 카드 아래에 보일 앱 이름
      // note: '권한 요청 · Bash: npm install', // 선택: 입력 대기일 때 무엇을 기다리는지 한 줄
      // activeAt: r.lastOutputAt,            // 선택: 마지막 출력 시각 (ms). 주면 작업 중에 오래 조용할 때 "멈춘 듯"으로 알린다
      // pid: r.pid,                          // 선택: 프로세스 번호. 주면 "맥에서 열기"가 그 프로세스의 터미널·앱을 찾는다
      // link: `mytool://session/${r.id}`,    // 선택: 이 세션을 바로 여는 주소. 주면 "맥에서 열기"가 이 주소를 연다
    }));
  },

  // 선택: 사용량 카드. bars 의 pct 는 0~100(사용한 비율), resetAt 은 초기화 시각(ms).
  usage(ctx) {
    return {
      plan: 'Pro',
      bars: [{ label: '5시간', pct: 42, resetAt: Date.now() + 3600_000 }],
      stats: [{ label: '오늘 대화', value: '3' }],
    };
  },

  // 선택: 주기 작업 (한도 조회처럼 느린 일). 끝나면 화면이 갱신된다. ctx.config 는 config.json 내용.
  jobs: [{ name: 'limits', every: 5 * 60_000, async run(ctx) { /* ... */ } }],

  // 선택: 서버가 켜질 때 한 번. ctx.dataDir 은 이 어댑터가 파일을 남겨도 되는 폴더.
  start(ctx) {},

  // 선택: POST /api/ingest/mytool 로 온 JSON 을 받는다 (이 맥에서 보낸 것만). true 를 돌려주면 화면을 바로 새로 그린다.
  ingest(body, ctx) {},
};
