import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { PrismaClient } from '@wedding/db';
import { z } from 'zod';
import { PrismaCMSRepository } from '../repositories';
import { CMSService, isCMSError } from '../services/cms/cms.service';
import { isCoupleTenant } from '../middleware/couple-guard/couple-guard';
import { validate } from '../middleware/validate';
import { moveCoupleSection, toggleCoupleSection } from './studio/couple';
import { isEditorialSectionType } from './studio/design';
import { ErrorCode } from '@wedding/shared';

interface CMSRouteOptions extends FastifyPluginOptions {
  prisma: PrismaClient;
}

const sectionParamsSchema = z.object({
  eventId: z.string().uuid(),
  sectionId: z.string().uuid(),
});

const FORBIDDEN_FLORAL_ERROR = {
  success: false,
  error: {
    code: ErrorCode.FORBIDDEN,
    message: 'Seksi non-editorial tidak tersedia untuk akun pasangan',
  },
} as const;

export async function cmsRoutes(app: FastifyInstance, opts: CMSRouteOptions) {
  const { prisma } = opts;
  const repository = new PrismaCMSRepository(prisma);
  const cmsService = new CMSService({ repository });

  async function ensureCoupleEditorialSection(
    sectionId: string,
    eventId: string,
    tenantId: string
  ): Promise<'ok' | 'not_found' | 'forbidden'> {
    if (!(await isCoupleTenant(prisma, tenantId))) return 'ok';
    const existing = await cmsService.getSection(sectionId, eventId, tenantId);
    if (isCMSError(existing)) return 'not_found';
    return isEditorialSectionType(existing.section_type) ? 'ok' : 'forbidden';
  }

  // Auth hook for all CMS routes
  app.addHook('onRequest', app.authenticate);

  // GET /cms/sections/:eventId - List all sections for an event
  app.get('/sections/:eventId', async (request, reply) => {
    const user = request.user!;
    const { eventId } = request.params as { eventId: string };

    const sections = await cmsService.listSections(eventId, user.tenant_id);

    if (isCMSError(sections)) {
      return reply.status(sections.code === ErrorCode.NOT_FOUND ? 404 : 400).send({
        success: false,
        error: sections,
      });
    }

    const filtered = (await isCoupleTenant(prisma, user.tenant_id))
      ? sections.filter((section) => isEditorialSectionType(section.section_type))
      : sections;

    return reply.send({ data: filtered });
  });

  // GET /cms/sections/:eventId/:sectionId - Get a single section
  app.get('/sections/:eventId/:sectionId', async (request, reply) => {
    const user = request.user!;
    const { eventId, sectionId } = request.params as { eventId: string; sectionId: string };

    const section = await cmsService.getSection(sectionId, eventId, user.tenant_id);

    if (isCMSError(section)) {
      return reply.status(404).send({
        success: false,
        error: section,
      });
    }

    if (
      (await isCoupleTenant(prisma, user.tenant_id)) &&
      !isEditorialSectionType(section.section_type)
    ) {
      return reply.status(403).send(FORBIDDEN_FLORAL_ERROR);
    }

    return reply.send(section);
  });

  // PUT /cms/sections/:eventId/:sectionId/content - Update section content
  app.put('/sections/:eventId/:sectionId/content', async (request, reply) => {
    const user = request.user!;
    const { eventId, sectionId } = request.params as { eventId: string; sectionId: string };
    const { content } = request.body as { content: Record<string, unknown> };

    if (!content) {
      return reply.status(400).send({
        success: false,
        error: { code: ErrorCode.VALIDATION_FAILED, message: 'Content is required' },
      });
    }

    const guard = await ensureCoupleEditorialSection(sectionId, eventId, user.tenant_id);
    if (guard === 'forbidden') return reply.status(403).send(FORBIDDEN_FLORAL_ERROR);

    const updated = await cmsService.updateSectionContent(
      sectionId,
      eventId,
      user.tenant_id,
      content
    );

    if (isCMSError(updated)) {
      return reply.status(updated.code === ErrorCode.NOT_FOUND ? 404 : 400).send({
        success: false,
        error: updated,
      });
    }

    return reply.send(updated);
  });

  // PUT /cms/sections/:eventId/:sectionId/toggle - Activate/deactivate section
  app.put('/sections/:eventId/:sectionId/toggle', async (request, reply) => {
    const user = request.user!;
    const { eventId, sectionId } = request.params as { eventId: string; sectionId: string };
    const { is_active } = request.body as { is_active: boolean };

    if (typeof is_active !== 'boolean') {
      return reply.status(400).send({
        success: false,
        error: { code: ErrorCode.VALIDATION_FAILED, message: 'is_active must be a boolean' },
      });
    }

    if (await isCoupleTenant(prisma, user.tenant_id)) {
      const params = validate(request.params, sectionParamsSchema, reply);
      if (!params) return reply;
      const result = await toggleCoupleSection(
        prisma,
        user.tenant_id,
        params.eventId,
        params.sectionId,
        is_active
      );
      if (result.status === 'forbidden') return reply.status(403).send(FORBIDDEN_FLORAL_ERROR);
      if (result.status === 'not_found') {
        return reply.status(404).send({
          success: false,
          error: { code: ErrorCode.SECTION_NOT_FOUND, message: 'Section tidak ditemukan' },
        });
      }
      return reply.send(result.section);
    }

    const updated = await cmsService.toggleSectionActive(
      sectionId,
      eventId,
      user.tenant_id,
      is_active
    );

    if (isCMSError(updated)) {
      return reply.status(updated.code === ErrorCode.NOT_FOUND ? 404 : 400).send({
        success: false,
        error: updated,
      });
    }

    return reply.send(updated);
  });

  // PUT /cms/sections/:eventId/:sectionId/reorder - Change section sort order
  app.put('/sections/:eventId/:sectionId/reorder', async (request, reply) => {
    const user = request.user!;
    const { eventId, sectionId } = request.params as { eventId: string; sectionId: string };
    const { position } = request.body as { position: number };

    if (typeof position !== 'number' || !Number.isInteger(position)) {
      return reply.status(400).send({
        success: false,
        error: { code: ErrorCode.VALIDATION_FAILED, message: 'position must be a number' },
      });
    }

    if (await isCoupleTenant(prisma, user.tenant_id)) {
      const params = validate(request.params, sectionParamsSchema, reply);
      if (!params) return reply;
      const result = await moveCoupleSection(
        prisma,
        user.tenant_id,
        params.eventId,
        params.sectionId,
        position
      );
      if (result.status === 'forbidden') return reply.status(403).send(FORBIDDEN_FLORAL_ERROR);
      if (result.status === 'not_found') {
        return reply.status(404).send({
          success: false,
          error: { code: ErrorCode.SECTION_NOT_FOUND, message: 'Section tidak ditemukan' },
        });
      }
      if (result.status === 'invalid_position') {
        return reply.status(400).send({
          success: false,
          error: { code: ErrorCode.SORT_ORDER_CONFLICT, message: 'Urutan seksi tidak valid' },
        });
      }
      return reply.send(result.section);
    }

    const updated = await cmsService.updateSortOrder(sectionId, eventId, user.tenant_id, position);

    if (isCMSError(updated)) {
      return reply.status(updated.code === ErrorCode.NOT_FOUND ? 404 : 400).send({
        success: false,
        error: updated,
      });
    }

    return reply.send(updated);
  });

  // POST /cms/media/upload/:eventId - Upload media file
  app.post('/media/upload/:eventId', async (request, reply) => {
    const user = request.user!;
    const { eventId } = request.params as { eventId: string };

    const result = await cmsService.uploadMedia(eventId, user.tenant_id);

    if (isCMSError(result)) {
      return reply.status(result.code === ErrorCode.NOT_FOUND ? 404 : 501).send({
        success: false,
        error: result,
      });
    }

    return reply.send({
      success: true,
      url: result.url,
    });
  });
}
