// server.js
// 설치: npm install express cors node-cron axios

const express = require('express');
const cors    = require('cors');
const cron    = require('node-cron');
const axios   = require('axios');

const app  = express();
const PORT = 3000;

// ============================================================
//  ★ 여기에 네이버 API 키를 입력하세요 ★
//  발급: https://developers.naver.com/apps/#/register
// ============================================================
const NAVER_CLIENT_ID     = 'hUTregHRkIxMEjgRB3ag';
const NAVER_CLIENT_SECRET = 'cCt2YxwyFz';
// ============================================================

if (NAVER_CLIENT_ID === 'YOUR_NAVER_CLIENT_ID' || NAVER_CLIENT_SECRET === 'YOUR_NAVER_CLIENT_SECRET') {
  console.warn('⚠️  경고: 네이버 API 키가 설정되지 않았습니다!');
  console.warn('    server.js 상단의 NAVER_CLIENT_ID / NAVER_CLIENT_SECRET 값을 입력해 주세요.');
}

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// ─── 상태 저장 (메모리) ───────────────────────────────────────
let keywords  = [];
let newsCache = [];
let seenLinks = new Set();
let cronJob   = null;

// ─── 네이버 뉴스 검색 API ─────────────────────────────────────
// 문서: https://developers.naver.com/docs/serviceapi/search/news/news.md
async function fetchNewsByKeyword(keyword) {
  try {
    const res = await axios.get('https://openapi.naver.com/v1/search/news.json', {
      headers: {
        'X-Naver-Client-Id':     NAVER_CLIENT_ID,
        'X-Naver-Client-Secret': NAVER_CLIENT_SECRET,
      },
      params: {
        query:  keyword,  // 검색어
        sort:   'date',   // 최신순 (date | sim)
        start:  1,        // 시작 인덱스 (1~1000)
        display: 10,      // 결과 수 (1~100)
      },
      timeout: 8000,
    });

    const items = res.data?.items || [];
    return items.map(item => ({
      keyword,
      title:       item.title.replace(/<[^>]+>/g, ''),
      link:        item.originallink || item.link,
      description: item.description.replace(/<[^>]+>/g, '').slice(0, 150),
      pubDate:     item.pubDate,
      source:      extractSource(item.originallink || item.link),
    }));
  } catch (err) {
    if (err.response?.status === 401) {
      console.error(`[${keyword}] 인증 실패 — NAVER_CLIENT_ID / NAVER_CLIENT_SECRET을 확인해 주세요.`);
    } else {
      console.error(`[${keyword}] 뉴스 fetch 실패:`, err.message);
    }
    return [];
  }
}

// 링크에서 언론사 도메인 추출
function extractSource(url) {
  try {
    const host = new URL(url).hostname.replace('www.', '');
    return host;
  } catch {
    return '네이버뉴스';
  }
}

// ─── 전체 키워드 수집 ─────────────────────────────────────────
async function fetchAll() {
  if (!keywords.length) return;
  console.log(`[${new Date().toLocaleTimeString()}] 수집 시작 - 키워드: ${keywords.join(', ')}`);

  const results = await Promise.all(keywords.map(fetchNewsByKeyword));
  let newCount = 0;

  results.flat().forEach(item => {
    if (!seenLinks.has(item.link)) {
      seenLinks.add(item.link);
      newsCache.unshift({ ...item, fetchedAt: new Date().toISOString() });
      newCount++;
    }
  });

  if (newsCache.length > 200) newsCache = newsCache.slice(0, 200);
  console.log(`[${new Date().toLocaleTimeString()}] 신규 ${newCount}건 수집 완료 (총 ${newsCache.length}건)`);
}

// ─── 스케줄러 ─────────────────────────────────────────────────
function startCron(intervalMin = 1) {
  if (cronJob) { cronJob.stop(); cronJob = null; }
  if (intervalMin < 1) {
    const sec = Math.round(intervalMin * 60);
    cronJob = cron.schedule(`*/${sec} * * * * *`, fetchAll);
    console.log(`스케줄러 시작: ${sec}초 간격`);
  } else {
    cronJob = cron.schedule(`*/${intervalMin} * * * *`, fetchAll);
    console.log(`스케줄러 시작: ${intervalMin}분 간격`);
  }
}

// ─── API 라우터 ───────────────────────────────────────────────

// 뉴스 목록 조회
app.get('/api/news', (req, res) => {
  const { keyword } = req.query;
  const data = keyword ? newsCache.filter(n => n.keyword === keyword) : newsCache;
  res.json({ total: data.length, news: data });
});

// 키워드 목록 조회
app.get('/api/keywords', (req, res) => {
  res.json({ keywords });
});

// 키워드 추가
app.post('/api/keywords', async (req, res) => {
  const { keyword } = req.body;
  if (!keyword) return res.status(400).json({ error: '키워드를 입력하세요.' });
  if (keywords.includes(keyword)) return res.status(409).json({ error: '이미 등록된 키워드입니다.' });

  keywords.push(keyword);
  console.log(`키워드 추가: "${keyword}"`);

  const items = await fetchNewsByKeyword(keyword);
  items.forEach(item => {
    if (!seenLinks.has(item.link)) {
      seenLinks.add(item.link);
      newsCache.unshift({ ...item, fetchedAt: new Date().toISOString() });
    }
  });

  res.json({ keywords, newCount: items.length });
});

// 키워드 삭제
app.delete('/api/keywords/:keyword', (req, res) => {
  const kw = decodeURIComponent(req.params.keyword);
  keywords  = keywords.filter(k => k !== kw);
  newsCache = newsCache.filter(n => n.keyword !== kw);
  console.log(`키워드 삭제: "${kw}"`);
  res.json({ keywords });
});

// 수동 갱신
app.post('/api/refresh', async (req, res) => {
  await fetchAll();
  res.json({ total: newsCache.length, news: newsCache });
});

// 갱신 주기 변경
app.post('/api/interval', (req, res) => {
  const { minutes } = req.body;
  if (!minutes || minutes < 0.5) return res.status(400).json({ error: '최소 0.5분(30초) 이상 설정하세요.' });
  startCron(minutes);
  res.json({ message: `갱신 주기 ${minutes}분으로 설정됨` });
});

// 캐시 초기화
app.delete('/api/news', (req, res) => {
  newsCache = [];
  seenLinks = new Set();
  res.json({ message: '뉴스 캐시가 초기화됐습니다.' });
});

// ─── 서버 시작 ────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🚀 서버 실행 중: http://localhost:${PORT}`);
  console.log(`🔑 Client ID:     ${NAVER_CLIENT_ID     === 'YOUR_NAVER_CLIENT_ID'     ? '❌ 미설정' : '✅ 설정됨'}`);
  console.log(`🔑 Client Secret: ${NAVER_CLIENT_SECRET === 'YOUR_NAVER_CLIENT_SECRET' ? '❌ 미설정' : '✅ 설정됨'}\n`);
  startCron(1);
});