import { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import type { PrismaClient } from '@wedding/db';
import { ErrorCode } from '@wedding/shared';
import fp from 'fastify-plugin';
import { createAuthMiddleware } from '../middleware/tenant-isolation/tenant-isolation.middleware';
import { createRequestLogger } from '../config/logger/logger';

declare module 'fastify' {
  interface FastifyContextConfig {
    allowCouple?: boolean;
  }

  interface FastifyInstance {
    authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  }
}

export interface AuthPluginOptions {
  jwtSecret: string;
  prisma: PrismaClient;
}

/**
 * Auth plugin that registers the 'authenticate' decorator and
 * enriches the request logger with tenant_id after successful authentication.
 */
const authPlugin: FastifyPluginAsync<AuthPluginOptions> = async (app, opts) => {
  const authenticate = createAuthMiddleware(opts.jwtSecret);

  app.decorate('authenticate', async (request: FastifyRequest, reply: FastifyReply) => {
    await authenticate(request, reply);
    if (reply.sent || !request.user || request.routeOptions.config.allowCouple) return;

    const tenant = await opts.prisma.tenant.findUnique({
      where: { id: request.user.tenant_id },
      select: { kind: true },
    });
    if (tenant?.kind === 'couple') {
      reply.status(403).send({
        success: false,
        error: { code: ErrorCode.FORBIDDEN, message: 'Fitur ini hanya tersedia untuk akun agensi' },
      });
    }
  });

  // After authentication, enrich logger with tenant_id
  app.addHook('preHandler', async (request) => {
    if (request.user?.tenant_id) {
      request.log = createRequestLogger(request.log, {
        request_id: request.requestId,
        tenant_id: request.user.tenant_id,
      });
    }
  });
};

export const auth = fp(authPlugin, {
  name: 'auth',
});
