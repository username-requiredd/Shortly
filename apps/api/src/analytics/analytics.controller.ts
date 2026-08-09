import { Readable } from 'node:stream';
import { Controller, Get, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import type { AnalyticsRange, BreakdownQuery } from './analytics.dto';
import { analyticsRangeSchema, breakdownQuerySchema } from './analytics.dto';
import { AnalyticsService } from './analytics.service';

@Controller('links/:id')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get('stats')
  async stats(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query(new ZodValidationPipe(analyticsRangeSchema)) query: AnalyticsRange,
  ) {
    const [stats, dataFreshnessSeconds] = await Promise.all([
      this.analytics.stats(id, query),
      this.analytics.dataFreshnessSeconds(),
    ]);

    return { ...stats, dataFreshnessSeconds };
  }

  @Get('timeseries')
  async timeseries(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query(new ZodValidationPipe(analyticsRangeSchema)) query: AnalyticsRange,
  ) {
    const [result, dataFreshnessSeconds] = await Promise.all([
      this.analytics.timeseries(id, query),
      this.analytics.dataFreshnessSeconds(),
    ]);

    return {
      data: result.data,
      granularity: query.granularity,
      timezone: query.timezone,
      // Which rollup answered this. Useful when a number looks wrong and someone needs to
      // know whether they are looking at UTC days or local ones.
      source: result.source,
      dataFreshnessSeconds,
    };
  }

  @Get('breakdown')
  async breakdown(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query(new ZodValidationPipe(breakdownQuerySchema)) query: BreakdownQuery,
  ) {
    const [result, dataFreshnessSeconds] = await Promise.all([
      this.analytics.breakdown(id, query),
      this.analytics.dataFreshnessSeconds(),
    ]);

    return {
      dimension: query.dimension,
      data: result.data,
      cached: result.cached,
      dataFreshnessSeconds,
    };
  }

  @Get('uniques')
  async uniques(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query(new ZodValidationPipe(analyticsRangeSchema)) query: AnalyticsRange,
  ) {
    const [data, dataFreshnessSeconds] = await Promise.all([
      this.analytics.uniques(id, query),
      this.analytics.dataFreshnessSeconds(),
    ]);

    return {
      data,
      // Approximate by construction, and saying so in the payload is cheaper than a
      // support conversation about why two numbers disagree by 0.8%.
      method: 'hyperloglog',
      standardErrorPercent: 0.81,
      dataFreshnessSeconds,
    };
  }

  // Not `async`: the response is a stream handed to Fastify, so there is nothing to await
  // here. Marking it async would mean returning a promise that resolves before a single row
  // has been written, which is a misleading signature rather than a harmless one.
  @Get('export.csv')
  exportCsv(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query(new ZodValidationPipe(analyticsRangeSchema)) query: AnalyticsRange,
    @Res() reply: FastifyReply,
  ): void {
    void reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="link-${id}.csv"`);

    // Streamed, not buffered: a busy link over a long window is tens of thousands of rows.
    //
    // Readable.from, not the async generator itself. Fastify's send() accepts a stream or a
    // string and rejects anything else as "payload of invalid type 'object'" — an async
    // iterable is not a stream, and the failure only appears at request time.
    void reply.send(Readable.from(this.analytics.exportRows(id, query)));
  }
}

@Controller('me')
export class WorkspaceController {
  constructor(private readonly analytics: AnalyticsService) {}

  /**
   * Brief §11 calls this /workspace/stats, but there are no workspaces — PLAN.md D9 says
   * single-user, so "workspace" means "everything the caller owns". Named for what it is.
   */
  @Get('stats')
  async stats(@Query(new ZodValidationPipe(analyticsRangeSchema)) query: AnalyticsRange) {
    const [stats, pipelineFreshness] = await Promise.all([
      this.analytics.workspaceStats(query),
      this.analytics.dataFreshnessSeconds(),
    ]);

    const { dataFreshnessSeconds, ...rest } = stats;

    return {
      ...rest,
      // The snapshot path knows how old its own numbers are and that figure wins. Falling
      // back to the pipeline's freshness here would report the age of the last aggregator
      // flush — seconds — for totals that are minutes old.
      dataFreshnessSeconds: dataFreshnessSeconds ?? pipelineFreshness,
    };
  }
}
