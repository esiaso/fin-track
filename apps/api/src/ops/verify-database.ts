import 'reflect-metadata';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';

/**
 * Integrity check for a production database or a restored backup: `node dist/ops/verify-database.js`
 * (DATABASE_URL as usual; read-only). Checks that every migration finished, the audit hash chain is intact and every
 * posted journal balances in the base currency. Prints one JSON line and exits 1 if anything is wrong.
 */
async function main() {
  const prisma = new PrismaService();
  try {
    const migrations = await prisma.$queryRaw<{ total: number; unfinished: number; last: string | null }[]>`
      SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL)::int AS unfinished,
             MAX(migration_name) AS last FROM _prisma_migrations`;
    const [unbalanced] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM (
        SELECT j.id FROM journals j JOIN journal_lines l ON l.journal_id = j.id
         WHERE j.status IN ('POSTED', 'REVERSED')
         GROUP BY j.id HAVING SUM(l.base_debit) <> SUM(l.base_credit)) x`;
    const audit = await new AuditService(prisma).verifyChain();
    const ok = migrations[0].unfinished === 0 && unbalanced.n === 0 && audit.ok;
    console.log(JSON.stringify({ ok, migrations: migrations[0], unbalancedJournals: unbalanced.n, auditChain: audit }));
    process.exitCode = ok ? 0 : 1;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
