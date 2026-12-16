import { DatePipe } from '@angular/common';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  Injector,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  AbstractControl,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  ValidationErrors,
  Validators,
} from '@angular/forms';
import { EMPTY, interval, Subscription, catchError, finalize, startWith, switchMap } from 'rxjs';
import { TablerIconComponent } from 'angular-tabler-icons';
import { PageHeaderComponent } from '../../../shared/ui/page-header/page-header.component';
import { ChatChoicesComponent } from '../chat-choices/chat-choices.component';
import { TenantDto } from '../../tenants/data-access/tenant.models';
import { NotificationService } from '../../../core/notifications/notification.service';
import {
  ChatMediaUploadError,
  ChatSimulationService,
} from '../data-access/chat-simulation.service';
import {
  CHAT_AUDIENCE_LABELS,
  CHAT_MEDIA_MAX_BYTES,
  CHAT_MEDIA_MAX_FILES,
  CHAT_MEDIA_TYPES,
  ChatAttachmentPreview,
  ChatAudience,
  ChatBubble,
  ChatBubblePart,
  ChatBubbleResponse,
  ChatChoiceResponse,
  ChatDirection,
  ChatPhoneSuggestion,
  ChatMessageMediaResponse,
  ChatMessageRole,
  ChatThreadItem,
  ChatTranscriptResponse,
  PendingAttachment,
} from '../data-access/chat-simulation.models';

const POLL_INTERVAL_MS = 4000;

/** Separators the operator may paste inside a number; Domi strips them too. */
const PHONE_SEPARATORS = /[\s().-]/g;

/** Domi's canonical sender id (ADR-0012): bare E.164, no leading zero. */
const E164 = /^\+[1-9]\d{6,14}$/;

/**
 * Canonical form of whatever the operator typed. Any spelling of a number resolves to
 * the same conversation on Domi's side, so the panel sends the canonical one and the
 * transcript, the reset and the session all key off the same string.
 */
function canonicalPhone(value: string): string {
  const cleaned = value.trim().replace(PHONE_SEPARATORS, '');
  return cleaned.startsWith('+') ? cleaned : `+${cleaned}`;
}

/** A bubble with no picture and no buttons: typed text, an optimistic turn, an older row. */
function plainPart(text: string): ChatBubblePart {
  return { text, imageUrl: null, choices: [], interactive: false };
}

function e164Validator(control: AbstractControl): ValidationErrors | null {
  const value = (control.value as string | null)?.trim();
  if (!value) {
    return null;
  }
  return E164.test(canonicalPhone(value)) ? null : { e164: true };
}

/**
 * Domi chat simulator. The operator enters a phone number, then exchanges messages
 * with Domi in a chat-style UI.
 *
 * The component polls GET …/messages?afterTurn= every POLL_INTERVAL_MS ms and merges
 * new turns into the bubble list deduplicating by turnNumber. The POST reply is not
 * painted directly — all turns arrive through the transcript.
 *
 * Reset semantics (Domi ADR-0004 §13–§14): DELETE clears the agent's conversational
 * state but NEVER deletes the transcript — it stamps a cut on it, reported back as
 * `resetAfterTurn`, and the pull hides everything up to that cut by default. So the
 * screen empties after a reset while the audit trail survives, readable on demand via
 * `includeBeforeReset`. A 404 on the reset means the number simply never wrote: a
 * benign outcome, not a failure.
 *
 * The cut is NOT only ours any more (Domi ADR-0004 §18–§19): Domi closes a conversation
 * by itself when a request is created, and stamps the cut on the very turn that carries
 * the goodbye. The default pull starts after the cut, so that last turn would never
 * arrive — `pullAcrossCut()` is what goes and gets it. See `archiveFloor`.
 *
 * Audience (Domi ADR-0023 §12): one phone holds two independent threads on Domi — the resident
 * agent and the portería menu, the one a guard post's membership drives. The operator picks which
 * one to talk to; every send, pull and reset names it, and switching rehydrates the other thread
 * from scratch. Nothing is shared between them: not the cursor, not the cut, not the reset.
 */
