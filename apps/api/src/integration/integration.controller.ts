import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, RawBodyRequest, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { InboxStatus } from '@prisma/client';
import { Request, Response } from 'express';
import { Permission } from '@fintrack/shared';
import { CurrentUser, Public, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { InboxService } from './inbox.service';
import { PrismaService } from '../prisma/prisma.service';
import { CliniTrackMessage, UntranslatableMessage, fromCliniTrack } from './clinitrack-messages';
import { timingSafeEqual } from 'crypto';
import { paging } from '../common/paging';

@ApiTags('integration')
@Controller('integration')
export class IntegrationController {
  constructor(
    private readonly inbox: InboxService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Inbound events from CliniTrack / SupplyTrack / PeopleTrack. Authenticated by per-source HMAC signature
   * (and mTLS / network policy at the gateway). Returns 202 for new events, 200 for duplicates.
   */
  @Post('events')
  @Public()
  @ApiOperation({ summary: 'Ingest a signed integration event (idempotent per source_system + event_id)' })
  @ApiHeader({ name: 'X-FinTrack-Timestamp', required: true, description: 'Unix seconds' })
  @ApiHeader({ name: 'X-FinTrack-Signature', required: true, description: 'v1=hex(HMAC-SHA256(secret, `${timestamp}.${rawBody}`))' })
  @ApiBody({ schema: { type: 'object', description: 'IntegrationEventEnvelope (see packages/shared/src/events.ts)' } })
  async ingest(
    @Req() req: RawBodyRequest<Request>,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-fintrack-timestamp') timestamp?: string,
    @Headers('x-fintrack-signature') signature?: string,
  ) {
    if (!req.rawBody) throw new DomainError('BAD_REQUEST', 'Empty body', 400);
    const result = await this.inbox.ingest(req.rawBody, { timestamp, signature });
    res.status(result.status === 'ACCEPTED' ? 202 : 200);
    return result;
  }

  /**
   * CliniTrack's SynergyOne messages (FHIR R4 envelopes), which CliniTrack POSTs to `<FINTRACK_URL>/messages` with
   * bearer `FINTRACK_TOKEN`: set CliniTrack's FINTRACK_URL to `<FinTrack API>/api/v1/integration/clinitrack` and its
   * FINTRACK_TOKEN to FinTrack's CLINITRACK_MESSAGES_TOKEN. Payments, invoices and claim submissions and outcomes
   * are translated into FinTrack's own events (see clinitrack-messages.ts) and go through the inbox like signed ones;
   * the rest are acknowledged and dropped, so they do not hold up the facility's later messages, which CliniTrack
   * sends in order.
   */
  @Post('clinitrack/messages')
  @Public()
  @ApiOperation({ summary: 'Receive a CliniTrack SynergyOne message (FHIR envelope): payments, invoices and claims become FinTrack events' })
  @ApiHeader({ name: 'Authorization', required: true, description: 'Bearer CLINITRACK_MESSAGES_TOKEN' })
  async cliniTrackMessage(@Res({ passthrough: true }) res: Response, @Body() msg: CliniTrackMessage, @Headers('authorization') authorization?: string) {
    const expected = process.env.CLINITRACK_MESSAGES_TOKEN ?? '';
    const given = Buffer.from((authorization ?? '').replace(/^Bearer\s+/i, ''));
    if (!expected || given.length !== Buffer.byteLength(expected) || !timingSafeEqual(given, Buffer.from(expected))) throw new DomainError('UNAUTHORIZED', 'Bad or missing CliniTrack message token', 401);
    if (!msg || typeof msg !== 'object' || typeof msg.messageId !== 'string' || msg.messageId.length < 8 || typeof msg.type !== 'string') {
      throw new DomainError('INVALID_MESSAGE', 'Expected a CliniTrack message envelope (messageId, type, correlation, resource)', 400);
    }
    const code = msg.correlation?.facilityCode;
    const facility = code ? await this.prisma.facility.findUnique({ where: { externalId: code }, include: { company: { select: { code: true } } } }) : null;
    // Refused (CliniTrack retries) rather than dropped: nothing from an unmapped facility can be booked.
    if (!facility) throw new DomainError('UNKNOWN_FACILITY', `No FinTrack facility has external id ${code ?? '(none)'}`, 422);
    let env;
    try {
      env = fromCliniTrack(msg, { externalId: facility.externalId, companyCode: facility.company.code });
    } catch (e) {
      if (e instanceof UntranslatableMessage) throw new DomainError('UNTRANSLATABLE_MESSAGE', e.message, 422);
      throw e;
    }
    if (!env) {
      res.status(200);
      return { messageId: msg.messageId, status: 'NOT_TAKEN', reason: `FinTrack does not take ${msg.type} messages${msg.type.startsWith('claim.') ? ' with this claim status' : ''}` };
    }
    const result = await this.inbox.accept(env);
    res.status(result.status === 'ACCEPTED' ? 202 : 200);
    return { messageId: msg.messageId, eventType: env.event_type, ...result };
  }

  @Get('inbox')
  @ApiBearerAuth()
  @RequirePermissions(Permission.INTEGRATION_ADMIN)
  @ApiQuery({ name: 'status', required: false, enum: InboxStatus })
  @ApiQuery({ name: 'sourceSystem', required: false })
  @ApiQuery({ name: 'take', required: false, description: 'Rows per page, at most 200' })
  @ApiQuery({ name: 'skip', required: false, description: 'Rows to pass over' })
  list(@Query('status') status?: InboxStatus, @Query('sourceSystem') sourceSystem?: string, @Query('take') take?: string, @Query('skip') skip?: string) {
    return this.inbox.list({ status, sourceSystem, ...paging(take, skip) });
  }

  @Post('inbox/:id/replay')
  @HttpCode(200)
  @ApiBearerAuth()
  @RequirePermissions(Permission.INTEGRATION_ADMIN)
  replay(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.inbox.replay(u, id);
  }

  @Get('trace')
  @ApiBearerAuth()
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiQuery({ name: 'inboxId', required: false })
  @ApiQuery({ name: 'journalId', required: false })
  trace(@Query('inboxId') inboxId?: string, @Query('journalId') journalId?: string) {
    if (!inboxId && !journalId) throw new DomainError('BAD_REQUEST', 'inboxId or journalId required', 400);
    return this.inbox.trace({ inboxId, journalId });
  }
}
