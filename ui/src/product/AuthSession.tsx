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
import { Spinner } from "../components/ui";
import { isCloudWorkspace } from "./CloudWorkspace";
import type { StoragePolicy } from "../storagePolicy";

type AccountUser = { id: string; name: string; email: string; isAdmin?: boolean };

type AuthSessionValue = {
  accountUrl: string;
  loading: boolean;
  user: AccountUser | null;
  canAccessResearch: boolean;
  deepLiteratureUrl: string | null;
  storage: StoragePolicy | null;
  login: () => void;
  logout: () => Promise<void>;
};

const AuthSessionContext = createContext<AuthSessionValue | null>(null);
const protectedPrefixes = ["/settings", "/projects", "/workflows", "/discover", "/literature", "/capabilities", "/disciplines", "/apps", "/cases", "/admin"];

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
  const [canAccessResearch, setCanAccessResearch] = useState(false);
  const [deepLiteratureUrl, setDeepLiteratureUrl] = useState<string | null>(null);
  const [storage, setStorage] = useState<StoragePolicy | null>(null);
  const [privateResearch,setPrivateResearch]=useState(false);

  useEffect(() => {
    if (!accountUrl) {
      setStorage(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setStorage(null);
    fetch(cloud ? "/_platform/context" : `${accountUrl}/api/platform/catalog-session`, {
      credentials: "include",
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
        if (!session && !cloud) {
          try {
            const gwRes = await fetch(appHref("/api/platform-gateway"), {
              signal: controller.signal,
              cache: "no-store",
            });
            if (gwRes.ok) {
              const gw = (await gwRes.json()) as {
                connected?: boolean;
                user?: AccountUser | null;
                deepLiteratureUrl?: string | null;
              };
              if (gw?.connected && gw.user) {
                return {
                  user: gw.user,
                  canAccessResearch: true,
                  privateResearch: false,
                  deepLiteratureUrl: gw.deepLiteratureUrl ?? null,
                  storage: undefined,
                };
              }
            }
          } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
          }
        }
        return session;
      })
      .then((session) => {
        if (controller.signal.aborted) return;
        setUser(session?.user ?? null);
        setPrivateResearch(!!session?.privateResearch);
        setCanAccessResearch(session?.canAccessResearch ?? Boolean(session));
        setDeepLiteratureUrl(session?.deepLiteratureUrl ?? null);
        setStorage(session?.storage ?? null);
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setUser(null);
        setCanAccessResearch(false);
        setDeepLiteratureUrl(null);
        setStorage(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [accountUrl, cloud]);

  const login = useCallback(() => {
    if (accountUrl) {
      const targetOrigin = new URL(accountUrl, location.href).origin;
      const sharedOrigin = !cloud && targetOrigin === location.origin;
      if (sharedOrigin) {
        window.location.assign(`${accountUrl}/_account/login`);
        return;
      }
      if (isDesktopLocal && (location.hostname === "127.0.0.1" || location.hostname === "localhost")) {
        void fetch(appHref("/api/platform-gateway/authorize"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accountUrl }),
        })
          .then(async (res) => {
            if (res.ok) {
              const data = (await res.json()) as { authorizeUrl?: string };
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
    setCanAccessResearch(false);
    setDeepLiteratureUrl(null);
    setStorage(null);
    window.location.assign(cloud ? accountUrl : appHref("/"));
  }, [accountUrl, cloud, isDesktopLocal, user]);

  const value = useMemo(
    () => ({ accountUrl, loading, user, canAccessResearch, deepLiteratureUrl, storage, login, logout }),
    [accountUrl, deepLiteratureUrl, storage, loading, login, logout, user, canAccessResearch],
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
