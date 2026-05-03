/**
 * MOVING Crawler
 * 네이버 플레이스 URL → 업체 정보 추출
 *
 * Endpoints:
 *   GET  /              — 헬스체크
 *   POST /place/extract — URL → { mid, name, category, address, thumbnail }
 *
 * Headers:
 *   x-moving-token: MOVING_API_TOKEN  (필수)
 *
 * 환경변수 (Railway Variables 탭):
 *   MOVING_API_TOKEN          — 토큰 (랜덤 문자열, MOVING 프론트와 일치해야 함)
 *   SUPABASE_URL              — 캐싱용 (선택, 없으면 캐싱 스킵)
 *   SUPABASE_SERVICE_KEY      — 캐싱용 (선택, anon key도 가능)
 *   ALLOWED_ORIGINS           — CORS 허용 도메인, 콤마구분 (예: "https://moving.netlify.app,http://localhost:3000")
 */

const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;
const TOKEN = process.env.MOVING_API_TOKEN || '';
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY || '';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim());

if (!TOKEN) {
  console.warn('⚠️  MOVING_API_TOKEN 미설정 — 누구나 호출 가능');
}

const sb = (SUPABASE_URL && SUPABASE_KEY)
  ? createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false } })
  : null;

const CACHE_TTL_HOURS = 24;

// ============================================================
// 미들웨어
// ============================================================
app.use(express.json({ limit: '1mb' }));
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin)) {
      return cb(null, true);
    }
    cb(new Error('Not allowed by CORS: ' + origin));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-moving-token'],
}));

// ============================================================
// Rate-limited fetch — 봇 패턴 회피
// 모든 outbound fetch가 이 큐를 통과 → 800ms 간격 보장
// ============================================================
let lastFetchAt = 0;
const FETCH_INTERVAL_MS = 800;
let fetchQueue = Promise.resolve();

function rateLimitedFetch(url, opts = {}) {
  fetchQueue = fetchQueue.then(async () => {
    const wait = Math.max(0, FETCH_INTERVAL_MS - (Date.now() - lastFetchAt));
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastFetchAt = Date.now();
    return fetch(url, { ...opts, timeout: 10000 });
  });
  return fetchQueue;
}

// ============================================================
// 토큰 검증 미들웨어
// ============================================================
function requireToken(req, res, next) {
  if (!TOKEN) return next(); // 토큰 미설정 시 통과 (개발용)
  if (req.headers['x-moving-token'] !== TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// ============================================================
// 헬스체크
// ============================================================
app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'moving-crawler',
    version: '1.0.0',
    cache: !!sb,
    tokenSet: !!TOKEN,
  });
});

