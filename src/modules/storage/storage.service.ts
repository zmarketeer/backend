import { BadRequestException, Injectable, NotFoundException, PayloadTooLargeException, UnsupportedMediaTypeException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { loadConfig } from '../../config.js';
import { MAX_UPLOAD_MB_CEILING, SettingsService } from '../platform/settings.service.js';
import { localDir, localDownloadUrl, localPath, localUploadUrl, localWrite } from './local-storage.js';
import { presignUrl, type PresignConfig } from './presign.js';

// A transfer receipt is usually a PDF, so the upload path has to take one.
const ALLOWED = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'video/mp4', 'video/quicktime'];

/**
 * The brand a key belongs to: every key this API mints is `brands/<brandId>/<area>/<object>`. Exported
 * because the rule is worth testing on its own, without a signed URL in the way.
 */
const KEY_BRAND = /^brands\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i;

export function brandOfKey(key: string): string | null {
  return KEY_BRAND.exec(key)?.[1]?.toLowerCase() ?? null;
}

/**
 * What a chat message may carry. Wider than a coverage receipt is not the point: these are the types
 * a phone produces and a screen can draw a card for.
 */
export const CHAT_ALLOWED = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'video/mp4', 'video/quicktime'];

/**
 * The ceilings on one file, in bytes, read from the platform settings at the moment they are needed.
 *
 * They used to be two constants here, which meant the only way to move one was a deploy, and the
 * refusal sentence quoted a number nobody could change. The settings key is `uploads`, and the numbers
 * are read per call rather than cached, so a change in the console applies to the next upload.
 */
const MB = 1024 * 1024;

/** The ticket the app is given for a profile photo: fifteen minutes, stated in the app contract. */
const PHOTO_TICKET_SECONDS = 900;

export async function uploadCeilings(settings: SettingsService): Promise<{ uploadBytes: number; chatBytes: number }> {
  const { maxUploadMb, chatAttachmentMaxMb } = await settings.get('uploads');
  return { uploadBytes: maxUploadMb * MB, chatBytes: chatAttachmentMaxMb * MB };
}

/**
 * The two things a brand may upload: the files behind a coverage, and its own logo.
 *
 * The area is part of the key so an operator looking at the bucket can tell a receipt from a logo, and it
 * is a closed list rather than a free string because the key is what the download check reads back.
 */
export type BrandUploadArea = 'coverage' | 'logo' | 'receipt';
export const BRAND_UPLOAD_AREAS: BrandUploadArea[] = ['coverage', 'logo', 'receipt'];

/** The largest file the routes will even accept, whatever the setting says: the schema's own ceiling. */
export const UPLOAD_BODY_CEILING_BYTES = MAX_UPLOAD_MB_CEILING * MB;

/** The conversation a key belongs to: every chat key is `conversations/<conversationId>/<object>`. *//** What a coverage upload may be: the media a post is made of, and nothing else. */
export const COVERAGE_ALLOWED = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime'];

const KEY_CONVERSATION = /^conversations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i;
/** Every coverage key is `coverages/<invitationId>/<object>`, so a key names the invitation it belongs to. */
const KEY_COVERAGE = /^coverages\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[^/]+$/i;

/**
 * An archived post's media: `coverages/<campaignId>/<coverageId>/media/<object>` (WORK.md item 26).
 *
 * Two ids rather than one, and the pair is the point: the object says which campaign it is evidence for and which
 * coverage it came from, so a campaign export is one prefix and a coverage's copy is one prefix under it. Keys
 * written before this rule stay where they are - the single-id shape above still reads - and nothing is migrated,
 * because moving an object is a write that can fail halfway through a working archive.
 */
const KEY_ARCHIVED_MEDIA =
  /^coverages\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/media\/.+$/i;

export function conversationOfKey(key: string): string | null {
  return KEY_CONVERSATION.exec(key)?.[1]?.toLowerCase() ?? null;
}

export function coverageOfKey(key: string): string | null {
  return KEY_COVERAGE.exec(key)?.[1]?.toLowerCase() ?? null;
}

