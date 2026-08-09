import { Injectable } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { parseAuthorizationHeader } from '@shortly/core';
import type { FastifyRequest } from 'fastify';
import { ApiKeysService } from '../api-keys/api-keys.service';
import type { ResolvedApiKey } from '../api-keys/api-keys.service';

/** Set by {@link OptionalApiKeyGuard} so downstream guards can attribute the request. */
export interface WithApiKey {
  apiKey?: ResolvedApiKey;
}

/**
 * Resolves an API key if one is presented, and does nothing if not.
 *
 * **This guard never rejects.** It authenticates, it does not authorise. Every endpoint it
 * fronts is currently reachable anonymously, so refusing an unrecognised key would break
 * callers who are allowed through without one — the only thing a key changes today is
 * which rate-limit tier applies.
 *
 * A key that is present but invalid or revoked is treated as absent rather than as an
 * error. That is the safer default while keys are optional: the alternative is that
 * revoking a key turns a working anonymous client into a 401 the moment it happens to send
 * a stale header. When endpoints start actually requiring a key, that requirement belongs
 * in a separate guard that can say no, not in this one.
 */
@Injectable()
export class OptionalApiKeyGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeysService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest & WithApiKey>();
    const raw = parseAuthorizationHeader(request.headers.authorization);

    if (raw !== null) {
      const resolved = await this.apiKeys.resolve(raw);
      if (resolved !== null) request.apiKey = resolved;
    }

    return true;
  }
}
