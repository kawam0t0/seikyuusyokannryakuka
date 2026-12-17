// --------------------------------------------------------
// Square → CASHLESS シート 自動取り込み（サーバー専用）
// 環境変数: SQUARE_ACCESS_TOKEN（本番用アクセストークン）
//
// 取り込む対象: 店頭のキャッシュレス決済（カード・電子マネー・QR）
// 除外: 現金（CASH）、外部決済（EXTERNAL）、請求書払い（サブスク＝MEMBERで計上済み）
// 返金: 返金日の行として、マイナス金額で取り込む
//
// CASHLESS シートの列
//   A=日付(YYYY/MM/DD) B=売上(決済額・税込) C=商品名 D=店舗名 E=決済方法 F=決済ID(重複防止)
//   G=決済手数料 H=純額(B−G)  ※手数料がまだ確定していない行は G・H が空欄（翌晩以降に埋まる）
// --------------------------------------------------------
import { getSheetsClient, SPREADSHEET_ID } from "@/lib/google-sheets";

const SQUARE_BASE = "https://connect.squareup.com/v2";
const SQUARE_VERSION = "2025-10-16";
const SHEET = "CASHLESS";
const LOG_SHEET = "SQUARE_SYNC";

/** この日以降は自動取り込みのデータだけにする（CSVで入れた行は取り込み時に削除） */
export const AUTO_SYNC_START = "2026-12-01";

type Money = { amount?: number };
type Payment = {
  id: string;
  created_at: string;
  status: string;
  source_type?: string;
  total_money?: Money;
  processing_fee?: { amount_money?: Money }[];
  location_id: string;
  order_id?: string;
  card_details?: { card?: { card_brand?: string } };
  wallet_details?: { brand?: string };
  application_details?: { square_product?: string };
};
type Refund = {
  id: string;
  created_at: string;
  status: string;
  payment_id: string;
  amount_money?: Money;
  processing_fee?: { amount_money?: Money }[];
  location_id: string;
};

/** 手数料の合計（未確定なら null）。返金の場合は戻ってくる手数料がマイナスで入る */
function feeOf(fees?: { amount_money?: Money }[]): number | null {
  if (!fees || fees.length === 0) return null;
  return fees.reduce((s, f) => s + (f.amount_money?.amount ?? 0), 0);
}
type Location = { id: string; name: string; status: string };
type Order = { id: string; line_items?: { name?: string; variation_name?: string; quantity?: string }[] };

async function sq<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const token = process.env.SQUARE_ACCESS_TOKEN;
  if (!token) throw new Error("SQUARE_ACCESS_TOKEN が環境変数に設定されていません");
  const res = await fetch(`${SQUARE_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Square APIエラー (${res.status}) ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

// ---- 日付（日本時間） ----
/** "2026-12-15" の日本時間 0:00〜24:00 を UTC の ISO 文字列で返す */
function jstDayRange(day: string): { begin: string; end: string } {
  const begin = new Date(`${day}T00:00:00+09:00`);
  const end = new Date(begin.getTime() + 24 * 60 * 60 * 1000);
  return { begin: begin.toISOString(), end: end.toISOString() };
}
/** ISO日時 → 日本時間の "YYYY/MM/DD" */
function toJstDate(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 9 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}`;
}
/** 日本時間で n 日前の "YYYY-MM-DD" */
export function jstDaysAgo(n: number): string {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000 - n * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}
export function dayList(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = new Date(`${from}T00:00:00Z`); t <= new Date(`${to}T00:00:00Z`); t = new Date(t.getTime() + 86400000)) {
    out.push(t.toISOString().slice(0, 10));
    if (out.length > 62) throw new Error("一度に取り込めるのは62日分までです");
  }
  return out;
}

// ---- 決済方法の表示名 ----
const CARD_BRANDS: Record<string, string> = {
  VISA: "VISA",
  MASTERCARD: "Mastercard",
  JCB: "JCB",
  AMERICAN_EXPRESS: "American Express",
  DISCOVER: "Discover",
  DISCOVER_DINERS: "Diners Club",
  CHINA_UNIONPAY: "銀聯",
  INTERAC: "Interac",
  EFTPOS: "eftpos",
  FELICA: "電子マネー",
  FELICA_ID: "iD",
  FELICA_QUICPAY: "QUICPay",
  FELICA_TRANSPORTATION_GROUP: "交通系IC",
  FELICA_TRANSPORTATION: "交通系IC",
  SQUARE_GIFT_CARD: "Squareギフトカード",
  SQUARE_CAPITAL_CARD: "Square Capital",
  EBT: "EBT",
};
const WALLET_BRANDS: Record<string, string> = {
  PAYPAY: "PayPay",
  RAKUTEN_PAY: "楽天ペイ",
  AU_PAY: "au PAY",
  D_BARAI: "d払い",
  MERPAY: "メルペイ",
  LINE_PAY: "LINE Pay",
  ALIPAY: "Alipay+",
  WECHAT_PAY: "WeChat Pay",
  CASH_APP: "Cash App",
};
function methodLabel(p: Payment): string {
  if (p.source_type === "CARD") {
    const b = p.card_details?.card?.card_brand ?? "";
    return CARD_BRANDS[b] ?? (b || "カード");
  }
  if (p.source_type === "WALLET") {
    const b = p.wallet_details?.brand ?? "";
    return WALLET_BRANDS[b] ?? (b || "QR・ウォレット");
  }
  return p.source_type ?? "不明";
}

