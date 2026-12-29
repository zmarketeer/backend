import { z } from 'zod';

/**
 * What the console is allowed to know about the WhatsApp link.
 *
 * Four states, and the difference between the last two is the whole point of the screen: DISCONNECTED
 * means this deployment still holds credentials and is trying to bring the link back, NOT_LINKED means
 * there is nothing to bring back and somebody has to pair a number. A console that shows the same thing
 * for both sends an operator to wait when they should be scanning a code.
 *
 * The code is a data URL rather than a payload because the console draws a picture; the expiry travels
 * with it so a screen can stop showing one that has already stopped working.
 */
export const whatsappStateSchema = z.enum(['NOT_LINKED', 'WAITING_FOR_SCAN', 'LINKED', 'DISCONNECTED']);

export const whatsappSessionSchema = z.object({
  state: whatsappStateSchema,
  qr: z
    .object({
      imageDataUrl: z.string(),
      expiresAt: z.string(),
    })
    .nullable(),
  linked: z
    .object({
      phoneNumber: z.string(),
      linkedAt: z.string(),
    })
    .nullable(),
  /**
   * An unanswered request, and when it was made. Null means none is outstanding: a code has been produced,
   * or nothing was asked. A time with no code beside it is how an operator tells "the request landed and the
   * worker is not answering" from "the button did nothing", and a request older than a minute with no code
   * means the socket is not running at all.
   */
  /**
   * Whether this deployment is allowed to hold the link at all.
   *
   * False means the worker will not start the socket, so a pairing request would be written into a row
   * nobody reads: the console disables the control and says why, instead of offering a button that
   * appears broken. A request older than a minute with no code means the socket is not picking requests
   * up, which is this flag being off or the worker being down - and the two are worth telling apart.
   */
  socketEnabled: z.boolean(),
  pairRequestedAt: z.string().nullable(),
  unlinkRequestedAt: z.string().nullable(),
  updatedAt: z.string(),
});

export type WhatsAppSessionResponse = z.infer<typeof whatsappSessionSchema>;

/** One conversation as the console lists it. */
export const whatsappConversationSchema = z.object({
  conversationJid: z.string(),
  // The name WhatsApp gave the other side, or null: the console draws the number then, and a made-up name would
  // be worse than a number that is real.
  displayName: z.string().nullable(),
  lastBody: z.string(),
  lastAt: z.string().datetime(),
  lastDirection: z.enum(['INBOUND', 'OUTBOUND']),
  messageCount: z.number().int(),
  /**
   * Inbound messages that arrived after the platform's last message on this thread.
   *
   * What the console can draw honestly today: it is derived from the messages, so it needs no read marker. It is
   * not "unread" - that needs a per-operator marker, which the schema does not have and which is a decision, not a
   * read.
   */
  awaitingReply: z.number().int(),
});

export const whatsappConversationsSchema = z.object({
  // The line these conversations are on. Null when nothing is paired, which is a state the console draws rather
  // than an error.
  line: z.string().nullable(),
  items: z.array(whatsappConversationSchema),
});

export const whatsappMessageSchema = z.object({
  id: z.string().uuid(),
  conversationJid: z.string(),
  direction: z.enum(['INBOUND', 'OUTBOUND']),
  /**
   * Who put it on the line. NOT_RECORDED is for rows written before the column existed: they cannot be told
   * apart, and the console draws them as unknown rather than guessing.
   */
  source: z.enum(['PLATFORM', 'LINE', 'NOT_RECORDED']),
  /**
   * How far the message got, as the provider reported it. RECEIVED is a message that came to us, whose
   * delivery is not ours to report; NOT_RECORDED is a row written before this was kept.
   */
  deliveryStatus: z.enum(['FAILED', 'NOT_RECORDED', 'RECEIVED', 'PENDING', 'SENT', 'DELIVERED', 'READ']),
  senderJid: z.string().nullable(),
  senderName: z.string().nullable(),
  body: z.string(),
  mediaKind: z.string().nullable(),
  mediaMime: z.string().nullable(),
  mediaName: z.string().nullable(),
  mediaCaption: z.string().nullable(),
  sentAt: z.string().datetime(),
  receivedAt: z.string().datetime(),
});

export const whatsappThreadSchema = z.object({
  line: z.string().nullable(),
  conversationJid: z.string(),
  items: z.array(whatsappMessageSchema),
});

/**
 * What the console sends, and what it gets back.
 *
 * The body is bounded rather than unbounded: a console that pasted a document into a WhatsApp text field would
 * otherwise leave the platform holding a message WhatsApp will refuse, and the refusal would arrive after the
 * person had been told it was sent. Four thousand characters is WhatsApp's own practical ceiling for a text
 * message, so anything longer is answered here rather than by the provider.
 */
export const whatsappSendSchema = z.object({
  body: z.string().trim().min(1).max(4000),
  /**
   * Required, not optional.
   *
   * The same sentence arriving twice - a double click, a retried request whose answer was lost, a console that
   * resends after a reconnect - must be one message. The key is how the platform tells those apart from two
   * sentences that happen to be identical, which a person may genuinely send twice.
   */
  idempotencyKey: z.string().trim().min(8).max(128),
});

export type WhatsAppSendRequest = z.infer<typeof whatsappSendSchema>;

export const whatsappOutboxItemSchema = z.object({
  id: z.string().uuid(),
  conversationJid: z.string(),
  body: z.string(),
  status: z.enum(['PENDING', 'SENDING', 'SENT', 'FAILED']),
  // WhatsApp's id once it is sent, so a console can point at the message it just caused.
  providerMessageId: z.string().nullable(),
  // Why it failed, when it did. Null while pending or after a send.
  error: z.string().nullable(),
  requestedAt: z.string().datetime(),
  sentAt: z.string().datetime().nullable(),
});

export type WhatsAppOutboxItem = z.infer<typeof whatsappOutboxItemSchema>;
