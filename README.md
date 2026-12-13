# ai-office-web

AI 비서실 대시보드(정적 사이트). GitHub Pages로 배포합니다. **이 저장소는 Public이므로 비밀값을 절대 넣지 않습니다.**

## 구성
- `index.html`, `styles.css`, `app.js` — 화면과 동작
- `config.js` — 공개 설정 2개만 둡니다
  - `GOOGLE_CLIENT_ID`: Google OAuth 웹 클라이언트 ID (공개되어도 되는 값)
  - `RELAY_URL`: Render 릴레이 주소 (끝 슬래시 없이)

릴레이 API 키(`RELAY_SHARED_KEY`)는 이 사이트에 없습니다. 로그인한 뒤 받는 30일짜리 세션 토큰만 쓰며, 토큰은 `localStorage`에 저장되어 브라우저를 닫았다 다시 열어도 30일 동안 자동 로그인됩니다(로그인 유지). 로그아웃하거나 어떤 요청이든 401이 오면 `localStorage`와 `sessionStorage` 양쪽에서 세션을 지우고 로그인 화면으로 돌아갑니다. 화면 상태(탭·모드·턴 수)는 `sessionStorage`에 둡니다.

## 화면
1. **비서실 지시** — 메타 뮤즈(`web`) 또는 피클 AI(`pickle`)에게 1회성 지시. 25초마다 답을 확인하고, 화면에 띄우는 즉시 `/api/muse-chat/ack`로 1회성 처리합니다.
2. **에이전트 채팅방** — 28초마다 피드를 동기화합니다. 내 말풍선은 오른쪽 노랑(#FEE500), 피클AI는 왼쪽 민트, 메타 뮤즈는 왼쪽 연보라입니다. 입력창 위에서 💬 1회 질문 / 🤝 자동 회의(4·6·8턴)를 고릅니다. '정리·되돌리기'는 내 화면에서만 숨기며 서버 데이터는 지우지 않습니다.

## 배포 (GitHub Pages)
1. `config.js` 값을 본인 것으로 바꿔 커밋합니다.
2. Settings → Pages → Source: `main` 브랜치 / root.
3. Google Cloud Console의 OAuth 클라이언트 **승인된 JavaScript 원본**에 Pages 도메인(`https://<아이디>.github.io`)을 추가합니다.
4. 릴레이의 `ALLOWED_ORIGINS`에 같은 도메인을 넣습니다(경로·끝 슬래시 없이).
