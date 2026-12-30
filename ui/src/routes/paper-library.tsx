import { createFileRoute } from "@tanstack/react-router";
import { PaperLibraryPage } from "../product/PaperLibraryPage";

export const Route = createFileRoute("/paper-library")({ component: PaperLibraryPage });
