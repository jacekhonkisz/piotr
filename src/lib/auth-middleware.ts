import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import logger from './logger';
import { matchesSecret } from './shared-secret';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: 'admin' | 'client';
}

export interface AuthResult {
  success: boolean;
  user?: AuthenticatedUser;
  error?: string;
  statusCode?: number;
}

/**
 * Centralized authentication middleware for API routes
 * @param request - NextRequest object
 * @returns AuthResult with user information or error details
 */
export async function authenticateRequest(request: NextRequest): Promise<AuthResult> {
  try {
    // Extract the authorization header
    const authHeader = request.headers.get('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return {
        success: false,
        error: 'Missing or invalid authorization header',
        statusCode: 401
      };
    }

    const token = authHeader.substring(7); // Remove 'Bearer ' prefix

    // Internal cron/server-to-server calls use the Supabase service role key.
    // Treat it as an admin only inside trusted backend routes that already hold
    // this secret; regular browser clients never receive this token.
    if (matchesSecret(token, 'SUPABASE_SERVICE_ROLE_KEY')) {
      const { data: adminProfile, error: adminError } = await supabase
        .from('profiles')
        .select('id, email')
        .eq('role', 'admin')
        .limit(1)
        .single();

      if (adminError || !adminProfile) {
        logger.error('Auth middleware - service role accepted but no admin profile found', {
          error: adminError?.message
        });
        return {
          success: false,
          error: 'Admin profile not found for service role request',
          statusCode: 401
        };
      }

      return {
        success: true,
        user: {
          id: adminProfile.id,
          email: adminProfile.email || 'service-role@internal',
          role: 'admin'
        }
      };
    }

    // Create a client with the JWT token
    const jwtClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        global: {
          headers: {
            Authorization: `Bearer ${token}`
          }
        }
      }
    );

    // Get user from the JWT token
    const { data: { user }, error: authError } = await jwtClient.auth.getUser();
    
    if (authError || !user) {
      logger.error('Auth middleware - token validation failed:', { 
        error: authError?.message,
        tokenLength: token?.length
      });
      return {
        success: false,
        error: `Unauthorized - Invalid token: ${authError?.message || 'No user found'}`,
        statusCode: 401
      };
    }

    // Get user profile to check role
    let { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single();

    // If profile doesn't exist, create it with default 'client' role
    if (profileError || !profile) {
      logger.warn('Profile not found for authenticated user, creating default profile', {
        userId: user.id,
        email: user.email,
        error: profileError?.message
      });
      
      // Try to create profile with default 'client' role
      const { data: newProfile, error: createError } = await supabase
        .from('profiles')
        .insert({
          id: user.id,
          email: user.email || '',
          role: 'client',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        })
        .select('role')
        .single();

      if (createError) {
        // If profile was created between check and insert (race condition), try fetching again
        if (createError.code === '23505') { // Unique violation
          logger.info('Profile created concurrently, fetching again', { userId: user.id });
          const { data: retryProfile, error: retryError } = await supabase
            .from('profiles')
            .select('role')
            .eq('id', user.id)
            .single();
          
          if (retryError || !retryProfile) {
            logger.error('Failed to fetch profile after concurrent creation', {
              userId: user.id,
              error: retryError?.message
            });
            return {
              success: false,
              error: 'User profile not found and could not be created',
              statusCode: 404
            };
          }
          profile = retryProfile;
        } else {
          logger.error('Failed to create profile for authenticated user', {
            userId: user.id,
            error: createError?.message,
            code: createError.code
          });
          return {
            success: false,
            error: 'User profile not found and could not be created',
            statusCode: 404
          };
        }
      } else if (newProfile) {
        profile = newProfile;
        logger.info('Created default profile for user', { userId: user.id, email: user.email });
      } else {
        logger.error('Profile creation returned no data', { userId: user.id });
        return {
          success: false,
          error: 'User profile not found and could not be created',
          statusCode: 404
        };
      }
    }

    if (profile.role !== 'admin' && profile.role !== 'client') {
      return {
        success: false,
        error: 'Access denied - Invalid user role',
        statusCode: 403
      };
    }

    return {
      success: true,
      user: {
        id: user.id,
        email: user.email!,
        role: profile.role
      }
    };

  } catch (error) {
    logger.error('Authentication error:', error);
    return {
      success: false,
      error: 'Internal authentication error',
      statusCode: 500
    };
  }
}

