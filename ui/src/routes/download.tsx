import { lazy, Suspense } from "react";
import { createFileRoute } from "@tanstack/react-router";

const DownloadPage = lazy(() =>
  import("../product/DownloadPage").then((module) => ({
    default: module.DownloadPage,
  })),
);

export const Route = createFileRoute("/download")({
  component: DownloadRoute,
});

function DownloadRoute() {
  return (
    <Suspense
      fallback={
        <div role="status" className="flex h-full items-center justify-center text-sm text-subtext">
          正在加载下载中心…
        </div>
      }
    >
      <DownloadPage />
    </Suspense>
  );
}
