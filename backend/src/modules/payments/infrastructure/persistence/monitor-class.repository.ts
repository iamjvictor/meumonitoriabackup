import { randomUUID } from 'node:crypto';
import { prisma } from '../../../../lib/prisma.js';
import type { PrismaClient } from '@prisma/client';

export class MonitorClassRepository {
  constructor(private readonly database: PrismaClient = prisma) {}

  async list(teacherUserId: string, monitorId: string) {
    const monitor = await this.database.monitor.findFirst({ where: { id: monitorId, teacher: { userId: teacherUserId } }, select: { id: true } });
    if (!monitor) return null;
    const classes = await this.database.monitorClass.findMany({ where: { monitorId }, orderBy: [{ archivedAt: { sort: 'asc', nulls: 'first' } }, { name: 'asc' }], include: { _count: { select: { members: true } } } });
    return classes.map((item) => dto(item));
  }

  async create(teacherUserId: string, monitorId: string, name: string) {
    const monitor = await this.database.monitor.findFirst({ where: { id: monitorId, teacher: { userId: teacherUserId } }, select: { id: true } });
    if (!monitor) return null;
    const item = await this.database.monitorClass.create({ data: { id: randomUUID(), monitorId, name }, include: { _count: { select: { members: true } } } });
    return dto(item);
  }

  async rename(teacherUserId: string, monitorId: string, classId: string, name: string) {
    const owned = await this.database.monitorClass.findFirst({ where: { id: classId, monitorId, monitor: { teacher: { userId: teacherUserId } } }, select: { id: true } });
    if (!owned) return null;
    const item = await this.database.monitorClass.update({ where: { id: classId }, data: { name }, include: { _count: { select: { members: true } } } });
    return dto(item);
  }

  async archive(teacherUserId: string, monitorId: string, classId: string) {
    return this.database.$transaction(async (tx) => {
      const owned = await tx.$queryRaw<Array<{ archived_at: Date | null }>>`SELECT mc.archived_at FROM monitor_classes mc JOIN monitors m ON m.id = mc.monitor_id JOIN teachers t ON t.id = m.teacher_id WHERE mc.id = ${classId}::uuid AND mc.monitor_id = ${monitorId}::uuid AND t.user_id = ${teacherUserId}::uuid FOR UPDATE OF mc`;
      if (!owned.length) return false;
      await tx.monitorClassMember.deleteMany({ where: { monitorId, classId } });
      await tx.sponsoredSeatBatch.updateMany({ where: { monitorId, classId, paidAt: null }, data: { classId: null } });
      await tx.monitorClass.update({ where: { id: classId }, data: { archivedAt: new Date() } });
      return true;
    });
  }

  async assign(teacherUserId: string, monitorId: string, classId: string, rawEmail: string) {
    const emailNormalized = normalizeEmail(rawEmail);
    return this.database.$transaction(async (tx) => {
      const target = await tx.$queryRaw<Array<{ archived_at: Date | null }>>`SELECT mc.archived_at FROM monitor_classes mc JOIN monitors m ON m.id = mc.monitor_id JOIN teachers t ON t.id = m.teacher_id WHERE mc.id = ${classId}::uuid AND mc.monitor_id = ${monitorId}::uuid AND t.user_id = ${teacherUserId}::uuid FOR UPDATE OF mc`;
      if (!target.length || target[0]!.archived_at !== null) return { kind: 'CLASS_NOT_FOUND' as const };
      const hasSeat = await tx.sponsoredSeat.findFirst({ where: { emailNormalized, status: { not: 'REVOKED' }, batch: { monitorId } }, select: { id: true } });
      if (!hasSeat) return { kind: 'SEAT_NOT_FOUND' as const };
      const student = await tx.student.findFirst({ where: { email: { equals: emailNormalized, mode: 'insensitive' } }, select: { id: true } });
      await tx.monitorClassMember.upsert({ where: { monitorId_emailNormalized: { monitorId, emailNormalized } }, create: { id: randomUUID(), monitorId, classId, emailNormalized, studentId: student?.id ?? null }, update: { classId } });
      return { kind: 'OK' as const, data: { monitorId, classId, email: emailNormalized, studentId: student?.id ?? null } };
    });
  }

  async remove(teacherUserId: string, monitorId: string, classId: string, rawEmail: string) {
    const emailNormalized = normalizeEmail(rawEmail);
    const owned = await this.database.monitorClass.findFirst({ where: { id: classId, monitorId, monitor: { teacher: { userId: teacherUserId } } }, select: { id: true } });
    if (!owned) return { kind: 'CLASS_NOT_FOUND' as const };
    const hasSeat = await this.database.sponsoredSeat.findFirst({ where: { emailNormalized, batch: { monitorId } }, select: { id: true } });
    if (!hasSeat) return { kind: 'SEAT_NOT_FOUND' as const };
    const membership = await this.database.monitorClassMember.findFirst({ where: { monitorId, classId, emailNormalized }, select: { studentId: true } });
    await this.database.monitorClassMember.deleteMany({ where: { monitorId, classId, emailNormalized } });
    return { kind: 'OK' as const, data: { monitorId, classId: null, email: emailNormalized, studentId: membership?.studentId ?? null } };
  }
}

function dto(item: { id: string; monitorId: string; name: string; archivedAt: Date | null; _count: { members: number } }) {
  return { id: item.id, monitorId: item.monitorId, name: item.name, archivedAt: item.archivedAt, memberCount: item._count.members };
}
function normalizeEmail(email: string) { return email.trim().toLowerCase(); }
