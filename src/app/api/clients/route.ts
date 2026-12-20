import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { waitUntil } from '@vercel/functions';
import { generatePassword } from '../../../lib/user-credentials';
import { MetaAPIService } from '../../../lib/meta-api-optimized';
import logger from '../../../lib/logger';
import { buildScheduleUpdate } from '../../../lib/report-schedule';

// Give the new-client data initialization room to run before the serverless
// function is recycled (current period warm + historical backfill kickoff).
export const maxDuration = 300;

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export async function GET(request: NextRequest) {
  try {
    // Extract the authorization header
    const authHeader = request.headers.get('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return NextResponse.json({ error: 'Missing or invalid authorization header' }, { status: 401 });
    }

    const token = authHeader.substring(7); // Remove 'Bearer ' prefix

    // Verify the JWT token and get user
    const { data: { user }, error: userAuthError } = await supabase.auth.getUser(token);
    if (userAuthError || !user) {
      console.error('Token verification failed:', userAuthError);
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Check if user is admin
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single();

    if (profileError || profile?.role !== 'admin') {
      return NextResponse.json({ error: 'Access denied' }, { status: 403 });
    }

    // Get query parameters
    const { searchParams } = new URL(request.url);
    const search = searchParams.get('search') || '';
    const statusFilter = searchParams.get('status') || '';
    const frequencyFilter = searchParams.get('frequency') || '';
    const sortBy = searchParams.get('sortBy') || 'name';
    const sortOrder = searchParams.get('sortOrder') || 'asc';
    const page = parseInt(searchParams.get('page') || '1');
    const limit = parseInt(searchParams.get('limit') || '50');
    const offset = (page - 1) * limit;

    // Build query
    let query = supabase
      .from('clients')
      .select('*', { count: 'exact' })
      .eq('admin_id', user.id);

    // Apply search filter
    // Strip PostgREST filter metacharacters and quote the value so user input
    // cannot inject additional filter conditions into .or()
    const safeSearch = search.replace(/[,()*"\\]/g, '').trim();
    if (safeSearch) {
      const pattern = `"%${safeSearch}%"`;
      query = query.or(`name.ilike.${pattern},email.ilike.${pattern},company.ilike.${pattern}`);
    }

    // Apply status filter
    if (statusFilter) {
      if (statusFilter === 'valid') {
        query = query.eq('api_status', 'valid');
      } else if (statusFilter === 'invalid') {
        query = query.in('api_status', ['invalid', 'expired']);
      } else if (statusFilter === 'pending') {
        query = query.eq('api_status', 'pending');
      } else if (statusFilter === 'expiring_soon') {
        query = query.eq('token_health_status', 'expiring_soon');
      }
    }

    // Apply frequency filter
    if (frequencyFilter) {
      query = query.eq('reporting_frequency', frequencyFilter);
    }

    // Apply sorting
    const validSortFields = ['name', 'email', 'api_status', 'last_report_date', 'created_at'];
    const validSortOrders = ['asc', 'desc'];
    
    const finalSortBy = validSortFields.includes(sortBy) ? sortBy : 'name';
    const finalSortOrder = validSortOrders.includes(sortOrder) ? sortOrder : 'asc';
    
    query = query.order(finalSortBy, { ascending: finalSortOrder === 'asc' });

    // Apply pagination
    query = query.range(offset, offset + limit - 1);

    const { data: clients, error, count } = await query;

    if (error) {
      console.error('Error fetching clients:', error);
      return NextResponse.json({ error: 'Failed to fetch clients' }, { status: 500 });
    }

    return NextResponse.json({
      clients: clients || [],
      pagination: {
        page,
        limit,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / limit)
      }
    });

  } catch (error) {
    console.error('Error in clients GET API:', error);
    return NextResponse.json({ 
      error: 'Internal server error',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    // Extract the authorization header
    const authHeader = request.headers.get('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return NextResponse.json({ error: 'Missing or invalid authorization header' }, { status: 401 });
    }

    const token = authHeader.substring(7); // Remove 'Bearer ' prefix

    // Verify the JWT token and get user
    const { data: { user }, error: userAuthError } = await supabase.auth.getUser(token);
    if (userAuthError || !user) {
      console.error('Token verification failed:', userAuthError);
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    logger.info('User authenticated:', user.email, 'ID:', user.id);

    // Check if user is admin
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single();

    if (profileError) {
      console.error('Error fetching profile:', profileError);
      return NextResponse.json({ error: 'Failed to verify user permissions' }, { status: 500 });
    }

    if (profile?.role !== 'admin') {
      logger.info('Access denied for user:', user.email, 'Role:', profile?.role);
      return NextResponse.json({ error: 'Access denied' }, { status: 403 });
    }

    logger.info('Admin access confirmed for user:', user.email);

    // Parse request body
    const requestData = await request.json();

    // Determine which platforms are enabled
    const hasMetaData = requestData.ad_account_id && (requestData.meta_access_token || requestData.system_user_token);
    const hasGoogleAdsData = requestData.google_ads_enabled && requestData.google_ads_customer_id && requestData.google_ads_refresh_token;

    if (!hasMetaData && !hasGoogleAdsData) {
      return NextResponse.json({ 
        error: 'At least one platform (Meta Ads or Google Ads) must be configured' 
      }, { status: 400 });
    }

    const { data: existingClients, error: existingClientsError } = await supabase
      .from('clients')
      .select('id, name, ad_account_id, google_ads_customer_id')
      .eq('admin_id', user.id);

    if (existingClientsError) {
      console.error('Error loading existing clients for duplicate check:', existingClientsError);
      return NextResponse.json({ error: 'Nie udało się sprawdzić istniejących klientów. Spróbuj ponownie.' }, { status: 500 });
    }

    const normalizeName = (value: unknown) => String(value || '').trim().toLowerCase();
    const normalizeMetaId = (value: unknown) => String(value || '').trim().replace(/^act_/, '');
    const normalizeGoogleId = (value: unknown) => String(value || '').replace(/\D/g, '');

    const duplicateName = (existingClients || []).find(
      c => normalizeName(c.name) === normalizeName(requestData.name)
    );
    if (duplicateName) {
      return NextResponse.json({
        error: `Klient o nazwie "${duplicateName.name}" już istnieje. Edytuj istniejącego klienta zamiast dodawać go ponownie.`,
        code: 'DUPLICATE_CLIENT_NAME'
      }, { status: 409 });
    }

    if (hasMetaData) {
      const metaId = normalizeMetaId(requestData.ad_account_id);
      const duplicateMeta = (existingClients || []).find(c => normalizeMetaId(c.ad_account_id) === metaId);
      if (duplicateMeta) {
        return NextResponse.json({
          error: `Konto reklamowe Meta ${requestData.ad_account_id} jest już przypisane do klienta "${duplicateMeta.name}".`,
          code: 'DUPLICATE_META_ACCOUNT'
        }, { status: 409 });
      }
    }

    if (hasGoogleAdsData) {
      const googleId = normalizeGoogleId(requestData.google_ads_customer_id);
      const duplicateGoogle = (existingClients || []).find(c => normalizeGoogleId(c.google_ads_customer_id) === googleId);
      if (duplicateGoogle) {
        return NextResponse.json({
          error: `Konto Google Ads ${requestData.google_ads_customer_id} jest już przypisane do klienta "${duplicateGoogle.name}".`,
          code: 'DUPLICATE_GOOGLE_ACCOUNT'
        }, { status: 409 });
      }
    }

    let finalMetaToken = null;
    let tokenValidation: any = null;
    let accountValidation: any = null;

    // Validate Meta credentials if provided
    if (hasMetaData) {
      logger.info('🔐 Validating Meta credentials...');
      
      // Use system_user_token if provided, otherwise use meta_access_token
      const tokenToUse = requestData.system_user_token || requestData.meta_access_token;
      const metaService = new MetaAPIService(tokenToUse);
      
      // Only validate and convert if it's not a system user token
      if (requestData.meta_access_token && !requestData.system_user_token) {
        tokenValidation = await metaService.validateAndConvertToken();
        
        if (!tokenValidation.valid) {
          return NextResponse.json({ 
            error: `Meta API token validation failed: ${tokenValidation.error}` 
          }, { status: 400 });
        }
        
        finalMetaToken = tokenValidation.convertedToken || requestData.meta_access_token;
        
        if (tokenValidation.convertedToken) {
          logger.info('✅ Token successfully converted to long-lived token');
        } else {
          logger.info('ℹ️ Token appears to already be long-lived or conversion not needed');
        }
      } else {
        // System user token - no conversion needed
        finalMetaToken = requestData.system_user_token;
        tokenValidation = { valid: true, isLongLived: true };
        logger.info('✅ Using system user token (permanent access)');
      }

      // Validate the specific ad account ID with the final token
      logger.info('🏢 Validating ad account access...');
      accountValidation = await metaService.validateAdAccount(requestData.ad_account_id);
      
      if (!accountValidation.valid) {
        return NextResponse.json({ 
          error: `Ad account validation failed: ${accountValidation.error}` 
        }, { status: 400 });
      }

      logger.info('✅ Ad account validation successful');
    }

    // Check if user already exists in auth
    try {
      const { data: existingUsers, error: listError } = await supabase.auth.admin.listUsers();
      if (!listError && existingUsers?.users) {
        const existingUser = existingUsers.users.find(u => u.email === requestData.email);
        if (existingUser) {
          return NextResponse.json({ 
            error: `A user with email ${requestData.email} already exists. Please use a different email or delete the existing user first.` 
          }, { status: 400 });
        }
      }
    } catch (error) {
      console.error('Error checking existing users:', error);
      // Continue with creation attempt
    }

    // Generate client credentials
    const generatedPassword = generatePassword();
    const generatedUsername = requestData.email; // Use email as username

    // Create client user account using service role
    const { data: authData, error: createUserError } = await supabase.auth.admin.createUser({
      email: requestData.email,
      password: generatedPassword,
      email_confirm: true,
      user_metadata: {
        full_name: requestData.name,
        company: requestData.company,
        role: 'client'
      }
    });

    if (createUserError || !authData.user) {
      console.error('Error creating user:', createUserError);
      
      // Provide more specific error message
      if (createUserError?.message?.includes('already been registered')) {
        return NextResponse.json({ 
          error: `A user with email ${requestData.email} already exists. Please use a different email or delete the existing user first.` 
        }, { status: 400 });
      }
      
      return NextResponse.json({ 
        error: `Failed to create user account: ${createUserError?.message || 'Unknown error'}` 
      }, { status: 400 });
    }

    // Check if profile already exists (Supabase might auto-create it)
    const { data: existingProfile } = await supabase
      .from('profiles')
      .select('id')
      .eq('id', authData.user.id)
      .single();

    if (!existingProfile) {
      // Create profile for the new client user only if it doesn't exist
      const { error: newProfileError } = await supabase
        .from('profiles')
        .insert({
          id: authData.user.id,
          email: requestData.email,
          full_name: requestData.name,
          role: 'client'
        });

      if (newProfileError) {
        console.error('Error creating profile:', newProfileError);
        // Try to clean up the created user
        await supabase.auth.admin.deleteUser(authData.user.id);
        return NextResponse.json({ error: 'Failed to create user profile' }, { status: 400 });
      }
      logger.info('Profile created successfully');
    } else {
      // Update existing profile with our data (likely auto-created by Supabase)
      const { error: updateProfileError } = await supabase
        .from('profiles')
        .update({
          email: requestData.email,
          full_name: requestData.name,
          role: 'client'
        })
        .eq('id', authData.user.id);

      if (updateProfileError) {
        console.error('Error updating profile:', updateProfileError);
        // Try to clean up the created user
        await supabase.auth.admin.deleteUser(authData.user.id);
        return NextResponse.json({ error: 'Failed to update user profile' }, { status: 400 });
      }
      logger.info('Profile updated successfully');
    }

    // Get system default send_day from settings
    const { data: sendDaySettings } = await supabase
      .from('system_settings')
      .select('value')
      .eq('key', 'default_reporting_day')
      .single();
    
    const defaultSendDay = sendDaySettings?.value ? parseInt(sendDaySettings.value) : 5;
    const reportingFreq = requestData.reporting_frequency || 'monthly';
    
    // Set appropriate send_day based on frequency
    let sendDay = defaultSendDay;
    if (requestData.send_day) {
      sendDay = parseInt(requestData.send_day);
    } else if (reportingFreq === 'weekly') {
      sendDay = 1; // Default to Monday for weekly reports
    }

    // Add client to clients table with the long-lived token and enhanced token info
    const clientInsertData: any = {
      name: requestData.name,
      email: requestData.email,
      admin_id: user.id,
      api_status: 'valid',
      company: requestData.company || null,
      // The DB currently has a NOT NULL constraint on ad_account_id.
      // Google-only clients are valid, so store an empty string when Meta is not configured.
      ad_account_id: requestData.ad_account_id || '',
      ...buildScheduleUpdate({
        weekly_report_enabled: requestData.weekly_report_enabled ?? reportingFreq === 'weekly',
        weekly_send_day: requestData.weekly_send_day ?? (reportingFreq === 'weekly' ? sendDay : 3),
        monthly_report_enabled: requestData.monthly_report_enabled ?? reportingFreq === 'monthly',
        monthly_send_day: requestData.monthly_send_day ?? (reportingFreq === 'monthly' ? sendDay : defaultSendDay)
      }),
      notes: requestData.notes || null,
      generated_password: generatedPassword,
      generated_username: generatedUsername,
      credentials_generated_at: new Date().toISOString(),
      // Contact emails - initialize with main email
      contact_emails: [requestData.email],
      last_token_validation: new Date().toISOString()
    };

    // Add Meta fields if Meta is configured
    if (hasMetaData) {
      clientInsertData.ad_account_id = requestData.ad_account_id;
      clientInsertData.meta_access_token = finalMetaToken;
      clientInsertData.system_user_token = requestData.system_user_token || null;
      clientInsertData.token_expires_at = tokenValidation?.expiresAt?.toISOString() || null;
      clientInsertData.token_refresh_count = tokenValidation?.convertedToken ? 1 : 0;
      clientInsertData.token_health_status = tokenValidation?.isLongLived ? 'valid' : 
        (tokenValidation?.expiresAt && tokenValidation?.expiresAt > new Date()) ? 'valid' : 'expired';
    }

    // Add Google Ads fields if Google Ads is configured
    if (hasGoogleAdsData) {
      clientInsertData.google_ads_customer_id = requestData.google_ads_customer_id;
      clientInsertData.google_ads_enabled = true;
      
      // Handle different token types
      if (requestData.google_ads_system_user_token) {
        clientInsertData.google_ads_system_user_token = requestData.google_ads_system_user_token;
        clientInsertData.google_ads_token_type = 'system_user';
      } else if (requestData.google_ads_refresh_token) {
        clientInsertData.google_ads_refresh_token = requestData.google_ads_refresh_token;
        clientInsertData.google_ads_token_type = 'refresh_token';
      }
    } else {
      clientInsertData.google_ads_enabled = false;
      clientInsertData.google_ads_token_type = 'refresh_token';
    }

    const { data: newClient, error: clientError } = await supabase
      .from('clients')
      .insert(clientInsertData)
      .select()
      .single();

    if (clientError) {
      console.error('Error creating client record:', clientError);
      // Clean up created user and profile
      await supabase.auth.admin.deleteUser(authData.user.id);
      return NextResponse.json({
        error: clientError.message || 'Failed to create client record',
        details: clientError.details || null,
        code: clientError.code || null
      }, { status: 400 });
    }

    logger.info('Success', newClient.id);
    console.log(`📊 Ad Account: ${accountValidation?.account?.name || requestData.ad_account_id}`);
    console.log(`🔑 Token Status: ${tokenValidation?.convertedToken ? 'Converted to long-lived' : 'Already long-lived'}`);

    // ✨ Auto-initialize the new client's portal so it's immediately usable:
    //   1) warm the current period cache (dashboard default view)
    //   2) collect historical monthly + weekly summaries (for comparisons)
    // Progress is monitorable via GET /api/clients/[id]/data-status.
    logger.info(`🔄 Initializing portal data for new client ${newClient.id}...`);
    try {
      const { initializeClientData } = await import('@/lib/client-data-initializer');

      // Must not block the response: the admin UI waits on this request and the
      // full backfill can outlast the platform timeout. waitUntil keeps the
      // function alive after responding (up to maxDuration); the weekly
      // collect-*-summaries crons back up anything that is cut short.
      waitUntil(
        initializeClientData(newClient.id).catch(error => {
          logger.error(`Failed to initialize portal data for ${newClient.id}:`, error);
        })
      );

      logger.info(`✅ Portal data initialization started for ${newClient.name}`);
      console.log(`📊 Portal data initialization started (current period + 12 months + 53 weeks)`);
    } catch (error) {
      logger.warn(`⚠️ Failed to trigger portal data initialization for ${newClient.name}:`, error);
      // Don't fail client creation if background initialization fails
      console.log(`⚠️ Note: Portal data initialization failed to start, will be collected by scheduled jobs`);
    }

    return NextResponse.json({
      success: true,
      client: newClient,
      credentials: {
        username: generatedUsername,
        password: generatedPassword
      },
      tokenInfo: {
        converted: !!tokenValidation?.convertedToken,
        isLongLived: tokenValidation?.isLongLived
      },
      message: 'Client created successfully. Historical data is being initialized in the background.'
    });

  } catch (error) {
    console.error('Error in client creation API:', error);
    return NextResponse.json({ 
      error: 'Internal server error',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
} 