@Component({
  selector: 'app-chat-simulation',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    DatePipe,
    PageHeaderComponent,
    TablerIconComponent,
    ChatChoicesComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './chat-simulation.component.html',
  styleUrl: './chat-simulation.component.scss',
})
export class ChatSimulationComponent {
  private readonly chatService = inject(ChatSimulationService);
  private readonly notifications = inject(NotificationService);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  /** Active phone number; null shows the phone gate. */
  readonly phone = signal<string | null>(null);

  /** Which of the phone's threads is on screen: the resident agent or the portería menu. */
  readonly audience = signal<ChatAudience>('Resident');
  readonly audiences: readonly ChatAudience[] = ['Resident', 'Guard'];
  readonly audienceLabels = CHAT_AUDIENCE_LABELS;

  /**
   * Phones the gate offers for the selected audience: the latest residents who wrote to Domi, or
   * the latest guard posts. A failure only hides the list — typing the number still works.
   */
  readonly suggestions = signal<ChatPhoneSuggestion[]>([]);
  readonly suggestionsLoading = signal(false);
  readonly suggestionsFailed = signal(false);
  private suggestionsSub?: Subscription;

  /** Conjuntos the suggestions can be narrowed to; empty when the catalog did not load. */
  readonly tenants = signal<TenantDto[]>([]);
  /** Slug of the conjunto the suggestions are narrowed to; blank = every conjunto. */
  readonly tenantFilter = new FormControl('', { nonNullable: true });
  readonly messages = signal<ChatBubble[]>([]);
  readonly sending = signal(false);

  /** Files waiting to ride with the next turn, in the order they were picked. */
  readonly attachments = signal<PendingAttachment[]>([]);

  /** Room left in the turn: drives the attach button and the counter beside the chips. */
  readonly attachmentSlots = computed(() => CHAT_MEDIA_MAX_FILES - this.attachments().length);

  /** Exposed for the template's counter. */
  readonly maxAttachments = CHAT_MEDIA_MAX_FILES;

  readonly resetting = signal(false);
  readonly error = signal<string | null>(null);
  readonly cursor = signal(0);
  readonly conversationId = signal<string | null>(null);
  readonly polling = signal(false);
  readonly pollError = signal<string | null>(null);

  /** Highest turn belonging to a conversation already reset; 0 = never reset. */
  readonly resetAfterTurn = signal(0);
  /** When on, the pull ignores the cut and returns the whole audit trail. */
  readonly includeBeforeReset = signal(false);

  /** True when this number carries archived turns the default view is hiding. */
  readonly hasArchivedHistory = computed(() => this.resetAfterTurn() > 0);

  /**
   * The rendered thread: bubbles plus the cut marker, inserted before the first turn that
   * survives the cut — or at the end when nothing does, which is what a conversation Domi
   * just closed looks like. The marker only shows up once turns from behind the cut are on
   * screen, so the default view never renders a dangling separator.
   */
  readonly thread = computed<ChatThreadItem[]>(() => {
    const cut = this.resetAfterTurn();
    const bubbles = this.messages();
    const isBehindCut = (b: ChatBubble) => b.turnNumber != null && b.turnNumber <= cut;
    const item = (message: ChatBubble, archived: boolean) =>
      ({ kind: 'message', id: message.id, message, archived }) as const;

    if (cut <= 0 || !bubbles.some(isBehindCut)) {
      return bubbles.map((message) => item(message, false));
    }

    // Dim the archive only when something on screen survives the cut. Since Domi closes a
    // conversation on its own, the common shape is a thread that lies entirely behind the
    // cut — the conversation the operator just finished. Greying all of it says nothing.
    const divides = bubbles.some((b) => !isBehindCut(b));

    const items: ChatThreadItem[] = [];
    let divided = false;
    for (const message of bubbles) {
      if (!divided && !isBehindCut(message)) {
        items.push({ kind: 'reset', id: `reset-${cut}`, turnNumber: cut });
        divided = true;
      }
      items.push(item(message, divides && isBehindCut(message)));
    }
    // Nothing since the cut: it closes the thread.
    if (!divided) {
      items.push({ kind: 'reset', id: `reset-${cut}`, turnNumber: cut });
    }
    return items;
  });

