import { randomUUID } from 'node:crypto';
import { prisma } from '../../../../lib/prisma.js';
import type { Prisma, PrismaClient } from '@prisma/client';

type Product = { monitorId: string } | { courseId: string };
const countMembers = { _count: { select: { members: true, courseMembers: true } } } as const;

export class MonitorClassRepository {
  constructor(private readonly database: PrismaClient = prisma) {}

  private ownsProduct(teacherUserId: string, product: Product) {
    const teacher = { userId: teacherUserId };
    return 'courseId' in product
      ? this.database.videoCourse.findFirst({ where: { id: product.courseId, teacher }, select: { id: true } })
      : this.database.monitor.findFirst({ where: { id: product.monitorId, teacher }, select: { id: true } });
  }

  async list(teacherUserId: string, target: Product | string) {
    const product = typeof target === 'string' ? { monitorId: target } : target;
    if (!await this.ownsProduct(teacherUserId, product)) return null;
    const classes = await this.database.monitorClass.findMany({
      where: product, orderBy: [{ archivedAt: { sort: 'asc', nulls: 'first' } }, { name: 'asc' }], include: countMembers,
    });
    return classes.map(dto);
  }

  async create(teacherUserId: string, target: Product | string, name: string) {
    const product = typeof target === 'string' ? { monitorId: target } : target;
    if (!await this.ownsProduct(teacherUserId, product)) return null;
    return dto(await this.database.monitorClass.create({
      data: { id: randomUUID(), ...product, name }, include: countMembers,
    }));
  }

  async rename(teacherUserId: string, target: Product | string, classId: string, name: string) {
    const product = typeof target === 'string' ? { monitorId: target } : target;
    if (!await this.ownsProduct(teacherUserId, product)) return null;
    const owned = await this.database.monitorClass.findFirst({ where: { id: classId, ...product }, select: { id: true } });
    if (!owned) return null;
    return dto(await this.database.monitorClass.update({ where: { id: classId }, data: { name }, include: countMembers }));
  }

  async archive(teacherUserId: string, target: Product | string, classId: string) {
    const product = typeof target === 'string' ? { monitorId: target } : target;
    if (!await this.ownsProduct(teacherUserId, product)) return false;
    return this.database.$transaction(async (tx) => {
      if (!await lockClass(tx, product, classId)) return false;
      await tx.monitorClassMember.deleteMany({ where: { ...product, classId } });
      await tx.sponsoredSeatBatch.updateMany({ where: { ...product, classId, paidAt: null }, data: { classId: null } });
      await tx.monitorClass.update({ where: { id: classId }, data: { archivedAt: new Date() } });
      return true;
    });
  }

  async assign(teacherUserId: string, target: Product | string, classId: string, rawEmail: string) {
    const product = typeof target === 'string' ? { monitorId: target } : target;
    const emailNormalized = rawEmail.trim().toLowerCase();
    if (!await this.ownsProduct(teacherUserId, product)) return { kind: 'CLASS_NOT_FOUND' as const };
    return this.database.$transaction(async (tx) => {
      const target = await lockClass(tx, product, classId);
      if (!target || target.archived_at) return { kind: 'CLASS_NOT_FOUND' as const };
      const hasSeat = await tx.sponsoredSeat.findFirst({ where: { emailNormalized, status: { not: 'REVOKED' }, batch: product }, select: { id: true } });
      if (!hasSeat) return { kind: 'SEAT_NOT_FOUND' as const };
      const student = await tx.student.findFirst({ where: { email: { equals: emailNormalized, mode: 'insensitive' } }, select: { id: true } });
      const where = 'courseId' in product
        ? { courseId_emailNormalized: { courseId: product.courseId, emailNormalized } }
        : { monitorId_emailNormalized: { monitorId: product.monitorId, emailNormalized } };
      await tx.monitorClassMember.upsert({ where, create: { id: randomUUID(), ...product, classId, emailNormalized, studentId: student?.id ?? null }, update: { classId } });
      return { kind: 'OK' as const, data: { ...product, classId, email: emailNormalized, studentId: student?.id ?? null } };
    });
  }

  async remove(teacherUserId: string, target: Product | string, classId: string, rawEmail: string) {
    const product = typeof target === 'string' ? { monitorId: target } : target;
    const emailNormalized = rawEmail.trim().toLowerCase();
    if (!await this.ownsProduct(teacherUserId, product)) return { kind: 'CLASS_NOT_FOUND' as const };
    const owned = await this.database.monitorClass.findFirst({ where: { id: classId, ...product }, select: { id: true } });
    if (!owned) return { kind: 'CLASS_NOT_FOUND' as const };
    const hasSeat = await this.database.sponsoredSeat.findFirst({ where: { emailNormalized, batch: product }, select: { id: true } });
    if (!hasSeat) return { kind: 'SEAT_NOT_FOUND' as const };
    const membership = await this.database.monitorClassMember.findFirst({ where: { ...product, classId, emailNormalized }, select: { studentId: true } });
    await this.database.monitorClassMember.deleteMany({ where: { ...product, classId, emailNormalized } });
    return { kind: 'OK' as const, data: { ...product, classId: null, email: emailNormalized, studentId: membership?.studentId ?? null } };
  }
}

async function lockClass(tx: Prisma.TransactionClient, product: Product, classId: string) {
  const monitorId = 'monitorId' in product ? product.monitorId : null;
  const courseId = 'courseId' in product ? product.courseId : null;
  const [row] = await tx.$queryRaw<Array<{ archived_at: Date | null }>>`
    SELECT archived_at FROM monitor_classes WHERE id = ${classId}::uuid
      AND monitor_id IS NOT DISTINCT FROM ${monitorId}::uuid
      AND course_id IS NOT DISTINCT FROM ${courseId}::uuid FOR UPDATE`;
  return row;
}

function dto(item: { id: string; monitorId: string | null; courseId: string | null; name: string; archivedAt: Date | null; _count: { members: number; courseMembers: number } }) {
  const product = item.courseId ? { courseId: item.courseId } : { monitorId: item.monitorId };
  return { id: item.id, ...product, name: item.name, archivedAt: item.archivedAt, memberCount: item._count.members + item._count.courseMembers };
}
