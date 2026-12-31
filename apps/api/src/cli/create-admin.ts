import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { issueTemporaryPassword, passwordLoginAllowed, TEMPORARY_HOURS } from '../auth/passwords.service';

/** Why the command refused; the CLI exits with code 2 so an installer can tell it apart from a crash. */
export class CreateAdminRefused extends Error {}

export interface CreateAdminInput {
  email: string;
  displayName: string;
  /** Also give them a temporary password, for a server without single sign-on. */
  withPassword?: boolean;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Creates a system administrator over every company, for a new install where nobody can sign in yet.
 * The person signs in through SynergyOne ID with this email; FinTrack links the identity at first sign-in. With
 * --with-password they also get a temporary password, printed once.
 * FinTrack applies maker-checker to access changes, so an install needs two administrators before anyone
 * can be given access: run this once for each.
 */
export async function createAdmin(prisma: PrismaService, input: CreateAdminInput) {
  const email = input.email.trim().toLowerCase();
  const displayName = input.displayName.trim();
  if (!EMAIL.test(email)) throw new CreateAdminRefused(`"${input.email}" is not an email address`);
  if (!displayName) throw new CreateAdminRefused('A display name is required');
  const audit = new AuditService(prisma);
  return prisma.tx(async (tx) => {
    const existing = await tx.user.findUnique({ where: { email }, include: { roles: true } });
    if (existing) {
      const isAdmin = existing.roles.some((r) => r.role === 'SYSTEM_ADMIN' && !r.companyId && !r.facilityId);
      throw new CreateAdminRefused(`A user with email ${email} already exists${isAdmin ? ' and is already a system administrator' : ''}; give them access in FinTrack instead`);
    }
    const user = await tx.user.create({ data: { email, displayName } });
    const grant = await tx.roleAssignment.create({ data: { userId: user.id, role: 'SYSTEM_ADMIN', companyId: null, facilityId: null } });
    await audit.record(tx, { actorId: 'cli:create-admin', action: 'USER_CREATED', entityType: 'user', entityId: user.id, data: { email, via: 'create-admin' } });
    await audit.record(tx, { actorId: 'cli:create-admin', action: 'ROLE_GRANTED', entityType: 'role_assignment', entityId: grant.id, data: { userId: user.id, role: 'SYSTEM_ADMIN', companyId: null, facilityId: null, via: 'create-admin' } });
    const temporary = input.withPassword ? await issueTemporaryPassword(tx, user.id) : null;
    if (temporary) await audit.record(tx, { actorId: 'cli:create-admin', action: 'PASSWORD_ISSUED', entityType: 'user', entityId: user.id, data: { via: 'create-admin', expiresAt: temporary.expiresAt.toISOString() } });
    return { id: user.id, email: user.email, displayName: user.displayName, role: grant.role, temporaryPassword: temporary?.password };
  });
}

/**
 * Gives an existing person a temporary password from the server, for when nobody can approve one on screen: the first
 * password sign-in on a server without single sign-on, or a Finance Controller who is locked out.
 */
export async function resetPassword(prisma: PrismaService, input: { email: string }) {
  const email = input.email.trim().toLowerCase();
  if (!passwordLoginAllowed()) throw new CreateAdminRefused('Password sign-in is switched off (AUTH_PASSWORD_LOGIN=false)');
  const audit = new AuditService(prisma);
  return prisma.tx(async (tx) => {
    const user = await tx.user.findUnique({ where: { email } });
    if (!user) throw new CreateAdminRefused(`There is no FinTrack user with email ${email}`);
    if (!user.active) throw new CreateAdminRefused(`${email} is disabled; have them enabled in FinTrack first`);
    const temporary = await issueTemporaryPassword(tx, user.id);
    await tx.authSession.updateMany({ where: { userId: user.id, revokedAt: null, expiresAt: { gt: new Date() } }, data: { revokedAt: new Date(), revokedReason: 'Password reset' } });
    await audit.record(tx, { actorId: 'cli:reset-password', action: 'PASSWORD_ISSUED', entityType: 'user', entityId: user.id, data: { via: 'reset-password', expiresAt: temporary.expiresAt.toISOString() } });
    return { email: user.email, displayName: user.displayName, temporaryPassword: temporary.password };
  });
}

function arg(argv: string[], name: string) {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq?.slice(name.length + 3);
}

async function main(argv: string[]) {
  const email = arg(argv, 'email');
  const displayName = arg(argv, 'name');
  const reset = argv.includes('--reset-password');
  if (!email || (!displayName && !reset)) {
    console.error('Usage: node dist/cli/create-admin.js --email <email> --name "<display name>" [--with-password]\n       node dist/cli/create-admin.js --email <email> --reset-password');
    return 64;
  }
  const prisma = new PrismaService();
  try {
    const handOver = (p: string) => console.log(`Temporary password: ${p}\nIt is shown only here, works for ${TEMPORARY_HOURS} hours and must be replaced at first sign-in.`);
    if (reset) {
      const r = await resetPassword(prisma, { email });
      console.log(`New password for ${r.displayName} <${r.email}>; their open sessions have ended.`);
      handOver(r.temporaryPassword);
      return 0;
    }
    const u = await createAdmin(prisma, { email, displayName: displayName!, withPassword: argv.includes('--with-password') });
    console.log(`Created system administrator ${u.displayName} <${u.email}> (${u.id}).`);
    if (u.temporaryPassword) handOver(u.temporaryPassword);
    else console.log('They sign in with SynergyOne ID using this email address.');
    return 0;
  } catch (e) {
    if (e instanceof CreateAdminRefused) {
      console.error(e.message);
      return 2;
    }
    throw e;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