/**
 * The campaign and coverage an archived media key belongs to, or null when the key is not one.
 *
 * The download door compares the coverage id it was asked about with the one in the key, so an archived object
 * cannot be read by naming it under another coverage: a key is not a permission, and these keys travel in every
 * coverage read that shows the archive.
 */
export function archiveMediaOfKey(key: string): { campaignId: string; coverageId: string } | null {
  const match = KEY_ARCHIVED_MEDIA.exec(key);
  if (!match) return null;
  return { campaignId: match[1]!.toLowerCase(), coverageId: match[2]!.toLowerCase() };
}

/** What her own profile photo may be: a picture, not a file. */
export const PHOTO_ALLOWED = ['image/jpeg', 'image/png', 'image/webp'];

/**
 * Every profile photo key is `influencers/<influencerId>/photo/<object>`. The id is read out of the key
 * rather than trusted from the caller, so the submit door can prove a key belongs to the person holding it.
 */
const KEY_PHOTO = /^influencers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/photo\//i;

export function photoOfKey(key: string): string | null {
  return KEY_PHOTO.exec(key)?.[1]?.toLowerCase() ?? null;
}

/**
 * A licence is a document, so its types are the ones a scan arrives as: a PDF from a scanner, or a photo of
 * the paper. Anything else is refused with a sentence rather than stored as a file nobody can open.
 */
export const LICENCE_ALLOWED = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

/** Every licence key is `influencers/<influencerId>/licence/<object>`, read out of the key the same way a
 * photo's owner is: a key is not a permission, so the id in it is checked against hers before any read. */
const KEY_LICENCE = /^influencers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/licence\//i;

export function licenceOfKey(key: string): string | null {
  return KEY_LICENCE.exec(key)?.[1]?.toLowerCase() ?? null;
}

/**
 * The type a file name implies, for a store that cannot tell us what it holds. Only types on the
 * chat allowlist ever come back, so this can narrow a file to a type but never smuggle a new one in.
 */
export function mimeFromName(name: string): string | null {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  const byExt: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    pdf: 'application/pdf',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
  };
  return byExt[ext] ?? null;
}

@Injectable()
export class StorageService {
  constructor(private readonly settings: SettingsService) {}

  private cfg(): PresignConfig | null {
    const env = loadConfig();
    if (!env.S3_ENDPOINT || !env.S3_BUCKET || !env.S3_ACCESS_KEY || !env.S3_SECRET_KEY) return null;
    return {
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKey: env.S3_ACCESS_KEY,
      secretKey: env.S3_SECRET_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false',
    };
  }

  /**
   * The private bucket, when this deployment has one.
   *
   * It exists because a bucket is public or it is not: a receipt, a coverage photo or a chat
   * attachment in the same bucket as brand logos shares that bucket's public read, and no API-side
   * check can change what the bucket answers at its own path. Separate the data, separate the
   * exposure. Unset means the split is off and everything behaves as it did before it existed.
   */
  private privateCfg(): PresignConfig | null {
    const base = this.cfg();
    const bucket = loadConfig().S3_PRIVATE_DATA_BUCKET.trim();
    if (!base || !bucket) return null;
    return { ...base, bucket };
  }

  /**
   * Where an upload of this kind is written.
   *
   * A public kind is something meant to be drawn for anyone - a brand logo, UI imagery - and it goes
   * to the bucket as configured. Everything else is private data and goes to the private bucket, and
   * an unrecognised kind is private: a public file that should have been private is the failure that
   * cannot be undone.
   */
  private storeFor(kind: 'private' | 'public'): PresignConfig | null {
    if (kind === 'public') return this.cfg();
    return this.privateCfg() ?? this.cfg();
  }