/**
 * Middleware to check if user has admin role
 * @param user - Authenticated user object
 * @returns boolean indicating if user is admin
 */
export function requireAdmin(user: AuthenticatedUser): boolean {
  return user.role === 'admin';
}

/**
 * Middleware to check if user can access a specific client
 * @param user - Authenticated user object
 * @param clientEmail - Email of the client being accessed
 * @returns boolean indicating if user can access the client
 */
export function canAccessClient(user: AuthenticatedUser, clientEmail: string): boolean {
  if (user.role === 'admin') {
    return true; // Admins can access any client
  }
  
  if (user.role === 'client') {
    return user.email === clientEmail; // Clients can only access their own data
  }
  
  return false;
}

/**
 * Verify that an already-authenticated user may access the given client.
 * Admins may access any client; client users only the client whose email
 * matches their own. Returns null when access is allowed, otherwise a
 * NextResponse (400/404/403/500) that the route should return as-is.
 */
export async function verifyClientAccess(
  user: AuthenticatedUser,
  clientId: unknown
): Promise<NextResponse | null> {
  if (typeof clientId !== 'string' || clientId.length === 0) {
    return createErrorResponse('Client ID required', 400);
  }

  if (user.role === 'admin') {
    return null;
  }

  const { data: client, error } = await supabase
    .from('clients')
    .select('id, email')
    .eq('id', clientId)
    .maybeSingle();

  if (error) {
    // 22P02 = invalid input syntax (e.g. malformed UUID) -> treat as not found
    if (error.code === '22P02') {
      return createErrorResponse('Client not found', 404);
    }
    logger.error('Client access check failed', { clientId, error: error.message });
    return createErrorResponse('Failed to verify client access', 500);
  }

  if (!client) {
    return createErrorResponse('Client not found', 404);
  }

  if (!canAccessClient(user, client.email)) {
    logger.warn('Access denied - user cannot access this client', {
      userId: user.id,
      userRole: user.role,
      clientId
    });
    return createErrorResponse('Access denied - you cannot access this client', 403);
  }

  return null;
}

export type ClientAccessResult =
  | { ok: true; user: AuthenticatedUser }
  | { ok: false; response: NextResponse };

/**
 * Authenticate the request and verify the caller may access `clientId`.
 */
export async function authorizeClientAccess(
  request: NextRequest,
  clientId: unknown
): Promise<ClientAccessResult> {
  const authResult = await authenticateRequest(request);
  if (!authResult.success || !authResult.user) {
    return {
      ok: false,
      response: createErrorResponse(authResult.error || 'Authentication failed', authResult.statusCode || 401)
    };
  }

  const denied = await verifyClientAccess(authResult.user, clientId);
  if (denied) {
    return { ok: false, response: denied };
  }

  return { ok: true, user: authResult.user };
}

/**
 * Helper function to create error response
 * @param error - Error message
 * @param statusCode - HTTP status code
 * @returns NextResponse with error
 */
export function createErrorResponse(error: string, statusCode: number = 400): NextResponse {
  return NextResponse.json({ error }, { status: statusCode });
}

/**
 * Helper function to create success response
 * @param data - Response data
 * @param statusCode - HTTP status code
 * @returns NextResponse with data
 */
export function createSuccessResponse(data: any, statusCode: number = 200): NextResponse {
  return NextResponse.json(data, { status: statusCode });
} 