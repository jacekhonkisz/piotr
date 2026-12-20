import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import GenerateReportModal from '../../components/GenerateReportModal'

// The modal reads the session token from the app's Supabase client (dynamic import).
const mockGetSession = jest.fn()
jest.mock('../../lib/supabase', () => ({
  supabase: { auth: { getSession: (...args: unknown[]) => mockGetSession(...args) } },
}))

const mockOnClose = jest.fn()

const defaultProps = {
  isOpen: true,
  onClose: mockOnClose,
  clientId: 'test-client-id',
  clientName: 'Test Client',
  clientEmail: 'test@example.com',
}

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
  blob: async () => new Blob(['%PDF'], { type: 'application/pdf' }),
})

/** Route fetch by URL: generate-report, fetch-meta-tables, generate-pdf, send-interactive-report. */
function mockApi(overrides: Record<string, () => Promise<unknown>> = {}) {
  ;(global.fetch as jest.Mock).mockImplementation((url: string) => {
    const key = Object.keys(overrides).find(k => url.includes(k))
    if (key) return overrides[key]!()
    if (url.includes('/api/generate-report')) return Promise.resolve(jsonResponse(200, { success: true, report: {} }))
    if (url.includes('/api/fetch-meta-tables')) return Promise.resolve(jsonResponse(200, { success: false }))
    if (url.includes('/api/generate-pdf')) return Promise.resolve(jsonResponse(200, {}))
    if (url.includes('/api/send-interactive-report')) return Promise.resolve(jsonResponse(200, { success: true }))
    return Promise.reject(new Error(`unexpected fetch ${url}`))
  })
}

const MONTH_NAMES = /Styczeń|Luty|Marzec|Kwiecień|Maj|Czerwiec|Lipiec|Sierpień|Wrzesień|Październik|Listopad|Grudzień/

async function generate() {
  fireEvent.click(screen.getByText('Generuj PDF'))
  await waitFor(() => {
    expect(screen.getByText('Raport wygenerowany pomyślnie')).toBeInTheDocument()
  })
}