  /** What the store holds at this key, as the store reports it. Null when absent (404); throws on 5xx/network errors. */
  private async headObject(cfg: PresignConfig, key: string): Promise<{ bytes: number; contentType: string | null } | null> {
    const { url } = presignUrl(cfg, 'HEAD', key, { expiresIn: 60 });
    const res = await fetch(url, { method: 'HEAD' });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Object store HEAD failed (${res.status}) for ${key}`);
    }
    const length = Number(res.headers.get('content-length') ?? '');
    if (!Number.isFinite(length)) return null;
    return { bytes: length, contentType: res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? null };
  }

  /**
   * Which store holds this key, for a read.
   *
   * A key does not name its bucket, and receipts written before the split live in the old one, so a
   * read asks the private bucket first and falls back to the default. One HEAD per read is the price
   * of not needing a migration: an old receipt keeps opening, a new one opens from where it was put.
   */
  private async readStore(key: string): Promise<PresignConfig | null> {
    const priv = this.privateCfg();
    if (priv && (await this.headObject(priv, key))) return priv;
    return this.cfg();
  }

  /**
   * The bytes themselves, written by the server.
   *
   * The browser used to PUT straight at the bucket, which needs a CORS rule on the bucket and a
   * credential path that reaches the browser. It does not: the API already holds the object
   * credential, so the file is posted here and this writes it. The key is minted in the shape the
   * removed presigned route minted, so everything downstream (the brand prefix, the download check,
   * the coverage row) keeps working unchanged.
   *
   * The size ceiling is the API's own now that the bytes pass through it, and it is checked before
   * the write rather than after.
   */
  async putForBrand(brandId: string, input: { fileName: string; contentType: string; bytes: Buffer }, kind: 'private' | 'public' = 'private', area: BrandUploadArea = 'coverage') {
    if (!ALLOWED.includes(input.contentType)) throw new BadRequestException(`Unsupported content type: ${input.contentType}`);
    if (!input.bytes.length) throw new BadRequestException('The file is empty');
    const { uploadBytes } = await uploadCeilings(this.settings);
    if (input.bytes.length > uploadBytes) {
      // 413, not 400: the request was well formed and the file was simply too big, which is what the
      // body guard used to answer before the ceiling became a setting.
      throw new PayloadTooLargeException(`Uploads are limited to ${Math.round(uploadBytes / MB)} MB`);
    }
    const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);
    const key = `brands/${brandId.toLowerCase()}/${area}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeName}`;
    await this.writeObject(this.storeFor(kind), key, input.contentType, input.bytes);
    // No public URL: the object is private, so the only way to read it is a signed link the API hands
    // out per request after checking who is asking. A caller that wants to render it asks for that.
    return { key, url: null, bytes: input.bytes.length };
  }

  /**
   * The bytes, written by the server, whichever store holds them.
   *
   * Both upload doors end here: the brand's and the influencer's. The server signs the PUT and then
   * makes it, so the credential never leaves the process and no bucket CORS rule is needed - a browser
   * cannot make that request at all, and a rule on the private bucket is a change nobody can make from
   * here.
   */
  private async writeObject(cfg: PresignConfig | null, key: string, contentType: string, bytes: Buffer): Promise<void> {
    if (!cfg) {
      if (!localDir()) throw new BadRequestException('Object storage is not configured');
      await localWrite(key, bytes);
      return;
    }
    const signed = presignUrl(cfg, 'PUT', key, { expiresIn: 300 });
    const response = await fetch(signed.url, {
      method: 'PUT',
      headers: { 'Content-Type': contentType, 'Content-Length': String(bytes.length) },
      body: new Uint8Array(bytes),
    });
    if (!response.ok) {
      // The store's own message, not a guess at what went wrong: a 403 here is a credential problem
      // and a 413 is a limit, and the caller needs to be able to tell them apart.
      throw new BadRequestException(`The object store refused the upload (${response.status})`);
    }
  }

  /**
   * A URL for one brand's object, and only that brand's.
   *
   * The key is the authorization, because every key this API mints starts with `brands/<brandId>/`.
   * Without this check the endpoint handed a signed URL to anybody who could name a key, and keys are
   * not secret: one travels in every coverage row and every payment receipt the API returns. A key
   * that names no brand at all is refused rather than trusted, because an object with no owner is an
   * object nobody can be shown to own.
   */
  async downloadForBrand(brandId: string, key: string) {
    const owner = brandOfKey(key);
    if (!owner || owner !== brandId.toLowerCase()) throw new NotFoundException('No such object');
    return this.download(key);
  }

  /**
   * A short-lived link a screen can render, signed per request and never a public path.
   *
   * There used to be a branch here: with a public object host configured, the object's bare URL went
   * out instead, with no expiry. That made every receipt a permanent public link to a brand's payment
   * proof - a bank name and an IBAN, readable by anyone who ever saw the path. An upload is private
   * data, so there is no public form of it: the caller is entitled to the key or it is not, and if it
   * is, it gets five minutes.
   */
  async download(key: string) {
    const cfg = await this.readStore(key);
    const seconds = (await this.settings.get('storage')).downloadLinkSeconds;
    if (!cfg) {
      if (!localDir()) throw new BadRequestException('Object storage is not configured');
      const expiresAt = Date.now() + seconds * 1000;
      return { url: localDownloadUrl(key, expiresAt), key, method: 'GET' as const, expiresAt, public: false };
    }
    // The signed form carries its expiry as an ISO string; a caller checking whether a link is still
    // good wants a number, and the filesystem branch above already returns one.
    const signed = presignUrl(cfg, 'GET', key, { expiresIn: seconds });
    return { ...signed, expiresAt: Date.parse(signed.expiresAt), public: false };
  }

  /**
   * A presigned upload for one message attachment, under the conversation's own prefix.
   *
   * The prefix is the whole authorization on the way back in: the sender cannot name a key outside
   * the conversation they are writing in, so a message can never point at another thread's object.
   * The size and the type are checked here so a caller learns the limit before it uploads, and both
   * are checked again when the message is sent, because a presigned PUT cannot stop a client from
   * sending more bytes or another type than it asked for.
   */
  async uploadForConversation(conversationId: string, input: { fileName: string; contentType: string; byteSize: number }) {
    if (!CHAT_ALLOWED.includes(input.contentType)) throw new BadRequestException(`Unsupported content type: ${input.contentType}`);
    if (!Number.isFinite(input.byteSize) || input.byteSize <= 0) throw new BadRequestException('byteSize must be a positive number');
    const { chatBytes } = await uploadCeilings(this.settings);
    if (input.byteSize > chatBytes) {
      // 400 here, not 413: this door refused an oversized attachment through its schema before the
      // ceiling became a setting, and the two clients map that status. The brand upload keeps 413,
      // which is what its body guard always answered.
      throw new BadRequestException(`Attachments are limited to ${Math.round(chatBytes / MB)} MB`);
    }
    const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);
    const key = `conversations/${conversationId.toLowerCase()}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeName}`;
    const cfg = this.storeFor('private');
    const ticketSeconds = (await this.settings.get('storage')).uploadTicketSeconds;
    if (!cfg) {
      if (!localDir()) throw new BadRequestException('Object storage is not configured');
      const expiresAt = Date.now() + ticketSeconds * 1000;
      return { url: localUploadUrl(key, expiresAt), key, method: 'PUT' as const, expiresAt: new Date(expiresAt).toISOString(), maxBytes: chatBytes, allowedTypes: CHAT_ALLOWED };
    }
    return { ...presignUrl(cfg, 'PUT', key, { expiresIn: ticketSeconds }), maxBytes: chatBytes, allowedTypes: CHAT_ALLOWED };
  }

  /**
   * What is actually stored at a key: the size the object has and the type the store reports, never
   * what a client said about either. Null when the object is not there, or when this deployment
   * cannot read its own store, which a sender must not be able to paper over.
   */
  async statObject(key: string): Promise<{ bytes: number; contentType: string | null } | null> {
    const cfg = await this.readStore(key);
    if (!cfg) {
      if (!localDir()) return null;
      try {
        const info = await stat(localPath(key));
        // The filesystem driver keeps no content type; the caller falls back to the file name.
        return { bytes: info.size, contentType: null };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
        throw err;
      }
    }
    return this.headObject(cfg, key);
  }

  /**
   * A URL for one conversation's own object, and always a signed one.
   *
   * A public object host is the wrong answer here even when one is configured: these objects belong
   * to a private thread, and a public URL would outlive the conversation, the membership and the
   * message. So this door signs, every time, and never asks objectUrl for anything.
   */
  async downloadForConversation(conversationId: string, key: string) {
    const owner = conversationOfKey(key);
    if (!owner || owner !== conversationId.toLowerCase()) throw new NotFoundException('No such object');
    const cfg = await this.readStore(key);
    const seconds = (await this.settings.get('storage')).downloadLinkSeconds;
    if (!cfg) {
      if (!localDir()) throw new BadRequestException('Object storage is not configured');
      const expiresAt = Date.now() + seconds * 1000;
      return { url: localDownloadUrl(key, expiresAt), key, method: 'GET' as const, expiresAt: new Date(expiresAt).toISOString(), public: false };
    }
    // The signed form carries its expiry as an ISO string; a caller checking whether a link is still
    // good wants a number, and the filesystem branch above already returns one.
    const signed = presignUrl(cfg, 'GET', key, { expiresIn: seconds });
    return { ...signed, expiresAt: Date.parse(signed.expiresAt), public: false };
  }

  /**
   * Where the app puts one coverage file.
   *
   * The client asked for this because a phone cannot send a video through a JSON body: it needs a URL it can
   * PUT to. The key is under the invitation, so the read side can check that whoever asks is looking at a
   * coverage of an invitation they are allowed to see, and the key alone is never a permission.
   *
   * The type and the size are checked here so the person learns the limit before a five-minute upload, and
   * both are checked again when the coverage is submitted, because a presigned PUT cannot stop a client from
   * sending more bytes or another type than it asked for.
   */
  async uploadForCoverage(invitationId: string, input: { contentType: string; byteSize: number }) {
    if (!COVERAGE_ALLOWED.includes(input.contentType)) {
      throw new BadRequestException({
        code: 'COVERAGE_TYPE_REFUSED',
        message: 'الملف ده مش صورة ولا فيديو نقدر نستقبله. ارفعي صورة JPG أو PNG أو WebP، أو فيديو MP4.',
      });
    }
    if (!Number.isFinite(input.byteSize) || input.byteSize <= 0) {
      throw new BadRequestException({ code: 'COVERAGE_SIZE_INVALID', message: 'حجم الملف مش مقروء. جرّبي ترفعيه تاني.' });
    }
    const { chatBytes } = await uploadCeilings(this.settings);
    if (input.byteSize > chatBytes) {
      throw new BadRequestException({
        code: 'COVERAGE_TOO_LARGE',
        message: `الملف أكبر من المسموح. أقصى حجم ${Math.round(chatBytes / MB)} ميجابايت.`,
      });
    }
    const ext = input.contentType.split('/')[1]?.replace('quicktime', 'mov') ?? 'bin';
    const key = `coverages/${invitationId.toLowerCase()}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
    const cfg = this.storeFor('private');
    const ticketSeconds = (await this.settings.get('storage')).uploadTicketSeconds;
    if (!cfg) {
      if (!localDir()) throw new BadRequestException('Object storage is not configured');
      const expiresAt = Date.now() + ticketSeconds * 1000;
      return { url: localUploadUrl(key, expiresAt), key, method: 'PUT' as const, expiresAt: new Date(expiresAt).toISOString(), maxBytes: chatBytes, allowedTypes: COVERAGE_ALLOWED };
    }
    return { ...presignUrl(cfg, 'PUT', key, { expiresIn: ticketSeconds }), maxBytes: chatBytes, allowedTypes: COVERAGE_ALLOWED };
  }

  /**
   * The same door for a client that cannot PUT to the bucket: the bytes are posted to the API.
   *
   * The web app is that client. It has no CORS rule to write with, and the private bucket answers a
   * preflight from the app's origin with "CORS not configured for this bucket", so a presigned PUT is
   * not a route it can take. Everything else is the ticket's own contract: the same allowlist, the same
   * refusal sentences written for her, and a key minted in the shape the ticket mints, so the submit
   * check, the download check and the coverage row are unchanged.
   *
   * The ceiling is the uploads one the brand path uses (`maxUploadMb`), not the chat attachment number
   * the ticket quotes. One number for a file that arrives through the API, whichever role posts it.
   */
  async putForInfluencerCoverage(invitationId: string, input: { contentType: string; bytes: Buffer }) {
    if (!COVERAGE_ALLOWED.includes(input.contentType)) {
      throw new BadRequestException({
        code: 'COVERAGE_TYPE_REFUSED',
        message: 'الملف ده مش صورة ولا فيديو نقدر نستقبله. ارفعي صورة JPG أو PNG أو WebP، أو فيديو MP4.',
      });
    }
    if (!input.bytes.length) {
      throw new BadRequestException({ code: 'COVERAGE_SIZE_INVALID', message: 'حجم الملف مش مقروء. جرّبي ترفعيه تاني.' });
    }
    const { uploadBytes } = await uploadCeilings(this.settings);
    if (input.bytes.length > uploadBytes) {
      throw new PayloadTooLargeException({
        code: 'COVERAGE_TOO_LARGE',
        message: `الملف أكبر من المسموح. أقصى حجم ${Math.round(uploadBytes / MB)} ميجابايت.`,
      });
    }
    const ext = input.contentType.split('/')[1]?.replace('quicktime', 'mov') ?? 'bin';
    const key = `coverages/${invitationId.toLowerCase()}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
    await this.writeObject(this.storeFor('private'), key, input.contentType, input.bytes);
    return { key, bytes: input.bytes.length };
  }

  /**
   * One media file of an archived post, written by the server (WORK.md item 26).
   *
   * The bytes never come from a browser here: the archive job reads them from the platform and posts them through
   * this method, so the same allowlist and the same ceiling apply as a person's own upload. The key is the
   * archive's own shape, and the file name is the job's choice - it is deterministic on the source URL, so a retry
   * overwrites its own object rather than leaving a second copy of the same picture behind.
   */
  async putArchivedCoverageMedia(input: {
    campaignId: string;
    coverageId: string;
    fileName: string;
    contentType: string;
    bytes: Buffer;
  }) {
    if (!COVERAGE_ALLOWED.includes(input.contentType)) {
      throw new BadRequestException(`Unsupported content type: ${input.contentType}`);
    }
    if (!input.bytes.length) throw new BadRequestException('The file is empty');
    const { uploadBytes } = await uploadCeilings(this.settings);
    if (input.bytes.length > uploadBytes) {
      throw new PayloadTooLargeException(`Uploads are limited to ${Math.round(uploadBytes / MB)} MB`);
    }
    const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);
    const key =
      `coverages/${input.campaignId.toLowerCase()}/${input.coverageId.toLowerCase()}/media/` +
      `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`;
    await this.writeObject(this.storeFor('private'), key, input.contentType, input.bytes);
    return { key, bytes: input.bytes.length };
  }

  /** A short-lived link to one archived media file, and only for the coverage the key names. */
  async downloadArchivedCoverageMedia(coverageId: string, key: string) {
    const owner = archiveMediaOfKey(key);
    if (!owner || owner.coverageId !== coverageId.toLowerCase()) throw new NotFoundException('No such object');
    return this.download(key);
  }

  /**
   * A short-lived link to one coverage file, and always a signed one.
   *
   * A coverage photo is a person's work and sometimes her face. It is not published at a guessable path and
   * it is not served by the public asset host: the caller checks who is asking first, and this signs a link
   * that expires.
   */
  async downloadForCoverage(invitationId: string, key: string) {
    const owner = coverageOfKey(key);
    if (!owner || owner !== invitationId.toLowerCase()) throw new NotFoundException('No such object');
    const cfg = await this.readStore(key);
    const seconds = (await this.settings.get('storage')).downloadLinkSeconds;
    if (!cfg) {
      if (!localDir()) throw new BadRequestException('Object storage is not configured');
      const expiresAt = Date.now() + seconds * 1000;
      return { url: localDownloadUrl(key, expiresAt), key, method: 'GET' as const, expiresAt: new Date(expiresAt).toISOString(), public: false };
    }
    const signed = presignUrl(cfg, 'GET', key, { expiresIn: seconds });
    return { ...signed, expiresAt: Date.parse(signed.expiresAt), public: false };
  }

  /**
   * Where she puts her own profile photo.
   *
   * The key is named here and not by the app, so a photo cannot land outside the person's own prefix even if
   * the app asked for something else. The size ceiling is the one coverage uploads use, read from the settings
   * at the moment of the ask so the console can move it without a deploy, and the ticket lasts the fifteen
   * minutes the app contract states.
   */
  async uploadForInfluencerPhoto(influencerId: string, input: { contentType: string; byteSize: number }) {
    if (!PHOTO_ALLOWED.includes(input.contentType)) {
      throw new UnsupportedMediaTypeException({
        code: 'PHOTO_TYPE_NOT_ALLOWED',
        message: 'الصورة لازم تكون JPG أو PNG أو WebP.',
      });
    }
    if (!Number.isFinite(input.byteSize) || input.byteSize <= 0) {
      // The contract states no code for a size that is not a number at all: the app always sends the real
      // byte count, so this is a malformed request rather than something she can act on.
      throw new BadRequestException({ code: 'PHOTO_SIZE_INVALID', message: 'حجم الصورة مش مقروء. جرّبي ترفعيها تاني.' });
    }
    const { chatBytes } = await uploadCeilings(this.settings);
    if (input.byteSize > chatBytes) {
      throw new PayloadTooLargeException({
        code: 'PHOTO_TOO_LARGE',
        message: `الصورة أكبر من المسموح. أقصى حجم ${Math.round(chatBytes / MB)} ميجابايت.`,
      });
    }
    const ext = input.contentType === 'image/jpeg' ? 'jpg' : (input.contentType.split('/')[1] ?? 'bin');
    const key = `influencers/${influencerId.toLowerCase()}/photo/${randomUUID()}.${ext}`;
    const cfg = this.storeFor('private');
    if (!cfg) {
      if (!localDir()) throw new BadRequestException('Object storage is not configured');
      const expiresAt = Date.now() + PHOTO_TICKET_SECONDS * 1000;
      return { url: localUploadUrl(key, expiresAt), key, method: 'PUT' as const, expiresAt: new Date(expiresAt).toISOString(), maxBytes: chatBytes, allowedTypes: PHOTO_ALLOWED };
    }
    const signed = presignUrl(cfg, 'PUT', key, { expiresIn: PHOTO_TICKET_SECONDS });
    return { ...signed, maxBytes: chatBytes, allowedTypes: PHOTO_ALLOWED };
  }

  /**
   * Her own photo, posted to the API rather than PUT at the bucket.
   *
   * The same reason the coverage door exists: a browser has no CORS rule to write with, so the bytes
   * come through the API and the server writes them. The checks and the sentence are the ticket's own,
   * and the key is named the same way, so `setPhoto`'s ownership check and the signed read that follows
   * are unchanged. The ceiling is the uploads one, like the other door that carries bytes.
   */
  async putForInfluencerPhoto(influencerId: string, input: { contentType: string; bytes: Buffer }) {
    if (!PHOTO_ALLOWED.includes(input.contentType)) {
      throw new UnsupportedMediaTypeException({
        code: 'PHOTO_TYPE_NOT_ALLOWED',
        message: 'الصورة لازم تكون JPG أو PNG أو WebP.',
      });
    }
    if (!input.bytes.length) {
      throw new BadRequestException({ code: 'PHOTO_SIZE_INVALID', message: 'حجم الصورة مش مقروء. جرّبي ترفعيها تاني.' });
    }
    const { uploadBytes } = await uploadCeilings(this.settings);
    if (input.bytes.length > uploadBytes) {
      throw new PayloadTooLargeException({
        code: 'PHOTO_TOO_LARGE',
        message: `الصورة أكبر من المسموح. أقصى حجم ${Math.round(uploadBytes / MB)} ميجابايت.`,
      });
    }
    const ext = input.contentType === 'image/jpeg' ? 'jpg' : (input.contentType.split('/')[1] ?? 'bin');
    const key = `influencers/${influencerId.toLowerCase()}/photo/${randomUUID()}.${ext}`;
    await this.writeObject(this.storeFor('private'), key, input.contentType, input.bytes);
    return { key, bytes: input.bytes.length };
  }

  /**
   * Her licence document, posted to the API and written by the server.
   *
   * The same shape as her photo's door and for the same reason - a browser cannot PUT at the private
   * bucket - with the licence's own type list, because a scan is a PDF as often as a photo. The key is
   * named here, under her own id, so a document cannot land outside her prefix.
   */
  async putForInfluencerLicence(influencerId: string, input: { contentType: string; bytes: Buffer }) {
    if (!LICENCE_ALLOWED.includes(input.contentType)) {
      throw new UnsupportedMediaTypeException({
        code: 'LICENCE_TYPE_NOT_ALLOWED',
        message: 'ملف الترخيص لازم يكون PDF أو صورة JPG أو PNG أو WebP.',
      });
    }
    if (!input.bytes.length) {
      throw new BadRequestException({ code: 'LICENCE_SIZE_INVALID', message: 'حجم الملف مش مقروء. جرّبي ترفعيه تاني.' });
    }
    const { uploadBytes } = await uploadCeilings(this.settings);
    if (input.bytes.length > uploadBytes) {
      throw new PayloadTooLargeException({
        code: 'LICENCE_TOO_LARGE',
        message: `الملف أكبر من المسموح. أقصى حجم ${Math.round(uploadBytes / MB)} ميجابايت.`,
      });
    }
    const ext = input.contentType === 'application/pdf' ? 'pdf' : input.contentType === 'image/jpeg' ? 'jpg' : (input.contentType.split('/')[1] ?? 'bin');
    const key = `influencers/${influencerId.toLowerCase()}/licence/${randomUUID()}.${ext}`;
    await this.writeObject(this.storeFor('private'), key, input.contentType, input.bytes);
    return { key, bytes: input.bytes.length };
  }

  /**
   * A short-lived link to her licence document, signed like the photo's.
   *
   * It is what the verifier opens: the operator deciding whether to trust the licence reads the document
   * itself, not her word about it.
   */
  async downloadForInfluencerLicence(influencerId: string, key: string) {
    const owner = licenceOfKey(key);
    if (!owner || owner !== influencerId.toLowerCase()) throw new NotFoundException('No such object');
    const cfg = await this.readStore(key);
    const seconds = (await this.settings.get('storage')).downloadLinkSeconds;
    if (!cfg) {
      if (!localDir()) throw new BadRequestException('Object storage is not configured');
      const expiresAt = Date.now() + seconds * 1000;
      return { url: localDownloadUrl(key, expiresAt), key, method: 'GET' as const, expiresAt: new Date(expiresAt).toISOString(), public: false };
    }
    const signed = presignUrl(cfg, 'GET', key, { expiresIn: seconds });
    return { ...signed, expiresAt: Date.parse(signed.expiresAt), public: false };
  }

  /**
   * A short-lived link to her own photo, and always a signed one.
   *
   * The key has to name her: a key is not a permission, and the store this lives in is private, so a photo
   * removed from her profile stops being readable the moment the row no longer points at it.
   */
  async downloadForInfluencerPhoto(influencerId: string, key: string) {
    const owner = photoOfKey(key);
    if (!owner || owner !== influencerId.toLowerCase()) throw new NotFoundException('No such object');
    const cfg = await this.readStore(key);
    const seconds = (await this.settings.get('storage')).downloadLinkSeconds;
    if (!cfg) {
      if (!localDir()) throw new BadRequestException('Object storage is not configured');
      const expiresAt = Date.now() + seconds * 1000;
      return { url: localDownloadUrl(key, expiresAt), key, method: 'GET' as const, expiresAt: new Date(expiresAt).toISOString(), public: false };
    }
    const signed = presignUrl(cfg, 'GET', key, { expiresIn: seconds });
    return { ...signed, expiresAt: Date.parse(signed.expiresAt), public: false };
  }
}