  readonly phoneControl = new FormControl('', {
    nonNullable: true,
    validators: [Validators.required, e164Validator],
  });
  readonly phoneForm = new FormGroup({ phone: this.phoneControl });

  readonly messageControl = new FormControl('', { nonNullable: true });
  readonly messageForm = new FormGroup({ message: this.messageControl });

  private readonly scrollAnchor = viewChild<ElementRef<HTMLElement>>('scrollAnchor');
  private pollSub?: Subscription;

  /**
   * The cut this screen settled on when it first pulled, and the floor every read across a
   * later cut starts from. `null` until that first pull answers: whatever was already behind
   * the cut on arrival is archive the operator did not ask for, so it must never be dragged
   * back in — only turns cut away *while we were watching* are ours to recover.
   */
  private archiveFloor: number | null = null;

  /** A read across the cut is in flight; it is never chained onto itself. */
  private crossingCut = false;

  constructor() {
    this.loadSuggestions();
    this.chatService
      .tenantCatalog()
      .pipe(takeUntilDestroyed())
      .subscribe((tenants) =>
        this.tenants.set([...tenants].sort((a, b) => a.name.localeCompare(b.name, 'es'))),
      );
    this.tenantFilter.valueChanges.pipe(takeUntilDestroyed()).subscribe(() => this.loadSuggestions());
    this.destroyRef.onDestroy(() => this.suggestionsSub?.unsubscribe());
  }

  /** Opens the conversation for a suggested phone, as if it had been typed. */
  pickSuggestion(suggestion: ChatPhoneSuggestion): void {
    this.phoneControl.setValue(suggestion.phone);
    this.startConversation();
  }

  /** The conjunto the filter names, or null for every conjunto (or a slug no longer in the catalog). */
  private selectedTenant(): TenantDto | null {
    const slug = this.tenantFilter.value;
    return slug ? (this.tenants().find((t) => t.slug === slug) ?? null) : null;
  }

  /** (Re)loads the gate's suggestions for the current audience, dropping any load in flight. */
  loadSuggestions(): void {
    this.suggestionsSub?.unsubscribe();
    this.suggestions.set([]);
    this.suggestionsFailed.set(false);
    this.suggestionsLoading.set(true);
    this.suggestionsSub = this.chatService
      .suggestions(this.audience(), this.selectedTenant())
      .pipe(finalize(() => this.suggestionsLoading.set(false)))
      .subscribe({
        next: (items) => this.suggestions.set(items),
        error: () => this.suggestionsFailed.set(true),
      });
  }

  /** Enters the conversation for the typed phone and starts live polling (rehydrates from afterTurn=0). */
  startConversation(): void {
    if (this.phoneControl.invalid) {
      this.phoneControl.markAsTouched();
      return;
    }
    this.phone.set(canonicalPhone(this.phoneControl.value));
    this.enterThread();
  }

  /**
   * Picks the engine the next turns go to. On the gate it only preselects; inside a conversation
   * it swaps the thread on screen for the same phone's other one, pulled from scratch — the two
   * threads share no cursor, no cut and no session on Domi's side.
   */
  setAudience(audience: ChatAudience): void {
    if (audience === this.audience() || this.sending() || this.resetting()) {
      return;
    }
    this.audience.set(audience);
    if (this.phone()) {
      this.stopPolling();
      this.enterThread();
    } else {
      this.loadSuggestions();
    }
  }

