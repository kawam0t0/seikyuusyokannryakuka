import { NextRequest, NextResponse } from "next/server";
import { dayList, jstDaysAgo, syncDays, writeSyncLog } from "@/lib/square-sync";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

// Square のキャッシュレス決済を CASHLESS シートへ取り込む
// - 毎日深夜に Vercel Cron から呼ばれる（直近3日分を取り込み直す。重複はしない）
// - 手動で期間を指定する場合: /api/cron/square-cashless?key=<CRON_SECRET>&from=2026-12-01&to=2026-12-16
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const auth = req.headers.get("authorization");
  const key = req.nextUrl.searchParams.get("key");
  if (!secret || (auth !== `Bearer ${secret}` && key !== secret)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const from = req.nextUrl.searchParams.get("from");
  const to = req.nextUrl.searchParams.get("to");
  const isDate = (s: string | null) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
  try {
    const days = isDate(from) ? dayList(from!, isDate(to) ? to! : jstDaysAgo(1)) : [jstDaysAgo(3), jstDaysAgo(2), jstDaysAgo(1)];
    const r = await syncDays(days);
    const summary = `${days[0]}〜${days[days.length - 1]}：${r.added}件追加${r.feeUpdated ? `／手数料${r.feeUpdated}件を反映` : ""}${r.removedCsv ? `／CSV由来${r.removedCsv}件を削除` : ""}`;
    await writeSyncLog(summary);
    return NextResponse.json({ ok: true, summary });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await writeSyncLog(`エラー：${msg.slice(0, 200)}`).catch(() => {});
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
