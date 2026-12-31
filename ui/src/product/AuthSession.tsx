import { cancelRuntimeRequests } from "../runtimeRequest";
import { clearSidebarSnapshots } from "../sidebarSnapshot";
import { pendingOwner, revokePendingOwner } from "../pendingSubmissions";
import { PersonalResearchGate } from "./PersonalResearchGate";
import { stripAppBase, appHref } from "../appBasePath";
import { Navigate, useRouterState } from "@tanstack/react-router";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { RuntimeInfo } from "../api";
import { onPlatformGatewayEvent } from "../events";
import { Spinner } from "../components/ui";
import { isCloudWorkspace } from "./CloudWorkspace";
import { normalizeLocale, registerAccountLocaleSync, setLocale, withLocaleHeaders } from "../locale";
import type { StoragePolicy } from "../storagePolicy";

type AccountUser = { id: string; name: string; email: string; isAdmin?: boolean; locale?: string };

export type AuthSessionSource = "cookie" | "gateway";

type AuthSessionValue = {
  accountUrl: string;
  loading: boolean;
  user: AccountUser | null;
  sessionSource?: AuthSessionSource | null;
  canAccessResearch: boolean;
  deepLiteratureUrl: string | null;
  storage: StoragePolicy | null;
  login: () => void;
  logout: () => Promise<void>;
};

const AuthSessionContext = createContext<AuthSessionValue | null>(null);
const protectedPrefixes = ["/settings", "/projects", "/workflows", "/discover", "/paper-library", "/tracking", "/literature", "/capabilities", "/disciplines", "/apps", "/cases", "/admin"];


export function sameAccountOrigin(left?: string | null, right?: string | null): boolean {
  if (!left || !right) return false;
  try {
    return new URL(left).origin.toLowerCase() === new URL(right).origin.toLowerCase();
  } catch {
    return left.trim().replace(/\/+$/, "").toLowerCase() === right.trim().replace(/\/+$/, "").toLowerCase();
  }
}