describe('GenerateReportModal', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    global.fetch = jest.fn()
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'token-123' } } })
    URL.createObjectURL = jest.fn(() => 'blob:report-pdf')
    URL.revokeObjectURL = jest.fn()
    window.open = jest.fn()
    mockApi()
  })

  test('renders the modal with the client name when open', () => {
    render(<GenerateReportModal {...defaultProps} />)

    expect(screen.getByText('Generuj Raport')).toBeInTheDocument()
    expect(screen.getByText('Klient: Test Client')).toBeInTheDocument()
  })

  test('does not render when closed', () => {
    render(<GenerateReportModal {...defaultProps} isOpen={false} />)

    expect(screen.queryByText('Generuj Raport')).not.toBeInTheDocument()
  })

  test('displays the date range options with monthly selected by default', () => {
    render(<GenerateReportModal {...defaultProps} />)

    expect(screen.getByRole('button', { name: /Raporty Miesięczne/ })).toHaveClass('bg-blue-50')
    expect(screen.getByRole('button', { name: /Ten Kwartał/ })).not.toHaveClass('bg-blue-50')
    expect(screen.getByRole('button', { name: /Zakres Niestandardowy/ })).toBeInTheDocument()
    // Current month preselected in the month picker
    expect(screen.getAllByText(MONTH_NAMES).length).toBeGreaterThan(0)
  })

  test('switches between date range types', () => {
    render(<GenerateReportModal {...defaultProps} />)

    fireEvent.click(screen.getByRole('button', { name: /Ten Kwartał/ }))
    expect(screen.getByRole('button', { name: /Ten Kwartał/ })).toHaveClass('bg-blue-50')
    expect(screen.getByRole('button', { name: /Raporty Miesięczne/ })).not.toHaveClass('bg-blue-50')

    fireEvent.click(screen.getByRole('button', { name: /Zakres Niestandardowy/ }))
    expect(screen.getByRole('button', { name: /Zakres Niestandardowy/ })).toHaveClass('bg-blue-50')
    expect(screen.getByText('Data rozpoczęcia')).toBeInTheDocument()
    expect(screen.getByText('Data zakończenia')).toBeInTheDocument()
  })

  test('opens the month dropdown with the last 12 months', () => {
    render(<GenerateReportModal {...defaultProps} />)

    const dropdown = document.querySelector('.month-dropdown') as HTMLElement
    expect(dropdown.querySelectorAll('button')).toHaveLength(1) // closed: only the picker

    fireEvent.click(dropdown.querySelector('button') as HTMLElement)

    // picker + 12 month options
    const options = Array.from(dropdown.querySelectorAll('button')).slice(1)
    expect(options).toHaveLength(12)
    options.forEach(option => expect(option.textContent).toMatch(MONTH_NAMES))
  })

  test('generates the report and PDF with the session token', async () => {
    render(<GenerateReportModal {...defaultProps} />)

    await generate()

    const calls = (global.fetch as jest.Mock).mock.calls
    const reportCall = calls.find(([url]) => url === '/api/generate-report')
    expect(reportCall?.[1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-123' },
    })
    expect(JSON.parse(reportCall?.[1].body)).toMatchObject({
      clientId: 'test-client-id',
      dateRange: { start: expect.stringMatching(/^\d{4}-\d{2}-01$/), end: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) },
    })
    expect(calls.some(([url]) => url === '/api/generate-pdf')).toBe(true)
    expect(screen.getByTitle('Podgląd raportu PDF')).toHaveAttribute('src', expect.stringContaining('blob:report-pdf'))
  })

  test('shows the API error when report generation fails', async () => {
    mockApi({ '/api/generate-report': () => Promise.resolve(jsonResponse(500, { error: 'Brak danych dla klienta' })) })
    render(<GenerateReportModal {...defaultProps} />)

    fireEvent.click(screen.getByText('Generuj PDF'))

    await waitFor(() => {
      expect(screen.getByText('Brak danych dla klienta')).toBeInTheDocument()
    })
    expect(screen.queryByText('Raport wygenerowany pomyślnie')).not.toBeInTheDocument()
  })

  test('shows an error when there is no session token', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null } })
    render(<GenerateReportModal {...defaultProps} />)

    fireEvent.click(screen.getByText('Generuj PDF'))

    await waitFor(() => {
      expect(screen.getByText('Brak tokenu dostępu')).toBeInTheDocument()
    })
    expect(global.fetch).not.toHaveBeenCalled()
  })

  test('sends the generated report to the client email', async () => {
    render(<GenerateReportModal {...defaultProps} />)
    await generate()

    fireEvent.click(screen.getByText('Wyślij raport'))

    await waitFor(() => {
      expect(screen.getByText('Raport wysłany pomyślnie do test@example.com')).toBeInTheDocument()
    })
    const sendCall = (global.fetch as jest.Mock).mock.calls.find(([url]) => url === '/api/send-interactive-report')
    expect(JSON.parse(sendCall?.[1].body)).toMatchObject({
      clientId: 'test-client-id',
      emailRecipient: 'test@example.com',
    })
  })

  test('shows an error when sending fails', async () => {
    mockApi({ '/api/send-interactive-report': () => Promise.resolve(jsonResponse(500, { error: 'Nie udało się wysłać raportu' })) })
    render(<GenerateReportModal {...defaultProps} />)
    await generate()

    fireEvent.click(screen.getByText('Wyślij raport'))

    await waitFor(() => {
      expect(screen.getByText('Nie udało się wysłać raportu')).toBeInTheDocument()
    })
  })

  test('opens the generated PDF in a new tab', async () => {
    render(<GenerateReportModal {...defaultProps} />)
    await generate()

    fireEvent.click(screen.getByText('Otwórz w nowej karcie'))

    expect(window.open).toHaveBeenCalledWith('blob:report-pdf', '_blank')
  })

  test('toggles the preview label', async () => {
    render(<GenerateReportModal {...defaultProps} />)
    await generate()

    fireEvent.click(screen.getByText('Ukryj podgląd'))

    expect(screen.getByText('Pokaż podgląd')).toBeInTheDocument()
  })

  test('closes the modal from the close button', () => {
    render(<GenerateReportModal {...defaultProps} />)

    fireEvent.click(screen.getByRole('button', { name: 'Zamknij modal' }))

    expect(mockOnClose).toHaveBeenCalled()
  })

  test('resets state when closed and reopened', async () => {
    const { rerender } = render(<GenerateReportModal {...defaultProps} />)
    await generate()

    rerender(<GenerateReportModal {...defaultProps} isOpen={false} />)
    rerender(<GenerateReportModal {...defaultProps} isOpen={true} />)

    expect(screen.getByText('Wybierz okres raportu')).toBeInTheDocument()
    expect(screen.queryByText('Raport wygenerowany pomyślnie')).not.toBeInTheDocument()
  })
})
