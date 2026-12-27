
const CACHE_TTL_SECONDS = 1200;
const STALE_CACHE_SECONDS = 21600;

const memoryCache = new Map();
const inFlightRequests = new Map();

const LEAGUE_IDS = {
  saudi: [307],
  england: [39],
  italy: [135],
  spain: [140],
  acl: [17, 988],
  ucl: [2]
};

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store",
      ...headers
    }
  });
}

function getRateInfo(headers) {
  const minute = Number(headers.get("x-ratelimit-remaining"));
  const daily = Number(headers.get("x-ratelimit-requests-remaining"));

  return {
    minuteRemaining: Number.isFinite(minute) ? minute : null,
    dailyRemaining: Number.isFinite(daily) ? daily : null
  };
}

function getCacheKey(date, origin) {
  return new Request(
    `${origin}/__aura_cache/matches?date=${encodeURIComponent(date)}`
  );
}

async function readCache(date, origin) {
  const key = getCacheKey(date, origin);

  try {
    if (typeof caches !== "undefined" && caches.default) {
      const response = await caches.default.match(key);
      if (response) return await response.json();
    }
  } catch (_) {}

  return memoryCache.get(date) || null;
}

async function writeCache(date, origin, data) {
  memoryCache.set(date, data);

  try {
    if (typeof caches !== "undefined" && caches.default) {
      const response = new Response(JSON.stringify(data), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${STALE_CACHE_SECONDS}`
        }
      });

      await caches.default.put(getCacheKey(date, origin), response);
    }
  } catch (_) {}
}

function normalizeErrors(errors) {
  if (!errors) return [];

  if (Array.isArray(errors)) {
    return errors.map(String);
  }

  if (typeof errors === "object") {
    return Object.entries(errors).map(
      ([key, value]) => `${key}: ${String(value)}`
    );
  }

  return [String(errors)];
}

function selectLeagues(fixtures, leagueParam) {
  const ids = LEAGUE_IDS[leagueParam] || Object.values(LEAGUE_IDS).flat();
  const allowed = new Set(ids);

  return fixtures.filter((fixture) =>
    allowed.has(Number(fixture?.league?.id))
  );
}

async function fetchAllFixtures(date, key) {
  const endpoint =
    `https://v3.football.api-sports.io/fixtures?date=${encodeURIComponent(date)}&timezone=Asia%2FRiyadh`;

  const response = await fetch(endpoint, {
    headers: {
      "x-apisports-key": key,
      "Accept": "application/json"
    }
  });

  const rateLimit = getRateInfo(response.headers);
  const text = await response.text();

  let payload;

  try {
    payload = JSON.parse(text);
  } catch (_) {
    throw new Error("INVALID_JSON: استجابة غير صالحة من مزود المباريات.");
  }

  const errors = normalizeErrors(payload?.errors);

  if (response.status === 429) {
    const error = new Error("تم تجاوز حد الطلبات في الدقيقة لدى API-Football.");
    error.code = "RATE_LIMIT";
    error.rateLimit = rateLimit;
    throw error;
  }

  if (response.status === 401 || response.status === 403) {
    const error = new Error("مشكلة في مفتاح API أو صلاحية الاشتراك.");
    error.code = "AUTH_ERROR";
    error.rateLimit = rateLimit;
    throw error;
  }

  if (!response.ok || errors.length > 0) {
    const error = new Error(errors.join(" | ") || "فشل جلب المباريات.");
    error.code = "API_ERROR";
    error.rateLimit = rateLimit;
    throw error;
  }

  return {
    response: Array.isArray(payload?.response) ? payload.response : [],
    rateLimit
  };
}

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });
}

export async function onRequestGet(context) {
  const key = (context.env?.API_FOOTBALL_KEY || "").trim();
  const url = new URL(context.request.url);

  if (url.searchParams.get("diag") === "1") {
    return jsonResponse({
      ok: true,
      platform: "cloudflare-pages-functions",
      route: "/api/matches",
      hasApiKey: Boolean(key)
    });
  }

  if (!key) {
    return jsonResponse({
      error: "MISSING_API_KEY",
      message: "مفتاح API_FOOTBALL_KEY غير مضبوط في Cloudflare."
    }, 503);
  }

  const date =
    url.searchParams.get("date") ||
    new Date().toLocaleDateString("en-CA", {
      timeZone: "Asia/Riyadh"
    });

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return jsonResponse({
      error: "INVALID_DATE",
      message: "صيغة التاريخ يجب أن تكون YYYY-MM-DD."
    }, 400);
  }

  const leagueParam = (
    url.searchParams.get("league") || "all"
  ).toLowerCase();

  const cached = await readCache(date, url.origin);
  const now = Date.now();

  if (cached && now - cached.savedAt < CACHE_TTL_SECONDS * 1000) {
    const selected = selectLeagues(cached.response, leagueParam);

    return jsonResponse({
      response: selected,
      results: selected.length,
      date,
      cached: true,
      rateLimit: cached.rateLimit
    }, 200, {
      "X-Cache": "HIT"
    });
  }

  if (inFlightRequests.has(date)) {
    try {
      const shared = await inFlightRequests.get(date);
      const selected = selectLeagues(shared.response, leagueParam);

      return jsonResponse({
        response: selected,
        results: selected.length,
        date,
        cached: true,
        deduped: true,
        rateLimit: shared.rateLimit
      }, 200, {
        "X-Cache": "COALESCED"
      });
    } catch (_) {}
  }

  const task = (async () => {
    const result = await fetchAllFixtures(date, key);

    const data = {
      savedAt: Date.now(),
      response: result.response,
      rateLimit: result.rateLimit
    };

    await writeCache(date, url.origin, data);
    return data;
  })();

  inFlightRequests.set(date, task);

  try {
    const data = await task;
    const selected = selectLeagues(data.response, leagueParam);

    return jsonResponse({
      response: selected,
      results: selected.length,
      date,
      cached: false,
      rateLimit: data.rateLimit
    }, 200, {
      "X-Cache": "MISS"
    });

  } catch (error) {
    if (cached && now - cached.savedAt < STALE_CACHE_SECONDS * 1000) {
      const selected = selectLeagues(cached.response, leagueParam);

      return jsonResponse({
        response: selected,
        results: selected.length,
        date,
        stale: true,
        warning: error.message,
        error: error.code || "API_ERROR",
        rateLimit: cached.rateLimit
      });
    }

    return jsonResponse({
      error: error.code || "API_ERROR",
      message: error.message || "تعذر جلب المباريات.",
      rateLimit: error.rateLimit || null
    }, error.code === "RATE_LIMIT" ? 429 : 502);

  } finally {
    inFlightRequests.delete(date);
  }
}
