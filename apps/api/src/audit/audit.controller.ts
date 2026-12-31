import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Permission } from '@fintrack/shared';
import { RequirePermissions } from '../auth/decorators';
import { AuditService } from './audit.service';
import { paging } from '../common/paging';

@ApiTags('audit')
@ApiBearerAuth()
@Controller('audit')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @RequirePermissions(Permission.AUDIT_READ)
  @ApiQuery({ name: 'entityType', required: false })
  @ApiQuery({ name: 'entityId', required: false })
  @ApiQuery({ name: 'take', required: false, description: 'Rows per page, at most 200' })
  @ApiQuery({ name: 'skip', required: false, description: 'Rows to pass over' })
  async list(@Query('entityType') entityType?: string, @Query('entityId') entityId?: string, @Query('take') take?: string, @Query('skip') skip?: string) {
    const { items, total } = await this.audit.list({ entityType, entityId, ...paging(take, skip) });
    return { items: items.map((r) => ({ ...r, seq: r.seq.toString() })), total };
  }

  @Get('verify')
  @RequirePermissions(Permission.AUDIT_READ)
  verify() {
    return this.audit.verifyChain();
  }
}