  /** Starts the current phone + audience thread from an empty screen (rehydrates from afterTurn=0). */
  private enterThread(): void {
    this.includeBeforeReset.set(false);
    this.resetAfterTurn.set(0);
    this.archiveFloor = null;
    this.conversationId.set(null);
    this.dropThread();
    this.clearAttachments();
    this.cursor.set(0);
    this.error.set(null);
    this.pollError.set(null);
    this.startPolling();
  }

  /**
   * Adds the picked files to the turn. Type, size and the per-turn count are checked here against
   * the same limits the API enforces, so the operator hears about a bad file before a round trip —
   * the API checks again, and Domi after it. A file that does not pass is named and the rest still
   * go in: rejecting the whole pick over one oversized photo would make the operator start over.
   */
  onFilesSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const picked = Array.from(input.files ?? []);
    // Clearing the input lets the same file be picked again after it has been removed.
    input.value = '';
    if (!picked.length) {
      return;
    }

    const slots = this.attachmentSlots();
    const accepted: PendingAttachment[] = [];
    const refused: string[] = [];

    for (const file of picked) {
      if (!CHAT_MEDIA_TYPES.includes(file.type)) {
        refused.push(`«${file.name}»: no es una imagen ni un PDF`);
      } else if (file.size > CHAT_MEDIA_MAX_BYTES) {
        refused.push(`«${file.name}»: supera el límite de 5 MB`);
      } else if (accepted.length >= slots) {
        refused.push(`«${file.name}»: un mensaje admite ${CHAT_MEDIA_MAX_FILES} archivos`);
      } else {
        accepted.push({
          id: crypto.randomUUID(),
          file,
          preview: {
            name: file.name,
            contentType: file.type,
            objectUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
          },
        });
      }
    }

