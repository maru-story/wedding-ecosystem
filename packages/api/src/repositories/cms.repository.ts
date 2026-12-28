/**
 * Prisma adapter for CMSRepository interface.
 *
 * Implements the repository seam defined by CMSService,
 * translating domain operations into Prisma queries.
 */

import { PrismaClient, Prisma } from '@wedding/db';
import { SectionType } from '@wedding/shared';
import type { CMSRepository, SectionRecord } from '../services/cms/cms.service';

/**
 * Reorders invitation sections using a 2-phase negative-temp swap to avoid
 * P2002 collisions on @@unique([event_id, sort_order]).
 */
export async function applyTwoPhaseSortOrders(
  tx: Prisma.TransactionClient,
  updates: { id: string; sort_order: number }[],
  eventId?: string
): Promise<void> {
  const setSortOrder = async (id: string, sortOrder: number) => {
    if (!eventId) {
      await tx.invitationSection.update({ where: { id }, data: { sort_order: sortOrder } });
      return;
    }
    const res = await tx.invitationSection.updateMany({
      where: { id, event_id: eventId },
      data: { sort_order: sortOrder },
    });
    if (res.count !== 1) {
      throw new Error(`Section ${id} not found for event ${eventId}`);
    }
  };

  for (let i = 0; i < updates.length; i++) {
    await setSortOrder(updates[i].id, -(i + 1));
  }
  for (const update of updates) {
    await setSortOrder(update.id, update.sort_order);
  }
}

export class PrismaCMSRepository implements CMSRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async createSection(data: {
    id: string;
    event_id: string;
    section_type: SectionType;
    sort_order: number;
    is_active: boolean;
    content: Record<string, unknown>;
  }): Promise<SectionRecord> {
    const section = await this.prisma.invitationSection.create({
      data: {
        id: data.id,
        event_id: data.event_id,
        section_type: data.section_type,
        sort_order: data.sort_order,
        is_active: data.is_active,
        content: data.content as Prisma.InputJsonValue,
      },
    });

    return this.toSectionRecord(section);
  }

  async findSectionById(sectionId: string, eventId: string): Promise<SectionRecord | null> {
    const section = await this.prisma.invitationSection.findFirst({
      where: { id: sectionId, event_id: eventId },
    });

    return section ? this.toSectionRecord(section) : null;
  }

  async findSectionByType(
    eventId: string,
    sectionType: SectionType
  ): Promise<SectionRecord | null> {
    const section = await this.prisma.invitationSection.findFirst({
      where: { event_id: eventId, section_type: sectionType },
    });

    return section ? this.toSectionRecord(section) : null;
  }

  async findSectionsByEvent(eventId: string): Promise<SectionRecord[]> {
    const sections = await this.prisma.invitationSection.findMany({
      where: { event_id: eventId },
      orderBy: { sort_order: 'asc' },
    });

    return sections.map((s) => this.toSectionRecord(s));
  }

  async findActiveSectionsByEvent(eventId: string): Promise<SectionRecord[]> {
    const sections = await this.prisma.invitationSection.findMany({
      where: { event_id: eventId, is_active: true },
      orderBy: { sort_order: 'asc' },
    });

    return sections.map((s) => this.toSectionRecord(s));
  }

  async updateSection(
    sectionId: string,
    eventId: string,
    data: Partial<{
      sort_order: number;
      is_active: boolean;
      content: Record<string, unknown>;
      updated_at: Date;
    }>
  ): Promise<SectionRecord | null> {
    const updateData: Prisma.InvitationSectionUpdateInput = {
      ...data,
      content: data.content as Prisma.InputJsonValue | undefined,
    };

    const result = await this.prisma.invitationSection.updateMany({
      where: { id: sectionId, event_id: eventId },
      data: updateData,
    });

    if (result.count === 0) return null;

    const updated = await this.prisma.invitationSection.findFirst({
      where: { id: sectionId, event_id: eventId },
    });

    return updated ? this.toSectionRecord(updated) : null;
  }

  async updateManySortOrders(updates: { id: string; sort_order: number }[]): Promise<void> {
    await this.prisma.$transaction((tx) => applyTwoPhaseSortOrders(tx, updates));
  }

  async deleteSection(sectionId: string, eventId: string): Promise<boolean> {
    const result = await this.prisma.invitationSection.deleteMany({
      where: { id: sectionId, event_id: eventId },
    });

    return result.count > 0;
  }

  async findEventById(eventId: string, tenantId: string): Promise<{ id: string } | null> {
    return this.prisma.event.findFirst({
      where: { id: eventId, tenant_id: tenantId },
      select: { id: true },
    });
  }

  async getMaxSortOrder(eventId: string): Promise<number> {
    const result = await this.prisma.invitationSection.aggregate({
      where: { event_id: eventId },
      _max: { sort_order: true },
    });

    return result._max.sort_order ?? 0;
  }

  // --- Private Helpers ---

  private toSectionRecord(section: {
    id: string;
    event_id: string;
    section_type: string;
    sort_order: number;
    is_active: boolean;
    content: Prisma.JsonValue;
    updated_at: Date;
  }): SectionRecord {
    return {
      id: section.id,
      event_id: section.event_id,
      section_type: section.section_type as SectionType,
      sort_order: section.sort_order,
      is_active: section.is_active,
      content:
        typeof section.content === 'object' && section.content !== null
          ? (section.content as Record<string, unknown>)
          : {},
      updated_at: section.updated_at,
    };
  }
}
