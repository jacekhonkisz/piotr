'use client';

import React, { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '../../components/AuthProvider';
import { AdminLoading } from '../../components/LoadingSpinner';

/**
 * Client-side guard for every /admin page (defence in depth: the admin APIs
 * check the role on the server). Nothing under /admin renders until the
 * profile role is known; non-admins are sent away before any admin page
 * mounts, so the pages' own role checks never race with this one.
 */
export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const { user, profile, authLoading } = useAuth();
  const router = useRouter();

  const isAdmin = !authLoading && !!user && profile?.role === 'admin';

  useEffect(() => {
    if (authLoading) return undefined;

    if (!user) {
      router.replace('/auth/login');
      return undefined;
    }

    if (!profile) {
      // Signed in but the profile is still loading (e.g. right after login):
      // give it a moment before treating the user as a non-admin.
      const timeout = setTimeout(() => router.replace('/dashboard'), 8000);
      return () => clearTimeout(timeout);
    }

    if (profile.role !== 'admin') {
      router.replace('/dashboard');
    }
    return undefined;
  }, [authLoading, user, profile, router]);

  if (!isAdmin) {
    return <AdminLoading text="Sprawdzanie uprawnień..." />;
  }

  return <>{children}</>;
}
