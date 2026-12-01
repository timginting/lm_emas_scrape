const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

puppeteer.use(StealthPlugin());

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const SELL_FILE = path.join(DATA_DIR, "antam_sell.json");
const BUYBACK_FILE = path.join(DATA_DIR, "antam_buyback.json");

// Since late 2026 logammulia.com is a Nuxt app. The "Grafik Harga" chart on
// /harga-emas loads its data from api.logammulia.com; requests are signed and
// responses encrypted, so we call the API through the site's own client
// (window.$nuxt.$api), which handles both.
//   Harga Beli (customer buys = ANTAM selling price) -> getBuyIndividualPgold
//   Harga Jual (customer sells = buyback price)      -> getSellIndividualPgold
// Prices are for 1 gr at Butik Emas ANTAM Jakarta Ekspedisi.
const SOURCE_PAGE = "https://logammulia.com/harga-emas";
const API_PATH = "/miscservice/commodity-v2";
const SELL_ENDPOINT = "getBuyIndividualPgold";
const BUYBACK_ENDPOINT = "getSellIndividualPgold";

const DAY_MS = 24 * 60 * 60 * 1000;
const OVERLAP_DAYS = 7; // re-fetch the last week to pick up late corrections
const CHUNK_DAYS = 90; // the site's chart offers up to 6 months per query
const DEFAULT_START = "2026-09-01"; // used only when no history file exists

function jakartaDate(timestamp) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(Number(timestamp)));
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function loadJson(file) {
  if (!fs.existsSync(file)) return [];
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Tidak dapat membaca ${path.basename(file)}: ${error.message}`);
  }
}

function normalize(records) {
  return records.filter(
    (record) =>
      Array.isArray(record) &&
      record.length === 2 &&
      Number.isFinite(Number(record[0])) &&
      Number.isFinite(Number(record[1]))
  );
}

function mergeHistory(existing, incoming) {
  const byDateAndPrice = new Map();
  for (const [timestamp, price] of normalize([...existing, ...incoming])) {
    const key = `${jakartaDate(timestamp)}-${Number(price)}`;
    byDateAndPrice.set(key, [Number(timestamp), Number(price)]);
  }
  return [...byDateAndPrice.values()].sort((a, b) => a[0] - b[0]);
}

function startDateFor(history) {
  const records = normalize(history);
  if (!records.length) return DEFAULT_START;
  const last = Math.max(...records.map((record) => Number(record[0])));
  return jakartaDate(last - OVERLAP_DAYS * DAY_MS);
}

function dateRanges(start, end) {
  const ranges = [];
  let cursor = new Date(`${start}T00:00:00Z`).getTime();
  const stop = new Date(`${end}T00:00:00Z`).getTime();
  while (cursor <= stop) {
    const chunkEnd = Math.min(cursor + (CHUNK_DAYS - 1) * DAY_MS, stop);
    ranges.push([new Date(cursor).toISOString().slice(0, 10), new Date(chunkEnd).toISOString().slice(0, 10)]);
    cursor = chunkEnd + DAY_MS;
  }
  return ranges;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callApi(page, endpoint, startDate, endDate) {
  const url = `${API_PATH}/${endpoint}?startDate=${startDate}&endDate=${endDate}`;
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const response = await page.evaluate(async (target) => {
      try {
        const result = await window.$nuxt.$api.post(target);
        return { ok: true, body: result && result.data !== undefined ? result.data : result };
      } catch (error) {
        return { ok: false, error: `${error.message} (HTTP ${error.response ? error.response.status : "?"})` };
      }
    }, url);

    if (response.ok && response.body && response.body.code === "00" && Array.isArray(response.body.result)) {
      return response.body.result
        .filter((row) => Number.isFinite(Number(row.timeMillis)) && Number.isFinite(Number(row.price)))
        .map((row) => [Number(row.timeMillis), Number(row.price)]);
    }
    lastError = response.ok ? `respons tidak terduga: ${JSON.stringify(response.body).slice(0, 200)}` : response.error;
    await sleep(2000 * attempt);
  }
  throw new Error(`${endpoint} ${startDate}..${endDate} gagal: ${lastError}`);
}

async function fetchSeries(page, endpoint, startDate, endDate) {
  const rows = [];
  for (const [from, to] of dateRanges(startDate, endDate)) {
    rows.push(...(await callApi(page, endpoint, from, to)));
    await sleep(1000);
  }
  return rows;
}

async function scrape() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const existingSell = loadJson(SELL_FILE);
  const existingBuyback = loadJson(BUYBACK_FILE);
  const today = jakartaDate(Date.now());

  const browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1365, height: 768 });
    await page.goto(SOURCE_PAGE, { waitUntil: "networkidle2", timeout: 120000 });

    if ((await page.url()).includes("captcha")) {
      throw new Error("Logam Mulia meminta verifikasi CAPTCHA. Coba jalankan kembali nanti.");
    }

    await page
      .waitForFunction(() => window.$nuxt && window.$nuxt.$api, { timeout: 30000 })
      .catch(() => {
        throw new Error("Klien API Logam Mulia (window.$nuxt.$api) tidak ditemukan. Struktur situs mungkin berubah lagi.");
      });

    const sellStart = startDateFor(existingSell);
    const buybackStart = startDateFor(existingBuyback);
    console.log(`Mengambil harga jual ${sellStart}..${today} dan buyback ${buybackStart}..${today}`);

    const sellData = await fetchSeries(page, SELL_ENDPOINT, sellStart, today);
    const buybackData = await fetchSeries(page, BUYBACK_ENDPOINT, buybackStart, today);
    if (!sellData.length && !buybackData.length) {
      throw new Error("API tidak mengembalikan data harga.");
    }

    const sellHistory = mergeHistory(existingSell, sellData);
    const buybackHistory = mergeHistory(existingBuyback, buybackData);
    fs.writeFileSync(SELL_FILE, JSON.stringify(sellHistory, null, 2));
    fs.writeFileSync(BUYBACK_FILE, JSON.stringify(buybackHistory, null, 2));

    const lastSell = sellHistory[sellHistory.length - 1];
    console.log(
      `Berhasil menyimpan ${sellHistory.length} harga jual dan ${buybackHistory.length} harga buyback ` +
        `(terakhir ${jakartaDate(lastSell[0])}: Rp${lastSell[1].toLocaleString("id-ID")}).`
    );
  } finally {
    await browser.close();
  }
}

scrape().catch((error) => {
  console.error(`Scraper gagal: ${error.message}`);
  process.exitCode = 1;
});
