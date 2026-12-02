import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { CreditService } from './credit.service';
import { LettersService } from './letters.service';
import { PlansService } from './plans.service';
import { CompanyDto, ContactDto, CreditReviewDto, CreditSettingsDto, DecisionDto, DunningRulesDto, DunningRunDto, LetterIdsDto, PaymentPlanDto, ReasonDto, TemplateVersionDto } from './dto/credit.dto';

@ApiTags('credit')
@ApiBearerAuth()
@Controller('credit')
export class CreditController {
  constructor(private readonly credit: CreditService, private readonly letters: LettersService, private readonly plans: PlansService) {}

  // ── settings ──
  @Get('settings')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  settings(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.credit.getSettings(u, companyId);
  }

  @Put('settings')
  @RequirePermissions(Permission.CREDIT_ADMIN)
  @ApiOperation({ summary: 'Credit thresholds: watch %, watch and suspension days past due, write-off second-approval amount' })
  saveSettings(@CurrentUser() u: AuthUser, @Body() dto: CreditSettingsDto) {
    const { companyId, ...s } = dto;
    return this.credit.saveSettings(u, companyId, s);
  }

  // ── accounts ──
  @Get('accounts')
  @RequirePermissions(Permission.AR_READ)
  @ApiOperation({ summary: 'Payer credit accounts: limit, exposure, utilisation, oldest days past due and status' })
  @ApiQuery({ name: 'companyId' })
  accounts(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.credit.accounts(u, companyId);
  }

  @Get('accounts/:payerId')
  @RequirePermissions(Permission.AR_READ)
  account(@CurrentUser() u: AuthUser, @Param('payerId', ParseUUIDPipe) payerId: string) {
    return this.credit.account(u, payerId);
  }

  @Patch('accounts/:payerId/contact')
  @RequirePermissions(Permission.AR_MANAGE)
  @ApiOperation({ summary: 'Where letters go: contact name, email (letters are emailed) and postal address (printed letters)' })
  contact(@CurrentUser() u: AuthUser, @Param('payerId', ParseUUIDPipe) payerId: string, @Body() dto: ContactDto) {
    return this.credit.updateContact(u, payerId, dto);
  }

  @Post('evaluate')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_MANAGE)
  @ApiOperation({ summary: 'Re-evaluate every account now (the worker does this hourly); status changes are published to CliniTrack' })
  evaluate(@CurrentUser() u: AuthUser, @Body() dto: CompanyDto) {
    return this.credit.evaluate(u, dto.companyId);
  }

  // ── reviews ──
  @Get('reviews')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  reviews(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string) {
    return this.credit.reviews(u, companyId, status);
  }

  @Post('reviews')
  @RequirePermissions(Permission.AR_MANAGE)
  @ApiOperation({ summary: 'Propose a credit limit, next review date and assessment; applies once another person approves' })
  propose(@CurrentUser() u: AuthUser, @Body() dto: CreditReviewDto) {
    return this.credit.proposeReview(u, dto);
  }

  @Post('reviews/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_APPROVE)
  approveReview(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.credit.decideReview(u, id, true, dto.note);
  }

  @Post('reviews/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_APPROVE)
  rejectReview(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.credit.decideReview(u, id, false, dto.note);
  }

  // ── letter templates and the dunning ladder ──
  @Get('templates')
  @RequirePermissions(Permission.AR_READ)
  @ApiOperation({ summary: 'Letter templates with every version of their wording and the placeholders allowed' })
  @ApiQuery({ name: 'companyId' })
  templates(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.letters.templates(u, companyId);
  }

  @Post('templates/:id/versions')
  @RequirePermissions(Permission.CREDIT_ADMIN)
  @ApiOperation({ summary: 'Save new wording as the next version (credit:admin only; a reason is required)' })
  saveTemplate(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TemplateVersionDto) {
    return this.letters.saveTemplate(u, id, dto);
  }

  @Get('rules')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  rules(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.letters.rules(u, companyId);
  }

  @Put('rules')
  @RequirePermissions(Permission.CREDIT_ADMIN)
  @ApiOperation({ summary: 'Replace the dunning ladder: which letter goes out at how many days past due' })
  saveRules(@CurrentUser() u: AuthUser, @Body() dto: DunningRulesDto) {
    return this.letters.saveRules(u, dto.companyId, dto.rules);
  }

  // ── letters ──
  @Post('dunning/run')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_MANAGE)
  @ApiOperation({ summary: 'Produce the statements and letters due (the worker does this daily); each item gets each step once' })
  run(@CurrentUser() u: AuthUser, @Body() dto: DunningRunDto) {
    return this.letters.run(u, dto.companyId, dto.asOf);
  }

  @Get('letters')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'payerId', required: false })
  list(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string, @Query('payerId') payerId?: string) {
    return this.letters.letters(u, companyId, { status, payerId: payerId || undefined });
  }

  @Get('letters/:id')
  @RequirePermissions(Permission.AR_READ)
  letter(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.letters.letter(u, id);
  }

  @Post('letters/send')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_MANAGE)
  @ApiOperation({ summary: 'Email the queued (and failed) email letters, or the ones named, through Mailtrap' })
  send(@CurrentUser() u: AuthUser, @Body() dto: LetterIdsDto) {
    return this.letters.send(u, dto.companyId, dto.ids);
  }

  @Post('letters/print')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_MANAGE)
  @ApiProduces('application/pdf')
  @ApiOperation({ summary: 'A PDF of the letters queued for print (or the ones named), one per page; marks them printed' })
  async print(@CurrentUser() u: AuthUser, @Body() dto: LetterIdsDto, @Res() res: Response) {
    const r = await this.letters.print(u, dto.companyId, dto.ids);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="letters-${new Date().toISOString().slice(0, 10)}.pdf"`);
    res.setHeader('Content-Length', String(r.pdf.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Letter-Count', String(r.count));
    res.end(r.pdf);
  }

  // ── payment plans ──
  @Get('plans')
  @RequirePermissions(Permission.AR_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  planList(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string, @Query('status') status?: string) {
    return this.plans.list(u, companyId, status);
  }

  @Post('plans')
  @RequirePermissions(Permission.AR_MANAGE)
  @ApiOperation({ summary: 'Propose a payment plan (instalments) for a debtor; approved by another person within their AR_PAYMENT_PLAN limit' })
  proposePlan(@CurrentUser() u: AuthUser, @Body() dto: PaymentPlanDto) {
    return this.plans.propose(u, dto);
  }

  @Post('plans/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_APPROVE)
  approvePlan(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.plans.decide(u, id, true, dto.note);
  }

  @Post('plans/:id/reject')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_APPROVE)
  rejectPlan(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.plans.decide(u, id, false, dto.note);
  }

  @Post('plans/:id/cancel')
  @HttpCode(200)
  @RequirePermissions(Permission.AR_MANAGE)
  cancelPlan(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto) {
    return this.plans.cancel(u, id, dto.reason);
  }
}
