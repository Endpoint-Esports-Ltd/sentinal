/**
 * Phase 6 endpoints of one knowledge-server route: project assignment,
 * specs, notifications, team (share/promote) and admin maintenance. Kept
 * apart from `http.ts` (Phase 5's memory endpoints) for length; the concrete
 * `KnowledgeHttp` extends this class.
 */
import { z } from "zod";
import {
  AssignmentResponseSchema,
  MaintainResponseSchema,
  MarkReadResponseSchema,
  NamespaceListResponseSchema,
  NamespacesResponseSchema,
  NotificationListResponseSchema,
  SpecEventsAppendResponseSchema,
  SpecMetricsResponseSchema,
  SpecUpsertResponseSchema,
  TeamMutationResponseSchema,
  UsageResponseSchema,
  type MaintainRequest,
  type MaintainResponse,
  type NamespaceAccess,
  type NamespaceInfo,
  type Notification,
  type SpecEvent,
  type SpecMetricsResponse,
  type SpecSnapshot,
} from "../protocol/index.js";
import { RouteTransport, type CallOptions } from "./http-transport.js";

export const projectPath = (pid: string) =>
  `/v1/projects/${encodeURIComponent(pid)}`;
const spec = (pid: string, slug: string) =>
  `${projectPath(pid)}/specs/${encodeURIComponent(slug)}`;

type Infer<T extends z.ZodType> = z.infer<T>;

export abstract class SyncEndpoints extends RouteTransport {
  assign(
    pid: string,
    req: { namespace: string; displayName?: string },
    o?: CallOptions,
  ): Promise<Infer<typeof AssignmentResponseSchema>> {
    return this.call(
      "PUT",
      `${projectPath(pid)}/assignment`,
      req,
      AssignmentResponseSchema,
      o,
    );
  }

  putSpec(
    pid: string,
    slug: string,
    snapshot: SpecSnapshot,
    o?: CallOptions,
  ): Promise<Infer<typeof SpecUpsertResponseSchema>> {
    return this.call(
      "PUT",
      spec(pid, slug),
      snapshot,
      SpecUpsertResponseSchema,
      o,
    );
  }

  postSpecEvents(
    pid: string,
    slug: string,
    events: SpecEvent[],
    o?: CallOptions,
  ): Promise<Infer<typeof SpecEventsAppendResponseSchema>> {
    return this.call(
      "POST",
      `${spec(pid, slug)}/events`,
      { events },
      SpecEventsAppendResponseSchema,
      o,
    );
  }

  specMetrics(
    pid: string,
    slug: string,
    o?: CallOptions,
  ): Promise<SpecMetricsResponse> {
    return this.call(
      "GET",
      `${spec(pid, slug)}/metrics`,
      undefined,
      SpecMetricsResponseSchema,
      { ...o, read: true },
    );
  }

  async listNotifications(
    pid: string,
    q: { unread?: boolean; limit?: number } = {},
    o?: CallOptions,
  ): Promise<Notification[]> {
    const r = await this.call(
      "GET",
      `${projectPath(pid)}/notifications?${query(q)}`,
      undefined,
      NotificationListResponseSchema,
      { ...o, read: true },
    );
    return r.notifications;
  }

  async listNamespaceNotifications(
    ns: string,
    q: { unread?: boolean; limit?: number } = {},
    o?: CallOptions,
  ): Promise<Notification[]> {
    const r = await this.call(
      "GET",
      `/v1/namespaces/${encodeURIComponent(ns)}/notifications?${query(q)}`,
      undefined,
      NotificationListResponseSchema,
      { ...o, read: true },
    );
    return r.notifications;
  }

  async markNotificationsRead(ids: number[], o?: CallOptions): Promise<number> {
    if (ids.length === 0) return 0;
    const r = await this.call(
      "POST",
      "/v1/notifications/read",
      { ids },
      MarkReadResponseSchema,
      o,
    );
    return r.marked;
  }

  share(
    pid: string,
    id: number,
    shared: boolean,
    o?: CallOptions,
  ): Promise<Infer<typeof TeamMutationResponseSchema>> {
    return this.call(
      "POST",
      `${projectPath(pid)}/observations/${id}/share`,
      { shared },
      TeamMutationResponseSchema,
      o,
    );
  }

  promote(
    pid: string,
    id: number,
    o?: CallOptions,
  ): Promise<Infer<typeof TeamMutationResponseSchema>> {
    return this.call(
      "POST",
      `${projectPath(pid)}/observations/${id}/promote`,
      undefined,
      TeamMutationResponseSchema,
      o,
    );
  }

  maintain(
    pid: string,
    req: MaintainRequest,
    o?: CallOptions,
  ): Promise<MaintainResponse> {
    return this.call(
      "POST",
      `${projectPath(pid)}/admin/maintain`,
      req,
      MaintainResponseSchema,
      o,
    );
  }

  /** Search hits used (≤ 100 ids); answers how many rows were marked. */
  async markUsed(pid: string, ids: number[], o?: CallOptions): Promise<number> {
    if (ids.length === 0) return 0;
    const r = await this.call(
      "POST",
      `${projectPath(pid)}/usage`,
      { ids },
      UsageResponseSchema,
      o,
    );
    return r.marked;
  }

  /** The existing namespaces the caller holds `access` on (default read). */
  async namespaces(
    q: { access?: NamespaceAccess; project?: string } = {},
    o?: CallOptions,
  ): Promise<string[]> {
    const s = new URLSearchParams();
    if (q.access) s.set("access", q.access);
    if (q.project) s.set("project", q.project);
    const qs = s.toString();
    const r = await this.call(
      "GET",
      `/v1/namespaces${qs ? `?${qs}` : ""}`,
      undefined,
      NamespacesResponseSchema,
      o,
    );
    return r.namespaces;
  }

  async adminNamespaces(o?: CallOptions): Promise<NamespaceInfo[]> {
    const r = await this.call(
      "GET",
      "/v1/admin/namespaces",
      undefined,
      NamespaceListResponseSchema,
      o,
    );
    return r.namespaces;
  }
}

function query(q: { unread?: boolean; limit?: number }): string {
  const s = new URLSearchParams();
  s.set("unread", String(q.unread ?? true));
  s.set("limit", String(q.limit ?? 50));
  return s.toString();
}
