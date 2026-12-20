/**
 * lib/auth (sign in/up/out, cached profile lookup) and its use by AuthProvider,
 * against a mocked Supabase browser client.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// One stable query chain so tests can program the profile lookup result.
const mockSingle = jest.fn()
const mockQuery: any = {
  select: jest.fn(() => mockQuery),
  eq: jest.fn(() => mockQuery),
  single: mockSingle,
}
const mockSupabase = {
  auth: {
    signInWithPassword: jest.fn(),
    signUp: jest.fn(),
    signOut: jest.fn(),
    getUser: jest.fn(),
    getSession: jest.fn(),
    onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
  },
  from: jest.fn(() => mockQuery),
}

// lib/auth and AuthProvider share the app's single browser client from lib/supabase.
// jest.mock factories are hoisted above the consts: read them lazily.
jest.mock('../../lib/supabase', () => ({
  get supabase() {
    return mockSupabase
  },
}))

import { AuthProvider, useAuth } from '../../components/AuthProvider'
import {
  clearProfileCache,
  getCurrentProfile,
  isCurrentUserAdmin,
  signIn,
  signOut,
  signUp,
} from '../../lib/auth'

function TestComponent() {
  const { user, profile, loading, signOut } = useAuth()

  return (
    <div>
      <div data-testid="loading">{loading ? 'Loading' : 'Not Loading'}</div>
      <div data-testid="user">{user ? user.email : 'No User'}</div>
      <div data-testid="profile">{profile ? profile.full_name : 'No Profile'}</div>
      <button onClick={() => signOut().catch(() => {})} data-testid="signout">Sign Out</button>
    </div>
  )
}

const signedIn = (user: { id: string; email: string }) =>
  mockSupabase.auth.getSession.mockResolvedValue({ data: { session: { user } }, error: null })

describe('Authentication', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    clearProfileCache()
    mockSupabase.auth.onAuthStateChange.mockImplementation(() => ({
      data: { subscription: { unsubscribe: jest.fn() } },
    }))
  })

  describe('signIn', () => {
    test('signs in with valid credentials', async () => {
      const mockUser = { id: '1', email: 'test@example.com' }
      mockSupabase.auth.signInWithPassword.mockResolvedValue({
        data: { user: mockUser, session: { user: mockUser } },
        error: null,
      })

      const result = await signIn('test@example.com', 'password123')

      expect(mockSupabase.auth.signInWithPassword).toHaveBeenCalledWith({
        email: 'test@example.com',
        password: 'password123',
      })
      expect(result.data?.user).toEqual(mockUser)
      expect(result.error).toBeNull()
    })

    test.each(['Invalid login credentials', 'Email not confirmed', 'Too many requests'])(
      'rethrows the Supabase error as-is for the login page to translate (%s)',
      async message => {
        mockSupabase.auth.signInWithPassword.mockResolvedValue({
          data: { user: null, session: null },
          error: { message },
        })

        await expect(signIn('test@example.com', 'password123')).rejects.toEqual({ message })
      }
    )
  })

  describe('signUp', () => {
    test('signs up with email and password', async () => {
      const mockUser = { id: '1', email: 'new@example.com' }
      mockSupabase.auth.signUp.mockResolvedValue({ data: { user: mockUser }, error: null })

      const result = await signUp('new@example.com', 'password123')

      expect(mockSupabase.auth.signUp).toHaveBeenCalledWith({
        email: 'new@example.com',
        password: 'password123',
      })
      expect(result.data?.user).toEqual(mockUser)
    })

    test('returns (does not throw) the sign up error', async () => {
      const error = { message: 'User already registered' }
      mockSupabase.auth.signUp.mockResolvedValue({ data: { user: null }, error })

      await expect(signUp('existing@example.com', 'password123')).resolves.toEqual({ data: null, error })
    })
  })

  describe('signOut', () => {
    test('signs out and clears the persisted profile cache', async () => {
      mockSupabase.auth.signOut.mockResolvedValue({ error: null })

      await expect(signOut()).resolves.toEqual({ error: null })

      expect(mockSupabase.auth.signOut).toHaveBeenCalled()
      expect(window.localStorage.removeItem).toHaveBeenCalledWith('profile_cache')
    })

    test('returns (does not throw) the sign out error', async () => {
      const error = { message: 'Sign out failed' }
      mockSupabase.auth.signOut.mockResolvedValue({ error })

      await expect(signOut()).resolves.toEqual({ error })
    })
  })

  describe('getCurrentProfile', () => {
    test('returns the profile for an authenticated user', async () => {
      const mockProfile = { id: '1', full_name: 'Test User', role: 'client' }
      signedIn({ id: '1', email: 'test@example.com' })
      mockSingle.mockResolvedValue({ data: mockProfile, error: null })

      expect(await getCurrentProfile()).toEqual(mockProfile)
      expect(mockSupabase.from).toHaveBeenCalledWith('profiles')
      expect(mockQuery.eq).toHaveBeenCalledWith('id', '1')
    })

    test('serves a repeated lookup from the cache', async () => {
      const mockProfile = { id: '1', full_name: 'Test User', role: 'client' }
      signedIn({ id: '1', email: 'test@example.com' })
      mockSingle.mockResolvedValue({ data: mockProfile, error: null })

      await getCurrentProfile()
      await getCurrentProfile()

      expect(mockSingle).toHaveBeenCalledTimes(1)
    })

    test('returns null for an unauthenticated user', async () => {
      mockSupabase.auth.getSession.mockResolvedValue({ data: { session: null }, error: null })

      expect(await getCurrentProfile()).toBeNull()
      expect(mockSupabase.from).not.toHaveBeenCalled()
    })

    test('returns null when the profile is not found', async () => {
      signedIn({ id: '1', email: 'test@example.com' })
      mockSingle.mockResolvedValue({ data: null, error: { code: 'PGRST116', message: 'Profile not found' } })

      expect(await getCurrentProfile()).toBeNull()
    })
  })

  describe('isCurrentUserAdmin', () => {
    test('returns true for an admin user', async () => {
      signedIn({ id: 'admin-1', email: 'admin@example.com' })
      mockSingle.mockResolvedValue({ data: { id: 'admin-1', full_name: 'Admin User', role: 'admin' }, error: null })

      expect(await isCurrentUserAdmin()).toBe(true)
    })

    test('returns false for a client user', async () => {
      signedIn({ id: 'client-1', email: 'client@example.com' })
      mockSingle.mockResolvedValue({ data: { id: 'client-1', full_name: 'Client User', role: 'client' }, error: null })

      expect(await isCurrentUserAdmin()).toBe(false)
    })
  })

  describe('AuthProvider', () => {
    test('renders with loading state initially', async () => {
      mockSupabase.auth.getSession.mockResolvedValue({ data: { session: null }, error: null })

      render(
        <AuthProvider>
          <TestComponent />
        </AuthProvider>
      )

      expect(screen.getByTestId('loading')).toHaveTextContent('Loading')
      // Let initialization settle so its state updates happen inside the test.
      await waitFor(() => {
        expect(screen.getByTestId('loading')).toHaveTextContent('Not Loading')
      })
    })

    test('loads the session user and profile', async () => {
      signedIn({ id: '1', email: 'test@example.com' })
      mockSingle.mockResolvedValue({ data: { id: '1', full_name: 'Test User', role: 'client' }, error: null })

      render(
        <AuthProvider>
          <TestComponent />
        </AuthProvider>
      )

      await waitFor(() => {
        expect(screen.getByTestId('loading')).toHaveTextContent('Not Loading')
      })
      expect(screen.getByTestId('user')).toHaveTextContent('test@example.com')
      expect(screen.getByTestId('profile')).toHaveTextContent('Test User')
    })

    test('clears the user on sign out', async () => {
      signedIn({ id: '1', email: 'test@example.com' })
      mockSingle.mockResolvedValue({ data: { id: '1', full_name: 'Test User', role: 'client' }, error: null })
      mockSupabase.auth.signOut.mockResolvedValue({ error: null })

      render(
        <AuthProvider>
          <TestComponent />
        </AuthProvider>
      )

      await waitFor(() => {
        expect(screen.getByTestId('user')).toHaveTextContent('test@example.com')
      })

      fireEvent.click(screen.getByTestId('signout'))

      await waitFor(() => {
        expect(screen.getByTestId('user')).toHaveTextContent('No User')
      })
      expect(mockSupabase.auth.signOut).toHaveBeenCalled()
    })
  })
})