// ============================================================
// /place/extract — 네이버 플레이스 URL → 업체정보
// ============================================================
app.post('/place/extract', requireToken, async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'url 필수 (string)' });
    }

    // ─────────────────────────────────────────────
    // 1. URL 정규화 (단축 URL 풀기)
    // ─────────────────────────────────────────────
    let finalUrl = url.trim();
    if (/naver\.me/.test(finalUrl)) {
      try {
        const r = await rateLimitedFetch(finalUrl, { redirect: 'follow' });
        finalUrl = r.url;
      } catch (e) {
        return res.status(400).json({ error: '단축 URL 풀기 실패: ' + e.message });
      }
    }

    // ─────────────────────────────────────────────
    // 2. MID 추출 — 다양한 URL 패턴 지원
    // ─────────────────────────────────────────────
    //   m.place.naver.com/place/1234567890
    //   m.place.naver.com/restaurant/1234567890
    //   map.naver.com/p/entry/place/1234567890
    //   map.naver.com/v5/entry/place/1234567890
    //   place.map.naver.com/1234567890
    let mid = null;
    const patterns = [
      /\/place\/(\d+)/,
      /\/restaurant\/(\d+)/,
      /\/entry\/place\/(\d+)/,
      /place\.map\.naver\.com\/(\d+)/,
      /[?&]id=(\d+)/,
      /\/(\d{6,})(?:[?\/]|$)/,
    ];
    for (const p of patterns) {
      const m = finalUrl.match(p);
      if (m) { mid = m[1]; break; }
    }
    if (!mid) {
      return res.status(400).json({
        error: 'URL에서 MID를 추출할 수 없습니다',
        hint: '네이버 플레이스 URL 또는 단축 URL(naver.me/...)을 입력해주세요',
        tried: finalUrl,
      });
    }

    // ─────────────────────────────────────────────
    // 3. 캐시 확인
    // ─────────────────────────────────────────────
    if (sb) {
      try {
        const cutoff = new Date(Date.now() - CACHE_TTL_HOURS * 3600 * 1000).toISOString();
        const { data: cached } = await sb
          .from('place_cache')
          .select('mid, data, updated_at')
          .eq('mid', mid)
          .gte('updated_at', cutoff)
          .maybeSingle();
        if (cached && cached.data) {
          return res.json({
            mid,
            ...cached.data,
            sourceUrl: finalUrl,
            cached: true,
            cachedAt: cached.updated_at,
          });
        }
      } catch (e) {
        console.warn('cache read failed:', e.message);
      }
    }

    // ─────────────────────────────────────────────
    // 4. 모바일 플레이스 페이지 fetch
    // ─────────────────────────────────────────────
    const targetUrl = `https://m.place.naver.com/place/${mid}/home`;
    let html;
    try {
      const r = await rateLimitedFetch(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1',
          'Accept-Language': 'ko-KR,ko;q=0.9',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Referer': 'https://m.place.naver.com/',
        },
      });
      if (!r.ok) {
        return res.status(502).json({ error: `네이버 응답 ${r.status}` });
      }
      html = await r.text();
    } catch (e) {
      return res.status(502).json({ error: '네이버 페이지 fetch 실패: ' + e.message });
    }

    // ─────────────────────────────────────────────
    // 5. og 메타 태그 추출 (1차)
    // ─────────────────────────────────────────────
    let name = '', category = '', address = '', thumbnail = '';

    const ogTitle = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i);
    const ogImage = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i);
    const ogDesc  = html.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i);

    if (ogTitle) name = decodeHtmlEntities(ogTitle[1].replace(/\s*:\s*네이버.*$/, '').trim());
    if (ogImage) thumbnail = ogImage[1];
    if (ogDesc) {
      const desc = decodeHtmlEntities(ogDesc[1]);
      const parts = desc.split('·').map(s => s.trim()).filter(Boolean);
      if (parts.length >= 1) category = parts[0];
      const addr = parts.find(p => /(시|도|구|군|동|읍|면|로|길)/.test(p));
      if (addr) address = addr;
    }

    // ─────────────────────────────────────────────
    // 6. APOLLO_STATE 보강 (2차, 더 정확)
    // ─────────────────────────────────────────────
    const stateMatch = html.match(/window\.__APOLLO_STATE__\s*=\s*(\{[\s\S]+?\});\s*(?:<\/script>|window\.)/);
    if (stateMatch) {
      try {
        const state = JSON.parse(stateMatch[1]);
        const placeKey = Object.keys(state).find(k =>
          k.includes(mid) && /^(PlaceSummary|Restaurant|Place|HairShop|Beauty):/.test(k)
        );
        if (placeKey) {
          const place = state[placeKey];
          if (place.name) name = place.name;
          if (place.category || place.categoryName) category = place.category || place.categoryName;
          if (place.address || place.roadAddress) address = place.address || place.roadAddress;
          if (place.images && place.images.length > 0) {
            thumbnail = place.images[0].url || place.images[0];
          } else if (place.imageUrl) {
            thumbnail = place.imageUrl;
          }
        }
      } catch (e) {
        console.warn('APOLLO_STATE 파싱 실패:', e.message);
      }
    }

    if (!name) {
      return res.status(404).json({
        error: '업체 정보를 찾을 수 없습니다',
        hint: 'URL이 정확한지, 폐업/삭제된 업체가 아닌지 확인해주세요',
        mid,
      });
    }

    const result = { mid, name, category, address, thumbnail, sourceUrl: finalUrl, cached: false };

    // ─────────────────────────────────────────────
    // 7. 캐시 저장
    // ─────────────────────────────────────────────
    if (sb) {
      try {
        await sb.from('place_cache').upsert({
          mid,
          data: { name, category, address, thumbnail },
          updated_at: new Date().toISOString(),
        }, { onConflict: 'mid' });
      } catch (e) {
        console.warn('cache write failed:', e.message);
      }
    }

    res.json(result);

  } catch (err) {
    console.error('[/place/extract] unexpected error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// 유틸
// ============================================================
function decodeHtmlEntities(s) {
  if (!s) return '';
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}

// ============================================================
// 시작
// ============================================================
app.listen(PORT, () => {
  console.log(`✓ moving-crawler listening on :${PORT}`);
  console.log(`  cache=${!!sb}  token=${!!TOKEN}  origins=${ALLOWED_ORIGINS.join('|')}`);
});
