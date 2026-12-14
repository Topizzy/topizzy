/**
 * Regression — the shared server-side Supabase client must use the
 * service-role key so it keeps working once RLS is enabled on the exposed
 * tables (service role bypasses RLS). It falls back to the anon key only when
 * no service-role key is configured (local/dev).
 *
 * See docs/migrations/004_rls_and_indexes.sql.
 */
const mockCreateClient = jest.fn(() => ({ from: jest.fn() }));

jest.mock('@supabase/supabase-js', () => ({
  createClient: (...args: unknown[]) => mockCreateClient(...args),
}));

describe('lib/supabase — key selection for RLS', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    jest.resetModules();
    mockCreateClient.mockClear();
    process.env = { ...ORIGINAL_ENV, NEXT_SUPABASE_URL: 'https://example.supabase.co' };
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.NEXT_SUPABASE_ANON_KEY;
  });

  afterAll(() => { process.env = ORIGINAL_ENV; });

  function loadModule() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('@/lib/supabase');
  }

  it('uses the service-role key when it is set', () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
    process.env.NEXT_SUPABASE_ANON_KEY = 'anon-key';
    loadModule();
    expect(mockCreateClient).toHaveBeenCalledWith(
      'https://example.supabase.co',
      'service-role-key',
      expect.objectContaining({
        auth: expect.objectContaining({ persistSession: false, autoRefreshToken: false }),
      })
    );
  });

  it('falls back to the anon key when no service-role key is set', () => {
    process.env.NEXT_SUPABASE_ANON_KEY = 'anon-key';
    loadModule();
    expect(mockCreateClient).toHaveBeenCalledWith(
      'https://example.supabase.co',
      'anon-key',
      expect.anything()
    );
  });

  it('never configures a persisted session (server-side, no browser storage)', () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
    loadModule();
    const [, , options] = mockCreateClient.mock.calls[0] as [string, string, { auth: { persistSession: boolean } }];
    expect(options.auth.persistSession).toBe(false);
  });
});
