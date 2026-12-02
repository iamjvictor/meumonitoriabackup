'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { BookOpen } from 'lucide-react';
import { TeacherSidebar } from '@/modules/teacher/components/TeacherSidebar';
import type { ReportedQuestionNotification } from '@/modules/teacher/components/TeacherHeader';
import {
  TeacherDashboardOverview,
  TeacherDashboardOverviewSkeleton,
} from '@/modules/teacher/components/TeacherDashboardOverview';
import { TeacherOnboardingWizardModal } from '@/modules/teacher/components/TeacherOnboardingWizardModal';
import {
  TeacherProfileService,
  type TeacherProfile,
  type UserInfo,
} from '@/modules/teacher/services/TeacherProfileService';

type DashboardTab = 'overview' | 'students' | 'intelligence' | 'ranking';

const VALID_TABS: DashboardTab[] = ['overview', 'students', 'intelligence', 'ranking'];

export default function TeacherDashboardPage() {
  const router = useRouter();
  const [teacher, setTeacher] = useState<TeacherProfile | null>(null);
  const [userInfo, setUserInfo] = useState<UserInfo | null>(null);
  const [hasProfile, setHasProfile] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [isOnboardingModalOpen, setIsOnboardingModalOpen] = useState<boolean>(false);
  const [reportedQuestions, setReportedQuestions] = useState<ReportedQuestionNotification[]>([]);
  const [activeTab, setActiveTab] = useState<DashboardTab>(() => {
    if (typeof window === 'undefined') return 'overview';
    const tabParam = new URLSearchParams(window.location.search).get('tab');
    return tabParam && VALID_TABS.includes(tabParam as DashboardTab)
      ? (tabParam as DashboardTab)
      : 'overview';
  });
  const [activeStudentCount, setActiveStudentCount] = useState<number>(0);
  const [hasPaymentPending, setHasPaymentPending] = useState<boolean>(false);

  useEffect(() => {
    async function loadTeacherProfile() {
      setLoading(true);
      try {
        const res = await TeacherProfileService.getMyProfile();
        setHasProfile(res.hasProfile);
        setTeacher(res.teacher || null);
        setUserInfo(res.user || null);

        if (!res.hasProfile) {
          setIsOnboardingModalOpen(true);
        }
      } catch (err) {
        console.warn('Erro ao carregar dados do professor:', err);
        router.replace('/?login=true&perfil=professor&session=expired');
      } finally {
        setLoading(false);
      }
    }

    void loadTeacherProfile();
  }, [router]);

  const handleOnboardingSuccess = (updatedTeacher: TeacherProfile) => {
    setTeacher(updatedTeacher);
    setHasProfile(true);
  };

  return (
    <div className="bg-forest-beige-mesh flex min-h-screen flex-col overflow-x-clip font-sans text-[#2C1E16] selection:bg-[#2E5B37] selection:text-white lg:flex-row">
      <TeacherSidebar
        teacher={teacher}
        user={userInfo}
        hasProfile={hasProfile}
        activeSection={activeTab}
        onSelectTab={setActiveTab}
        onOpenOnboarding={() => setIsOnboardingModalOpen(true)}
        reportedQuestions={reportedQuestions}
        activeStudentCount={activeStudentCount}
        hasPaymentPending={hasPaymentPending}
      />

      <div className="flex min-h-screen min-w-0 flex-1 flex-col">
        <main className="mx-auto w-full max-w-6xl flex-1 space-y-6 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
          {loading ? (
            <TeacherDashboardOverviewSkeleton />
          ) : (
            <TeacherDashboardOverview
              teacher={teacher}
              hasProfile={hasProfile}
              onOpenOnboarding={() => setIsOnboardingModalOpen(true)}
              onReportedQuestionsChange={setReportedQuestions}
              reportedQuestions={reportedQuestions}
              activeTab={activeTab}
              onActiveTabChange={setActiveTab}
              onActiveStudentCountChange={setActiveStudentCount}
              onPaymentPendingChange={setHasPaymentPending}
              hideInlineTabs
            />
          )}
        </main>

        <footer className="mt-auto border-t border-white/15 bg-[#0B1D14]/35 py-5 text-xs text-[#F5F1E8]/80 backdrop-blur-sm">
          <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-2 px-4 sm:flex-row sm:px-6 lg:px-8">
            <div className="flex items-center gap-2">
              <BookOpen className="h-4 w-4 text-[#76D69B]" />
              <span className="font-semibold text-white">MeuMonitor AI</span>
              <span className="text-[#F5F1E8]/70">— Plataforma Operacional do Professor</span>
            </div>
            <p className="text-[#F5F1E8]/65">
              © {new Date().getFullYear()} MeuMonitor AI. Todos os direitos reservados.
            </p>
          </div>
        </footer>
      </div>

      <TeacherOnboardingWizardModal
        isOpen={isOnboardingModalOpen}
        onClose={() => setIsOnboardingModalOpen(false)}
        onSuccess={handleOnboardingSuccess}
        user={userInfo}
      />
    </div>
  );
}
