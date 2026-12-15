import { prisma } from '../../../lib/prisma.js';
import type { ChatTheme, ChatThemePort } from './chat-theme.js';

export function createPrismaChatTheme(): ChatThemePort {
  return {
    async getTheme(monitorId: string, subjectId: string): Promise<ChatTheme | null> {
      const monitor = await prisma.monitor.findUnique({ where: { id: monitorId }, select: { name: true } });
      if (!monitor) return null;
      // O tema é o do monitor INTEIRO (todas as disciplinas e tópicos): a pergunta de Física num chat de Química continua sendo do tema do monitor.
      const subjects = await prisma.monitorSubject.findMany({ where: { monitorId }, select: { id: true, name: true, topics: { select: { name: true }, take: 300, orderBy: { name: 'asc' } } }, orderBy: { position: 'asc' }, take: 100 });
      const current = subjects.find((subject) => subject.id === subjectId);
      const ordered = current ? [current, ...subjects.filter((subject) => subject.id !== current.id)] : subjects;
      return { monitorName: monitor.name, subjects: subjects.map((subject) => subject.name), topics: [...new Set(ordered.flatMap((subject) => subject.topics.map((topic) => topic.name)))] };
    },
  };
}
