import { createFileRoute } from "@tanstack/react-router";
import { DisciplinesPage } from "../product/DisciplinesPage";

export const Route = createFileRoute("/disciplines")({ component: DisciplinesPage });
