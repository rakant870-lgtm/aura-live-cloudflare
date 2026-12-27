const CACHE_TTL_MS = 10 * 60 * 1000;
const STALE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const REQUEST_SPACING_MS = 650;
const MAX_RETRIES_ON_429 = 1;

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

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractRateHeaders(headers) {
  const minuteRemainingRaw =
    headers.get("x-ratelimit-remaining") ||
    headers.get("X-RateLimit-Remaining");
  const dailyRemainingRaw =
    headers.get("x-ratelimit-requests-remaining") ||
    headers.get("X-RateLimit-Requests-Remaining");

  const minuteRemaining =
    minuteRemainingRaw !== null && minuteRemainingRaw !== ""
      ? Number(minuteRemainingRaw)
      : null;
  const dailyRemaining =
    dailyRemainingRaw !== null && dailyRemainingRaw !== ""
      ? Number(dailyRemainingRaw)
      : null;

  return {
    minuteRemaining: Number.isFinite(minuteRemaining) ? minuteRemaining : null,
    dailyRemaining: Number.isFinite(dailyRemaining) ? dailyRemaining : null
  };
}

function mergeRateInfo(current, incoming) {
  return {
    minuteRemaining:
      incoming.minuteRemaining !== null
        ? current.minuteRemaining === null
          ? incoming.minuteRemaining
          : Math.min(current.minuteRemaining, incoming.minuteRemaining)
        : current.minuteRemaining,
    dailyRemaining:
      incoming.dailyRemaining !== null
        ? current.dailyRemaining === null
          ? incoming.dailyRemaining
          : Math.min(current.dailyRemaining, incoming.dailyRemaining)
        : current.dailyRemaining
  };
}

function normalizeApiErrors(errors) {
  if (!errors) return [];
  if (Array.isArray(errors)) {
    return errors.map((e) => String(e || "").trim()).filter(Boolean);
  }
  if (typeof errors === "object") {
    return Object.entries(errors)
      .map(([k, v]) => `${k}: ${String(v || "").trim()}`)
      .filter((s) => s.trim() !== ":");
  }
  const single = String(errors).trim();
  return single ? [single] : [];
}

function classifyProviderError(detailList, httpStatus) {
  const joined = detailList.join(" | ").toLowerCase();

  if (httpStatus === 429 || /rate limit|too many requests|requests per minute/i.test(joined)) {
    return {
      code: "RATE_LIMIT",
      status: 429,
      message: "تم تجاوز حد الطلبات في الدقيقة لدى مزود API-Football. يُعاد المحاولة تلقائيًا."
    };
  }
  if (
    /daily|quota|limit exceeded|request limit|requests limit|plan/i.test(joined) &&
    !/minute/i.test(joined)
  ) {
    return {
      code: "QUOTA_EXCEEDED",
      status: 429,
      message: "تم استنفاد حصة الطلبات اليومية في حساب API-Football."
    };
  }
  if (httpStatus === 401 || httpStatus === 403 || /apikey|token|suspended|disabled|access denied/i.test(joined)) {
    return {
      code: "AUTH_ERROR",
      status: 502,
      message: "مشكلة في صلاحية مفتاح API-Football أو حالة الاشتراك."
    };
  }
  if (/html_response_/i.test(joined)) {
    return {
      code: "UPSTREAM_HTML",
      status: 502,
      message: "مزود البيانات أعاد صفحة HTML بدل JSON."
    };
  }
  if (/invalid_json_/i.test(joined)) {
    return {
      code: "INVALID_JSON",
      status: 502,
      message: "تعذر تحليل استجابة JSON القادمة من مزود API-Football."
    };
  }
  return {
    code: "API_ERROR",
    status: httpStatus >= 400 ? httpStatus : 502,
    message: detailList.length ? detailList.join(" | ") : "تعذر جلب المباريات من مزود البيانات."
  };
}