/** 取り込み対象（店頭のキャッシュレス決済）か */
function isTarget(p: Payment): boolean {
  if (p.status !== "COMPLETED") return false;
  if (p.source_type === "CASH" || p.source_type === "EXTERNAL") return false;
  if (p.application_details?.square_product === "INVOICES") return false; // サブスクの請求書払い
  return (p.total_money?.amount ?? 0) > 0;
}

// ---- Square から1日分を取得 ----
async function listAll<T>(path: string, key: string): Promise<T[]> {
  const out: T[] = [];
  let cursor = "";
  for (let i = 0; i < 100; i++) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await sq<Record<string, unknown>>("GET", `${path}${cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ""}`);
    out.push(...((res[key] as T[]) ?? []));
    cursor = (res.cursor as string) ?? "";
    if (!cursor) break;
  }
  return out;
}

async function orderNames(locationId: string, orderIds: string[]): Promise<Record<string, string>> {
  const names: Record<string, string> = {};
  for (let i = 0; i < orderIds.length; i += 100) {
    const res = await sq<{ orders?: Order[] }>("POST", "/orders/batch-retrieve", {
      location_id: locationId,
      order_ids: orderIds.slice(i, i + 100),
    });
    for (const o of res.orders ?? []) {
      names[o.id] = (o.line_items ?? [])
        .map((li) => {
          const n = [li.name, li.variation_name && li.variation_name !== "通常" ? li.variation_name : ""].filter(Boolean).join(" ");
          const q = li.quantity && li.quantity !== "1" ? ` ×${li.quantity}` : "";
          return n + q;
        })
        .filter(Boolean)
        .join("、");
    }
  }
  return names;
}

/** [日付, 売上, 商品名, 店舗名, 決済方法, 決済ID, 手数料, 純額]（手数料未確定なら手数料・純額は ""） */
export type CashlessRow = [string, number, string, string, string, string, number | "", number | ""];

function withFee(gross: number, fee: number | null): [number | "", number | ""] {
  return fee === null ? ["", ""] : [fee, gross - fee];
}

/** 1店舗分：期間内の決済と返金を取得 */
async function fetchLocation(loc: Location, begin: string, end: string): Promise<CashlessRow[]> {
  const rows: CashlessRow[] = [];
  const q = `location_id=${loc.id}&begin_time=${encodeURIComponent(begin)}&end_time=${encodeURIComponent(end)}&limit=100`;
  const [allPayments, allRefunds] = await Promise.all([
    listAll<Payment>(`/payments?${q}`, "payments"),
    listAll<Refund>(`/refunds?${q}&status=COMPLETED`, "refunds"),
  ]);
  const payments = allPayments.filter(isTarget);
  const names = await orderNames(loc.id, payments.map((p) => p.order_id).filter((x): x is string => !!x));
  for (const p of payments) {
    const gross = p.total_money?.amount ?? 0;
    rows.push([
      toJstDate(p.created_at),
      gross,
      (p.order_id && names[p.order_id]) || "",
      loc.name,
      methodLabel(p),
      p.id,
      ...withFee(gross, feeOf(p.processing_fee)),
    ]);
  }

  // 返金（返金日の行としてマイナスで計上）
  for (const r of allRefunds.filter((x) => x.status === "COMPLETED")) {
    const { payment } = await sq<{ payment: Payment }>("GET", `/payments/${r.payment_id}`);
    if (!payment || payment.source_type === "CASH" || payment.source_type === "EXTERNAL") continue;
    if (payment.application_details?.square_product === "INVOICES") continue;
    const nm = payment.order_id ? (await orderNames(loc.id, [payment.order_id]))[payment.order_id] ?? "" : "";
    const gross = -(r.amount_money?.amount ?? 0);
    rows.push([
      toJstDate(r.created_at),
      gross,
      `返金${nm ? `（${nm}）` : ""}`,
      loc.name,
      methodLabel(payment),
      `refund:${r.id}`,
      ...withFee(gross, feeOf(r.processing_fee)),
    ]);
  }
  return rows;
}

