import { ALIAS_MAX_LENGTH, ALIAS_MIN_LENGTH, MAX_URL_LENGTH } from '@shortly/core';
import { z } from 'zod';

/**
 * .strict() everywhere: an unknown key in a create body is far more likely to be a
 * client sending a field we renamed than a harmless extra, and silently dropping it
 * produces a link that is subtly not what the caller asked for.
 */
export const createLinkSchema = z
  .object({
    longUrl: z.string().min(1).max(MAX_URL_LENGTH),
    customAlias: z.string().min(ALIAS_MIN_LENGTH).max(ALIAS_MAX_LENGTH).optional(),
    title: z.string().max(200).optional(),
    tags: z.array(z.string().min(1).max(50)).max(20).optional(),

    // The three expiry mechanisms. All are optional and independent; a link may use any
    // combination of them.
    expiresAt: z.coerce.date().optional(),
    maxClicks: z.number().int().min(1).max(1_000_000_000).optional(),
    // Sent once, hashed with argon2id, never returned. Responses expose `hasPassword`.
    password: z.string().min(4).max(200).optional(),
  })
  .strict();

export type CreateLinkInput = z.infer<typeof createLinkSchema>;

export const updateLinkSchema = z
  .object({
    longUrl: z.string().min(1).max(MAX_URL_LENGTH).optional(),
    title: z.string().max(200).nullable().optional(),
    tags: z.array(z.string().min(1).max(50)).max(20).optional(),
    isActive: z.boolean().optional(),
    // null clears the constraint; omitting the key leaves it untouched.
    expiresAt: z.coerce.date().nullable().optional(),
    maxClicks: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
    password: z.string().min(4).max(200).nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'at least one field is required' });

export type UpdateLinkInput = z.infer<typeof updateLinkSchema>;

export const listLinksSchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    // Keyset cursor: the id of the last row on the previous page. Ids are UUIDv7 and
    // therefore time-ordered, so ordering by id is ordering by creation time and no
    // separate sort column is needed.
    cursor: z.string().uuid().optional(),

    // Substring match across the short code, title and destination. Bounded because it
    // becomes a LIKE with a leading wildcard, which cannot use a btree index — see the
    // note in LinksService.list.
    search: z.string().min(1).max(200).optional(),

    // Exact tag match, not a substring. Tags are a controlled vocabulary the user typed
    // themselves; matching "web" against "webhook" would be surprising.
    tag: z.string().min(1).max(50).optional(),
  })
  .strict();

export type ListLinksQuery = z.infer<typeof listLinksSchema>;

export interface LinkResponse {
  id: string;
  shortCode: string;
  shortUrl: string;
  longUrl: string;
  title: string | null;
  tags: string[];
  isActive: boolean;
  clickCount: number;
  expiresAt: string | null;
  maxClicks: number | null;
  /** Never the hash itself. */
  hasPassword: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LinkListResponse {
  data: LinkResponse[];
  nextCursor: string | null;
}
