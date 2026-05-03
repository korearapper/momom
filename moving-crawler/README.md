# MOVING Crawler

네이버 플레이스 URL을 받아서 업체 정보(이름·카테고리·주소·썸네일·MID)를 반환하는 작은 서비스.

## 배포 (Railway)

### 1. GitHub에 푸시

```bash
cd moving-crawler
git init
git add .
git commit -m "initial commit"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/moving-crawler.git
git push -u origin main
```

### 2. Supabase에 캐싱 테이블 추가

Supabase SQL Editor에서 실행:

```sql
create table if not exists public.place_cache (
  mid          text primary key,
  data         jsonb not null,
  updated_at   timestamptz not null default now()
);

create index if not exists place_cache_updated_idx on public.place_cache(updated_at);

-- 캐시는 공개 데이터라 RLS 비활성화
alter table public.place_cache disable row level security;
```

### 3. Railway 프로젝트 생성

1. https://railway.app → **New Project** → **Deploy from GitHub repo**
2. 방금 만든 `moving-crawler` 레포 선택
3. 자동 빌드 시작 (1~2분)

### 4. 환경변수 추가

Railway 프로젝트 → **Variables** 탭에서 추가:

| Key | Value |
|-----|-------|
| `MOVING_API_TOKEN` | 랜덤 문자열 (예: `mv_a8f3k2l9d4...`) — 잊지 말고 메모 |
| `SUPABASE_URL` | `https://vncfpuwyviecvhnivskx.supabase.co` |
| `SUPABASE_SERVICE_KEY` | Supabase Settings → API → `service_role` 키 (또는 anon key) |
| `ALLOWED_ORIGINS` | `https://YOUR-MOVING-DOMAIN.netlify.app,http://localhost:3000` |

> 토큰 생성: 터미널에서 `openssl rand -hex 24` 또는 https://www.uuidgenerator.net/

### 5. 도메인 발급

Settings → Networking → **Generate Domain** 클릭 → 공개 URL 받음.

예: `https://moving-crawler-production.up.railway.app`

### 6. 동작 확인

브라우저에서:

```
https://moving-crawler-production.up.railway.app/
```

이렇게 떠야 정상:

```json
{
  "ok": true,
  "service": "moving-crawler",
  "version": "1.0.0",
  "cache": true,
  "tokenSet": true
}
```

## 사용법

```bash
curl -X POST https://moving-crawler-production.up.railway.app/place/extract \
  -H "Content-Type: application/json" \
  -H "x-moving-token: YOUR_TOKEN" \
  -d '{"url":"https://m.place.naver.com/place/1234567890"}'
```

응답:

```json
{
  "mid": "1234567890",
  "name": "스타벅스 강남점",
  "category": "카페",
  "address": "서울 강남구 강남대로 390",
  "thumbnail": "https://ldb-phinf.pstatic.net/...",
  "sourceUrl": "https://m.place.naver.com/place/1234567890/home",
  "cached": false
}
```

## 동작 원리

1. URL 정규화 — `naver.me/xxx` 단축 URL이면 리다이렉트 따라가기
2. MID 추출 — 정규식으로 6자리 이상 숫자 ID 캡처
3. **캐시 확인** — 24시간 안에 같은 MID 조회한 적 있으면 즉시 반환 (네이버 호출 없음)
4. 모바일 페이지 fetch — iPhone User-Agent 사용
5. og 메타 태그 + APOLLO_STATE JSON 둘 다 파싱해서 가장 정확한 정보 추출
6. 캐시 저장 + 응답

## 봇 탐지 회피

- **모든 outbound fetch는 800ms 간격으로 직렬 처리** (`rateLimitedFetch`)
- 모바일 User-Agent (iPhone Safari)
- Accept-Language 한국어
- Referer 헤더 자연스럽게

엑셀로 50개 한꺼번에 등록해도 800ms 간격으로 순차 처리되므로 봇 탐지에 안 걸림 (총 40초 소요).

## 트러블슈팅

### "URL에서 MID를 추출할 수 없습니다"
지원하는 URL 형식:
- `m.place.naver.com/place/1234567890`
- `m.place.naver.com/restaurant/1234567890`
- `map.naver.com/p/entry/place/1234567890`
- `naver.me/abc123` (단축 URL)

### "업체 정보를 찾을 수 없습니다"
폐업했거나 삭제된 업체. 또는 네이버가 페이지 구조를 바꿈 (그땐 정규식 패턴 업데이트 필요).

### 502 "네이버 응답 ..."
일시적 네이버 장애 또는 IP 차단. 잠시 후 재시도.

### CORS 오류
`ALLOWED_ORIGINS`에 MOVING 프론트 도메인이 정확히 들어있는지 확인.

## 비용

- Railway 무료 한도($5/월) 안에서 충분히 운영 가능
- 메모리 100MB 미만, CPU 0.1% 미만 사용
- 캐싱이 작동하면 같은 URL은 24시간 안에 네이버 호출 없이 즉시 반환
