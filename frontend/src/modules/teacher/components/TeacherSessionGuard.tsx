'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { LoaderCircle } from 'lucide-react';
import { TeacherProfileService } from '../services/TeacherProfileService';

type TeacherSessionGuardProps = {
  children: ReactNode;
};

export function TeacherSessionGuard({ children }: TeacherSessionGuardProps) {
  const router = useRouter();
  const [isCheckingSession, setIsCheckingSession] = useState(true);

  useEffect(() => {
    let isCurrent = true;
    let shouldRenderChildren = true;

    TeacherProfileService.getMyProfile()
      .then((data) => {
        if (!isCurrent) return;
        // Se nao tem perfil e nem id de usuario autenticado, a sessao e invalida
        if (!data.hasProfile && !data.user?.id) {
          shouldRenderChildren = false;
          router.replace('/?login=true&perfil=professor&session=expired');
          return;
        }
      })
      .catch((error) => {
        if (!isCurrent) return;
        shouldRenderChildren = false;
        console.warn('Sessão expirada ou falha de conexão na área do professor:', error);
        router.replace('/?login=true&perfil=professor&session=expired');
      })
      .finally(() => {
        if (isCurrent && shouldRenderChildren) setIsCheckingSession(false);
      });

    return () => {
      isCurrent = false;
    };
  }, [router]);

  if (isCheckingSession) {
    return (
      <main className="bg-forest-beige-mesh flex min-h-screen items-center justify-center px-4 text-[#2C1E16]">
        <div className="glass-surface-warm flex items-center gap-3 rounded-2xl px-6 py-4 text-sm font-semibold text-[#2C1E16] shadow-[0_14px_34px_-18px_rgba(8,22,14,0.4)]">
          <LoaderCircle className="h-5 w-5 animate-spin text-[#2E5B37]" aria-hidden="true" />
          Verificando sua sessão...
        </div>
      </main>
    );
  }

  return <>{children}</>;
}
