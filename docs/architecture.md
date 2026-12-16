# Dominodo Admin — Architecture

> Dominodo **super administrator** panel: an Angular SPA that consumes the `dominodo.api` REST API
> to manage platform features **cross-tenant** (not bound to a specific community).
>
> This is a high-level guide to how the panel is built and how to extend it. It captures the shape and
> the conventions, not every field and method — read the code for specifics. Keep it current as the panel grows.

---

## 1. Purpose and scope

`dominodo.admin` is the global administration interface. Its user is the **SuperAdmin** (a `Platform`-scoped
role), who manages resources that do not depend on a specific tenant.

Current modules: **Authentication** (login by phone + password, restricted to SuperAdmin), **Roles**
(list, create, edit), **Users** (list with filters, create, edit), **Tenants** (list, create, edit of
the conjuntos), **System Settings** (list, create, edit of global configuration rows),
**Memberships** (a single page showing current members plus a filterable invitations section, and
an invite form with optional apartment assignment), and
**Notification Templates / Messages** (template editing, sent-message read-only views),
and **Request Categories** (cross-tenant catalog of PQRS categories, list + create + edit). Future
modules follow the same conventions described here.

---

## 2. Stack

- **Angular (v20+), standalone + signals** — no `NgModule`; `provideRouter`/`provideHttpClient`,
  **functional** interceptors and guards, `@if`/`@for`, `inject()`.
- **Tabler** (`@tabler/core`, SCSS) as the global theme (Bootstrap 5, no jQuery); the layout is ported to
  Angular components. `tabler-themes.scss` is imported on top of the theme for Tabler's
  `data-bs-theme-primary` switch — see §4.1, *Environment theming*.