export function AuthSessionProvider({
  runtime,
  children,
}: {
  runtime: RuntimeInfo;
  children: ReactNode;
}) {
  const pathname = useRouterState({ select: (state) => stripAppBase(state.location.pathname) });
  const cloud = isCloudWorkspace();
  const accountUrl = cloud ? `${location.protocol}//${location.host.replace(/^[0-9a-f-]{36}\./, "")}` : runtime.kind === "local"
    ? runtime.accountUrl || "http://localhost:5300"
    : "";
  const isDesktopLocal = !cloud && runtime.kind === "local" && runtime.version !== "platform";
  const [loading, setLoading] = useState(runtime.kind === "local");
  const [user, setUser] = useState<AccountUser | null>(null);
  const [sessionSource, setSessionSource] = useState<AuthSessionSource | null>(null);
  const [canAccessResearch, setCanAccessResearch] = useState(false);
  const [deepLiteratureUrl, setDeepLiteratureUrl] = useState<string | null>(null);
  const [storage, setStorage] = useState<StoragePolicy | null>(null);
  const [privateResearch,setPrivateResearch]=useState(false);
  const [gwSyncVersion, setGwSyncVersion] = useState(0);

  useEffect(() => {
    if (!user || !accountUrl) {
      registerAccountLocaleSync(null);
      return;
    }
    const target = cloud ? "/api/platform/me/preferences" : `${accountUrl}/api/platform/me/preferences`;
    registerAccountLocaleSync((next) => {
      void fetch(target, {
        method: "PATCH",
        credentials: "include",
        headers: withLocaleHeaders({ "content-type": "application/json", "X-Orx-Locale": next, "Accept-Language": next }),
        body: JSON.stringify({ locale: next }),
      }).catch(() => {
        // Best-effort account preference sync.
      });
    });
    return () => registerAccountLocaleSync(null);
  }, [accountUrl, cloud, user]);

  useEffect(() => {
    if (cloud) return;
    return onPlatformGatewayEvent(() => {
      setGwSyncVersion((v) => v + 1);
    });
  }, [cloud]);

  useEffect(() => {
    if (!accountUrl) {
      setSessionSource(null);
      setStorage(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setStorage(null);
    fetch(cloud ? "/_platform/context" : `${accountUrl}/api/platform/catalog-session`, {
      credentials: "include",
      headers: withLocaleHeaders(),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.status === 401) return null;
        if (!response.ok) throw new Error(`Account service returned ${response.status}`);
        return response.json() as Promise<{
          user: AccountUser;
          canAccessResearch?: boolean;
          privateResearch?: boolean;
          deepLiteratureUrl: string | null;
          storage?: StoragePolicy;
        }>;
      })
      .catch(async (error) => {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        return null;
      })
      .then(async (session) => {
        if (session) return { session, source: "cookie" as const };
        if (!cloud) {
          try {
            const gwRes = await fetch(appHref("/api/platform-gateway"), {
              signal: controller.signal,
              cache: "no-store",
            });
            if (gwRes.ok) {
              const gw = (await gwRes.json()) as {
                connected?: boolean;
                accountUrl?: string | null;
                accountUrlMismatch?: boolean;
                user?: AccountUser | null;
                deepLiteratureUrl?: string | null;
              };
              const envMatches =
                !gw?.accountUrlMismatch &&
                (!gw?.accountUrl || sameAccountOrigin(gw.accountUrl, accountUrl));
              if (gw?.connected && gw.user && envMatches) {
                return {
                  session: {
                    user: gw.user,
                    canAccessResearch: true,
                    privateResearch: false,
                    deepLiteratureUrl: gw.deepLiteratureUrl ?? null,
                    storage: undefined,
                  },
                  source: "gateway" as const,
                };
              }
            }
          } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
          }
        }
        return { session: null, source: null };
      })
      .then(({ session, source }) => {
        if (controller.signal.aborted) return;
        setUser(session?.user ?? null);
        if (session?.user?.locale) {
          let hasLocal = false;
          try { hasLocal = localStorage.getItem("orx:locale") !== null; } catch { /* ignore */ }
          if (!hasLocal) setLocale(normalizeLocale(session.user.locale), { syncRemote: false });
        }
        setSessionSource(source);
        setPrivateResearch(!!session?.privateResearch);
        setCanAccessResearch(session?.canAccessResearch ?? Boolean(session));
        setDeepLiteratureUrl(session?.deepLiteratureUrl ?? null);
        setStorage(session?.storage ?? null);
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setUser(null);
        setSessionSource(null);
        setCanAccessResearch(false);
        setDeepLiteratureUrl(null);
        setStorage(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [accountUrl, cloud, gwSyncVersion]);

  const login = useCallback(() => {
    if (accountUrl) {
      const targetOrigin = new URL(accountUrl, location.href).origin;
      const sharedOrigin = !cloud && targetOrigin === location.origin;
      if (sharedOrigin) {
        window.location.assign(`${accountUrl}/_account/login`);
        return;
      }
      if (isDesktopLocal && (location.hostname === "127.0.0.1" || location.hostname === "localhost")) {
        const inNativeDesktop = Boolean((window as unknown as { __ORX_DESKTOP__?: boolean }).__ORX_DESKTOP__);
        void fetch(appHref("/api/platform-gateway/authorize"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accountUrl, openInSystemBrowser: inNativeDesktop }),
        })
          .then(async (res) => {
            if (res.ok) {
              const data = (await res.json()) as { authorizeUrl?: string; openedInBrowser?: boolean };
              if (data.openedInBrowser) {
                const deadline = Date.now() + 180_000;
                const poll = window.setInterval(() => {
                  if (Date.now() > deadline) {
                    window.clearInterval(poll);
                    return;
                  }
                  void fetch(appHref("/api/platform-gateway"), { cache: "no-store" })
                    .then((r) => (r.ok ? r.json() : null))
                    .then((gw: { connected?: boolean } | null) => {
                      if (gw?.connected) {
                        window.clearInterval(poll);
                        setGwSyncVersion((v) => v + 1);
                      }
                    })
                    .catch(() => {});
                }, 2000);
                return;
              }
              if (data.authorizeUrl) {
                window.location.assign(data.authorizeUrl);
                return;
              }
            }
            window.location.assign(accountUrl);
          })
          .catch(() => window.location.assign(accountUrl));
        return;
      }
      window.location.assign(accountUrl);
    }
  }, [accountUrl, cloud, isDesktopLocal]);

  const logout = useCallback(async () => {
    cancelRuntimeRequests();
    clearSidebarSnapshots(user?.id);
    if (user) await revokePendingOwner(pendingOwner(accountUrl, user.id)).catch(() => undefined);
    if (isDesktopLocal) {
      await fetch(appHref("/api/platform-gateway"), { method: "DELETE" }).catch(() => undefined);
    }
    if (accountUrl) {
      if (isDesktopLocal) {
        await fetch(`${accountUrl}/api/platform/local-client/token`, {
          method: "DELETE",
          credentials: "include",
        }).catch(() => undefined);
      }
      await fetch(cloud ? "/_platform/logout" : `${accountUrl}/api/platform/browser-logout`, {
        method: "POST",
        credentials: "include",
      }).catch(() => undefined);
    }
    setUser(null);
    setSessionSource(null);
    setCanAccessResearch(false);
    setDeepLiteratureUrl(null);
    setStorage(null);
    window.location.assign(cloud ? accountUrl : appHref("/"));
  }, [accountUrl, cloud, isDesktopLocal, user]);

  const value = useMemo(
    () => ({ accountUrl, loading, user, sessionSource, canAccessResearch, deepLiteratureUrl, storage, login, logout }),
    [accountUrl, deepLiteratureUrl, storage, loading, login, logout, sessionSource, user, canAccessResearch],
  );
  const protectedRoute = protectedPrefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );

  if ((protectedRoute || pathname === "/") && loading)
    return <main className="app flex h-full items-center justify-center bg-background"><Spinner /></main>;
  if (protectedRoute && !user) return <Navigate to="/" replace />;
  const personalSettings = pathname === "/settings/account" || pathname === "/settings/quota";
  if (user && !canAccessResearch && !personalSettings && protectedRoute && !pathname.startsWith("/cases") && !pathname.startsWith("/disciplines") && !pathname.startsWith("/admin")) return <Navigate to="/cases" replace />;
  const needsRuntime = privateResearch && user && !personalSettings && protectedRoute && !pathname.startsWith("/admin") && !pathname.startsWith("/cases") && !pathname.startsWith("/disciplines") && !pathname.startsWith("/literature");
  return <AuthSessionContext value={value}>{needsRuntime ? <PersonalResearchGate key={user.id} accountUrl={accountUrl}>{children}</PersonalResearchGate> : children}</AuthSessionContext>;
}

export function useAuthSession() {
  const value = useContext(AuthSessionContext);
  if (!value) throw new Error("AuthSessionProvider is missing");
  return value;
}

export function useOptionalAuthSession() {
  return useContext(AuthSessionContext);
}