/** 期間（日本時間 from〜to の日付）の取り込み対象をまとめて取得。店舗ごとに並列で取りに行く */
export async function fetchSquareCashless(fromDay: string, toDay: string): Promise<CashlessRow[]> {
  const begin = jstDayRange(fromDay).begin;
  const end = jstDayRange(toDay).end;
  const locs = await sq<{ locations?: Location[] }>("GET", "/locations");
  const results = await Promise.all((locs.locations ?? []).map((loc) => fetchLocation(loc, begin, end)));
  return results.flat();
}

// ---- シートへ反映 ----
/**
 * 指定日の分を CASHLESS シートへ反映する
 * - 決済IDが既にある行は追加しない（何度実行しても重複しない）
 * - AUTO_SYNC_START 以降の日付で、決済IDの無い行（CSVで取り込んだ行）は削除する
 */
export async function syncDays(days: string[]): Promise<{ added: number; removedCsv: number; feeUpdated: number }> {
  const sheets = getSheetsClient();
  const sorted = [...days].sort();
  const fetched = await fetchSquareCashless(sorted[0], sorted[sorted.length - 1]);

  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET}!A2:H` });
  const existing = res.data.values ?? [];
  const existingIds = new Set(existing.map((r) => String(r[5] ?? "")).filter(Boolean));

  // 取り込み済みの行で、手数料がまだ空欄のものを埋める（手数料は決済の数時間後に確定するため）
  const fetchedById = new Map(fetched.map((r) => [r[5], r]));
  const feeUpdates: { range: string; values: (number | "")[][] }[] = [];
  existing.forEach((r, i) => {
    const id = String(r[5] ?? "");
    if (!id || String(r[6] ?? "") !== "") return;
    const f = fetchedById.get(id);
    if (f && f[6] !== "") feeUpdates.push({ range: `${SHEET}!G${i + 2}:H${i + 2}`, values: [[f[6], f[7]]] });
  });
  if (feeUpdates.length > 0) {
    for (let i = 0; i < feeUpdates.length; i += 500) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: SPREADSHEET_ID,
        requestBody: { valueInputOption: "RAW", data: feeUpdates.slice(i, i + 500) },
      });
    }
  }

  // CSV由来の行（F列が空）のうち、対象日のものを削除
  const targetDates = new Set(days.filter((d) => d >= AUTO_SYNC_START).map((d) => d.replace(/-/g, "/")));
  const normDate = (s: string) => {
    const m = String(s).trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
    return m ? `${m[1]}/${m[2].padStart(2, "0")}/${m[3].padStart(2, "0")}` : "";
  };
  const deleteIdx: number[] = [];
  existing.forEach((r, i) => {
    if (!String(r[5] ?? "") && targetDates.has(normDate(String(r[0] ?? "")))) deleteIdx.push(i + 1); // 0始まり行番号（ヘッダー分+1）
  });
  if (deleteIdx.length > 0) {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
    const sheetId = meta.data.sheets?.find((s) => s.properties?.title === SHEET)?.properties?.sheetId;
    if (sheetId === undefined || sheetId === null) throw new Error("CASHLESSシートが見つかりません");
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: {
        requests: deleteIdx
          .sort((a, b) => b - a)
          .map((idx) => ({ deleteDimension: { range: { sheetId, dimension: "ROWS", startIndex: idx, endIndex: idx + 1 } } })),
      },
    });
  }

  const toAdd = fetched.filter((r) => !existingIds.has(r[5]));
  if (toAdd.length > 0) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SHEET}!A:H`,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: toAdd },
    });
  }
  return { added: toAdd.length, removedCsv: deleteIdx.length, feeUpdated: feeUpdates.length };
}

/** 最終取り込み結果を SQUARE_SYNC シートに記録 */
export async function writeSyncLog(summary: string) {
  const sheets = getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  if (!meta.data.sheets?.some((s) => s.properties?.title === LOG_SHEET)) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: LOG_SHEET } } }] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: `${LOG_SHEET}!A1:B1`,
      valueInputOption: "RAW",
      requestBody: { values: [["最終取り込み日時", "結果"]] },
    });
  }
  const now = new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `${LOG_SHEET}!A2:B2`,
    valueInputOption: "RAW",
    requestBody: { values: [[now, summary]] },
  });
}

export async function readSyncLog(): Promise<{ at: string; result: string } | null> {
  try {
    const res = await getSheetsClient().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${LOG_SHEET}!A2:B2` });
    const r = res.data.values?.[0];
    return r ? { at: String(r[0] ?? ""), result: String(r[1] ?? "") } : null;
  } catch {
    return null;
  }
}
