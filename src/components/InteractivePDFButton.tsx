'use client';

import React, { useEffect, useState } from 'react';
import { FileText, Loader2 } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { downloadBlob, filenameFromContentDisposition, isWebKitSafari } from '../lib/download-blob';

interface InteractivePDFButtonProps {
  clientId: string;
  dateStart: string;
  dateEnd: string;
  className?: string;
  campaigns?: any[];
  totals?: any;
  client?: any;
  metaTables?: {
    placementPerformance: any[];
    demographicPerformance: any[];
    adRelevanceResults: any[];
    geographicPerformance?: any[];
  } | null;
  viewType?: 'monthly' | 'weekly' | 'all-time' | 'custom'; // Track if this is a custom date range
  includeMeta?: boolean;
  includeGoogle?: boolean;
}

const InteractivePDFButton: React.FC<InteractivePDFButtonProps> = ({
  clientId,
  dateStart,
  dateEnd,
  className = '',
  campaigns,
  totals,
  client,
  metaTables,
  viewType,
  includeMeta = true,
  includeGoogle = true,
}) => {
  const pdfLabel = includeMeta && includeGoogle
    ? 'Pobierz PDF (Meta + Google)'
    : includeGoogle
      ? 'Pobierz PDF (Google Ads)'
      : includeMeta
        ? 'Pobierz PDF (Meta Ads)'
        : 'Pobierz PDF';
  const pdfAriaLabel = includeMeta && includeGoogle
    ? 'Download PDF report with Meta and Google Ads data'
    : includeGoogle
      ? 'Download PDF report with Google Ads data'
      : includeMeta
        ? 'Download PDF report with Meta Ads data'
        : 'Download PDF report';
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Safari fallback: a manual link to the generated file, in case the automatic download was ignored.
  const [fallbackDownload, setFallbackDownload] = useState<{ url: string; filename: string } | null>(null);

  // downloadBlob revokes the object URL after a minute; hide the fallback link before that.
  useEffect(() => {
    if (!fallbackDownload) return;
    const timer = window.setTimeout(() => setFallbackDownload(null), 50_000);
    return () => window.clearTimeout(timer);
  }, [fallbackDownload]);

  const generateInteractivePDF = async () => {
    try {
      setIsGenerating(true);
      setError(null);
      setFallbackDownload(null);

      // Get the current session token (more robust approach)
      const sessionData = await supabase.auth.getSession();
      const accessToken = sessionData.data.session?.access_token;
      if (!accessToken) {
        throw new Error('No authentication token available');
      }

      // Fetch Meta tables data first (like GenerateReportModal does)
      let metaTablesData = null;
      if (!includeMeta) {
        console.log('🔍 InteractivePDFButton: Skipping Meta tables — platform hidden in reports');
      } else {
      try {
        const metaTablesResponse = await fetch('/api/fetch-meta-tables', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${accessToken}`
          },
          body: JSON.stringify({
            dateRange: {
              start: dateStart,
              end: dateEnd
            },
            clientId
          })
        });

        if (metaTablesResponse.ok) {
          const metaTablesResult = await metaTablesResponse.json();
          console.log('📊 InteractivePDFButton: Meta tables API response:', metaTablesResult);
          
          if (metaTablesResult.success) {
            metaTablesData = metaTablesResult.data.metaTables;
            console.log('✅ InteractivePDFButton: Meta tables data fetched for PDF:', {
              placementCount: metaTablesData.placementPerformance?.length || 0,
              demographicCount: metaTablesData.demographicPerformance?.length || 0,
              adRelevanceCount: metaTablesData.adRelevanceResults?.length || 0
            });
            
            // Debug demographic data
            if (metaTablesData.demographicPerformance?.length > 0) {
              console.log('🔍 InteractivePDFButton: Sample demographic data:', metaTablesData.demographicPerformance.slice(0, 2));
            } else {
              console.log('⚠️ InteractivePDFButton: No demographic data in Meta tables response');
            }
          } else {
            console.error('❌ InteractivePDFButton: Meta tables API returned success: false', metaTablesResult);
          }
        } else {
          const errorText = await metaTablesResponse.text();
          console.error('❌ InteractivePDFButton: Meta tables API request failed:', metaTablesResponse.status, errorText);
        }
      } catch (metaError) {
        console.error('❌ InteractivePDFButton: Error fetching Meta tables data:', metaError);
      }
      }

      // 🔧 CUSTOM DATE RANGE: Pass live data directly to avoid cache
      const isCustomDateRange = viewType === 'custom';
      
      const requestBody = {
        clientId,
        dateRange: {
          start: dateStart,
          end: dateEnd
        },
        // 🔧 For custom date ranges, pass live data directly + bypass cache flag
        ...(isCustomDateRange && {
          campaigns,
          totals,
          client,
          metaTables: metaTablesData,
          bypassAllCache: true, // Force PDF to use passed data, not fetch from cache
          viewType: 'custom'
        })
        // Platform will be auto-detected by PDF generation based on client configuration
      };

      // Debug: Log the data being sent to PDF generation
      console.log('🔍 InteractivePDFButton: Sending data to PDF generation (FIXED):', {
        includingMetaTablesData: true,
        reason: 'Fetched Meta tables data to ensure demographic charts appear',
        clientId: clientId,
        dateRange: `${dateStart} to ${dateEnd}`,
        dataIncluded: {
          hasCampaigns: !!campaigns?.length,
          hasTotals: !!totals,
          hasClient: !!client,
          hasMetaTables: !!metaTablesData,
          demographicDataCount: metaTablesData?.demographicPerformance?.length || 0
        }
      });

      // Debug: Check session and auth token
      console.log('🔐 InteractivePDFButton: Auth debug:', {
        hasSession: !!sessionData.data.session,
        sessionKeys: sessionData.data.session ? Object.keys(sessionData.data.session) : 'no session',
        hasAccessToken: !!accessToken,
        accessTokenLength: accessToken?.length || 0,
        accessTokenPreview: accessToken ? `${accessToken.substring(0, 20)}...` : 'no token'
      });

      // Use main PDF generation that now includes both Meta and Google Ads
      console.log('📡 InteractivePDFButton: Making request to /api/generate-pdf');
      
      const response = await fetch('/api/generate-pdf', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${accessToken}`
        },
        body: JSON.stringify(requestBody)
      });

      console.log('📡 InteractivePDFButton: Response received:', {
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
        headers: Object.fromEntries(response.headers.entries())
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        console.error('❌ InteractivePDFButton: Request failed:', {
          status: response.status,
          statusText: response.statusText,
          errorData
        });
        throw new Error(errorData.error || `HTTP ${response.status}: ${response.statusText}`);
      }

      console.log('✅ InteractivePDFButton: Request successful, processing PDF blob...');

      // Get the PDF blob
      const pdfBlob = await response.blob();
      
      // Extract filename from Content-Disposition header or construct it
      let filename = filenameFromContentDisposition(response.headers.get('Content-Disposition'));
      
      // If header extraction failed, construct filename
      if (!filename) {
        // Format date range for filename (DD.MM.YYYY-DD.MM.YYYY)
        // Reformat YYYY-MM-DD as text: new Date('YYYY-MM-DD') is UTC midnight, which shifts the
        // day in negative-offset time zones.
        const formatDateForFilename = (dateString: string) => {
          const [year, month, day] = dateString.slice(0, 10).split('-');
          return `${day}.${month}.${year}`;
        };
        
        const startDate = formatDateForFilename(dateStart);
        const endDate = formatDateForFilename(dateEnd);
        const okresRaportu = `${startDate}-${endDate}`;
        const clientName = client?.name?.replace(/[^\w\s-]/g, '').trim() || 'Klient';
        filename = `Raport Reklamowy PBM - ${clientName} - ${okresRaportu}.pdf`;
      }
      
      const url = downloadBlob(pdfBlob, filename);
      if (isWebKitSafari()) {
        setFallbackDownload({ url, filename });
      }

    } catch (err) {
      console.error('Error generating interactive PDF:', err);
      setError(err instanceof Error ? err.message : 'Failed to generate interactive PDF');
    } finally {
      setIsGenerating(false);
    }
  };

  return (
    <>
      <button
        onClick={generateInteractivePDF}
        disabled={isGenerating}
        className={
          isGenerating 
            ? 'flex items-center space-x-2 transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:cursor-not-allowed px-4 py-2 !bg-slate-800 !text-white rounded-lg text-sm font-medium shadow-sm border border-slate-700 !opacity-100'
            : className || 'flex items-center space-x-2 transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:cursor-not-allowed px-4 py-2 bg-slate-900 text-white hover:bg-slate-800 hover:shadow-md rounded-lg text-sm font-medium shadow-sm border border-slate-700 opacity-100'
        }
        style={isGenerating ? { backgroundColor: '#1e293b', color: 'white', opacity: 1 } : undefined}
        aria-label={isGenerating ? "Generating PDF report, please wait" : pdfAriaLabel}
      >
        {isGenerating ? (
          <>
            <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
            <span className="whitespace-nowrap">Generowanie raportu...</span>
          </>
        ) : (
          <>
            <FileText className="h-5 w-5" aria-hidden="true" />
            <span className="hidden sm:inline">{pdfLabel}</span>
            <span className="sm:hidden">PDF</span>
          </>
        )}
      </button>
      
      {fallbackDownload && !isGenerating && (
        <a
          href={fallbackDownload.url}
          download={fallbackDownload.filename}
          onClick={() => window.setTimeout(() => setFallbackDownload(null), 0)}
          className="inline-flex h-10 items-center rounded-md px-2 text-xs font-medium text-blue-700 underline underline-offset-2 lg:h-9"
        >
          Pobieranie nie ruszyło? Pobierz PDF
        </a>
      )}

      {error && (
        <div 
          className="mt-2 text-sm text-red-800 bg-red-100 p-3 rounded-lg border border-red-300 shadow-sm"
          role="alert"
          aria-live="polite"
        >
          <p className="font-semibold">Błąd generowania PDF:</p>
          <p className="mt-1">{error}</p>
        </div>
      )}
    </>
  );
};

export default InteractivePDFButton; 