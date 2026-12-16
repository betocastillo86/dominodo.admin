/** Body for `POST /chat-simulation` (camelCase, do not rename). */
export interface AdminSimulateChatRequest {
  phone: string;
  text: string | null;
  media?: AdminChatMediaRef[];
  /**
   * Id of a tapped button, sent with its label as `text` — the way Twilio delivers a tap (Domi
   * ADR-0016 §12). Not checked against the conversation: a stale id is read by Domi as typed text.
   */
  choiceId?: string;
  /** Engine the turn runs on; the API reads an absent value as `Resident` (Domi ADR-0023 §12). */
  audience?: ChatAudience;
}

/**
 * Which of Domi's engines a simulated turn addresses (Domi ADR-0023 §12), standing in for the
 * WhatsApp number the message would have been sent to: the resident agent, or the portería menu
 * the phone's guard-post membership drives. The same phone keeps one thread per audience, so the
 * pull and the reset must name it too. Spelled as the API's enum (`DomiChatAudience`).
 */
export type ChatAudience = 'Resident' | 'Guard';

export const CHAT_AUDIENCE_LABELS: Record<ChatAudience, string> = {
  Resident: 'Residente',
  Guard: 'Portería',
};

/**
 * A phone the gate offers so the operator does not have to type it: a resident who already talked
 * to Domi, or a guard post (a user with the Vigilante role). Client-only view model.
 */
export interface ChatPhoneSuggestion {
  phone: string;
  /** The user's name; residents come from Domi's transcript, which does not carry one. */
  name: string | null;
  /** Conjunto names (or slugs when the catalog did not load); a guard post may serve several. */
  tenants: string[];
  /** Last turn for a resident, membership date for a guard post. ISO; may be null. */
  at: string | null;
}

/**
 * A file already uploaded through `POST /chat-simulation/media`. `url` is Domi's own pointer
 * (`domi-testchat:…`), NOT something the browser can fetch — the preview comes from the local
 * `File`, never from this (Domi ADR-0012 §18).
 */
export interface AdminChatMediaRef {
  url: string;
  contentType: string;
}

/** Response of `POST /chat-simulation/media`. The pointer expires. */
export interface AdminChatMediaResponse extends AdminChatMediaRef {
  expiresAtUtc: string;
}

/** Response of `POST /chat-simulation`. */
export interface AdminSimulateChatResponse {
  reply: string;
  /** Same shape as on the transcript. The simulator paints from the pull, never from this. */
  bubbles?: ChatBubbleResponse[];
}

/** One button Domi offered: `label` is what the resident sees, `id` what a tap sends back. */
export interface ChatChoiceResponse {
  id: string;
  label: string;
}

/**
 * One message WhatsApp would show for a transcript row (Domi ADR-0016 §12): a reply with a lead
 * leaves as two. `interactive` means "would render `choices` as buttons" under the environment's
 * CURRENT Twilio templates — never "was delivered"; a non-interactive bubble still lists the
 * choices the core offered, which WhatsApp would show as plain text. `imageUrl` is set on the card
 * twin (picture + body + buttons) and on a text-less bubble that is a picture of its own, sent ahead
 * of the text (the visit QR pass, Domi ADR-0021 §14). Either may be an expired SAS.
 */
export interface ChatBubbleResponse {
  text: string;
  imageUrl: string | null;
  choices: ChatChoiceResponse[];
  interactive: boolean;
}

export type ChatMessageRole = 'Unknown' | 'User' | 'Assistant' | 'System';

export interface ChatMessageResponse {
  turnNumber: number;
  role: ChatMessageRole;
  text: string;
  createdAtUtc: string;
  correlationId: string | null;
  /** Absent on transcripts from a Domi that predates it; tolerate both. */
  media?: ChatMessageMediaResponse[];
  /** What WhatsApp would show. Absent on an older API/Domi; rows written before §12 read as one plain bubble. */
  bubbles?: ChatBubbleResponse[];
  /** On a `User` row, the id of the button the resident tapped; `null` for typed text. */
  choiceId?: string | null;
}

/**
 * A file Domi delivered with a message — today the image on an administration comment, which
 * reaches the resident as a `System` notice (API ADR-0033). `url` is a read SAS the browser can
 * fetch; it is not re-minted, so an old transcript may show a broken image.
 */
