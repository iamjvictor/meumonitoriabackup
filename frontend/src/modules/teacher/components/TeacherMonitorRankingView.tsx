'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Crown,
  Flame,
  Loader2,
  Plus,
  Search,
  Trophy,
  Users,
} from 'lucide-react';
import { OptimizedImage } from '@/shared';
import type { TeacherMonitor } from '../services/TeacherMonitorService';

export interface RankingStudent {
  rank: number;
  studentId: string;
  fullName: string;
  avatarUrl: string | null;
  score: number;
  correctAnswers: number;
  totalAnswered: number;
  accuracy: number;
  streakDays: number;
  totalChallenges?: number;
  isCurrentUser?: boolean;
}

interface TeacherMonitorRankingViewProps {
  monitors: TeacherMonitor[];
  onCreateMonitor?: () => void;
}

export const TeacherMonitorRankingView: React.FC<TeacherMonitorRankingViewProps> = ({
  monitors,
  onCreateMonitor,
}) => {
  const apiUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8443';

  // Monitor selecionado
  const [selectedMonitorId, setSelectedMonitorId] = useState<string>(() => monitors[0]?.id || '');
  const [selectedPeriod, setSelectedPeriod] = useState<'week' | 'month' | 'all'>('month');
  const [searchQuery, setSearchQuery] = useState('');

  // Paginação
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(20);

  const [selectedMonth] = useState<string>(() => {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
    }).format(new Date());
  });

  const [rankingList, setRankingList] = useState<RankingStudent[]>([]);
  const [totalChallengesInPeriod, setTotalChallengesInPeriod] = useState<number>(0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  // Sincroniza o monitor selecionado caso a lista de monitores mude
  useEffect(() => {
    if (monitors.length > 0 && (!selectedMonitorId || !monitors.some((m) => m.id === selectedMonitorId))) {
      setSelectedMonitorId(monitors[0].id);
    }
  }, [monitors, selectedMonitorId]);

  // Carrega os dados do ranking para o monitor e período selecionados
  useEffect(() => {
    if (!selectedMonitorId) {
      setRankingList([]);
      setIsLoading(false);
      return;
    }

    let isCancelled = false;
    setIsLoading(true);
    setError(false);

    const fetchRanking = async () => {
      try {
        const res = await fetch(
          `${apiUrl}/api/v1/student/monitors/${selectedMonitorId}/daily-challenge/ranking?period=${selectedPeriod}&month=${selectedMonth}`,
          { credentials: 'include', cache: 'no-store' }
        );

        if (res.status === 404) {
          if (!isCancelled) {
            setRankingList([]);
            setTotalChallengesInPeriod(selectedPeriod === 'week' ? 7 : 0);
          }
          return;
        }

        if (!res.ok) {
          throw new Error(`Falha ao buscar ranking: ${res.status}`);
        }

        const data = await res.json();
        if (isCancelled) return;

        if (data.data && Array.isArray(data.data.ranking) && data.data.ranking.length > 0) {
          const mapped: RankingStudent[] = data.data.ranking.map((item: RankingStudent) => ({
            ...item,
            fullName: item.fullName || 'Estudante',
            avatarUrl: item.avatarUrl || null,
          }));

          const periodChallenges =
            typeof data.data.totalChallenges === 'number'
              ? data.data.totalChallenges
              : selectedPeriod === 'week'
              ? 7
              : 0;

          setRankingList(mapped);
          setTotalChallengesInPeriod(periodChallenges);
        } else {
          setRankingList([]);
          setTotalChallengesInPeriod(selectedPeriod === 'week' ? 7 : 0);
        }
      } catch (err) {
        console.error('Erro ao carregar ranking do monitor:', err);
        if (!isCancelled) {
          setError(true);
        }
      } finally {
        if (!isCancelled) {
          setIsLoading(false);
        }
      }
    };

    void fetchRanking();

    return () => {
      isCancelled = true;
    };
  }, [apiUrl, retryNonce, selectedMonth, selectedMonitorId, selectedPeriod]);

  // Informações do monitor ativo
  const activeMonitor = useMemo(() => {
    return monitors.find((m) => m.id === selectedMonitorId) || monitors[0] || null;
  }, [monitors, selectedMonitorId]);

  const periodLabel = useMemo(() => {
    if (selectedPeriod === 'week') return 'Últimos 7 dias';
    if (selectedPeriod === 'all') return 'Histórico Geral';
    return 'Este mês';
  }, [selectedPeriod]);

  // Métricas agregadas do ranking deste monitor
  const monitorStats = useMemo(() => {
    const totalParticipants = rankingList.length;
    const totalAnswers = rankingList.reduce((acc, curr) => acc + (curr.totalAnswered || 0), 0);
    const totalCorrect = rankingList.reduce((acc, curr) => acc + (curr.correctAnswers || 0), 0);
    const avgAccuracy =
      totalAnswers > 0 ? Math.round((totalCorrect / totalAnswers) * 100) : 0;
    const topScore = rankingList[0]?.score ?? 0;
    const leaderName = rankingList[0]?.fullName ?? 'Nenhum participante';

    return {
      totalParticipants,
      totalAnswers,
      totalCorrect,
      avgAccuracy,
      topScore,
      leaderName,
    };
  }, [rankingList]);

  // Lista filtrada pela barra de pesquisa
  const filteredRanking = useMemo(() => {
    if (!searchQuery.trim()) return rankingList;
    return rankingList.filter((student) =>
      student.fullName.toLowerCase().includes(searchQuery.toLowerCase())
    );
  }, [rankingList, searchQuery]);

  // Reset page when filter or search changes
  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, selectedPeriod, selectedMonitorId, pageSize]);

  // Pódio Top 3
  const top3 = useMemo(() => {
    const first = filteredRanking.find((s) => s.rank === 1) || (filteredRanking.length > 0 ? filteredRanking[0] : null);
    const second = filteredRanking.find((s) => s.rank === 2) || (filteredRanking.length > 1 ? filteredRanking[1] : null);
    const third = filteredRanking.find((s) => s.rank === 3) || (filteredRanking.length > 2 ? filteredRanking[2] : null);
    return { first, second, third };
  }, [filteredRanking]);

  // Paginação dos alunos
  const totalPages = Math.max(1, Math.ceil(filteredRanking.length / pageSize));
  const safeCurrentPage = Math.min(currentPage, totalPages);

  const paginatedStudents = useMemo(() => {
    const startIndex = (safeCurrentPage - 1) * pageSize;
    return filteredRanking.slice(startIndex, startIndex + pageSize);
  }, [filteredRanking, safeCurrentPage, pageSize]);

  // Se o professor não tiver nenhum monitor criado
  if (monitors.length === 0) {
    return (
      <div className="glass-surface-warm space-y-4 rounded-[22px] p-8 text-center shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] sm:p-12">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-[#132E20]/10 text-[#132E20]">
          <Bot className="h-8 w-8" />
        </div>
        <div className="mx-auto max-w-md space-y-1">
          <h3 className="font-heading text-xl font-bold text-[#132E20]">
            Nenhum Monitor de IA criado ainda
          </h3>
          <p className="text-xs leading-relaxed text-[#5A4233] sm:text-sm">
            Crie seu primeiro agente inteligente de estudo para que os alunos possam interagir, responder desafios e participar do ranking.
          </p>
        </div>
        {onCreateMonitor && (
          <button
            type="button"
            onClick={onCreateMonitor}
            className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl bg-[#132E20] px-6 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-[#2E5B37]"
          >
            <Plus className="h-4 w-4" />
            <span>Criar Primeiro Monitor</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* SELETOR DE MONITORIA E CABEÇALHO */}
      <div className="glass-surface-warm space-y-6 rounded-[22px] p-5 shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] sm:p-7">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-1">
            <div className="inline-flex items-center space-x-1.5 text-xs font-extrabold uppercase tracking-[0.14em] text-[#2E5B37]">
              <Trophy className="h-4 w-4 text-amber-600" />
              <span>Ranking dos Alunos por Monitor</span>
            </div>
            <h2 className="font-heading text-2xl font-extrabold text-[#132E20]">
              Desempenho no Monitor
            </h2>
            <p className="max-w-xl text-xs leading-relaxed text-[#5A4233]">
              Selecione o monitor para visualizar o engajamento, os acertos dos alunos e a classificação no Desafio Diário.
            </p>
          </div>

          {/* Dropdown Seletor de Monitores */}
          <div className="flex shrink-0 items-center gap-2">
            <span className="hidden text-xs font-bold text-[#5A4233] sm:inline">
              Monitor:
            </span>
            <div className="relative w-full min-w-[220px] sm:min-w-[280px]">
              <select
                value={selectedMonitorId}
                onChange={(e) => setSelectedMonitorId(e.target.value)}
                className="min-h-11 w-full cursor-pointer appearance-none rounded-2xl border border-[#2C1E16]/15 bg-white/85 px-4 py-3 pr-10 text-xs font-bold text-[#132E20] shadow-xs transition hover:border-[#2E5B37] focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/30"
              >
                {monitors.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} {m.status === 'PUBLISHED' ? '(Publicado)' : '(Rascunho)'}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute top-1/2 right-3.5 h-4 w-4 -translate-y-1/2 text-[#5A4233]" />
            </div>
          </div>
        </div>

        {/* 3 KPIS DO MONITOR SELECIONADO (DEEP FOREST GLASS v2.4) */}
        <div className="grid grid-cols-1 gap-4 pt-2 sm:grid-cols-3">
          {/* KPI 1: ALUNOS PARTICIPANTES / RESPOSTAS */}
          <div className="relative overflow-hidden rounded-[20px] border border-white/15 bg-gradient-to-br from-[#132E20]/94 via-[#0E2318]/95 to-[#0B1C13]/96 p-5 text-white shadow-[0_14px_30px_-14px_rgba(8,22,14,0.45)] backdrop-blur-md transition sm:p-6">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-extrabold uppercase tracking-wider text-emerald-200/85">
                Alunos Participantes
              </span>
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/12 text-emerald-200">
                <Users className="h-4.5 w-4.5" />
              </div>
            </div>
            <div className="mt-3 flex min-h-[38px] items-baseline gap-2">
              {isLoading ? (
                <div className="h-8 w-20 animate-pulse rounded-lg bg-white/20" />
              ) : (
                <>
                  <p className="font-heading text-3xl font-black text-white sm:text-4xl">
                    {monitorStats.totalParticipants.toLocaleString('pt-BR')}
                  </p>
                  <span className="text-xs font-semibold text-white/80">
                    {monitorStats.totalParticipants === 1 ? 'aluno' : 'alunos'}
                  </span>
                </>
              )}
            </div>
            <p className="mt-1.5 truncate text-[11px] text-[#E6EADF]/75">
              {monitorStats.totalAnswers.toLocaleString('pt-BR')} respostas computadas
            </p>
          </div>

          {/* KPI 2: ACERTOS & TAXA DE PRECISÃO */}
          <div className="relative overflow-hidden rounded-[20px] border border-white/15 bg-gradient-to-br from-[#132E20]/94 via-[#0E2318]/95 to-[#0B1C13]/96 p-5 text-white shadow-[0_14px_30px_-14px_rgba(8,22,14,0.45)] backdrop-blur-md transition sm:p-6">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-extrabold uppercase tracking-wider text-emerald-200/85">
                Precisão Média
              </span>
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/12 text-[#76D69B]">
                <CheckCircle2 className="h-4.5 w-4.5" />
              </div>
            </div>
            <div className="mt-3 flex min-h-[38px] items-baseline gap-2">
              {isLoading ? (
                <div className="h-8 w-24 animate-pulse rounded-lg bg-white/20" />
              ) : (
                <>
                  <p className="font-heading text-3xl font-black text-white sm:text-4xl">
                    {monitorStats.avgAccuracy}%
                  </p>
                  <span className="text-xs font-semibold text-emerald-300">
                    ({monitorStats.totalCorrect.toLocaleString('pt-BR')} acertos)
                  </span>
                </>
              )}
            </div>
            <p className="mt-1.5 truncate text-[11px] text-[#E6EADF]/75">
              Aproveitamento médio geral do monitor
            </p>
          </div>

          {/* KPI 3: LÍDER DO RANKING */}
          <div className="relative overflow-hidden rounded-[20px] border border-white/15 bg-gradient-to-br from-[#132E20]/94 via-[#0E2318]/95 to-[#0B1C13]/96 p-5 text-white shadow-[0_14px_30px_-14px_rgba(8,22,14,0.45)] backdrop-blur-md transition sm:p-6">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-extrabold uppercase tracking-wider text-emerald-200/85">
                Líder do Monitor
              </span>
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/12 text-amber-300">
                <Crown className="h-4.5 w-4.5" />
              </div>
            </div>
            <div className="mt-3 flex min-h-[38px] items-baseline gap-2">
              {isLoading ? (
                <div className="h-8 w-28 animate-pulse rounded-lg bg-white/20" />
              ) : (
                <p className="max-w-full truncate font-heading text-2xl font-black text-amber-300 sm:text-3xl">
                  {rankingList.length > 0 ? `${monitorStats.topScore.toLocaleString('pt-BR')} XP` : '0 XP'}
                </p>
              )}
            </div>
            <p className="mt-1.5 truncate text-[11px] text-[#E6EADF]/80">
              1º Lugar: <strong className="font-bold text-white">{monitorStats.leaderName}</strong>
            </p>
          </div>
        </div>
      </div>

      {/* BARRA DE FILTROS E PESQUISA */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <span className="glass-surface-warm rounded-xl px-3.5 py-2.5 text-xs font-semibold text-[#5A4233]">
            Monitor: <strong className="text-[#132E20]">{activeMonitor?.name || 'Selecionado'}</strong>
          </span>

          {/* Filtros de Período */}
          <div className="glass-surface-warm flex items-center rounded-xl p-1">
            <button
              type="button"
              onClick={() => setSelectedPeriod('week')}
              className={`min-h-9 cursor-pointer rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                selectedPeriod === 'week'
                  ? 'bg-[#132E20] text-white shadow-sm'
                  : 'text-[#5A4233] hover:bg-white/70 hover:text-[#2C1E16]'
              }`}
            >
              Esta semana
            </button>
            <button
              type="button"
              onClick={() => setSelectedPeriod('month')}
              className={`min-h-9 cursor-pointer rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                selectedPeriod === 'month'
                  ? 'bg-[#132E20] text-white shadow-sm'
                  : 'text-[#5A4233] hover:bg-white/70 hover:text-[#2C1E16]'
              }`}
            >
              Este mês
            </button>
            <button
              type="button"
              onClick={() => setSelectedPeriod('all')}
              className={`min-h-9 cursor-pointer rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                selectedPeriod === 'all'
                  ? 'bg-[#132E20] text-white shadow-sm'
                  : 'text-[#5A4233] hover:bg-white/70 hover:text-[#2C1E16]'
              }`}
            >
              Geral (Histórico)
            </button>
          </div>
        </div>

        {/* Campo de Pesquisa de Aluno */}
        <div className="relative w-full sm:w-auto sm:min-w-[240px]">
          <Search className="absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[#7D6352]" />
          <input
            type="text"
            placeholder="Buscar estudante..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="min-h-11 w-full rounded-xl border border-white/75 bg-white/80 py-2.5 pr-4 pl-10 text-xs text-[#2C1E16] shadow-xs backdrop-blur-sm placeholder:text-[#7D6352]/70 focus:border-[#2E5B37] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#2E5B37]/25"
          />
        </div>
      </div>

      {/* CONTEÚDO PRINCIPAL DO RANKING */}
      {isLoading ? (
        <div className="glass-surface-warm flex min-h-[340px] items-center justify-center rounded-[22px] shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)]">
          <div className="flex items-center gap-3 text-sm font-semibold text-[#5A4233]">
            <Loader2 className="h-5 w-5 animate-spin text-[#2E5B37]" />
            Carregando o ranking dos alunos deste monitor...
          </div>
        </div>
      ) : error ? (
        <div className="glass-surface-warm flex min-h-[280px] flex-col items-center justify-center rounded-[22px] border border-rose-300/70 px-6 text-center shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)]">
          <AlertCircle className="h-8 w-8 text-rose-600" />
          <h3 className="mt-3 font-heading text-lg font-bold text-[#132E20]">
            Erro ao carregar dados do ranking
          </h3>
          <p className="mt-1 max-w-sm text-xs text-[#5A4233]">
            Não foi possível carregar as informações do ranking deste monitor.
          </p>
          <div className="mt-4">
            <button
              type="button"
              onClick={() => setRetryNonce((val) => val + 1)}
              className="min-h-11 cursor-pointer rounded-xl bg-[#2E5B37] px-5 py-2.5 text-xs font-bold text-white transition hover:bg-[#132E20]"
            >
              Tentar novamente
            </button>
          </div>
        </div>
      ) : rankingList.length === 0 ? (
        <div className="glass-surface-warm flex min-h-[300px] flex-col items-center justify-center rounded-[22px] px-6 text-center shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)]">
          <Trophy className="mb-2 h-10 w-10 text-[#2E5B37]/45" />
          <h3 className="font-heading text-lg font-bold text-[#132E20]">
            Ainda não há participantes {selectedPeriod === 'week' ? 'nesta semana' : selectedPeriod === 'all' ? 'no histórico desta monitoria' : 'neste mês'}
          </h3>
          <p className="mt-1 max-w-md text-xs leading-relaxed text-[#5A4233]">
            Assim que seus alunos responderem às questões e desafios do monitor <strong className="text-[#132E20]">{activeMonitor?.name}</strong>, a pontuação e classificação aparecerão aqui.
          </p>
        </div>
      ) : (
        <div className="glass-surface-warm space-y-7 rounded-[22px] p-5 shadow-[0_14px_34px_-18px_rgba(8,22,14,0.35)] sm:p-7">
          {/* Header da Classificação */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2C1E16]/10 pb-5">
            <div>
              <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-[#2E5B37]">
                Classificação · {periodLabel}
              </p>
              <h3 className="mt-1 font-heading text-xl font-bold text-[#132E20] sm:text-2xl">
                Alunos Classificados ({activeMonitor?.name})
              </h3>
            </div>
            <div className="flex items-center gap-3 text-xs font-bold text-[#5A4233]">
              <span>
                {searchQuery
                  ? `Exibindo ${filteredRanking.length} ${filteredRanking.length === 1 ? 'resultado' : 'resultados'}`
                  : `Total de ${rankingList.length} alunos classificados`}
              </span>
              {/* Seletor de itens por página quando há muitos alunos */}
              {rankingList.length > 20 && (
                <div className="ml-2 flex items-center gap-1.5">
                  <span className="text-[11px] font-normal text-[#7D6352]">Por página:</span>
                  <select
                    value={pageSize}
                    onChange={(e) => setPageSize(Number(e.target.value))}
                    className="cursor-pointer rounded-lg border border-[#2C1E16]/15 bg-white/80 px-2 py-1 text-xs font-bold text-[#132E20]"
                  >
                    <option value={20}>20</option>
                    <option value={50}>50</option>
                    <option value={100}>100</option>
                  </select>
                </div>
              )}
            </div>
          </div>

          {/* PÓDIO TOP 3 (Exibido na Página 1) */}
          {safeCurrentPage === 1 && !searchQuery && rankingList.length > 0 && (
            <div className="border-b border-[#2C1E16]/10 pt-2 pb-6">
              <div className="flex flex-col items-center justify-center gap-6 sm:flex-row sm:items-end sm:gap-4 lg:gap-8">
                {/* 2º LUGAR - PRATA */}
                {top3.second && (
                  <div className="order-2 flex w-full max-w-[220px] flex-col items-center sm:order-1">
                    <div className="relative mb-3 flex flex-col items-center">
                      <div className="flex h-18 w-18 items-center justify-center overflow-hidden rounded-full border-4 border-stone-300 bg-stone-100 text-[#2C1E16] shadow-md ring-4 ring-stone-200/60">
                        {top3.second.avatarUrl ? (
                          <OptimizedImage
                            src={top3.second.avatarUrl}
                            alt={top3.second.fullName}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <span className="font-heading text-xl font-extrabold">{top3.second.fullName.charAt(0)}</span>
                        )}
                      </div>
                      <span className="absolute -bottom-2.5 flex h-7 w-7 items-center justify-center rounded-full bg-stone-500 font-heading text-xs font-bold text-white shadow-sm ring-2 ring-white">
                        2º
                      </span>
                    </div>
                    <h4 className="mt-2 max-w-full truncate text-center text-sm font-bold text-[#132E20]">
                      {top3.second.fullName}
                    </h4>
                    <p className="text-xs font-extrabold text-[#5A4233]">
                      {top3.second.score.toLocaleString('pt-BR')} XP
                    </p>
                    <div className="mt-3 h-28 w-full rounded-t-2xl border-t border-stone-300 bg-gradient-to-t from-stone-200/90 to-stone-100/90 p-3 text-center shadow-2xs">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-stone-600">2º Lugar</span>
                      <p className="mt-1 text-xs font-semibold text-[#2C1E16]">
                        {top3.second.correctAnswers}/{top3.second.totalChallenges || totalChallengesInPeriod} acertos ({top3.second.accuracy}%)
                      </p>
                      <span className="text-[10px] text-[#5A4233]">🔥 {top3.second.streakDays}d seguidos</span>
                    </div>
                  </div>
                )}

                {/* 1º LUGAR - OURO (CAMPEÃO) */}
                {top3.first && (
                  <div className="order-1 flex w-full max-w-[240px] flex-col items-center sm:order-2">
                    <div className="relative mb-3 flex flex-col items-center">
                      <Crown className="mb-1 h-7 w-7 animate-bounce text-amber-500" />
                      <div className="flex h-22 w-22 items-center justify-center overflow-hidden rounded-full border-4 border-amber-400 bg-amber-50 text-amber-900 shadow-lg ring-4 ring-amber-400/30">
                        {top3.first.avatarUrl ? (
                          <OptimizedImage
                            src={top3.first.avatarUrl}
                            alt={top3.first.fullName}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <span className="font-heading text-2xl font-extrabold">{top3.first.fullName.charAt(0)}</span>
                        )}
                      </div>
                      <span className="absolute -bottom-3 flex h-8 w-8 items-center justify-center rounded-full bg-amber-500 font-heading text-sm font-bold text-white shadow-md ring-2 ring-white">
                        1º
                      </span>
                    </div>
                    <h4 className="mt-2 max-w-full truncate font-heading text-base font-bold text-[#132E20]">
                      {top3.first.fullName}
                    </h4>
                    <p className="text-sm font-black text-amber-700">
                      {top3.first.score.toLocaleString('pt-BR')} XP
                    </p>
                    <div className="mt-3 h-36 w-full rounded-t-2xl border-t-2 border-amber-400 bg-gradient-to-t from-amber-200/90 via-amber-100/90 to-amber-50/90 p-4 text-center shadow-sm">
                      <span className="text-[10px] font-bold uppercase tracking-widest text-amber-900">Campeão</span>
                      <p className="mt-1 text-xs font-bold text-amber-950">
                        {top3.first.correctAnswers}/{top3.first.totalChallenges || totalChallengesInPeriod} acertos ({top3.first.accuracy}%)
                      </p>
                      <span className="mt-1 inline-block rounded-md bg-amber-300/45 px-2 py-0.5 text-[11px] font-extrabold text-amber-950">
                        🔥 Sequência de {top3.first.streakDays} dias
                      </span>
                    </div>
                  </div>
                )}

                {/* 3º LUGAR - BRONZE */}
                {top3.third && (
                  <div className="order-3 flex w-full max-w-[220px] flex-col items-center">
                    <div className="relative mb-3 flex flex-col items-center">
                      <div className="flex h-18 w-18 items-center justify-center overflow-hidden rounded-full border-4 border-amber-700/40 bg-amber-900/10 text-amber-900 shadow-md ring-4 ring-amber-700/20">
                        {top3.third.avatarUrl ? (
                          <OptimizedImage
                            src={top3.third.avatarUrl}
                            alt={top3.third.fullName}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <span className="font-heading text-xl font-extrabold">{top3.third.fullName.charAt(0)}</span>
                        )}
                      </div>
                      <span className="absolute -bottom-2.5 flex h-7 w-7 items-center justify-center rounded-full bg-amber-800 font-heading text-xs font-bold text-white shadow-sm ring-2 ring-white">
                        3º
                      </span>
                    </div>
                    <h4 className="mt-2 max-w-full truncate text-center text-sm font-bold text-[#132E20]">
                      {top3.third.fullName}
                    </h4>
                    <p className="text-xs font-extrabold text-amber-800">
                      {top3.third.score.toLocaleString('pt-BR')} XP
                    </p>
                    <div className="mt-3 h-24 w-full rounded-t-2xl border-t border-amber-800/30 bg-gradient-to-t from-amber-100/90 to-amber-50/90 p-3 text-center shadow-2xs">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-amber-900/75">3º Lugar</span>
                      <p className="mt-1 text-xs font-semibold text-amber-950">
                        {top3.third.correctAnswers}/{top3.third.totalChallenges || totalChallengesInPeriod} acertos ({top3.third.accuracy}%)
                      </p>
                      <span className="text-[10px] text-amber-900/80">🔥 {top3.third.streakDays}d seguidos</span>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TABELA DE CLASSIFICAÇÃO DOS PARTICIPANTES */}
          <div className="overflow-x-auto rounded-2xl border border-[#2C1E16]/10 bg-white/70">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-[#2C1E16]/10 bg-[#F2E9DA]/60 text-[10px] font-bold uppercase tracking-wider text-[#5A4233]">
                  <th className="w-16 px-4 py-3">Posição</th>
                  <th className="px-4 py-3">Estudante</th>
                  <th className="px-4 py-3 text-center">Acertos</th>
                  <th className="px-4 py-3 text-center">Precisão</th>
                  <th className="px-4 py-3 text-center">Sequência</th>
                  <th className="px-4 py-3 text-right">Pontuação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2C1E16]/8 text-xs font-semibold">
                {paginatedStudents.map((studentItem) => (
                  <tr
                    key={studentItem.studentId}
                    className="transition hover:bg-white/80"
                  >
                    {/* Posição */}
                    <td className="px-4 py-3.5">
                      <span
                        className={`flex h-7 w-7 items-center justify-center rounded-lg font-heading text-xs font-extrabold ${
                          studentItem.rank === 1
                            ? 'bg-amber-400 text-amber-950 shadow-2xs'
                            : studentItem.rank === 2
                            ? 'bg-stone-300 text-stone-900 shadow-2xs'
                            : studentItem.rank === 3
                            ? 'bg-amber-700 text-amber-50 shadow-2xs'
                            : 'bg-[#F2E9DA] text-[#5A4233]'
                        }`}
                      >
                        {studentItem.rank}º
                      </span>
                    </td>

                    {/* Estudante */}
                    <td className="px-4 py-3.5">
                      <div className="flex items-center gap-2.5">
                        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#132E20]/10 text-[11px] font-bold text-[#132E20]">
                          {studentItem.fullName.charAt(0)}
                        </div>
                        <span className="font-heading text-xs font-bold text-[#132E20]">
                          {studentItem.fullName}
                        </span>
                      </div>
                    </td>

                    {/* Acertos */}
                    <td className="px-4 py-3.5 text-center font-bold text-[#2C1E16]">
                      {studentItem.correctAnswers}/{studentItem.totalAnswered}
                    </td>

                    {/* Precisão */}
                    <td className="px-4 py-3.5 text-center">
                      <span
                        className={`rounded-full border px-2.5 py-1 text-[11px] font-bold ${
                          studentItem.accuracy >= 80
                            ? 'border-emerald-300/70 bg-emerald-50 text-emerald-800'
                            : studentItem.accuracy >= 65
                            ? 'border-amber-300/70 bg-amber-50 text-amber-800'
                            : 'border-[#2C1E16]/12 bg-[#F2E9DA]/60 text-[#5A4233]'
                        }`}
                      >
                        {studentItem.accuracy ?? 0}%
                      </span>
                    </td>

                    {/* Sequência */}
                    <td className="px-4 py-3.5 text-center">
                      <div className="inline-flex items-center gap-1 rounded-md border border-amber-300/70 bg-amber-50 px-2 py-1 text-[11px] font-bold text-amber-800">
                        <Flame className="h-3.5 w-3.5 fill-amber-500 text-amber-500" />
                        {studentItem.streakDays ?? 0}d
                      </div>
                    </td>

                    {/* Pontuação */}
                    <td className="px-4 py-3.5 text-right font-heading text-sm font-extrabold text-[#2E5B37]">
                      {studentItem.score.toLocaleString('pt-BR')} <span className="text-[10px] font-normal text-[#7D6352]">XP</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* RODAPÉ COM PAGINAÇÃO */}
          {totalPages > 1 && (
            <div className="flex flex-col gap-4 border-t border-[#2C1E16]/10 pt-5 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-xs text-[#5A4233]">
                Mostrando{' '}
                <strong className="text-[#132E20]">
                  {(safeCurrentPage - 1) * pageSize + 1}
                </strong>{' '}
                a{' '}
                <strong className="text-[#132E20]">
                  {Math.min(safeCurrentPage * pageSize, filteredRanking.length)}
                </strong>{' '}
                de <strong className="text-[#132E20]">{filteredRanking.length.toLocaleString('pt-BR')}</strong> alunos
              </div>

              {/* Controles de Página */}
              <div className="flex items-center space-x-1.5 self-center sm:self-auto">
                <button
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  disabled={safeCurrentPage === 1}
                  className="cursor-pointer rounded-xl border border-[#2C1E16]/15 bg-white/80 p-2 text-[#5A4233] transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
                  title="Página Anterior"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>

                {/* Números das páginas */}
                <div className="flex items-center space-x-1 text-xs font-bold">
                  {Array.from({ length: Math.min(5, totalPages) }, (_, idx) => {
                    let pageNum = idx + 1;
                    if (totalPages > 5 && safeCurrentPage > 3) {
                      pageNum = safeCurrentPage - 3 + idx;
                      if (pageNum > totalPages) pageNum = totalPages - (4 - idx);
                    }
                    return (
                      <button
                        key={pageNum}
                        type="button"
                        onClick={() => setCurrentPage(pageNum)}
                        className={`flex h-[34px] min-w-[34px] cursor-pointer items-center justify-center rounded-xl transition ${
                          safeCurrentPage === pageNum
                            ? 'bg-[#132E20] font-extrabold text-white shadow-sm'
                            : 'border border-[#2C1E16]/15 bg-white/80 text-[#5A4233] hover:bg-white'
                        }`}
                      >
                        {pageNum}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  disabled={safeCurrentPage === totalPages}
                  className="cursor-pointer rounded-xl border border-[#2C1E16]/15 bg-white/80 p-2 text-[#5A4233] transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
                  title="Próxima Página"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
