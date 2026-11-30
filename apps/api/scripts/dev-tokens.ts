import { PrismaClient } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';

/**
 * Development and CI only: prints a signed token for every seeded user, as JSON keyed by the part of the email
 * before "@" (e.g. "controller", "accountant"). The browser end-to-end tests sign in with these.
 * Refuses to run in production.
 */
async function main() {
  if (process.env.NODE_ENV === 'production') throw new Error('dev-tokens is for development and CI only');
  const prisma = new PrismaClient();
  const audience = process.env.JWT_AUDIENCE || undefined;
  const jwt = new JwtService({
    secret: process.env.JWT_SECRET ?? 'change-me-dev-only',
    signOptions: { issuer: process.env.JWT_ISSUER ?? 'fintrack', expiresIn: Number(process.env.DEV_TOKEN_TTL_SECONDS ?? 86400), ...(audience ? { audience } : {}) },
  });
  const company = await prisma.company.findUnique({ where: { code: process.env.DEV_COMPANY_CODE ?? 'HOSP' } });
  if (!company) throw new Error('Company HOSP not found: run the seed first');
  const users = await prisma.user.findMany({ where: { active: true }, include: { roles: true }, orderBy: { email: 'asc' } });
  const tokens: Record<string, { id: string; name: string; email: string; token: string }> = {};
  for (const u of users) {
    const roles = u.roles.map((r) => ({ role: r.role, companyId: r.companyId, facilityId: r.facilityId }));
    if (!roles.some((r) => r.companyId === company.id || r.companyId === null)) continue;
    const key = u.email.split('@')[0];
    if (!tokens[key]) tokens[key] = { id: u.id, name: u.displayName, email: u.email, token: jwt.sign({ sub: u.id, roles }) };
  }
  process.stdout.write(JSON.stringify({ companyId: company.id, users: tokens }, null, 2) + '\n');
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
