import { appBasePath } from "./appBasePath";
import { queryClient } from "./queries/client";
import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
import { RouteFailure, RouteNotFound, RoutePending } from "./routeFallbacks";

export const router = createRouter({
  routeTree,
  basepath: appBasePath || "/",
  context: { queryClient },
  trailingSlash: "never",
  defaultPendingComponent: RoutePending,
  defaultErrorComponent: RouteFailure,
  defaultNotFoundComponent: RouteNotFound,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