    if (accepted.length) {
      this.attachments.update((list) => [...list, ...accepted]);
    }
    this.error.set(refused.length ? `Sin adjuntar — ${refused.join('; ')}.` : null);
  }

  /** Drops one pending file. Its object URL is revoked here, never in the thread. */
  removeAttachment(id: string): void {
    const target = this.attachments().find((pending) => pending.id === id);
    if (target?.preview.objectUrl) {
      URL.revokeObjectURL(target.preview.objectUrl);
    }
    this.attachments.update((list) => list.filter((pending) => pending.id !== id));
  }

  /** Empties the composer, revoking the previews it still owns. */
  clearAttachments(): void {
    for (const pending of this.attachments()) {
      if (pending.preview.objectUrl) {
        URL.revokeObjectURL(pending.preview.objectUrl);
      }
    }
    this.attachments.set([]);
  }

  /**
   * Sends the turn: the files go up first — one call each — and then the message carries the
   * pointers they minted. The order is not ours to choose: the API only accepts a pointer it
   * has just issued, so an upload that fails stops the turn before it is sent.
   *
   * The reply arrives through the transcript via pullOnce() — a turn carrying only files answers
   * empty (Domi ADR-0012 §16), so nothing is painted from the POST either way.
   */
  sendMessage(): void {
    const phone = this.phone();
    const text = this.messageControl.value.trim();
    const pending = this.attachments();
    if (!phone || (!text && !pending.length) || this.sending()) {
      return;
    }

    this.messageControl.setValue('');
    // The previews now belong to the bubble; the composer's slots are free again.
    this.attachments.set([]);
    this.dispatch(phone, text, pending);
  }

  /**
   * Sends a button tap the way Twilio delivers one: the label as text, the id as `choiceId`
   * (Domi ADR-0016 §12). Any button in the thread is tappable, old ones included — WhatsApp lets
   * the resident tap a stale card, and that is exactly the path Domi's guard must be tested on
   * (it reads a stale id as typed text). A tap carries no files and leaves the composer as it is.
   */
  tapChoice(choice: ChatChoiceResponse): void {
    const phone = this.phone();
    if (!phone || this.sending() || this.resetting()) {
      return;
    }
    this.dispatch(phone, choice.label, [], choice.id);
  }

  /**
   * Sends a choice WhatsApp would print as text, the way a resident would answer it: the label as
   * typed text, with no choice id. Pending attachments stay in the composer for the next turn.
   */
  typeChoice(choice: ChatChoiceResponse): void {
    const phone = this.phone();
    if (!phone || this.sending() || this.resetting()) {
      return;
    }
    this.dispatch(phone, choice.label, []);
  }

  /** Paints the optimistic bubble, uploads the turn's files and sends it. */
  private dispatch(
    phone: string,
    text: string,
    pending: PendingAttachment[],
    choiceId?: string,
  ): void {
    const audience = this.audience();
    const outgoing: ChatBubble = {
      id: crypto.randomUUID(),
      direction: 'outgoing',
      text,
      sentAt: new Date(),
      status: 'sending',
      parts: [plainPart(text)],
      ...(choiceId ? { choiceId } : {}),
      ...(pending.length ? { attachments: pending.map((item) => item.preview) } : {}),
    };
    this.messages.update((list) => [...list, outgoing]);
    this.error.set(null);
    this.sending.set(true);
    this.scrollToBottom();

    this.chatService
      .uploadAll(pending.map((item) => item.file))
      .pipe(
        switchMap((media) =>
          this.chatService.send(phone, audience, text || null, media, choiceId),
        ),
        finalize(() => this.sending.set(false)),
      )
      .subscribe({
        next: () => {
          this.markStatus(outgoing.id, 'sent');
          this.pullOnce();
        },
        error: (err: unknown) => {
          this.markStatus(outgoing.id, 'error');
          // A refused upload already names the file it was; anything else is the turn failing.
          this.error.set(
            err instanceof ChatMediaUploadError ? err.message : this.chatService.toError(err),
          );
          this.scrollToBottom();
        },
      });
  }

  /**
   * Resets Domi's conversation for the current phone. On success the screen empties:
   * the transcript survives behind the cut, so nothing is lost — it moves out of the
   * default view. A 404 means there was nothing to reset, which lands the operator in
   * the same place, so it is reported as information rather than an error. Any other
   * failure leaves the thread untouched: nothing was reset, and saying otherwise lies.
   */
  resetConversation(): void {
    const phone = this.phone();
    if (!phone || this.sending() || this.resetting()) {
      return;
    }

    const wasPolling = this.polling();
    this.resetting.set(true);
    this.stopPolling();
    this.chatService
      .reset(phone, this.audience())
      .pipe(finalize(() => this.resetting.set(false)))
      .subscribe({
        next: () => {
          this.afterReset();
          // The portería reset keeps the post's link and only rewinds the menu (Domi ADR-0023 §12).
          this.notifications.success(
            this.audience() === 'Guard'
              ? 'La portería volvió al menú principal. El historial anterior queda archivado.'
              : 'Conversación reiniciada. El historial anterior queda archivado.',
          );
        },
        error: (err: unknown) => {
          const failure = this.chatService.toResetFailure(err);
          if (failure.kind === 'no-conversation') {
            this.afterReset();
            this.notifications.info(failure.message);
            return;
          }
          // Nothing changed upstream, so the thread stays and the live view goes back
          // to whatever the operator had it on.
          this.notifications.error(failure.message);
          if (wasPolling) {
            this.startPolling();
          }
        },
      });
  }

  /** Returns to the phone gate. The conversation on Domi is left as it is. */
  changePhone(): void {
    if (this.sending() || this.resetting()) {
      return;
    }
    this.stopPolling();
    this.phone.set(null);
    this.dropThread();
    this.clearAttachments();
    this.error.set(null);
    this.cursor.set(0);
    this.conversationId.set(null);
    this.pollError.set(null);
    this.resetAfterTurn.set(0);
    this.includeBeforeReset.set(false);
    this.archiveFloor = null;
    this.phoneControl.reset('');
    this.messageControl.reset('');
    // The gate is back: refresh, since the number just used is now among the latest.
    this.loadSuggestions();
  }

  /** Switches between the post-reset view and the full audit trail, then rehydrates. */
  toggleHistory(): void {
    if (this.sending() || this.resetting()) {
      return;
    }
    this.includeBeforeReset.update((value) => !value);
    this.rehydrate();
  }

  /** Pauses or resumes the live polling. */
  togglePolling(): void {
    if (this.polling()) {
      this.stopPolling();
    } else {
      this.startPolling();
    }
  }

  /**
   * Pictures Domi sent whose link no longer loads. Both the card picture and the visit QR pass
   * are short-lived SAS links (the pass lives 15 min), so reopening an older thread finds them
   * expired; the bubble says so instead of painting a broken image.
   */
  readonly expiredImages = signal<ReadonlySet<string>>(new Set());

  markImageExpired(url: string): void {
    this.expiredImages.update((set) => new Set(set).add(url));
  }

  /** Id of the message whose text was just copied; drives the transient "copied" feedback. */
  readonly copiedId = signal<string | null>(null);
  private copiedTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Copies one visual bubble's text to the clipboard and briefly flags it as copied. `key` tells
   * apart the bubbles of a row that WhatsApp splits in two.
   */
  copyText(text: string, key: string): void {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        this.copiedId.set(key);
        if (this.copiedTimer) {
          clearTimeout(this.copiedTimer);
        }
        this.copiedTimer = setTimeout(() => this.copiedId.set(null), 1500);
      })
      .catch(() => this.notifications.error('No se pudo copiar el mensaje.'));
  }

  /** Clears the local thread after a reset landed; the cut is re-read from the next pull. */
  private afterReset(): void {
    this.dropThread();
    this.error.set(null);
    this.cursor.set(0);
    this.pollError.set(null);
    this.archiveFloor = null;
    // The new default view starts after the fresh cut; the archive stays one click away.
    this.includeBeforeReset.set(false);
    this.startPolling();
  }

  /**
   * Empties the thread, revoking the object URLs its previews hold. Every place that drops the
   * on-screen conversation goes through here, or a long session leaks one blob per photo sent.
   */
  private dropThread(): void {
    for (const bubble of this.messages()) {
      for (const preview of bubble.attachments ?? []) {
        // Media Domi delivered is a remote URL, not a blob this screen created.
        if (preview.objectUrl?.startsWith('blob:')) {
          URL.revokeObjectURL(preview.objectUrl);
        }
      }
    }
    this.messages.set([]);
  }

  /** Drops the on-screen thread and pulls it again from turn 0 under the current view. */
  private rehydrate(): void {
    this.dropThread();
    this.cursor.set(0);
    this.pollError.set(null);
    this.archiveFloor = null;
    if (this.polling()) {
      this.startPolling();
    } else {
      this.pullOnce();
    }
  }

  private startPolling(): void {
    this.stopPolling();
    const phone = this.phone();
    if (!phone) return;
    const audience = this.audience();

    this.pollSub = interval(POLL_INTERVAL_MS)
      .pipe(
        startWith(0),
        switchMap(() =>
          this.chatService
            .getMessages(phone, audience, this.cursor(), this.includeBeforeReset())
            .pipe(
              catchError((err: unknown) => {
                this.pollError.set(this.chatService.toError(err));
                return EMPTY;
              }),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((resp) => this.mergeTranscript(resp));
    this.polling.set(true);
  }

  private stopPolling(): void {
    this.pollSub?.unsubscribe();
    this.pollSub = undefined;
    this.polling.set(false);
  }

  private pullOnce(): void {
    const phone = this.phone();
    if (!phone) return;
    const audience = this.audience();
    this.chatService
      .getMessages(phone, audience, this.cursor(), this.includeBeforeReset())
      .subscribe({
        next: (resp) => this.mergeIfCurrent(phone, audience, resp),
        error: (err: unknown) => this.pollError.set(this.chatService.toError(err)),
      });
  }

  /**
   * Merges a one-off pull only if the screen still shows the thread it was asked for. The poll is
   * cancelled on every switch, but a single pull is not: a delta of the resident thread landing on
   * the portería one would mix two conversations and push the cursor past turns never shown.
   */
  private mergeIfCurrent(phone: string, audience: ChatAudience, resp: ChatTranscriptResponse): void {
    if (phone === this.phone() && audience === this.audience()) {
      this.mergeTranscript(resp);
    }
  }

  /**
   * Merges a transcript response into the bubble list, deduplicating by the
   * `turnNumber:role` pair. Domi persists the User turn and its Assistant reply
   * under the SAME turnNumber, so deduping by turnNumber alone would drop the
   * reply — the pair keys them apart. User turns replace the oldest optimistic
   * outgoing bubble (no turnNumber); other roles are appended as incoming.
   * Cursor advances monotonically; `resetAfterTurn` is authoritative on every page.
   */
  private mergeTranscript(resp: ChatTranscriptResponse): void {
    const keyOf = (turnNumber: number, role: ChatMessageRole) => `${turnNumber}:${role}`;
    const seen = new Set(
      this.messages()
        .filter((m) => m.turnNumber != null && m.role != null)
        .map((m) => keyOf(m.turnNumber!, m.role!)),
    );

    // Order by turnNumber, then by role so User renders above its Assistant reply.
    const sorted = [...resp.messages].sort(
      (a, b) => a.turnNumber - b.turnNumber || this.roleRank(a.role) - this.roleRank(b.role),
    );
    let currentList = this.messages();
    let added = 0;

    for (const msg of sorted) {
      const key = keyOf(msg.turnNumber, msg.role);
      if (seen.has(key)) continue;
      seen.add(key);

      const delivered = this.toPreviews(msg.media);
      let bubble: ChatBubble = {
        id: crypto.randomUUID(),
        direction: this.mapRole(msg.role),
        text: msg.text,
        sentAt: new Date(msg.createdAtUtc),
        status: 'sent',
        turnNumber: msg.turnNumber,
        role: msg.role,
        parts: this.toParts(msg.text, msg.bubbles, delivered),
        choiceId: msg.choiceId ?? null,
      };

      if (delivered.length) {
        bubble = { ...bubble, attachments: delivered };
      }

      if (msg.role === 'User') {
        // The oldest optimistic bubble is the turn that just landed (they replace in send order).
        const idx = currentList.findIndex(
          (m) => m.direction === 'outgoing' && m.turnNumber == null,
        );
        if (idx >= 0) {
          // A User turn's media is Domi's own pointer, never a browser URL, so the bubble being
          // replaced holds the ONLY record of what went out. Hand the previews to the turn
          // replacing it, or the photo vanishes one poll after it was sent — and its object URL
          // leaks with it.
          const optimistic = currentList[idx];
          if (optimistic.attachments) {
            bubble = { ...bubble, attachments: optimistic.attachments };
          }
          currentList = [...currentList.slice(0, idx), ...currentList.slice(idx + 1)];
        }
      }

      currentList = [...currentList, bubble];
      added++;
    }

    if (added > 0) {
      this.messages.set(currentList);
      this.scrollToBottom();
    }

    this.cursor.set(Math.max(this.cursor(), resp.cursor));
    this.conversationId.set(resp.conversationId);

    // The cut moved past our cursor: turns were closed away between two pulls and the default
    // view will never hand them over. Go read them, from no earlier than the cut this screen
    // had already settled on. The new cut is deliberately NOT published yet — that pull
    // publishes it, which keeps the separator from landing above a bubble it is about to
    // replace, and leaves the next poll free to try again if this read fails.
    if (!this.crossingCut && this.archiveFloor !== null && resp.resetAfterTurn > this.cursor()) {
      this.pullAcrossCut(Math.max(this.cursor(), this.archiveFloor));
      return;
    }

    this.resetAfterTurn.set(resp.resetAfterTurn);
    this.archiveFloor ??= resp.resetAfterTurn;
  }

  /**
   * Pulls the turns a close swallowed: the same read, ignoring the cut, starting at
   * `afterTurn`. Domi stamps the cut on the turn it is answering (ADR-0004 §19), so a
   * conversation it closes by itself buries its own goodbye behind it. Bounded by the
   * caller to what came after the previous cut, so recovering one closing turn never drags
   * the whole archive onto the screen.
   *
   * The flag is held across the merge, not just the request: a cut the pull cannot reach
   * past (an upstream `resetAfterTurn` beyond the last turn) would otherwise re-arm the
   * condition and spin. Held, the retry falls back to the 4 s poll, which is a safe rhythm.
   */
  private pullAcrossCut(afterTurn: number): void {
    const phone = this.phone();
    if (!phone) return;
    const audience = this.audience();
    this.crossingCut = true;
    this.chatService
      .getMessages(phone, audience, afterTurn, true)
      .pipe(finalize(() => (this.crossingCut = false)))
      .subscribe({
        next: (resp) => this.mergeIfCurrent(phone, audience, resp),
        error: (err: unknown) => this.pollError.set(this.chatService.toError(err)),
      });
  }

  /**
   * Previews for the media Domi delivered with a message. Only http(s) URLs render: anything
   * else (a `domi-testchat:` pointer on a User turn) is nothing the browser can fetch.
   */
  private toPreviews(media: ChatMessageMediaResponse[] | undefined): ChatAttachmentPreview[] {
    return (media ?? [])
      .filter((item) => /^https?:\/\//i.test(item.url))
      .map((item) => ({
        name: item.contentType.startsWith('image/') ? 'Imagen adjunta' : 'Archivo adjunto',
        contentType: item.contentType,
        objectUrl: item.contentType.startsWith('image/') ? item.url : null,
      }));
  }

  /**
   * The WhatsApp bubbles a row renders as. Domi already split the text (lead first) and decided
   * which bubbles carry buttons, so the panel only paints; a row with no `bubbles` — an older Domi,
   * or one written before ADR-0016 §12 — is its whole text in one bubble. A picture already shown
   * as delivered media is not painted twice.
   */
  private toParts(
    text: string,
    bubbles: ChatBubbleResponse[] | undefined,
    delivered: ChatAttachmentPreview[],
  ): ChatBubblePart[] {
    if (!bubbles?.length) {
      return [plainPart(text)];
    }
    const shown = new Set(delivered.map((item) => item.objectUrl));
    return bubbles.map((b) => ({
      text: b.text ?? '',
      imageUrl: b.imageUrl && /^https?:\/\//i.test(b.imageUrl) && !shown.has(b.imageUrl) ? b.imageUrl : null,
      choices: (b.choices ?? []).filter((c) => !!c?.id),
      interactive: b.interactive,
    }));
  }

  private mapRole(role: ChatMessageRole): ChatDirection {
    return role === 'User' ? 'outgoing' : 'incoming';
  }

  /** Render order within a single turnNumber (matches the API's convention). */
  private roleRank(role: ChatMessageRole): number {
    switch (role) {
      case 'User':
        return 0;
      case 'Assistant':
        return 1;
      case 'System':
        return 2;
      default:
        return 3;
    }
  }

  private markStatus(id: string, status: ChatBubble['status']): void {
    this.messages.update((list) => list.map((m) => (m.id === id ? { ...m, status } : m)));
  }

  private scrollToBottom(): void {
    afterNextRender(
      () => this.scrollAnchor()?.nativeElement.scrollIntoView({ block: 'end' }),
      { injector: this.injector },
    );
  }
}
