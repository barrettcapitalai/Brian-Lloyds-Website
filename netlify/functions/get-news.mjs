import { getStore } from "@netlify/blobs";

/**
 * get-news — self-refreshing news endpoint (no API key needed)
 * ---------------------------------------------------------------------------
 * Pulls the latest headlines about the athlete from Google News (free, keyless)
 * and caches them in Netlify Blobs. The website reads only from the cache.
 * Same pattern as get-stats. Does NOT touch your CFBD quota.
 *
 * Google News search is fuzzy: a query for "Brian Lloyd" Georgetown can return
 * unrelated stories. Items are kept only when the headline names Brian Lloyd
 * and includes athlete context (team, school, football, etc.).
 *
 * To reuse for another athlete: change PLAYER, TEAM, CONTEXT_TERMS, and KEY
 * so each athlete caches separately.
 * ---------------------------------------------------------------------------
 */

const PLAYER = "Brian Lloyd";
const TEAM = "Georgetown";
const STORE = "athlete-news";
// v2: ignore the old unfiltered cache that mixed in unrelated headlines.
const KEY = "brian-lloyd-v2";
const MAX_AGE_MS = 3 * 60 * 60 * 1000; // refresh at most every 3 hours
const MAX_ITEMS = 5;
const CONTEXT_TERMS = [
  "georgetown",
  "hoyas",
  "hoya",
  "westview",
  "patriot league",
  "football",
  "defensive",
  "maxpreps",
];
const EXCLUDE_TERMS = ["obituary", "obit", "funeral", "died", "death"];

function googleNewsUrl(query) {
  const q = encodeURIComponent(query);
  return `https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`;
}

function decode(s) {
  return s
    .replace(/<!\[CDATA\[/g, "")
    .replace(/\]\]>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function parseItems(xml) {
  const blocks = xml.split("<item>").slice(1);
  return blocks.map((b) => {
    const grab = (tag) => {
      const m = b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
      return m ? decode(m[1]) : "";
    };
    let title = grab("title");
    const link = grab("link");
    const pubDate = grab("pubDate");
    const publisher = grab("source");
    const description = grab("description");
    // Google sometimes appends " - Publisher" to the title; trim it if so.
    if (publisher && title.endsWith(` - ${publisher}`)) {
      title = title.slice(0, -(publisher.length + 3));
    }
    return { title, link, pubDate, publisher, description };
  });
}

function fmtDate(pubDate) {
  const d = new Date(pubDate);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function normalize(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/['’]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function isRelevant(item) {
  const haystack = normalize(`${item.title || ""} ${item.description || ""} ${item.source || ""}`);
  const player = normalize(PLAYER);
  if (!haystack.includes(player)) return false;
  if (EXCLUDE_TERMS.some((term) => haystack.includes(term))) return false;
  return CONTEXT_TERMS.some((term) => haystack.includes(term));
}

function relevantItems(items) {
  return (items || []).filter(isRelevant).slice(0, MAX_ITEMS);
}

async function fetchFresh() {
  // intitle keeps Google from filling the feed with loosely related team news.
  const url = googleNewsUrl(`intitle:"${PLAYER}" (${TEAM} OR Hoyas OR Westview)`);
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; AthleteSite/1.0)" },
  });
  if (!res.ok) throw new Error(`Google News → ${res.status}`);
  const xml = await res.text();

  const items = relevantItems(
    parseItems(xml)
      .filter((it) => it.title && it.link)
      .map((it) => ({
        tag: "News",
        title: it.title,
        source: it.publisher || "News",
        date: fmtDate(it.pubDate),
        url: it.link,
        description: it.description,
      }))
  ).map(({ description, ...it }) => it);

  return { updatedAt: new Date().toISOString(), items };
}

function json(items) {
  return new Response(JSON.stringify(items), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=600, s-maxage=600",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

export default async function handler() {
  const store = getStore(STORE);

  let cached = null;
  try {
    cached = await store.get(KEY, { type: "json" });
  } catch {
    /* cache empty */
  }

  const cachedItems = relevantItems(cached?.items);
  const isFresh =
    cached?.updatedAt && Date.now() - new Date(cached.updatedAt).getTime() < MAX_AGE_MS;
  if (cachedItems.length && isFresh) return json(cachedItems);

  try {
    const payload = await fetchFresh();
    if (payload.items.length) {
      await store.setJSON(KEY, payload);
      return json(payload.items);
    }
    // Cache an empty relevant set so we do not keep serving stale unrelated news.
    await store.setJSON(KEY, { updatedAt: payload.updatedAt, items: [] });
    return json([]);
  } catch (err) {
    console.error("News refresh failed:", err.message);
    return json(cachedItems);
  }
}
