'use client';

import React, { useEffect, useState } from 'react';
import { TeacherSidebar } from '../TeacherSidebar';
import { TeacherProfileService, type TeacherProfile, type UserInfo } from '../../services/TeacherProfileService';
import { CourseStudio } from './CourseStudio';
import { TeacherCoursesPage } from './TeacherCoursesPage';

/** Moldura das rotas de Cursos: sidebar do professor + lista ou estúdio do curso. */
export function TeacherCoursesRoute({ courseId }: { courseId?: string }) {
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
    <div className="bg-forest-beige-mesh flex min-h-screen flex-col overflow-x-clip text-[#2C1E16] lg:flex-row">
      <TeacherSidebar teacher={teacher} user={userInfo} hasProfile={hasProfile} activeSection="cursos" />
      <div className="min-w-0 flex-1">{courseId ? <CourseStudio courseId={courseId} /> : <TeacherCoursesPage />}</div>
    </div>
  );
}
