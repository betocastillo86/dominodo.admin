import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { Observable, catchError, forkJoin, map, of, switchMap, throwError } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { ProblemDetails } from '../../../core/http/problem-details';
import { silentErrors } from '../../../core/http/silent-errors';
import { PagedResult } from '../../../core/models/paged-result';
import { ConversationSummaryDto } from '../../conversations/data-access/conversation.models';
import { GUARD_ROLE_ID, MembershipDto } from '../../memberships/data-access/membership.models';
import { TenantDto } from '../../tenants/data-access/tenant.models';
import {
  AdminChatMediaRef,
  AdminChatMediaResponse,
  AdminSimulateChatRequest,
  AdminSimulateChatResponse,
  CHAT_INVALID_PHONE,
  CHAT_MEDIA_REJECTED,
  CHAT_NO_CONVERSATION,
  ChatAudience,
  ChatPhoneSuggestion,
  ChatResetFailure,
  ChatTranscriptResponse,
} from './chat-simulation.models';

/**
 * An upload the API refused, carrying a message that already names the file. `uploadAll` fails
 * with this because a turn may hold five attachments: "Domi rechazó el archivo" on its own would
 * not tell the operator which one to replace.
 */
export class ChatMediaUploadError extends Error {
  constructor(
    readonly fileName: string,
    reason: string,
  ) {
    super(`No se pudo subir «${fileName}». ${reason}`);
    this.name = 'ChatMediaUploadError';
  }
}

/**
 * Data-access for the Domi chat simulator. Stateless: the cursor and the rendered
 * thread are owned by the component, so this service only wraps the API calls.
 *
 * Every call opts out of the global error toast: the component renders these failures
 * in place (inline alert, poll banner) and the reset's 404 is a benign outcome, not an
 * error to shout about.
 */
