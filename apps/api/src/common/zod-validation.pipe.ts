import { BadRequestException, Injectable } from '@nestjs/common';
import type { PipeTransform } from '@nestjs/common';
import type { ZodType, ZodTypeDef } from 'zod';

/**
 * Validation at the HTTP boundary, mirroring what parseEnv does at the process
 * boundary. Every issue is reported at once rather than one per request.
 *
 * Generic over input as well as output. `ZodSchema<T>` fixes both to the same type, which
 * rules out every schema that actually transforms — and query strings are the case that
 * needs it most, since everything arrives as text and has to be coerced to dates, numbers
 * and booleans on the way in.
 */
@Injectable()
export class ZodValidationPipe<TOut, TIn = unknown> implements PipeTransform<unknown, TOut> {
  constructor(private readonly schema: ZodType<TOut, ZodTypeDef, TIn>) {}

  transform(value: unknown): TOut {
    const result = this.schema.safeParse(value);

    if (!result.success) {
      throw new BadRequestException({
        error: 'validation_failed',
        issues: result.error.issues.map((issue) => ({
          path: issue.path.join('.') || '(root)',
          message: issue.message,
        })),
      });
    }

    return result.data;
  }
}