async function safeParseJson(res) {
  const rawText = await res.text();
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const trimmed = rawText.trim();
  const looksLikeHtml =
    contentType.includes("text/html") ||
    trimmed.startsWith("<!doctype") ||
    trimmed.startsWith("<html");

  if (looksLikeHtml) {
    const err = new Error(`HTML_RESPONSE_${res.status}`);
    err.code = "UPSTREAM_HTML";
    err.httpStatus = res.status;
    throw err;
  }

  try {
    return JSON.parse(rawText);
  } catch {
    const err = new Error(`INVALID_JSON_${res.status}`);
    err.code = "INVALID_JSON";
    err.httpStatus = res.status;
    throw err;
  }
}

async function fetchLeagueFixturesSequential(date, leagueId, key, rateState) {
  const cacheKey = `league:${date}:${leagueId}`;
  const now = Date.now();
  const cached = memoryCache.get(cacheKey);
  if (cached && now - cached.ts < CACHE_TTL_MS) {
    return { fixtures: cached.data, fromCache: true };
  }

  const endpoint = `https://v3.football.api-sports.io/fixtures?date=${encodeURIComponent(date)}&timezone=Asia%2FRiyadh&league=${leagueId}`;

  let attempt = 0;
  while (true) {
    const res = await fetch(endpoint, {
      headers: {
        "x-apisports-key": key,
        "Accept": "application/json"
      }
    });

    const headersRate = extractRateHeaders(res.headers);
    const updatedRate = mergeRateInfo(rateState.current, headersRate);
    rateState.current = updatedRate;

    const payload = await safeParseJson(res);
    const apiErrors = normalizeApiErrors(payload?.errors);

    if (res.status === 429 && attempt < MAX_RETRIES_ON_429) {
      attempt += 1;
      const retryAfterSec = Number(res.headers.get("retry-after"));
      const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(retryAfterSec * 1000, 4000)
        : 1500;
      await sleep(waitMs);
      continue;
    }

    if (!res.ok || apiErrors.length > 0) {
      const classified = classifyProviderError(apiErrors, res.status);
      const err = new Error(classified.message);
      err.code = classified.code;
      err.httpStatus = classified.status;
      err.providerErrors = apiErrors;
      throw err;
    }

    const fixtures = Array.isArray(payload?.response) ? payload.response : [];
    memoryCache.set(cacheKey, { ts: Date.now(), data: fixtures });
    return { fixtures, fromCache: false };
  }
}

