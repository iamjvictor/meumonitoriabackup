'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import { TeacherCoursesRoute } from '@/modules/teacher/components/courses/TeacherCoursesRoute';

export default function CourseStudioRoute() {
  const params = useParams<{ courseId: string }>();
  const courseId = Array.isArray(params?.courseId) ? params.courseId[0] : params?.courseId;
  return <TeacherCoursesRoute courseId={courseId} />;
}
