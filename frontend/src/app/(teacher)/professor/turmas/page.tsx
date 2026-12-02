'use client';

import React, { useEffect, useState } from 'react';
import { TeacherSidebar } from '@/modules/teacher/components/TeacherSidebar';
import { TeacherSponsoredClassesPage } from '@/modules/teacher/components/TeacherSponsoredClassesPage';
import {
  TeacherProfileService,
  type TeacherProfile,
  type UserInfo,
} from '@/modules/teacher/services/TeacherProfileService';

export default function SponsoredClassesRoute() {
  const [teacher, setTeacher] = useState<TeacherProfile | null>(null);
  const [userInfo, setUserInfo] = useState<UserInfo | null>(null);
  const [hasProfile, setHasProfile] = useState(true);

  useEffect(() => {
    let active = true;
    TeacherProfileService.getMyProfile()
      .then((res) => {
        if (!active) return;
        setTeacher(res.teacher || null);
        setUserInfo(res.user || null);
        setHasProfile(res.hasProfile);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="bg-forest-beige-mesh flex min-h-screen flex-col overflow-x-clip lg:flex-row">
      <TeacherSidebar
        teacher={teacher}
        user={userInfo}
        hasProfile={hasProfile}
        activeSection="turmas"
      />
      <div className="min-w-0 flex-1">
        <TeacherSponsoredClassesPage />
      </div>
    </div>
  );
}
