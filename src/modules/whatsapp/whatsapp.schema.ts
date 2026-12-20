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
