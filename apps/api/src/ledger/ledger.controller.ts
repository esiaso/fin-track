import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { AuthUser } from '../auth/auth.types';
import { DomainError } from '../common/errors';
import { JournalsService } from './journals.service';
import { PeriodsService } from './periods.service';
import { AccountsService } from './accounts.service';
import { CreateJournalDto, ReverseJournalDto } from './dto/journal.dto';
import { CashFlowClassDto, CreateAccountDto, CreatePeriodDto, PeriodTransitionDto, RevenueMappingDto } from './dto/ledger.dto';
import { paging } from '../common/paging';

@ApiTags('ledger')
@ApiBearerAuth()
@Controller()
export class LedgerController {
  constructor(
    private readonly journals: JournalsService,
    private readonly periods: PeriodsService,
    private readonly accounts: AccountsService,
  ) {}

  /** Every signed-in user can list the companies their grants cover (the company picker), whatever their role. */
  @Get('companies')
  companies(@CurrentUser() u: AuthUser) {
    return this.accounts.companies(u.roles.some((g) => !g.companyId) ? undefined : [...new Set(u.roles.map((g) => g.companyId!))]);
  }

  @Get('accounts')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiQuery({ name: 'companyId' })
  listAccounts(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.accounts.list(u, companyId);
  }

  @Post('accounts')
  @RequirePermissions(Permission.ACCOUNT_MANAGE)
  createAccount(@CurrentUser() u: AuthUser, @Body() dto: CreateAccountDto) {
    return this.accounts.create(u, dto);
  }

  @Post('accounts/:id/cash-flow-class')
  @HttpCode(200)
  @RequirePermissions(Permission.ACCOUNT_MANAGE)
  @ApiOperation({ summary: 'Set the cash flow statement section of a balance sheet account (null: derive it from the account\'s use)' })
  setCashFlowClass(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CashFlowClassDto) {
    return this.accounts.setCashFlowClass(u, id, dto.cashFlowClass ?? null);
  }

  @Get('revenue-mappings')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiOperation({ summary: 'The revenue account each service type posts to, and the invoices waiting for one' })
  @ApiQuery({ name: 'companyId' })
  revenueMappings(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.accounts.revenueMappings(u, companyId);
  }

  @Post('revenue-mappings')
  @HttpCode(200)
  @RequirePermissions(Permission.ACCOUNT_MANAGE)
  @ApiOperation({ summary: 'Set the revenue account a service type posts to, for invoices and credit notes booked from now on' })
  setRevenueMapping(@CurrentUser() u: AuthUser, @Body() dto: RevenueMappingDto) {
    return this.accounts.setRevenueMapping(u, dto);
  }

  @Get('periods')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiQuery({ name: 'companyId' })
  listPeriods(@CurrentUser() u: AuthUser, @Query('companyId', ParseUUIDPipe) companyId: string) {
    return this.periods.list(u, companyId);
  }

  @Post('periods')
  @RequirePermissions(Permission.PERIOD_MANAGE)
  createPeriod(@CurrentUser() u: AuthUser, @Body() dto: CreatePeriodDto) {
    return this.periods.create(u, dto);
  }

  @Post('periods/:id/soft-close')
  @HttpCode(200)
  @RequirePermissions(Permission.PERIOD_MANAGE)
  softClose(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PeriodTransitionDto) {
    return this.periods.transition(u, id, 'SOFT_CLOSED', dto.reason);
  }

  @Post('periods/:id/lock')
  @HttpCode(200)
  @RequirePermissions(Permission.PERIOD_MANAGE)
  lock(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PeriodTransitionDto) {
    return this.periods.transition(u, id, 'LOCKED', dto.reason);
  }

  @Post('periods/:id/reopen')
  @HttpCode(200)
  @RequirePermissions(Permission.PERIOD_MANAGE)
  reopen(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PeriodTransitionDto) {
    return this.periods.transition(u, id, 'OPEN', dto.reason);
  }

  @Get('journals')
  @RequirePermissions(Permission.LEDGER_READ)
  @ApiQuery({ name: 'companyId' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'search', required: false, description: 'Part of the journal number, description or source reference' })
  @ApiQuery({ name: 'take', required: false })
  @ApiQuery({ name: 'skip', required: false })
  listJournals(
    @CurrentUser() u: AuthUser,
    @Query('companyId', ParseUUIDPipe) companyId: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('search') search?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.journals.list(u, { companyId, status, from, to, search: search?.trim(), ...paging(take, skip) });
  }

  @Get('journals/:id')
  @RequirePermissions(Permission.LEDGER_READ)
  getJournal(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.journals.get(u, id);
  }

  @Post('journals')
  @RequirePermissions(Permission.JOURNAL_CREATE)
  @ApiOperation({ summary: 'Create a manual draft journal (idempotent on Idempotency-Key per company)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  async createJournal(@CurrentUser() u: AuthUser, @Headers('idempotency-key') key: string | undefined, @Body() dto: CreateJournalDto) {
    if (!key || key.length < 8 || key.length > 120) throw new DomainError('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header (8-120 chars) is required', 400);
    const { journal, created } = await this.journals.createManual(u, { ...dto, idempotencyKey: `API:${key}` });
    return { created, journal };
  }

  @Post('journals/:id/validate')
  @HttpCode(200)
  @RequirePermissions(Permission.JOURNAL_CREATE)
  validate(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.journals.validate(u, id);
  }

  @Post('journals/:id/approve')
  @HttpCode(200)
  @RequirePermissions(Permission.JOURNAL_APPROVE)
  approve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.journals.approve(u, id);
  }

  @Post('journals/:id/post')
  @HttpCode(200)
  @RequirePermissions(Permission.JOURNAL_POST)
  post(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.journals.post(u, id);
  }

  @Post('journals/:id/reverse')
  @HttpCode(200)
  @RequirePermissions(Permission.JOURNAL_REVERSE)
  reverse(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReverseJournalDto) {
    return this.journals.reverse(u, id, dto.reason, dto.reversalDate);
  }
}
