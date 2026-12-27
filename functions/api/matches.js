const CACHE_TTL_MS = 10 * 60 * 1000;
const memoryCache = new Map();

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

async function safeParseJson(res) {
  const rawText = await res.text();
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const trimmed = rawText.trim();
  const looksLikeHtml =
    contentType.includes("text/html") ||
    trimmed.startsWith("<!doctype") ||
    trimmed.startsWith("<html");

  if (looksLikeHtml) {
    throw new Error(`HTML_RESPONSE_${res.status}`);
  }

  try {
    return JSON.parse(rawText);
  } catch {
    throw new Error(`INVALID_JSON_${res.status}`);
  }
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
  const cacheKey = `${date}:${leagueParam}`;
  const cached = memoryCache.get(cacheKey);
  const now = Date.now();

  if (cached && now - cached.ts < CACHE_TTL_MS) {
    return jsonResponse(
      {
        response: cached.response,
        results: cached.response.length,
        date,
        cached: true
      },
      200,
      {
        "Cache-Control": "public, max-age=60, s-maxage=600, stale-while-revalidate=300",
        "X-Cache": "HIT"
      }
    );
  }

  try {
    const targetIds = LEAGUE_IDS[leagueParam] || Object.values(LEAGUE_IDS).flat();
    const baseUrl = `https://v3.football.api-sports.io/fixtures?date=${encodeURIComponent(date)}&timezone=Asia%2FRiyadh`;

    const responses = await Promise.all(
      targetIds.map(async (id) => {
        const res = await fetch(`${baseUrl}&league=${id}`, {
          headers: {
            "x-apisports-key": key,
            "Accept": "application/json"
          }
        });

        const payload = await safeParseJson(res);

        if (!res.ok) {
          throw new Error(`API_HTTP_${res.status}`);
        }
        if (payload?.errors && typeof payload.errors === "object" && Object.keys(payload.errors).length) {
          const errMsg = Object.values(payload.errors).join(" | ");
          throw new Error(`API_ERROR: ${errMsg}`);
        }
        return Array.isArray(payload?.response) ? payload.response : [];
      })
    );

    const merged = responses.flat();
    memoryCache.set(cacheKey, { ts: now, response: merged });

    return jsonResponse(
      {
        response: merged,
        results: merged.length,
        date,
        cached: false
      },
      200,
      {
        "Cache-Control": "public, max-age=60, s-maxage=600, stale-while-revalidate=300",
        "X-Cache": "MISS"
      }
    );
  } catch (err) {
    if (cached && Array.isArray(cached.response)) {
      return jsonResponse(
        {
          response: cached.response,
          results: cached.response.length,
          date,
          stale: true,
          warning: "تعذر الاتصال الفوري بالمزود، تم عرض آخر بيانات محفوظة."
        },
        200,
        { "X-Cache": "STALE" }
      );
    }

    const msg = String(err?.message || "");
    const isHtml = msg.startsWith("HTML_RESPONSE_");
    const isRateLimit = /rate|limit|quota|429/i.test(msg);

    return jsonResponse(
      {
        error: isHtml ? "UPSTREAM_HTML" : isRateLimit ? "RATE_LIMIT" : "UPSTREAM_ERROR",
        message: isHtml
          ? "مزود البيانات أو الخادم أعاد صفحة HTML بدل JSON. تحقق من إعدادات Cloudflare Pages Functions أو حالة المزود."
          : isRateLimit
          ? "تم الوصول إلى حد طلبات API المسموح حاليًا. يُعاد المحاولة تلقائيًا."
          : "تعذر جلب المباريات من مزود البيانات حاليًا."
      },
      isRateLimit ? 429 : 502
    );
  }
}
