import { createClient } from '@supabase/supabase-js';
import type { Database } from './database.types';
import logger from './logger';

// Get environment variables with robust fallbacks for browser compatibility
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || 
                   (typeof window !== 'undefined' && (window as any).ENV?.NEXT_PUBLIC_SUPABASE_URL);

const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 
                       (typeof window !== 'undefined' && (window as any).ENV?.NEXT_PUBLIC_SUPABASE_ANON_KEY);

// Service role key should only be available on server side
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl) {
  throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL environment variable');
}

if (!supabaseAnonKey) {
  throw new Error('Missing NEXT_PUBLIC_SUPABASE_ANON_KEY environment variable');
}

/**
 * Supabase falls back to the project Site URL when a requested redirect is not
 * allow-listed, so recovery links and auth errors (#error_code=otp_expired…) can
 * land on any page. Left alone, this client would consume the recovery token and
 * sign the user in without ever asking for a new password, so the URL must be
 * handed to the reset page before the client initialises.
 */
function redirectStrayRecoveryLink(): boolean {
  if (typeof window === 'undefined') return false;

  const { pathname, search, hash } = window.location;
  if (pathname.startsWith('/auth/reset-password')) return false;

  const hashParams = new URLSearchParams(hash.replace(/^#/, ''));
  const queryParams = new URLSearchParams(search);
  const isRecovery = hashParams.get('type') === 'recovery' || queryParams.get('type') === 'recovery';
  const isAuthError = hashParams.has('error_code') || queryParams.has('error_code');
  if (!isRecovery && !isAuthError) return false;

  window.location.replace(`/auth/reset-password${search}${hash}`);
  return true;
}

const isRedirectingRecoveryLink = redirectStrayRecoveryLink();

// Client for browser usage (with RLS)
export const supabase = createClient<Database>(supabaseUrl, supabaseAnonKey, {
  auth: {
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: !isRedirectingRecoveryLink,
    // Reduce token refresh frequency in development to minimize auth events
    ...(process.env.NODE_ENV === 'development' && {
      // Increase refresh threshold to reduce frequency of token refreshes
      refreshThreshold: 300, // 5 minutes instead of default 1 minute
    }),
  },
});

// Admin client for server-side operations (bypasses RLS)
// Only create if service key is available (server-side)
export const supabaseAdmin = supabaseServiceKey 
  ? createClient<Database>(
      supabaseUrl,
      supabaseServiceKey,
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      }
    )
  : null;

// Helper function to get the current user
export const getCurrentUser = async () => {
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error) {
    logger.error('Error getting current user:', error);
    return null;
  }
  return user;
};

// Helper function to check if user is admin
export const isAdmin = async (userId?: string) => {
  if (!userId) {
    const user = await getCurrentUser();
    if (!user) return false;
    userId = user.id;
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', userId)
    .single();

  return profile?.role === 'admin';
};

// Helper function to sign out
export const signOut = async () => {
  const { error } = await supabase.auth.signOut();
  if (error) {
    logger.error('Error signing out:', error);
    throw error;
  }
};

// Helper function to get user profile
export const getUserProfile = async (userId: string) => {
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .single();

  if (error) {
    logger.error('Error getting user profile:', error);
    return null;
  }

  return profile;
}; 