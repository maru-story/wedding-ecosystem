import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@wedding/db';
import { ErrorCode } from '@wedding/shared';

export async function isCoupleTenant(prisma: PrismaClient, tenantId: string): Promise<boolean> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { kind: true },
  });
  return tenant?.kind === 'couple';
}

export function rejectCoupleTenant(prisma: PrismaClient) {
  return async function coupleGuardHook(request: FastifyRequest, reply: FastifyReply) {
    const tenantId = request.user?.tenant_id;
    if (!tenantId) return;
    if (await isCoupleTenant(prisma, tenantId)) {
      return reply.status(403).send({
        success: false,
        error: {
          code: ErrorCode.FORBIDDEN,
          message: 'Fitur ini hanya tersedia untuk akun agensi',
        },
      });
    }
  };
}
