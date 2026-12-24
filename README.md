# 같이 공부방

디스코드 화면 공유를 켜 두고 둘이 같이 쓰는 공부 타이머.

- 화면: `docs/` → GitHub Pages (https://hyunra.kr/studyroom/)
- 동기화 서버: `src/worker.js` → Cloudflare Worker + Durable Object (`npx wrangler deploy`)
- 방마다 비밀번호(PBKDF2 해시로 저장), 8번 틀리면 15분 잠금, hyunra.kr 이외 출처 접속 차단
- 로컬 테스트: `npx wrangler dev --assets ./docs`
