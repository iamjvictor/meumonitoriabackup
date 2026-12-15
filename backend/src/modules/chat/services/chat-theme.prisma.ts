import { prisma } from '../../../lib/prisma.js';
import type { ChatTheme, ChatThemePort } from './chat-theme.js';

export function createPrismaChatTheme(): ChatThemePort {
  return {
    async getTheme(monitorId: string, subjectId: string): Promise<ChatTheme | null> {
      const monitor = await prisma.monitor.findUnique({ where: { id: monitorId }, select: { name: true } });
      if (!monitor) return null;
      const subject = await prisma.monitorSubject.findFirst({ where: { id: subjectId, monitorId }, select: { name: true, topics: { select: { name: true }, take: 300, orderBy: { name: 'asc' } } } });
      return { monitorName: monitor.name, subjectName: subject?.name ?? null, topics: subject?.topics.map((topic) => topic.name) ?? [] };
    },
  };
}