@Injectable({ providedIn: 'root' })
export class ChatSimulationService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiBaseUrl}/chat-simulation`;

  /**
   * Forwards a simulated message to Domi and returns the agent's reply. A turn carrying only
   * media answers with an EMPTY reply (Domi ADR-0012 §16): the acknowledgement arrives later,
   * through the transcript poll, so the caller must not render this as a bubble.
   *
   * A button tap passes the button's label as `text` and its id as `choiceId`. `audience` picks
   * the resident agent or the portería menu (Domi ADR-0023 §12).
   */
  send(
    phone: string,
    audience: ChatAudience,
    text: string | null,
    media?: AdminChatMediaRef[],
    choiceId?: string,
  ): Observable<AdminSimulateChatResponse> {
    const body: AdminSimulateChatRequest = {
      phone,
      text,
      audience,
      ...(media?.length ? { media } : {}),
      ...(choiceId ? { choiceId } : {}),
    };
    return this.http.post<AdminSimulateChatResponse>(this.base, body, {
      context: silentErrors(),
    });
  }

  /**
   * Uploads every file of a turn and returns the pointers in the order they were picked. The
   * endpoint takes ONE file per call, so a turn with five attachments is five calls, issued
   * together; the first refusal fails the batch and cancels the rest. Pointers already minted
   * are left to expire — they are only ever spent by the turn being composed.
   */
  uploadAll(files: File[]): Observable<AdminChatMediaRef[]> {
    if (!files.length) {
      return of([]);
    }
    return forkJoin(
      files.map((file) =>
        this.uploadMedia(file).pipe(
          map(({ url, contentType }): AdminChatMediaRef => ({
            url,
            contentType,
          })),
          catchError((err: unknown) =>
            throwError(() => new ChatMediaUploadError(file.name, this.toUploadError(err))),
          ),
        ),
      ),
    );
  }

  /**
   * Uploads one file and returns the pointer the next turn carries. Domi decides type and size,
   * so a file it refuses fails here rather than inside the resident's turn.
   */
  private uploadMedia(file: File): Observable<AdminChatMediaResponse> {
    const form = new FormData();
    form.append('file', file, file.name);
    return this.http.post<AdminChatMediaResponse>(`${this.base}/media`, form, {
      context: silentErrors(),
    });
  }

  /**
   * Resets Domi's conversation for a phone number: 204 when there was something to
   * clear, 404 `Chat.NoConversation` when the number never wrote, 400 on a malformed
   * phone, 502 when Domi is down. The transcript is NOT deleted — the reset stamps a
   * cut on it and the pull starts after that cut. A `Guard` reset only touches the portería
   * thread: it goes back to the root menu and keeps the post's link; the resident one is untouched.
   */
  reset(phone: string, audience: ChatAudience): Observable<void> {
    const params = new HttpParams().set('audience', audience);
    return this.http.delete<void>(`${this.base}/${encodeURIComponent(phone)}`, {
      params,
      context: silentErrors(),
    });
  }

  /**
   * Returns the transcript delta starting after `afterTurn`. Pass 0 to rehydrate the
   * thread. By default the view starts after the last reset; `includeBeforeReset`
   * ignores that cut and returns the whole audit trail. `audience` picks which of the phone's
   * threads is read: the resident one or the portería one.
   */
  getMessages(
    phone: string,
    audience: ChatAudience,
    afterTurn: number,
    includeBeforeReset = false,
  ): Observable<ChatTranscriptResponse> {
    const params = new HttpParams()
      .set('afterTurn', afterTurn)
      .set('includeBeforeReset', includeBeforeReset)
      .set('audience', audience);
    return this.http.get<ChatTranscriptResponse>(
      `${this.base}/${encodeURIComponent(phone)}/messages`,
      { params, context: silentErrors() },
    );
  }

  /**
   * Phones the gate offers for `audience`, most recent first. Residents are the senders of Domi's
   * latest resident conversations; guard posts are the active Vigilante memberships across every
   * conjunto. Both are a convenience: a failure is the caller's to swallow, the gate still works
   * by typing. `tenant` narrows either list to one conjunto on the API side — conversations
   * filter by slug, memberships by id — so the page is the latest of THAT conjunto, not the
   * latest overall trimmed down.
   */
  suggestions(
    audience: ChatAudience,
    tenant: TenantDto | null = null,
    take = 8,
  ): Observable<ChatPhoneSuggestion[]> {
    return forkJoin([
      audience === 'Guard'
        ? this.guardSuggestions(tenant?.id)
        : this.residentSuggestions(take, tenant?.slug),
      this.tenantCatalog(),
    ]).pipe(
      map(([items, catalog]) => {
        const names = new Map<string, string>();
        for (const t of catalog) {
          names.set(t.slug, t.name);
          names.set(t.id, t.name);
        }
        return items.slice(0, take).map((item) => ({
          ...item,
          tenants: item.tenants.map((slugOrId) => names.get(slugOrId) ?? slugOrId),
        }));
      }),
    );
  }

  /**
   * Latest resident conversations, one row per phone. The listing is newest first, so the first
   * time a phone shows up is its latest conversation; a few extra rows cover duplicates.
   */
  private residentSuggestions(take: number, tenantSlug?: string): Observable<ChatPhoneSuggestion[]> {
    let params = new HttpParams()
      .set('page', 1)
      .set('pageSize', take * 3)
      .set('audience', 'Resident');
    if (tenantSlug) params = params.set('tenant', tenantSlug);
    return this.http
      .get<PagedResult<ConversationSummaryDto>>(`${this.base}/conversations`, {
        params,
        context: silentErrors(),
      })
      .pipe(
        map((page) => {
          const byPhone = new Map<string, ChatPhoneSuggestion>();
          for (const c of page.items) {
            const at = c.lastTurnAtUtc ?? c.updatedAtUtc ?? c.createdAtUtc;
            const known = byPhone.get(c.senderId);
            if (!known) {
              byPhone.set(c.senderId, { phone: c.senderId, name: null, tenants: [c.tenantSlug], at });
            } else if (!known.tenants.includes(c.tenantSlug)) {
              known.tenants.push(c.tenantSlug);
            }
          }
          return [...byPhone.values()];
        }),
      );
  }

  /**
   * Active guard posts, newest membership first, one row per user. The API orders memberships
   * oldest-first and caps a page at 100, so when there are more the last page is read instead —
   * that is where the newest ones are; the sort below puts them in order.
   */
  private guardSuggestions(tenantId?: string): Observable<ChatPhoneSuggestion[]> {
    const pageSize = 100;
    const page = (n: number) => {
      let params = new HttpParams()
        .set('page', n)
        .set('pageSize', pageSize)
        .set('roleId', GUARD_ROLE_ID)
        .set('status', 'Active');
      if (tenantId) params = params.set('tenantId', tenantId);
      return this.http.get<PagedResult<MembershipDto>>(`${environment.apiBaseUrl}/memberships`, {
        params,
        context: silentErrors(),
      });
    };

    return page(1).pipe(
      switchMap((first) => (first.totalPages > 1 ? page(first.totalPages) : of(first))),
      map((result) => {
        const stamp = (m: MembershipDto) => m.joinedAtUtc ?? m.invitedAtUtc;
        const sorted = [...result.items].sort((a, b) =>
          (stamp(b) ?? '').localeCompare(stamp(a) ?? ''),
        );
        const byUser = new Map<string, ChatPhoneSuggestion>();
        for (const m of sorted) {
          const known = byUser.get(m.userId);
          if (!known) {
            byUser.set(m.userId, {
              phone: m.phone,
              name: m.userName.trim() || null,
              tenants: [m.tenantId],
              at: stamp(m),
            });
          } else if (!known.tenants.includes(m.tenantId)) {
            known.tenants.push(m.tenantId);
          }
        }
        return [...byUser.values()];
      }),
    );
  }

  /**
   * The conjunto catalog, for the gate's filter and for naming each suggestion's tenants
   * (conversations carry the slug, memberships the id). A failed catalog is not fatal: the
   * filter offers only "Todos" and a suggestion shows the raw key.
   */
  tenantCatalog(): Observable<TenantDto[]> {
    const params = new HttpParams().set('page', 1).set('pageSize', 100);
    return this.http
      .get<PagedResult<TenantDto>>(`${environment.apiBaseUrl}/tenants`, {
        params,
        context: silentErrors(),
      })
      .pipe(
        map((page) => page.items),
        catchError(() => of<TenantDto[]>([])),
      );
  }

  /**
   * Why the upload failed. `Chat.MediaRejected` carries Domi's own reason — type or size; the
   * 413 is the API's own ceiling and arrives with no body, so the copy is ours.
   */
  private toUploadError(error: unknown): string {
    if (error instanceof HttpErrorResponse) {
      if (error.status === 413) {
        return 'El archivo es demasiado grande.';
      }
      const problem = error.error as ProblemDetails | undefined;
      if (error.status === 400 && problem?.title === CHAT_MEDIA_REJECTED) {
        return problem.detail ?? 'Domi rechazó el archivo.';
      }
    }
    return this.toError(error);
  }

  /** Maps an HTTP error to a Spanish message, special-casing an unreachable Domi (502). */
  toError(error: unknown): string {
    if (error instanceof HttpErrorResponse) {
      if (error.status === 502) {
        return 'Domi no está disponible en este momento. Inténtalo de nuevo.';
      }
      const problem = error.error as ProblemDetails | undefined;
      return problem?.detail ?? problem?.title ?? 'No se pudo enviar el mensaje.';
    }
    return 'No se pudo enviar el mensaje.';
  }

  /**
   * Classifies a failed reset. The API relays the error code in the ProblemDetails
   * `title`; the upstream `detail` is in English, so the known codes get our own copy.
   */
  toResetFailure(error: unknown): ChatResetFailure {
    if (!(error instanceof HttpErrorResponse)) {
      return { kind: 'unknown', message: 'No se pudo reiniciar la conversación.' };
    }

    const code = (error.error as ProblemDetails | undefined)?.title;

    if (error.status === 404 && code === CHAT_NO_CONVERSATION) {
      return {
        kind: 'no-conversation',
        message: 'Este número no tenía una conversación que reiniciar.',
      };
    }
    if (error.status === 400 && code === CHAT_INVALID_PHONE) {
      return {
        kind: 'invalid-phone',
        message: 'Domi rechazó el número. Debe ser un teléfono en formato internacional.',
      };
    }
    if (error.status === 502) {
      return {
        kind: 'upstream',
        message: 'Domi no está disponible en este momento. Inténtalo de nuevo.',
      };
    }

    const problem = error.error as ProblemDetails | undefined;
    return {
      kind: 'unknown',
      message: problem?.detail ?? problem?.title ?? 'No se pudo reiniciar la conversación.',
    };
  }
}