- **ng-bootstrap** for interactive components (dropdowns, modals…) on top of Tabler's CSS — Bootstrap's JS is not used.
- **`angular-tabler-icons`** for icons.
- **State**: signals + services (`AuthStore`, `data-access` services). No NgRx.
- **HTTP**: `HttpClient` + functional interceptors (Bearer auth, ProblemDetails + refresh on 401).
- **Forms**: Reactive Forms. **JWT**: `jwt-decode` (client reads the `role` claim; verification is the server's job).

---

## 3. API contract

- **Base URL:** `http://localhost:5083/api/v1/` (configurable via `environment`). **Swagger:** `/swagger/index.html`.
- **Health probes:** `GET /health/ready` on **both** back ends (`text/plain` `Healthy` + 200), served at the
  **host root** — not under `/api/v1`. The API's host comes from `environment.apiBaseUrl`, Domi's from
  `environment.domiBaseUrl`; both are unauthenticated.
- **Paged responses:** `PagedResult<T> = { items, page, pageSize, totalCount, totalPages }`.
- **Errors:** RFC 9457 `ProblemDetails` → `{ type, title, status, detail, errors?: [{ property, message }] }`.
- **Multi-tenancy:** most endpoints this panel uses (`auth`, `roles`, `permissions`, `tenants`) are
  **cross-tenant** and do **not** send the `X-Tenant` header. Tenant-scoped endpoints (`apartments`,
  `memberships`) require the `X-Tenant: <slug>` header and receive the slug via a `?tenant=` query param.
- **Auth:** `POST /auth/login` (`{phone,password}` → tokens), `/auth/refresh`, `/auth/logout`. The JWT is
  tenant-agnostic and carries **no** permissions; the SuperAdmin is identified by a `role` claim that
  includes **`SuperAdmin`**. Fine-grained permissions are enforced **server-side** (a `403` surfaces as `ProblemDetails`).
- **Permissions:** `GET /auth/current` → `{ user, permissions[], memberships[] }`. Because the panel sends no
  `X-Tenant`, the API resolves **Platform scope only** — so a code present here is a platform-scope grant,
  which is what the platform-gated writes demand. `AuthService.loadCurrentUser()` pushes the codes into
  `AuthStore` (signal `permissions`, predicate `has(code)`); it runs after login and, for a session
  rehydrated from storage, from an app initializer that is deliberately **not** awaited. Codes the panel
  gates on live in `core/auth/permissions.ts`. The gate is UI only — the API is still the authority.

> Two contract rules worth knowing up front: a role's `scope` is set on create and **immutable** on edit,
> and **system roles** (`isSystem`) are treated as read-only in the panel.

- **Chat simulation:** `POST /chat-simulation` (`{phone,text,media?,choiceId?,audience?}` → `{reply,bubbles}`) forwards a simulated
  message to Domi. `GET /chat-simulation/{phone}/messages?afterTurn=N&includeBeforeReset=false` returns
  `{ conversationId, cursor, resetAfterTurn, messages[] }` — cursor pattern (Domi ADR-0027): `afterTurn=0`
  rehydrates the thread, subsequent calls pass the returned `cursor` for deltas. The panel polls this
  endpoint every 4 s and merges new turns by the `turnNumber:role` pair; the `POST` reply is no longer
  painted directly — all turns (including the agent's response and system nudges) arrive through the
  transcript. The panel sends **phone only** — Domi resolves the tenant from the number, and any spelling
  of a number canonicalizes to the same bare E.164 conversation (Domi ADR-0012), so the panel canonicalizes
  before it calls.

  A turn may carry attachments, and they go up **first**: `POST /chat-simulation/media` (multipart,
  field name exactly `file`, one file per call) mints a short-lived pointer — `{ url, contentType,
  expiresAtUtc }`, where `url` is Domi's own `domi-testchat:…` scheme — and the turn then lists those
  pointers in `media[]`. Up to **5** per turn, each ≤ 5 MB, `image/jpeg|png|gif|webp` or
  `application/pdf`; any other URL (`https://…`, `data:…`) is refused with 400. `text` may be null or
  empty **only** when `media` travels; neither one → 400 `Validation.Failed`. A refused file is 400
  `Chat.MediaRejected` with the reason in `detail`; the API's own ceiling is a **413 with no body**, so
  that copy is the panel's. The pointer is never reused: one is minted per file, immediately before the
  turn that spends it. The browser cannot fetch a `domi-testchat:` pointer, so the thumbnails in the
  thread are object URLs over the operator's own `File` — the panel revokes them when the thread is
  dropped. A turn carrying only files answers with an **empty** `reply`; the acknowledgement arrives
  later through the transcript poll, like every other turn.

  The other direction: each transcript message may carry `media: [{ url, contentType, expiresAtUtc }]`
  (absent on an older Domi). Today that is the image an administrator attached to a request comment,
  delivered as a `System` notice (API ADR-0033, Domi ADR-0008 §36). `url` is a read SAS the browser can
  load, so the bubble renders it directly; only `http(s)` URLs render, and the panel never revokes them.
  The pull does not re-mint an expired SAS, so a day-old notice may show a broken image — accepted.

  **Buttons (Domi ADR-0016 §12).** Each transcript message also carries `bubbles: [{ text, imageUrl,
  choices: [{ id, label }], interactive }]` — the messages WhatsApp would show for it (a reply with a lead
  leaves as two) — and, on a tapped `User` row, `choiceId`. The panel paints a row as that stack of
  bubbles; a row without `bubbles` (older API/Domi, or written before §12) is one bubble with its `text`.
  `interactive: true` renders the choices as quick-reply buttons under the bubble
  (`chat-choices` component); a tap sends `POST /chat-simulation` with `text = label` and `choiceId = id`,
  exactly as Twilio delivers one, and is painted from the pull like any other turn. `interactive: false`
  means WhatsApp would print the choices as text (no template, or the body is too long): they are listed
  but **not** tappable. Buttons on old bubbles stay tappable, as in WhatsApp — that is how a stale tap is
  tested; Domi reads a stale id as typed text, never as an error. `interactive` is computed at pull time
  with the environment's current templates, so it means "would render", not "was delivered". `imageUrl`
  is set only on the card twin (picture + body + buttons) and may be an expired SAS. The `POST` response
  carries the same `bubbles`; the panel ignores them.

  `DELETE /chat-simulation/{phone}` **resets** the conversation — it does not delete it
  (Domi ADR-0004 §13–§14). Domi's transcript is append-only: the reset clears the agent's conversational
  state and stamps a **cut** on the transcript, reported back as `resetAfterTurn` (`0` = never reset). The
  pull hides everything up to that cut by default, so the panel empties after a reset while the audit trail
  survives and is readable with `includeBeforeReset=true` — which is what the "Ver historial completo"
  toggle sends, rendering a separator at the cut. The resident's identity link survives a reset, so
  notifications keep reaching them.

  **The cut is no longer only ours** (Domi ADR-0004 §18–§19): Domi closes a conversation by itself when a
  request is created, and stamps the cut on the very turn that carries the goodbye — the cut lands on
  `MAX(turnNumber)` *after* the turn is recorded. A default pull therefore answers that turn with an empty
  page, and the closing message would never reach the screen. So when the panel sees `resetAfterTurn` move
  **past its own cursor**, it reads across the cut once with `includeBeforeReset=true`, starting no earlier
  than the cut it had already settled on (`archiveFloor` in the component) — enough to recover the turns
  that were closed away while it watched, never enough to drag the older archive back in. The new cut is
  published by *that* read, so the separator cannot land above a bubble it is about to replace and a failed
  read is simply retried by the next poll. For the same reason the separator reads **"Conversación
  cerrada"**, not "reiniciada", and archived bubbles are dimmed only when the cut actually divides what is
  on screen: a thread lying entirely behind the cut is the conversation the operator just had.

  Its statuses carry meaning: `204` there was something to reset · `404 Chat.NoConversation` the number
  never wrote, a **benign** outcome the panel reports as information, not an error · `400 Chat.InvalidPhone`
  Domi rejected the number · `502 Chat.UpstreamUnavailable` Domi is unreachable. The error code travels in
  the ProblemDetails `title`. All three routes opt out of the global error toast via the `SILENT_ERRORS`
  HTTP context token (`core/http/silent-errors.ts`) — a polled endpoint would otherwise raise one toast per
  tick, and the reset's 404 is not an incident.

  **Audience (Domi ADR-0023 §12).** One phone holds **two independent threads** on Domi: the resident
  agent and the **portería** (guard) menu, which acts with the phone's guard-post membership (API ADR-0040).
  `audience` (`Resident` | `Guard`, the API's enum; absent = `Resident`) rides on the `POST` body and as a
  query parameter on the pull and the reset, and every one of the three calls must name it — they share
  no cursor, cut or session. The simulator offers a **Residente / Portería** switch on the phone gate and
  in the chat header; switching rehydrates the other thread from `afterTurn=0`, and a one-off pull that
  lands after a switch is dropped rather than merged. A `Guard` reset rewinds the portería to its root
  menu and keeps the post's link; the resident thread is untouched. The guard thread works only where
  Domi's test chat is on (stage/local), like the rest of the simulator.

  The phone gate lists **recent phones** for the selected audience, one click to open them:
  `Resident` → the senders of the latest `GET /chat-simulation/conversations?audience=Resident`, deduped
  by phone; `Guard` → active Vigilante memberships (`GET /memberships?roleId=4&status=Active`, cross-tenant).
  The memberships listing is ordered **oldest-first** and capped at 100 rows a page, so when there are more
  the panel reads the last page and sorts by `joinedAtUtc ?? invitedAtUtc` descending. Tenant names come
  from `GET /tenants`, keyed by slug (conversations) and id (memberships). A failure only hides the list.

- **Conversations (Domi):** `GET /chat-simulation/conversations` lists what Domi persisted, newest first
  and **cross-tenant** — no `X-Tenant`, the `tenant` filter takes the tenant **slug** (not its id), and
  `senderId` matches the phone as a fragment. `audience` (`Resident` | `Guard` | `All`) defaults to
  **`Resident`** upstream — on purpose, so a portería thread is never read as a resident one — and each
  summary carries its `audience`; the list exposes it as a "Canal" filter and badge. A portería row's
  `senderId` is Domi's key `guard:<E.164>`: the panel strips the prefix for display (`senderPhone()`),
  and its `sessionState` is always `null` (the guard session holds a token and never leaves Domi). `pageSize` is clamped to 100 upstream and the response
  reports the effective page. `GET …/conversations/{id}` adds Domi's redacted `sessionState` (opaque to
  the panel, rendered as JSON; `null` once the transcript outlived its session), and
  `GET …/conversations/{id}/messages` / `…/decisions` page the transcript and the agent's decision trail
  oldest first — the decisions one row per `contributor` within a turn, ordered by `sequence`. Both
  honour the same reset cut as the simulator: they start after it unless `includeBeforeReset=true`,
  which the detail page exposes as a switch shared by the two tabs. Both rows also carry an `episode`
  (`currentEpisode` on the summary): a conversation is cut into episodes while `turnNumber` stays
  monotonic across them, so the panel bands the tables **by episode** rather than by row parity —
  consecutive episodes alternate background and the first row of each carries a divider
  (`.row-episode-alt` / `.row-episode-start`, driven by the `data-table`'s `rowClass` input).
  Both endpoints also take `episode` (1-based) to narrow the page to one episode; it **composes**
  with the cut instead of lifting it. The transcript additionally takes `text`, a case-insensitive
  (accent-sensitive) fragment of the message, matched **row by row** — the reply to a matched
  message comes back only if it matches too. The detail page exposes it as a search box on the
  Mensajes tab and treats a search as a question about the whole conversation: typing turns
  `includeBeforeReset` on and drops the episode narrowing, so no match stays hidden. The way back
  is the episode number of a matched row, rendered as a link (the `data-table`'s `cellFn` column
  hook): it clears the search and filters the tabs to that episode. `GET …/conversations/{id}/episodes` is the index behind that
  filter — turn span, instants and counts per episode — and is the one route that deliberately
  ignores the reset cut, so the panel flags the options that fall below it as `(archivado)`
  and picking any episode turns `includeBeforeReset` on — otherwise an episode that ended
  below the cut would come back empty.
  A decision carries more than its columns can hold, so the `data-table`'s `rowDetail` hook hangs the
  rest under the row: its `correlationId`, the message it resolved (read from the transcript index —
  the trail stores only the id) and the calls it made, `toolCalls` and `modelCalls` behind one tab
  each. The two outcomes are **not** the same vocabulary: a tool call's is the HTTP status, a model
  call's is `ok` or the name of the exception that broke it. A model call's `prompt` and `completion`
  fit no cell, so its row opens them whole in a modal (`model-call-modal`), which re-indents an answer
  that is JSON — Domi's reasoning steps answer with an object on a single line.
  `404 Chat.ConversationNotFound` for an unknown id, `502 Chat.UpstreamUnavailable` when Domi is down.
  These routes do **not** opt out of the global error toast — they are not polled.

- **Chat feedback (Domi):** `GET /chat-feedback` lists the questions Domi deflected with the
  resident's verdict (`wasHelpful` is null until answered), filterable by `tenant` (slug), a
  `createdAtUtc` range (`from`/`to`), `wasHelpful`, `answered` and a `direction` on the date.
  `GET /chat-feedback/summary` returns the totals for the same tenant/date scope; its rates are
  fractions and `null` — never 0 — when their denominator is zero. The panel calls both without
  `X-Tenant` (platform scope). `400 Validation.Failed` when `from > to`, `502` when Domi is down.
  The table leaves the question and the comment out: each row opens them in a modal
  (`chat-feedback-modal`), which also links to the conversation detail.

---

## 4. Project structure

**Feature-first**, with a `core` / `layout` / `shared` / `features` split. Each feature separates
`data-access` (services + models) from its presentation components and is **lazy-loaded**.

```
src/app/
├── core/        # singletons & cross-cutting, no feature UI
│   ├── auth/       # service, store (signals), token storage, jwt util
│   ├── http/       # auth + error interceptors
│   ├── guards/     # authGuard, superAdminGuard
│   ├── health/     # /health/ready probes of the API + Domi (login strip and dashboard)
│   ├── theme/      # per-environment tint applied to <html> before bootstrap
│   └── models/     # shared contracts (e.g. PagedResult, ProblemDetails)
├── layout/      # panel chrome: shell (sidebar + navbar + outlet)
├── shared/ui/   # reusable presentational pieces (data-table, page-header, spinner, service-status, schedule-editor, env-badge)
└── features/    # lazy domains, each with data-access/ + components
    ├── auth/             # blank layout → login
    ├── dashboard/        # default screen: the service-status widget in full detail
    ├── roles/            # list + form (create/edit share one component)
    ├── users/                  # list + form (create/edit share one component)
    ├── tenants/                # list + form (create/edit share one component)
    ├── system-settings/        # list + form (create/edit share one component)
    ├── notification-templates/ # list + edit-only form (no create/delete)
    ├── notification-messages/  # read-only lists of sent messages (email/push/in-app)
    ├── memberships/            # tenant-scoped: members + invitations on one page, + invite form
    ├── requests/               # cross-tenant PQRS list + detail/edit page (edit, status, participant)
    ├── request-categories/     # cross-tenant catalog: list, create, edit of PQRS categories
    ├── announcements/          # cross-tenant list (status/category/tenant filters) + create/edit form
    ├── knowledge-resources/    # cross-tenant list (status/category/tenant filters) + create/edit form
    ├── chat-simulation/        # Domi chat tester (phone gate → bubble chat); polls GET …/messages?afterTurn= for async turns, renders the reset cut, attaches up to 5 images/PDF per turn, renders Domi's bubbles and taps its quick-reply buttons, talks to the resident agent or the portería (audience switch)
    ├── conversations/          # Domi's persisted conversations: cross-tenant list (phone/tenant/date filters) + detail with transcript & decision tabs
    └── chat-feedback/          # residents' verdicts on the questions Domi deflected: read-only list (tenant/date/answered/helpful filters, date sort) + summary cards
```

- **`core/`**: single instances and cross-cutting concerns; no business UI.
- **`layout/`**: the sidebar/navbar chrome, kept separate from features.
- **`shared/ui/`**: reusable Tabler-based pieces (the generic paged `data-table` is the notable one).
  `schedule-editor` is a `ControlValueAccessor` over the tenant's opening hours: it binds to a plain
  `string` control and writes the JSON envelope `{"v":1,"d":{"mon":["08:00-12:00"],…}}` that the API
  stores in `contactInfo.schedules` (max 1000 chars). It is a port of the same component in
  `dominodo.nodo` and is kept in lockstep with it — both panels write that column, so a change here
  has to land there too. A tenant
  saved before the editor existed holds free text there; the editor shows it read-only and requires the
  admin to re-enter the hours as slots before saving.
- **`features/*`**: one isolated, lazy-loaded domain each; `data-access` decouples data from presentation.

### 4.1 Environment theming

The panel looks different depending on which deployment it is pointed at, so a production tab is never
mistaken for stage or a local run — the failure mode this guards against is editing a real tenant while
believing you are in a test environment.

Two fields in `src/environments/environment*.ts` (typed by `environment.model.ts`, which keeps the three
files in step) drive it:

| Build | `envName` | `envTone` |
| --- | --- | --- |
| `--configuration development` | `Local` | `blue` |
| `--configuration stage` | `Stage` | `blue` |
| `--configuration production` | `Producción` | `orange` |

- **The tint.** `applyEnvTheme()` (`core/theme/env-theme.ts`) sets `data-bs-theme-primary="<envTone>"` on
  `<html>`. Tabler resolves `--tblr-primary` from that attribute, so the one attribute re-colours buttons,
  links, the active sidebar item, badges and spinners at once. It runs in `main.ts` **before** bootstrap,
  so the colour is there on the first paint with no flash of the default blue.
  - The rules live in `@tabler/core/scss/tabler-themes.scss`, which `tabler.scss` does **not** include —
    `src/styles/_tabler.scss` imports it separately, and it must come **after** the theme: the attribute
    selector ties with the `:root` declaration in Tabler's `_props.scss`, so source order decides the winner.
  - Tabler bakes the Sass `$primary` into a literal in two places that therefore do not follow the switch:
    `--tblr-brand` (unused here) and `.btn-link` (every "Cancelar" in the panel). `styles.scss` re-ties
    `.btn-link` to `var(--tblr-link-color)`. Anything else that hardcodes a colour would need the same.
  - Changing an environment's colour is a one-word edit of `envTone`; the allowed values are Tabler's
    palette names, listed as `EnvTone` in `environment.model.ts`.
- **The label.** `shared/ui/env-badge` names the environment in the navbar and under the login logo. The
  colour catches the eye; the badge says what the colour means, so the convention does not have to be
  remembered.

---

## 5. Routing

Everything is lazy. Login lives in a **blank** layout (no shell). All other routes hang off the
`ShellComponent` and are protected by `authGuard` + `superAdminGuard`. The shell defaults to `dashboard`,
which is also where a successful login lands.
New modules are added as lazy children under the shell.

---

## 6. Feature patterns

Reference implementations that new features should mirror.

**Authentication.** `LoginComponent` (reactive phone + password) → `AuthService.login()`, which decodes the
JWT, checks the `role` claim includes `SuperAdmin`, and only then stores the session in `AuthStore` (signals)
and enters the panel. `authInterceptor` attaches the Bearer token; `errorInterceptor` attempts a single
refresh-and-retry on 401 and maps `ProblemDetails` to user-facing messages. Guards gate access.

**Service status.** `core/health/HealthService` probes `/health/ready` on the API and on Domi and exposes
one signal per target: `checking` (yellow) while a probe is in flight, `healthy` (green) on a 2xx,
`down` (red) otherwise. It polls with `fetch`, never `HttpClient`, to stay out of `authInterceptor` (an
`Authorization` header would force a needless CORS preflight) and out of `errorInterceptor` (a
five-second poll would raise a toast per failed tick). The loop is **sequential**: the next probe is
scheduled after the previous one settles — 5 s while a service is down, 30 s while it is healthy — with
a 25 s timeout, because both back ends run on **Free (F1)** App Service plans that unload when idle and
need a slow wake-up request.

Two screens render it, so `start()`/`stop()` are **reference-counted**: the handover must not depend on
whether the router destroys one screen before creating the other. The **dashboard** (the landing page)
shows the full card — endpoint, latency, last check, failure detail — and a "Revisar ahora" button. The
**login** shows name + state only: an API that is asleep is precisely what keeps a user from getting any
further, so the strip explains the wait while the probes wake it up. Both share the status pill
(`shared/ui/service-status`), which owns the state → label/color mapping so the two cannot drift.

> Both probes are cross-origin, so both back ends must allow the panel's origin or the browser blocks the
> response and the card reads red while the service is actually up. The API allows it through
> `Cors:AllowedOrigins` (`https://*.dominodo.com` + localhost), Domi through its own `Cors:AllowedOrigins`
> list. **A new panel origin has to be added on both sides.**

**Roles** (the template for CRUD modules):
- A **`data-access` service** owns the API calls. List state is exposed as **signals**
  (`roles`/`paging`/`loading`/`error`); write operations return **Observables** the caller manages locally.
- The **list** uses the shared `DataTable` with a page-header action ("+ Nuevo rol") and a per-row edit link.
- A **single form component** handles both create and edit, resolving the mode from the route (`:id` present
  → edit). It respects the contract rules: `scope` disabled on edit, and the whole form read-only for
  system roles. On success it notifies and navigates back to the list; on error it maps `ProblemDetails`
  (field errors → controls, 409 → name, else a global message).

**Tenants** follow the same shape. Two notes worth flagging: `slug` and `type` are set on create and
**immutable on edit** (disabled with a hint, like Roles' `scope`), and the list's `name`/`status`
filters are **wired ahead of API support** — the UI and query params are in place, but `GET /tenants`
does not yet read them, so they no-op until the backend adds them.

**Notification Templates** is a variation worth noting: the API exposes **only list + edit** (`GET`/`PUT
/notification-templates`), so there is **no create and no delete** — the form is edit-only and the list has
no "+ Nuevo" action. Templates are seeded by the backend; their `type` is **immutable** (shown disabled),
and `localization` is read-only but part of the `PUT` body, so its loaded value is re-sent unchanged. The
form has **conditional per-channel sections** (Email / In-App / Push) revealed by their enable toggles, and
the email body is edited with a **WYSIWYG editor** (`ngx-quill`, configured via `provideQuillConfig` in
`app.config.ts`; the Quill theme CSS is registered in `angular.json`). This module also introduced
**grouped sidebar navigation**: a "Notificaciones" parent (collapsible via a signal, no Bootstrap JS) with a
"Plantillas" child.

**Request Categories** is a cross-tenant catalog (`GET/POST/PUT /request-categories`, no `X-Tenant`
header) that lives under the "Solicitudes" sidebar group alongside the requests list. It follows the
standard list + form pattern: `code` is set on create and **immutable on edit** (disabled with a
hint), `isActive` is a boolean toggle, and the list accepts `name`, `code`, and `isActive` filters.

**Requests** is the PQRS management module. It lists cross-tenant requests from `GET /requests`
(filtered by tenant, status, type, priority, visibility, category, or free-text search) and provides
a detail/edit page at `/requests/:id/edit?tenantId=<uuid>`. A request's **category is a `categoryId`**
referencing the tenant-scoped `request-categories` catalog (`GET /request-categories`, `X-Tenant`),
so the edit form renders it as a required `<select>` populated from that tenant's categories. In the
list, the category filter is **dependent on the tenant filter** — it stays disabled until a tenant is
picked, then loads that tenant's categories; the `categoryId` query param is **wired ahead of API
support** (like the tenants list filters) and no-ops until `GET /requests` reads it. The detail page bundles three write
operations in one view: edit request fields (`PUT /requests/{id}`), change lifecycle status with
an optional note (`PUT /requests/{id}/status`), and add a participant
(`POST /requests/{id}/participants`). The participant picker is an **ng-bootstrap `NgbTypeahead`**
autocomplete that searches the tenant's memberships server-side (`GET /memberships?search=`,
debounced, `X-Tenant`-scoped) and submits the chosen membership's `userId` — no raw UUID entry.
Searching memberships (rather than users) guarantees the target already belongs to the tenant.
Because write endpoints require the `X-Tenant` header (a slug), the detail component resolves the
slug from the `tenantId` query param by calling `TenantsService.getById()` before loading the
request detail.

The requests list keeps its **whole state in the query string** — filters, participant, sort and
page — so a reload, a shared link, and the browser's back button from a detail all land on the same
listing. The URL is the source of truth: the component seeds its controls from it on entry and
re-seeds whenever the URL changes without its doing (the sidebar link back to `/requests`, a pasted
link, back/forward), while every filter change mirrors itself back with `replaceUrl: true` so a run
of edits stays a single history entry. A participant filter travels as a bare `participantUserId`
and its name/phone are resolved with `UsersService.getById()`. Row links carry that query string to
the detail as a single `back` param, which the detail's "Volver al listado" and "Cancelar" replay. A
**Limpiar filtros** button drops every filter at once (sorting and page size stay) and is disabled
when none is applied.

**Notification Messages** are the **materialized** (already-sent) notifications, exposed as three
**read-only** paged lists — Email (`GET /messages/email`), Push (`GET /messages/push`), and In-App
(`GET /notifications`). Each is a plain `DataTable` list with its own signal-based service (no forms, no row
actions, since the API has no per-message detail/edit). Email and Push accept a `status` filter
(`AdminDeliveryStatus`: Pending/Sent/Failed); In-App has none. They hang off the same "Notificaciones"
sidebar group as the templates, under the `notification-messages/{email|push|in-app}` routes.

**Knowledge Resources** is the cross-tenant knowledge base. Its list mirrors Announcements — a cross-tenant
`GET /knowledge-resources` (no `X-Tenant` header, filtered by `status`, free-text `category`, and `tenantId`
query params) rendered in a `DataTable` with a per-row edit link that carries the resource's `tenantId` as a
query param. Its create/edit follow the **Requests** write pattern instead: the create/update bodies carry no
`tenantId`, so the operations are tenant-scoped via the `X-Tenant` slug header. On **create** the user picks a
conjunto and its slug is resolved from the loaded catalog; on **edit** the `tenantId` query param is resolved
to a slug via `TenantsService.getById` (the conjunto is then immutable). A resource is always created as a
**Draft** (the create body has no `status`); its lifecycle (`Draft`/`Published`/`Archived`) is driven by the
`status` field, which is therefore only shown in edit mode.

The `DataTable` is generic and presentational: columns are declared as data (value + optional badge/link
functions), pagination is server-side via `PagedResult`, and it renders loading/error/empty states itself.

---

## 7. Conventions

- **Standalone** components, `OnPush`, `inject()` (not constructor DI).
- Native `@if` / `@for` (no `*ngIf` / `*ngFor`).
- kebab-case filenames; `.component.ts` / `.service.ts` / `.store.ts` / `.guard.ts` suffixes.
- DTOs typed exactly as the API returns them (camelCase); not renamed.
- **UI copy in Spanish**; code, identifiers, and docs in English.
- Extend shared components in a **backward-compatible** way (new inputs optional, sensible defaults).

---

## 8. Verification

**No automated test suite** — this project ships no `.spec.ts` files and no test runner, by design.
Verification is **manual**: run the API (`http://localhost:5083`, seeded SuperAdmin) and `npm start`, then
exercise the flow end-to-end (login happy/rejected paths, the feature's CRUD, guard redirects, and error
mapping). Every change must `npm run build` with no type errors.

---

## 9. Setup

```bash
ng new dominodo-admin --style=scss --routing --ssr=false --directory .
npm i @tabler/core @ng-bootstrap/ng-bootstrap @popperjs/core angular-tabler-icons jwt-decode
```

- `app.config.ts` wires the router, `HttpClient` with the two interceptors, and the icons provider.
- `styles.scss` (Tabler + overrides) is registered in `angular.json`; `environment.development.ts` sets `apiBaseUrl`.
- A repo-root `.npmrc` sets `legacy-peer-deps=true` (a stale peer range in `angular-tabler-icons`, runtime-compatible).
- Tabler v1 uses legacy Sass `@import`, so its deprecation warnings during build are expected and originate in Tabler.