export interface ChatMessageMediaResponse {
  url: string;
  contentType: string;
  expiresAtUtc: string | null;
}

/**
 * One page of Domi's persisted transcript. `resetAfterTurn` is the highest turn that
 * belongs to a conversation the operator has since reset (`0` = never reset): the
 * default view starts AFTER that cut, so those turns are hidden even at `afterTurn=0`
 * unless `includeBeforeReset` is passed. Nothing is ever deleted.
 */
export interface ChatTranscriptResponse {
  conversationId: string | null;
  cursor: number;
  resetAfterTurn: number;
  messages: ChatMessageResponse[];
}

/** `title` of the ProblemDetails the API returns on the chat routes (it carries the error code). */
export const CHAT_NO_CONVERSATION = 'Chat.NoConversation';
export const CHAT_INVALID_PHONE = 'Chat.InvalidPhone';
export const CHAT_MEDIA_REJECTED = 'Chat.MediaRejected';

/** What the simulator accepts, mirroring Domi's `Attachments` limits so the operator is told early. */
export const CHAT_MEDIA_TYPES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
];

export const CHAT_MEDIA_MAX_BYTES = 5 * 1024 * 1024;

/** Attachments one turn may carry; the API refuses the sixth. */
export const CHAT_MEDIA_MAX_FILES = 5;

/**
 * Why `DELETE /chat-simulation/{phone}` failed. `no-conversation` (404) is the benign
 * one: the number never wrote, so there was simply nothing to reset — not an incident.
 */
export type ChatResetFailureKind = 'no-conversation' | 'invalid-phone' | 'upstream' | 'unknown';

export interface ChatResetFailure {
  kind: ChatResetFailureKind;
  message: string;
}

/** Direction of a chat bubble relative to the operator simulating the user. */
export type ChatDirection = 'outgoing' | 'incoming';

/** Delivery state of an outgoing bubble; incoming bubbles are always `sent`. */
export type ChatBubbleStatus = 'sending' | 'sent' | 'error';

/**
 * Client-only view model for a rendered chat message. Not persisted anywhere:
 * these conversations live only in the component's signal state.
 */
export interface ChatBubble {
  id: string;
  direction: ChatDirection;
  text: string;
  sentAt: Date;
  status: ChatBubbleStatus;
  turnNumber?: number;
  role?: ChatMessageRole;
  /** Local previews of the files the operator attached; object URLs, revoked when the thread resets. */
  attachments?: ChatAttachmentPreview[];
  /**
   * The WhatsApp messages this row renders as, in order — never empty. A typed turn, an older
   * row and an optimistic bubble are a single part carrying `text`.
   */
  parts: ChatBubblePart[];
  /** Set when the turn was a button tap rather than typed text. */
  choiceId?: string | null;
}

/** One visual bubble of a row, with the buttons that hang below it. */
export interface ChatBubblePart {
  text: string;
  imageUrl: string | null;
  choices: ChatChoiceResponse[];
  /** False: WhatsApp would print the choices as text, so the panel shows them but does not let them be tapped. */
  interactive: boolean;
}

export interface ChatAttachmentPreview {
  name: string;
  contentType: string;
  /** `null` for anything that is not an image — a PDF renders as a chip, not a thumbnail. */
  objectUrl: string | null;
}

/**
 * A file sitting in the composer, waiting for the turn that uploads and sends it. The `File`
 * never reaches a bubble: once the turn goes out only its `preview` survives, so the thread
 * holds no file handles.
 */
export interface PendingAttachment {
  id: string;
  file: File;
  preview: ChatAttachmentPreview;
}

/**
 * What the thread renders: bubbles plus the marker for the cut. `archived` is pre-computed
 * rather than derived in the template because it is not simply "behind the cut": a thread
 * that lies *entirely* behind it is the conversation the operator just had, and the marker
 * closing it already says so — dimming all of it would contrast it against nothing.
 */
export type ChatThreadItem =
  | { kind: 'message'; id: string; message: ChatBubble; archived: boolean }
  | { kind: 'reset'; id: string; turnNumber: number };