function buildRateHeaders(rateInfo) {
  const out = {};
  if (rateInfo.minuteRemaining !== null) {
    out["X-RateLimit-Remaining"] = String(rateInfo.minuteRemaining);
    out["x-ratelimit-remaining"] = String(rateInfo.minuteRemaining);
  }
  if (rateInfo.dailyRemaining !== null) {
    out["x-ratelimit-requests-remaining"] = String(rateInfo.dailyRemaining);
  }
  return out;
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
    return jsonResponse(
      {
        error: "MISSING_API_KEY",
        message: "متغير البيئة API_FOOTBALL_KEY غير مضبوط في إعدادات Cloudflare Pages."
      },
      503
    );
  }

  const date =
    url.searchParams.get("date") ||
    new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Riyadh" });

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return jsonResponse(
      {
        error: "INVALID_DATE",
        message: "صيغة التاريخ غير صحيحة. استخدم YYYY-MM-DD."
      },
      400
    );
  }

  const leagueParam = (url.searchParams.get("league") || "all").toLowerCase();
  const bundleKey = `bundle:${date}:${leagueParam}`;
  const now = Date.now();

  const cachedBundle = memoryCache.get(bundleKey);
  if (cachedBundle && now - cachedBundle.ts < CACHE_TTL_MS) {
    return jsonResponse(
      {
        response: cachedBundle.data,
        results: cachedBundle.data.length,
        date,
        cached: true,
        rateLimit: cachedBundle.rateLimit || null
      },
      200,
      {
        "Cache-Control": "public, max-age=60, s-maxage=600, stale-while-revalidate=300",
        "X-Cache": "HIT",
        ...buildRateHeaders(cachedBundle.rateLimit || { minuteRemaining: null, dailyRemaining: null })
      }
    );
  }

  if (inFlightRequests.has(bundleKey)) {
    const shared = await inFlightRequests.get(bundleKey);
    return jsonResponse(
      {
        response: shared.response,
        results: shared.response.length,
        date,
        cached: true,
        deduped: true,
        rateLimit: shared.rateLimit || null
      },
      200,
      {
        "Cache-Control": "public, max-age=60, s-maxage=600, stale-while-revalidate=300",
        "X-Cache": "COALESCED",
        ...buildRateHeaders(shared.rateLimit || { minuteRemaining: null, dailyRemaining: null })
      }
    );
  }

  const task = (async () => {
    const targetIds = LEAGUE_IDS[leagueParam] || Object.values(LEAGUE_IDS).flat();
    const rateState = { current: { minuteRemaining: null, dailyRemaining: null } };
    const merged = [];
    const partialErrors = [];
    let liveFetchedCount = 0;

    for (let i = 0; i < targetIds.length; i += 1) {
      const leagueId = targetIds[i];
      try {
        const result = await fetchLeagueFixturesSequential(date, leagueId, key, rateState);
        merged.push(...result.fixtures);
        if (!result.fromCache) {
          liveFetchedCount += 1;
          if (i < targetIds.length - 1) {
            await sleep(REQUEST_SPACING_MS);
          }
        }
      } catch (err) {
        const staleLeague = memoryCache.get(`league:${date}:${leagueId}`);
        if (staleLeague && Date.now() - staleLeague.ts < STALE_CACHE_TTL_MS) {
          merged.push(...staleLeague.data);
          partialErrors.push({
            leagueId,
            code: err?.code || "API_ERROR",
            message: err?.message || "تعذر التحديث الفوري للبطولة، تم استخدام كاش سابق.",
            stale: true
          });
        } else {
          partialErrors.push({
            leagueId,
            code: err?.code || "API_ERROR",
            message: err?.message || "تعذر جلب البطولة.",
            providerErrors: err?.providerErrors || []
          });
        }
      }
    }

    if (merged.length === 0 && partialErrors.length > 0) {
      const primary = partialErrors[0];
      const err = new Error(primary.message);
      err.code = primary.code;
      err.httpStatus = primary.code === "RATE_LIMIT" || primary.code === "QUOTA_EXCEEDED" ? 429 : 502;
      err.details = partialErrors;
      err.rateLimit = rateState.current;
      throw err;
    }

    const payload = {
      response: merged,
      results: merged.length,
      date,
      cached: liveFetchedCount === 0,
      rateLimit: rateState.current,
      partialErrors: partialErrors.length ? partialErrors : undefined
    };

    memoryCache.set(bundleKey, {
      ts: Date.now(),
      data: merged,
      rateLimit: rateState.current
    });

    return payload;
  })();

  inFlightRequests.set(bundleKey, task);

  try {
    const result = await task;
    return jsonResponse(result, 200, {
      "Cache-Control": "public, max-age=60, s-maxage=600, stale-while-revalidate=300",
      "X-Cache": result.cached ? "HIT" : "MISS",
      ...buildRateHeaders(result.rateLimit || { minuteRemaining: null, dailyRemaining: null })
    });
  } catch (err) {
    const rateInfo = err?.rateLimit || { minuteRemaining: null, dailyRemaining: null };
    if (cachedBundle && now - cachedBundle.ts < STALE_CACHE_TTL_MS) {
      return jsonResponse(
        {
          response: cachedBundle.data,
          results: cachedBundle.data.length,
          date,
          stale: true,
          error: err?.code || "API_ERROR",
          warning: err?.message || "تم عرض آخر بيانات محفوظة مؤقتًا.",
          rateLimit: rateInfo
        },
        200,
        {
          "X-Cache": "STALE",
          ...buildRateHeaders(rateInfo)
        }
      );
    }

    return jsonResponse(
      {
        error: err?.code || "API_ERROR",
        message: err?.message || "تعذر جلب المباريات من مزود البيانات.",
        details: err?.details || undefined,
        rateLimit: rateInfo
      },
      err?.httpStatus || 502,
      buildRateHeaders(rateInfo)
    );
  } finally {
    inFlightRequests.delete(bundleKey);
  }
}
