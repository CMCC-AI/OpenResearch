import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { Spinner } from "../components/ui";

const PaperDetailWorkspace = lazy(
  () => import("../product/literature/PaperDetailWorkspace"),
);

export interface LiteraturePaperSearch {
  tab?: "paper" | "blog";
  page?: number;
  title?: string;
  abstract?: string;
}

export const Route = createFileRoute("/literature/$paperId")({
  validateSearch: (search: Record<string, unknown>): LiteraturePaperSearch => {
    const tab = search.tab === "blog" || search.tab === "paper" ? search.tab : undefined;
    const rawPage = Number(search.page);
    const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : undefined;
    const title = typeof search.title === "string" && search.title.trim() ? search.title.slice(0, 300) : undefined;
    const abstract = typeof search.abstract === "string" && search.abstract.trim() ? search.abstract.slice(0, 1200) : undefined;
    return {
      ...(tab ? { tab } : {}),
      ...(page ? { page } : {}),
      ...(title ? { title } : {}),
      ...(abstract ? { abstract } : {}),
    };
  },
  component: Page,
});

function Page() {
  const { paperId } = Route.useParams();
  const { tab, page, title, abstract } = Route.useSearch();
  return (
    <Suspense
      fallback={
        <main className="flex h-full items-center justify-center bg-background">
          <Spinner />
        </main>
      }
    >
      <PaperDetailWorkspace
        paperId={paperId}
        initialTab={tab}
        initialPage={page}
        titleHint={title}
        abstractHint={abstract}
      />
    </Suspense>
  );
}
