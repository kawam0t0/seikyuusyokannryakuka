"use client";

import { useEffect, useState } from "react";
import { fetchSquareSyncStatus } from "@/app/actions";

// キャッシュレス売上の自動取り込み状況（Square → CASHLESS シート、毎日深夜3時）
export function SquareSyncStatus() {
  const [status, setStatus] = useState<{ at: string; result: string } | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    fetchSquareSyncStatus()
      .then(setStatus)
      .catch(() => setStatus(null))
      .finally(() => setLoaded(true));
  }, []);

  const isError = status?.result.startsWith("エラー");
  return (
    <div
      className={`rounded-lg border px-4 py-3 text-xs ${
        isError ? "border-red-200 bg-red-50 text-red-700" : "border-border bg-card text-muted-foreground"
      }`}
    >
      <span className="font-semibold text-foreground">キャッシュレス売上</span>
      ：Squareから毎日深夜3時に自動で取り込みます（前日分まで反映）。
      {loaded && (status ? <span className="ml-1">最終取り込み {status.at}（{status.result}）</span> : <span className="ml-1">まだ取り込み履歴がありません。</span>)}
    </div>
  );
}
